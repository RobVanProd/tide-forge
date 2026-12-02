"""Independent assembly geometry cases, including checks that must stay unknown."""

import copy
import json
import math
import unittest
from unittest.mock import patch

import numpy as np

from forge_core import Scene, SceneError
from forge_core import spatial
from forge_core.spatial import analyze_scene, inspect_scene


def pair(a, b, kind="non_overlap", **settings):
    return {"version": 1, "bounds": [[-10, -10, -10], [10, 10, 10]],
            "root": {"type": "union", "children": [a, b]},
            "assembly": {"parts": [{"id": "a", "path": "/root/children/0"},
                                   {"id": "b", "path": "/root/children/1"}],
                         "constraints": [{"id": "relation", "a": "a", "b": "b", "type": kind, **settings}]}}


def box(center=(0, 0, 0), size=(2, 2, 2), **kwargs):
    return {"type": "box", "center": list(center), "size": list(size), **kwargs}


def result(document, **kwargs):
    return analyze_scene(document, **kwargs)["results"][0]


class ExactAssemblyTests(unittest.TestCase):
    def test_adjacent_face_touch_passes_contact_and_non_overlap(self):
        for kind in ("contact", "non_overlap"):
            report = result(pair(box(), box((2, 0, 0)), kind))
            self.assertEqual(report["status"], "pass")
            self.assertEqual(report["method"], "exact_axis_aligned_boxes")
            self.assertEqual(report["evidence"]["signed_gap"], 0)
            if kind == "contact":
                self.assertEqual(report["evidence"]["contact_kind"], "face")
                self.assertFalse(report["evidence"]["support_proven"])

    def test_edge_and_point_contact_are_named_and_never_prove_support(self):
        for center, expected in (((2, 2, 0), "edge"), ((2, 2, 2), "point")):
            report = result(pair(box(), box(center), "contact"))
            self.assertEqual(report["status"], "pass")
            self.assertEqual(report["evidence"]["contact_kind"], expected)
            self.assertFalse(report["evidence"]["support_proven"])

    def test_shifted_step_creates_both_overlap_and_gap(self):
        # The shared boundary of .30-long treads should be at y=.15.
        a = box((0, 0, .09), (1, .3, .18))
        b = box((0, .18, .18), (1, .3, .36))
        c = box((0, .60, .27), (1, .3, .54))
        collision = result(pair(a, b))
        disconnection = result(pair(b, c, "contact"))
        self.assertEqual(collision["status"], "fail")
        self.assertEqual(disconnection["status"], "fail")
        self.assertAlmostEqual(collision["evidence"]["signed_gap"], -.12)
        self.assertAlmostEqual(disconnection["evidence"]["signed_gap"], .12)

    def test_containment_reports_separating_translation_not_intersection_width(self):
        report = result(pair(box(size=(4, 4, 4)), box(size=(1, 1, 1))))
        self.assertEqual(report["status"], "fail")
        self.assertEqual(report["evidence"]["axis_overlap"], [1, 1, 1])
        self.assertEqual(report["evidence"]["signed_gap"], -2.5)
        self.assertEqual(report["evidence"]["translation_b_to_touch"], [2.5, 0, 0])
        self.assertEqual(report["evidence"]["witness"], [0, 0, 0])
        repaired = pair(box(size=(4, 4, 4)), box((2.5, 0, 0), size=(1, 1, 1)), "contact")
        self.assertEqual(result(repaired)["status"], "pass")

    def test_euclidean_clearance_uses_all_separated_axes(self):
        report = result(pair(box(), box((5, 6, 0)), "clearance", minimum=5))
        self.assertEqual(report["status"], "pass")
        self.assertEqual(report["evidence"]["signed_gap"], 5)
        self.assertEqual(result(pair(box(), box((5, 6, 0)), "clearance", minimum=5.001))["status"], "fail")

    def test_non_overlap_tolerance_is_explicit(self):
        document = pair(box(), box((1.99, 0, 0)), tolerance=.011)
        self.assertEqual(result(document)["status"], "pass")
        document["assembly"]["constraints"][0]["tolerance"] = .009
        self.assertEqual(result(document)["status"], "fail")

    def test_nested_nonuniform_parent_transforms_use_world_units(self):
        document = pair(box(), box((2, 0, 0)), "contact")
        document["root"].update(rotation=[0, 0, 90], scale=[2, 3, 4], translate=[4, 5, 6])
        parts = inspect_scene(document)["parts"]
        np.testing.assert_allclose(parts[0]["bounds"], [[1, 3, 2], [7, 7, 10]], atol=1e-12)
        np.testing.assert_allclose(parts[1]["bounds"], [[1, 7, 2], [7, 11, 10]], atol=1e-12)
        self.assertTrue(all(p["exact_box"] for p in parts))
        self.assertEqual(result(document)["status"], "pass")

    def test_arbitrary_rotation_is_never_mislabeled_an_exact_box(self):
        document = pair(box(rotation=[0, 0, 45]), box((4, 0, 0)))
        part = inspect_scene(document)["parts"][0]
        self.assertFalse(part["exact_box"])
        np.testing.assert_allclose(part["bounds"], [[-math.sqrt(2), -math.sqrt(2), -1],
                                                  [math.sqrt(2), math.sqrt(2), 1]])

    def test_huge_equivalent_right_angle_agrees_with_compiled_field(self):
        # Large raw angles previously accumulated trig error before sampling.
        node = box(size=(2, 4, 6), rotation=[0, 0, 999_999_810])
        document = {"root": node, "assembly": {"parts": [{"id": "rotated", "path": "/root"}]}}
        part = inspect_scene(document)["parts"][0]
        self.assertTrue(part["exact_box"])
        np.testing.assert_array_equal(part["bounds"], [[-2, -1, -3], [2, 1, 3]])
        field = Scene.from_dict(document)
        np.testing.assert_array_equal(field.sample([[2, 0, 0], [0, 1, 0], [0, 0, 3]]), [0, 0, 0])

    def test_reference_part_is_a_whole_placed_instance(self):
        document = pair({"type": "instance", "ref": "unit", "center": [1, 2, 3]}, box((3, 2, 3)), "contact")
        document["objects"] = {"unit": box()}
        self.assertEqual(result(document)["status"], "pass")
        np.testing.assert_allclose(inspect_scene(document)["parts"][0]["bounds"], [[0, 1, 2], [2, 3, 4]])


class ConservativeAssemblyTests(unittest.TestCase):
    def test_generic_overlap_has_reproducible_interior_witness(self):
        document = pair({"type": "sphere"}, {"type": "sphere", "center": [1, 0, 0]})
        report = result(document)
        self.assertEqual(report["status"], "fail")
        self.assertEqual(report["method"], "deterministic_field_witness")
        witness = report["evidence"]["witness"]
        for node in document["root"]["children"]:
            self.assertLess(Scene.from_dict({"root": node}).sample([witness])[0], 0)
        self.assertLessEqual(report["evidence"]["separating_translation_lower_bound"], 1)
        self.assertEqual(report, result(document))

    def test_overlapping_aabbs_without_actual_overlap_stay_unknown(self):
        # Centers are sqrt(1.8²+1.8²)>2 apart, but enclosing boxes overlap.
        document = pair({"type": "sphere"}, {"type": "sphere", "center": [1.8, 1.8, 0]})
        report = result(document)
        self.assertEqual(report["status"], "unknown")
        self.assertNotIn("witness", report["evidence"])

    def test_aabb_proof_can_certify_non_overlap_and_minimum_clearance(self):
        nodes = ({"type": "sphere"}, {"type": "sphere", "center": [3, 0, 0]})
        for kind, parameters in (("non_overlap", {}), ("clearance", {"minimum": 1})):
            report = result(pair(*nodes, kind, **parameters))
            self.assertEqual(report["status"], "pass")
            self.assertEqual(report["method"], "conservative_bounds")
        self.assertEqual(result(pair(*nodes, "contact", tolerance=.1))["status"], "fail")

    def test_thin_collision_missed_by_grid_is_not_a_false_pass(self):
        little = {"type": "sphere", "radius": .005, "center": [.173, .271, .391]}
        def shape(centers):
            return {"type": "union", "children": [little] + [
                {"type": "sphere", "radius": .1, "center": center} for center in centers]}
        a = shape([[-4, -4, 0], [4, 4, 0]])
        b = shape([[-4, 4, 0], [4, -4, 0]])
        report = result(pair(a, b), resolution=8)
        self.assertEqual(report["status"], "unknown")
        self.assertNotIn("witness", report["evidence"])
        for node in (a, b):
            self.assertLess(Scene.from_dict({"root": node}).sample([little["center"]])[0], 0)

    def test_hollow_csg_part_does_not_report_cutter_as_a_collision(self):
        shell = {"type": "difference", "children": [
            {"type": "sphere", "radius": 2}, {"type": "sphere", "radius": 1.2}]}
        document = pair(shell, {"type": "sphere", "radius": .5})
        self.assertEqual(result(document)["status"], "unknown")
        del document["assembly"]
        report = analyze_scene(document)
        self.assertEqual(report["status"], "unconstrained")
        self.assertEqual(report["summary"]["total"], 0)

    def test_smooth_union_bounds_account_for_conservative_field_scaling(self):
        stretched = {"type": "sphere", "scale": [100, 1, 1]}
        smooth = {"type": "smooth_union", "radius": 4, "children": [stretched, stretched]}
        document = {"root": smooth, "assembly": {"parts": [{"id": "blend", "path": "/root"}]}}
        part = inspect_scene(document)["parts"][0]
        np.testing.assert_allclose(part["bounds"], [[-200, -2, -2], [200, 2, 2]])
        # Merely padding the zero-surface AABB by radius/4 would miss this point.
        self.assertLess(Scene.from_dict(document).sample([[150, 0, 0]])[0], 0)

    def test_array_negative_step_and_centering_bounds(self):
        document = {"root": {"type": "array", "count": [3, 1, 1], "step": [-3, 0, 0],
            "centered": True, "rotation": [0, 0, 90], "child": box(size=(2, 4, 6))},
            "assembly": {"parts": [{"id": "array", "path": "/root"}]}}
        part = inspect_scene(document)["parts"][0]
        np.testing.assert_allclose(part["bounds"], [[-2, -4, -3], [2, 4, 3]])
        self.assertFalse(part["exact_box"])

    def test_bounded_intersection_with_plane_keeps_finite_enclosure(self):
        node = {"type": "intersection", "children": [box(), {"type": "plane", "normal": [0, 0, 1]}]}
        document = pair(node, box((4, 0, 0)))
        self.assertEqual(inspect_scene(document)["parts"][0]["bounds_kind"], "finite")
        self.assertEqual(result(document)["status"], "pass")

    def test_unbounded_parts_and_budget_exhaustion_remain_unknown(self):
        planes = pair({"type": "plane"}, {"type": "plane", "normal": [0, 0, 1]})
        self.assertEqual(result(planes)["status"], "unknown")
        spheres = pair({"type": "sphere"}, {"type": "sphere", "center": [1, 0, 0]})
        with patch.object(spatial, "MAX_SAMPLE_WORK", 1):
            report = result(spheres)
        self.assertEqual(report["status"], "unknown")
        self.assertEqual(report["method"], "budget_limit")

    def test_empty_intersection_is_explicit_and_never_certifies_contact(self):
        empty = {"type": "intersection", "children": [box(), box((5, 0, 0))]}
        document = pair(empty, box(), "contact")
        self.assertEqual(inspect_scene(document)["parts"][0]["bounds_kind"], "empty")
        self.assertEqual(result(document)["status"], "unknown")


class AssemblyMetadataTests(unittest.TestCase):
    def test_bad_ids_paths_relations_and_unknown_keys_are_rejected(self):
        valid = pair(box(), box((2, 0, 0)))
        cases = []
        doc = copy.deepcopy(valid); doc["assembly"]["parts"][1]["id"] = "a"; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["constraints"][0]["b"] = "a"; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["constraints"][0]["b"] = "missing"; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["parts"][0]["path"] = "/objects/a"; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["parts"][0]["path"] = "/root/children/01"; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["parts"][0]["path"] = "/root/children/20"; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["parts"][0]["typo"] = True; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["constraints"].append(doc["assembly"]["constraints"][0]); cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["constraints"][0]["tolerance"] = True; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["constraints"][0]["tolerance"] = -.01; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["constraints"][0]["minimum"] = 1; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["constraints"][0]["tolerance"] = 10 ** 400; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["parts"][1]["path"] = "/root/children/0"; cases.append(doc)
        doc = copy.deepcopy(valid); doc["assembly"]["parts"][0]["path"] = "/root/children/" + "9" * 5000; cases.append(doc)
        for document in cases:
            with self.subTest(assembly=document["assembly"]), self.assertRaises(SceneError):
                inspect_scene(document)

    def test_cannot_name_a_cut_operand_or_an_array_prototype_as_a_placed_part(self):
        for root, path in (
            ({"type": "difference", "children": [box(), {"type": "sphere"}]}, "/root/children/1"),
            ({"type": "intersection", "children": [box(), {"type": "sphere"}]}, "/root/children/0"),
            ({"type": "array", "child": box()}, "/root/child"),
        ):
            with self.subTest(root=root), self.assertRaises(SceneError):
                inspect_scene({"root": root, "assembly": {"parts": [{"id": "x", "path": path}]}})

    def test_reports_are_json_finite_and_dont_mutate_scene(self):
        document = pair(box(), {"type": "sphere", "center": [1, 0, 0]})
        before = copy.deepcopy(document)
        scene = Scene.from_dict(document)
        report = analyze_scene(scene)
        json.dumps(report, allow_nan=False)
        self.assertEqual(document, before)
        self.assertEqual(scene.document, before)

    def test_public_document_mutation_is_recompiled_at_inspection_boundary(self):
        scene = Scene.from_dict(pair(box(), box((2, 0, 0)), "contact"))
        scene.document["root"]["children"][1]["center"][0] = 3
        self.assertEqual(analyze_scene(scene)["status"], "fail")
        self.assertEqual(inspect_scene(scene)["parts"][1]["bounds"], [[2, -1, -1], [4, 1, 1]])

    def test_no_declared_checks_never_means_geometry_was_proven_clean(self):
        document = pair(box(), box())
        document["assembly"]["constraints"] = []
        self.assertEqual(analyze_scene(document)["status"], "unconstrained")


if __name__ == "__main__":
    unittest.main()
