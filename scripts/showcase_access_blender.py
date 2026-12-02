#!/usr/bin/env python3
"""Blender entry point for exact access replacement and matched CPU renders.

Open the historical Tide_Engine.blend before running ``replace``. The original
file is never saved over. ``render`` also operates on an already-open scene.
The ordinary-Python showcase_access_benchmark.py orchestrates the full gate.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
import time

import numpy as np

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

LEGACY_PREFIXES = (
    "Intake maintenance bridge", "Lower service promenade", "Access stair tread",
    "Stair load bearing stringer", "Stair handrail", "Stair post",
)
MATERIAL_NAMES = {
    "dark_metal": "Blue black steel", "bronze": "Machined champagne bronze",
    "warm_light": "Warm inspection light",
}
CAMERAS = {
    "access": {"position": [8.1, -13.8, 8.0], "target": [4.15, -1.45, 2.95], "lens": 72},
    "front": {"position": [4.2, -18.0, 4.8], "target": [4.2, -1.45, 2.9], "ortho_scale": 6.3},
    "hero": {"position": [18, -36, 18.3], "target": [.7, 0, 6.5], "lens": 63},
}


def _write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def _hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _context_snapshot(bpy, excluded):
    from scripts.audit_access_context import collect_blender_meshes, _geometry_digest
    meshes, ignored = collect_blender_meshes(bpy)
    result = {}
    for mesh in meshes:
        if mesh["id"] in excluded:
            continue
        obj = bpy.context.scene.objects[mesh["id"]]
        result[obj.name] = {"type": obj.type, "error": mesh.get("error"),
                            "materials": [s.material.name if s.material else None for s in obj.material_slots]}
        if "vertices" in mesh:
            result[obj.name]["geometry_sha256"] = _geometry_digest(mesh["vertices"], mesh["triangles"])
    # Lights, cameras and control objects are retained as well as visible meshes.
    for item in ignored:
        obj = bpy.context.scene.objects[item["id"]]
        record = {"type": obj.type, "matrix_world": [list(row) for row in obj.matrix_world],
                  "hide_render": obj.hide_render}
        if obj.type == "LIGHT":
            record.update(energy=obj.data.energy, color=list(obj.data.color), light_type=obj.data.type)
        result[obj.name] = record
    return result


def replace(bpy, args):
    from forge_core.blender_assembly import assembly_plan, build_blender_assembly
    from forge_core.agent import analyze_document

    source = Path(bpy.data.filepath).resolve()
    if not source.is_file() or args.output_blend.resolve() == source:
        raise ValueError("Replacement requires a saved baseline and a different output Blender file")
    original_sha = _hash(source)
    document = json.loads(args.scene.read_text(encoding="utf-8"))
    plan = assembly_plan(document)
    analysis = analyze_document(document)
    if analysis["status"] != "pass":
        raise ValueError("Native access constraints must all pass before replacing the showcase geometry")
    materials = {key: bpy.data.materials.get(name) for key, name in MATERIAL_NAMES.items()}
    if not all(materials.values()):
        raise ValueError("The baseline is missing the expected Tide Engine materials")
    candidates = [obj for obj in bpy.context.scene.objects if obj.name.startswith(LEGACY_PREFIXES)]
    if any(not any(obj.name.startswith(prefix) for obj in candidates) for prefix in LEGACY_PREFIXES):
        raise ValueError("The baseline does not contain every expected legacy access object family")
    removed = sorted(obj.name for obj in candidates)
    before = _context_snapshot(bpy, set(removed))
    collection = bpy.data.collections.get("Architecture and human scale")
    if collection is None:
        raise ValueError("The baseline is missing its architecture collection")
    for obj in candidates:
        bpy.data.objects.remove(obj, do_unlink=True)
    built = build_blender_assembly(document, materials, collection)
    after = _context_snapshot(bpy, set(built["object_names"]))
    changed = sorted(name for name in before.keys() | after.keys() if before.get(name) != after.get(name))
    if changed:
        raise RuntimeError(f"Unrelated scene content changed: {changed}")
    args.output_blend.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(args.output_blend.resolve()), compress=True)
    if _hash(source) != original_sha:
        raise RuntimeError("The historical baseline changed during replacement")
    report = {"status": "pass", "source_blend": str(source), "source_blend_sha256": original_sha,
              "output_blend_sha256": _hash(args.output_blend), "native_revision": plan["revision"],
              "removed_legacy_objects": removed, "assembly": built,
              "context_preservation": {"status": "pass", "retained_objects": len(before),
                  "changed_objects": changed, "objects": before},
              "baseline_unchanged": True}
    _write(args.report, report)
    print("TIDE_ACCESS_REPLACEMENT=" + json.dumps({"status": "pass", "removed": len(removed),
          "created": built["objects"], "retained": len(before), "report": str(args.report)}), flush=True)


def render(bpy, args):
    from mathutils import Vector

    scene = bpy.context.scene
    specification = CAMERAS[args.camera]
    data = bpy.data.cameras.new("Access verification camera")
    obj = bpy.data.objects.new("Access verification camera", data)
    scene.collection.objects.link(obj)
    obj.location = specification["position"]
    obj.rotation_euler = (Vector(specification["target"]) - obj.location).to_track_quat('-Z', 'Y').to_euler()
    if "ortho_scale" in specification:
        data.type = "ORTHO"
        data.ortho_scale = specification["ortho_scale"]
    else:
        data.type = "PERSP"
        data.lens = specification["lens"]
    data.sensor_width = 36
    data.sensor_fit = "HORIZONTAL"
    data.clip_start, data.clip_end = .01, 500
    scene.camera = obj
    scene.frame_set(1)
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = args.samples
    scene.cycles.seed = 67
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.use_denoising = False
    scene.cycles.max_bounces = 8
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 4
    scene.cycles.transmission_bounces = 4
    scene.cycles.volume_bounces = 0
    scene.cycles.sample_clamp_indirect = 3
    scene.render.threads_mode = 'FIXED'
    scene.render.threads = args.threads
    scene.render.resolution_x = args.width
    scene.render.resolution_y = round(args.width * .75)
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.image_settings.color_depth = '8'
    scene.render.film_transparent = False
    scene.view_settings.view_transform = 'AgX'
    scene.view_settings.look = 'AgX - Medium High Contrast'
    scene.view_settings.exposure = .23
    args.output.parent.mkdir(parents=True, exist_ok=True)
    scene.render.filepath = str(args.output.resolve())
    bpy.context.view_layer.update()
    metadata = {"renderer": "Blender Cycles", "blender_version": bpy.app.version_string,
                "device": "CPU", "denoiser": "none", "samples": args.samples,
                "adaptive_sampling": False, "seed": 67, "threads": args.threads,
                "resolution": [scene.render.resolution_x, scene.render.resolution_y],
                "camera": {"name": args.camera, **specification, "sensor_fit": data.sensor_fit,
                           "matrix_world": [list(row) for row in obj.matrix_world]},
                "view_transform": scene.view_settings.view_transform,
                "look": scene.view_settings.look, "exposure": scene.view_settings.exposure,
                "blend_sha256": _hash(Path(bpy.data.filepath)),
                "native_revision": scene.get("tide_access_revision"),
                "image": args.output.name}
    started = time.perf_counter()
    bpy.ops.render.render(write_still=True)
    metadata.update(render_seconds=round(time.perf_counter() - started, 3), image_sha256=_hash(args.output))
    _write(args.output.with_suffix('.json'), metadata)
    print("TIDE_ACCESS_RENDER=" + json.dumps(metadata), flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    change = commands.add_parser('replace')
    change.add_argument('--scene', type=Path, required=True)
    change.add_argument('--output-blend', type=Path, required=True)
    change.add_argument('--report', type=Path, required=True)
    image = commands.add_parser('render')
    image.add_argument('--camera', choices=CAMERAS, default='access')
    image.add_argument('--output', type=Path, required=True)
    image.add_argument('--width', type=int, default=960)
    image.add_argument('--samples', type=int, default=64)
    image.add_argument('--threads', type=int, default=8)
    args = parser.parse_args(argv)
    if args.command == 'render' and not (64 <= args.width <= 4096 and 1 <= args.samples <= 1024 and 1 <= args.threads <= 64):
        parser.error('Render limits: width64..4096, samples1..1024, threads1..64')
    import bpy
    (replace if args.command == 'replace' else render)(bpy, args)


if __name__ == '__main__':
    main(sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else sys.argv[1:])
