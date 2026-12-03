"""Construction-feature semantics, affine transforms and false-pass regressions."""
from __future__ import annotations

import copy
import json
import math
import unittest
from unittest.mock import patch

import numpy as np

from forge_core import Scene, SceneError
from forge_core.agent import AgentError, analyze_document, apply_transaction, scene_revision
from forge_core.modeling import analyze_modeling, inspect_modeling


def assembly(a=None, b=None):
    return {"root": {"type": "union", "children": [
        a or {"type": "cylinder", "radius": .5, "height": 2},
        b or {"type": "cylinder", "radius": .5, "height": 2, "center": [0, 2, 0]}]},
        "assembly": {"parts": [{"id": "a", "path": "/root/children/0"},
                                 {"id": "b", "path": "/root/children/1"}]},
        "modeling": {"features": [{"id": "a.end", "part": "a", "type": "cylinder_end", "side": 1},
                                    {"id": "b.end", "part": "b", "type": "cylinder_end", "side": -1}],
                     "constraints": []}}


def constraint(scene, kind, **parameters):
    scene["modeling"]["constraints"] = [{"id": "relation", "type": kind,
                                         "a": "a.end", "b": "b.end", **parameters}]
    return scene


def result(scene):
    return analyze_modeling(scene)["results"][0]


def declared(scene, a=(0, 0, 0), b=(0, 0, 0), da=None, db=None):
    scene["modeling"]["features"] = [
        {"id": "a.end", "part": "a", "type": "declared", "point": list(a)},
        {"id": "b.end", "part": "b", "type": "declared", "point": list(b)}]
    # Keep this helper's input points in an uncomplicated common world frame.
    scene["root"]["children"][1].pop("center", None)
    for feature, direction in zip(scene["modeling"]["features"], (da, db)):
        if direction is not None:
            feature["direction"] = list(direction)
    return scene


class GeometryFeatureTests(unittest.TestCase):
    def test_end_features_follow_current_geometry_not_copied_coordinates(self):
        scene = assembly()
        features = inspect_modeling(scene)["features"]
        self.assertEqual(features[0]["point"], [0, 1, 0])
        self.assertEqual(features[1]["point"], [0, 1, 0])
        self.assertEqual(features[0]["direction"], [0, 1, 0])
        self.assertEqual(features[1]["direction"], [0, -1, 0])
        self.assertEqual(features[0]["radius"], .5)
        self.assertEqual(features[0]["binding"], "geometry_derived")
        self.assertFalse(features[0]["solid_contact_proven"])
        scene["root"]["children"][0].update(height=6, radius=.8)
        changed = inspect_modeling(scene)["features"][0]
        self.assertEqual(changed["point"], [0, 3, 0])
        self.assertEqual(changed["radius"], .8)

    def test_axis_vector_and_end_normal_transform_differ_under_shear(self):
        scene = assembly()
        scene["root"]["scale"] = [2, 1, 1]
        scene["root"]["children"][0]["rotation"] = [0, 0, 45]
        feature = inspect_modeling(scene)["features"][0]
        root = math.sqrt(.5)
        expected_axis = np.array([-2 * root, root, 0])
        expected_normal = np.array([-root / 2, root, 0])
        np.testing.assert_allclose(feature["point"], [-2 * root, root, 0])
        np.testing.assert_allclose(feature["axis_direction"], expected_axis / np.linalg.norm(expected_axis))
        np.testing.assert_allclose(feature["direction"], expected_normal / np.linalg.norm(expected_normal))
        self.assertFalse(np.allclose(feature["direction"], feature["axis_direction"]))
        self.assertEqual(feature["radius_status"], "unknown")

    def test_radially_uniform_scaling_preserves_circle_with_different_axial_scale(self):
        scene = assembly()
        scene["root"]["children"][0]["scale"] = [2, 7, 2]
        feature = inspect_modeling(scene)["features"][0]
        self.assertEqual(feature["radius_status"], "resolved")
        self.assertAlmostEqual(feature["radius"], 1)
        self.assertEqual(feature["point"], [0, 7, 0])

    def test_elliptical_section_cannot_pass_using_its_average_radius(self):
        scene = assembly()
        scene["root"]["children"][0]["scale"] = [2, 1, 3]
        scene["root"]["children"][1]["radius"] = 1.25
        constraint(scene, "equal_radius", tolerance=.01)
        report = analyze_modeling(scene)
        feature = report["features"][0]
        self.assertEqual(feature["status"], "resolved")
        self.assertIsNone(feature["radius"])
        self.assertEqual(feature["radius_reason"], "noncircular_cross_section")
        self.assertEqual(report["status"], "unknown")
        self.assertEqual(report["results"][0]["reason"], "unresolved_circular_radius")

    def test_box_face_and_sphere_center_apply_ancestor_and_node_transforms(self):
        scene = assembly({"type": "box", "size": [2, 4, 6], "translate": [1, 0, 0]},
                         {"type": "sphere", "radius": .5, "translate": [2, 0, 0]})
        scene["root"].update(translate=[3, 4, 5], rotation=[0, 0, 90], scale=[2, 3, 4])
        scene["modeling"]["features"] = [
            {"id": "a.face", "part": "a", "type": "box_face", "axis": "y", "side": 1},
            {"id": "b.center", "part": "b", "type": "sphere_center"}]
        features = inspect_modeling(scene)["features"]
        np.testing.assert_allclose(features[0]["point"], [-3, 6, 5])
        np.testing.assert_allclose(features[0]["direction"], [-1, 0, 0])
        np.testing.assert_allclose(features[1]["point"], [3, 8, 5])
        self.assertIsNone(features[1]["direction"])
        self.assertIsNone(features[1]["radius"])

    def test_transformed_reference_occurrences_keep_distinct_world_frames(self):
        scene = assembly({"type": "instance", "ref": "pipe", "translate": [3, 0, 0]},
                         {"type": "ref", "ref": "pipe", "translate": [-3, 0, 0]})
        scene["objects"] = {"pipe": {"type": "transform", "translate": [0, 4, 0],
                                      "child": {"type": "cylinder", "height": 2, "radius": .3}}}
        features = inspect_modeling(scene)["features"]
        self.assertEqual(features[0]["point"], [3, 5, 0])
        self.assertEqual(features[1]["point"], [-3, 3, 0])
        self.assertEqual(features[0]["source"]["references"], ["pipe"])
        self.assertEqual(features[1]["source"]["references"], ["pipe"])

    def test_repeated_array_has_no_implicitly_selected_first_occurrence(self):
        scene = assembly({"type": "array", "count": [2, 1, 1], "step": [2, 0, 0],
                          "child": {"type": "cylinder"}})
        feature = inspect_modeling(scene)["features"][0]
        self.assertEqual(feature["status"], "unknown")
        self.assertEqual(feature["reason"], "multiple_primitive_occurrences")
        scene["root"]["children"][0]["count"] = [1, 1, 1]
        self.assertEqual(inspect_modeling(scene)["features"][0]["status"], "resolved")

    def test_boolean_operand_cannot_claim_a_feature_on_removed_material(self):
        scene = assembly({"type": "difference", "children": [
            {"type": "cylinder", "radius": 1}, {"type": "cylinder", "radius": .7, "height": 3}]})
        constraint(scene, "coincident", tolerance=.01)
        report = analyze_modeling(scene)
        self.assertEqual(report["features"][0]["reason"], "composite_geometry")
        self.assertEqual(report["status"], "unknown")
        self.assertNotIn("translation_b_to_a", report["results"][0]["evidence"])

    def test_declared_composite_datum_is_explicit_intent_not_surface_evidence(self):
        composite = {"type": "difference", "translate": [3, 0, 0], "children": [
            {"type": "sphere", "radius": 1}, {"type": "sphere", "radius": 2}]}
        scene = assembly(composite, copy.deepcopy(composite))
        for feature in scene["modeling"]["features"]:
            feature.update(type="declared", point=[0, 0, 0], direction=[0, 1, 0])
            feature.pop("side")
        constraint(scene, "coincident", tolerance=.001)
        report = analyze_modeling(scene)
        self.assertEqual(report["status"], "pass")
        self.assertEqual(report["coverage"]["declared_intent_features"], 2)
        self.assertEqual(report["results"][0]["evidence"]["bindings"],
                         {"a": "declared_intent", "b": "declared_intent"})
        self.assertFalse(report["results"][0]["evidence"]["solid_contact_proven"])
        self.assertIn("declared_intent_only", [warning["code"] for warning in report["warnings"]])

    def test_declared_normal_uses_inverse_transpose_and_axis_uses_linear_transform(self):
        scene = declared(assembly(), da=(1, 1, 0), db=(1, 1, 0))
        scene["root"]["scale"] = [2, 1, 1]
        scene["modeling"]["features"][1]["direction_kind"] = "normal"
        features = inspect_modeling(scene)["features"]
        np.testing.assert_allclose(features[0]["direction"], np.array([2, 1, 0]) / math.sqrt(5))
        np.testing.assert_allclose(features[1]["direction"], np.array([1, 2, 0]) / math.sqrt(5))
        self.assertIsNone(features[1]["axis_direction"])

    def test_mutated_compiled_document_is_recompiled_without_changing_input(self):
        source = assembly()
        original = copy.deepcopy(source)
        compiled = Scene.from_dict(source)
        compiled.document["root"]["children"][0]["height"] = 4
        self.assertEqual(inspect_modeling(compiled)["features"][0]["point"], [0, 2, 0])
        self.assertEqual(source, original)


class ModelingRelationTests(unittest.TestCase):
    def test_coincident_candidate_moves_only_the_selected_distinct_part(self):
        scene = constraint(assembly(), "coincident", tolerance=.001)
        scene["root"]["children"][1]["center"] = [.3, 2, -.2]
        relation = result(scene)
        self.assertEqual(relation["status"], "fail")
        np.testing.assert_allclose(relation["evidence"]["translation_b_to_a"], [-.3, 0, .2])
        self.assertTrue(relation["evidence"]["translation_candidate_requires_recheck"])
        before = copy.deepcopy(scene)
        edited = apply_transaction(scene, {"expected_revision": scene_revision(scene),
            "operations": [{"op": "translate", "part": "b", "space": "world",
                             "delta": relation["evidence"]["translation_b_to_a"]}],
            "require_constraints": True})
        self.assertEqual(edited["analysis"]["status"], "pass")
        self.assertEqual(edited["scene"]["root"]["children"][0], before["root"]["children"][0])
        self.assertEqual(edited["scene"]["modeling"], before["modeling"])
        self.assertEqual(scene, before)

    def test_same_part_features_do_not_offer_a_translation_that_moves_both(self):
        scene = constraint(assembly(), "coincident", tolerance=.01)
        scene["modeling"]["features"][1]["part"] = "a"
        relation = result(scene)
        self.assertEqual(relation["status"], "fail")
        self.assertNotIn("translation_b_to_a", relation["evidence"])

    def test_nested_part_features_do_not_offer_a_translation_that_moves_both(self):
        scene = declared(assembly(), a=(1, 0, 0), b=(0, 0, 0))
        scene["assembly"]["parts"].append({"id": "whole", "path": "/root"})
        scene["modeling"]["features"][1]["part"] = "whole"
        relation = result(constraint(scene, "coincident", tolerance=.01))
        self.assertEqual(relation["status"], "fail")
        self.assertNotIn("translation_b_to_a", relation["evidence"])

    def test_distance_is_between_datum_points_and_preserves_a_boundary_unknown(self):
        scene = declared(assembly(), b=(3, 4, 0))
        self.assertEqual(result(constraint(scene, "distance", minimum=4.9, maximum=5.1))["status"], "pass")
        self.assertEqual(result(constraint(scene, "distance", minimum=6, maximum=7))["status"], "fail")
        boundary = result(constraint(scene, "distance", minimum=0, maximum=5))
        self.assertEqual(boundary["status"], "unknown")
        self.assertEqual(boundary["reason"], "numerical_boundary")
        self.assertFalse(boundary["evidence"]["solid_clearance_proven"])

    def test_direction_modes_distinguish_same_opposed_and_undirected(self):
        scene = assembly()
        for mode, expected in (("same", "fail"), ("opposed", "pass"), ("undirected", "pass")):
            with self.subTest(mode=mode):
                self.assertEqual(result(constraint(scene, "aligned", mode=mode,
                                                   angle_tolerance_degrees=.01))["status"], expected)

    def test_coaxial_checks_both_anchor_to_other_axis_distances(self):
        scene = declared(assembly(), b=(0, 10, 0), da=(0, 1, 0), db=(.1, 1, 0))
        constraint(scene, "coaxial", tolerance=.1, angle_tolerance_degrees=10)
        relation = result(scene)
        self.assertEqual(relation["status"], "fail")
        self.assertAlmostEqual(relation["evidence"]["b_to_a_axis_distance"], 0)
        self.assertGreater(relation["evidence"]["a_to_b_axis_distance"], .9)
        self.assertLess(relation["evidence"]["angle_degrees"], 10)
        scene["modeling"]["constraints"][0].update(a="b.end", b="a.end")
        self.assertEqual(result(scene)["status"], "fail")

    def test_coaxial_accepts_opposed_axes_without_claiming_engagement(self):
        scene = declared(assembly(), b=(0, 100, 0), da=(0, 1, 0), db=(0, -1, 0))
        relation = result(constraint(scene, "coaxial", tolerance=.001, angle_tolerance_degrees=.01))
        self.assertEqual(relation["status"], "pass")
        self.assertFalse(relation["evidence"]["physical_fit_proven"])
        self.assertIn("no engagement", relation["evidence"]["measurement_scope"])

    def test_missing_direction_and_normal_only_axis_do_not_invent_axes(self):
        scene = declared(assembly(), da=(0, 1, 0))
        self.assertEqual(result(constraint(scene, "aligned", mode="same", angle_tolerance_degrees=1))["reason"], "missing_direction")
        scene["modeling"]["features"][1].update(direction=[0, 1, 0], direction_kind="normal")
        self.assertEqual(result(constraint(scene, "coaxial", tolerance=.01, angle_tolerance_degrees=1))["reason"], "missing_axis")

    def test_equal_radius_measures_geometry_and_declared_datums_cannot_fake_it(self):
        scene = constraint(assembly(), "equal_radius", tolerance=.01)
        self.assertEqual(result(scene)["status"], "pass")
        scene["root"]["children"][1]["radius"] = .6
        self.assertEqual(result(scene)["status"], "fail")
        declared(scene)
        self.assertEqual(result(scene)["status"], "unknown")

    def test_combined_analysis_cannot_hide_a_failed_or_unknown_spatial_relation(self):
        scene = constraint(assembly(), "equal_radius", tolerance=.01)
        scene["assembly"]["constraints"] = [{"id": "contact", "type": "contact", "a": "a", "b": "b"}]
        combined = analyze_document(scene)
        self.assertEqual(combined["modeling"]["status"], "pass")
        self.assertEqual(combined["status"], "unknown")
        with self.assertRaises(AgentError) as rejected:
            apply_transaction(scene, {"expected_revision": scene_revision(scene),
                "operations": [{"op": "translate", "part": "a", "delta": [0, 0, 0]}],
                "require_constraints": True})
        self.assertEqual(rejected.exception.code, "constraint_gate")

    def test_bad_candidate_and_stale_revision_reject_without_mutating_scene(self):
        scene = constraint(assembly(), "coincident", tolerance=.001)
        before = copy.deepcopy(scene)
        for revision, expected in ((scene_revision(scene), "constraint_gate"), ("stale", "stale_revision")):
            with self.subTest(revision=revision), self.assertRaises(AgentError) as failure:
                apply_transaction(scene, {"expected_revision": revision,
                    "operations": [{"op": "translate", "part": "b", "delta": [.1, 0, 0]}],
                    "require_constraints": True})
            self.assertEqual(failure.exception.code, expected)
        self.assertEqual(scene, before)


class ModelingValidationTests(unittest.TestCase):
    def test_absent_constraints_are_unconstrained_and_all_results_are_finite_json(self):
        for scene in ({"root": {"type": "sphere"}}, assembly(), constraint(assembly(), "coincident", tolerance=.001)):
            json.dumps(inspect_modeling(scene), allow_nan=False)
            json.dumps(analyze_modeling(scene), allow_nan=False)
        self.assertEqual(analyze_modeling(assembly())["status"], "unconstrained")

    def test_unknown_keys_bad_feature_types_invalid_directions_and_missing_parts_reject(self):
        mutations = [
            {"type": []}, {"type": "fake"}, {"part": "missing"}, {"side": True}, {"side": 0},
            {"radius": 5}, {"side": 1.0}, {"id": ""},
        ]
        for changes in mutations:
            scene = assembly()
            scene["modeling"]["features"][0].update(changes)
            with self.subTest(changes=changes), self.assertRaises(SceneError):
                inspect_modeling(scene)
        for changes in ({"point": [True, 0, 0]}, {"point": [0, 0]}, {"direction": [0, 0, 0]},
                        {"direction_kind": "normal"}, {"direction": [1, 0, 0], "direction_kind": "bad"},
                        {"radius": 1}):
            scene = declared(assembly())
            scene["modeling"]["features"][0].update(changes)
            with self.subTest(changes=changes), self.assertRaises(SceneError):
                inspect_modeling(scene)

    def test_constraint_fields_types_ranges_and_references_are_strict(self):
        changes = [{"type": []}, {"type": "fit"}, {"tolerance": True}, {"tolerance": -1},
                   {"tolerance": 1e10}, {"a": "missing"}, {"a": "b.end"}, {"unexpected": 0}]
        for change in changes:
            scene = constraint(assembly(), "coincident", tolerance=.001)
            scene["modeling"]["constraints"][0].update(change)
            with self.subTest(change=change), self.assertRaises(SceneError):
                analyze_modeling(scene)
        for kind, parameters in (("distance", {"minimum": 2, "maximum": 1}),
                                  ("aligned", {"mode": "same", "angle_tolerance_degrees": 181}),
                                  ("aligned", {"mode": "bad", "angle_tolerance_degrees": 1}),
                                  ("coincident", {})):
            with self.subTest(kind=kind, parameters=parameters), self.assertRaises(SceneError):
                analyze_modeling(constraint(assembly(), kind, **parameters))

    def test_duplicate_ids_and_feature_constraint_budgets_reject(self):
        scene = assembly()
        scene["modeling"]["features"].append(copy.deepcopy(scene["modeling"]["features"][0]))
        with self.assertRaises(SceneError):
            inspect_modeling(scene)
        scene = constraint(assembly(), "coincident", tolerance=.001)
        scene["modeling"]["constraints"].append(copy.deepcopy(scene["modeling"]["constraints"][0]))
        with self.assertRaises(SceneError):
            inspect_modeling(scene)
        for limit in ("MAX_FEATURES", "MAX_CONSTRAINTS"):
            with self.subTest(limit=limit), patch("forge_core.modeling." + limit, 0), self.assertRaises(SceneError):
                inspect_modeling(constraint(assembly(), "coincident", tolerance=.001))

    def test_binding_budget_exhaustion_remains_unknown_with_finite_json(self):
        with patch("forge_core.modeling.MAX_BINDING_STEPS", 0):
            report = analyze_modeling(constraint(assembly(), "coincident", tolerance=.01))
        self.assertEqual(report["status"], "unknown")
        self.assertEqual(report["features"][0]["reason"], "binding_budget")
        self.assertEqual(report["work"]["binding_steps"], 0)
        json.dumps(report, allow_nan=False)

    def test_extreme_world_transform_does_not_produce_a_false_finite_feature(self):
        scene = assembly()
        scene["root"]["scale"] = 1e9
        scene["root"]["children"][0]["scale"] = 1e9
        feature = inspect_modeling(scene)["features"][0]
        self.assertEqual(feature["status"], "unknown")
        self.assertEqual(feature["reason"], "unsupported_transform")
        json.dumps(feature, allow_nan=False)

    def test_geometry_type_mismatch_is_unknown_not_silently_reinterpreted(self):
        scene = assembly({"type": "sphere"})
        feature = inspect_modeling(scene)["features"][0]
        self.assertEqual(feature["status"], "unknown")
        self.assertEqual(feature["reason"], "primitive_type_mismatch")


if __name__ == "__main__":
    unittest.main()
