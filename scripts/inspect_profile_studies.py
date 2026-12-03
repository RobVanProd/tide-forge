#!/usr/bin/env python3
"""Replay measured repairs through curved-surface pixel selection.

Pixel locations come from numeric diagnostics of the complete native surface.
They are not read from palette colors or a refracted beauty render. This is a
scripted API exercise; the independent Blender parity check is separate.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from forge_core.agent import (AgentError, apply_transaction, diagnostics_document,
                              feedback_document, pick_document, scene_revision)
from forge_core.cli import atomic_write, json_bytes
from forge_core.diagnostic_io import buffers_npz, diagnostic_png


def saved_bundle(directory, scene, resolution):
    buffers, metadata = diagnostics_document(scene, width=256, height=192, backend="mesh", mesh_resolution=resolution)
    atomic_write(directory / "diagnostics.json", json_bytes(metadata))
    atomic_write(directory / "buffers.npz", buffers_npz(buffers))
    for channel in ("parts", "depth", "normals", "status"):
        atomic_write(directory / f"{channel}.png", diagnostic_png(buffers, metadata, channel))
    return buffers, metadata


def unique_pixel(buffers, metadata, part_id):
    part = next((part for part in metadata["parts"] if part["id"] == part_id), None)
    if part is None:
        return None
    positions = np.argwhere((buffers["status"] == 1) & (buffers["part_id"] == part["index"]))
    if not len(positions):
        return None
    center = positions.mean(axis=0)
    y, x = positions[np.argmin(np.sum((positions-center)**2, axis=1))]
    return [int(x), int(y)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--studies", type=Path, default=ROOT / "artifacts/profile-workflow")
    parser.add_argument("--mesh-resolution", type=int, default=64)
    args = parser.parse_args()
    directory = args.studies.resolve()
    files = ["scripts/inspect_profile_studies.py", "forge_core/core.py", "forge_core/profiles.py",
             "forge_core/agent.py", "forge_core/mesh_diagnostics.py", "forge_core/diagnostic_io.py",
             "forge_core/camera.py", "forge_core/feedback.py", "forge_core/modeling.py",
             "forge_core/spatial.py", "forge_core/cli.py", "forge_core/__init__.py"]
    initial = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in files}
    report = {"passed": False, "source_sha256": initial, "cases": {},
              "scope": "Scripted selection of a measured repair candidate on the sampled opaque surface; not an LLM trial",
              "beauty_render_picking": False,
              "limits": ["The selected pixel belongs to its diagnostic frame, not a refracted or differently sampled beauty image",
                         "Native field ownership margins keep nearby part boundaries ambiguous",
                         "Pixels without a supported unique part stay uneditable; whole-scene physical correctness is not certified"]}
    for key in ("vase", "handle", "bracket"):
        before = json.loads((directory / key / "before-scene.json").read_text())
        expected = json.loads((directory / key / "scene.json").read_text())
        before_buffers, before_meta = saved_bundle(directory / key / "before-surface", before, args.mesh_resolution)
        feedback = feedback_document(before)
        accepted, picked, request = None, None, None
        attempts = []
        for candidate in feedback["candidates"]:
            part_id = candidate["request"]["operations"][0]["part"]
            pixel = unique_pixel(before_buffers, before_meta, part_id)
            if pixel is None:
                attempts.append({"part": part_id, "status": "no_unique_visible_pixel"})
                continue
            pick = pick_document(before, before_meta["frame"], pixel)
            if pick["status"] != "hit" or pick["part_id"] != part_id:
                raise AssertionError("Saved diagnostic pixel did not resolve its recorded unique part")
            try:
                accepted = apply_transaction(before, candidate["request"])
            except AgentError as error:
                attempts.append({"part": part_id, "status": "rejected", "error": error.as_dict()})
                continue
            picked, request = pick, candidate["request"]
            break
        if accepted is None or scene_revision(accepted["scene"]) != scene_revision(expected):
            raise AssertionError(f"{key}: pixel-selected guarded repair did not reproduce the authored final scene")
        try:
            pick_document(accepted["scene"], before_meta["frame"], picked["pixel"])
        except AgentError as error:
            if error.code != "stale_revision":
                raise
            stale = error.as_dict()
        else:
            raise AssertionError("Stale curved-surface frame was accepted")
        buffers, metadata = saved_bundle(directory / key / "surface", expected, args.mesh_resolution)
        final_picks = []
        for part in expected["assembly"]["parts"]:
            pixel = unique_pixel(buffers, metadata, part["id"])
            final_picks.append(pick_document(expected, metadata["frame"], pixel) if pixel is not None
                               else {"part_id": part["id"], "status": "no_unique_visible_pixel"})
        result = {"passed": True, "before_pick": picked, "repair_request": request,
                  "stale_frame_rejection": stale, "final_picks": final_picks, "attempts": attempts,
                  "input_revision": scene_revision(before), "output_revision": scene_revision(expected),
                  "final_counts": {name: int(np.count_nonzero(buffers["status"] == value))
                                   for value, name in enumerate(("background", "hit", "ambiguous", "unknown"))},
                  "mesh_sha256": metadata["mesh_sha256"], "frame": metadata["frame"]}
        atomic_write(directory / key / "pixel-repair.json", json_bytes(result))
        report["cases"][key] = result
    final = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in files}
    if initial != final:
        raise RuntimeError("Source changed during the pixel repair replay; rerun on a stable checkout")
    report["passed"] = True
    atomic_write(directory / "pixel-repairs.json", json_bytes(report))
    print(json.dumps({"passed": True, "report": str(directory / "pixel-repairs.json"),
                      "cases": {key: {"part": value["before_pick"]["part_id"],
                                      "pixel": value["before_pick"]["pixel"], "counts": value["final_counts"]}
                                for key, value in report["cases"].items()}}, indent=2))


if __name__ == "__main__":
    main()
