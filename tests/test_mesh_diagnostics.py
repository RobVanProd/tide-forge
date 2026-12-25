"""Independent geometry, occlusion and transport checks for sampled picking."""
from __future__ import annotations

import base64
import contextlib
import copy
import hashlib
from io import BytesIO, StringIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

from forge_core import Scene, SceneError
from forge_core.agent import (AgentError, _json_bytes, apply_transaction, diagnostics_document,
                              inspect_document, pick_document, scene_revision, tool_definitions)
from forge_core.camera import camera_rays, resolve_camera
from forge_core.cli import main as cli_main
from forge_core.mesh_diagnostics import TriangleBVH, _coverage, mesh_digest, pick_pixel, render_diagnostics


ROOT = Path(__file__).resolve().parents[1]


def scene(root=None, *, bounds=((-1.6, -1.6, -1.6), (1.6, 1.6, 1.6)), parts=None):
    return {"version": 1, "bounds": [list(v) for v in bounds],
            "root": root or {"type": "sphere", "radius": 1},
            "assembly": {"parts": parts if parts is not None else [{"id": "body", "path": "/root"}]}}


def camera(position=(.21, -4, .13), target=(.21, 0, .13), **extra):
    return {"position": list(position), "target": list(target), "up": [0, 0, 1],
            "projection": "orthographic", "ortho_scale": 3, **extra}


def center_pick(document, **kwargs):
    return pick_pixel(document, 1, 1, width=3, height=3, camera=kwargs.pop("camera", camera()),
                      mesh_resolution=kwargs.pop("mesh_resolution", 48), **kwargs)


def independent_plane_reference(vertices, faces, origins, directions):
    """Brute ray/plane intersections followed by oriented edge half-spaces.

    This uses neither the production BVH nor its Moller-Trumbore coordinates.
    Random rays below avoid ties; explicit edge/tangent tests cover ties apart.
    """
    triangles = np.asarray(vertices)[faces]
    ab, ac = triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0]
    normals = np.cross(ab, ac)
    depths = np.full(len(origins), np.inf)
    indices = np.full(len(origins), -1, int)
    for row, (origin, direction) in enumerate(zip(origins, directions)):
        denominator = normals @ direction
        with np.errstate(divide="ignore", invalid="ignore"):
            t = np.sum((triangles[:, 0] - origin) * normals, axis=1) / denominator
        valid = (np.abs(denominator) > 1e-14 * np.linalg.norm(normals, axis=1)) & (t >= 0)
        selected = np.flatnonzero(valid)
        points = origin + t[selected, None] * direction
        for corner in range(3):
            a = triangles[selected, corner]
            b = triangles[selected, (corner + 1) % 3]
            valid[selected] &= np.sum(np.cross(b - a, points - a) * normals[selected], axis=1) >= -1e-15
        if valid.any():
            index = int(np.argmin(np.where(valid, t, np.inf)))
            depths[row], indices[row] = t[index], index
    return depths, indices


class MeshGeometryTests(unittest.TestCase):
    def test_sphere_depth_and_normal_against_analytic_geometry(self):
        result = center_pick(scene())
        y = -np.sqrt(1 - .21**2 - .13**2)
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["part_id"], "body")
        self.assertAlmostEqual(result["depth"], 4 + y, delta=.004)
        np.testing.assert_allclose(result["normal"], [.21, y, .13], atol=.06)
        self.assertEqual(result["surface_model"], "sampled_native_mesh")
        self.assertIsNone(result["component_index"])
        self.assertIn("not a global", result["semantics"]["error"])
        json.dumps(result, allow_nan=False)

    def test_cylinder_side_against_analytic_depth_and_normal(self):
        document = scene({"type": "cylinder", "radius": 1, "height": 2})
        result = center_pick(document, camera=camera((4, .17, .23), (0, .17, .23)))
        x = np.sqrt(1 - .23**2)
        self.assertEqual(result["status"], "hit")
        self.assertAlmostEqual(result["depth"], 4 - x, delta=.003)
        np.testing.assert_allclose(result["normal"], [x, 0, .23], atol=.06)

    def test_rotated_nonuniform_ellipsoid_matches_independent_triangle_oracle(self):
        document = scene({"type": "sphere", "radius": 1, "scale": [1.25, .7, .9],
                          "rotation": [17, 29, 41], "center": [.1, -.15, .08]})
        native = Scene.from_dict(document)
        mesh = native.mesh(40)
        cam = resolve_camera(native.bounds, {"view": "iso"}, 35, 27)
        o, d = camera_rays(cam, 35, 27)
        indices = np.random.default_rng(498).choice(len(o), 160, replace=False)
        o, d = o[indices], d[indices]
        actual = TriangleBVH(mesh.vertices, mesh.faces).trace(o, d)
        reference, faces = independent_plane_reference(mesh.vertices, mesh.faces, o, d)
        np.testing.assert_array_equal(np.isfinite(actual["depth"]), np.isfinite(reference))
        hit = np.isfinite(reference)
        self.assertGreater(hit.sum(), 10)
        np.testing.assert_allclose(actual["depth"][hit], reference[hit], atol=1e-11, rtol=1e-12)
        np.testing.assert_array_equal(actual["triangle"][hit], faces[hit])

    def test_complete_csg_hole_is_background_and_surviving_wall_is_hit(self):
        document = scene({"type": "difference", "children": [
            {"type": "box", "size": [2, 2, 2]}, {"type": "cylinder", "radius": .45, "height": 4}]})
        hole = center_pick(document, camera=camera((0, -4, 0), (0, 0, 0)))
        wall = center_pick(document, camera=camera((.72, -4, .1), (.72, 0, .1)))
        self.assertEqual(hole["status"], "background")
        self.assertIsNone(hole["surface"])
        self.assertEqual(wall["status"], "hit")
        self.assertAlmostEqual(wall["point"][1], -1, delta=.001)

    def test_inside_cavity_hits_inner_surface_with_normal_into_cavity(self):
        document = scene({"type": "difference", "children": [
            {"type": "sphere", "radius": 1.2}, {"type": "sphere", "radius": .5}]})
        result = center_pick(document, camera=camera((0, 0, 0), (.18, 1, .11)), mesh_resolution=64)
        self.assertEqual(result["status"], "hit")
        self.assertAlmostEqual(result["depth"], .5, delta=.006)
        self.assertLess(np.dot(result["normal"], result["point"]), -.48)

    def test_inside_overlapping_union_returns_exposed_exit(self):
        document = scene({"type": "union", "children": [
            {"type": "sphere", "radius": 1}, {"type": "sphere", "radius": 1, "center": [0, .8, 0]}]},
            bounds=((-1.6, -1.6, -1.6), (1.6, 2.4, 1.6)),
            parts=[{"id": "a", "path": "/root/children/0"}, {"id": "b", "path": "/root/children/1"}])
        result = center_pick(document, camera=camera((.13, .3, .1), (.13, 1, .1)))
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["part_id"], "b")
        self.assertAlmostEqual(result["depth"], .5 + np.sqrt(1 - .13**2 - .1**2), delta=.006)

    def test_undeclared_foreground_occluder_never_picks_hidden_named_part(self):
        document = scene({"type": "union", "children": [
            {"type": "sphere", "radius": .7, "center": [0, -.9, 0]},
            {"type": "sphere", "radius": .7, "center": [0, .9, 0]}]},
            bounds=((-2, -2, -2), (2, 2, 2)), parts=[{"id": "back", "path": "/root/children/1"}])
        result = center_pick(document, mesh_resolution=64)
        self.assertEqual(result["status"], "unknown")
        self.assertIsNone(result["part_id"])
        self.assertIsNone(result["path"])
        self.assertIsNone(result["depth"])
        self.assertLess(result["surface"]["point"][1], -1.4)
        self.assertIn("undeclared_or_overlapping_surface_owner", result["reasons"])
        self.assertTrue(all(candidate["part_id"] is None for candidate in result["candidates"]))

    def test_hidden_undeclared_solid_does_not_erase_known_front_surface(self):
        document = scene({"type": "union", "children": [
            {"type": "sphere", "radius": 1}, {"type": "sphere", "radius": .15}]},
            parts=[{"id": "shell", "path": "/root/children/0"}])
        result = center_pick(document)
        self.assertEqual(result["coverage"]["status"], "unknown")
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["part_id"], "shell")

    def test_duplicate_or_overlapping_part_declarations_have_no_edit_target(self):
        document = scene({"type": "union", "children": [
            {"type": "sphere", "radius": 1}, {"type": "sphere", "radius": 1}]},
            parts=[{"id": "a", "path": "/root/children/0"}, {"id": "b", "path": "/root/children/1"}])
        result = center_pick(document)
        self.assertEqual(result["status"], "ambiguous")
        self.assertIsNone(result["part_id"])
        self.assertIsNone(result["normal"])
        self.assertEqual({candidate["part_id"] for candidate in result["candidates"]}, {"a", "b"})
        document["assembly"]["parts"].append({"id": "whole", "path": "/root"})
        overlapping = center_pick(document)
        self.assertEqual(overlapping["status"], "unknown")
        self.assertIsNone(overlapping["part_id"])

    def test_field_attribution_preserves_nested_nonuniform_parent_transforms(self):
        document = scene({"type": "transform", "rotation": [0, 0, 32], "scale": [1.1, .8, 1.2],
                          "child": {"type": "union", "children": [
                              {"type": "sphere", "radius": .55, "center": [-.7, 0, 0]},
                              {"type": "sphere", "radius": .55, "center": [.7, 0, 0]}]}},
                         parts=[{"id": "left", "path": "/root/child/children/0"},
                                {"id": "right", "path": "/root/child/children/1"}])
        b, m = render_diagnostics(document, view="front", width=50, height=40, mesh_resolution=64)
        self.assertEqual(m["coverage"]["status"], "complete")
        self.assertEqual(set(np.unique(b["part_id"])) - {0}, {1, 2})
        self.assertTrue(np.all(b["triangle_id"][b["status"] == 1] > 0))

    def test_bvh_edges_surface_origins_and_coplanar_tangents_remain_explicit(self):
        vertices = np.array([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1]], float)
        flat = TriangleBVH(vertices, [[0, 1, 2], [0, 2, 3]])
        edge = flat.trace([[.5, .5, 1]], [[0, 0, -1]])
        self.assertEqual(edge["triangle_count"][0], 2)
        self.assertFalse(edge["bent"][0])
        folded = TriangleBVH(vertices, [[0, 1, 2], [0, 1, 4]])
        tie = folded.trace([[.5, -.5, .5]], np.array([[0, 1, -1]]) / np.sqrt(2))
        self.assertTrue(tie["bent"][0])
        self.assertEqual(tie["triangle_count"][0], 2)
        origin = flat.trace([[.3, .2, 0]], [[0, 0, 1]])
        self.assertTrue(origin["on_surface"][0])
        tangent = flat.trace([[-1, .5, 0]], [[1, 0, 0]])
        self.assertTrue(tangent["coplanar"][0])
        self.assertFalse(np.isfinite(tangent["depth"][0]))

    def test_new_extrude_revolve_and_sweep_are_pickable_as_named_subtrees(self):
        examples = [
            {"type": "extrude", "height": 1, "profile": {"points": [[-1, -1], [1, -1], [1, 1], [-1, 1]]}},
            {"type": "revolve", "profile": {"points": [[.4, -1], [.9, -1], [1, .8], [.8, 1], [.4, 1]]}},
            {"type": "sweep", "path": [[-.9, 0, -.6], [0, 0, .5], [.9, 0, -.6]], "radius": .25},
        ]
        for node in examples:
            with self.subTest(kind=node["type"]):
                buffers, metadata = render_diagnostics(scene(node), view="front", width=32, height=32, mesh_resolution=48)
                self.assertGreater(metadata["status_counts"]["hit"], 20)
                y, x = np.argwhere(buffers["status"] == 1)[len(np.argwhere(buffers["status"] == 1)) // 2]
                picked = pick_pixel(scene(node), int(x), int(y), width=32, height=32,
                                    camera=metadata["camera"], mesh_resolution=48)
                self.assertEqual(picked["part_id"], "body")

    def test_coordinate_roundoff_never_turns_a_triangle_miss_into_unique_hit(self):
        triangle = np.array([[1e9, 0, 0], [1e9 + 1e-4, 0, 0], [1e9, 1e-4, 0]])
        result = TriangleBVH(triangle, [[0, 1, 2]]).trace([[1e9 + 1e-4, 1e-4, 1]], [[0, 0, -1]])
        self.assertTrue(result["numeric"][0])

    def test_distinct_parallel_sheets_within_depth_roundoff_are_ambiguous(self):
        document = scene({"type": "box", "size": [1, .0001, 1]},
                         bounds=((-.7, -.007, -.7), (.7, .007, .7)))
        x, z = .001837261517842655, -.0018372853597004764
        result = center_pick(document, mesh_resolution=128,
                             camera=camera((x, 5e9, z), (x, 0, z), ortho_scale=1))
        self.assertEqual(result["status"], "ambiguous")
        self.assertIsNone(result["part_id"])
        self.assertIsNone(result["normal"])
        self.assertIn("noncoplanar_triangle_tie", result["reasons"])

    def test_sampling_and_ray_budgets_fail_before_unbounded_work(self):
        for value in (True, 64., "64", 15, 129):
            with self.subTest(value=value), self.assertRaises(SceneError):
                render_diagnostics(scene(), mesh_resolution=value, width=1, height=1)
        with patch("forge_core.mesh_diagnostics.MAX_MESH_GRID_WORK", 10), self.assertRaisesRegex(SceneError, "field work"):
            render_diagnostics(scene(), width=1, height=1)
        with patch("forge_core.mesh_diagnostics.MAX_RAY_TRIANGLE_TESTS", 0), self.assertRaisesRegex(SceneError, "ray-triangle"):
            center_pick(scene())
        with patch("forge_core.mesh_diagnostics.MAX_PART_SAMPLE_WORK", 0), self.assertRaisesRegex(SceneError, "field-work"):
            center_pick(scene())
        clipped = scene(bounds=((-.9, -.9, -.9), (.9, .9, .9)))
        with self.assertRaises(SceneError):
            center_pick(clipped)

    def test_coverage_compiles_leaves_without_revalidating_every_named_profile(self):
        nodes = [{"type": "sphere", "radius": .1, "center": [(i % 8) * .3, (i // 8) * .3, 0]} for i in range(64)]
        document = scene({"type": "union", "children": nodes},
                         parts=[{"id": f"part-{i}", "path": f"/root/children/{i}"} for i in range(64)])
        document["profiles"] = {"unused": {"points": [[0, 0], [1, 0], [0, 1]]}}
        native = Scene.from_dict(document)
        with patch("forge_core.profiles.validate_profile_table", side_effect=AssertionError("duplicate table validation")):
            leaves, parts, coverage = _coverage(native)
        self.assertEqual(len(leaves), 64)
        self.assertEqual(len(parts), 64)
        self.assertEqual(coverage["status"], "complete")
        self.assertAlmostEqual(leaves[0][0].evaluate(np.array([[0., 0., 0.]]))[0][0], -.1)


class MeshFrameTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.document = scene()
        cls.buffers, cls.metadata = diagnostics_document(cls.document, backend="mesh", mesh_resolution=32,
                                                       camera=camera(), width=64, height=64)

    def test_frame_binds_revision_camera_resolution_and_actual_mesh(self):
        frame = self.metadata["frame"]
        self.assertEqual(frame["version"], 2)
        self.assertEqual(frame["mesh_sha256"], mesh_digest(Scene.from_dict(self.document).mesh(32)))
        picked = pick_document(self.document, frame, [31, 31])
        self.assertEqual(picked["status"], "hit")
        self.assertEqual(picked["triangle_index"], int(self.buffers["triangle_id"][31, 31] - 1))
        self.assertEqual(picked["depth"], float(self.buffers["depth"][31, 31]))
        for key, value in (("mesh_resolution", 48), ("mesh_sha256", "0" * 64),
                           ("camera", {**frame["camera"], "position": [2, -4, .13]}),
                           ("backend", "analytic"), ("version", True)):
            with self.subTest(key=key), self.assertRaises(AgentError):
                pick_document(self.document, {**frame, key: value}, [31, 31])
        # A recomputed checksum is not authentication; actual surface identity
        # still rejects another sampling resolution or fabricated mesh digest.
        for extra in ({"mesh_resolution": 48}, {"mesh_sha256": "0" * 64}):
            forged = {**frame, **extra}
            forged["id"] = hashlib.sha256(_json_bytes({k: v for k, v in forged.items() if k != "id"})).hexdigest()
            with self.assertRaises(AgentError) as error:
                pick_document(self.document, forged, [31, 31])
            self.assertEqual(error.exception.code, "stale_mesh")
        changed = copy.deepcopy(self.document)
        changed["root"]["radius"] = .9
        with self.assertRaises(AgentError) as error:
            pick_document(changed, frame, [31, 31])
        self.assertEqual(error.exception.code, "stale_revision")

    def test_legacy_analytic_frame_is_still_version_one(self):
        document = scene({"type": "box", "size": [1, 1, 1]})
        _, metadata = diagnostics_document(document, camera=camera(), width=64, height=64)
        self.assertEqual(metadata["frame"]["version"], 1)
        self.assertNotIn("backend", metadata["frame"])
        self.assertEqual(pick_document(document, metadata["frame"], [31, 31])["part_id"], "body")

    def test_profile_and_path_edits_are_guarded_and_inspected(self):
        document = scene({"type": "extrude", "profile": {"points": [[-1, -1], [1, -1], [0, 1]]}, "height": .6})
        inspected = inspect_document(document)
        self.assertIn("profile", inspected["nodes"][0]["editable_fields"])
        self.assertEqual(inspected["nodes"][0]["construction_geometry"]["profile_coordinates"], ["X", "Z"])
        updated = apply_transaction(document, {"expected_revision": scene_revision(document), "operations": [
            {"op": "set", "part": "body", "values": {"height": .8, "profile": {"points": [[-1, -1], [1, -1], [1, 1], [-1, 1]]}}}]})
        self.assertEqual(updated["scene"]["root"]["height"], .8)
        self.assertEqual(document["root"]["height"], .6)
        sweep = scene({"type": "sweep", "path": [[-1, 0, 0], [1, 0, 0]], "radius": .2})
        changed = apply_transaction(sweep, {"expected_revision": scene_revision(sweep), "operations": [
            {"op": "set", "part": "body", "values": {"path": [[-1, 0, 0], [0, 0, .8], [1, 0, 0]], "closed": True}}]})
        self.assertTrue(changed["scene"]["root"]["closed"])

    def test_cli_diagnostic_bundle_and_pick_use_mesh_frame(self):
        with tempfile.TemporaryDirectory() as temp:
            source, prefix = Path(temp) / "scene.json", Path(temp) / "view"
            source.write_text(json.dumps(self.document))
            with contextlib.redirect_stdout(StringIO()):
                code = cli_main(["diagnose", str(source), "--backend", "mesh", "--mesh-resolution", "32",
                                 "--view", "front", "--width", "64", "--height", "64", "--output-prefix", str(prefix)])
            self.assertEqual(code, 0)
            meta = json.loads(Path(str(prefix) + ".diagnostics.json").read_text())
            self.assertEqual(meta["frame"]["version"], 2)
            with np.load(Path(str(prefix) + ".buffers.npz"), allow_pickle=False) as buffers:
                self.assertIn("triangle_id", buffers)
                self.assertTrue(np.any(buffers["part_id"] == 1))
            stdout = StringIO()
            with contextlib.redirect_stdout(stdout):
                code = cli_main(["pick", str(source), "--frame", str(prefix) + ".diagnostics.json", "--pixel", "31", "31"])
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(stdout.getvalue())["part_id"], "body")

    def test_real_mcp_image_and_pick_preserve_mesh_identity(self):
        calls = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "mesh-test", "version": "1"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "tide_diagnostics", "arguments": {
                "scene": self.document, "camera": camera(), "width": 64, "height": 64, "backend": "mesh", "mesh_resolution": 32}}},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "tide_pick", "arguments": {
                "scene": self.document, "frame": self.metadata["frame"], "pixel": [31, 31]}}}]
        process = subprocess.run([sys.executable, "-m", "forge_core.mcp"], cwd=ROOT,
                                 input="\n".join(json.dumps(call) for call in calls) + "\n",
                                 capture_output=True, text=True, timeout=30, check=True)
        self.assertEqual(process.stderr, "")
        replies = [json.loads(line)["result"] for line in process.stdout.splitlines()]
        self.assertEqual(replies[1]["structuredContent"]["frame"], self.metadata["frame"])
        with Image.open(BytesIO(base64.b64decode(replies[1]["content"][1]["data"]))) as png:
            self.assertEqual(png.size, (64, 64))
        self.assertEqual(replies[2]["structuredContent"]["part_id"], "body")
        self.assertEqual(replies[2]["structuredContent"]["mesh_sha256"], self.metadata["mesh_sha256"])
        definitions = {entry["name"]: entry for entry in tool_definitions()}
        self.assertEqual(definitions["tide_diagnostics"]["inputSchema"]["properties"]["backend"]["enum"], ["analytic", "mesh"])
        self.assertEqual(len(definitions["tide_pick"]["inputSchema"]["properties"]["frame"]["oneOf"]), 2)


if __name__ == "__main__":
    unittest.main()
