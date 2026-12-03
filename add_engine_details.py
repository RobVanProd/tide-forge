"""Procedural internal machinery for THE TIDE ENGINE.

Original mesh/curve construction.  All geometry is built in world coordinates;
the caller supplies materials and owns the scene, lights, camera and renderer.
"""

import math
import bpy
import numpy as np
from mathutils import Vector


def build_details(materials):
    """Build the restrained copper mechanism; return stats and useful locations."""
    collection = bpy.data.collections.get("Mechanism")
    if collection is None:
        collection = bpy.data.collections.new("Mechanism")
        bpy.context.scene.collection.children.link(collection)
    made = []

    def material(key):
        return materials.get(key, materials.get("copper"))

    def mesh_object(name, verts, faces, mat, smooth=True):
        mesh = bpy.data.meshes.new(name + "_Mesh")
        mesh.from_pydata(verts, [], faces)
        mesh.update()
        obj = bpy.data.objects.new(name, mesh)
        collection.objects.link(obj)
        if mat is not None:
            mesh.materials.append(mat)
        if smooth:
            for poly in mesh.polygons:
                poly.use_smooth = True
        made.append(obj)
        return obj

    def tube(name, points, radius, mat, sides=8):
        points = np.asarray(points, dtype=float)
        radii = np.full(len(points), radius) if np.isscalar(radius) else np.asarray(radius)
        verts, faces = [], []
        previous = None
        for i, p in enumerate(points):
            tangent = points[min(i + 1, len(points) - 1)] - points[max(i - 1, 0)]
            tangent /= np.linalg.norm(tangent)
            reference = np.array([0.0, 1.0, 0.0])
            if abs(float(np.dot(reference, tangent))) > 0.9:
                reference = np.array([1.0, 0.0, 0.0])
            normal = np.cross(tangent, reference)
            normal /= np.linalg.norm(normal)
            if previous is not None and np.dot(normal, previous) < 0:
                normal = -normal
            binormal = np.cross(tangent, normal)
            previous = normal
            for j in range(sides):
                a = math.tau * j / sides
                v = p + radii[i] * (normal * math.cos(a) + binormal * math.sin(a))
                verts.append(tuple(v))
            if i:
                for j in range(sides):
                    a = (i - 1) * sides + j
                    b = (i - 1) * sides + (j + 1) % sides
                    c = i * sides + (j + 1) % sides
                    d = i * sides + j
                    faces.append((a, b, c, d))
        faces += [tuple(reversed(range(sides))),
                  tuple((len(points) - 1) * sides + j for j in range(sides))]
        return mesh_object(name, verts, faces, mat)

    def torus(name, center, major, minor, mat, segments=96, sides=12):
        cx, cy, cz = center
        verts, faces = [], []
        for i in range(segments):
            a = math.tau * i / segments
            for j in range(sides):
                b = math.tau * j / sides
                rr = major + minor * math.cos(b)
                verts.append((cx + rr * math.cos(a), cy + minor * math.sin(b), cz + rr * math.sin(a)))
        for i in range(segments):
            for j in range(sides):
                faces.append((i*sides+j, i*sides+(j+1)%sides,
                              ((i+1)%segments)*sides+(j+1)%sides, ((i+1)%segments)*sides+j))
        return mesh_object(name, verts, faces, mat)

    def annulus(name, center, outer, inner, depth, mat, segments=96, bevel=0.0):
        cx, cy, cz = center
        verts, faces = [], []
        for yy, rr in ((cy-depth/2, outer), (cy-depth/2, inner),
                       (cy+depth/2, outer), (cy+depth/2, inner)):
            verts += [(cx+rr*math.cos(math.tau*i/segments), yy,
                       cz+rr*math.sin(math.tau*i/segments)) for i in range(segments)]
        for i in range(segments):
            j = (i+1) % segments
            faces.extend(((i,j,segments+j,segments+i),
                          (2*segments+j,2*segments+i,3*segments+i,3*segments+j),
                          (j,i,2*segments+i,2*segments+j),
                          (segments+i,segments+j,3*segments+j,3*segments+i)))
        obj = mesh_object(name, verts, faces, mat, smooth=False)
        if bevel:
            mod = obj.modifiers.new("Machined edge radius", "BEVEL")
            mod.width = bevel
            mod.segments = 2
            mod.limit_method = 'ANGLE'
        return obj

    def cylinders_y(name, centers, radii, depth, mat, sides=12):
        verts, faces = [], []
        for index, (cx, cy, cz) in enumerate(centers):
            rr = radii if np.isscalar(radii) else radii[index]
            start = len(verts)
            for yy in (cy-depth/2, cy+depth/2):
                verts += [(cx+rr*math.cos(math.tau*j/sides), yy,
                           cz+rr*math.sin(math.tau*j/sides)) for j in range(sides)]
            faces.extend((tuple(start+j for j in range(sides)),
                          tuple(start+sides+j for j in reversed(range(sides)))))
            for j in range(sides):
                k = (j+1) % sides
                faces.append((start+j,start+sides+j,start+sides+k,start+k))
        return mesh_object(name, verts, faces, mat, smooth=False)

    def ellipsoid(name, center, radii, mat, segments=48, rings=20):
        cx,cy,cz=center
        rx,ry,rz=radii
        verts,faces=[],[]
        for i in range(rings+1):
            p=math.pi*i/rings
            for j in range(segments):
                a=math.tau*j/segments
                verts.append((cx+rx*math.sin(p)*math.cos(a),
                              cy+ry*math.cos(p),cz+rz*math.sin(p)*math.sin(a)))
        for i in range(rings):
            for j in range(segments):
                faces.append((i*segments+j,i*segments+(j+1)%segments,
                              (i+1)*segments+(j+1)%segments,(i+1)*segments+j))
        return mesh_object(name,verts,faces,mat)

    def spiral(theta):
        rr=5.9*math.exp(.145*(theta+.45))
        xx, zz=rr*math.cos(theta),8.4+rr*math.sin(theta)
        # This normal points outwards from the logarithmic-spiral canal.
        normal=np.array([math.cos(theta)+.145*math.sin(theta),0,
                         math.sin(theta)-.145*math.cos(theta)])
        normal/=np.linalg.norm(normal)
        return rr,np.array([xx,0,zz]),normal

    # A thin service conduit follows the inner wall.  Its luminous seam sits
    # proud of the bronze instead of being hidden inside an opaque tube.
    theta_inner=-.45-4*math.pi
    theta_outer=-.45
    duct_points,light_points,radii=[],[],[]
    for theta in np.linspace(theta_inner+.12,theta_outer-.18,560):
        rr,point,normal=spiral(float(theta))
        interior=.35*rr+.10
        point=point-normal*(.62*interior)
        yy=.11+.045*point[0]
        duct_points.append((point[0],yy+.05,point[2]))
        light_points.append((point[0],yy-.145-.01*rr,point[2]))
        radii.append(.082+.011*rr)
    tube("Continuous spiral pressure conduit",duct_points,radii,material("bronze"),12)
    tube("Turquoise conduit witness seam",light_points,.026,material("teal"),8)

    # Rear half-ellipse cross ribs reinforce the cavity.  The arch retreats in Y,
    # leaving the face open; it is deliberately not a wall across every chamber.
    shoes=[]
    for index,theta in enumerate(np.linspace(theta_inner+.32,theta_outer-.52,24)):
        rr,point,normal=spiral(float(theta))
        aa=.35*rr+.055
        bb=.75+.22*rr-.29
        pts=[]
        for p in np.linspace(0,math.pi,58):
            offset=normal*(aa*math.cos(p))
            xx=point[0]+offset[0]
            zz=point[2]+offset[2]
            yy=-.02+.045*xx+bb*math.sin(p)
            pts.append((xx,yy,zz))
        tube("Curved copper septum %02d"%index,pts,.035+.0075*rr,material("copper"),8)
        for p in (pts[0],pts[-1]):
            shoes.append((p[0],p[1]+.025,p[2]))
    cylinders_y("Septum anchor shoes",shoes,.085,.10,material("dark_metal"),12)
    cylinders_y("Septum anchor pins",[(x,y-.07,z) for x,y,z in shoes],.035,.055,material("bronze"),8)

    # Three shallow copper vessels are mounted on large rear chamber walls.
    # End caps and bands make these pressure components, not unrelated spheres.
    vessel_locations=[]
    for index,theta in enumerate((-1.65,-2.5,-3.36)):
        rr,p,n=spiral(theta)
        p=p+n*(.16*rr)
        p[1]=.72+.07*rr
        vessel_locations.append(tuple(p))
        # Y-axis vessels have a dark nose and two copper retaining bands.
        ellipsoid("Recessed accumulator %02d"%index,p,(.20+.035*rr,.44,.20+.035*rr),material("dark_metal"),32,14)
        torus("Accumulator rim %02d"%index,(p[0],p[1]-.32,p[2]),.18+.035*rr,.032,material("copper"),48,8)
        torus("Accumulator back band %02d"%index,(p[0],p[1]+.20,p[2]),.20+.035*rr,.027,material("bronze"),48,8)
        cylinders_y("Accumulator instrument %02d"%index,[(p[0],p[1]-.435,p[2])],.054,.022,material("teal"),16)

    rotor_axes=[]

    def rotor(label,center,radius,blade_count):
        cx,cy,cz=center
        scale=radius/1.60
        # Derive mating planes from the flange instead of independently placing
        # each ring.  Keep the front silhouette and casing rear plane unchanged.
        flange_center=cy-.19*scale
        flange_depth=.105*scale
        flange_front=flange_center-flange_depth/2
        flange_back=flange_center+flange_depth/2
        casing_back=cy+.39*scale
        casing_depth=casing_back-flange_back
        bore=radius*.925
        bolt_depth=.061*scale
        rear_ring_minor=.066*scale
        # The casing, flange and rings remain fixed while the blades may rotate.
        # The shared flange bore leaves positive clearance to the .915R blade
        # tips, including the polygonal casing's smaller face apothem.
        annulus(label+" structural casing",(cx,(flange_back+casing_back)/2,cz),radius*1.105,bore,
                casing_depth,material("dark_metal"),96,.025*scale)
        annulus(label+" copper front flange",(cx,flange_center,cz),radius*1.08,bore,
                flange_depth,material("copper"),128,.018*scale)
        torus(label+" inner rolled lip",(cx,cy-.265*scale,cz),radius*.935,.044*scale,material("bronze"),128,12)
        torus(label+" outer rolled lip",(cx,cy-.245*scale,cz),radius*1.07,.026*scale,material("bronze"),128,8)
        torus(label+" rear pressure ring",(cx,casing_back+rear_ring_minor,cz),radius*1.015,rear_ring_minor,material("copper"),96,12)
        bolt_count=32 if radius>1 else 18
        bolt_centers=[]
        for j in range(bolt_count):
            a=math.tau*j/bolt_count
            bolt_centers.append((cx+radius*1.009*math.cos(a),flange_front-bolt_depth/2,
                                 cz+radius*1.009*math.sin(a)))
        cylinders_y(label+" flange fasteners",bolt_centers,.043*scale,bolt_depth,material("dark_metal"),6)
        # Four warm inspection markers break the ring's repetition without
        # covering the mechanism with bright display elements.
        markers=[]
        for a in (.35,1.92,3.49,5.06):
            markers.append((cx+radius*1.012*math.cos(a),cy-.318*scale,
                            cz+radius*1.012*math.sin(a)))
        cylinders_y(label+" inspection markers",markers,.019*scale,.02*scale,material("warm_light"),12)

        # A single mesh contains genuine swept, cambered, thick blades.
        verts,faces=[],[]
        span_steps,chord_steps=14,5
        for blade in range(blade_count):
            start=len(verts)
            base=math.tau*blade/blade_count
            row=chord_steps+1
            layer=(span_steps+1)*row
            for side in (-1,1):
                for i in range(span_steps+1):
                    t=i/span_steps
                    rr=radius*(.18+.735*t)
                    sweep=.46*(t**1.3)
                    width=(math.tau/blade_count)*(.42+.20*t)
                    for j in range(chord_steps+1):
                        v=2*j/chord_steps-1
                        angle=base+sweep+v*width/2
                        yy=cy+scale*(.12*(t-.5)+.16*v*(.2+.8*t)+
                                    .105*(1-v*v)*math.sin(math.pi*t)+side*.017)
                        verts.append((cx+rr*math.cos(angle),yy,cz+rr*math.sin(angle)))
            for side_index in range(2):
                off=start+side_index*layer
                for i in range(span_steps):
                    for j in range(chord_steps):
                        quad=(off+i*row+j,off+i*row+j+1,off+(i+1)*row+j+1,off+(i+1)*row+j)
                        faces.append(quad if side_index else tuple(reversed(quad)))
            # Close every outer edge so each blade is a solid curved part.
            boundary=list(range(row))
            boundary += [i*row+chord_steps for i in range(1,span_steps+1)]
            boundary += [span_steps*row+j for j in range(chord_steps-1,-1,-1)]
            boundary += [i*row for i in range(span_steps-1,0,-1)]
            for i,a in enumerate(boundary):
                b=boundary[(i+1)%len(boundary)]
                faces.append((start+a,start+b,start+layer+b,start+layer+a))
        blade_object=mesh_object(label+" swept turbine blades",verts,faces,material("copper"))
        spinning=[blade_object]
        spinning.append(ellipsoid(label+" central bearing dome",(cx,cy-.045*scale,cz),
                                  (.31*scale,.25*scale,.31*scale),material("bronze")))
        spinning.append(torus(label+" bearing collar",(cx,cy+.02*scale,cz),.325*scale,.044*scale,material("dark_metal"),72,12))
        spinning.append(torus(label+" bearing inlay",(cx,cy-.252*scale,cz),.123*scale,.015*scale,material("teal"),64,8))
        spinning.append(cylinders_y(label+" axis cap",[(cx,cy-.29*scale,cz)],.096*scale,.027*scale,material("dark_metal"),32))
        # Rear structural supports stay still, visible in the blade gaps.
        for j in range(5):
            a=math.tau*j/5+.23
            pts=[]
            for t in np.linspace(0,1,18):
                rr=radius*(.19+.73*t)
                aa=a-.16*t
                pts.append((cx+rr*math.cos(aa),cy+.37*scale,cz+rr*math.sin(aa)))
            tube(label+" rear stay %02d"%j,pts,.045*scale,material("dark_metal"),8)

        axis=bpy.data.objects.new("Rotor_"+label.replace(" ","_")+"_Assembly",None)
        collection.objects.link(axis)
        axis.location=center
        axis.empty_display_type='ARROWS'
        axis.empty_display_size=.4*scale
        bpy.context.view_layer.update()
        for obj in spinning:
            world_matrix=obj.matrix_world.copy()
            obj.parent=axis
            obj.matrix_world=world_matrix
        rotor_axes.append(axis.name)
        return axis

    main_r,main_p,main_n=spiral(theta_outer)
    intake_center=(float(main_p[0]),.34,float(main_p[2]))
    rotor("Intake",intake_center,1.60,19)
    small_r,small_p,small_n=spiral(-6.15)
    secondary_center=(float(small_p[0]),.29,float(small_p[2]))
    rotor("Recirculation",secondary_center,.58,15)

    # Short flanged auxiliary connectors at the intake attach the thin service
    # conduit to its casing, keeping the installation readable as one system.
    for j,a in enumerate((2.0,2.55)):
        xx=intake_center[0]+1.82*math.cos(a)
        zz=intake_center[2]+1.82*math.sin(a)
        torus("Intake auxiliary flange %d"%j,(xx,.28,zz),.115,.025,material("bronze"),40,8)
        cylinders_y("Intake auxiliary core %d"%j,[(xx,.39,zz)],.088,.25,material("dark_metal"),20)

    stats={
        "objects":len(made),
        "vertices":sum(len(obj.data.vertices) for obj in made if obj.type=='MESH'),
        "faces":sum(len(obj.data.polygons) for obj in made if obj.type=='MESH'),
        "rotor_axes":rotor_axes,
        "intake_center":intake_center,
        "secondary_center":secondary_center,
        "intake_radius":1.60,
        "vessel_locations":vessel_locations,
        "duct_endpoint":tuple(duct_points[-1]),
        "spiral_center":(0.0,0.0,8.4),
    }
    return stats


if __name__ == "__main__":
    # A quick, optional construction smoke check.  Never resets an existing scene.
    import json
    dummy={}
    for key in ("copper","bronze","dark_metal","teal","warm_light","ceramic","water","black"):
        mat=bpy.data.materials.new("Test_"+key)
        dummy[key]=mat
    print("TIDE_MECHANISM_STATS="+json.dumps(build_details(dummy)))
