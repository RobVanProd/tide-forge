"""Local HTTP integration checks for the CPU studio; no browser is needed."""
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

    def test_cpu_preview_png(self):
        status,body,headers=self.request('/api/render',
            {'scene':self.scene,'width':160,'height':120})
        self.assertEqual(status,200,body[:200])
        self.assertEqual(headers['Content-Type'],'image/png')
        with Image.open(BytesIO(body)) as image:
            self.assertEqual(image.size,(160,120))
            self.assertGreater(len(image.getcolors(maxcolors=100000) or []),100)
        self.assertGreater(int(headers['X-Ray-Hits']),100)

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
