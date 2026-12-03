"""Fixed Blender-side CPU rendering bridge. Invoke through render_cpu.py.

Inputs are JSON settings plus numeric NPZ arrays. This script is deliberately
separate from the field compiler because Blender's Python need not have SciPy,
scikit-image or trimesh installed.
"""

import itertools
import json
import math
from pathlib import Path
import sys
import time

import bpy
from mathutils import Matrix, Vector
import numpy as np

# Blender starts this as a script, not as a package. The shared camera helper
# only needs Python/NumPy; mesh-extraction dependencies stay outside Blender.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from forge_core.camera import camera_basis, resolve_camera


def material_number(material, key, default, low, high):
    try:
        value = float(material.get(key, default))
    except (TypeError, ValueError):
        return default
    return min(high, max(low, value)) if math.isfinite(value) else default


def aim(object, target):
    object.rotation_euler = (Vector(target) - object.location).to_track_quat('-Z', 'Y').to_euler()


def area(name, location, energy, size, color):
    data = bpy.data.lights.new(name, 'AREA')
    data.energy = energy
    data.shape = 'DISK'
    data.size = size
    data.color = color
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    obj.location = location
    aim(obj, (0, 0, 0))
    return obj


def main():
    started = time.perf_counter()
    if '--' not in sys.argv or len(sys.argv[sys.argv.index('--') + 1:]) != 1:
        raise ValueError("Use render_cpu.py to supply exactly one configuration file")
    config = json.loads(Path(sys.argv[sys.argv.index('--') + 1]).read_text())
    bpy.ops.object.select_all(action='SELECT')
    bpy.ops.object.delete(use_global=False)
    scene = bpy.context.scene
    scene.name = "Tide Forge — CPU studio"
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.render.threads_mode = 'FIXED'
    scene.render.threads = int(config['threads'])
    scene.cycles.samples = int(config['samples'])
    scene.cycles.seed = 1729
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = .025
    has_transmission = any(material.get('transmission', 0) > 0 for material in config['materials'])
    scene.cycles.max_bounces = 12 if has_transmission else 8
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 4
    scene.cycles.transmission_bounces = 8 if has_transmission else 4
    scene.cycles.sample_clamp_indirect = 8
    # The installed system Blender can lack OIDN entirely. Detect that instead
    # of requesting a nonexistent denoiser and failing at the end of rendering.
    try:
        import _cycles
        oidn_available = bool(getattr(_cycles, 'with_openimagedenoise', False))
    except ImportError:
        oidn_available = False
    scene.cycles.use_denoising = bool(config['denoise_requested'] and oidn_available)
    if scene.cycles.use_denoising:
        scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    if hasattr(scene.cycles, 'denoising_use_gpu'):
        scene.cycles.denoising_use_gpu = False
    if hasattr(scene.render, 'compositor_device'):
        scene.render.compositor_device = 'CPU'
    scene.use_nodes = False
    scene.render.resolution_x = int(config['width'])
    scene.render.resolution_y = int(config['height'])
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.image_settings.color_depth = '8'
    scene.render.film_transparent = False
    scene.render.filepath = config['output']
    try:
        scene.view_settings.view_transform = 'AgX'
        scene.view_settings.look = 'AgX - Medium High Contrast'
    except TypeError:
        scene.view_settings.view_transform = 'Standard'
    scene.view_settings.exposure = .35

    source = np.load(config['geometry'], allow_pickle=False)
    vertices = np.asarray(source['vertices'], dtype=np.float64)
    faces = np.asarray(source['faces'], dtype=np.int32)
    face_material = np.asarray(source['face_material'], dtype=np.int32)
    if vertices.ndim != 2 or vertices.shape[1] != 3 or faces.ndim != 2 or faces.shape[1] != 3:
        raise ValueError('Geometry must contain triangular faces and 3D vertices')
    if len(face_material) != len(faces) or not np.all(np.isfinite(vertices)):
        raise ValueError('Geometry materials/coordinates are invalid')
    original_min, original_max = vertices.min(axis=0), vertices.max(axis=0)
    origin = (original_min + original_max) / 2
    render_scale = 10 / float((original_max - original_min).max())
    vertices = (vertices - origin) * render_scale
    lower, upper = vertices.min(axis=0), vertices.max(axis=0)
    mesh = bpy.data.meshes.new('CPU extracted field mesh')
    mesh.from_pydata(vertices.tolist(), [], faces.tolist())
    mesh.update()
    obj = bpy.data.objects.new(str(config['scene_name']), mesh)
    bpy.context.collection.objects.link(obj)
    surface_parameters = []
    for index, source_material in enumerate(config['materials']):
        material = bpy.data.materials.new(str(source_material.get('name', f'Material {index}')))
        material.use_nodes = True
        shader = material.node_tree.nodes.get('Principled BSDF')
        # The editor's hex picker and exported 8-bit vertex colors use sRGB.
        # Shader inputs are linear light; convert here instead of treating the
        # same JSON triplet as two different colors in preview and final render.
        srgb = [float(v) for v in source_material.get('color', [.76, .8, .78])]
        rgb = [v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4 for v in srgb]
        shader.inputs['Base Color'].default_value = (*rgb, 1)
        shader.inputs['Metallic'].default_value = material_number(source_material, 'metallic', 0, 0, 1)
        shader.inputs['Roughness'].default_value = material_number(source_material, 'roughness', .32, 0, 1)
        shader.inputs['Transmission Weight'].default_value = material_number(source_material, 'transmission', 0, 0, 1)
        shader.inputs['IOR'].default_value = material_number(source_material, 'ior', 1.5, 1, 4)
        shader.inputs['Emission Color'].default_value = (*rgb, 1)
        shader.inputs['Emission Strength'].default_value = material_number(source_material, 'emission', 0, 0, 100)
        surface_parameters.append({
            'index': index, 'name': material.name,
            'base_color_linear': list(shader.inputs['Base Color'].default_value[:3]),
            'roughness': shader.inputs['Roughness'].default_value,
            'metallic': shader.inputs['Metallic'].default_value,
            'transmission': shader.inputs['Transmission Weight'].default_value,
            'ior': shader.inputs['IOR'].default_value,
            'emission': shader.inputs['Emission Strength'].default_value,
        })
        mesh.materials.append(material)
    if np.any(face_material < 0) or np.any(face_material >= len(mesh.materials)):
        raise ValueError('Face material indices exceed the material list')
    mesh.polygons.foreach_set('material_index', face_material)
    mesh.polygons.foreach_set('use_smooth', np.ones(len(faces), dtype=bool))
    normal_policy = 'Blender smooth vertex normals'
    if 'normal_parents' in source:
        # Topology refinement must not recalculate a different area-weighted
        # normal at every new seam vertex. Derive normals from the original
        # Blender mesh and interpolate them through the recorded midpoints.
        base_count = int(config['base_vertex_count'])
        base_faces = np.asarray(source['base_faces'], dtype=np.int32)
        parents = np.asarray(source['normal_parents'], dtype=np.int32)
        if (not 0 < base_count <= len(vertices) or parents.shape != (len(vertices) - base_count, 2)
                or base_faces.ndim != 2 or base_faces.shape[1] != 3
                or np.any(base_faces < 0) or np.any(base_faces >= base_count)
                or np.any(parents < 0)
                or np.any(parents >= np.arange(base_count, len(vertices))[:, None])):
            raise ValueError('Invalid base mesh or material-refinement normal ancestry')
        base_mesh = bpy.data.meshes.new('Original field mesh normal reference')
        base_mesh.from_pydata(vertices[:base_count].tolist(), [], base_faces.tolist())
        base_mesh.update()
        base_mesh.polygons.foreach_set('use_smooth', np.ones(len(base_faces), dtype=bool))
        normals = np.zeros((len(vertices), 3), dtype=np.float64)
        base_mesh.vertices.foreach_get('normal', normals[:base_count].reshape(-1))
        for index, (a, b) in enumerate(parents, start=base_count):
            normals[index] = (normals[a] + normals[b]) * .5
        lengths = np.linalg.norm(normals, axis=1)
        np.divide(normals, lengths[:, None], out=normals, where=lengths[:, None] > 1e-15)
        mesh.normals_split_custom_set_from_vertices(normals.tolist())
        bpy.data.meshes.remove(base_mesh)
        normal_policy = 'Original Blender smooth vertex normals interpolated through conforming midpoint splits'

    ground_material = bpy.data.materials.new('Neutral charcoal studio floor')
    ground_material.use_nodes = True
    shader = ground_material.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Base Color'].default_value = (.022, .028, .035, 1)
    shader.inputs['Roughness'].default_value = .29
    shader.inputs['Metallic'].default_value = .12
    bpy.ops.mesh.primitive_plane_add(size=200, location=(0, 0, float(lower[2]) - .055))
    floor = bpy.context.object
    floor.name = 'Studio floor'
    floor.data.materials.append(ground_material)

    world = bpy.data.worlds.new('Neutral studio environment')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (.055, .073, .095, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = .4
    scene.world = world
    area('Large warm key', (-8, -10, 13), 2400, 8, (1, .87, .72))
    area('Cool soft fill', (9, -3, 6), 1500, 7, (.65, .82, 1))
    area('Top rim', (0, 7, 11), 2800, 6, (.88, .94, 1))

    camera_data = bpy.data.cameras.new('Tide Forge camera')
    camera = bpy.data.objects.new('Tide Forge camera', camera_data)
    bpy.context.collection.objects.link(camera)
    camera_data.lens = 55
    camera_data.sensor_width = 36
    camera_data.sensor_fit = 'HORIZONTAL'
    camera_data.clip_start = .01
    camera_data.clip_end = 1000
    if config.get('camera') is not None:
        world_camera = resolve_camera([original_min, original_max], config['camera'], config['width'], config['height'])
        forward, right, up = camera_basis(world_camera)
        camera.location = ((np.asarray(world_camera['position']) - origin) * render_scale).tolist()
        camera.rotation_mode = 'QUATERNION'
        camera.rotation_quaternion = Matrix(np.column_stack((right, up, -forward)).tolist()).to_quaternion()
        # VERTICAL makes fov_y and ortho_scale mean the same thing for wide and
        # portrait images; Blender's default AUTO would switch conventions.
        camera_data.sensor_fit = 'VERTICAL'
        # A 50 mm virtual sensor keeps lens values within Blender's 1–5000 mm
        # limits throughout the public 1–175 degree vertical FOV range.
        camera_data.sensor_height = 50
        camera_data.lens = 25 / math.tan(math.radians(world_camera['fov_y_degrees']) / 2)
        if world_camera['projection'] == 'orthographic':
            camera_data.type = 'ORTHO'
            camera_data.ortho_scale = world_camera['ortho_scale'] * render_scale
        else:
            camera_data.type = 'PERSP'
        camera_data.clip_start = 1e-5
        camera_distance = float(np.linalg.norm(np.asarray(camera.location)))
        camera_data.clip_end = max(1000, camera_distance + float(np.linalg.norm(upper - lower)) * 4)
    else:
        # Preserve the original final-render framing when no camera is supplied.
        direction = np.array([1.25, -2.8, 1.65], dtype=float)
        direction /= np.linalg.norm(direction)
        right = np.cross(-direction, [0, 0, 1])
        right /= np.linalg.norm(right)
        up = np.cross(right, -direction)
        corners = np.array(list(itertools.product(*zip(lower, upper))))
        tan_half_x = 36 / (2 * 55)
        aspect = config['width'] / config['height']
        tan_half_y = tan_half_x / aspect
        required_distance = max(float(np.max(np.abs(corners @ right) / tan_half_x + corners @ direction)), float(np.max(np.abs(corners @ up) / tan_half_y + corners @ direction)))
        distance = required_distance * 1.16
        camera.location = (direction * distance).tolist()
        aim(camera, (0, 0, 0))
        world_camera = resolve_camera([original_min, original_max], {
            'position': (np.asarray(camera.location) / render_scale + origin).tolist(),
            'target': origin.tolist(), 'up': [0, 0, 1], 'projection': 'perspective',
            'fov_y_degrees': math.degrees(2 * math.atan(tan_half_y)),
        }, config['width'], config['height'])
    scene.camera = camera
    if config.get('save_blend'):
        bpy.ops.wm.save_as_mainfile(filepath=config['save_blend'])

    render_started = time.perf_counter()
    bpy.ops.render.render(write_still=True)
    metadata = {k: v for k, v in config.items() if k not in ('geometry', 'metadata', 'materials')}
    metadata.update({
        'backend': 'Blender Cycles',
        'blender_version': bpy.app.version_string,
        'device': scene.cycles.device,
        'denoiser': 'OpenImageDenoise CPU' if scene.cycles.use_denoising else 'disabled',
        'smooth_normal_policy': normal_policy,
        'denoise_fallback_reason': None if (not config['denoise_requested'] or oidn_available) else 'This Blender build has no OpenImageDenoise support; rendered without denoising',
        'denoising_use_gpu': False,
        'render_seconds': round(time.perf_counter() - render_started, 4),
        'blender_total_seconds': round(time.perf_counter() - started, 4),
        'normalized_render_scale': render_scale,
        'normalized_render_origin': origin.tolist(),
        'original_bounds': [original_min.tolist(), original_max.tolist()],
        'camera_position': list(camera.location),
        'camera_world': world_camera,
        'camera_sensor_fit': camera_data.sensor_fit,
        'material_assignment': 'Scene field winner at each triangle centroid; one material per face',
        'material_color_space': 'Scene colors are sRGB; converted to linear light for Cycles',
        'surface_parameters': surface_parameters,
        'transmission_model': 'Principled BSDF dielectric transmission and refraction; no volume absorption',
        'max_bounces': scene.cycles.max_bounces,
        'transmission_bounces': scene.cycles.transmission_bounces,
        'geometry_method': 'CPU sampled implicit field; marching cubes',
        'seed': 1729,
    })
    Path(config['metadata']).write_text(json.dumps(metadata, indent=2), encoding='utf-8')
    print('TIDE_FORGE_RENDER_COMPLETE ' + json.dumps({'output': config['output'], 'device': scene.cycles.device, 'seconds': metadata['render_seconds']}))


if __name__ == '__main__':
    main()
