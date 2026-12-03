"""Geometry preservation and measured material accuracy of render refinement."""
from __future__ import annotations

import unittest

import numpy as np
import trimesh

from forge_core import Scene, SceneError
from forge_core.material_mesh import _split, refine_material_mesh


class PlaneMaterials:
    """Independent material boundary with an exactly measurable error area."""
    primitive_work = 1
    materials = [{}, {}]

    def sample_with_material(self, points):
        return np.zeros(len(points)), (points[:, 0] > .17).astype(np.int32)


def triangle_area(points):
    return np.linalg.norm(np.cross(points[1] - points[0], points[2] - points[0])) * .5


def right_area(points):
    clipped = []
    for previous, current in zip(points, np.roll(points, -1, axis=0)):
        a, b = previous[0] - .17, current[0] - .17
        if (a >= 0) != (b >= 0):
            clipped.append(previous + (current - previous) * (-a / (b - a)))
        if b >= 0:
            clipped.append(current)
    if len(clipped) < 3:
        return 0.0
    return sum(triangle_area(np.array([clipped[0], clipped[i], clipped[i + 1]]))
               for i in range(1, len(clipped) - 1))


def wrong_material_area(vertices, faces, materials):
    error = 0.0
    for points, label in zip(vertices[faces], materials):
        positive = right_area(points)
        error += positive if label == 0 else triangle_area(points) - positive
    return error


class MaterialMeshTests(unittest.TestCase):
    def test_every_edge_split_case_preserves_area_orientation_and_face_origin(self):
        vertices = np.array([[0., 0, 0], [2., 0, 0], [0., 2., 0],
                             [1., 0, 0], [1., 1., 0], [0., 1., 0]])
        for mask in range(8):
            mids = np.array([[3 if mask & 1 else -1, 4 if mask & 2 else -1, 5 if mask & 4 else -1]])
            faces, sources = _split(np.array([[0, 1, 2]]), np.array([19]), mids)
            triangles = vertices[faces]
            normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
            with self.subTest(mask=mask):
                self.assertEqual(len(faces), 1 + mask.bit_count())
                self.assertTrue(np.all(normals[:, 2] > 0))
                self.assertAlmostEqual(sum(triangle_area(t) for t in triangles), 2.0)
                np.testing.assert_array_equal(sources, np.full(len(faces), 19))

    def test_refinement_reduces_exact_misclassified_area_without_changing_surface(self):
        vertices = np.array([[-1., -1, 0], [1., -1, 0], [1., 1, 0], [-1., 1, 0]])
        faces = np.array([[0, 1, 2], [0, 2, 3]])
        scene = PlaneMaterials()
        _, base_labels = scene.sample_with_material(vertices[faces].mean(axis=1))
        baseline = wrong_material_area(vertices, faces, base_labels)
        result = refine_material_mesh(scene, vertices, faces, max_levels=4)
        refined_error = wrong_material_area(result.vertices, result.faces, result.face_material)
        self.assertLess(refined_error, baseline / 8)
        self.assertGreater(refined_error, 0, "Finite refinement must not be reported as an exact boundary solution")
        np.testing.assert_array_equal(result.vertices[:len(vertices)], vertices)
        np.testing.assert_array_equal(result.base_faces, faces)
        self.assertFalse(result.report["geometry_changed"])
        self.assertFalse(result.report["complete_material_boundary_proof"])
        np.testing.assert_allclose(result.vertices[:, 2], 0)
        self.assertAlmostEqual(result.report["base_surface_area"], result.report["refined_surface_area"], places=12)

    def test_shared_edge_refinement_keeps_closed_mesh_topology_and_volume(self):
        base = trimesh.creation.box(extents=[2, 2, 2])
        original_vertices, original_faces = base.vertices.copy(), base.faces.copy()
        result = refine_material_mesh(PlaneMaterials(), base.vertices, base.faces, max_levels=3)
        refined = trimesh.Trimesh(result.vertices, result.faces, process=False)
        self.assertTrue(refined.is_watertight)
        self.assertTrue(refined.is_winding_consistent)
        self.assertEqual(refined.euler_number, base.euler_number)
        self.assertAlmostEqual(refined.volume, base.volume, places=12)
        self.assertAlmostEqual(refined.area, base.area, places=12)
        np.testing.assert_array_equal(base.vertices, original_vertices)
        np.testing.assert_array_equal(base.faces, original_faces)
        np.testing.assert_allclose(np.bincount(result.face_sources, weights=refined.area_faces,
                                              minlength=len(base.faces)), base.area_faces, atol=1e-12)
        # Midpoint ancestry is enough to interpolate the original renderer's
        # normals without deriving a new tessellation-dependent normal field.
        for index, (a, b) in enumerate(result.normal_parents, start=result.base_vertex_count):
            self.assertLess(max(a, b), index)
            np.testing.assert_array_equal(result.vertices[index],
                result.vertices[a] + (result.vertices[b] - result.vertices[a]) * .5)

    def test_material_labels_keep_boolean_cut_override_reference_and_tie_semantics(self):
        material_table = [{"color": [.2, .3, .4]}, {"color": [.8, .6, .2]}, {"color": [.1, .7, .6]}]
        scenes = [
            {"root": {"type": "union", "material": 2, "children": [
                {"type": "sphere", "radius": 1, "center": [-.4, 0, 0], "material": 0},
                {"type": "sphere", "radius": 1, "center": [.4, 0, 0], "material": 1}]}},
            {"root": {"type": "difference", "cut_material": 2, "children": [
                {"type": "box", "size": [2, 2, 2], "material": 1},
                {"type": "cylinder", "radius": .55, "height": 3, "material": 0}]}},
            {"root": {"type": "union", "children": [
                {"type": "sphere", "radius": 1, "material": 1},
                {"type": "sphere", "radius": 1, "material": 0}]}},
            {"objects": {"body": {"type": "box", "size": [1.2, 1.2, 1.2], "material": 1}},
             "root": {"type": "union", "rotation": [10, 20, 30], "scale": [1, .8, 1.2], "children": [
                 {"type": "ref", "ref": "body", "center": [-.4, 0, 0]},
                 {"type": "sphere", "radius": .7, "center": [.6, 0, 0], "material": 2}]}},
        ]
        for index, description in enumerate(scenes):
            scene = Scene.from_dict({"bounds": [[-3, -3, -3], [3, 3, 3]], "materials": material_table, **description})
            base = scene.mesh(24)
            result = refine_material_mesh(scene, base.vertices, base.faces, max_levels=2)
            _, expected = scene.sample_with_material(result.vertices[result.faces].mean(axis=1))
            with self.subTest(case=index):
                np.testing.assert_array_equal(result.face_material, expected)
                self.assertTrue(trimesh.Trimesh(result.vertices, result.faces, process=False).is_watertight)
                if index == 0:
                    np.testing.assert_array_equal(result.face_material, np.full(len(result.faces), 2))
                if index == 2:
                    np.testing.assert_array_equal(result.face_material, np.full(len(result.faces), 1))
                if index == 1:
                    self.assertEqual(set(result.face_material), {1, 2})

    def test_budgets_stop_before_a_level_without_dropping_geometry(self):
        base = trimesh.creation.box()
        scene = PlaneMaterials()
        _, labels = scene.sample_with_material(base.triangles_center)
        for options, reason in (({"max_triangles": len(base.faces)}, "triangle_budget"),
                                ({"max_sample_points": len(base.vertices)}, "probe_budget"),
                                ({"max_primitive_evaluations": len(base.vertices)}, "probe_budget"),
                                ({"max_levels": 0}, "disabled")):
            with self.subTest(options=options):
                result = refine_material_mesh(scene, base.vertices, base.faces, labels, **options)
                self.assertEqual(result.report["stopping_reason"], reason)
                np.testing.assert_array_equal(result.vertices, base.vertices)
                np.testing.assert_array_equal(result.faces, base.faces)
                np.testing.assert_array_equal(result.face_material, labels)
                self.assertEqual(len(result.normal_parents), 0)

    def test_invalid_meshes_labels_and_limits_are_refused(self):
        base = trimesh.creation.box()
        for options in ({"max_levels": True}, {"max_levels": 7}, {"max_triangles": 0},
                        {"max_sample_points": -1}, {"max_primitive_evaluations": 1.5}):
            with self.subTest(options=options), self.assertRaises(SceneError):
                refine_material_mesh(PlaneMaterials(), base.vertices, base.faces, **options)
        for vertices, faces, labels in ((base.vertices, base.faces.astype(float), None),
                                       (base.vertices, np.array([[0, 1, 999]]), None),
                                       (base.vertices * np.nan, base.faces, None),
                                       (base.vertices, base.faces, np.full(len(base.faces), 2))):
            with self.subTest(labels=labels), self.assertRaises(SceneError):
                refine_material_mesh(PlaneMaterials(), vertices, faces, labels)
        for value, dtype in ((2**32, np.int64), (-2**32, np.int64), (2**64 - 1, np.uint64)):
            with self.subTest(value=value), self.assertRaises(SceneError):
                refine_material_mesh(PlaneMaterials(), base.vertices, base.faces,
                                     np.full(len(base.faces), value, dtype=dtype), max_levels=0)

    def test_insufficient_world_coordinate_precision_keeps_existing_geometry(self):
        class DistantMaterials(PlaneMaterials):
            def sample_with_material(self, points):
                return np.zeros(len(points)), (points[:, 0] > 1e8 + 1e-7).astype(np.int32)

        base = trimesh.creation.box(extents=[2e-6, 2e-6, 2e-6])
        base.apply_translation([1e8, 1e8, 1e8])
        result = refine_material_mesh(DistantMaterials(), base.vertices, base.faces, max_levels=6)
        self.assertEqual(result.report["stopping_reason"], "coordinate_precision")
        self.assertLess(result.report["levels_completed"], 6)
        np.testing.assert_array_equal(result.vertices[:len(base.vertices)], base.vertices)
        refined = trimesh.Trimesh(result.vertices, result.faces, process=False)
        self.assertTrue(np.all(refined.area_faces > 0))
        np.testing.assert_array_equal(refined.bounds, base.bounds)
        np.testing.assert_allclose(np.bincount(result.face_sources, weights=refined.area_faces,
                                              minlength=len(base.faces)), base.area_faces, rtol=1e-12, atol=0)


if __name__ == "__main__":
    unittest.main()
