"""Real CLI/MCP transport and revision-safe diagnostic selection regressions."""
from __future__ import annotations

import base64
import contextlib
import copy
from io import BytesIO, StringIO
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image

from forge_core import __version__
from forge_core.agent import (AgentError, apply_transaction, call_tool, diagnostics_document,
                              pick_document, scene_revision)
from forge_core.cli import main as cli_main
from forge_core.diagnostic_io import buffers_npz, diagnostic_png


ROOT = Path(__file__).resolve().parents[1]
CAMERA = {"position": [0, -5, 0], "target": [0, 0, 0], "up": [0, 0, 1],
          "projection": "perspective", "fov_y_degrees": 40}


def scene():
    return {"version": 1, "bounds": [[-3, -2, -3], [3, 4, 3]],
            "root": {"type": "union", "children": [
                {"type": "box", "size": [2, 1, 2]},
                {"type": "box", "size": [2, 1, 2], "center": [0, 2, 0]}]},
            "assembly": {"parts": [{"id": "front", "path": "/root/children/0"},
                                     {"id": "rear", "path": "/root/children/1"}],
                         "constraints": [{"id": "gap", "type": "clearance", "a": "front", "b": "rear", "minimum": .5}]}}


class DiagnosticToolTests(unittest.TestCase):
    def test_pixel_resolves_front_part_world_surface_and_guarded_edit(self):
        document = scene()
        buffers, meta = diagnostics_document(document, camera=CAMERA, width=64, height=64)
        picked = pick_document(document, meta["frame"], [31, 31])
        self.assertEqual(picked["status"], "hit")
        self.assertEqual(picked["part_id"], "front")
        self.assertEqual(picked["path"], "/root/children/0")
        self.assertEqual(picked["frame_id"], meta["frame"]["id"])
        self.assertAlmostEqual(picked["point"][1], -.5, places=12)
        np.testing.assert_allclose(picked["normal"], [0, -1, 0], atol=1e-12)
        self.assertEqual(picked["depth"], buffers["depth"][31, 31])
        repaired = apply_transaction(document, {"expected_revision": picked["revision"],
            "operations": [{"op": "translate", "part": picked["part_id"], "delta": [.2, 0, 0]}],
            "require_constraints": True})
        self.assertEqual(repaired["analysis"]["status"], "pass")
        self.assertEqual(repaired["scene"]["root"]["children"][1], document["root"]["children"][1])
        with self.assertRaises(AgentError) as stale:
            pick_document(repaired["scene"], meta["frame"], [31, 31])
        self.assertEqual(stale.exception.code, "stale_revision")

    def test_frame_camera_resolution_and_checksum_changes_reject(self):
        document = scene()
        _, meta = diagnostics_document(document, camera=CAMERA, width=64, height=64)
        for key, value in [("camera", {**CAMERA, "position": [1, -5, 0]}),
                           ("width", 96), ("id", "0" * 64), ("version", True)]:
            frame = {**meta["frame"], key: value}
            with self.subTest(key=key), self.assertRaises(AgentError):
                pick_document(document, frame, [31, 31])
        for pixel in ([True, 2], [31., 31], [-1, 0], [64, 0], [0, 64], [0], "31,31"):
            with self.subTest(pixel=pixel), self.assertRaises(AgentError):
                pick_document(document, meta["frame"], pixel)

    def test_palette_is_display_only_and_npz_preserves_exact_data(self):
        buffers, meta = diagnostics_document(scene(), camera=CAMERA, width=64, height=64)
        with np.load(BytesIO(buffers_npz(buffers)), allow_pickle=False) as saved:
            self.assertEqual(set(saved.files), set(buffers))
            for key, values in buffers.items():
                np.testing.assert_array_equal(saved[key], values)
                self.assertEqual(saved[key].dtype, values.dtype)
        for channel in ("parts", "depth", "normals", "status"):
            with self.subTest(channel=channel), Image.open(BytesIO(diagnostic_png(buffers, meta, channel))) as png:
                self.assertEqual(png.size, (64, 64))
                if channel == "parts":
                    front = next(part for part in meta["parts"] if part["id"] == "front")
                    self.assertEqual(png.getpixel((31, 31)), tuple(front["color"]))
                if channel == "normals":
                    self.assertEqual(png.getpixel((31, 31)), (128, 0, 128))
        json.dumps(meta, allow_nan=False)

    def test_unnamed_occluder_makes_public_frame_unknown(self):
        document = scene()
        document["root"]["children"].append({"type": "sphere", "radius": .2, "center": [0, -1, 0]})
        buffers, meta = diagnostics_document(document, camera=CAMERA, width=64, height=64)
        self.assertEqual(meta["coverage"]["status"], "unknown")
        self.assertTrue(np.all(buffers["status"] == 3))
        picked = pick_document(document, meta["frame"], [31, 31])
        self.assertEqual(picked["status"], "unknown")
        self.assertIsNone(picked["part_id"])
        json.dumps(picked, allow_nan=False)

    def test_ambiguous_hit_cannot_offer_a_unique_edit_target(self):
        document = scene()
        document["root"]["children"][1] = copy.deepcopy(document["root"]["children"][0])
        _, meta = diagnostics_document(document, camera=CAMERA, width=64, height=64)
        picked = pick_document(document, meta["frame"], [31, 31])
        self.assertEqual(picked["status"], "ambiguous")
        self.assertIsNone(picked["part_id"])
        self.assertIsNone(picked["normal"])
        self.assertEqual({item["part_id"] for item in picked["candidates"]}, {"front", "rear"})
        json.dumps(picked, allow_nan=False)

    def test_cli_bundle_hashes_pick_and_input_collision_guard(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            source = folder / "scene.json"
            source.write_text(json.dumps(scene()))
            camera = folder / "camera.json"
            camera.write_text(json.dumps(CAMERA))
            prefix = folder / "frame"
            output = StringIO()
            with contextlib.redirect_stdout(output):
                code = cli_main(["diagnose", str(source), "--camera-json", str(camera),
                                 "--width", "64", "--height", "64", "--output-prefix", str(prefix)])
            self.assertEqual(code, 0)
            metadata = folder / "frame.diagnostics.json"
            saved = json.loads(metadata.read_text())
            for file in saved["files"].values():
                content = (folder / file["path"]).read_bytes()
                self.assertEqual(hashlib.sha256(content).hexdigest(), file["sha256"])
            command = subprocess.run([sys.executable, "-m", "forge_core", "pick", str(source),
                                      "--frame", str(metadata), "--pixel", "31", "31"],
                                     cwd=ROOT, capture_output=True, text=True, timeout=30)
            self.assertEqual(command.returncode, 0, command.stderr)
            self.assertEqual(json.loads(command.stdout)["part_id"], "front")
            # A source with the sidecar's exact name must survive an attempted overwrite.
            collision = folder / "collision.diagnostics.json"
            original = json.dumps(scene())
            collision.write_text(original)
            with contextlib.redirect_stderr(StringIO()):
                code = cli_main(["diagnose", str(collision), "--output-prefix", str(folder / "collision")])
            self.assertEqual(code, 2)
            self.assertEqual(collision.read_text(), original)
            self.assertFalse((folder / "collision.parts.png").exists())

    def test_real_mcp_diagnostic_image_pick_and_stale_error(self):
        document = scene()
        _, meta = diagnostics_document(document, camera=CAMERA, width=64, height=64)
        changed = copy.deepcopy(document)
        changed["root"]["children"][0]["center"] = [.2, 0, 0]
        messages = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "tide_diagnostics", "arguments": {
                "scene": document, "camera": CAMERA, "width": 64, "height": 64, "channel": "parts"}}},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "tide_pick", "arguments": {
                "scene": document, "frame": meta["frame"], "pixel": [31, 31]}}},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "tide_pick", "arguments": {
                "scene": changed, "frame": meta["frame"], "pixel": [31, 31]}}}]
        process = subprocess.run([sys.executable, "-m", "forge_core.mcp"], cwd=ROOT,
            input="\n".join(json.dumps(message) for message in messages) + "\n",
            text=True, capture_output=True, timeout=30, check=True)
        self.assertEqual(process.stderr, "")
        replies = [json.loads(line)["result"] for line in process.stdout.splitlines()]
        self.assertEqual(replies[0]["serverInfo"]["version"], __version__)
        self.assertEqual(replies[1]["structuredContent"]["frame"], meta["frame"])
        with Image.open(BytesIO(base64.b64decode(replies[1]["content"][1]["data"]))) as png:
            self.assertEqual(png.size, (64, 64))
        self.assertEqual(replies[2]["structuredContent"]["part_id"], "front")
        self.assertTrue(replies[3]["isError"])
        self.assertEqual(replies[3]["structuredContent"]["error"]["code"], "stale_revision")

    def test_cli_pick_accepts_large_mapping_sidecar_without_trusting_its_ids(self):
        document = scene()
        _, meta = diagnostics_document(document, camera=CAMERA, width=64, height=64)
        # Valid expanded arrays can produce 4096 mappings and exceed 1 MiB.
        # Pick consumes only the checked frame and recomputes geometry; a
        # modified mapping cannot redirect the pick to another part.
        meta["components"] = [{"index": i + 1, "part_index": 1, "part_id": "p" * 160,
                               "component_index": i, "material_index": 0} for i in range(4096)]
        content = json.dumps(meta, indent=2)
        self.assertGreater(len(content.encode()), 1024 * 1024)
        with tempfile.TemporaryDirectory() as temp:
            source, frame = Path(temp) / "scene.json", Path(temp) / "frame.diagnostics.json"
            source.write_text(json.dumps(document))
            frame.write_text(content)
            output = StringIO()
            with contextlib.redirect_stdout(output):
                code = cli_main(["pick", str(source), "--frame", str(frame), "--pixel", "31", "31"])
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(output.getvalue())["part_id"], "front")
            frame.write_bytes(b" " * (8 * 1024 * 1024 + 1))
            with contextlib.redirect_stderr(StringIO()):
                code = cli_main(["pick", str(source), "--frame", str(frame), "--pixel", "31", "31"])
            self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
