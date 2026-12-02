#!/usr/bin/env python3
"""Reproduce one recorded pixel-guided agent repair; no LLM is rerun.

The original agent received a blocked scene, a diagnostic image/frame and one
pixel. It inferred the rail dimensions from neighboring geometry and declared
route intent. This replay checks its recorded decision through the public API.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from forge_core.agent import (AgentError, analyze_document, apply_transaction,
                              diagnostics_document, pick_document, scene_revision)
from forge_core.cli import atomic_write, json_bytes


def replay():
    directory = ROOT / "artifacts" / "pixel-repair-trial"
    names = ("input-scene.json", "input-frame.diagnostics.json", "input-pick.json",
             "proposed-transaction.json", "repaired-scene.json")
    records = {name: json.loads((directory / name).read_text(encoding="utf-8")) for name in names}
    source = records["input-scene.json"]
    frame = records["input-frame.diagnostics.json"]["frame"]
    pixel = records["input-pick.json"]["pixel"]
    before = analyze_document(source)
    _, fresh_before = diagnostics_document(source, camera=frame["camera"], width=frame["width"], height=frame["height"])
    if fresh_before["frame"] != frame or fresh_before["coverage"]["status"] != "complete":
        raise AssertionError("Recorded frame no longer agrees with the source scene and camera")
    picked = pick_document(source, fresh_before["frame"], pixel)
    request = records["proposed-transaction.json"]
    if picked["status"] != "hit" or picked["part_id"] != records["input-pick.json"]["part_id"]:
        raise AssertionError("Recorded pixel no longer identifies its unique obstructing part")
    if request.get("require_constraints") is not True or len(request["operations"]) != 1:
        raise AssertionError("The trial requires one fully guarded operation")
    if request["operations"][0].get("part") != picked["part_id"]:
        raise AssertionError("Recorded operation does not address the picked part")
    fixed = apply_transaction(source, request)
    if before["summary"] != {"total": 223, "pass": 222, "fail": 1, "unknown": 0}:
        raise AssertionError("The blocked input no longer reproduces exactly one failed constraint")
    if fixed["analysis"]["status"] != "pass" or fixed["analysis"]["summary"] != {"total": 223, "pass": 223, "fail": 0, "unknown": 0}:
        raise AssertionError("The recorded repair no longer passes every declared relationship")
    if scene_revision(fixed["scene"]) != scene_revision(records["repaired-scene.json"]):
        raise AssertionError("Recorded transaction no longer reproduces the recorded repaired scene")
    index = int(picked["path"].rsplit("/", 1)[1])
    unchanged_source, unchanged_fixed = copy.deepcopy(source), copy.deepcopy(fixed["scene"])
    old = unchanged_source["root"]["children"][index]
    new = unchanged_fixed["root"]["children"][index]
    if {key: value for key, value in old.items() if key not in ("center", "size")} != {key: value for key, value in new.items() if key not in ("center", "size")}:
        raise AssertionError("An unrelated field changed on the picked part")
    if old["center"][1:] != new["center"][1:] or old["size"][1:] != new["size"][1:]:
        raise AssertionError("The recorded repair changed an axis other than X")
    unchanged_source["root"]["children"][index] = unchanged_fixed["root"]["children"][index] = None
    if unchanged_source != unchanged_fixed:
        raise AssertionError("The repair changed another part, a constraint or scene metadata")
    try:
        pick_document(fixed["scene"], frame, pixel)
    except AgentError as error:
        if error.code != "stale_revision":
            raise
    else:
        raise AssertionError("An old diagnostic frame was accepted after the edit")
    _, after = diagnostics_document(fixed["scene"], camera=frame["camera"], width=frame["width"], height=frame["height"])
    refreshed_pick = pick_document(fixed["scene"], after["frame"], pixel)
    if refreshed_pick["status"] != "background" or after["coverage"]["status"] != "complete":
        raise AssertionError("The matched repaired diagnostic no longer clears the selected ray")
    if fresh_before["status_counts"]["unknown"] or after["status_counts"]["unknown"]:
        raise AssertionError("Unexpected unknown geometry in the recorded diagnostic frames")
    return {"status": "pass", "scope": "Replay of one recorded agent decision, not a new model trial or success-rate estimate",
            "input_revision": picked["revision"], "output_revision": fixed["revision"],
            "pixel": pixel, "picked_part": picked["part_id"],
            "before": before["summary"], "after": fixed["analysis"]["summary"],
            "unchanged_parts": len(source["assembly"]["parts"]) - 1,
            "constraints_and_other_scene_data_preserved": True, "stale_frame_rejected": True,
            "refreshed_pixel_status": refreshed_pick["status"],
            "diagnostic_status_counts": {"before": fresh_before["status_counts"], "after": after["status_counts"]},
            "limits": "Ambiguous boundary pixels remain ambiguous; this native replay does not audit Blender context",
            "recorded_inputs_sha256": {name: hashlib.sha256((directory / name).read_bytes()).hexdigest() for name in names}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Optional JSON replay report")
    args = parser.parse_args()
    result = replay()
    if args.output:
        if args.output.resolve().is_relative_to((ROOT / "artifacts" / "pixel-repair-trial").resolve()):
            parser.error("Write the replay report outside the recorded trial directory")
        atomic_write(args.output, json_bytes(result))
    print(json.dumps(result, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
