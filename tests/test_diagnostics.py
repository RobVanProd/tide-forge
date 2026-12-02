"""Analytic visibility regressions independent of the renderer and palette."""

import copy
import json
import math
from pathlib import Path
import unittest
from unittest.mock import patch

import numpy as np

from forge_core import Scene, SceneError
from forge_core import diagnostics
from forge_core.agent import scene_revision
from forge_core.camera import camera_rays
from forge_core.diagnostics import render_diagnostics, pick_pixel


def box(center=(0, 0, 0), size=(2, 2, 2), **extra):
    return {"type": "box", "center": list(center), "size": list(size), **extra}


def assembly(nodes=None):
    nodes = nodes or {"block": box()}
    if len(nodes) == 1:
        name, node = next(iter(nodes.items()))
        return {"root": node, "assembly": {"parts": [{"id": name, "path": "/root", "role": "test-part"}]}}
    return {"root": {"type": "union", "children": list(nodes.values())},
            "assembly": {"parts": [{"id": name, "path": f"/root/children/{i}"}
                                   for i, name in enumerate(nodes)]}}


def camera(position=(0, -10, 0), target=(0, 0, 0), **extra):
    return {"position": list(position), "target": list(target),
            "projection": "orthographic", "ortho_scale": 4, **extra}


def pick(scene, **kwargs):
    return pick_pixel(scene, 1, 1, camera=kwargs.pop("camera", camera()), width=3, height=3, **kwargs)


class DiagnosticVisibilityTests(unittest.TestCase):
    def test_nearest_visible_part_not_first_declared_or_projected(self):
        scene = assembly({"a_back": box((0, 2, 0)), "z_front": box((0, -2, 0))})
        result = pick(scene)
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["part_id"], "z_front")
        self.assertEqual(result["part_index"], 2)
        self.assertEqual(result["path"], "/root/children/1")
        self.assertEqual(result["depth"], 7)
        np.testing.assert_allclose(result["point"], [0, -3, 0])
        np.testing.assert_allclose(result["normal"], [0, -1, 0])

    def test_part_palette_and_numeric_mapping_do_not_depend_on_declaration_order(self):
        scene = assembly({"z_front": box((0, -2, 0)), "a_back": box((0, 2, 0))})
        before, metadata_before = render_diagnostics(scene, camera=camera(), width=3, height=3)
        scene["assembly"]["parts"].reverse()
        after, metadata_after = render_diagnostics(scene, camera=camera(), width=3, height=3)
        self.assertEqual(metadata_before["parts"], metadata_after["parts"])
        self.assertEqual(metadata_before["components"], metadata_after["components"])
        np.testing.assert_array_equal(before["part_id"], after["part_id"])
        self.assertNotEqual(metadata_before["revision"], metadata_after["revision"])

    def test_buffers_are_row_major_with_explicit_absent_values(self):
        buffers, metadata = render_diagnostics(assembly(), camera=camera(), width=3, height=3)
        for name in ("part_id", "component_id", "candidate_count", "status", "depth"):
            self.assertEqual(buffers[name].shape, (3, 3))
        self.assertEqual(buffers["normal"].shape, (3, 3, 3))
        self.assertEqual(buffers["status"][1, 1], diagnostics.HIT)
        self.assertEqual(buffers["status"][0, 0], diagnostics.BACKGROUND)
        self.assertTrue(np.isnan(buffers["depth"][0, 0]))
        self.assertTrue(np.isnan(buffers["normal"][0, 0]).all())
        self.assertEqual(metadata["status_counts"], {"background": 8, "hit": 1, "ambiguous": 0, "unknown": 0})
        self.assertEqual(metadata["candidate_counts"], {"0": 8, "1": 1})
        json.dumps(metadata, allow_nan=False)

    def test_depth_is_normalized_world_ray_distance_not_camera_z(self):
        scene = assembly({"wide": box(size=(50, 2, 50))})
        cam = camera(projection="perspective", fov_y_degrees=90)
        cam.pop("ortho_scale")
        result = pick_pixel(scene, 2, 0, camera=cam, width=3, height=1)
        self.assertEqual(result["status"], "hit")
        self.assertAlmostEqual(result["depth"], 9 * math.sqrt(5))
        self.assertAlmostEqual(result["point"][1], -1)
        self.assertAlmostEqual(np.linalg.norm(np.asarray(result["point"]) - cam["position"]), result["depth"])

    def test_thin_rail_is_hit_without_a_marching_step_or_grid(self):
        scene = assembly({"rail": box(size=(1e-6, 1e-7, 2))})
        result = pick(scene, camera=camera(position=(0, -1, 0)))
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["part_id"], "rail")
        self.assertAlmostEqual(result["depth"], 1 - .5e-7, places=12)

    def test_nested_nonuniform_scale_rotation_shear_uses_inverse_transpose_normal(self):
        def rz(degrees):
            a = math.radians(degrees)
            return np.array([[math.cos(a), -math.sin(a), 0],
                             [math.sin(a), math.cos(a), 0], [0, 0, 1.]])
        linear = rz(23) @ np.diag([2, .7, 1.4]) @ rz(37)
        translation = np.array([2., -1., .5])
        point = translation + linear @ np.array([.23, -1, .17])
        normal = np.linalg.inv(linear).T @ [0, -1, 0]
        normal /= np.linalg.norm(normal)
        scene = {"root": {"type": "transform", "rotation": [0, 0, 23], "scale": [2, .7, 1.4],
                          "translate": translation.tolist(), "child": box(rotation=[0, 0, 37])},
                 "assembly": {"parts": [{"id": "sheared", "path": "/root/child"}]}}
        result = pick(scene, camera=camera(position=point + 5 * normal, target=point))
        self.assertEqual(result["status"], "hit")
        self.assertAlmostEqual(result["depth"], 5)
        np.testing.assert_allclose(result["normal"], normal, atol=1e-13)
        np.testing.assert_allclose(result["point"], point, atol=1e-13)

    def test_ancestor_material_override_is_preserved(self):
        scene = assembly({"block": {"type": "transform", "material": 2, "child": box(material=1)}})
        scene["assembly"]["parts"][0]["path"] = "/root/child"
        scene["materials"] = [{"color": [1, 0, 0]}, {"color": [0, 1, 0]}, {"color": [0, 0, 1]}]
        self.assertEqual(pick(scene)["material_index"], 2)

    def test_array_and_reference_keep_actual_occurrence_component_identity(self):
        node = {"type": "array", "count": [3, 1, 1], "step": [3, 0, 0], "centered": True,
                "child": {"type": "instance", "ref": "unit"}}
        scene = assembly({"bank": node})
        scene["objects"] = {"unit": box()}
        result = pick(scene, camera=camera(position=(3, -10, 0), target=(3, 0, 0)))
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["part_id"], "bank")
        self.assertEqual(result["component_index"], 2)
        self.assertEqual(result["component_id"], 3)

    def test_camera_inside_one_box_exits_with_outward_normal(self):
        result = pick(assembly(), camera=camera(position=(0, 0, 0), target=(0, 1, 0)))
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["depth"], 1)
        np.testing.assert_allclose(result["normal"], [0, 1, 0])

    def test_camera_inside_overlapping_union_skips_internal_faces_and_stops_at_first_gap(self):
        scene = assembly({"a": box(), "b": box((0, 1, 0)), "later": box((0, 5, 0))})
        result = pick(scene, camera=camera(position=(0, .5, 0), target=(0, 1.5, 0)))
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["part_id"], "b")
        self.assertEqual(result["depth"], 1.5)
        np.testing.assert_allclose(result["point"], [0, 2, 0])
        np.testing.assert_allclose(result["normal"], [0, 1, 0])

    def test_inside_nested_component_returns_outer_union_exit(self):
        scene = assembly({"inner": box(), "outer": box(size=(4, 4, 4))})
        result = pick(scene, camera=camera(position=(0, 0, 0), target=(0, 1, 0)))
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["part_id"], "outer")
        self.assertEqual(result["depth"], 2)

    def test_inside_touching_chain_exits_last_connected_box(self):
        scene = assembly({"a": box(), "b": box((0, 2, 0))})
        result = pick(scene, camera=camera(position=(0, 0, 0), target=(0, 1, 0)))
        self.assertEqual(result["status"], "hit")
        self.assertEqual(result["part_id"], "b")
        self.assertEqual(result["depth"], 3)

    def test_edge_hit_keeps_all_candidate_faces_and_no_unique_normal(self):
        result = pick(assembly(), camera=camera(position=(1, -10, 0), target=(1, 0, 0)))
        self.assertEqual(result["status"], "ambiguous")
        self.assertIsNone(result["part_id"])
        self.assertIsNone(result["normal"])
        self.assertEqual(result["depth"], 9)
        self.assertEqual(len(result["candidates"]), 1)
        self.assertEqual(len(result["candidates"][0]["faces"]), 2)
        self.assertIn("edge_vertex_or_grazing_boundary", result["reasons"])
        json.dumps(result, allow_nan=False)

    def test_grazing_tangent_is_ambiguous_not_a_unique_face(self):
        result = pick(assembly(), camera=camera(position=(2, 0, 0), target=(0, 2, 0)))
        self.assertEqual(result["status"], "ambiguous")
        self.assertAlmostEqual(result["depth"], math.sqrt(2))

    def test_coplanar_part_tie_is_deterministic_but_not_claimed_unique(self):
        scene = assembly({"z": box(), "a": box()})
        result = pick(scene)
        self.assertEqual(result["status"], "ambiguous")
        self.assertEqual([c["part_id"] for c in result["candidates"]], ["a", "z"])
        buffers, metadata = render_diagnostics(scene, camera=camera(), width=3, height=3)
        self.assertEqual(buffers["part_id"][1, 1], 1)
        self.assertEqual(metadata["parts"][0]["id"], "a")
        self.assertEqual(buffers["candidate_count"][1, 1], 2)
        self.assertTrue(np.isnan(buffers["normal"][1, 1]).all())

    def test_origin_on_surface_is_explicitly_ambiguous_at_zero(self):
        for target in ((0, 0, 0), (0, -2, 0)):
            with self.subTest(target=target):
                result = pick(assembly(), camera=camera(position=(0, -1, 0), target=target))
                self.assertEqual(result["status"], "ambiguous")
                self.assertEqual(result["depth"], 0)
                self.assertIn("ray_origin_on_component_boundary", result["reasons"])

    def test_unsupported_or_unnamed_blocker_makes_every_pixel_unknown(self):
        unsupported = [
            {"type": "sphere", "radius": 2},
            {"type": "rounded_box", "size": [2, 2, 2], "radius": .2},
            {"type": "difference", "children": [box(), {"type": "sphere", "radius": .5}]},
        ]
        scenes = [assembly({"known": box((0, 3, 0)), "unsupported": shape}) for shape in unsupported]
        unnamed = assembly({"known": box((0, 3, 0)), "blocker": box((0, -3, 0))})
        unnamed["assembly"]["parts"].pop()
        scenes.append(unnamed)
        for scene in scenes:
            with self.subTest(scene=scene):
                buffers, metadata = render_diagnostics(scene, camera=camera(), width=3, height=3)
                self.assertTrue((buffers["status"] == diagnostics.UNKNOWN).all())
                self.assertTrue((buffers["part_id"] == 0).all())
                self.assertTrue(np.isnan(buffers["depth"]).all())
                self.assertEqual(metadata["coverage"]["status"], "unknown")
                result = pick(scene)
                self.assertEqual(result["status"], "unknown")
                self.assertIsNone(result["part_id"])
                self.assertTrue(result["reasons"])
                self.assertTrue(result["action"])
                json.dumps(result, allow_nan=False)

    def test_overlapping_declarations_are_unknown_not_duplicated_geometry(self):
        scene = assembly({"a": box(), "b": box((3, 0, 0))})
        scene["assembly"]["parts"].append({"id": "whole", "path": "/root"})
        result = pick(scene)
        self.assertEqual(result["status"], "unknown")
        self.assertIn("overlapping_part_declarations", result["reasons"])

    def test_zero_radius_rounded_box_is_exact(self):
        scene = assembly({"block": {"type": "rounded_box", "size": [2, 2, 2], "radius": 0}})
        self.assertEqual(pick(scene)["status"], "hit")

    def test_saved_camera_is_used_and_explicit_override_wins(self):
        scene = assembly()
        scene["camera"] = camera(position=(0, -20, 0))
        saved = pick_pixel(scene, 1, 1, width=3, height=3)
        self.assertEqual(saved["depth"], 19)
        self.assertEqual(pick(scene)["depth"], 9)
        _, metadata = render_diagnostics(scene, view="right", width=3, height=3)
        self.assertNotEqual(metadata["camera"]["position"], [0, -20, 0])

    def test_frame_and_pick_share_camera_rays_and_pixel_centres(self):
        scene = assembly({"plate": box(size=(20, 2, 20))})
        cam = camera(position=(2, -10, 1), target=(0, 0, 0), up=[.2, .1, 1],
                     projection="perspective", fov_y_degrees=55)
        cam.pop("ortho_scale")
        buffers, metadata = render_diagnostics(scene, camera=cam, width=7, height=5)
        origins, directions = camera_rays(metadata["camera"], 7, 5)
        result = pick_pixel(scene, 4, 1, camera=cam, width=7, height=5)
        self.assertEqual(result["status"], "hit")
        np.testing.assert_allclose(result["ray"]["origin"], origins[11])
        np.testing.assert_allclose(result["ray"]["direction"], directions[11])
        self.assertEqual(result["depth"], buffers["depth"][1, 4])
        np.testing.assert_allclose(result["normal"], buffers["normal"][1, 4])

    def test_source_is_unchanged_and_mutated_scene_document_is_recompiled(self):
        document = assembly()
        original = copy.deepcopy(document)
        pick(document)
        self.assertEqual(original, document)
        compiled = Scene.from_dict(document)
        compiled.document["root"]["size"][1] = 4
        result = pick(compiled)
        self.assertEqual(result["depth"], 8)
        self.assertEqual(result["revision"], scene_revision(compiled))

    def test_background_pick_contains_no_nonfinite_json(self):
        result = pick_pixel(assembly(), 0, 0, camera=camera(), width=3, height=3)
        self.assertEqual(result["status"], "background")
        self.assertIsNone(result["depth"])
        self.assertEqual(result["candidates"], [])
        json.dumps(result, allow_nan=False)

    def test_pixel_dimension_and_work_budgets_reject_invalid_requests(self):
        scene = assembly()
        for x, y in ((-1, 1), (3, 1), (1, 3), (True, 1), (1.0, 1), (1, .5)):
            with self.subTest(x=x, y=y), self.assertRaises(SceneError):
                pick_pixel(scene, x, y, width=3, height=3)
        for width, height in ((0, 3), (3.0, 3), (True, 3), (2049, 3), (2048, 2048)):
            with self.subTest(width=width, height=height), self.assertRaises(SceneError):
                render_diagnostics(scene, width=width, height=height)
        with patch.object(diagnostics, "MAX_RAY_BOX_TESTS", 4), self.assertRaisesRegex(SceneError, "ray-box tests"):
            render_diagnostics(scene, width=3, height=3)
        with self.assertRaisesRegex(SceneError, "either"):
            render_diagnostics(scene, camera=camera(), view="front", width=3, height=3)

    def test_showcase_uses_one_cached_component_model(self):
        path = Path(__file__).resolve().parents[1] / "examples" / "tide_access_repaired.json"
        scene = json.loads(path.read_text())
        with patch.object(diagnostics, "_Model", wraps=diagnostics._Model) as model:
            buffers, metadata = render_diagnostics(scene, view="iso", width=64, height=48)
        self.assertEqual(model.call_count, 1)
        self.assertEqual(len(metadata["parts"]), 200)
        self.assertEqual(len(metadata["components"]), 200)
        self.assertEqual(metadata["coverage"]["status"], "complete")
        self.assertEqual(metadata["status_counts"]["unknown"], 0)
        self.assertGreater(np.count_nonzero(buffers["status"] == diagnostics.HIT), 0)


if __name__ == "__main__":
    unittest.main()
