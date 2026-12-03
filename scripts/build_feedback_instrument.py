#!/usr/bin/env python3
"""Build a desk telescope through public construction and measured feedback.

This is a reproducible authored exercise. Its repair policy consumes measured
feedback without a part-name lookup or reference repair. Datum agreement does
not establish optical behavior, material contact, physical fit or stability.
"""
from __future__ import annotations

import argparse
from collections import Counter
import copy
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from forge_core.agent import (AgentError, apply_transaction, construct_document,
                              feedback_document, inspect_document, scene_revision)
from forge_core.cli import atomic_write, json_bytes


CAMERA = {"position": [7.8, -5.3, 4.5], "target": [0, .3, 1.45],
          "up": [0, 0, 1], "projection": "perspective", "fov_y_degrees": 25}
MATERIALS = [
    {"name": "Slate enamel", "color": [.075, .13, .17], "metallic": .35, "roughness": .30},
    {"name": "Teal barrel enamel", "color": [.06, .46, .42], "metallic": .35, "roughness": .23},
    {"name": "Brushed brass", "color": [.80, .60, .29], "metallic": .86, "roughness": .24},
    {"name": "Dark ocular", "color": [.055, .065, .08], "metallic": .35, "roughness": .26},
    {"name": "Reflective lens disk", "color": [.035, .18, .22], "metallic": .82, "roughness": .11},
    {"name": "Grip", "color": [.085, .095, .11], "metallic": .08, "roughness": .42},
]
AXIS_ANGLE = -14.0
AXIS = [0.0, math.cos(math.radians(AXIS_ANGLE)), math.sin(math.radians(AXIS_ANGLE))]
PIVOT = [0.0, 0.0, 2.25]
SOURCE_FILES = ("scripts/build_feedback_instrument.py", "forge_core/core.py", "forge_core/agent.py",
                "forge_core/construction.py", "forge_core/modeling.py", "forge_core/feedback.py",
                "render_cpu.py", "forge_core/cycles_scene.py", "forge_core/material_mesh.py")


def along_axis(distance):
    return [PIVOT[i] + AXIS[i] * distance for i in range(3)]


def cylinder(radius, height, material, center=None, rotation=None):
    node = {"type": "cylinder", "radius": radius, "height": height, "material": material}
    if center is not None:
        node["center"] = center
    if rotation is not None:
        node["rotation"] = rotation
    return node


def ring(outer, inner, length, distance, material=2):
    bevel = min(.055, length * .24, (outer - inner) / 2)
    barrel = {"type": "union", "children": [
        cylinder(outer - bevel, length, material),
        cylinder(outer, length - 2 * bevel, material),
        {"type": "torus", "major_radius": outer - bevel, "minor_radius": bevel,
         "center": [0, -length / 2 + bevel, 0], "material": material},
        {"type": "torus", "major_radius": outer - bevel, "minor_radius": bevel,
         "center": [0, length / 2 - bevel, 0], "material": material},
    ]}
    return {"type": "difference", "material": material,
            "center": along_axis(distance), "rotation": [AXIS_ANGLE, 0, 0],
            "children": [barrel, cylinder(inner, length + .3, material)]}


def declared(id_, part, point=None, direction=None):
    feature = {"id": id_, "part": part, "type": "declared", "point": point or [0, 0, 0]}
    if direction is not None:
        feature.update(direction=direction, direction_kind="axis")
    return feature


def coincide(id_, a, b):
    return {"id": id_, "type": "coincident", "a": a, "b": b, "tolerance": 1e-5}


def aligned(id_, a, b):
    return {"id": id_, "type": "aligned", "a": a, "b": b,
            "mode": "same", "angle_tolerance_degrees": .01}


def construction_inputs():
    base = {"type": "rounded_box", "size": [3.3, 2.3, .3], "radius": .13,
            "center": [0, 0, .29], "material": 0}
    seed = {"version": 1, "name": "Meridian desk telescope",
            "bounds": [[-2.0, -2.4, -.1], [2.0, 2.8, 3.5]],
            "materials": MATERIALS, "camera": CAMERA,
            "root": {"type": "union", "children": [base]},
            "assembly": {"parts": [{"id": "base", "path": "/root/children/0", "role": "instrument base"}],
                         "constraints": []},
            "notes": {"design": "Brass and teal desktop observatory instrument",
                      "units": "arbitrary scene units",
                      "lens": "Reflective display disk; no glass transmission or optical model",
                      "intent": "Construction datums place components; the declared checks do not certify solid contact or strength"}}
    yoke = {"type": "union", "center": [0, 0, 1.95], "material": 0, "children": [
        {"type": "rounded_box", "size": [1.80, .38, .20], "radius": .08, "center": [0, 0, -.5]},
        {"type": "rounded_box", "size": [.18, .38, 1.20], "radius": .08, "center": [-.82, 0, .1]},
        {"type": "rounded_box", "size": [.18, .38, 1.20], "radius": .08, "center": [.82, 0, .1]},
    ]}
    rear = ring(.62, .255, .34, 1.5)
    # The authored fault exists only in the input. The repair policy below does
    # not read these values or infer a target from this construction function.
    rear["center"][0] += .23
    rear["center"][2] += .16
    nodes = [
        ("base_trim", {"type": "rounded_box", "size": [3.45, 2.45, .12], "radius": .055,
                       "center": [0, 0, .08], "material": 2}, "brass plinth trim"),
        ("pedestal", cylinder(.28, 1.01, 2, [0, 0, .945], [90, 0, 0]), "upright mount"),
        ("yoke", yoke, "fork mount"),
        ("barrel", ring(.58, .50, 3.0, 0, 1), "hollow telescope barrel"),
        ("front_collar", ring(.65, .495, .40, -1.5), "objective collar"),
        ("lens_disk", cylinder(.52, .08, 4, along_axis(-1.52), [AXIS_ANGLE, 0, 0]), "reflective lens placeholder"),
        ("rear_collar", rear, "rear adapter collar"),
        ("eyepiece", ring(.27, .18, .64, 1.92, 3), "hollow ocular tube"),
        ("eyepiece_band", ring(.32, .25, .12, 2.08), "ocular trim band"),
        ("saddle", ring(.68, .56, .28, 0), "barrel mounting ring"),
        ("pivot_pins", {"type": "union", "center": PIVOT, "material": 2, "children": [
            cylinder(.13, .30, 2, [-.77, 0, 0], [0, 0, 90]),
            cylinder(.13, .30, 2, [.77, 0, 0], [0, 0, 90])]}, "paired trunnion pins"),
        ("knobs", {"type": "union", "center": PIVOT, "material": 5, "children": [
            cylinder(.21, .16, 5, [-.99, 0, 0], [0, 0, 90]),
            cylinder(.21, .16, 5, [.99, 0, 0], [0, 0, 90])]}, "paired tilt grips"),
    ]
    features = [
        declared("base_bottom", "base", [0, 0, -.15]),
        declared("base_top", "base", [0, 0, .15]),
        declared("trim_top", "base_trim", [0, 0, .06]),
        {"id": "pedestal_bottom", "part": "pedestal", "type": "cylinder_end", "side": -1},
        {"id": "pedestal_top", "part": "pedestal", "type": "cylinder_end", "side": 1},
        declared("yoke_foot", "yoke", [0, 0, -.5]),
        declared("yoke_pivot", "yoke", [0, 0, .30]),
        declared("saddle_center", "saddle"),
        declared("saddle_axis", "saddle", direction=[0, 1, 0]),
        declared("barrel_center", "barrel"),
        declared("barrel_front", "barrel", [0, -1.5, 0]),
        declared("barrel_rear", "barrel", [0, 1.5, 0]),
        declared("barrel_axis", "barrel", direction=[0, 1, 0]),
        declared("front_center", "front_collar"),
        declared("front_axis", "front_collar", direction=[0, 1, 0]),
        declared("lens_seat", "front_collar", [0, .02, 0]),
        {"id": "lens_back", "part": "lens_disk", "type": "cylinder_end", "side": 1},
        {"id": "lens_axis", "part": "lens_disk", "type": "cylinder_axis"},
        declared("rear_center", "rear_collar"),
        declared("rear_axis", "rear_collar", direction=[0, 1, 0]),
        declared("rear_outlet", "rear_collar", [0, .10, 0]),
        declared("ocular_inlet", "eyepiece", [0, -.32, 0]),
        declared("ocular_axis", "eyepiece", direction=[0, 1, 0]),
        declared("ocular_band_seat", "eyepiece", [0, .16, 0]),
        declared("band_center", "eyepiece_band"),
        declared("pins_center", "pivot_pins"),
        declared("knobs_center", "knobs"),
    ]
    constraints = [
        coincide("plinth_stack", "trim_top", "base_bottom"),
        coincide("pedestal_seat", "base_top", "pedestal_bottom"),
        coincide("fork_mount", "pedestal_top", "yoke_foot"),
        coincide("saddle_mount", "yoke_pivot", "saddle_center"),
        coincide("barrel_centering", "saddle_center", "barrel_center"),
        aligned("barrel_direction", "saddle_axis", "barrel_axis"),
        coincide("objective_collar", "barrel_front", "front_center"),
        aligned("objective_direction", "barrel_axis", "front_axis"),
        coincide("lens_seating", "lens_seat", "lens_back"),
        aligned("lens_direction", "barrel_axis", "lens_axis"),
        coincide("rear_body_seating", "barrel_rear", "rear_center"),
        aligned("rear_direction", "barrel_axis", "rear_axis"),
        coincide("ocular_seating", "ocular_inlet", "rear_outlet"),
        aligned("ocular_direction", "barrel_axis", "ocular_axis"),
        coincide("ocular_band", "ocular_band_seat", "band_center"),
        coincide("trunnion_centering", "saddle_center", "pins_center"),
        coincide("grip_centering", "pins_center", "knobs_center"),
    ]
    transaction = {"expected_revision": scene_revision(seed),
                   "operations": [{"op": "add_part", "id": id_, "node": node, "role": role}
                                  for id_, node, role in nodes],
                   "add_features": features, "add_constraints": constraints,
                   "require_constraints": False}
    return seed, transaction


def measured_repair(scene, inspection, feedback):
    """Choose measured corrections without a fixture ID or target coordinate."""
    if inspection["revision"] != feedback["revision"]:
        raise AssertionError("Inspection and feedback must refer to the same revision")
    affected = Counter(part for finding in feedback["findings"] if finding["status"] == "fail"
                       for part in finding["parts"])
    known_parts = {part["id"] for part in inspection["parts"]}
    candidates = sorted(feedback["candidates"], key=lambda candidate: (
        -affected[candidate["request"]["operations"][0]["part"]], candidate["finding"]))
    attempts = []
    for candidate in candidates:
        transaction = copy.deepcopy(candidate["request"])
        operations = transaction["operations"]
        if len(operations) != 1 or operations[0]["op"] != "translate" or operations[0]["part"] not in known_parts:
            continue
        if transaction["expected_revision"] != inspection["revision"] or transaction.get("require_constraints") is not True:
            raise AssertionError("Feedback did not return a fully guarded candidate")
        try:
            result = apply_transaction(scene, transaction)
        except AgentError as error:
            attempts.append({"finding": candidate["finding"], "status": "rejected", "error": error.as_dict()})
            continue
        attempts.append({"finding": candidate["finding"], "status": "accepted", "request": transaction})
        return transaction, result, attempts
    raise AssertionError("Measured feedback did not yield an accepted guarded repair")


def build(output, example_output):
    seed, construction = construction_inputs()
    input_copy = copy.deepcopy(seed)
    constructed = construct_document(seed, construction)
    if seed != input_copy:
        raise AssertionError("Construction mutated its seed")
    before = constructed["scene"]
    before_inspection = inspect_document(before)
    before_feedback = feedback_document(before)
    if before_feedback["summary"]["fail"] == 0:
        raise AssertionError("The intentional placement fault did not produce failed feedback")
    repair, repaired, attempts = measured_repair(before, before_inspection, before_feedback)
    after = repaired["scene"]
    after_inspection = inspect_document(after)
    after_feedback = feedback_document(after)
    if after_feedback["status"] != "pass":
        raise AssertionError("The guarded correction did not pass the declared datum relationships")
    changed = [p["id"] for p in before["assembly"]["parts"]
               if before["root"]["children"][int(p["path"].rsplit("/", 1)[1])] !=
               after["root"]["children"][int(p["path"].rsplit("/", 1)[1])]]
    if changed != [repair["operations"][0]["part"]]:
        raise AssertionError("The repair changed an unrelated part")
    untouched_before, untouched_after = copy.deepcopy(before), copy.deepcopy(after)
    index = int(next(p["path"] for p in before["assembly"]["parts"] if p["id"] == changed[0]).rsplit("/", 1)[1])
    untouched_before["root"]["children"][index] = untouched_after["root"]["children"][index] = None
    if untouched_before != untouched_after:
        raise AssertionError("A part declaration, feature, constraint, camera or unrelated field changed")
    records = {"seed.json": seed, "construction-request.json": construction,
               "construction-result.json": constructed, "before-scene.json": before,
               "before-inspection.json": before_inspection, "before-feedback.json": before_feedback,
               "repair-request.json": repair, "repair-result.json": repaired,
               "repair-attempts.json": attempts, "after-scene.json": after,
               "after-inspection.json": after_inspection, "after-feedback.json": after_feedback,
               "camera.json": CAMERA}
    for filename, value in records.items():
        atomic_write(output / filename, json_bytes(value))
    atomic_write(example_output, json_bytes(after))
    return {"status": "pass", "title": "Meridian desk telescope",
            "scope": "Authored construction exercise and deterministic feedback-driven correction; no new model success-rate trial",
            "named_parts": len(before["assembly"]["parts"]),
            "construction_operations": len(construction["operations"]),
            "before": before_feedback["summary"], "after": after_feedback["summary"],
            "changed_parts": changed, "unchanged_parts": len(before["assembly"]["parts"]) - len(changed),
            "constraints_and_other_scene_data_preserved": True,
            "input_revision": before_inspection["revision"], "output_revision": after_inspection["revision"],
            "repair": {"policy": "Rank public feedback candidates by failed-part incidence; try fully guarded translations",
                       "fixture_part_name_lookup": False, "target_coordinates_hardcoded": False,
                       "attempts": len(attempts), "transaction": "repair-request.json"},
            "feature_coverage": after_inspection["modeling"]["coverage"],
            "feedback_coverage": after_feedback["coverage"],
            "complete_design_proof": False,
            "limits": ["Most interfaces are explicitly declared construction datums on CSG parts; datum coincidence is not proof of an occupied surface",
                       "The analytic box pixel backend does not cover these curved/Boolean solids; the separate mesh backend is explicitly sampled",
                       "Undeclared collisions, physical contact, optical behavior, fabrication fit and stability are not certified",
                       "The lens is an opaque reflective display disk; this example does not exercise the available glass transmission controls",
                       "Cycles receives a resolution-128 sampled mesh; thin features and sharp edges have discretization error",
                       "Bounded material refinement reduces triangle-label seams but finite probes cannot prove every material boundary; interpolated smooth normals do not promise pixel-identical shading",
                       "The repair is a deterministic policy applied to one authored fault, not an LLM reliability benchmark"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "artifacts/general-modeling/instrument")
    parser.add_argument("--example-output", type=Path, default=ROOT / "examples/feedback_instrument.json")
    parser.add_argument("--render", action="store_true", help="Render the matched native Cycles CPU pair")
    parser.add_argument("--blender", default="blender")
    args = parser.parse_args()
    output = args.output.expanduser().resolve()
    example_output = args.example_output.expanduser().resolve()
    source_hashes = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in SOURCE_FILES}
    report = build(output, example_output)
    report["rendered"] = False
    if args.render:
        report["render_commands"] = []
        for phase in ("before", "after"):
            command = [sys.executable, str(ROOT / "render_cpu.py"), str(output / f"{phase}-scene.json"),
                       "--output", str(output / f"{phase}.png"), "--camera-json", str(output / "camera.json"),
                       "--width", "960", "--height", "640", "--samples", "48", "--resolution", "128",
                       "--threads", "8", "--blender", args.blender]
            subprocess.run(command, cwd=ROOT, check=True)
            report["render_commands"].append(command)
        report["rendered"] = True
        report["renders"] = {}
        for phase in ("before", "after"):
            metadata = json.loads((output / f"{phase}.json").read_text())
            if metadata["source_sha256"] != hashlib.sha256((output / f"{phase}-scene.json").read_bytes()).hexdigest():
                raise AssertionError("Render source hash does not match the recorded scene")
            report["renders"][phase] = {key: metadata.get(key) for key in
                ("backend", "device", "samples", "threads", "resolution", "width", "height", "denoiser",
                 "vertices", "triangles", "watertight", "total_seconds", "camera", "source_sha256",
                 "base_vertex_count", "material_refinement", "smooth_normal_policy")}
        if report["renders"]["before"]["camera"] != report["renders"]["after"]["camera"]:
            raise AssertionError("Before/after render cameras do not match")
    current_hashes = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in SOURCE_FILES}
    if current_hashes != source_hashes:
        raise AssertionError("Source changed during the run; repeat before publishing one source manifest")
    report["source_sha256"] = source_hashes
    if (output / "draft-after.png").is_file():
        report["visual_review"] = {
            "draft": "draft-before.png and draft-after.png retain the first 128-grid render pair",
            "observed": "Near-flush lens seating and sharp collar boundaries produced jagged material seams; the initial front camera hid the ocular",
            "refinement": "Recessed the lens, rounded collar edges with native cylinders/tori, adjusted intended cosmetic overlaps, and moved to a more side-on matched camera",
            "evidence": "Draft render source paths are historical; draft-before-scene.json and draft-after-scene.json preserve their source bytes",
            "renderer_correction": "Bounded conforming material subdivision reduces coarse face-label seams while retaining the original extracted surface; the renderer-baseline and renderer-refined images compare the same native scene and camera",
            "remaining_limit": "Finite material labels, sampled silhouettes and CPU sampling grain remain; this is not a machined-CAD surface or optical simulation"}
    report["artifact_sha256"] = {path.name: hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(output.iterdir()) if path.is_file() and path.suffix != ".log" and path.name != "report.json"}
    report["example_sha256"] = hashlib.sha256(example_output.read_bytes()).hexdigest()
    atomic_write(output / "report.json", json_bytes(report))
    print(json.dumps({"status": report["status"], "named_parts": report["named_parts"],
                      "before": report["before"], "after": report["after"],
                      "changed_parts": report["changed_parts"], "rendered": report["rendered"],
                      "report": str(output / "report.json")}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
