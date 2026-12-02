"""Regression evidence for the actual Tide Engine service-access geometry."""
from __future__ import annotations

import copy
import json
import math
from pathlib import Path
import unittest

import numpy as np

from forge_core import Scene
from forge_core.access import part_box_geometry
from forge_core.agent import (AgentError, analyze_document, apply_transaction,
                              scene_revision)
from forge_core.showcase_access import build_access_scene
from forge_core.spatial import MAX_PARTS


ROOT = Path(__file__).resolve().parents[1]


def nodes(document):
    return {node["name"]: node for node in document["root"]["children"]}


def bounds(node):
    center, size = np.asarray(node["center"]), np.asarray(node["size"])
    return center - size / 2, center + size / 2


class ShowcaseAccessTests(unittest.TestCase):
    def assertDocumentMatches(self, actual, expected, path="/"):
        """Compare fixture structure exactly, allowing only float roundoff.

        NumPy's three-vector norm can differ in its final bits across CPU/BLAS
        builds. This allowance applies only to generated fixture comparisons;
        it does not change any scene or geometric acceptance tolerance.
        """
        self.assertIs(type(actual), type(expected), path)
        if isinstance(expected, dict):
            self.assertEqual(actual.keys(), expected.keys(), path)
            for key in expected:
                self.assertDocumentMatches(actual[key], expected[key], path + str(key) + "/")
        elif isinstance(expected, list):
            self.assertEqual(len(actual), len(expected), path)
            for index, (a, b) in enumerate(zip(actual, expected)):
                self.assertDocumentMatches(a, b, path + str(index) + "/")
        elif isinstance(expected, float):
            self.assertTrue(math.isfinite(actual) and math.isfinite(expected) and
                            math.isclose(actual, expected, rel_tol=1e-14, abs_tol=1e-14),
                            f"{path}: {actual!r} != {expected!r} beyond float roundoff")
        else:
            self.assertEqual(actual, expected, path)

    def test_fixture_comparison_accepts_only_numeric_roundoff(self):
        original = {"lengths": [3.12551214108433, 1.0]}
        other_cpu = {"lengths": [3.125512141084326, math.nextafter(1.0, math.inf)]}
        self.assertDocumentMatches(other_cpu, original)
        drifted = copy.deepcopy(original)
        drifted["lengths"][0] += 1e-7
        with self.assertRaises(AssertionError):
            self.assertDocumentMatches(drifted, original)

    def test_fixture_comparison_keeps_structure_and_nonfloat_values_exact(self):
        original = {"version": 1, "values": [1.0], "name": "a", "enabled": True}
        changed_documents = [
            {**original, "version": True}, {**original, "version": 1.0},
            {**original, "version": 2}, {**original, "values": [1]},
            {**original, "values": []}, {**original, "values": [float("nan")]},
            {**original, "name": "b"}, {**original, "enabled": 1},
            {**original, "extra": None}, {key: value for key, value in original.items() if key != "name"},
        ]
        for changed in changed_documents:
            with self.subTest(changed=changed), self.assertRaises(AssertionError):
                self.assertDocumentMatches(changed, original)

    def test_checked_in_documents_match_the_shared_builder_and_are_fresh(self):
        for variant in ("legacy", "repaired"):
            with self.subTest(variant=variant):
                expected = build_access_scene(variant)
                published = json.loads((ROOT / "examples" / f"tide_access_{variant}.json").read_text())
                self.assertDocumentMatches(published, expected)
                changed = build_access_scene(variant)
                changed["materials"][0]["color"][0] = 0
                changed["root"]["children"][0]["name"] = "changed"
                changed["access"]["routes"][0]["stations"][0]["point"][0] += 1
                self.assertEqual(build_access_scene(variant), expected)

    def test_every_repaired_part_has_one_exact_box_for_blender_parity(self):
        document = build_access_scene()
        children = document["root"]["children"]
        parts = document["assembly"]["parts"]
        self.assertEqual(len(parts), len(children))
        self.assertEqual(len(parts), len({part["id"] for part in parts}))
        self.assertLessEqual(len(parts), MAX_PARTS)
        self.assertEqual(Scene.from_dict(document).primitive_work, len(parts))
        for i, (part, node) in enumerate(zip(parts, children)):
            with self.subTest(part=part["id"]):
                self.assertEqual(part["path"], f"/root/children/{i}")
                self.assertEqual(node["name"], part["id"])
                self.assertEqual(node["type"], "box")
                self.assertNotIn("legacy_proxy", node)
                geometry = part_box_geometry(document, part["id"])
                self.assertTrue(geometry["exact"])
                self.assertEqual(len(geometry["boxes"]), 1)
                self.assertEqual(len(geometry["boxes"][0]["vertices"]), 8)
        self.assertEqual({m["showcase_key"] for m in document["materials"]},
                         {"dark_metal", "bronze", "warm_light"})

    def test_bridge_footprints_and_top_heights_preserve_original_destinations(self):
        document = build_access_scene()
        geometry = nodes(document)
        lower, upper = bounds(geometry["lower_deck"])
        np.testing.assert_allclose(lower, [-4.65, -2.225, 2.0825], atol=1e-12)
        np.testing.assert_allclose(upper, [2.7, -1.775, 2.1175], atol=1e-12)
        lower, upper = bounds(geometry["upper_deck"])
        np.testing.assert_allclose(lower, [2.8, -.98, 4.2625], atol=1e-12)
        np.testing.assert_allclose(upper, [7.3, -.50, 4.2975], atol=1e-12)
        self.assertIn("Continuous box decks", document["showcase_access"]["design"]["deck_change"])

    def test_two_flights_span_the_actual_deck_tops_with_uniform_risers(self):
        document = build_access_scene()
        geometry = nodes(document)
        treads = [geometry[f"tread_{i:02}"] for i in range(1, 37)]
        tops = np.array([node["center"][2] + node["size"][2] / 2 for node in treads])
        expected_rise = (4.2975 - 2.1175) / 36
        np.testing.assert_allclose(np.diff(np.r_[2.1175, tops]), expected_rise, atol=1e-12)
        self.assertAlmostEqual(tops[17], 3.2075)
        self.assertAlmostEqual(tops[-1], 4.2975)
        np.testing.assert_allclose(np.diff([n["center"][0] for n in treads[:18]]), .10, atol=1e-12)
        np.testing.assert_allclose(np.diff([n["center"][0] for n in treads[18:]]), -.10, atol=1e-12)
        np.testing.assert_allclose([n["center"][1] for n in treads[:18]], -2.)
        np.testing.assert_allclose([n["center"][1] for n in treads[18:]], -1.35)
        for node in treads:
            np.testing.assert_allclose(node["size"], [.10, .48, .045])
        route = document["access"]["routes"][0]
        self.assertLess(expected_rise, route["max_rise"])
        self.assertLess(route["min_going"], .10)
        self.assertAlmostEqual(expected_rise * 3, .18166666666666667)

    def test_landing_posts_reach_the_known_foundation_and_deck_undersides(self):
        document = build_access_scene()
        geometry = nodes(document)
        supports = [p for p in document["assembly"]["parts"] if p["role"] == "landing_support"]
        self.assertEqual(len(supports), 12)
        for part in supports:
            with self.subTest(part=part["id"]):
                node = geometry[part["id"]]
                lower, upper = bounds(node)
                landing = geometry[part["id"].rsplit("_support_", 1)[0]]
                landing_min, landing_max = bounds(landing)
                self.assertAlmostEqual(lower[2], .55)
                self.assertAlmostEqual(upper[2], landing_min[2])
                self.assertTrue(np.all(lower[:2] >= landing_min[:2]))
                self.assertTrue(np.all(upper[:2] <= landing_max[:2]))
                # Bounds of the original 15.8 x 5.1 foundation centered at (1, 0).
                self.assertTrue(np.all(lower[:2] >= [-6.9, -2.55]))
                self.assertTrue(np.all(upper[:2] <= [8.9, 2.55]))

    def test_treads_and_posts_have_real_stringer_join_witnesses(self):
        document = build_access_scene()
        geometry = nodes(document)
        fields = {name: Scene.from_dict({"root": node, "materials": document["materials"]})
                  for name, node in geometry.items()}
        for first, direction, y in ((1, 1, -2.), (19, -1, -1.35)):
            for number in range(first, first + 18):
                tread_id = f"tread_{number:02}"
                tread = geometry[tread_id]
                top = tread["center"][2] + tread["size"][2] / 2
                for sign, side in ((-1, "front"), (1, "rear")):
                    stringer_id = f"flight_{first:02}_stringer_{side}"
                    witness = [tread["center"][0] + direction * .025, y + sign * .23, top - .045 + .005]
                    with self.subTest(tread=tread_id, side=side):
                        self.assertLess(fields[tread_id].sample([witness])[0], 0)
                        self.assertLess(fields[stringer_id].sample([witness])[0], 0)
                    post_id = f"flight_{first:02}_post_{side}_{number-first:02}"
                    if post_id in geometry:
                        witness = [tread["center"][0], y + sign * .24, top - .045 - .01]
                        with self.subTest(post=post_id):
                            self.assertLess(fields[post_id].sample([witness])[0], 0)
                            self.assertLess(fields[stringer_id].sample([witness])[0], 0)

    def test_repaired_route_passes_support_dimensions_and_every_other_part(self):
        document = build_access_scene()
        report = analyze_document(document)
        self.assertEqual(report["status"], "pass")
        self.assertEqual(report["summary"]["fail"], 0)
        self.assertEqual(report["summary"]["unknown"], 0)
        self.assertEqual(report["summary"]["total"], 223)
        self.assertEqual(report["warnings"], [])
        clearances = [r for r in report["results"] if r["type"] == "route_clearance"]
        self.assertEqual(len(clearances), 42)
        self.assertTrue(all(not r["evidence"]["blockers"] and not r["evidence"]["unresolved"] for r in clearances))
        for result in clearances:
            self.assertEqual(len(result["evidence"]["corridor"]["supports"]), 2)

    def test_legacy_keeps_original_treads_and_reports_real_limits(self):
        document = build_access_scene("legacy")
        geometry = nodes(document)
        a, b = np.array([2.7, -2., 2.1]), np.array([4.5, -.74, 4.28])
        for i in range(22):
            node = geometry[f"legacy_tread_{i+1:02}"]
            np.testing.assert_allclose(node["center"], a + (b - a) * (i + .5) / 22, atol=1e-12)
            np.testing.assert_allclose(node["size"], [.49, .125, .045])
            self.assertAlmostEqual(node["rotation"][2], np.degrees(np.arctan2(1.26, 1.8)) - 90)
        self.assertIn("original Blender scene", document["showcase_access"]["legacy_approximation"])
        self.assertIn("legacy_proxy", geometry["upper_deck_rail_front_0_high"])
        report = analyze_document(document)
        self.assertEqual(report["status"], "fail")
        excessive_rises = [r for r in report["results"] if r["type"] == "rise_and_going" and r["status"] == "fail"]
        self.assertEqual(len(excessive_rises), 21)
        for result in excessive_rises:
            self.assertAlmostEqual(result["evidence"]["rise"] * 3, 2.18 / 22 * 3)
        blockers = {b["part"] for r in report["results"] if r["type"] == "route_clearance"
                    for b in r["evidence"]["blockers"]}
        self.assertIn("upper_deck_rail_front_0_high", blockers)
        self.assertIn("upper_deck", blockers)
        self.assertGreater(report["summary"]["unknown"], 0)

    def test_closed_upper_rail_fails_gate_and_can_be_repaired_without_exemptions(self):
        document = build_access_scene()
        rail_id = "upper_deck_rail_front_0_high"
        rail = nodes(document)[rail_id]
        closed_values = {"center": [3.15, rail["center"][1], rail["center"][2]],
                         "size": [.70, .024, .024]}
        request = {"expected_revision": scene_revision(document), "require_constraints": True,
                   "operations": [{"op": "set", "part": rail_id, "values": closed_values}]}
        original = copy.deepcopy(document)
        with self.assertRaises(AgentError) as caught:
            apply_transaction(document, request)
        self.assertEqual(caught.exception.code, "constraint_gate")
        self.assertEqual(document, original)
        failed = caught.exception.details["analysis"]
        blocked = [r for r in failed["results"] if r["type"] == "route_clearance" and r["status"] == "fail"]
        self.assertTrue(any(rail_id in {b["part"] for b in r["evidence"]["blockers"]} for r in blocked))
        request["require_constraints"] = False
        closed = apply_transaction(document, request)["scene"]
        repair = {"expected_revision": scene_revision(closed), "require_constraints": True,
                  "operations": [{"op": "set", "part": rail_id,
                                  "values": {"center": rail["center"], "size": rail["size"]}}]}
        result = apply_transaction(closed, repair)
        self.assertTrue(result["applied"])
        self.assertEqual(result["analysis"]["status"], "pass")
        self.assertEqual(result["scene"], original)


if __name__ == "__main__":
    unittest.main()
