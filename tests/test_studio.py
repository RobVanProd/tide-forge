"""Local HTTP integration checks for the CPU studio; no browser is needed."""
import base64
from io import BytesIO
from http.client import HTTPConnection
import json
from pathlib import Path
import sys
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from serve import Handler, ThreadingHTTPServer, MAX_BODY, presets


class StudioHTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
        cls.server.daemon_threads=True
        cls.thread=threading.Thread(target=cls.server.serve_forever,daemon=True)
        cls.thread.start()
        cls.base=f'http://127.0.0.1:{cls.server.server_port}'
        cls.scene=presets()[0]['scene']

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def request(self,path,payload=None,headers=None,raw=None):
        actual_headers=dict(headers or {})
        if payload is not None:
            raw=json.dumps(payload).encode()
        if raw is not None:
            actual_headers.setdefault('Content-Type','application/json')
        req=Request(self.base+path,data=raw,headers=actual_headers)
        try:
            with urlopen(req,timeout=20) as response:
                return response.status,response.read(),dict(response.headers)
        except HTTPError as response:
            return response.code,response.read(),dict(response.headers)

    def test_health_reports_cpu(self):
        status,body,_=self.request('/api/health')
        self.assertEqual(status,200)
        data=json.loads(body)
        self.assertFalse(data['gpu'])
        self.assertIn('CPU',data['renderer'])

    def test_agent_schema_and_inspection(self):
        status,body,_=self.request('/api/tools')
        self.assertEqual(status,200)
        self.assertEqual(len(json.loads(body)['tools']),9)
        status,body,_=self.request('/api/inspect',{'scene':self.scene})
        self.assertEqual(status,200,body[:300])
        result=json.loads(body)
        self.assertEqual(len(result['revision']),64)
        self.assertTrue(result['nodes'])

    def test_agent_edit_returns_copy_and_stale_revision_is_conflict(self):
        _,body,_=self.request('/api/inspect',{'scene':self.scene})
        revision=json.loads(body)['revision']
        request={'expected_revision':revision,'operations':[
            {'op':'translate','path':'/root','delta':[.1,0,0]}]}
        status,body,_=self.request('/api/edit',{'scene':self.scene,'request':request})
        self.assertEqual(status,200,body[:300])
        result=json.loads(body)
        self.assertNotEqual(result['revision'],revision)
        self.assertEqual(result['scene']['root']['translate'],[.1,0,0])
        self.assertNotIn('translate',self.scene['root'])
        status,body,_=self.request('/api/edit',{'scene':result['scene'],'request':request})
        self.assertEqual(status,409,body[:300])
        self.assertEqual(json.loads(body)['error']['code'],'stale_revision')

    def test_undeclared_geometry_is_not_claimed_spatially_valid(self):
        status,body,_=self.request('/api/analyze',{'scene':self.scene})
        self.assertEqual(status,200,body[:300])
        self.assertEqual(json.loads(body)['status'],'unconstrained')

    def test_construct_feedback_and_invalid_metadata_validation(self):
        from test_modeling_tools import joint
        from forge_core.agent import scene_revision
        scene=joint()
        status,body,_=self.request('/api/feedback',{'scene':scene})
        self.assertEqual(status,200,body[:300])
        self.assertEqual(json.loads(body)['status'],'fail')
        request={'expected_revision':scene_revision(scene),'operations':[
            {'op':'duplicate_part','source_part':'fixed','id':'spare','delta':[1,0,0]}]}
        status,body,_=self.request('/api/construct',{'scene':scene,'request':request})
        self.assertEqual(status,200,body[:300])
        built=json.loads(body)['scene']
        self.assertEqual(len(built['assembly']['parts']),3)
        status,body,_=self.request('/api/construct',{'scene':built,'request':request})
        self.assertEqual(status,409,body[:300])
        scene['modeling']['features'][0]['part']='missing'
        status,body,_=self.request('/api/validate',{'scene':scene})
        self.assertEqual(status,400,body[:300])

    def test_diagnostic_frame_pick_and_stale_conflict(self):
        scene={'version':1,'bounds':[[-2,-2,-2],[2,2,2]],
               'root':{'type':'box','size':[2,2,2]},
               'assembly':{'parts':[{'id':'block','path':'/root'}]}}
        status,body,_=self.request('/api/diagnostics',{'scene':scene,'view':'front','width':64,'height':64})
        self.assertEqual(status,200,body[:300])
        diagnostics=json.loads(body)
        self.assertEqual(diagnostics['image']['mime_type'],'image/png')
        with Image.open(BytesIO(base64.b64decode(diagnostics['image']['data']))) as image:
            self.assertEqual(image.size,(64,64))
        status,body,_=self.request('/api/pick',{'scene':scene,'frame':diagnostics['frame'],'pixel':[31,31]})
        self.assertEqual(status,200,body[:300])
        self.assertEqual(json.loads(body)['part_id'],'block')
        scene['root']['center']=[.1,0,0]
        status,body,_=self.request('/api/pick',{'scene':scene,'frame':diagnostics['frame'],'pixel':[31,31]})
        self.assertEqual(status,409,body[:300])
        self.assertEqual(json.loads(body)['error']['code'],'stale_revision')
        status,body,_=self.request('/api/diagnostics',{'scene':scene,'output':'server-file.png'})
        self.assertEqual(status,400,body[:300])
        self.assertEqual(json.loads(body)['error']['code'],'invalid_request')

    def test_cpu_preview_png(self):
        status,body,headers=self.request('/api/render',
            {'scene':self.scene,'width':160,'height':120})
        self.assertEqual(status,200,body[:200])
        self.assertEqual(headers['Content-Type'],'image/png')
        with Image.open(BytesIO(body)) as image:
            self.assertEqual(image.size,(160,120))
            self.assertGreater(len(image.getcolors(maxcolors=100000) or []),100)
        self.assertGreater(int(headers['X-Ray-Hits']),100)

    def test_curved_mesh_frame_and_glass_validation_over_http(self):
        scene={'version':1,'bounds':[[-1.6,-1.6,-1.6],[1.6,1.6,1.6]],
               'materials':[{'transmission':1,'ior':1.46}],
               'root':{'type':'sphere','radius':1},
               'assembly':{'parts':[{'id':'glass_body','path':'/root'}]}}
        status,body,_=self.request('/api/diagnostics',{'scene':scene,'view':'front',
            'width':64,'height':64,'backend':'mesh','mesh_resolution':32,'channel':'normals'})
        self.assertEqual(status,200,body[:500])
        diagnostic=json.loads(body)
        self.assertEqual(diagnostic['frame']['version'],2)
        self.assertEqual(diagnostic['frame']['backend'],'mesh')
        self.assertEqual(diagnostic['frame']['mesh_resolution'],32)
        status,body,_=self.request('/api/pick',{'scene':scene,'frame':diagnostic['frame'],'pixel':[30,31]})
        self.assertEqual(status,200,body[:500])
        picked=json.loads(body)
        self.assertEqual(picked['part_id'],'glass_body')
        self.assertEqual(picked['status'],'hit')
        scene['materials'][0]['transmission']=1.1
        status,body,_=self.request('/api/validate',{'scene':scene})
        self.assertEqual(status,400,body[:500])
        self.assertIn('transmission',body.decode())

    def test_profile_studies_are_available_and_constructible(self):
        from forge_core.agent import scene_revision
        status,body,_=self.request('/api/presets')
        self.assertEqual(status,200)
        choices={choice['id']:choice for choice in json.loads(body)}
        self.assertTrue({'vase','handle','bracket'} <= set(choices))
        seed={'version':1,'bounds':[[-3,-3,-3],[3,3,3]],
              'root':{'type':'union','children':[{'type':'sphere','radius':.2,'center':[-2,0,0]}]},
              'assembly':{'parts':[{'id':'seed','path':'/root/children/0'}]}}
        shapes=[{'type':'extrude','profile':{'points':[[-1,-1],[1,-1],[1,1],[-1,1]]},'height':.3},
                {'type':'revolve','profile':{'points':[[.5,-1],[1,-1],[1,1],[.5,1]]}},
                {'type':'sweep','path':[[-1,0,0],[0,0,1],[1,0,0]],'radius':.15}]
        for node in shapes:
            with self.subTest(kind=node['type']):
                request={'expected_revision':scene_revision(seed),'operations':[
                    {'op':'add_part','id':'built','node':node}]}
                status,body,_=self.request('/api/construct',{'scene':seed,'request':request})
                self.assertEqual(status,200,body[:500])
                result=json.loads(body)
                self.assertEqual(result['scene']['root']['children'][1]['type'],node['type'])
                self.assertEqual(result['scene']['assembly']['parts'][1]['id'],'built')
        self.assertEqual(len(seed['root']['children']),1)

    def test_nonuniform_scale_preview(self):
        scene=json.loads(json.dumps(self.scene))
        scene['root']['scale']=[1.0,.35,.8]
        status,body,headers=self.request('/api/render',
            {'scene':scene,'width':160,'height':120})
        self.assertEqual(status,200,body[:200])
        self.assertGreater(int(headers['X-Ray-Hits']),50)

    def test_obj_export_has_geometry(self):
        status,body,headers=self.request('/api/export',
            {'scene':self.scene,'resolution':32})
        self.assertEqual(status,200,body[:200])
        text=body.decode()
        self.assertGreater(sum(line.startswith('v ') for line in text.splitlines()),100)
        self.assertGreater(sum(line.startswith('f ') for line in text.splitlines()),100)
        self.assertIn('tide-forge.obj',headers['Content-Disposition'])

    def test_rejects_foreign_origin(self):
        status,_,_=self.request('/api/validate',{'scene':self.scene},
                               headers={'Origin':'https://example.invalid'})
        self.assertEqual(status,403)

    def test_rejects_foreign_host(self):
        status,_,_=self.request('/api/health',headers={'Host':'example.invalid'})
        self.assertEqual(status,403)

    def test_static_paths_are_allowlisted(self):
        status,_,_=self.request('/../../serve.py')
        self.assertEqual(status,404)

    def test_rejects_malformed_json(self):
        status,_,_=self.request('/api/validate',raw=b'{invalid')
        self.assertEqual(status,400)

    def test_rejects_oversized_body(self):
        # The server rejects the declared size before reading an oversized
        # body. Send only headers so a client-side BrokenPipe while writing
        # the intentionally refused payload cannot hide the actual 413.
        connection=HTTPConnection('127.0.0.1',self.server.server_port,timeout=5)
        connection.putrequest('POST','/api/validate')
        connection.putheader('Content-Type','application/json')
        connection.putheader('Content-Length',str(MAX_BODY+1))
        connection.endheaders()
        response=connection.getresponse()
        self.assertEqual(response.status,413)
        response.read()
        connection.close()

    def test_rejects_expensive_array(self):
        scene=json.loads(json.dumps(self.scene))
        scene['root']={'type':'array','count':[100,100,100],
                       'step':[2,2,2],'child':{'type':'sphere','radius':1}}
        status,body,_=self.request('/api/validate',{'scene':scene})
        self.assertEqual(status,400)
        self.assertIn('budget',body.decode())

    def test_preview_work_budget(self):
        scene=json.loads(json.dumps(self.scene))
        scene['root']={'type':'array','count':[6,6,4],
                       'step':[.5,.5,.5],'centered':True,
                       'child':{'type':'sphere','radius':.4}}
        status,body,_=self.request('/api/render',
            {'scene':scene,'width':160,'height':120})
        self.assertEqual(status,400)
        self.assertIn('128',body.decode())

    def test_refinement_work_budget(self):
        scene=json.loads(json.dumps(self.scene))
        scene['root']={'type':'array','count':[4,4,4],
                       'step':[.5,.5,.5],'centered':True,
                       'child':{'type':'sphere','radius':.4}}
        status,body,_=self.request('/api/render',
            {'scene':scene,'width':640,'height':480,'refined':True})
        self.assertEqual(status,400)
        self.assertIn('Refine',body.decode())


if __name__=='__main__':
    unittest.main()
