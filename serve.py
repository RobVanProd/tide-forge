#!/usr/bin/env python3
"""Tide Forge: a local CSG studio with a NumPy CPU ray-marched preview.

Run: python serve.py --port 8040
The UI opens at http://127.0.0.1:8040. No GPU, WebGL, account or network
service is used by the modeler. This preview is not a path-traced render.
"""
from __future__ import annotations

import argparse
import base64
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
from pathlib import Path
import tempfile
import threading
from urllib.parse import urlsplit

import numpy as np

from forge_core import Scene, export_mesh, __version__
from forge_core.preview import render_cpu
from forge_core.agent import AgentError, analyze_document, apply_transaction, call_tool, inspect_document, probe_document, tool_definitions


HERE = Path(__file__).resolve().parent
MAX_BODY = 512 * 1024
SCENE_CACHE = OrderedDict()
CACHE_LOCK = threading.Lock()
RENDER_LOCK = threading.Lock()


MATERIALS = [
    {'name': 'Warm porcelain', 'color': [.88, .86, .76]},
    {'name': 'Deep lagoon', 'color': [.14, .56, .49]},
    {'name': 'Copper', 'color': [.92, .48, .26]},
    {'name': 'Blue slate', 'color': [.25, .38, .43]},
]


def presets():
    bore = {'type': 'difference', 'children': [
        {'type': 'rounded_box', 'size': [4.6,4.6,4.6], 'radius': .46,
         'material': 0},
        {'type': 'cylinder', 'radius': 1.16, 'height': 7},
        {'type': 'cylinder', 'radius': 1.16, 'height': 7, 'rotation': [90,0,0]},
        {'type': 'cylinder', 'radius': 1.16, 'height': 7, 'rotation': [0,0,90]},
    ]}
    bloom = {'type': 'smooth_union', 'radius': .6, 'children': [
        {'type': 'sphere', 'radius': 1.45, 'center': [-.95,0,.15], 'material':1},
        {'type': 'sphere', 'radius': 1.35, 'center': [1.0,0,.1], 'material':1},
        {'type': 'sphere', 'radius': 1.3, 'center': [0,.25,1.65], 'material':1},
        {'type': 'sphere', 'radius': 1.15, 'center': [0,-.4,-1.2], 'material':1},
    ]}
    orbit = {'type': 'union', 'children': [
        {'type': 'torus', 'major_radius': 2.12, 'minor_radius': .28,
         'rotation': [90,0,0], 'material':2},
        {'type': 'torus', 'major_radius': 2.12, 'minor_radius': .28,
         'rotation': [25,0,55], 'material':0},
        {'type': 'torus', 'major_radius': 2.12, 'minor_radius': .28,
         'rotation': [-25,0,-55], 'material':1},
        {'type': 'difference', 'children': [
            {'type':'sphere','radius':1.1,'material':3},
            {'type':'sphere','radius':1.0,'center':[0,-.65,.25]},
        ]},
    ]}
    lattice = {'type':'intersection','children':[
        {'type':'sphere','radius':3.05,'material':0},
        {'type':'array','count':[3,3,3],'step':[1.8,1.8,1.8],
         'centered':True,'child':{'type':'sphere','radius':1.12,'material':1}},
    ]}
    studies = [{'id':key,'title':title,'subtitle':sub,
             'scene':{'version':1,'bounds':[[-4,-4,-4],[4,4,4]],
                      'materials':MATERIALS,'root':root}}
            for key,title,sub,root in [
                ('bore','Bore study','Three cuts. One continuous solid.',bore),
                ('bloom','Soft union','Blended forms with editable radii.',bloom),
                ('orbit','Orbital assembly','Nested rings and a hollow core.',orbit),
                ('lattice','Lattice crop','An array clipped by a sphere.',lattice)]]
    for key, title, subtitle in (
            ('vase', 'Glass vase', 'A revolved wall profile with an open mouth.'),
            ('handle', 'Swept handle', 'A circular section along a three-dimensional path.'),
            ('bracket', 'Profile bracket', 'An extruded section with mounting holes.')):
        studies.append({'id': key, 'title': title, 'subtitle': subtitle,
                        'scene': json.loads((HERE / 'examples' / f'profile_{key}.json').read_text(encoding='utf-8'))})
    return studies


def validate_budget(data):
    if not isinstance(data,dict):
        raise ValueError('The scene must be a JSON object.')
    if len(data.get('materials',[])) > 64 or len(data.get('objects',{})) > 64:
        raise ValueError('The local studio supports up to 64 materials and 64 named objects.')
    stack=[(data.get('root'),0,1)]
    stack += [(v,0,1) for v in data.get('objects',{}).values()]
    total=0
    while stack:
        node,depth,instances=stack.pop()
        if not isinstance(node,dict):
            raise ValueError('Every scene node must be a JSON object.')
        if depth > 24:
            raise ValueError('The studio supports node trees up to 24 levels deep.')
        total += instances
        if total > 512:
            raise ValueError('Preview budget exceeded: use fewer than 512 expanded nodes.')
        count=node.get('count',[1,1,1]) if node.get('type')=='array' else [1,1,1]
        if not isinstance(count,list) or len(count)!=3:
            raise ValueError('Array count must contain three positive integers.')
        product=1
        for n in count:
            if isinstance(n,bool) or not isinstance(n,(int,float)) or int(n)!=n or n<1:
                raise ValueError('Array count must contain three positive integers.')
            product *= int(n)
        if instances*product > 512:
            raise ValueError('Array instances exceed the local preview budget.')
        for child in node.get('children',[]):
            stack.append((child,depth+1,instances*product))
        if 'child' in node:
            stack.append((node['child'],depth+1,instances*product))


def get_scene(data):
    validate_budget(data)
    serialized=json.dumps(data,sort_keys=True,allow_nan=False,separators=(',',':'))
    key=hashlib.sha256(serialized.encode()).hexdigest()
    with CACHE_LOCK:
        if key in SCENE_CACHE:
            scene=SCENE_CACHE.pop(key)
            SCENE_CACHE[key]=scene
            return scene
    scene=Scene.from_dict(data)
    bounds=np.asarray(scene.bounds,dtype=np.float64)
    if bounds.shape!=(2,3) or not np.isfinite(bounds).all() or np.any(bounds[1]<=bounds[0]):
        raise ValueError('Scene bounds must be finite, with minimum below maximum.')
    if np.max(bounds[1]-bounds[0]) > 1.e5:
        raise ValueError('Scene bounds are too large for the interactive preview.')
    with CACHE_LOCK:
        SCENE_CACHE[key]=scene
        while len(SCENE_CACHE)>8:
            SCENE_CACHE.popitem(last=False)
    return scene


class Handler(BaseHTTPRequestHandler):
    server_version=f'TideForge/{__version__}'

    def allowed_origin(self):
        host=self.headers.get('Host','')
        allowed={f'127.0.0.1:{self.server.server_port}',f'localhost:{self.server.server_port}'}
        if host not in allowed:
            return False
        origin=self.headers.get('Origin')
        return origin is None or origin in {f'http://{h}' for h in allowed}

    def send(self,status,body,content_type='application/json',headers=None):
        self.send_response(status)
        self.send_header('Content-Type',content_type)
        self.send_header('Content-Length',str(len(body)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Content-Security-Policy',"default-src 'self'; img-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'")
        for key,value in (headers or {}).items():
            self.send_header(key,str(value))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError,ConnectionResetError):
            pass

    def error(self,message,status=400):
        self.send(status,json.dumps({'error':str(message)}).encode())

    def do_GET(self):
        if not self.allowed_origin():
            self.error('This studio accepts local browser requests only.',403); return
        path=urlsplit(self.path).path
        if path=='/api/health':
            self.send(200,json.dumps({'name':'Tide Forge','renderer':'NumPy CPU ray marcher','gpu':False}).encode()); return
        if path=='/api/presets':
            self.send(200,json.dumps(presets()).encode()); return
        if path=='/api/tools':
            self.send(200,json.dumps({'tools':tool_definitions()}).encode()); return
        files={'/':('index.html','text/html; charset=utf-8'),
               '/app.js':('app.js','application/javascript; charset=utf-8'),
               '/style.css':('style.css','text/css; charset=utf-8')}
        if path not in files:
            self.error('Not found.',404); return
        name,mime=files[path]
        self.send(200,(HERE/'studio'/name).read_bytes(),mime)

    def do_POST(self):
        if not self.allowed_origin():
            self.error('This studio accepts local browser requests only.',403); return
        try:
            length=int(self.headers.get('Content-Length','0'))
            if length<=0 or length>MAX_BODY:
                self.error('Request body must be between 1 byte and 512 KB.',413); return
            if self.headers.get('Content-Type','').split(';')[0]!='application/json':
                self.error('Send application/json.',415); return
            payload=json.loads(self.rfile.read(length))
            if not isinstance(payload,dict):
                raise ValueError('The request must be a JSON object.')
            scene=get_scene(payload.get('scene'))
            path=urlsplit(self.path).path
            if path=='/api/validate':
                inspect_document(scene)
                self.send(200,json.dumps({'valid':True,'bounds':np.asarray(scene.bounds).tolist()}).encode()); return
            if path=='/api/inspect':
                result=inspect_document(scene)
                self.send(200,json.dumps(result,allow_nan=False).encode()); return
            if path=='/api/analyze':
                with RENDER_LOCK:
                    result=analyze_document(scene,resolution=payload.get('resolution',24))
                self.send(200,json.dumps(result,allow_nan=False).encode()); return
            if path=='/api/probe':
                with RENDER_LOCK:
                    result=probe_document(scene,payload.get('points'))
                self.send(200,json.dumps(result,allow_nan=False).encode()); return
            if path=='/api/edit':
                with RENDER_LOCK:
                    result=apply_transaction(scene,payload.get('request'))
                    get_scene(result['scene'])
                self.send(200,json.dumps(result,allow_nan=False).encode()); return
            if path in ('/api/diagnostics', '/api/pick', '/api/feedback', '/api/construct'):
                with RENDER_LOCK:
                    name={'/api/diagnostics':'tide_diagnostics','/api/pick':'tide_pick',
                          '/api/feedback':'tide_feedback','/api/construct':'tide_construct'}[path]
                    result,png=call_tool(name,payload)
                    if path=='/api/construct':
                        get_scene(result['scene'])
                if png is not None:
                    result={**result,'image':{'mime_type':'image/png','encoding':'base64',
                                             'data':base64.b64encode(png).decode('ascii')}}
                self.send(200,json.dumps(result,allow_nan=False).encode()); return
            if path=='/api/render':
                width=int(payload.get('width',320)); height=int(payload.get('height',240))
                if not 64<=width<=960 or not 64<=height<=720 or width*height>480000:
                    raise ValueError('Preview size must be 64–960 by 64–720, up to 480,000 pixels.')
                if scene.primitive_work > 128:
                    raise ValueError('This scene exceeds the interactive budget of 128 primitive evaluations. Simplify arrays or use the offline renderer.')
                if scene.primitive_work * width * height > 12000000:
                    raise ValueError('Use Render preview for this scene; Refine view exceeds its interactive work budget.')
                with RENDER_LOCK:
                    png,stats=render_cpu(scene,payload.get('camera'),width,height,bool(payload.get('refined',False)))
                self.send(200,png,'image/png',{'X-Render-Ms':stats['milliseconds'],
                     'X-Ray-Hits':stats['hits'],'X-Ray-Steps':stats['steps']}); return
            if path=='/api/export':
                resolution=int(payload.get('resolution',96))
                if not 24<=resolution<=160:
                    raise ValueError('Mesh resolution must be between 24 and 160.')
                with RENDER_LOCK, tempfile.TemporaryDirectory(prefix='tide-forge-') as temp:
                    target=Path(temp)/'tide-forge.obj'
                    export_mesh(scene,target,resolution=resolution)
                    content=target.read_bytes()
                self.send(200,content,'text/plain; charset=utf-8',
                          {'Content-Disposition':'attachment; filename="tide-forge.obj"'}); return
            self.error('Not found.',404)
        except AgentError as exc:
            self.send(409 if exc.code=='stale_revision' else 400,
                      json.dumps(exc.as_dict(),allow_nan=False).encode())
        except (ValueError,TypeError,KeyError,OverflowError,AttributeError) as exc:
            self.error(str(exc))
        except Exception as exc:
            print(f'Preview error: {type(exc).__name__}: {exc}',flush=True)
            self.error('The scene could not be evaluated. Check its node fields and bounds.',500)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port',type=int,default=8040)
    args=parser.parse_args()
    if not 1024<=args.port<=65535:
        parser.error('port must be between 1024 and 65535')
    server=ThreadingHTTPServer(('127.0.0.1',args.port),Handler)
    server.daemon_threads=True
    print(f'Tide Forge · CPU studio · http://127.0.0.1:{args.port}',flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__=='__main__':
    main()
