#!/usr/bin/env python3
"""Verify the production Cycles material bridge on the native hollow vase.

Render identical geometry, camera, lights and seed as opaque, transmitting
without refraction (IOR 1), and refracting glass (IOR 1.46). Reopen the saved
Blender files to inspect actual shader sockets. Image differences are a control
experiment, not an optical-accuracy or noise-free-render claim. The production
bridge automatically raises bounce limits when transmission is present; both
transmitting cases use the same limits, and all actual limits are recorded.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from forge_core import Scene
from forge_core.cli import atomic_write, json_bytes


BLENDER_CHECK = r'''
import bpy, json, math, sys
from pathlib import Path
config = json.loads(Path(sys.argv[sys.argv.index('--') + 1]).read_text())
results = []
for case in config['cases']:
    bpy.ops.wm.open_mainfile(filepath=case['blend'])
    material = bpy.data.materials['Pale sea glass']
    shader = material.node_tree.nodes['Principled BSDF']
    sockets = {key: float(shader.inputs[name].default_value) for key, name in
               [('transmission', 'Transmission Weight'), ('ior', 'IOR'), ('roughness', 'Roughness')]}
    for key, expected in case['expected'].items():
        if not math.isclose(sockets[key], expected, rel_tol=1e-6, abs_tol=1e-6):
            raise AssertionError(f'{case["name"]}: {key} is {sockets[key]}, expected {expected}')
    scene = bpy.context.scene
    if scene.render.engine != 'CYCLES' or scene.cycles.device != 'CPU':
        raise AssertionError('Saved scene is not using Cycles CPU')
    results.append({'name': case['name'], 'sockets': sockets, 'device': scene.cycles.device,
                    'engine': scene.render.engine, 'transmission_bounces': scene.cycles.transmission_bounces,
                    'max_bounces': scene.cycles.max_bounces})
Path(config['output']).write_text(json.dumps({'blender_version': bpy.app.version_string, 'cases': results}, indent=2))
'''


def sources():
    return {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in (
        "scripts/check_glass_transmission.py", "examples/profile_vase.json", "forge_core/core.py",
        "forge_core/profiles.py", "forge_core/camera.py",
        "forge_core/materials.py", "forge_core/material_mesh.py", "forge_core/cycles_scene.py", "render_cpu.py")}


def run(command, timeout=900):
    completed = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               text=True, check=False, timeout=timeout)
    if completed.returncode:
        raise RuntimeError(f"Command failed ({completed.returncode}): {command[0]}\n{completed.stdout[-5000:]}")


def fixture():
    doc = json.loads((ROOT / "examples/profile_vase.json").read_text())
    doc["bounds"] = [[-1.8, -1.8, -.3], [1.8, 2.0, 3.65]]
    doc["camera"] = {"position": [0, -8, 1.6], "target": [0, 0, 1.6],
                     "up": [0, 0, 1], "projection": "orthographic", "ortho_scale": 3.9}
    doc["materials"] += [
        {"name": "Target ivory", "color": [.94, .94, .91], "roughness": .6},
        {"name": "Target coral", "color": [.8, .12, .06], "roughness": .6},
        {"name": "Target blue", "color": [.04, .30, .72], "roughness": .6},
    ]
    for i in range(15):
        index = len(doc["root"]["children"])
        doc["root"]["children"].append({"type": "box", "size": [.22, .08, 2.7],
            "center": [round((i-7)*.22, 6), 1.62, 1.55], "material": 5+i % 3})
        doc["assembly"]["parts"].append({"id": f"target_{i}", "path": f"/root/children/{index}",
                                         "role": "refraction comparison target"})
    return doc


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "artifacts/profile-workflow/glass")
    parser.add_argument("--blender", default="blender")
    parser.add_argument("--samples", type=int, default=96)
    args = parser.parse_args()
    if not 1 <= args.samples <= 4096:
        parser.error("--samples must be between 1 and 4096")
    executable = shutil.which(args.blender)
    if executable is None:
        parser.error("Blender is required")
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    start_hashes = sources()
    base = fixture()
    report = {"passed": False, "method": "Identical native scene with only transmission/IOR changed; actual saved Blender shader sockets reopened",
              "source_sha256": start_hashes, "samples": args.samples,
              "bounce_policy": "The production bridge uses max/transmission 8/4 for opaque scenes and 12/8 when transmission is present. The two transmitting controls share the same limits.",
              "limits": ["This verifies render-bridge behavior, not physical optical accuracy or fabrication tolerances",
                         "No volume absorption or spectral dispersion model is provided",
                         "The vase is a sampled mesh of a polygonal wall section; images retain finite-sample noise"]}
    cases = []
    with tempfile.TemporaryDirectory(prefix="tide-glass-check-") as temporary:
        temporary = Path(temporary)
        for name, transmission, ior in (("opaque", 0, 1.46), ("transmitting", 1, 1), ("refracting", 1, 1.46)):
            doc = copy.deepcopy(base)
            doc["materials"][1].update(transmission=transmission, ior=ior, roughness=.065)
            Scene.from_dict(doc)
            scene_path = output / f"{name}-scene.json"
            atomic_write(scene_path, json_bytes(doc))
            image_path, blend_path = output / f"{name}.png", temporary / f"{name}.blend"
            run([sys.executable, str(ROOT / "render_cpu.py"), str(scene_path), "--output", str(image_path),
                 "--save-blend", str(blend_path), "--width", "384", "--height", "384", "--resolution", "128",
                 "--samples", str(args.samples), "--threads", "4", "--blender", executable])
            cases.append({"name": name, "blend": str(blend_path),
                          "expected": {"transmission": transmission, "ior": ior, "roughness": .065}})
        config_path, check_path = temporary / "config.json", temporary / "check.py"
        config_path.write_text(json.dumps({"cases": cases, "output": str(temporary / "sockets.json")}))
        check_path.write_text(BLENDER_CHECK)
        run([executable, "-b", "--factory-startup", "--python-exit-code", "1", "--python", str(check_path),
             "--", str(config_path)])
        report.update(json.loads((temporary / "sockets.json").read_text()))
    if any(report["cases"][1][key] != report["cases"][2][key]
           for key in ("max_bounces", "transmission_bounces")):
        raise AssertionError("The IOR comparison changed its bounce limits")
    arrays = {case["name"]: np.asarray(Image.open(output / f'{case["name"]}.png').convert("RGB"), dtype=float)
              for case in cases}
    # Fixed central region includes the vase body and the target seen through it.
    roi = np.s_[85:310, 80:304, :]
    report["comparison"] = {"roi_xyxy": [80, 85, 304, 310], "channel_range": [0, 255],
        "opaque_to_transmitting_mean_absolute_difference": float(np.mean(np.abs(arrays["opaque"][roi]-arrays["transmitting"][roi]))),
        "transmitting_to_refracting_mean_absolute_difference": float(np.mean(np.abs(arrays["transmitting"][roi]-arrays["refracting"][roi])))}
    if any(report["comparison"][key] < 1 for key in (
            "opaque_to_transmitting_mean_absolute_difference", "transmitting_to_refracting_mean_absolute_difference")):
        raise AssertionError("Controlled material variants produced an unexpectedly small image change")
    canvas = Image.new("RGB", (1152, 444), "#101b23")
    draw = ImageDraw.Draw(canvas)
    font = ImageFont.load_default(size=20)
    labels = ["Opaque · transmission 0", "Transmission 1 · IOR 1.00", "Glass · IOR 1.46"]
    for i, case in enumerate(cases):
        canvas.paste(Image.open(output / f'{case["name"]}.png'), (i*384, 60))
        draw.text((i*384+16, 20), labels[i], fill="#e6f1f0", font=font)
    canvas.save(output / "comparison.png")
    if sources() != start_hashes:
        raise RuntimeError("Sources changed during the glass check; rerun on a stable checkout")
    report["passed"] = True
    report["image_sha256"] = {case["name"]: hashlib.sha256((output / f'{case["name"]}.png').read_bytes()).hexdigest() for case in cases}
    atomic_write(output / "report.json", json_bytes(report))
    print(json.dumps({"passed": True, "report": str(output / "report.json"), "comparison": report["comparison"]}, indent=2))


if __name__ == "__main__":
    main()
