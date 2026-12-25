"""Numeric references, topology, bounds and budgets for native construction tools."""

import copy
import math
import unittest
from unittest.mock import patch

import numpy as np

from forge_core import Scene, SceneError
from forge_core.profiles import inspect_profiles, node_measurements, validate_profile
from forge_core.spatial import _node_bounds, analyze_scene, inspect_scene


RECTANGLE = {"points": [[-1, -3], [1, -3], [1, 3], [-1, 3]]}
L_PROFILE = {"points": [[0, 0], [3, 0], [3, 1], [1, 1], [1, 3], [0, 3]]}


def make(root, **kwargs):
    return Scene.from_dict({"version": 1, "root": root, **kwargs})


def regular_polygon(count):
    angles = np.arange(count) * 2 * math.pi / count
    return {"points": np.column_stack((np.cos(angles), np.sin(angles))).tolist()}


class ConstructionFieldTests(unittest.TestCase):
    def test_rectangle_extrusion_matches_box_at_faces_corners_and_random_points(self):
        extrude = make({"type": "extrude", "profile": RECTANGLE, "height": 4})
        box = make({"type": "box", "size": [2, 4, 6]})
        points = np.vstack((np.random.default_rng(17).uniform(-4, 4, (4000, 3)),
                            [[0, 0, 0], [1, 0, 0], [0, 2, 0], [0, 0, 3], [2, 3, 4]]))
        np.testing.assert_allclose(extrude.sample(points), box.sample(points), atol=2e-14)
        self.assertEqual(extrude.primitive_work, 4)

    def test_nonconvex_profile_keeps_exact_reentrant_corner_distance(self):
        extrude = make({"type": "extrude", "profile": L_PROFILE, "height": 2})
        points = [[.5, 0, .5], [2, 0, 2], [2, 2, 2], [1, 0, 1],
                  [2, 0, .5], [-1, 0, -1], [.8, 0, .8]]
        np.testing.assert_allclose(extrude.sample(points),
                                   [-.5, 1, math.sqrt(2), 0, -.5, math.sqrt(2), -math.sqrt(.08)],
                                   atol=1e-14)

    def test_winding_closure_and_redundant_straight_vertex_do_not_change_solid(self):
        points = np.random.default_rng(31).uniform(-1, 4, (1200, 3))
        baseline = make({"type": "extrude", "profile": L_PROFILE})
        vertices = L_PROFILE["points"]
        for variant in (vertices[::-1], vertices + [vertices[0]],
                        [vertices[0], [1.5, 0], *vertices[1:]]):
            with self.subTest(variant=variant):
                other = make({"type": "extrude", "profile": {"points": variant}})
                np.testing.assert_allclose(other.sample(points), baseline.sample(points), atol=1e-14)

    def test_full_revolve_matches_cylinder_and_has_no_false_internal_axis_surface(self):
        root = {"type": "revolve", "profile": {"points": [[0, -2], [1, -2], [1, 2], [0, 2]]}}
        points = np.vstack((np.random.default_rng(49).uniform(-3, 3, (4000, 3)),
                            [[0, 0, 0], [0, 1, 0], [0, 2, 0], [0, 3, 0]]))
        cylinder = make({"type": "cylinder", "radius": 1, "height": 4})
        for vertices in (root["profile"]["points"], root["profile"]["points"][::-1]):
            revolve = make({"type": "revolve", "profile": {"points": vertices}})
            np.testing.assert_allclose(revolve.sample(points), cylinder.sample(points), atol=2e-14)
        np.testing.assert_allclose(revolve.sample(points[-4:]), [-1, -1, 0, 1])

    def test_revolve_frustum_and_apex_match_independent_cone_kernel(self):
        points = np.random.default_rng(53).uniform(-4, 4, (4000, 3))
        for top in (0, .7, 2.5):
            profile = [[0, -2], [1.5, -2], [top, 2]]
            if top:
                profile.append([0, 2])
            revolve = make({"type": "revolve", "profile": {"points": profile}})
            cone = make({"type": "cone", "radius_bottom": 1.5, "radius_top": top, "height": 4})
            np.testing.assert_allclose(revolve.sample(points), cone.sample(points), atol=2e-14)

    def test_annular_revolve_has_a_real_hole_and_exact_rectangular_radial_section(self):
        revolve = make({"type": "revolve", "profile": {"points": [[1, -1], [2, -1], [2, 1], [1, 1]]}})
        points = np.vstack((np.random.default_rng(61).uniform(-3, 3, (3000, 3)), [[0, 0, 0]]))
        q = np.column_stack((np.abs(np.hypot(points[:, 0], points[:, 2]) - 1.5) - .5,
                             np.abs(points[:, 1]) - 1))
        expected = np.linalg.norm(np.maximum(q, 0), axis=1) + np.minimum(q.max(axis=1), 0)
        np.testing.assert_allclose(revolve.sample(points), expected, atol=2e-14)
        self.assertEqual(revolve.sample([[0, 0, 0]])[0], 1)

    def test_single_segment_sweep_matches_capsule_reference_with_rounded_ends(self):
        scene = make({"type": "sweep", "path": [[-1, 0, 0], [2, 0, 0]], "radius": .4})
        points = np.random.default_rng(67).uniform(-3, 3, (3000, 3))
        nearest = np.column_stack((np.clip(points[:, 0], -1, 2), np.zeros((len(points), 2))))
        expected = np.linalg.norm(points - nearest, axis=1) - .4
        np.testing.assert_allclose(scene.sample(points), expected, atol=1e-14)
        np.testing.assert_allclose(scene.sample([[-1.4, 0, 0], [2.4, 0, 0], [2.3, 0, 0]]), [0, 0, -.1], atol=1e-14)
        self.assertEqual(scene.primitive_work, 1)

    def test_bent_and_closed_sweeps_are_explicit_capsule_unions(self):
        path = [[0, 0, 0], [1, 0, 0], [1, 1, 0]]
        opened = make({"type": "sweep", "path": path, "radius": .1})
        closed = make({"type": "sweep", "path": path, "radius": .1, "closed": True})
        self.assertAlmostEqual(opened.sample([[.5, .5, 0]])[0], .4)
        self.assertAlmostEqual(closed.sample([[.5, .5, 0]])[0], -.1)
        points = np.random.default_rng(71).uniform(-.5, 1.5, (1500, 3))
        pieces = [make({"type": "sweep", "path": [a, b], "radius": .1})
                  for a, b in zip(path, path[1:])]
        expected = np.minimum.reduce([piece.sample(points) for piece in pieces])
        np.testing.assert_allclose(opened.sample(points), expected, atol=1e-14)
        self.assertEqual(closed.primitive_work, 3)

    def test_named_profile_transform_instance_array_and_material_compose(self):
        scene = make({"type": "array", "count": [3, 1, 1], "step": [5, 0, 0], "centered": True,
                      "child": {"type": "instance", "ref": "bar", "material": 1}},
                     profiles={"section": RECTANGLE},
                     objects={"bar": {"type": "extrude", "profile": "section", "height": 4,
                                      "scale": [2, 1, .5], "rotation": [0, 0, 90]}},
                     materials=[{"color": [1, 1, 1]}, {"color": [1, 0, 0]}])
        distance, materials = scene.sample_with_material([[-5, 0, 0], [0, 0, 0], [5, 0, 0], [5, 2, 0]])
        np.testing.assert_allclose(distance, [-.5, -.5, -.5, 0], atol=1e-14)
        self.assertEqual(materials.tolist(), [1, 1, 1, 1])
        self.assertEqual(scene.primitive_work, 12)

    def test_tiny_and_far_translated_profiles_do_not_overflow_query_normalization(self):
        tiny = make({"type": "extrude", "profile": {"points": [[0, 0], [1e-140, 0], [0, 1e-140]]}})
        value = tiny.sample([[1e200, 0, 0]])[0]
        self.assertTrue(math.isfinite(value))
        self.assertAlmostEqual(value / 1e200, 1)
        offset = 1e8
        shifted = make({"type": "extrude", "profile": {"points": [[offset, offset], [offset+2, offset],
                                                                                    [offset+2, offset+2], [offset, offset+2]]}, "height": 4})
        np.testing.assert_allclose(shifted.sample([[offset+1, 0, offset+1], [offset+3, 0, offset+1]]), [-1, 1])

    def test_every_construction_primitive_accepts_empty_point_batches(self):
        roots = [{"type": "extrude", "profile": RECTANGLE},
                 {"type": "revolve", "profile": {"points": [[0, 0], [1, 0], [0, 1]]}},
                 {"type": "sweep", "path": [[0, 0, 0], [1, 0, 0]]}]
        for root in roots:
            with self.subTest(kind=root["type"]):
                d, m = make(root).sample_with_material(np.empty((0, 3)))
                self.assertEqual(d.shape, (0,))
                self.assertEqual(m.shape, (0,))


class ConstructionMetadataAndBoundsTests(unittest.TestCase):
    def test_subtree_compilation_shares_profiles_preserves_semantics_and_validates_nodes(self):
        document = {"root": {"type": "sphere"}, "profiles": {"rectangle": copy.deepcopy(RECTANGLE)},
                    "objects": {"bar": {"type": "extrude", "profile": "rectangle", "height": 4,
                                         "scale": [2, 1, .5], "rotation": [0, 0, 90], "center": [0, 0, 1]}},
                    "materials": [{"color": [1, 1, 1]}, {"color": [1, 0, 0]}]}
        scene = Scene.from_dict(document)
        before = copy.deepcopy(scene.document)
        node = {"type": "instance", "ref": "bar", "translate": [10, 0, 0], "material": 1}
        with patch("forge_core.profiles.validate_profile_table", side_effect=AssertionError("Profile table revalidated")):
            field = scene._compile_subtree(node)
        node["translate"][0] = 99
        document["profiles"]["rectangle"]["points"][0][0] = -99
        d, m = field.evaluate(np.array([[10, 0, 1], [12, 0, 1], [13, 0, 1]], float), True)
        np.testing.assert_allclose(d, [-.5, 0, .5])
        self.assertEqual(m.tolist(), [1, 1, 1])
        self.assertEqual(field.work, 4)
        self.assertEqual(scene.document, before)
        for bad in ({"type": "instance", "ref": "bar", "material": 8},
                    {"type": "extrude", "profile": "missing"},
                    {"type": "sphere", "scale": 0}):
            with self.subTest(bad=bad), self.assertRaises(SceneError):
                scene._compile_subtree(bad)

    def test_profile_area_centroid_and_operator_measurements_use_authored_frame(self):
        profile = validate_profile(L_PROFILE)
        self.assertAlmostEqual(profile.area, 5)
        self.assertAlmostEqual(profile.perimeter, 12)
        np.testing.assert_allclose(profile.centroid, [1.1, 1.1])
        stats = node_measurements({"type": "extrude", "profile": L_PROFILE, "height": 2, "scale": 7})
        self.assertEqual(stats["local_volume"], 10)
        self.assertEqual(stats["local_surface_area"], 34)
        self.assertEqual(stats["profile_coordinates"], ["X", "Z"])
        self.assertIn("before node and ancestor", stats["frame"])
        cylinder = node_measurements({"type": "revolve", "profile": {"points": [[0, -2], [1, -2], [1, 2], [0, 2]]}})
        self.assertAlmostEqual(cylinder["local_volume"], 4 * math.pi)
        self.assertAlmostEqual(cylinder["local_surface_area"], 10 * math.pi)
        capsule = node_measurements({"type": "sweep", "path": [[0, 0, 0], [3, 4, 0]], "radius": .5})
        self.assertEqual(capsule["path_length"], 5)
        self.assertAlmostEqual(capsule["local_volume"], math.pi * .25 * 5 + 4 * math.pi * .125 / 3)
        bent = node_measurements({"type": "sweep", "path": [[0, 0, 0], [1, 0, 0], [1, 1, 0]]})
        self.assertNotIn("local_volume", bent)
        self.assertIn("conservative", bent["field_semantics"])

    def test_named_profile_inspection_and_caller_mutation_isolation(self):
        document = {"root": {"type": "extrude", "profile": "L"}, "profiles": {"L": copy.deepcopy(L_PROFILE)}}
        scene = Scene.from_dict(document)
        document["profiles"]["L"]["points"][1][0] = 100
        self.assertEqual(scene.sample([[2, 0, 2]])[0], 1)
        report = inspect_profiles(scene)
        self.assertEqual(report["named"][0]["name"], "L")
        self.assertEqual(report["named"][0]["area"], 5)
        # The public mutable document is revalidated at the inspection boundary.
        scene.document["profiles"]["L"]["points"] = [[0, 0], [1, 1], [0, 1], [1, 0]]
        with self.assertRaises(SceneError):
            inspect_profiles(scene)

    def test_named_profile_bounds_follow_world_transforms_without_claiming_exact_box(self):
        document = {"root": {"type": "extrude", "profile": "L", "height": 2,
                             "rotation": [0, 0, 90], "scale": [2, 3, 4], "translate": [10, 20, 30]},
                    "profiles": {"L": L_PROFILE},
                    "assembly": {"parts": [{"id": "bracket", "path": "/root"}]}}
        part = inspect_scene(document)["parts"][0]
        np.testing.assert_allclose(part["bounds"], [[7, 20, 30], [13, 26, 42]])
        self.assertFalse(part["exact_box"])

    def test_all_operator_bounds_include_nonuniform_smooth_threshold_expansion(self):
        roots = [{"type": "extrude", "profile": {"points": [[-1, -1], [1, -1], [1, 1], [-1, 1]]}, "height": 2},
                 {"type": "revolve", "profile": {"points": [[0, -1], [1, -1], [1, 1], [0, 1]]}},
                 {"type": "sweep", "path": [[0, -1, 0], [0, 1, 0]], "radius": 1}]
        for child in roots:
            with self.subTest(kind=child["type"]):
                child["scale"] = [10, 1, 1]
                root = {"type": "smooth_union", "radius": 1, "children": [child, copy.deepcopy(child)]}
                scene = make(root)
                self.assertLess(scene.sample([[12.4, 0, 0]])[0], 0)
                bounds = _node_bounds(root, {})
                self.assertLessEqual(bounds.lower[0], -12.5)
                self.assertGreaterEqual(bounds.upper[0], 12.5)
                bounds = _node_bounds(root, {}, level=.2)
                self.assertLess(scene.sample([[14.4, 0, 0]])[0], .2)
                self.assertGreaterEqual(bounds.upper[0], 14.5)

    def test_named_profile_part_sampling_keeps_profile_table(self):
        document = {"root": {"type": "union", "children": [
                        {"type": "revolve", "profile": "body"}, {"type": "sphere", "radius": .5}]},
                    "profiles": {"body": {"points": [[0, -1], [1, -1], [1, 1], [0, 1]]}},
                    "assembly": {"parts": [{"id": "body", "path": "/root/children/0"},
                                            {"id": "ball", "path": "/root/children/1"}],
                                 "constraints": [{"id": "overlap", "type": "non_overlap", "a": "body", "b": "ball"}]}}
        report = analyze_scene(document, resolution=16)["results"][0]
        self.assertEqual(report["status"], "fail")
        self.assertIn("witness", report["evidence"])


class ConstructionValidationTests(unittest.TestCase):
    def test_profiles_reject_crossings_touching_overlaps_and_degeneracies(self):
        invalid = [
            [[0, 0], [1, 1], [0, 1], [1, 0]],  # bow tie
            [[0, 0], [2, 0], [2, 2], [1, 0], [0, 2]],  # nonadjacent touch
            [[0, 0], [2, 0], [1, 0], [1, 1], [0, 1]],  # backtrack
            [[0, 0], [1, 0], [1, 0], [0, 1]],
            [[0, 0], [1, 0], [2, 0]],
            [[0, 0], [float("nan"), 0], [0, 1]],
            [[0, 0], [float("inf"), 0], [0, 1]],
            [[0, 0], [True, 0], [0, 1]],
            [[0, 0], ["1", 0], [0, 1]],
            [[0, 0], [1e-200, 0], [0, 1e-200]],  # area underflows
            [[1e9, 0], [1e9 - 1e-6, 0], [1e9, 1e-6]],  # coordinate precision
        ]
        for points in invalid:
            with self.subTest(points=points), self.assertRaises(SceneError):
                make({"type": "extrude", "profile": {"points": points}})
        for profile in ([], {"points": [[0, 0], [1, 0], [0, 1]], "holes": []},
                        {"points": [[0, 0, 0], [1, 0], [0, 1]]}):
            with self.subTest(profile=profile), self.assertRaises(SceneError):
                make({"type": "extrude", "profile": profile})

    def test_revolve_and_sweep_reject_unsupported_or_degenerate_inputs(self):
        roots = [
            {"type": "extrude", "profile": RECTANGLE, "height": 0},
            {"type": "extrude", "profile": RECTANGLE, "twist": 30},
            {"type": "revolve", "profile": {"points": [[-1, -1], [1, -1], [1, 1], [-1, 1]]}},
            {"type": "revolve", "profile": {"points": [[0, 0], [1, 0], [0, 1]]}, "angle": 180},
            {"type": "sweep", "path": [[0, 0, 0], [0, 0, 0]]},
            {"type": "sweep", "path": [[0, 0, 0], [1, 0, 0]], "closed": True},
            {"type": "sweep", "path": [[0, 0, 0], [1, 0, 0]], "closed": "false"},
            {"type": "sweep", "path": [[0, 0, 0], [1, 0, 0], [0, 0, 0]], "closed": True},
            {"type": "sweep", "path": [[0, 0, 0], [1, 0, 0]], "radius": -1},
            {"type": "sweep", "path": [[0, 0, 0], [1, 0, 0]], "section": RECTANGLE},
        ]
        for root in roots:
            with self.subTest(root=root), self.assertRaises(SceneError):
                make(root)

    def test_named_profiles_are_validated_even_when_unused(self):
        for table in ([], {"": RECTANGLE}, {"bad": {"points": [[0, 0], [1, 0], [2, 0]]}},
                      {str(i): RECTANGLE for i in range(129)}):
            with self.subTest(table_type=type(table)), self.assertRaises(SceneError):
                make({"type": "sphere"}, profiles=table)
        with self.assertRaisesRegex(SceneError, "unknown named profile"):
            make({"type": "extrude", "profile": "missing"})

    def test_vertex_segment_and_expanded_work_budgets_are_enforced(self):
        with self.assertRaises(SceneError):
            make({"type": "extrude", "profile": regular_polygon(257)})
        with self.assertRaises(SceneError):
            make({"type": "sphere"}, profiles={str(i): regular_polygon(256) for i in range(17)})
        profile = regular_polygon(256)
        accepted = make({"type": "array", "count": [16, 1, 1],
                         "child": {"type": "extrude", "profile": profile}})
        self.assertEqual(accepted.primitive_work, 4096)
        with self.assertRaisesRegex(SceneError, "4096"):
            make({"type": "array", "count": [17, 1, 1], "child": {"type": "extrude", "profile": profile}})
        with self.assertRaisesRegex(SceneError, "4096"):
            make({"type": "union", "children": [{"type": "extrude", "profile": "dense"}] * 17},
                 profiles={"dense": profile})
        with self.assertRaises(SceneError):
            make({"type": "sweep", "path": [[i, 0, 0] for i in range(129)]})
        with self.assertRaisesRegex(SceneError, "4096"):
            make({"type": "array", "count": [33, 1, 1],
                  "child": {"type": "sweep", "path": [[i, 0, 0] for i in range(128)]}})


class ConstructionMeshTests(unittest.TestCase):
    def test_extruded_bracket_is_closed_and_volume_matches_profile_area(self):
        scene = make({"type": "extrude", "profile": L_PROFILE, "height": 2},
                     bounds=[[-.2, -1.2, -.2], [3.2, 1.2, 3.2]])
        mesh = scene.mesh(44)
        self.assertTrue(mesh.is_watertight)
        self.assertEqual(mesh.euler_number, 2)
        self.assertLess(abs(mesh.volume - 10) / 10, .015)

    def test_revolved_vase_keeps_open_mouth_closed_solid_boundary_and_volume(self):
        root = {"type": "revolve", "profile": {"points": [[0, -1], [1, -1], [1.2, 0], [.8, 1],
                                                                         [.62, 1], [1, 0], [.82, -.8], [0, -.8]]}}
        scene = make(root, bounds=[[-1.4, -1.2, -1.4], [1.4, 1.2, 1.4]])
        self.assertGreater(scene.sample([[0, .5, 0]])[0], 0)
        self.assertLess(scene.sample([[0, -.9, 0]])[0], 0)
        mesh = scene.mesh(52)
        self.assertTrue(mesh.is_watertight)
        self.assertEqual(mesh.euler_number, 2)
        exact = node_measurements(root)["local_volume"]
        self.assertLess(abs(mesh.volume - exact) / exact, .025)

    def test_closed_swept_handle_has_a_watertight_through_hole(self):
        root = {"type": "sweep", "path": [[-1, -1, 0], [1, -1, 0], [1, 1, 0], [-1, 1, 0]],
                "radius": .2, "closed": True}
        scene = make(root, bounds=[[-1.4, -1.4, -.4], [1.4, 1.4, .4]])
        mesh = scene.mesh(52)
        self.assertTrue(mesh.is_watertight)
        self.assertEqual(mesh.euler_number, 0)
        self.assertGreater(mesh.volume, 0)
        self.assertLess(mesh.volume, node_measurements(root)["local_volume_upper_bound"])

    def test_cavity_and_disconnected_solid_keep_material_outward_normals(self):
        center = [-1.8, 0, 0]
        root = {"type": "union", "children": [
            {"type": "difference", "children": [{"type": "sphere", "radius": 1, "center": center},
                                                   {"type": "sphere", "radius": .5, "center": center}]},
            {"type": "sphere", "radius": .6, "center": [1.8, 0, 0]}]}
        scene = make(root, bounds=[[-3, -1.2, -1.2], [3, 1.2, 1.2]])
        mesh = scene.mesh(72)
        self.assertTrue(mesh.is_watertight)
        self.assertTrue(mesh.is_winding_consistent)
        volumes = sorted(component.volume for component in mesh.split())
        self.assertEqual(len(volumes), 3)
        self.assertLess(volumes[0], 0)  # Cavity subtracts volume; it is not an extra solid.
        self.assertTrue(all(volume > 0 for volume in volumes[1:]))
        exact = 4 * math.pi / 3 * (1 - .5**3 + .6**3)
        self.assertLess(abs(mesh.volume - exact) / exact, .015)
        centers, normals = mesh.triangles_center, mesh.face_normals
        plus = scene.sample(centers + .01 * normals)
        minus = scene.sample(centers - .01 * normals)
        self.assertTrue(np.all(plus > minus))

    def test_clipped_plane_mesh_normals_still_point_out_of_negative_field(self):
        scene = make({"type": "plane", "normal": [1, 0, 0], "offset": .1},
                     bounds=[[-1, -1, -1], [1, 1, 1]])
        mesh = scene.mesh(16, allow_clipped=True)
        self.assertFalse(mesh.is_watertight)
        np.testing.assert_allclose(mesh.face_normals, np.tile([1, 0, 0], (len(mesh.faces), 1)))


if __name__ == "__main__":
    unittest.main()
