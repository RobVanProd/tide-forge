"""The general artist feedback loop through public and real transport boundaries."""
from __future__ import annotations

import contextlib
import copy
from io import StringIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from forge_core.core import Scene, SceneError

from forge_core.agent import (AgentError, analyze_document, apply_transaction, call_tool,
                              construct_document, feedback_document, inspect_document,
                              scene_revision)
from forge_core.cli import main as cli_main

ROOT = Path(__file__).resolve().parents[1]


def joint():
    return {"version": 1, "bounds": [[-3, -3, -3], [3, 3, 3]],
            "root": {"type": "union", "children": [
                {"type": "cylinder", "radius": .2, "height": 1, "center": [0, -.5, 0]},
                {"type": "cylinder", "radius": .2, "height": 1, "center": [.3, .8, 0]}]},
            "assembly": {"parts": [{"id": "fixed", "path": "/root/children/0"},
                                     {"id": "moving", "path": "/root/children/1"}], "constraints": []},
            "modeling": {"features": [
                {"id": "a", "part": "fixed", "type": "cylinder_end", "side": 1},
                {"id": "b", "part": "moving", "type": "cylinder_end", "side": -1}],
                "constraints": [
                    {"id": "seat", "type": "coincident", "a": "a", "b": "b", "tolerance": 1e-6},
                    {"id": "direction", "type": "aligned", "a": "a", "b": "b", "mode": "opposed", "angle_tolerance_degrees": .01},
                    {"id": "axis", "type": "coaxial", "a": "a", "b": "b", "tolerance": 1e-6, "angle_tolerance_degrees": .01},
                    {"id": "diameter", "type": "equal_radius", "a": "a", "b": "b", "tolerance": 1e-6}]}}


class ModelingFeedbackIntegrationTests(unittest.TestCase):
    def test_one_part_union_seed_preserves_field_and_material(self):
        child={"type":"cylinder","radius":.3,"height":1.7,"center":[.2,-.1,.3],"material":1}
        materials=[{"color":[.2,.3,.4]},{"color":[.8,.4,.2]}]
        direct=Scene.from_dict({"root":child,"materials":materials})
        grouped=Scene.from_dict({"root":{"type":"union","children":[child]},"materials":materials})
        points=np.random.default_rng(15).uniform(-2,2,(100,3))
        for a,b in zip(direct.sample_with_material(points),grouped.sample_with_material(points)):
            np.testing.assert_array_equal(a,b)
        with self.assertRaises(SceneError):
            Scene.from_dict({"root":{"type":"union","children":[]}})

    def test_measured_candidate_repairs_joint_without_rewriting_intent(self):
        source = joint()
        original = copy.deepcopy(source)
        before = feedback_document(source)
        self.assertEqual(before["status"], "fail")
        self.assertFalse(before["complete_design_proof"])
        self.assertEqual(len(before["candidates"]), 1)
        candidate = before["candidates"][0]
        self.assertFalse(candidate["accepted"])
        fixed = apply_transaction(source, candidate["request"])
        self.assertEqual(fixed["analysis"]["summary"], {"total": 4, "pass": 4, "fail": 0, "unknown": 0})
        self.assertEqual(fixed["scene"]["modeling"], source["modeling"])
        self.assertEqual(fixed["scene"]["root"]["children"][0], source["root"]["children"][0])
        self.assertEqual(source, original)
        with self.assertRaises(AgentError) as stale:
            apply_transaction(fixed["scene"], candidate["request"])
        self.assertEqual(stale.exception.code, "stale_revision")

    def test_constraint_gate_includes_modeling_after_dimension_edit(self):
        source = joint()
        fixed = apply_transaction(source, feedback_document(source)["candidates"][0]["request"])["scene"]
        request = {"expected_revision": scene_revision(fixed), "require_constraints": True,
                   "operations": [{"op": "set", "part": "moving", "values": {"height": 2}}]}
        with self.assertRaises(AgentError) as caught:
            apply_transaction(fixed, request)
        self.assertEqual(caught.exception.code, "constraint_gate")
        self.assertTrue(any(r["domain"] == "modeling" and r["status"] == "fail"
                            for r in caught.exception.details["analysis"]["results"]))

    def test_construct_adds_geometry_and_intent_then_feedback_drives_repair(self):
        target = joint()
        seed = copy.deepcopy(target)
        seed.pop("modeling")
        seed["root"]["children"].pop()
        seed["assembly"]["parts"].pop()
        request = {"expected_revision": scene_revision(seed), "operations": [
            {"op": "add_part", "id": "moving", "node": target["root"]["children"][1]}],
            "add_features": target["modeling"]["features"],
            "add_constraints": target["modeling"]["constraints"]}
        result, png = call_tool("tide_construct", {"scene": seed, "request": request})
        self.assertIsNone(png)
        self.assertEqual(result["analysis"]["status"], "fail")
        feedback, _ = call_tool("tide_feedback", {"scene": result["scene"]})
        repaired = apply_transaction(result["scene"], feedback["candidates"][0]["request"])
        self.assertEqual(repaired["analysis"]["status"], "pass")
        self.assertEqual(seed["assembly"]["parts"], [{"id": "fixed", "path": "/root/children/0"}])
        with self.assertRaises(AgentError):
            construct_document(result["scene"], request)

    def test_construction_can_add_only_new_intent(self):
        source = joint()
        intent = source.pop("modeling")
        result = construct_document(source, {"expected_revision": scene_revision(source),
            "operations": [], "add_features": intent["features"], "add_constraints": intent["constraints"]})
        self.assertEqual(result["scene"]["root"], source["root"])
        self.assertEqual(result["scene"]["modeling"], intent)

    def test_no_declared_intent_is_not_a_design_pass(self):
        result = feedback_document({"root": {"type": "torus"}})
        self.assertEqual(result["status"], "unconstrained")
        self.assertFalse(result["coverage"]["all_scene_geometry_audited"])
        self.assertTrue(any(w["code"] == "no_declared_relationships" for w in result["warnings"]))
        self.assertEqual(result["candidates"], [])

    def test_cli_feedback_exit_and_metadata_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "scene.json"
            source.write_text(json.dumps(joint()))
            output = StringIO()
            with contextlib.redirect_stdout(output):
                code = cli_main(["feedback", str(source)])
            self.assertEqual(code, 1)
            self.assertEqual(json.loads(output.getvalue())["status"], "fail")
            broken = joint()
            broken["modeling"]["features"][0]["part"] = "missing"
            source.write_text(json.dumps(broken))
            with contextlib.redirect_stderr(StringIO()):
                self.assertEqual(cli_main(["validate", str(source)]), 2)

    def test_real_mcp_returns_construction_and_modeling_feedback(self):
        source = joint()
        messages = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {
                "name": "tide_feedback", "arguments": {"scene": source}}},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {
                "name": "tide_construct", "arguments": {"scene": source, "request": {
                    "expected_revision": scene_revision(source), "operations": [
                        {"op": "duplicate_part", "source_part": "fixed", "id": "spare", "delta": [1, 0, 0]}]}}}}]
        completed = subprocess.run([sys.executable, "-m", "forge_core.mcp"], cwd=ROOT,
            input="\n".join(json.dumps(m) for m in messages) + "\n", capture_output=True,
            text=True, check=True, timeout=30)
        self.assertEqual(completed.stderr, "")
        replies = [json.loads(line)["result"] for line in completed.stdout.splitlines()]
        self.assertFalse(replies[1]["isError"])
        self.assertEqual(replies[1]["structuredContent"]["status"], "fail")
        self.assertFalse(replies[2]["isError"])
        self.assertEqual(len(replies[2]["structuredContent"]["scene"]["assembly"]["parts"]), 3)


if __name__ == "__main__":
    unittest.main()
