#!/usr/bin/env python3
"""Replay the recorded agent transaction; does not rerun an LLM.

The independent reference was withheld during the original agent trial and is
published here afterwards so the geometric verification can be reproduced.
"""
from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
import sys

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from forge_core import Scene
from forge_core.agent import analyze_document, apply_transaction, scene_revision


def replay():
    directory = ROOT / "artifacts" / "agent-trial"
    read = lambda name: json.loads((directory / name).read_text(encoding="utf-8"))
    source, request, expected = read("input.json"), read("request.json"), read("expected.json")
    fixed = apply_transaction(source, request)["scene"]
    before, after = analyze_document(source), analyze_document(fixed)
    if before["summary"]["fail"] != 9 or after["summary"] != {"total": 34, "pass": 34, "fail": 0, "unknown": 0}:
        raise AssertionError("Recorded trial no longer reproduces its expected constraint results")
    if scene_revision(fixed) != scene_revision(read("repaired.json")):
        raise AssertionError("Transaction no longer reproduces the recorded scene")
    allowed = {"step_02", "step_06", "landing"}
    indices = {int(part["path"].split("/")[-1]) for part in source["assembly"]["parts"] if part["id"] in allowed}
    other_source, other_fixed = copy.deepcopy(source), copy.deepcopy(fixed)
    for i, (a, b) in enumerate(zip(source["root"]["children"], fixed["root"]["children"])):
        if i in indices:
            if {k: v for k, v in a.items() if k not in ("center", "translate")} != {k: v for k, v in b.items() if k not in ("center", "translate")}:
                raise AssertionError("An allowed translation changed a shape field")
            other_source["root"]["children"][i] = other_fixed["root"]["children"][i] = None
    if other_source != other_fixed:
        raise AssertionError("Unrelated scene data changed")
    bounds = np.asarray(expected["bounds"])
    points = np.random.default_rng(1729).uniform(bounds[0], bounds[1], (10_000, 3))
    error = float(np.max(np.abs(Scene.from_dict(fixed).sample(points) - Scene.from_dict(expected).sample(points))))
    if error > 1e-12:
        raise AssertionError(f"Independent reference error exceeds tolerance: {error}")
    return {"result": "pass", "description": "Replay of recorded agent decisions, not a fresh model evaluation",
            "before": before["summary"], "after": after["summary"],
            "unaffected_parts_preserved": len(source["root"]["children"]) - len(indices),
            "reference_probe_points": len(points), "maximum_reference_field_error": error,
            "expected_file_sha256": hashlib.sha256((directory / "expected.json").read_bytes()).hexdigest()}


if __name__ == "__main__":
    print(json.dumps(replay(), indent=2))
