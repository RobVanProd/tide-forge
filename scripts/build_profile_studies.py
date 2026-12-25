#!/usr/bin/env python3
"""Build three native modeling studies through public construction and feedback.

The inputs deliberately offset one part in each study. Repairs consume guarded
feedback candidates, preserve the authored constraints and change only that
part. This exercises software behavior, not an LLM or physical design proof.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from forge_core import Scene
from forge_core.agent import (AgentError, apply_transaction, construct_document,
                              feedback_document, inspect_document, scene_revision)
from forge_core.cli import atomic_write, json_bytes
from forge_core.profiles import node_measurements


MATERIALS = [
    {"name": "Deep teal enamel", "color": [.045, .27, .25], "metallic": .30, "roughness": .26},
    {"name": "Pale sea glass", "color": [.83, .98, .95], "transmission": 1, "ior": 1.46, "roughness": .065},
    {"name": "Satin brass", "color": [.83, .61, .28], "metallic": .82, "roughness": .25},
    {"name": "Brushed alloy", "color": [.47, .57, .63], "metallic": .76, "roughness": .31},
    {"name": "Graphite", "color": [.075, .09, .11], "metallic": .65, "roughness": .28},
]
SOURCE_FILES = (
    "scripts/build_profile_studies.py", "forge_core/core.py", "forge_core/profiles.py",
    "forge_core/agent.py", "forge_core/construction.py", "forge_core/modeling.py",
    "forge_core/feedback.py", "forge_core/materials.py", "forge_core/cycles_scene.py",
    "forge_core/camera.py", "forge_core/spatial.py", "forge_core/material_mesh.py",
    "forge_core/cli.py", "forge_core/__init__.py", "render_cpu.py")


def source_hashes():
    return {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in SOURCE_FILES}


def datum(id_, part, point):
    return {"id": id_, "part": part, "type": "declared", "point": point}


def coincide(id_, a, b):
    return {"id": id_, "type": "coincident", "a": a, "b": b, "tolerance": 1e-6}


def cylinder(radius, height, center, material):
    return {"type": "cylinder", "radius": radius, "height": height,
            "center": center, "rotation": [90, 0, 0], "material": material}


def seed(name, bounds, base, profiles, camera):
    return {"version": 1, "name": name, "bounds": bounds,
            "materials": copy.deepcopy(MATERIALS), "profiles": profiles,
            "camera": {"position": camera[0], "target": camera[1], "up": [0, 0, 1],
                       "projection": "perspective", "fov_y_degrees": 29},
            "root": {"type": "union", "children": [base]},
            "assembly": {"parts": [{"id": "base", "path": "/root/children/0", "role": "display or mounting base"}],
                         "constraints": []},
            "notes": {"units": "arbitrary scene units",
                      "intent": "Declared assembly datums; no strength, contact or manufacturing-fit certificate",
                      "curves": "Authored polygon and polyline segments; grid meshing adds another approximation"}}


def vase_inputs():
    # A closed wall section includes the bottom and an open mouth. The return
    # edge lies on the axis only inside the solid bottom, never across the mouth.
    outer = [[.79, 0], [.88, .10], [.99, .30], [1.10, .58], [1.17, .88],
             [1.18, 1.12], [1.14, 1.38], [1.04, 1.62], [.89, 1.85],
             [.72, 2.06], [.57, 2.25], [.48, 2.44], [.45, 2.64],
             [.46, 2.84], [.51, 3.02], [.55, 3.09], [.55, 3.15]]
    inner = [[.43, 3.15], [.40, 3.02], [.35, 2.84], [.34, 2.64],
             [.37, 2.44], [.46, 2.25], [.61, 2.06], [.78, 1.85],
             [.93, 1.62], [1.03, 1.38], [1.07, 1.12], [1.06, .88],
             [.99, .58], [.88, .30], [.80, .18], [0, .18]]
    profile = {"points": [[0, 0]] + outer + inner}
    doc = seed("Aster — revolved glass vase", [[-1.8, -1.8, -.3], [1.8, 1.8, 3.65]],
               cylinder(1.48, .16, [0, 0, 0], 0), {"vase_wall": profile},
               ([6.7, -9.0, 5.5], [0, 0, 1.55]))
    nodes = [
        ("vase", {"type": "revolve", "profile": "vase_wall", "rotation": [90, 0, 0],
                  "center": [.22, 0, .08], "material": 1}, "hollow revolved glass wall"),
        ("rim", {"type": "torus", "major_radius": .55, "minor_radius": .026,
                 "center": [0, 0, 3.195], "rotation": [90, 0, 0], "material": 2}, "brass mouth trim"),
    ]
    features = [{"id": "base_top", "part": "base", "type": "cylinder_end", "side": 1},
                datum("vase_bottom", "vase", [0, 0, 0]),
                datum("rim_center", "rim", [0, 0, 0]),
                datum("vase_rim", "vase", [0, 3.115, 0])]
    constraints = [coincide("vase_seating", "base_top", "vase_bottom"),
                   coincide("rim_centering", "rim_center", "vase_rim")]
    return doc, nodes, features, constraints


def handle_inputs():
    plate = {"points": [[-2, -.44], [-1.89, -.55], [1.89, -.55], [2, -.44],
                        [2, .44], [1.89, .55], [-1.89, .55], [-2, .44]]}
    base = {"type": "extrude", "profile": "mount_plate", "height": .12,
            "rotation": [90, 0, 0], "center": [0, 0, .10], "material": 0}
    doc = seed("Arc — swept cabinet handle", [[-2.35, -1.1, -.2], [2.35, .9, 1.9]],
               base, {"mount_plate": plate}, ([5.7, -8, 5.0], [0, -.1, .7]))
    path = [[round(1.50 * math.cos(t), 8), round(-.36 * math.sin(t), 8),
             round(.28 + 1.10 * math.sin(t), 8)] for t in np.linspace(math.pi, 0, 25)]
    nodes = [
        ("left_mount", cylinder(.32, .14, [-1.5, 0, .23], 2), "left mounting collar"),
        ("right_mount", cylinder(.32, .14, [1.5, 0, .23], 2), "right mounting collar"),
        ("handle", {"type": "sweep", "path": path, "radius": .15, "material": 2,
                    "center": [-.15, .08, .12]}, "constant circular section on a 3D path"),
    ]
    features = [datum("plate_left", "base", [-1.5, .06, 0]),
                datum("plate_right", "base", [1.5, .06, 0]),
                {"id": "left_bottom", "part": "left_mount", "type": "cylinder_end", "side": -1},
                {"id": "right_bottom", "part": "right_mount", "type": "cylinder_end", "side": -1},
                datum("left_seat", "left_mount", [0, .05, 0]),
                datum("right_seat", "right_mount", [0, .05, 0]),
                datum("handle_left", "handle", path[0]), datum("handle_right", "handle", path[-1])]
    constraints = [coincide("left_mount_seating", "plate_left", "left_bottom"),
                   coincide("right_mount_seating", "plate_right", "right_bottom"),
                   coincide("handle_left_seating", "left_seat", "handle_left"),
                   coincide("handle_right_seating", "right_seat", "handle_right")]
    return doc, nodes, features, constraints


def bracket_inputs():
    profiles = {
        "mount_plate": {"points": [[-.25, -.72], [-.12, -.85], [2.93, -.85], [3.05, -.73],
                                    [3.05, .73], [2.93, .85], [-.12, .85], [-.25, .72]]},
        "bracket_section": {"points": [[0, 0], [2.8, 0], [2.8, .30], [.38, .30],
                                        [.30, .38], [.30, 2.55], [0, 2.55]]},
    }
    base = {"type": "extrude", "profile": "mount_plate", "height": .16,
            "rotation": [90, 0, 0], "center": [0, 0, .08], "material": 0}
    doc = seed("Angle — extruded mounting bracket", [[-.65, -1.2, -.2], [3.45, 1.2, 3.1]],
               base, profiles, ([6.6, -8, 5.4], [1.2, 0, 1.1]))
    cuts = [cylinder(.17, .8, [x, 0, .15], 3) for x in (.92, 2.12)]
    cuts += [{"type": "cylinder", "radius": .17, "height": .8,
              "rotation": [0, 0, 90], "center": [.15, 0, z]} for z in (.90, 1.95)]
    bracket = {"type": "difference", "material": 3, "center": [.13, 0, .16],
               "children": [{"type": "extrude", "profile": "bracket_section", "height": 1.10}] + cuts}
    nodes = [("bracket", bracket, "extruded concave section with four through cuts")]
    for i, x in enumerate((.92, 2.12)):
        nodes.append((f"fastener_{i}", cylinder(.235, .10, [x, 0, .51], 4), "display fastener head"))
    features = [datum("plate_top", "base", [0, .08, 0]), datum("bracket_bottom", "bracket", [0, 0, 0])]
    constraints = [coincide("bracket_seating", "plate_top", "bracket_bottom")]
    for i, x in enumerate((.92, 2.12)):
        features.extend([{"id": f"fastener_bottom_{i}", "part": f"fastener_{i}", "type": "cylinder_end", "side": -1},
                         datum(f"bracket_hole_{i}", "bracket", [x, 0, .30])])
        constraints.append(coincide(f"hole_registration_{i}", f"fastener_bottom_{i}", f"bracket_hole_{i}"))
    return doc, nodes, features, constraints


def build_study(key, factory, output, examples):
    doc, nodes, features, constraints = factory()
    request = {"expected_revision": scene_revision(doc),
               "operations": [{"op": "add_part", "id": id_, "node": node, "role": role}
                              for id_, node, role in nodes],
               "add_features": features, "add_constraints": constraints}
    constructed = construct_document(doc, request)
    before = constructed["scene"]
    feedback = feedback_document(before)
    if not feedback["summary"]["fail"]:
        raise AssertionError("Authored placement fault was not measured")
    attempts, repaired, repair = [], None, None
    for candidate in feedback["candidates"]:
        try:
            repaired = apply_transaction(before, candidate["request"])
        except AgentError as error:
            attempts.append({"finding": candidate["finding"], "status": "rejected", "error": error.as_dict()})
            continue
        repair = candidate["request"]
        attempts.append({"finding": candidate["finding"], "status": "accepted"})
        break
    if repaired is None:
        raise AssertionError("No feedback candidate passed the complete declared-constraint gate")
    after = repaired["scene"]
    clean_before, clean_after = copy.deepcopy(before), copy.deepcopy(after)
    part_id = repair["operations"][0]["part"]
    index = int(next(p["path"] for p in before["assembly"]["parts"] if p["id"] == part_id).rsplit("/", 1)[1])
    clean_before["root"]["children"][index] = clean_after["root"]["children"][index] = None
    if clean_before != clean_after:
        raise AssertionError("A repair changed unrelated geometry or authored intent")
    final_feedback = feedback_document(after)
    if final_feedback["status"] != "pass":
        raise AssertionError("Final declared relationships did not pass")
    scene = Scene.from_dict(after)
    mesh = scene.mesh(96)
    operators = []
    def walk(node, path):
        measured = node_measurements(node, scene._profiles)
        if measured:
            operators.append({"path": path, **measured})
        for i, child in enumerate(node.get("children", [])):
            walk(child, f"{path}/children/{i}")
        if "child" in node:
            walk(node["child"], path + "/child")
    walk(after["root"], "/root")
    evidence = {"seed.json": doc, "construct-request.json": request,
                "before-scene.json": before, "before-feedback.json": feedback,
                "repair-request.json": repair, "repair-attempts.json": attempts,
                "scene.json": after, "inspection.json": inspect_document(after),
                "feedback.json": final_feedback, "camera.json": after["camera"]}
    for name, data in evidence.items():
        atomic_write(output / key / name, json_bytes(data))
    atomic_write(examples / f"profile_{key}.json", json_bytes(after))
    return {"name": after["name"], "status": "pass", "revision": scene_revision(after),
            "named_parts": len(after["assembly"]["parts"]), "repaired_part": part_id,
            "before": feedback["summary"], "after": final_feedback["summary"],
            "unrelated_geometry_and_intent_preserved": True, "operators": operators,
            "mesh": {"resolution": 96, "vertices": len(mesh.vertices), "triangles": len(mesh.faces),
                     "watertight": bool(mesh.is_watertight), "signed_volume": float(mesh.volume),
                     "winding_consistent": bool(mesh.is_winding_consistent)}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "artifacts/profile-workflow")
    parser.add_argument("--examples", type=Path, default=ROOT / "examples")
    parser.add_argument("--render", action="store_true")
    parser.add_argument("--blender", default="blender")
    args = parser.parse_args()
    output, examples = args.output.resolve(), args.examples.resolve()
    initial_hashes = source_hashes()
    report = {"scope": "Three authored construction and feedback exercises, not an LLM success-rate benchmark",
              "studies": {}, "rendered": False,
              "limits": ["Datum relationships do not certify physical fit, contact, strength or whole-scene clearance",
                         "Profiles are polygons; circular sweeps use polyline capsules with rounded ends and joins",
                         "Native meshes sample a bounded grid; thin features can be lost below its spacing",
                         "Interactive solid preview is opaque; final Cycles renders use dielectric transmission"]}
    for key, factory in (("vase", vase_inputs), ("handle", handle_inputs), ("bracket", bracket_inputs)):
        report["studies"][key] = build_study(key, factory, output, examples)
        if args.render:
            command = [sys.executable, str(ROOT / "render_cpu.py"), str(output / key / "scene.json"),
                       "--output", str(output / key / "render.png"), "--width", "960", "--height", "720",
                       "--samples", "512" if key == "vase" else "128", "--resolution", "160",
                       "--threads", "8", "--blender", args.blender]
            subprocess.run(command, check=True, cwd=ROOT)
            report["studies"][key]["render"] = json.loads((output / key / "render.json").read_text())
    report["rendered"] = args.render
    if args.render:
        gallery = Image.new("RGB", (1440, 420), "#101b23")
        draw = ImageDraw.Draw(gallery)
        font = ImageFont.load_default(size=21)
        for index, (key, label) in enumerate((("vase", "REVOLVE · GLASS VASE"),
                                              ("handle", "SWEEP · HANDLE"),
                                              ("bracket", "EXTRUDE · BRACKET"))):
            with Image.open(output / key / "render.png") as rendered:
                gallery.paste(rendered.resize((480, 360), Image.Resampling.LANCZOS), (index * 480, 60))
            draw.text((index * 480 + 20, 20), label, fill="#e6f1f0", font=font)
        gallery.save(output / "gallery.png")
    if source_hashes() != initial_hashes:
        raise RuntimeError("Source files changed while building or rendering; rerun on a stable checkout")
    report["source_sha256"] = initial_hashes
    atomic_write(output / "studies.json", json_bytes(report))
    print(json.dumps({"report": str(output / "studies.json"), "studies": {
        key: {"status": value["status"], "before": value["before"], "after": value["after"], "mesh": value["mesh"]}
        for key, value in report["studies"].items()}}, indent=2))


if __name__ == "__main__":
    main()
