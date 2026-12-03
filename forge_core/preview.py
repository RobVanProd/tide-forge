"""Headless, deterministic NumPy preview shared by the local UI and agent tools.

``render_cpu`` returns PNG bytes and JSON-compatible statistics including the
resolved world camera. This is direct lighting and ambient occlusion, not a
path tracer. Pixel data is deterministic; measured wall time is not.
"""

from __future__ import annotations

from io import BytesIO
import time

import numpy as np
from PIL import Image

from .camera import camera_rays, resolve_camera


def normalise(v):
    return v/np.maximum(np.linalg.norm(v,axis=-1,keepdims=True),1.e-10)


def _colors(scene, ids):
    palette=[]
    for material in scene.materials:
        if isinstance(material,dict):
            color=material.get('color',[.76,.8,.78])
        else:
            color=getattr(material,'color',[.76,.8,.78])
        palette.append(np.clip(np.asarray(color,dtype=np.float32)[:3],0,1))
    if not palette:
        palette=[[.8,.8,.8]]
    palette=np.asarray(palette,dtype=np.float32)
    return palette[np.clip(np.asarray(ids,dtype=np.int32),0,len(palette)-1)]**2.2


def render_cpu(scene, camera=None, width=320, height=240, refined=False):
    """Vectorized active-ray sphere tracing; no graphics API is involved."""
    started=time.perf_counter()
    if camera is None:
        camera = scene.document.get('camera')
    camera = resolve_camera(scene.bounds, camera, width, height)
    width, height = int(width), int(height)
    bounds=np.asarray(scene.bounds,dtype=np.float64)
    center=np.mean(bounds,axis=0)
    diagonal=float(np.linalg.norm(bounds[1]-bounds[0]))
    radius=diagonal*.5
    origins,directions=camera_rays(camera,width,height)
    count=len(directions)
    epsilon=max(diagonal*.00028,1.e-5)
    margin=epsilon*8
    # Parallel rays need exact slab handling: replacing zero directions by a
    # small positive value loses their sign and can create false box hits.
    parallel=np.abs(directions)<1.e-14
    safe_direction=np.where(parallel,1.,directions)
    t0=(bounds[0]-margin-origins)/safe_direction
    t1=(bounds[1]+margin-origins)/safe_direction
    axis_near=np.where(parallel,-np.inf,np.minimum(t0,t1))
    axis_far=np.where(parallel,np.inf,np.maximum(t0,t1))
    outside=np.any(parallel&((origins<bounds[0]-margin)|(origins>bounds[1]+margin)),axis=1)
    near=np.maximum(axis_near.max(axis=1),0)
    far=np.where(outside,-np.inf,axis_far.min(axis=1))
    active=np.flatnonzero(far>=near)
    distances=near.copy()
    hit=np.zeros(count,dtype=bool)
    iterations=0
    max_steps=128 if refined else 96
    for iterations in range(max_steps):
        if len(active)==0:
            break
        points=origins[active]+directions[active]*distances[active,None]
        values=np.asarray(scene.sample(points),dtype=np.float64)
        finite=np.isfinite(values)
        caught=(np.abs(values)<epsilon)&finite
        hit[active[caught]]=True
        keep=(~caught)&finite
        idx=active[keep]
        distances[idx]+=np.maximum(np.abs(values[keep])*.62,epsilon*.5)
        active=idx[distances[idx]<far[idx]]
    # Quiet studio background and a ground plane give the solid a readable
    # silhouette without claiming physically based path-traced lighting.
    gradient=np.clip(directions[:,2]*.7+.5,0,1)[:,None]
    rgb=np.tile(np.array([.032,.053,.060],np.float32),(count,1))
    rgb=rgb*(1-gradient)+np.array([.012,.025,.030],np.float32)*gradient
    ground_z=float(bounds[0,2])+.03
    plane_t=(ground_z-origins[:,2])/np.where(np.abs(directions[:,2])<1e-8,1e-8,directions[:,2])
    ground=(plane_t>0)&(directions[:,2]<-.001)&(~hit)
    gi=np.flatnonzero(ground)
    if len(gi):
        gp=origins[gi]+directions[gi]*plane_t[gi,None]
        fade=np.exp(-np.linalg.norm(gp[:,:2]-center[:2],axis=1)/(radius*6))
        grid_scale=max(diagonal/12,.1)
        grid=np.minimum(np.abs((gp[:,0]/grid_scale+.5)%1-.5),
                        np.abs((gp[:,1]/grid_scale+.5)%1-.5))
        lines=np.clip(1-grid/.018,0,1)*.012*fade
        rgb[gi]=np.array([.039,.061,.064],np.float32)+lines[:,None]
        rgb[gi]*=(.72+.28*fade[:,None])
    indices=np.flatnonzero(hit)
    if len(indices):
        p=origins[indices]+directions[indices]*distances[indices,None]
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
                              'steps':iterations+1,'width':width,'height':height,
                              'unresolved_rays':len(active),'camera':camera}
