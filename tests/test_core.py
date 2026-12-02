"""Geometric invariants and real export checks for the CPU field kernel."""

import json
import math
import tempfile
import unittest
from pathlib import Path

import numpy as np

from forge_core import Scene, SceneError, export_mesh, validate_scene


def make(root, **kwargs):
    return Scene.from_dict({"version": 1, "root": root, **kwargs})


class PrimitiveTests(unittest.TestCase):
    def test_sphere_known_distances(self):
        scene = make({"type": "sphere", "radius": 2})
        np.testing.assert_allclose(scene.sample([[0, 0, 0], [2, 0, 0], [0, 0, 3], [1, 1, 1]]), [-2, 0, 1, math.sqrt(3) - 2])

    def test_box_corner_and_face_distances(self):
        scene = make({"type": "box", "size": [2, 4, 6]})
        np.testing.assert_allclose(scene.sample([[0, 0, 0], [2, 3, 4], [1, 0, 0], [0, 2.5, 0]]), [-1, math.sqrt(3), 0, .5])

    def test_rounded_box_preserves_outer_size(self):
        scene = make({"type": "rounded_box", "size": [2, 2, 2], "radius": .2})
        np.testing.assert_allclose(scene.sample([[1, 0, 0], [1, 1, 1], [0, 0, 0]]), [0, math.sqrt(3) * .2 - .2, -1], atol=1e-12)

    def test_cylinder_capped_distance(self):
        scene = make({"type": "cylinder", "radius": 1, "height": 4})
        np.testing.assert_allclose(scene.sample([[0, 0, 0], [0, 3, 0], [2, 3, 0], [0, 2, 0]]), [-1, 1, math.sqrt(2), 0])

    def test_cone_side_caps_and_inside(self):
        scene = make({"type": "cone", "radius_bottom": 2, "radius_top": 1, "height": 4})
        d = scene.sample([[0, 0, 0], [1.5, 0, 0], [3, 0, 0], [0, 2.25, 0], [0, -2.4, 0]])
        np.testing.assert_allclose(d, [-1.5 / math.sqrt(1.0625), 0, 1.5 / math.sqrt(1.0625), .25, .4], atol=1e-12)

    def test_cone_apex_is_finite(self):
        scene = make({"type": "cone", "radius_bottom": 1, "radius_top": 0, "height": 2})
        np.testing.assert_allclose(scene.sample([[0, 1, 0], [0, 1.2, 0], [0, -.9, 0]]), [0, .2, -.1], atol=1e-12)

    def test_torus_hole_and_surface(self):
        scene = make({"type": "torus", "major_radius": 2, "minor_radius": .5})
        np.testing.assert_allclose(scene.sample([[0, 0, 0], [2, 0, 0], [2.5, 0, 0], [2, .5, 0]]), [1.5, -.5, 0, 0])

    def test_ellipsoid_surface_and_conservative_bound(self):
        scene = make({"type": "ellipsoid", "radii": [2, 1, .5]})
        d = scene.sample([[2, 0, 0], [0, 1, 0], [0, 0, .5], [3, 0, 0], [0, 0, 0]])
        np.testing.assert_allclose(d, [0, 0, 0, .25, -.5])
        self.assertLess(d[3], 1.0)  # exact geometric distance there is 1

    def test_plane_normalized_offset(self):
        scene = make({"type": "plane", "normal": [0, 0, 3], "offset": 2})
        np.testing.assert_allclose(scene.sample([[0, 0, 0], [0, 0, 2], [5, 9, 3]]), [-2, 0, 1])


class CompositionTests(unittest.TestCase):
    def test_union_and_intersection_have_expected_sign(self):
        children = [{"type": "sphere", "radius": 1, "center": [-.6, 0, 0]}, {"type": "sphere", "radius": 1, "center": [.6, 0, 0]}]
        union = make({"type": "union", "children": children})
        intersection = make({"type": "intersection", "children": children})
        points = [[0, 0, 0], [1, 0, 0], [2, 0, 0]]
        self.assertTrue(np.all(np.sign(union.sample(points)) == [-1, -1, 1]))
        self.assertTrue(np.all(np.sign(intersection.sample(points)) == [-1, 1, 1]))

    def test_difference_shell_and_cut_material(self):
        scene = make({"type": "difference", "cut_material": 1, "children": [{"type": "sphere", "radius": 2}, {"type": "sphere", "radius": 1}]}, materials=[{"color": [1, 1, 1]}, {"color": [1, 0, 0]}])
        d, material = scene.sample_with_material([[0, 0, 0], [1.05, 0, 0], [1.95, 0, 0], [3, 0, 0]])
        np.testing.assert_allclose(d, [1, -.05, -.05, 1])
        self.assertEqual(material.tolist(), [1, 1, 0, 0])

    def test_smooth_union_bridges_gap(self):
        children = [{"type": "sphere", "radius": 1, "center": [-1.05, 0, 0]}, {"type": "sphere", "radius": 1, "center": [1.05, 0, 0]}]
        hard = make({"type": "union", "children": children})
        smooth = make({"type": "smooth_union", "radius": .4, "children": children})
        self.assertGreater(hard.sample([[0, 0, 0]])[0], 0)
        self.assertLess(smooth.sample([[0, 0, 0]])[0], 0)

    def test_uniform_transform_preserves_distance_units(self):
        scene = make({"type": "sphere", "radius": 1, "center": [3, 0, 0], "scale": 2})
        np.testing.assert_allclose(scene.sample([[3, 0, 0], [5, 0, 0], [6, 0, 0]]), [-2, 0, 1])

    def test_nonuniform_transform_has_exact_surface(self):
        scene = make({"type": "sphere", "radius": 1, "scale": [2, 1, .5]})
        np.testing.assert_allclose(scene.sample([[2, 0, 0], [0, 1, 0], [0, 0, .5]]), 0)

    def test_rotated_cylinder_changes_axis(self):
        scene = make({"type": "cylinder", "radius": .5, "height": 4, "rotation": [0, 0, 90]})
        np.testing.assert_allclose(scene.sample([[1.5, 0, 0], [0, 1.5, 0], [2, 0, 0]]), [-.5, 1, 0], atol=1e-12)

    def test_nested_array_and_instance(self):
        scene = make({"type": "array", "count": [3, 1, 1], "step": [2, 0, 0], "centered": True, "child": {"type": "array", "count": [1, 1, 2], "step": [0, 0, 2], "centered": True, "child": {"type": "instance", "ref": "ball"}}}, objects={"ball": {"type": "sphere", "radius": .25}})
        np.testing.assert_allclose(scene.sample([[-2, 0, -1], [0, 0, 1], [2, 0, -1], [0, 0, 0]]), [-.25, -.25, -.25, .75])
        self.assertEqual(scene.primitive_work, 6)

    def test_instance_material_override(self):
        scene = make({"type": "instance", "ref": "ball", "material": 1}, objects={"ball": {"type": "sphere"}}, materials=[{"color": [1, 1, 1]}, {"color": [0, 1, 1]}])
        _, m = scene.sample_with_material([[1, 0, 0]])
        self.assertEqual(m[0], 1)


class ValidationTests(unittest.TestCase):
    def test_reject_nonfinite_and_degenerate_parameters(self):
        nodes = [
            {"type": "sphere", "radius": float("nan")},
            {"type": "sphere", "radius": 0},
            {"type": "sphere", "scale": [1, 0, 1]},
            {"type": "plane", "normal": [0, 0, 0]},
            {"type": "box", "size": [1, 1, 1], "radius": 1},
            {"type": "torus", "major_radius": .5, "minor_radius": 1},
            {"type": "cone", "radius_bottom": 0, "radius_top": 0},
            {"type": "sphere", "radius": True},
            {"type": "sphere", "center": [0, 0, 0], "translate": [0, 0, 0]},
            {"type": "array", "count": [128, 128, 128], "child": {"type": "sphere"}},
        ]
        for node in nodes:
            with self.subTest(node=node), self.assertRaises(SceneError):
                make(node)

    def test_cycles_and_missing_references(self):
        with self.assertRaisesRegex(SceneError, "Cyclic"):
            make({"type": "instance", "ref": "a"}, objects={"a": {"type": "instance", "ref": "b"}, "b": {"type": "instance", "ref": "a"}})
        with self.assertRaisesRegex(SceneError, "Unknown"):
            make({"type": "instance", "ref": "missing"})

    def test_bounds_and_material_ids(self):
        with self.assertRaises(SceneError):
            make({"type": "sphere"}, bounds=[[1, 0, 0], [-1, 0, 0]])
        with self.assertRaises(SceneError):
            make({"type": "sphere", "material": 10})

    def test_sample_rejects_invalid_points(self):
        scene = make({"type": "sphere"})
        for points in ([[1, 2]], [[float("inf"), 0, 0]], [0, 0, 0]):
            with self.assertRaises(SceneError):
                scene.sample(points)

    def test_empty_samples(self):
        scene = make({"type": "sphere"})
        d, m = scene.sample_with_material(np.empty((0, 3)))
        self.assertEqual(d.shape, (0,))
        self.assertEqual(m.shape, (0,))

    def test_document_isolated_from_caller_mutation(self):
        document = {"root": {"type": "sphere", "radius": 1}}
        scene = Scene.from_dict(document)
        document["root"]["radius"] = 10
        self.assertEqual(scene.document["root"]["radius"], 1)
        self.assertEqual(scene.sample([[2, 0, 0]])[0], 1)


class MeshTests(unittest.TestCase):
    def test_sphere_mesh_is_closed_outward_and_accurate(self):
        scene = make({"type": "sphere", "radius": 1}, bounds=[[-1.2, -1.2, -1.2], [1.2, 1.2, 1.2]])
        mesh = scene.mesh(48)
        self.assertTrue(mesh.is_watertight)
        self.assertGreater(mesh.volume, 0)
        self.assertLess(abs(mesh.volume - 4 * math.pi / 3) / (4 * math.pi / 3), .008)
        self.assertTrue(np.all(np.isfinite(mesh.vertices)))

    def test_boolean_hole_survives_extraction(self):
        scene = make({"type": "difference", "children": [{"type": "sphere", "radius": 1.5}, {"type": "cylinder", "radius": .4, "height": 4}]}, bounds=[[-1.8, -1.8, -1.8], [1.8, 1.8, 1.8]])
        mesh = scene.mesh(48)
        self.assertTrue(mesh.is_watertight)
        self.assertEqual(mesh.euler_number, 0)  # one through-hole, not a sphere

    def test_clipped_bounds_and_empty_surface_are_errors(self):
        with self.assertRaisesRegex(SceneError, "bounds"):
            make({"type": "sphere", "radius": 1}, bounds=[[-.8, -.8, -.8], [.8, .8, .8]]).mesh(24)
        with self.assertRaisesRegex(SceneError, "No surface"):
            make({"type": "sphere", "radius": 1, "center": [20, 20, 20]}).mesh(24)

    def test_export_obj_stl_ply_glb(self):
        scene = make({"type": "sphere", "radius": 1}, bounds=[[-1.2, -1.2, -1.2], [1.2, 1.2, 1.2]])
        with tempfile.TemporaryDirectory() as tmp:
            for extension in ("obj", "stl", "ply", "glb"):
                with self.subTest(extension=extension):
                    result = export_mesh(scene, Path(tmp) / f"sphere.{extension}", resolution=24)
                    self.assertGreater(result["bytes"], 100)
                    self.assertTrue(result["watertight"])

    def test_shipped_example_validates_and_exports(self):
        scene = Scene.load(Path(__file__).resolve().parents[1] / "examples" / "core_demo.json")
        self.assertTrue(validate_scene(scene)["valid"])
        mesh = scene.mesh(40)
        self.assertTrue(mesh.is_watertight)
        self.assertGreater(len(mesh.faces), 100)


if __name__ == "__main__":
    unittest.main()
