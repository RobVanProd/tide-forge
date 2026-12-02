#!/usr/bin/env python3
"""Optional real-Blender camera gate; requires the normal render dependencies.

Run from any directory:
    python scripts/check_camera_parity.py --blender blender

Renders two tiny CPU images, opens their saved Blender scenes, and compares
world-space pixel rays to Tide Forge's preview camera. Temporary images and
blend files are deleted. Only the small JSON evidence report is retained.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

from forge_core.camera import fit_camera, resolve_camera


SOURCES = ("forge_core/camera.py", "forge_core/preview.py", "forge_core/cycles_scene.py",
           "render_cpu.py", "scripts/check_camera_parity.py")
DIRECTION_TOLERANCE = 2e-6
ORIGIN_TOLERANCE = 2e-5


def source_hashes():
    return {name: hashlib.sha256((REPO / name).read_bytes()).hexdigest() for name in SOURCES}


# This fixed helper runs in Blender's Python so the check reads the actual
# camera objects saved by the production bridge, including sensor fit and roll.
BLENDER_CHECK = r'''
import bpy
import json
import numpy as np
from pathlib import Path
import sys

config = json.loads(Path(sys.argv[sys.argv.index('--') + 1]).read_text())
sys.path.insert(0, config['repo'])
from forge_core.camera import camera_rays

results = []
for case in config['cases']:
    metadata = json.loads(Path(case['metadata']).read_text())
    if metadata['camera_world'] != case['camera_world']:
        raise AssertionError('Production bridge did not retain the requested world camera')
    bpy.ops.wm.open_mainfile(filepath=case['blend'])
    scene = bpy.context.scene
    camera = scene.camera
    width, height = case['width'], case['height']
    if (scene.render.resolution_x, scene.render.resolution_y) != (width, height):
        raise AssertionError('Saved image dimensions differ from the requested frame')
    frame = np.array([list(v) for v in camera.data.view_frame(scene=scene)])
    rotation = np.array(camera.matrix_world.to_3x3())
    position = np.array(camera.location)
    origins, rays = camera_rays(case['camera_world'], width, height)
    samples = []
    for px, py in [(0, 0), (width-1, 0), (0, height-1), (width-1, height-1),
                   (width//2, height//2)]:
        x = frame[:, 0].min() + np.ptp(frame[:, 0]) * (px+.5) / width
        y = frame[:, 1].max() - np.ptp(frame[:, 1]) * (py+.5) / height
        if camera.data.type == 'ORTHO':
            actual_ray = rotation @ np.array([0, 0, -1.])
            actual_origin = position + rotation @ np.array([x, y, 0])
        else:
            actual_ray = rotation @ np.array([x, y, frame[0, 2]])
            actual_ray /= np.linalg.norm(actual_ray)
            actual_origin = position
        actual_origin = (actual_origin / metadata['normalized_render_scale'] +
                         metadata['normalized_render_origin'])
        index = py * width + px
        direction_error = float(np.linalg.norm(actual_ray - rays[index]))
        origin_error = float(np.linalg.norm(actual_origin - origins[index]))
        samples.append({'pixel': [px, py], 'direction_error': direction_error,
                        'origin_error': origin_error})
        if direction_error > config['direction_tolerance']:
            raise AssertionError(f"{case['name']}: direction error {direction_error}")
        if origin_error > config['origin_tolerance']:
            raise AssertionError(f"{case['name']}: origin error {origin_error}")
    results.append({'name': case['name'], 'width': width, 'height': height,
                    'camera_world': case['camera_world'], 'sensor_fit': camera.data.sensor_fit,
                    'projection': camera.data.type, 'samples': samples,
                    'maximum_direction_error': max(s['direction_error'] for s in samples),
                    'maximum_origin_error': max(s['origin_error'] for s in samples),
                    'render_device': metadata['device'],
                    'render_samples': metadata['samples'],
                    'mesh_resolution': metadata['resolution']})
Path(config['output']).write_text(json.dumps({'blender_version': bpy.app.version_string,
                                             'cases': results}, indent=2))
'''


def run(command):
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, timeout=90)
    if result.returncode:
        raise RuntimeError(f"Command failed ({result.returncode}): {command[0]}\n{result.stdout[-6000:]}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--blender", default="blender")
    parser.add_argument("--output", type=Path, default=REPO / "artifacts/camera-parity/report.json")
    args = parser.parse_args(argv)
    executable = shutil.which(args.blender)
    if executable is None:
        parser.error("Blender is required for this optional integration gate")
    initial_hashes = source_hashes()
    scene = {"version": 1, "name": "Camera parity fixture",
             "bounds": [[998, 1998, 2998], [1002, 2002, 3002]],
             "materials": [{"color": [.2, .7, .6]}],
             "root": {"type": "box", "size": [2, 1.2, 1.5],
                      "center": [1000, 2000, 3000], "rotation": [0, 0, 25]}}
    rolled = {"position": [1007, 1990, 3007], "target": [1000, 2000, 3000],
              "up": [.2, .3, 1], "fov_y_degrees": 35, "projection": "perspective"}
    scene_json = json.dumps(scene, sort_keys=True, indent=2)
    report = {"schema_version": 1, "passed": False,
              "tested_at_utc": datetime.now(timezone.utc).isoformat(),
              "source_sha256": initial_hashes,
              "scene_sha256": hashlib.sha256(scene_json.encode()).hexdigest(),
              "scene": scene, "python_version": sys.version.split()[0],
              "tolerances": {"direction_l2": DIRECTION_TOLERANCE,
                             "world_origin_l2": ORIGIN_TOLERANCE},
              "method": "Production Cycles CPU render, reopen saved .blend, compare five pixel rays to shared preview camera"}
    try:
        with tempfile.TemporaryDirectory(prefix="tide-camera-parity-") as directory:
            temporary = Path(directory)
            scene_path = temporary / "fixture.json"
            scene_path.write_text(scene_json, encoding="utf-8")
            camera_path = temporary / "camera_roll.json"
            camera_path.write_text(json.dumps(rolled), encoding="utf-8")
            cases = [
                {"name": "top_orthographic_wide", "width": 160, "height": 120,
                 "camera_world": fit_camera(scene['bounds'], "top", 160, 120),
                 "arguments": ["--view", "top"]},
                {"name": "rolled_perspective_portrait", "width": 120, "height": 160,
                 "camera_world": resolve_camera(scene['bounds'], rolled, 120, 160),
                 "arguments": ["--camera-json", str(camera_path)]},
            ]
            for case in cases:
                image = temporary / (case["name"] + ".png")
                blend = image.with_suffix(".blend")
                run([sys.executable, str(REPO / "render_cpu.py"), str(scene_path),
                     "--output", str(image), "--save-blend", str(blend), "--blender", executable,
                     "--width", str(case["width"]), "--height", str(case["height"]),
                     "--samples", "1", "--threads", "1", "--resolution", "32", "--no-denoise",
                     *case.pop("arguments")])
                case.update(metadata=str(image.with_suffix(".json")), blend=str(blend))
            result_path = temporary / "parity.json"
            config_path = temporary / "check.json"
            config_path.write_text(json.dumps({"repo": str(REPO), "cases": cases,
                "direction_tolerance": DIRECTION_TOLERANCE, "origin_tolerance": ORIGIN_TOLERANCE,
                "output": str(result_path)}), encoding="utf-8")
            script_path = temporary / "check.py"
            script_path.write_text(BLENDER_CHECK, encoding="utf-8")
            run([executable, "-b", "--factory-startup", "--python-exit-code", "1",
                 "--python", str(script_path), "--", str(config_path)])
            report.update(json.loads(result_path.read_text(encoding="utf-8")))
        if source_hashes() != initial_hashes:
            raise RuntimeError("Source files changed during the check; rerun on a stable checkout")
        report["passed"] = True
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        report["error"] = str(error)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"passed": report["passed"], "report": str(args.output),
                      **({"error": report["error"]} if "error" in report else {})}))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
