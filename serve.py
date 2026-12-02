#!/usr/bin/env python3
"""Tide Forge: a local CSG studio with a NumPy CPU ray-marched preview.

Run: python serve.py --port 8040
The UI opens at http://127.0.0.1:8040. No GPU, WebGL, account or network
service is used by the modeler. This preview is not a path-traced render.
"""
from __future__ import annotations

import argparse
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import hashlib
import json
import math
from pathlib import Path
import tempfile
import threading
import time
from urllib.parse import urlsplit

import numpy as np
from PIL import Image

from forge_core import Scene, export_mesh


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
    return [{'id':key,'title':title,'subtitle':sub,
             'scene':{'version':1,'bounds':[[-4,-4,-4],[4,4,4]],
                      'materials':MATERIALS,'root':root}}
            for key,title,sub,root in [
                ('bore','Bore study','Three cuts. One continuous solid.',bore),
                ('bloom','Soft union','Blended forms with editable radii.',bloom),
                ('orbit','Orbital assembly','Nested rings and a hollow core.',orbit),
                ('lattice','Lattice crop','An array clipped by a sphere.',lattice)]]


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


def normalise(v):
    return v/np.maximum(np.linalg.norm(v,axis=-1,keepdims=True),1.e-10)


def _colors(scene, ids):
    palette=[]
    for material in scene.materials:
        if isinstance(material,dict):
            color=material.get('color',[.8,.8,.8])
        else:
            color=getattr(material,'color',[.8,.8,.8])
        palette.append(np.clip(np.asarray(color,dtype=np.float32)[:3],0,1))
    if not palette:
        palette=[[.8,.8,.8]]
    palette=np.asarray(palette,dtype=np.float32)
    return palette[np.clip(np.asarray(ids,dtype=np.int32),0,len(palette)-1)]**2.2


def render_cpu(scene, camera=None, width=320, height=240, refined=False):
    """Vectorized active-ray sphere tracing; no graphics API is involved."""
    started=time.perf_counter()
    camera=camera or {}
    bounds=np.asarray(scene.bounds,dtype=np.float32)
    center=np.mean(bounds,axis=0)
    diagonal=float(np.linalg.norm(bounds[1]-bounds[0]))
    radius=diagonal*.5
    yaw=float(camera.get('yaw',.65))
    pitch=np.clip(float(camera.get('pitch',.35)),-1.35,1.35)
    zoom=np.clip(float(camera.get('zoom',1)),.35,4)
    if not np.isfinite([yaw,pitch,zoom]).all():
        raise ValueError('Camera values must be finite.')
    position=center+radius*2.6*zoom*np.asarray([
        math.sin(yaw)*math.cos(pitch),-math.cos(yaw)*math.cos(pitch),math.sin(pitch)],np.float32)
    forward=normalise(center-position)
    right=normalise(np.cross(forward,[0,0,1])).astype(np.float32)
    up=np.cross(right,forward)
    x=(np.arange(width,dtype=np.float32)+.5)/width*2-1
    y=1-(np.arange(height,dtype=np.float32)+.5)/height*2
    xx,yy=np.meshgrid(x,y)
    fov=math.tan(math.radians(38)*.5)
    directions=normalise(forward+xx[...,None]*(width/height)*fov*right+
                         yy[...,None]*fov*up).reshape(-1,3).astype(np.float32)
    count=len(directions)
    epsilon=max(diagonal*.00028,1.e-5)
    margin=epsilon*8
    inv=1/np.where(np.abs(directions)<1.e-8,1.e-8,directions)
    t0=(bounds[0]-margin-position)*inv
    t1=(bounds[1]+margin-position)*inv
    near=np.maximum(np.min(np.stack([t0,t1]),axis=0).max(axis=1),0)
    far=np.max(np.stack([t0,t1]),axis=0).min(axis=1)
    active=np.flatnonzero(far>=near)
    distances=near.copy()
    hit=np.zeros(count,dtype=bool)
    iterations=0
    max_steps=128 if refined else 96
    for iterations in range(max_steps):
        if len(active)==0:
            break
        points=position+directions[active]*distances[active,None]
        values=np.asarray(scene.sample(points),dtype=np.float32)
        finite=np.isfinite(values)
        caught=(values<epsilon)&finite
        hit[active[caught]]=True
        keep=(~caught)&finite
        idx=active[keep]
        distances[idx]+=np.maximum(values[keep]*.62,epsilon*.5)
        active=idx[distances[idx]<far[idx]]
    # Quiet studio background and a ground plane give the solid a readable
    # silhouette without claiming physically based path-traced lighting.
    gradient=np.clip(directions[:,2]*.7+.5,0,1)[:,None]
    rgb=np.tile(np.array([.032,.053,.060],np.float32),(count,1))
    rgb=rgb*(1-gradient)+np.array([.012,.025,.030],np.float32)*gradient
    ground_z=float(bounds[0,2])+.03
    plane_t=(ground_z-position[2])/np.where(np.abs(directions[:,2])<1e-8,1e-8,directions[:,2])
    ground=(plane_t>0)&(directions[:,2]<-.001)&(~hit)
    gi=np.flatnonzero(ground)
    if len(gi):
        gp=position+directions[gi]*plane_t[gi,None]
        fade=np.exp(-np.linalg.norm(gp[:,:2]-center[:2],axis=1)/(radius*6))
        grid_scale=max(diagonal/12,.1)
        grid=np.minimum(np.abs((gp[:,0]/grid_scale+.5)%1-.5),
                        np.abs((gp[:,1]/grid_scale+.5)%1-.5))
        lines=np.clip(1-grid/.018,0,1)*.012*fade
        rgb[gi]=np.array([.039,.061,.064],np.float32)+lines[:,None]
        rgb[gi]*=(.72+.28*fade[:,None])
    indices=np.flatnonzero(hit)
    if len(indices):
        p=position+directions[indices]*distances[indices,None]
        dh=epsilon*1.4
        axes=np.eye(3,dtype=np.float32)*dh
        normals=np.stack([scene.sample(p+a)-scene.sample(p-a) for a in axes],axis=1)
        normals=normalise(normals).astype(np.float32)
        _,mat_ids=scene.sample_with_material(p)
        base=_colors(scene,mat_ids)
        key=normalise(np.asarray([-.5,-.7,1],np.float32))
        fill=normalise(np.asarray([.8,.4,.5],np.float32))
        kd=np.maximum(normals@key,0)
        fd=np.maximum(normals@fill,0)
        ao=np.ones(len(p),np.float32)
        for fraction,weight in ((.006,.36),(.025,.30),(.065,.20)):
            travel=diagonal*fraction
            field=scene.sample(p+normals*travel)
            ao-=np.maximum(0,travel-field)/travel*weight
        ao=np.clip(ao,.22,1)
        illumination=(.20+.85*kd+.23*fd)[:,None]
        shaded=base*illumination*ao[:,None]
        halfvec=normalise(key-directions[indices])
        spec=np.maximum(np.sum(normals*halfvec,axis=1),0)**45
        rim=np.maximum(np.sum(normals*normalise(np.array([.4,.8,.7])),axis=1),0)**3
        shaded+=spec[:,None]*.22+rim[:,None]*np.array([.03,.08,.065])
        rgb[indices]=shaded
    # Display-referred sRGB-like transfer; this preview does not use HDRI or
    # ray-traced indirect light. The builder's Cycles render is separate.
    pixels=np.asarray(np.clip(rgb,0,1)**(1/2.2)*255+.5,np.uint8).reshape(height,width,3)
    output=BytesIO()
    Image.fromarray(pixels).save(output,format='PNG',compress_level=3)
    return output.getvalue(), {'milliseconds':round((time.perf_counter()-started)*1000),
                              'hits':len(indices),'rays':count,
                              'steps':iterations+1,'width':width,'height':height}


class Handler(BaseHTTPRequestHandler):
    server_version='TideForge/0.1'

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
                self.send(200,json.dumps({'valid':True,'bounds':np.asarray(scene.bounds).tolist()}).encode()); return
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
