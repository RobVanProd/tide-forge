"""Agent boundary, atomic-edit and real transport regressions."""
from __future__ import annotations

import base64
import copy
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image

from forge_core import Scene, SceneError
from forge_core.agent import (AgentError, apply_transaction, call_tool, inspect_document,
                              probe_document, scene_revision)
from forge_core.cli import main as cli_main


ROOT = Path(__file__).resolve().parents[1]


def example():
    return {"version": 1, "bounds": [[-5, -5, -5], [5, 5, 5]],
            "root": {"type": "union", "children": [
                {"type": "box", "size": [1, 1, 1], "center": [-1, 0, 0]},
                {"type": "box", "size": [1, 1, 1], "center": [1, 0, 0]}]},
            "assembly": {"parts": [{"id": "a", "path": "/root/children/0"},
                                     {"id": "b", "path": "/root/children/1"}],
                         "constraints": [{"id": "gap", "type": "clearance", "a": "a", "b": "b", "minimum": .5}]}}


def transaction(document, operations, **options):
    return {"expected_revision": scene_revision(document), "operations": operations, **options}


class AgentBoundaryTests(unittest.TestCase):
    def test_scene_document_mutation_cannot_desynchronize_revision_and_field(self):
        scene = Scene.from_dict(example())
        old_revision = scene_revision(scene)
        scene.document["root"]["children"][0]["center"] = [-3, 0, 0]
        result = probe_document(scene, [[-3, 0, 0], [-1, 0, 0]])
        self.assertEqual(result["inside"], [True, False])
        self.assertNotEqual(result["revision"], old_revision)
        self.assertEqual(result["revision"], inspect_document(scene)["revision"])

    def test_batch_failure_cannot_leave_first_edit_applied(self):
        document = example()
        original = copy.deepcopy(document)
        request = transaction(document, [
            {"op": "translate", "part": "a", "delta": [0, 1, 0]},
            {"op": "set", "part": "b", "values": {"size": [-1, 1, 1]}}])
        with self.assertRaises(SceneError):
            apply_transaction(document, request)
        self.assertEqual(document, original)

    def test_world_move_obeys_nested_rotation_and_nonuniform_scale(self):
        document = example()
        document["root"]["rotation"] = [0, 0, 90]
        document["root"]["scale"] = [2, 3, 1]
        before = inspect_document(document)["parts"][0]["bounds"]
        result = apply_transaction(document, transaction(document, [
            {"op": "translate", "part": "a", "delta": [3, 2, .25], "space": "world"}]))
        after = inspect_document(result["scene"])["parts"][0]["bounds"]
        np.testing.assert_allclose(np.array(after) - before, [[3, 2, .25], [3, 2, .25]], atol=1e-12)
        self.assertEqual(result["scene"]["root"]["children"][1], document["root"]["children"][1])

    def test_unknown_fields_cannot_silently_do_nothing(self):
        document = example()
        for fields in ({"raduis": .4}, {"height": 3}, {"children": []}, {"assembly": {}}):
            with self.subTest(fields=fields), self.assertRaises(AgentError):
                apply_transaction(document, transaction(document, [{"op": "set", "part": "a", "values": fields}]))

    def test_inventory_does_not_offer_ignored_primitive_children_for_editing(self):
        document = {"root": {"type": "sphere", "child": {"type": "box"}}}
        self.assertEqual([node["path"] for node in inspect_document(document)["nodes"]], ["/root"])
        with self.assertRaises(AgentError):
            apply_transaction(document, transaction(document, [{"op": "translate", "path": "/root/child", "delta": [1, 0, 0]}]))

    def test_gate_refuses_unknown_and_unconstrained_results(self):
        document = {"root": {"type": "sphere", "radius": 1}}
        request = transaction(document, [{"op": "translate", "path": "/root", "delta": [1, 0, 0]}], require_constraints=True)
        with self.assertRaises(AgentError) as caught:
            apply_transaction(document, request)
        self.assertEqual(caught.exception.code, "constraint_gate")
        self.assertEqual(caught.exception.details["analysis"]["status"], "unconstrained")
        document = example()
        document["root"]["children"] = [
            {"type": "sphere", "radius": .1, "center": [.7, .7, 0]},
            {"type": "torus", "major_radius": 1, "minor_radius": .1, "rotation": [90, 0, 0]}]
        document["assembly"]["constraints"] = [{"id": "touch", "type": "contact", "a": "a", "b": "b"}]
        with self.assertRaises(AgentError) as caught:
            apply_transaction(document, transaction(document, [{"op": "translate", "part": "a", "delta": [0, 0, 0]}], require_constraints=True))
        self.assertNotEqual(caught.exception.details["analysis"]["status"], "pass")

    def test_unused_definition_edits_are_validated(self):
        document = example()
        document["objects"] = {"unused": {"type": "sphere", "radius": 1}}
        with self.assertRaises(SceneError):
            apply_transaction(document, transaction(document, [{"op": "set", "path": "/objects/unused", "values": {"radius": -1}}]))

    def test_unknown_tool_and_arguments_return_actionable_error(self):
        for name, args in [("wrong", {}), ("tide_inspect", {"scene": example(), "surprise": True}), ("tide_probe", {"scene": example()})]:
            with self.subTest(name=name, args=args), self.assertRaises(AgentError):
                call_tool(name, args)

    def test_cli_rejected_transaction_leaves_existing_output_intact(self):
        import contextlib
        import io
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            document = example()
            (temp / "scene.json").write_text(json.dumps(document))
            (temp / "edit.json").write_text(json.dumps(transaction(document, [{"op": "set", "part": "a", "values": {"size": [-1, 1, 1]}}])))
            output = temp / "output.json"
            output.write_text("preserve me")
            with contextlib.redirect_stderr(io.StringIO()):
                code = cli_main(["edit", str(temp / "scene.json"), str(temp / "edit.json"), "--output", str(output)])
            self.assertEqual(code, 2)
            self.assertEqual(output.read_text(), "preserve me")

    def test_preview_sidecar_preserves_analysis_with_same_stem(self):
        import contextlib
        import io
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            (temp / "scene.json").write_text(json.dumps(example()))
            (temp / "before.json").write_text("existing analysis")
            with contextlib.redirect_stdout(io.StringIO()):
                code = cli_main(["preview", str(temp / "scene.json"), "--output", str(temp / "before.png"), "--view", "top", "--width", "64", "--height", "64"])
            self.assertEqual(code, 0)
            self.assertEqual((temp / "before.json").read_text(), "existing analysis")
            self.assertTrue((temp / "before.preview.json").is_file())


class MCPSubprocessTests(unittest.TestCase):
    def run_protocol(self, messages):
        process = subprocess.run([sys.executable, "-m", "forge_core.mcp"], cwd=ROOT,
                                 input="\n".join(json.dumps(m) if isinstance(m, dict) else m for m in messages) + "\n",
                                 text=True, capture_output=True, timeout=30, check=True)
        self.assertEqual(process.stderr, "")
        return [json.loads(line) for line in process.stdout.splitlines()]

    @staticmethod
    def handshake():
        return [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"}]

    def test_real_tool_discovery_inspection_edit_and_image_roundtrip(self):
        document = example()
        replies = self.run_protocol(self.handshake() + [
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "tide_inspect", "arguments": {"scene": document}}},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "tide_edit", "arguments": {"scene": document, "request": transaction(document, [{"op": "translate", "part": "a", "delta": [0, 1, 0]}], require_constraints=True)}}},
            {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "tide_preview", "arguments": {"scene": document, "view": "top", "width": 96, "height": 96}}},
        ])
        self.assertEqual([r["id"] for r in replies], [1, 2, 3, 4, 5])
        self.assertEqual(len(replies[1]["result"]["tools"]), 9)
        self.assertEqual(replies[2]["result"]["structuredContent"]["revision"], scene_revision(document))
        self.assertTrue(replies[3]["result"]["structuredContent"]["applied"])
        preview = replies[4]["result"]
        self.assertFalse(preview["isError"])
        with Image.open(BytesIO(base64.b64decode(preview["content"][1]["data"]))) as image:
            self.assertEqual(image.size, (96, 96))

    def test_protocol_recovers_after_bad_json_and_bad_scene(self):
        replies = self.run_protocol(self.handshake() + [
            "{bad json", '{"jsonrpc":"2.0","id":7,"method":"ping","params":{"value":NaN}}',
            {"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "tide_inspect", "arguments": {"scene": {"root": {"type": "unknown"}}}}},
            {"jsonrpc": "2.0", "id": 9, "method": "ping"},
        ])
        self.assertEqual(replies[1]["error"]["code"], -32700)
        self.assertEqual(replies[2]["error"]["code"], -32700)
        self.assertTrue(replies[3]["result"]["isError"])
        self.assertEqual(replies[4]["result"], {})

    def test_initialization_is_required_and_notifications_have_no_reply(self):
        replies = self.run_protocol([
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "ping"},
        ])
        self.assertEqual(len(replies), 2)
        self.assertEqual(replies[0]["error"]["code"], -32002)
        self.assertEqual(replies[1]["result"], {})


if __name__ == "__main__":
    unittest.main()
