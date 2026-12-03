#!/usr/bin/env python3
"""Build and repair three assembly families through the public tools.

Names, dimensions, parents and defects vary by seed. Repair reads only public
feedback, never a canonical target position. This is a deterministic engineering
exercise, not an LLM success-rate benchmark or a physical-fit certificate.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
from pathlib import Path
import random
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from forge_core.agent import (AgentError, apply_transaction, construct_document,
                              feedback_document, preview_document, scene_revision)
from forge_core.cli import atomic_write, json_bytes

FAMILIES = ("round_connection", "shaft_hub", "ornament_mount")
MATERIALS = [
    {"name": "Graphite", "color": [.12, .21, .25], "metallic": .65, "roughness": .28},
    {"name": "Copper", "color": [.81, .42, .2], "metallic": .8, "roughness": .24},
    {"name": "Lagoon", "color": [.12, .65, .59], "metallic": .2, "roughness": .3},
    {"name": "Ivory", "color": [.86, .83, .74], "metallic": 0., "roughness": .38},
]


def exercise_input(family, seed):
    rng = random.Random(seed)
    fixed_id, moving_id = f"anchor_{rng.getrandbits(24):06x}", f"piece_{rng.getrandbits(24):06x}"
    a, b = fixed_id + "_datum", moving_id + "_datum"
    radius, length = rng.uniform(.25, .38), rng.uniform(.8, 1.2)
    defect = [rng.uniform(.18, .35), rng.uniform(.2, .4), rng.uniform(.12, .3)]
    constraints = [{"id": "connection_position", "type": "coincident", "a": a, "b": b, "tolerance": 1e-6}]
    if family == "round_connection":
        fixed = {"type": "cylinder", "radius": radius, "height": length,
                 "center": [0, -length / 2, 0], "material": 0}
        moving = {"type": "cylinder", "radius": radius, "height": length,
                  "center": [defect[0], length / 2 + defect[1], defect[2]], "material": 1}
        features = [{"id": a, "part": fixed_id, "type": "cylinder_end", "side": 1},
                    {"id": b, "part": moving_id, "type": "cylinder_end", "side": -1}]
        constraints += [
            {"id": "end_direction", "type": "aligned", "a": a, "b": b,
             "mode": "opposed", "angle_tolerance_degrees": .01},
            {"id": "common_axis", "type": "coaxial", "a": a, "b": b,
             "tolerance": 1e-6, "angle_tolerance_degrees": .01},
            {"id": "section_radius", "type": "equal_radius", "a": a, "b": b, "tolerance": 1e-6},
        ]
        scope = "Derived cylinder ends, circular section radii and axial alignment; solid blanks, not a fluid connection"
    elif family == "shaft_hub":
        fixed = {"type": "cylinder", "radius": radius * .48, "height": length * 2,
                 "material": 1}
        moving = {"type": "difference", "center": defect, "children": [
            {"type": "cylinder", "radius": radius * 1.8, "height": length * .55, "material": 2},
            {"type": "cylinder", "radius": radius * .68, "height": length * .8}], "cut_material": 2}
        features = [{"id": a, "part": fixed_id, "type": "cylinder_axis"},
                    {"id": b, "part": moving_id, "type": "declared", "point": [0, 0, 0],
                     "direction": [0, 1, 0], "direction_kind": "axis"}]
        constraints.append({"id": "common_axis", "type": "coaxial", "a": a, "b": b,
                            "tolerance": 1e-6, "angle_tolerance_degrees": .01})
        scope = "Derived shaft axis and explicitly declared CSG hub datum; relation pass does not certify bore fit or engagement"
    elif family == "ornament_mount":
        fixed = {"type": "box", "size": [1.7, 1.4, .25], "center": [0, 0, -.125], "material": 0}
        moving = {"type": "union", "center": defect, "children": [
            {"type": "cylinder", "radius": radius, "height": .12,
             "rotation": [90, 0, 0], "center": [0, 0, .06], "material": 1},
            {"type": "ellipsoid", "radii": [radius * .9, radius * .7, length * .55],
             "center": [0, 0, length * .55 + .1], "material": 3},
            {"type": "torus", "major_radius": radius * 1.5, "minor_radius": .065,
             "center": [0, 0, length * .65], "material": 2}]}
        features = [{"id": a, "part": fixed_id, "type": "box_face", "axis": "z", "side": 1},
                    {"id": b, "part": moving_id, "type": "declared", "point": [0, 0, 0],
                     "direction": [0, 0, -1], "direction_kind": "normal"}]
        constraints.append({"id": "mount_direction", "type": "aligned", "a": a, "b": b,
                            "mode": "opposed", "angle_tolerance_degrees": .01})
        scope = "Derived plinth face and declared composite mounting datum; no structural support or full footprint proof"
    else:
        raise ValueError(f"Unknown family {family}")
    scale = rng.uniform(.85, 1.15)
    parent = {"type": "union", "rotation": [0, 0, rng.uniform(-32, 32)], "scale": scale,
              "translate": [rng.uniform(-.2, .2), rng.uniform(-.2, .2), rng.uniform(0, .15)],
              "children": [fixed]}
    scene = {"version": 1, "name": family, "bounds": [[-3, -3, -1.5], [3, 3, 3]],
             "materials": copy.deepcopy(MATERIALS), "root": parent,
             "assembly": {"parts": [{"id": fixed_id, "path": "/root/children/0", "role": "reference"}], "constraints": []}}
    request = {"expected_revision": scene_revision(scene), "operations": [
        {"op": "add_part", "id": moving_id, "node": moving, "role": "placed_component"}],
        "add_features": features, "add_constraints": constraints}
    return scene, request, scope


def run(output, variants=4, previews=True):
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    records = []
    for family in FAMILIES:
        for variant in range(variants):
            seed = 521901 + 100 * FAMILIES.index(family) + variant
            seed_scene, construction, scope = exercise_input(family, seed)
            built = construct_document(seed_scene, construction)
            before = feedback_document(built["scene"])
            assert before["status"] == "fail" and len(before["candidates"]) == 1
            # Deliberately only consume the feedback response for repair.
            request = before["candidates"][0]["request"]
            fixed = apply_transaction(built["scene"], request)
            after = feedback_document(fixed["scene"])
            assert after["status"] == "pass", after
            assert built["scene"]["assembly"] == fixed["scene"]["assembly"]
            assert built["scene"]["modeling"] == fixed["scene"]["modeling"]
            assert fixed["scene"]["root"]["children"][0] == seed_scene["root"]["children"][0]
            left, right = copy.deepcopy(built["scene"]), copy.deepcopy(fixed["scene"])
            left["root"]["children"][1] = right["root"]["children"][1] = None
            assert left == right
            try:
                apply_transaction(fixed["scene"], request)
            except AgentError as error:
                assert error.code == "stale_revision"
            else:
                raise AssertionError("Stale repair was accepted")
            directory = output / f"{family}-{variant}"
            directory.mkdir(parents=True, exist_ok=True)
            files = {"seed.json": seed_scene, "construction.json": construction,
                     "before.json": built["scene"], "before-feedback.json": before,
                     "repair.json": request, "after.json": fixed["scene"], "after-feedback.json": after}
            for name, value in files.items():
                atomic_write(directory / name, json_bytes(value))
            if previews and variant == 0:
                camera = {"position": [3.6, -5, 3], "target": [0, .15, .4],
                          "up": [0, 0, 1], "projection": "perspective", "fov_y_degrees": 36}
                for label, scene in (("before", built["scene"]), ("after", fixed["scene"])):
                    png, metadata = preview_document(scene, camera=camera, width=360, height=270)
                    atomic_write(directory / f"{label}.png", png)
                    atomic_write(directory / f"{label}.preview.json", json_bytes(metadata))
                atomic_write(directory / "camera.json", json_bytes(camera))
            records.append({"family": family, "seed": seed, "variant": variant,
                            "directory": directory.name, "scope": scope,
                            "before": before["summary"], "after": after["summary"],
                            "repair_derived_from": "public feedback candidate only",
                            "unrelated_geometry_and_intent_preserved": True, "stale_revision_rejected": True,
                            "before_revision": built["revision"], "after_revision": fixed["revision"],
                            "files_sha256": {name: hashlib.sha256((directory/name).read_bytes()).hexdigest() for name in files}})
    report = {"status": "pass", "scope": "Scripted construction and measurement-driven translation exercises",
              "is_llm_success_rate": False, "complete_design_proof": False,
              "cases": records, "case_count": len(records), "families": list(FAMILIES),
              "limitations": ["Only declared feature relations are gated; no general collision, support or bore-fit certificate",
                              "Declared datums on CSG are intent; primitive parameters are derived only for supported bindings",
                              "These cases exercise translation repair; rotations and dimensions have separate unit regressions"]}
    atomic_write(output / "report.json", json_bytes(report))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "artifacts/general-modeling/exercises")
    parser.add_argument("--variants", type=int, choices=range(1, 9), default=4)
    parser.add_argument("--no-previews", action="store_true")
    args = parser.parse_args()
    report = run(args.output, args.variants, not args.no_previews)
    print(json.dumps({"status": report["status"], "cases": report["case_count"], "families": report["families"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
