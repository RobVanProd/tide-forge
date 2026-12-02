"""THE TIDE ENGINE — original procedural sculpture, rendered on the CPU.

Run: blender -b --factory-startup -t 8 --python build_scene.py -- --preview
Geometry is generated separately with build_sdf.py. No external art assets.
"""
import argparse
import json
import math
import os
from pathlib import Path
import sys
import time

import bpy
import numpy as np
from mathutils import Vector

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from add_engine_details import build_details

argv = sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else []
parser = argparse.ArgumentParser()
parser.add_argument('--preview', action='store_true')
parser.add_argument('--camera', choices=['hero', 'detail', 'rear'], default='hero')
parser.add_argument('--samples', type=int, default=0)
parser.add_argument('--width', type=int, default=0)
parser.add_argument('--threads', type=int, default=8)
parser.add_argument('--save-only', action='store_true')
parser.add_argument('--output', default='')
args = parser.parse_args(argv)
started = time.perf_counter()
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)
for block in list(bpy.data.materials):
    bpy.data.materials.remove(block)

def collection(name):
    c=bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(c)
    return c

architecture=collection('Architecture and human scale')
environment=collection('Flooded exhibition hall')
shells=collection('Implicit CSG shell')

def move_to(obj, coll):
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    coll.objects.link(obj)
    return obj

def mat(name, color, metallic=0, roughness=.4, emission=0, textured=False):
    m=bpy.data.materials.new(name)
    m.diffuse_color=(*color,1)
    m.use_nodes=True
    nodes=m.node_tree.nodes
    p=nodes.get('Principled BSDF')
    p.inputs['Base Color'].default_value=(*color,1)
    p.inputs['Metallic'].default_value=metallic
    p.inputs['Roughness'].default_value=roughness
    if emission:
        p.inputs['Emission Color'].default_value=(*color,1)
        p.inputs['Emission Strength'].default_value=emission
    if textured:
        tex=nodes.new('ShaderNodeTexNoise')
        tex.inputs['Scale'].default_value=180 if metallic else 46
        tex.inputs['Detail'].default_value=3
        bump=nodes.new('ShaderNodeBump')
        bump.inputs['Strength'].default_value=.13
        bump.inputs['Distance'].default_value=.012 if metallic else .018
        m.node_tree.links.new(tex.outputs['Fac'],bump.inputs['Height'])
        m.node_tree.links.new(bump.outputs['Normal'],p.inputs['Normal'])
        ramp=nodes.new('ShaderNodeValToRGB')
        ramp.color_ramp.elements[0].position=.12
        ramp.color_ramp.elements[0].color=(*(v*.66 for v in color),1)
        ramp.color_ramp.elements[1].position=.85
        ramp.color_ramp.elements[1].color=(*color,1)
        m.node_tree.links.new(tex.outputs['Fac'],ramp.inputs[0])
        m.node_tree.links.new(ramp.outputs['Color'],p.inputs['Base Color'])
    return m

M={
 'ceramic':mat('Warm ivory | sintered ceramic',(.63,.68,.63),.08,.37,textured=True),
 'cut':mat('Fresh pale section edge',(.78,.75,.64),.06,.30),
 'inner':mat('Bronze lined pressure cavity',(.115,.044,.017),.72,.40,textured=True),
 'copper':mat('Satin aged copper',(.40,.16,.062),.88,.28,textured=True),
 'bronze':mat('Machined champagne bronze',(.57,.34,.135),.87,.25),
 'dark_metal':mat('Blue black steel',(.022,.039,.042),.82,.31,textured=True),
 'black':mat('Graphite basalt',(.018,.024,.028),.35,.29,textured=True),
 'teal':mat('Turquoise channel guide',(.015,.68,.58),.32,.23,emission=3.5),
 'warm_light':mat('Warm inspection light',(.95,.48,.12),0,.3,emission=3.5),
 'water':mat('Tidal glass water',(.008,.12,.115),.45,.12),
 'cloth':mat('Maintenance orange',(.55,.13,.025),.04,.73),
 'visor':mat('Dark polished visor',(.014,.033,.039),.72,.13),
}

def mesh_obj(name,verts,faces,material,coll=architecture,smooth=False):
    mesh=bpy.data.meshes.new(name+' mesh')
    mesh.from_pydata(verts,[],faces)
    mesh.update()
    obj=bpy.data.objects.new(name,mesh)
    coll.objects.link(obj)
    mesh.materials.append(material)
    if smooth:
        for f in mesh.polygons: f.use_smooth=True
    return obj

def cube(name,loc,scale,material,bevel=.025,coll=architecture):
    bpy.ops.mesh.primitive_cube_add(size=1,location=loc)
    o=bpy.context.object
    o.name=name
    o.dimensions=scale
    bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
    o.data.materials.append(material)
    move_to(o,coll)
    if bevel:
        b=o.modifiers.new('Soft manufactured edges','BEVEL')
        b.width=bevel;b.segments=2
        b=o.modifiers.new('Weighted corner normals','WEIGHTED_NORMAL')
    return o

def curve(name,pts,radius,material,coll=architecture,res=3):
    c=bpy.data.curves.new(name,'CURVE');c.dimensions='3D'
    c.resolution_u=1;c.bevel_depth=radius;c.bevel_resolution=res
    s=c.splines.new('POLY');s.points.add(len(pts)-1)
    for p,co in zip(s.points,pts):p.co=(*co,1)
    o=bpy.data.objects.new(name,c);coll.objects.link(o);c.materials.append(material)
    return o

def cyl_between(name,a,b,r,material,coll=architecture,verts=12):
    a,b=Vector(a),Vector(b)
    bpy.ops.mesh.primitive_cylinder_add(vertices=verts,radius=r,depth=(b-a).length,location=(a+b)/2)
    o=bpy.context.object;o.name=name;o.rotation_euler=(b-a).to_track_quat('Z','Y').to_euler()
    o.data.materials.append(material);move_to(o,coll)
    for f in o.data.polygons:f.use_smooth=True
    return o

def sphere(name,loc,scale,material,coll=architecture):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=20,ring_count=12,radius=1,location=loc)
    o=bpy.context.object;o.name=name;o.scale=scale;o.data.materials.append(material);move_to(o,coll)
    for f in o.data.polygons:f.use_smooth=True
    return o

def plaque(text,loc,size,material,rot=(math.pi/2,0,0)):
    c=bpy.data.curves.new('Engraving '+text,'FONT');c.body=text;c.size=size
    c.extrude=.001;c.align_x='CENTER';c.space_character=1.15
    o=bpy.data.objects.new(text,c);architecture.objects.link(o);o.location=loc;o.rotation_euler=rot
    c.materials.append(material)
    return o

print('BUILD implicit shell',flush=True)
data=np.load(ROOT/'geometry'/'nautilus_shell.npz')
shell=mesh_obj('Nautilus | subtracted swept implicit shell',data['vertices'],data['faces'],M['ceramic'],shells,True)
shell.data.materials.append(M['inner'])
shell.data.materials.append(M['cut'])
for p in shell.data.polygons:
    x,y,z=p.center
    cut_y=-.12+.045*x
    if y < cut_y+.075:
        p.material_index=2
    elif p.normal.y<-.1:
        p.material_index=1
shell['construction']='Union of swept ellipsoid fields, minus interior field and an oblique front halfspace'
shell['implicit_field_note']='Ellipsoid approximation; not a globally exact Euclidean signed distance'
shell['grid_spacing']=.045

print('BUILD mechanism',flush=True)
detail_stats=build_details(M)

# A broad dark cradle anchors the shell without adding a second dominant form.
base=cube('Flooded basalt foundation',(1,0,.31),(15.8,5.1,.48),M['black'],.12,environment)
cube('Bronze plinth reveal',(1,-2.55,.38),(15.4,.035,.075),M['bronze'],.01,environment)
curve('Foundation low guide light',[(-6.55,-2.59,.17),(8.4,-2.59,.17)],.014,M['teal'],environment,2)
for x,z in [(-3.4,2.1),(-1.8,1.35),(.1,1.12),(2.2,1.50)]:
    cube('Cast mounting saddle',(x,.25,(z+.55)/2),(.55,1.25,z-.55),M['dark_metal'],.075)
    cube('Saddle bearing pad',(x,.22,z),(.70,1.35,.16),M['bronze'],.04)

# Cast feet around the perimeter are readable only in the close view.
for x in [-5.6,-2.3,1,4.3,7.6]:
    for y in [-2,1.9]:
        cube('Perimeter anchoring pad',(x,y,.60),(.5,.45,.10),M['dark_metal'],.025)
        for dx in [-.14,.14]:
            cyl_between('Foundation bolt',(x+dx,y,.63),(x+dx,y,.69),.035,M['bronze'],verts=6)

def catwalk(name,points,width=.46,rail=True):
    # Every bridge segment gets a real steel deck, edge beams and handrails.
    for k in range(len(points)-1):
        a,b=Vector(points[k]),Vector(points[k+1]);d=b-a
        h=Vector((d.x,d.y,0)).normalized();side=Vector((-h.y,h.x,0))
        n=max(3,int(d.length/.11));verts=[];faces=[]
        for i in range(n):
            t=(i+.5)/n;p=a+d*t
            # Thin gaps leave a visible industrial grating rhythm.
            plank=cube(name+' grate',p,(width,d.length/n*.73,.035),M['dark_metal'],.004)
            plank.rotation_euler.z=math.atan2(d.y,d.x)-math.pi/2
        for sign in [-1,1]:
            edge_a=a+side*(width*.51*sign);edge_b=b+side*(width*.51*sign)
            curve(name+' edge beam',[edge_a-Vector((0,0,.035)),edge_b-Vector((0,0,.035))],.028,M['bronze'])
            if rail:
                for height in [.19,.36]:
                    curve(name+' rail',[edge_a+Vector((0,0,height)),edge_b+Vector((0,0,height))],.012,M['bronze'],res=2)
                for i in range(int(d.length/.47)+2):
                    p=edge_a+(edge_b-edge_a)*i/(int(d.length/.47)+1)
                    cyl_between(name+' baluster',p,p+Vector((0,0,.36)),.012,M['dark_metal'],verts=8)
        # Subtle recessed deck edge lights, not a neon outline everywhere.
        if k==0:
            for t in np.linspace(.10,.9,5):
                p=a+d*float(t)-side*width*.49+Vector((0,0,.025))
                sphere(name+' marker',p,(.025,.025,.010),M['warm_light'])

catwalk('Intake maintenance bridge',[(2.8,-.74,4.28),(7.3,-.74,4.28)],.48)
for x in [3.0,6.9]:
    cyl_between('Bridge diagonal brace',(x,-.65,4.22),(x-.45,.5,3.2),.05,M['dark_metal'])
catwalk('Lower service promenade',[(-4.65,-2.0,2.1),(2.7,-2.0,2.1)],.45)

# One readable stair links the two bridge levels.
a=Vector((2.7,-2.0,2.1));b=Vector((4.5,-.74,4.28));n=22
side=Vector((-(b-a).y,(b-a).x,0)).normalized()
for i in range(n):
    p=a+(b-a)*(i+.5)/n
    step=cube('Access stair tread',p,(.49,.125,.045),M['dark_metal'],.009)
    step.rotation_euler.z=math.atan2((b-a).y,(b-a).x)-math.pi/2
for sign in [-1,1]:
    aa=a+side*.27*sign;bb=b+side*.27*sign
    curve('Stair load bearing stringer',[aa-Vector((0,0,.08)),bb-Vector((0,0,.08))],.035,M['bronze'])
    curve('Stair handrail',[aa+Vector((0,0,.36)),bb+Vector((0,0,.36))],.014,M['bronze'])
    for t in np.linspace(0,1,7):
        p=aa+(bb-aa)*float(t);cyl_between('Stair post',p,p+Vector((0,0,.36)),.012,M['dark_metal'],verts=8)

def worker(name,pos,angle=0,gesture=False):
    # Human dimensions are consistent; one scene unit represents 3 metres.
    origin=Vector(pos);height=.57
    def P(x,y,z):
        return origin+Vector((x*math.cos(angle)-y*math.sin(angle),x*math.sin(angle)+y*math.cos(angle),z))
    for s in [-1,1]:
        hip=P(.047*s,0,.25);knee=P(.057*s,-.005,.125);foot=P(.057*s,-.015,.035)
        cyl_between(name+' thigh',hip,knee,.035,M['cloth'])
        cyl_between(name+' shin',knee,foot,.027,M['cloth'])
        sphere(name+' boot',P(.057*s,-.025,.025),(.039,.066,.026),M['dark_metal'])
    torso=sphere(name+' work coat',P(0,0,.35),(.092,.050,.125),M['cloth'])
    sphere(name+' collar',P(0,0,.455),(.049,.04,.020),M['dark_metal'])
    sphere(name+' helmet',P(0,0,.515),(.055,.050,.060),M['cut'])
    sphere(name+' visor',P(0,-.040,.514),(.039,.018,.025),M['visor'])
    for s in [-1,1]:
        shoulder=P(.082*s,0,.425);elbow=P(.12*s,-.018,.32)
        hand=P(.11*s,-.05,.255)
        if gesture and s==1:elbow=P(.145,-.02,.43);hand=P(.17,-.07,.49)
        cyl_between(name+' upper sleeve',shoulder,elbow,.027,M['cloth'])
        cyl_between(name+' cuff',elbow,hand,.021,M['cloth'])
        sphere(name+' glove',hand,(.022,.020,.025),M['dark_metal'])
    # Reflective vest stripe at chest height.
    cube(name+' vest reflective stripe',P(0,-.049,.372),(.14,.007,.022),M['cut'],.003)

worker('Engineer A',(5.95,-.77,4.31),-.15,True)
worker('Engineer B',(-2.70,-1.99,2.13),.15)
worker('Engineer C',(1.85,-2.0,2.13),-.4)

# Instrument panel next to the upper technician.
cube('Intake control pedestal',(6.5,-.64,4.53),(.25,.20,.42),M['dark_metal'],.025)
cube('Small status display',(6.5,-.749,4.67),(.18,.008,.13),M['teal'],.005)
for k in range(3):
    curve('Readout scan line',[(6.43,-.759,4.64+.027*k),(6.55,-.759,4.64+.027*k)],.004,M['cut'],res=1)
cube('Station identifier plate',(7.95,-1.4,.72),(.86,.07,.24),M['dark_metal'],.012)
plaque('T I D E  /  0 1',(7.95,-1.443,.69),.09,M['bronze'])

# The water plane uses true reflected geometry. A very small normal variation
# spreads the reflection without turning a still pool into an ocean.
floor=mat('Black tidal pool',(.013,.028,.033),.65,.20)
ns=floor.node_tree.nodes;ls=floor.node_tree.links;p=ns.get('Principled BSDF')
noise=ns.new('ShaderNodeTexNoise');noise.inputs['Scale'].default_value=.75
noise.inputs['Detail'].default_value=2;noise.inputs['Roughness'].default_value=.56
coords=ns.new('ShaderNodeTexCoord');mapping=ns.new('ShaderNodeVectorMath');mapping.operation='MULTIPLY'
mapping.inputs[1].default_value=(1,5.4,1)
ls.new(coords.outputs['Generated'],mapping.inputs[0])
# World-space position gives a stable wavelength independent of plane size.
geo=ns.new('ShaderNodeNewGeometry');ls.new(geo.outputs['Position'],mapping.inputs[0]);ls.new(mapping.outputs[0],noise.inputs[0])
bump=ns.new('ShaderNodeBump');bump.inputs['Strength'].default_value=.16;bump.inputs['Distance'].default_value=.035
ls.new(noise.outputs['Fac'],bump.inputs['Height']);ls.new(bump.outputs['Normal'],p.inputs['Normal'])
cube('Endless reflecting tidal pool',(0,0,-.12),(200,200,.16),floor,0,environment)

# A quiet architectural backdrop gives the object a believable exhibition hall.
wallmat=mat('Deep charcoal exhibition concrete',(.005,.009,.012),.08,.78,textured=True)
cube('Monolithic rear wall',(0,12.0,15),(95,.45,32),wallmat,.02,environment)
for x in [-20,-12,-4,4,12,20]:
    cube('Fine concrete shutter seam',(x,11.76,15),(.025,.025,30),M['black'],0,environment)

def area(name,loc,target,energy,color,size,size_y=None):
    d=bpy.data.lights.new(name,'AREA');d.energy=energy;d.color=color
    d.shape='RECTANGLE' if size_y else 'DISK';d.size=size
    if size_y:d.size_y=size_y
    o=bpy.data.objects.new(name,d);environment.objects.link(o);o.location=loc
    o.rotation_euler=(Vector(target)-o.location).to_track_quat('-Z','Y').to_euler()
    return o

area('Large warm softbox',(-8,-10,19),(0,0,6.5),4800,(1,.81,.61),10,8)
area('Broad front fill',(3,-12,11),(1,0,7),1700,(.62,.83,1),9,9)
area('High rim strip',(2,5,18),(0,0,8),6500,(.77,.89,1),8,3)
area('Copper glancing light',(12,-3,11),(3,0,7),1900,(1,.50,.20),7,3)
area('Violet lower edge',(-9,2,7),(0,0,6),1100,(.32,.30,1),5,6)
area('Chamber turquoise bounce',(.5,-1.5,8.9),(0,.9,8.5),80,(.12,1,.85),2,2)
area('Intake work light',(5.2,-1.3,6.5),(5.3,.7,5.5),45,(.25,1,.85),1.6,1.6)

world=bpy.context.scene.world
world.use_nodes=True
world.node_tree.nodes['Background'].inputs[0].default_value=(.035,.055,.07,1)
world.node_tree.nodes['Background'].inputs[1].default_value=.25

def camera(name,loc,target,lens):
    d=bpy.data.cameras.new(name);o=bpy.data.objects.new(name,d);bpy.context.scene.collection.objects.link(o)
    o.location=loc;o.rotation_euler=(Vector(target)-o.location).to_track_quat('-Z','Y').to_euler()
    d.lens=lens;d.clip_end=500
    return o

cameras={
 'hero':camera('Camera | HERO',(18,-36,18.3),(.7,0,6.5),63),
 'detail':camera('Camera | INTAKE',(11.5,-14.5,9.0),(4.0,.0,6.5),68),
 'rear':camera('Camera | REVERSE',(-20,30,18.5),(0,0,6.5),65),
}
s=bpy.context.scene;s.camera=cameras[args.camera]
s.render.engine='CYCLES';s.cycles.device='CPU'
try:
    s.cycles.denoiser='OPENIMAGEDENOISE'
    s.cycles.use_denoising=True
    s.cycles.denoising_use_gpu=False
except TypeError:
    s.cycles.use_denoising=False
    print('This Blender build has no integrated denoiser; rendering raw CPU samples',flush=True)
s.cycles.samples=args.samples or (24 if args.preview else 96)
s.cycles.use_adaptive_sampling=True;s.cycles.adaptive_threshold=.035 if args.preview else .023
s.cycles.max_bounces=8;s.cycles.diffuse_bounces=3;s.cycles.glossy_bounces=4;s.cycles.transmission_bounces=4
s.cycles.volume_bounces=0;s.cycles.sample_clamp_indirect=3
s.render.threads_mode='FIXED';s.render.threads=max(1,min(64,args.threads))
s.render.resolution_x=args.width or (960 if args.preview else 2400)
s.render.resolution_y=round(s.render.resolution_x*(.75 if args.camera=='hero' else 2/3))
s.render.resolution_percentage=100
s.render.image_settings.file_format='PNG';s.render.image_settings.color_mode='RGB';s.render.image_settings.color_depth='8'
s.render.film_transparent=False
s.view_settings.view_transform='AgX'
s.view_settings.look='AgX - Medium High Contrast'
s.view_settings.exposure=.23
s.render.use_file_extension=True

# Restrained optical bloom. All geometry and illumination remain path traced.
s.use_nodes=True;ns=s.node_tree.nodes;ns.clear()
rl=ns.new('CompositorNodeRLayers');gl=ns.new('CompositorNodeGlare');gl.glare_type='FOG_GLOW';gl.quality='HIGH'
gl.threshold=2;gl.size=7;gl.mix=-.93
out=ns.new('CompositorNodeComposite');s.node_tree.links.new(rl.outputs['Image'],gl.inputs['Image']);s.node_tree.links.new(gl.outputs['Image'],out.inputs['Image'])

# A slow rotor and camera arc are saved for optional future animation.
s.frame_start=1;s.frame_end=120;s.render.fps=24
for name in detail_stats.get('rotor_axes',[]):
    o=bpy.data.objects.get(name)
    if o:
        o.rotation_euler.y=0;o.keyframe_insert(data_path='rotation_euler',frame=1,index=1)
        o.rotation_euler.y=.9;o.keyframe_insert(data_path='rotation_euler',frame=120,index=1)
s.frame_set(1)

output=Path(args.output) if args.output else ROOT/'renders'/('tide_engine_'+args.camera+('_preview' if args.preview else '')+'.png')
output.parent.mkdir(parents=True,exist_ok=True)
s.render.filepath=str(output)
blend_path=ROOT/'Tide_Engine.blend'
if args.camera=='hero':
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path),compress=True)
stats={'title':'The Tide Engine','renderer':'Blender Cycles','blender_version':bpy.app.version_string,
       'device':s.cycles.device,'denoiser':'OpenImageDenoise CPU' if s.cycles.use_denoising else 'none','threads':s.render.threads,
       'resolution':[s.render.resolution_x,s.render.resolution_y],'max_samples':s.cycles.samples,
       'adaptive_threshold':s.cycles.adaptive_threshold,'objects':len(bpy.data.objects),
       'mesh_vertices':sum(len(o.data.vertices) for o in bpy.data.objects if o.type=='MESH'),
       'mesh_polygons':sum(len(o.data.polygons) for o in bpy.data.objects if o.type=='MESH'),
       'camera':args.camera,'geometry_build_seconds':round(time.perf_counter()-started,3),
       'mechanism':detail_stats,'external_art_assets':False}
print('BUILD_STATS',json.dumps(stats),flush=True)
if not args.save_only:
    rt=time.perf_counter();bpy.ops.render.render(write_still=True)
    stats['render_seconds']=round(time.perf_counter()-rt,3)
    stats['image_bytes']=output.stat().st_size
    output.with_suffix('.json').write_text(json.dumps(stats,indent=2))
    if not args.preview:
        s.render.image_settings.file_format='OPEN_EXR'
        s.render.image_settings.color_depth='32'
        bpy.data.images['Render Result'].save_render(str(output.with_suffix('.exr')),scene=s)
        s.render.image_settings.file_format='PNG'
        s.render.image_settings.color_depth='8'
    print('RENDER_STATS',json.dumps(stats),flush=True)
