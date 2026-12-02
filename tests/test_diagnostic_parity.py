"""Adversarial checks for the independent saved-Blender parity gate.

These tests exercise failure/unknown classification without installing Blender.
The executable script supplies the separate evaluated-triangle integration test.
"""

from contextlib import redirect_stderr
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

from forge_core.access import part_box_geometry
from forge_core.diagnostics import render_diagnostics
from scripts.check_diagnostic_parity import (
    _pick_evidence, combine_surfaces, compare_buffers, component_interior_origins,
    empty_surface, intersect_triangles, main, trace_triangle_meshes,
)


def _hit(buffers, x, *, part=1, component=1, object_id=1, depth=3.0, normal=(0, -1, 0)):
    buffers["part_id"][0, x] = part
    buffers["component_id"][0, x] = component
    buffers["object_id"][0, x] = object_id
    buffers["depth"][0, x] = depth
    buffers["normal"][0, x] = normal


def _pair():
    actual = empty_surface((1, 4))
    _hit(actual, 0, part=1, component=1, depth=3)
    # A one-pixel thin rail must not disappear behind an aggregate score.
    _hit(actual, 2, part=2, component=7, object_id=7, depth=4)
    native = {key: value.copy() for key, value in actual.items() if key != "object_id"}
    native["status"] = np.array([[1, 0, 1, 0]], np.uint8)
    return native, actual


def _box(center=(0, 0, 0), half_size=1):
    center = np.asarray(center, float)
    normals = np.concatenate([np.eye(3), -np.eye(3)])
    return {"planes": [{"normal": normal.tolist(), "offset": float(normal @ center + half_size)}
                       for normal in normals]}


def _captured_post():
    # Actual evaluated vertices/triangles from Blender 4.3.2 saved repaired.blend,
    # object "Tide access | flight_19_post_front_00". Its float32 BVH reported a
    # false hit at rear-camera pixel (89,79). Keep actual stored coordinates,
    # not regenerated ideal native corners, as the independent regression.
    return {"id": "captured_post", "vertices": np.array([
        [5.177999973297119, -1.6019999980926514, 3.2030556201934814],
        [5.177999973297119, -1.6019999980926514, 3.580277681350708],
        [5.177999973297119, -1.5779999494552612, 3.2030556201934814],
        [5.177999973297119, -1.5779999494552612, 3.580277681350708],
        [5.202000141143799, -1.6019999980926514, 3.2030556201934814],
        [5.202000141143799, -1.6019999980926514, 3.580277681350708],
        [5.202000141143799, -1.5779999494552612, 3.2030556201934814],
        [5.202000141143799, -1.5779999494552612, 3.580277681350708],
    ]), "triangles": np.array([[0, 1, 3], [0, 3, 2], [4, 6, 7], [4, 7, 5],
                                [0, 4, 5], [0, 5, 1], [2, 3, 7], [2, 7, 6],
                                [0, 2, 6], [0, 6, 4], [1, 5, 7], [1, 7, 3]])}


class ActualTriangleReferenceTests(unittest.TestCase):
    def test_captured_blender_bvh_false_hit_is_an_actual_triangle_miss(self):
        mesh = _captured_post()
        triangles = mesh["vertices"][mesh["triangles"]]
        origin = [8.1, 10.9, 8.0]
        direction = [-0.21508924181807274, -0.9185090611021623, -0.3317796297655286]
        _, _, valid, _ = intersect_triangles(origin, direction, triangles)
        self.assertFalse(valid.any())
        result, evidence = trace_triangle_meshes([mesh], {mesh["id"]: 1}, {mesh["id"]: 1},
                                                 {mesh["id"]: 1}, np.array([origin]),
                                                 np.array([direction]), (1, 1))
        self.assertEqual(evidence["status"], "pass")
        self.assertEqual(result["part_id"][0, 0], 0)

    def test_exhaustive_reference_retains_the_actual_thin_post(self):
        mesh = _captured_post()
        origin = np.array([[8.1, 10.9, 8.0]])
        direction = mesh["vertices"].mean(axis=0) - origin
        direction /= np.linalg.norm(direction, axis=1)[:, None]
        result, evidence = trace_triangle_meshes([mesh], {mesh["id"]: 7}, {mesh["id"]: 2},
                                                 {mesh["id"]: 11}, origin, direction, (1, 1))
        self.assertEqual(evidence["ray_triangle_pairs"], 12)
        self.assertEqual(result["part_id"][0, 0], 2)
        self.assertEqual(result["component_id"][0, 0], 11)
        self.assertEqual(result["object_id"][0, 0], 7)
        np.testing.assert_allclose(result["normal"][0, 0], [0, 1, 0], atol=1e-14)

    def test_nearest_actual_surface_wins_independent_of_object_order(self):
        front, rear = _captured_post(), _captured_post()
        front["id"], rear["id"] = "front", "rear"
        rear["vertices"][:, 1] -= 1
        indices = {"front": 1, "rear": 2}
        result, evidence = trace_triangle_meshes([rear, front], indices, indices, indices,
                                                 np.array([[5.19, 2, 3.3]]),
                                                 np.array([[0, -1, 0]]), (1, 1))
        self.assertEqual(evidence["status"], "pass")
        self.assertEqual(result["part_id"][0, 0], 1)
        self.assertAlmostEqual(result["depth"][0, 0], 3.5779999494552612)

    def test_reference_work_budget_retains_unknown(self):
        mesh = _captured_post()
        with patch("scripts.check_diagnostic_parity.MAX_REFERENCE_PAIRS", 0):
            _, evidence = trace_triangle_meshes([mesh], {mesh["id"]: 1}, {mesh["id"]: 1},
                                                {mesh["id"]: 1}, np.array([[5.19, 2, 3.3]]),
                                                np.array([[0, -1, 0]]), (1, 1))
        self.assertEqual(evidence["status"], "unknown")


class DiagnosticParityInputIntegrityTests(unittest.TestCase):
    def test_report_cannot_replace_scene_camera_or_blend(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            scene, camera, blend = [directory / name for name in ("scene.json", "camera.json", "source.blend")]
            for path in (scene, camera, blend):
                path.write_text("{}")
            for target in (scene, camera, blend):
                with self.subTest(target=target.name), redirect_stderr(io.StringIO()):
                    with self.assertRaises(SystemExit) as failure:
                        main(["--blender", sys.executable, "--scene", str(scene), "--blend", str(blend),
                              "--camera-json", str(camera), "--output", str(target)])
                    self.assertEqual(failure.exception.code, 2)
                    self.assertEqual(target.read_text(), "{}")

    def test_sidecar_symlink_cannot_replace_an_input(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            scene, blend, output = [directory / name for name in ("scene.json", "source.blend", "report.json")]
            scene.write_text("{}")
            blend.write_text("saved input")
            for suffix in (".buffers.npz", ".parts.png", ".depth.png", ".normals.png", ".blender.log"):
                link = directory / ("report" + suffix)
                link.symlink_to(blend)
                with self.subTest(suffix=suffix), redirect_stderr(io.StringIO()):
                    with self.assertRaises(SystemExit) as failure:
                        main(["--blender", sys.executable, "--scene", str(scene), "--blend", str(blend),
                              "--output", str(output)])
                    self.assertEqual(failure.exception.code, 2)
                    self.assertEqual(blend.read_text(), "saved input")
                link.unlink()

    def test_stale_pass_report_is_not_accepted_as_new_worker_output(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            scene, blend, output = [directory / name for name in ("scene.json", "source.blend", "report.json")]
            scene.write_text("{}")
            blend.write_text("saved input")
            output.write_text(json.dumps({"status": "pass", "identity": {"run_id": "old-run"}}))
            with patch("scripts.check_diagnostic_parity.subprocess.run", return_value=subprocess.CompletedProcess([], 0)):
                with redirect_stderr(io.StringIO()) as error:
                    status = main(["--blender", sys.executable, "--scene", str(scene), "--blend", str(blend),
                                   "--output", str(output)])
            self.assertEqual(status, 1)
            self.assertIn("fresh report", error.getvalue())


class DiagnosticParityComparisonTests(unittest.TestCase):
    def test_exact_hits_and_background_pass(self):
        native, actual = _pair()
        result = compare_buffers(native, actual)
        self.assertEqual(result["status"], "pass")
        self.assertEqual(result["tested_pixels"], 4)
        self.assertEqual(result["tested_hit_pixels"], 2)
        self.assertEqual(result["maximum_depth_error"], 0)
        self.assertEqual(result["maximum_normal_l2_error"], 0)

    def test_losing_a_single_thin_rail_pixel_fails(self):
        native, actual = _pair()
        for key, values in empty_surface((1, 4)).items():
            actual[key][0, 2] = values[0, 2]
        result = compare_buffers(native, actual)
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["mismatched_pixels"], 1)
        self.assertEqual(result["mismatches_by_kind"]["hit_or_background"], 1)
        self.assertEqual(result["mismatch_examples"][0]["x"], 2)

    def test_a_spurious_foreground_pixel_fails(self):
        native, actual = _pair()
        _hit(actual, 3)
        self.assertEqual(compare_buffers(native, actual)["status"], "fail")

    def test_swapped_front_and_rear_ids_fail_at_equal_depth(self):
        native, actual = _pair()
        actual["part_id"][0, 0] = 2
        result = compare_buffers(native, actual)
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["mismatches_by_kind"]["part_id"], 1)

    def test_wrong_component_in_same_part_fails(self):
        native, actual = _pair()
        actual["component_id"][0, 0] = 2
        result = compare_buffers(native, actual)
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["mismatches_by_kind"]["component_id"], 1)

    def test_depth_bias_fails(self):
        native, actual = _pair()
        actual["depth"][0, 0] += 0.001
        result = compare_buffers(native, actual)
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["mismatches_by_kind"]["depth"], 1)

    def test_reversed_world_normal_fails(self):
        native, actual = _pair()
        actual["normal"][0, 2] *= -1
        result = compare_buffers(native, actual)
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["mismatches_by_kind"]["world_geometric_normal"], 1)

    def test_nonfinite_and_nonunit_hit_data_fail(self):
        for key, value in (("depth", np.nan), ("normal", [0, -2, 0])):
            with self.subTest(key=key):
                native, actual = _pair()
                native[key][0, 0] = value
                result = compare_buffers(native, actual)
                self.assertEqual(result["status"], "fail")
                self.assertEqual(result["mismatches_by_kind"]["invalid_hit_data"], 1)

    def test_ambiguous_pixels_remain_explicitly_unverified(self):
        native, actual = _pair()
        native["status"][0, 2] = 2
        actual["part_id"][0, 2] = 900
        result = compare_buffers(native, actual)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["tested_subset_status"], "pass")
        self.assertEqual(result["ambiguous_pixels"], 1)
        self.assertEqual(result["mismatched_pixels"], 0)

    def test_unsupported_geometry_never_passes(self):
        native, actual = _pair()
        native["status"][:] = 3
        result = compare_buffers(native, actual)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["unknown_pixels"], 4)
        self.assertEqual(result["tested_pixels"], 0)

    def test_blank_image_is_not_a_meaningful_parity_pass(self):
        actual = empty_surface((1, 2))
        native = {**actual, "status": np.zeros((1, 2), np.uint8)}
        self.assertEqual(compare_buffers(native, actual)["status"], "unknown")

    def test_semantics_exclusion_cannot_be_reported_as_pass(self):
        native, actual = _pair()
        excluded = np.array([[True, False, False, False]])
        actual["part_id"][0, 0] = 999
        result = compare_buffers(native, actual, unverified=excluded)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["tested_subset_status"], "pass")
        self.assertEqual(result["unknown_pixels"], 1)

    def test_mismatch_takes_precedence_over_incomplete_coverage(self):
        native, actual = _pair()
        native["status"][0, 2] = 3
        actual["part_id"][0, 0] = 9
        self.assertEqual(compare_buffers(native, actual)["status"], "fail")


class FullContextVisibilityTests(unittest.TestCase):
    def test_shell_in_front_is_context_occlusion_not_wrong_native_id(self):
        native, assembly = _pair()
        context = empty_surface((1, 4))
        _hit(context, 2, part=-1, component=0, object_id=100, depth=2)
        full, visibility, report = combine_surfaces(assembly, context, native["status"])
        self.assertEqual(report["status"], "pass")
        self.assertEqual(report["context_occluded_native_pixels"], 1)
        self.assertEqual(report["occluded_native_part_pixels"], {"2": 1})
        self.assertEqual(full["part_id"][0, 2], -1)
        self.assertEqual(full["object_id"][0, 2], 100)
        self.assertEqual(full["depth"][0, 2], 2)
        self.assertEqual(visibility[0, 2], 2)
        self.assertEqual(compare_buffers(native, assembly)["status"], "pass")

    def test_context_only_is_separate_from_hidden_native_part(self):
        native, assembly = _pair()
        context = empty_surface((1, 4))
        _hit(context, 1, part=-1, component=0, object_id=100)
        full, visibility, report = combine_surfaces(assembly, context, native["status"])
        self.assertEqual(report["context_only_pixels"], 1)
        self.assertEqual(report["context_occluded_native_pixels"], 0)
        self.assertEqual(visibility.tolist(), [[1, 2, 1, 0]])

    def test_rear_context_does_not_hide_front_registered_part(self):
        native, assembly = _pair()
        context = empty_surface((1, 4))
        _hit(context, 2, part=-1, component=0, object_id=100, depth=5)
        full, visibility, report = combine_surfaces(assembly, context, native["status"])
        self.assertEqual(full["part_id"][0, 2], 2)
        self.assertEqual(visibility[0, 2], 1)
        self.assertEqual(report["context_occluded_native_pixels"], 0)

    def test_near_coplanar_context_is_unknown_from_either_side(self):
        for delta in (-1e-6, 0, 1e-6):
            with self.subTest(delta=delta):
                native, assembly = _pair()
                context = empty_surface((1, 4))
                _hit(context, 0, part=-1, component=0, object_id=100, depth=3 + delta)
                _, visibility, report = combine_surfaces(assembly, context, native["status"])
                self.assertEqual(report["status"], "unknown")
                self.assertEqual(visibility[0, 0], 3)
                self.assertEqual(report["context_occluded_native_pixels"], 0)

    def test_unsupported_mesh_coverage_marks_the_full_view_unknown(self):
        native, assembly = _pair()
        _, visibility, report = combine_surfaces(assembly, empty_surface((1, 4)), native["status"],
                                                unverified=np.ones((1, 4), bool))
        self.assertEqual(report["status"], "unknown")
        self.assertTrue((visibility == 4).all())

    def test_any_component_interior_is_excluded_but_exterior_and_boundary_are_not(self):
        origins = np.array([[0, 0, 0], [0.75, 0, 0], [3, 0, 0], [1, 1, 1]])
        single = component_interior_origins(origins, [_box()])
        self.assertEqual(single.tolist(), [True, True, False, False])
        overlapping = component_interior_origins(origins, [_box(), _box(center=(1, 0, 0))])
        self.assertEqual(overlapping.tolist(), [True, True, False, False])

    def test_inside_one_box_then_enter_overlap_is_unknown_not_false_geometry_failure(self):
        scene = {"root": {"type": "union", "children": [
            {"type": "box", "size": [2, 2, 2]},
            {"type": "box", "size": [2, 2, 2], "center": [0, 1.5, 0]}]},
            "assembly": {"parts": [{"id": "a", "path": "/root/children/0"},
                                     {"id": "b", "path": "/root/children/1"}]}}
        origins = np.array([[0., 0., 0.], [0., -3., 0.]])
        directions = np.array([[0., 1., 0.], [0., 1., 0.]])
        renders = [render_diagnostics(scene, camera={
            "position": origin.tolist(), "target": (origin + direction).tolist(),
            "projection": "orthographic", "ortho_scale": 1}, width=1, height=1)
            for origin, direction in zip(origins, directions)]
        maps = [buffers for buffers, metadata in renders]
        native = {key: np.concatenate([values[key] for values in maps], axis=1)
                  for key in maps[0]}
        boxes = [part_box_geometry(scene, part)["boxes"][0] for part in ("a", "b")]
        meshes = [{"id": part, "vertices": np.array(box["vertices"]),
                   "triangles": np.array([triangle for face in box["faces"] for triangle in
                                          ((face[0], face[1], face[2]),
                                           (face[0], face[2], face[3]))])}
                  for part, box in zip(("a", "b"), boxes)]
        indices = {"a": 1, "b": 2}
        actual, evidence = trace_triangle_meshes(meshes, indices, indices, indices,
                                                 origins, directions, (1, 2))
        self.assertEqual(evidence["status"], "pass")
        # The first ray starts inside A alone. B's entry at 0.5 is internal to
        # the union, whose first exposed exit is at 2.5. The exterior ray agrees.
        self.assertEqual(native["depth"].tolist(), [[2.5, 2.]])
        self.assertEqual(actual["depth"].tolist(), [[0.5, 2.]])
        self.assertEqual(compare_buffers(native, actual)["mismatched_pixels"], 1)
        mask = component_interior_origins(origins, boxes).reshape(1, 2)
        self.assertEqual(mask.tolist(), [[True, False]])
        comparison = compare_buffers(native, actual, unverified=mask)
        self.assertEqual(comparison["status"], "unknown")
        self.assertEqual(comparison["tested_subset_status"], "pass")
        self.assertEqual(comparison["unknown_pixels"], 1)
        self.assertEqual(comparison["tested_hit_pixels"], 1)
        self.assertEqual(comparison["mismatched_pixels"], 0)
        _, visibility, context = combine_surfaces(actual, empty_surface((1, 2)),
                                                  native["status"], unverified=mask)
        self.assertEqual(context["status"], "unknown")
        self.assertEqual(visibility.tolist(), [[4, 1]])
        # The report's representative picks must preserve the same exclusion;
        # they must not turn the known semantic difference back into a failure.
        interior_mesh = {key: values[:, :1] for key, values in actual.items()}
        picks = _pick_evidence(scene, maps[0], interior_mesh, interior_mesh,
                               visibility[:, :1], renders[0][1], origins[:1], directions[:1])
        self.assertEqual(picks["status"], "unknown")
        self.assertEqual(picks["failed_examples"], 0)
        self.assertEqual(picks["unknown_examples"], len(picks["examples"]))
        self.assertTrue(picks["examples"])
        self.assertTrue(all(record["status"] == "unknown" for record in picks["examples"]))


if __name__ == "__main__":
    unittest.main()
