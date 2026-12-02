"""Walking geometry regressions independent of the Tide Engine showcase."""

import copy
import itertools
import math
import unittest
from unittest.mock import patch

import numpy as np

from forge_core import Scene, SceneError
from forge_core import access
from forge_core.access import analyze_access, access_corridors, inspect_access, part_box_geometry


def box(center=(0, 0, -.05), size=(4, 1, .1), **settings):
    return {"type": "box", "center": list(center), "size": list(size), **settings}


def route_scene(nodes=None, stations=None, **limits):
    nodes = dict(nodes or {"floor": box()})
    if len(nodes) == 1:
        nodes["distant_marker"] = box((0, 20, 0), (.1, .1, .1))
    stations = stations or [("floor", [-1, 0, 0]), ("floor", [1, 0, 0])]
    return {"root": {"type": "union", "children": list(nodes.values())},
            "assembly": {"parts": [{"id": name, "path": f"/root/children/{i}"}
                                   for i, name in enumerate(nodes)]},
            "access": {"routes": [{"id": "walk", "clear_width": .3, "headroom": .7,
                                    "max_rise": .2, "min_going": .1, "tolerance": 1e-6,
                                    "stations": [{"part": name, "point": p} for name, p in stations],
                                    **limits}]}}


def result(document, suffix):
    return next(r for r in analyze_access(document)["results"] if r["id"] == "walk/" + suffix)


class SupportGeometryTests(unittest.TestCase):
    def test_flat_route_checks_actual_footprints_and_full_strip(self):
        report = analyze_access(route_scene())
        self.assertEqual(report["status"], "pass")
        self.assertEqual(report["summary"], {"total": 5, "pass": 5, "fail": 0, "unknown": 0})
        self.assertEqual(result(route_scene(), "segment/0/support")["evidence"]["uncovered_area"], 0)

    def test_station_center_on_surface_does_not_prove_foot_support(self):
        scene = route_scene({"floor": box(size=(4, .2, .1))})
        r = result(scene, "station/0")
        self.assertEqual(r["status"], "fail")
        self.assertAlmostEqual(r["evidence"]["footprint_margin"], -.05)

    def test_wrong_declared_height_is_not_used_as_actual_floor(self):
        scene = route_scene(stations=[("floor", [-1, 0, 10]), ("floor", [1, 0, 10])])
        self.assertEqual(result(scene, "station/0")["status"], "fail")
        self.assertEqual(access_corridors(scene)[0]["start"][2], 0)

    def test_gap_between_supported_endpoints_is_detected_without_sampling(self):
        scene = route_scene({"a": box((-.55, 0, -.05), (.9, .5, .1)),
                             "b": box((.55, 0, -.05), (.9, .5, .1))},
                            [("a", [-.5, 0, 0]), ("b", [.5, 0, 0])])
        self.assertEqual(result(scene, "station/0")["status"], "pass")
        self.assertEqual(result(scene, "station/1")["status"], "pass")
        r = result(scene, "segment/0/support")
        self.assertEqual(r["status"], "fail")
        self.assertAlmostEqual(r["evidence"]["uncovered_area"], .06)

    def test_point_touching_boxes_cannot_support_a_full_width_crossing(self):
        scene = route_scene({"a": box((-.5, -.25, -.05), (1, .5, .1)),
                             "b": box((.5, .25, -.05), (1, .5, .1))},
                            [("a", [-.5, -.25, 0]), ("b", [.5, .25, 0])])
        self.assertEqual(result(scene, "station/0")["status"], "pass")
        self.assertEqual(result(scene, "station/1")["status"], "pass")
        self.assertEqual(result(scene, "segment/0/support")["status"], "fail")

    def test_far_world_position_does_not_hide_a_measurable_support_gap(self):
        x, gap = 1e8, 1e-5
        scene = route_scene({"a": box((x-.5, 0, -.05), (1-gap, 1, .1)),
                             "b": box((x+.5, 0, -.05), (1-gap, 1, .1))},
                            [("a", [x-.5, 0, 0]), ("b", [x+.5, 0, 0])])
        r = result(scene, "segment/0/support")
        self.assertEqual(r["status"], "fail")
        self.assertGreater(r["evidence"]["uncovered_area"], 2e-6)

    def test_adjacent_treads_use_actual_top_rise(self):
        scene = route_scene({"a": box((-.5, 0, -.05), (1, .5, .1)),
                             "b": box((.5, 0, .25), (1, .5, .1))},
                            [("a", [-.5, 0, 0]), ("b", [.5, 0, .3])])
        r = result(scene, "segment/0/step")
        self.assertEqual(r["status"], "fail")
        self.assertAlmostEqual(r["evidence"]["rise"], .3)
        scene["access"]["routes"][0]["max_rise"] = .31
        self.assertEqual(analyze_access(scene)["status"], "pass")

    def test_short_going_cannot_be_hidden_by_overlapping_surface_bounds(self):
        scene = route_scene({"a": box(), "b": box((0, 0, .05))},
                            [("a", [-.1, 0, 0]), ("b", [.1, 0, .1])], min_going=.3)
        self.assertEqual(result(scene, "segment/0/step")["status"], "fail")

    def test_landing_turn_requires_room_for_intermediate_foot_orientations(self):
        # The .30 x .10 rectangles fit at both headings; a 45 degree turn does not.
        scene = route_scene({"floor": box(size=(.31, .31, .1))},
                            [("floor", [-.05, 0, 0]), ("floor", [0, 0, 0]),
                             ("floor", [0, .05, 0])])
        r = result(scene, "station/1")
        self.assertGreater(r["evidence"]["footprint_margin"], 0)
        self.assertLess(r["evidence"]["turn_margin"], 0)
        self.assertEqual(r["status"], "fail")

    def test_yaw_rotated_horizontal_tread_has_exact_footprint(self):
        c = math.sqrt(.5)
        scene = route_scene({"floor": box(rotation=[0, 0, 45])},
                            [("floor", [-c, -c, 0]), ("floor", [c, c, 0])])
        self.assertEqual(analyze_access(scene)["status"], "pass")

    def test_sloped_top_is_unknown_not_flattened_to_its_bounds(self):
        scene = route_scene({"floor": box(rotation=[0, 5, 0])})
        self.assertEqual(result(scene, "station/0")["status"], "unknown")
        self.assertEqual(result(scene, "segment/0/step")["status"], "unknown")

    def test_small_angular_tilt_of_a_long_box_is_not_assumed_horizontal(self):
        scene = route_scene({"floor": box(size=(1e9, 1, .1), rotation=[0, 1e-11, 0])})
        self.assertEqual(result(scene, "station/0")["status"], "unknown")

    def test_union_walking_surface_is_unknown_even_when_boxes_are_exact(self):
        scene = route_scene({"floor": {"type": "union", "children": [box(), box((0, 0, -1))]}})
        self.assertTrue(part_box_geometry(scene, "floor")["exact"])
        self.assertEqual(result(scene, "station/0")["status"], "unknown")


class ClearanceGeometryTests(unittest.TestCase):
    def test_turning_section_cannot_skip_a_corner_post_between_straight_sweeps(self):
        scene = route_scene({"floor": box(size=(4, 4, .1)),
                             "post": box((.1, -.1, .4), (.01, .01, .1))},
                            [("floor", [-1, 0, 0]), ("floor", [0, 0, 0]), ("floor", [0, 1, 0])])
        self.assertEqual(result(scene, "segment/0/clearance")["status"], "pass")
        self.assertEqual(result(scene, "segment/1/clearance")["status"], "pass")
        turn = result(scene, "turn/1/clearance")
        self.assertEqual(turn["status"], "unknown")
        self.assertEqual(turn["evidence"]["unresolved"][0]["part"], "post")
        self.assertTrue(turn["evidence"]["unresolved"][0]["enclosure_intersection"])
        self.assertEqual(turn["evidence"]["corridor"]["supports"], ["floor"])
        self.assertEqual(analyze_access(scene)["status"], "unknown")

    def test_clear_turn_enclosure_passes_and_exempts_only_the_station_floor(self):
        scene = route_scene({"floor": box(size=(4, 4, .1)),
                             "later": box((2, 0, .45), (.4, .4, .1))},
                            [("floor", [-1, 0, 0]), ("floor", [0, 0, 0]),
                             ("floor", [0, 1, 0]), ("later", [2, 0, .5])])
        self.assertEqual(result(scene, "turn/1/clearance")["status"], "pass")
        scene["root"]["children"][1]["center"] = [.1, -.1, .4]
        self.assertEqual(result(scene, "turn/1/clearance")["status"], "unknown")

    def test_real_segment_blocker_retains_fail_priority_with_unknown_turn(self):
        scene = route_scene({"floor": box(size=(4, 4, .1)),
                             "post": box((.1, -.1, .4), (.01, .01, .1)),
                             "rail": box((-.5, 0, .4), (.01, 1, .1))},
                            [("floor", [-1, 0, 0]), ("floor", [0, 0, 0]), ("floor", [0, 1, 0])])
        self.assertEqual(result(scene, "turn/1/clearance")["status"], "unknown")
        self.assertEqual(result(scene, "segment/0/clearance")["status"], "fail")
        self.assertEqual(analyze_access(scene)["status"], "fail")

    def test_thin_crossing_rail_blocks_continuous_corridor(self):
        scene = route_scene({"floor": box(), "rail": box((.173123, 0, .4), (.0001, 1, .04))})
        r = result(scene, "segment/0/clearance")
        self.assertEqual(r["status"], "fail")
        self.assertEqual(r["evidence"]["blockers"][0]["part"], "rail")

    def test_obstacle_above_headroom_is_clear_but_lowered_beam_blocks(self):
        scene = route_scene({"floor": box(), "beam": box((0, 0, .8), (.5, .5, .1))})
        self.assertEqual(analyze_access(scene)["status"], "pass")
        scene["root"]["children"][1]["center"][2] = .7
        self.assertEqual(result(scene, "segment/0/clearance")["status"], "fail")

    def test_later_route_floor_is_an_obstacle_above_earlier_segment(self):
        scene = route_scene({"floor": box(), "later_landing": box((0, 0, .55), (4, 1, .1))},
                            [("floor", [-1, 0, 0]), ("floor", [1, 0, 0]),
                             ("later_landing", [1.5, 0, .6])])
        r = result(scene, "segment/0/clearance")
        self.assertEqual(r["status"], "fail")
        self.assertEqual(r["evidence"]["blockers"][0]["part"], "later_landing")
        self.assertEqual(r["evidence"]["corridor"]["supports"], ["floor", "floor"])

    def test_rotated_rail_with_overlapping_aabb_can_be_proven_clear(self):
        c = math.sqrt(.5)
        scene = route_scene({"floor": box(rotation=[0, 0, 45]),
                             "rail": box((-.4*c, .4*c, .4), (2, .05, .1), rotation=[0, 0, 45])},
                            [("floor", [-c, -c, 0]), ("floor", [c, c, 0])])
        report = analyze_access(scene)
        self.assertEqual(report["status"], "pass")
        self.assertGreater(report["budget"]["box_pair_tests"], 0)
        scene["root"]["children"][1]["center"] = [0, 0, .4]
        self.assertEqual(result(scene, "segment/0/clearance")["status"], "fail")

    def test_union_obstacle_includes_each_solid_component(self):
        scene = route_scene({"floor": box(), "rails": {"type": "union", "children": [
            box((0, 4, .4)), box((0, 0, .4), (.04, 1, .04))]}})
        r = result(scene, "segment/0/clearance")
        self.assertEqual(r["status"], "fail")
        self.assertEqual(r["evidence"]["blockers"][0]["component_index"], 1)

    def test_generic_obstacle_inside_corridor_is_unknown(self):
        scene = route_scene({"floor": box(), "sphere": {"type": "sphere", "center": [0, 0, .4], "radius": .1}})
        r = result(scene, "segment/0/clearance")
        self.assertEqual(r["status"], "unknown")
        self.assertEqual(r["evidence"]["unresolved"][0]["part"], "sphere")

    def test_generic_obstacle_outside_conservative_bounds_is_proven_clear(self):
        scene = route_scene({"floor": box(), "sphere": {"type": "sphere", "center": [0, 2, .4], "radius": .1}})
        self.assertEqual(analyze_access(scene)["status"], "pass")

    def test_csg_cutters_are_not_flattened_into_solid_obstacles(self):
        shell = {"type": "difference", "children": [box((0, 0, .4), (4, 4, 4)), box((0, 0, .4), (3, 3, 3))]}
        scene = route_scene({"floor": box(), "shell": shell})
        geometry = part_box_geometry(scene, "shell")
        self.assertEqual(geometry, {"exact": False, "boxes": []})
        self.assertEqual(result(scene, "segment/0/clearance")["status"], "unknown")

    def test_mixed_union_returns_no_partial_exact_representation(self):
        scene = route_scene({"floor": box(), "mixed": {"type": "union", "children": [
            box((0, 0, .4)), {"type": "sphere", "center": [0, 0, .4]}]}})
        self.assertEqual(part_box_geometry(scene, "mixed"), {"exact": False, "boxes": []})

    def test_pair_budget_exhaustion_remains_unknown(self):
        scene = route_scene({"floor": box(), "rail": box((0, 0, .4), (.04, 1, .04))})
        with patch.object(access, "MAX_PAIR_TESTS", 0):
            r = result(scene, "segment/0/clearance")
        self.assertEqual(r["status"], "unknown")
        self.assertIn("budget", r["evidence"]["unresolved"][0]["reason"])


class SharedGeometryTests(unittest.TestCase):
    def test_corridor_planes_are_normalized_and_contain_exact_sweep(self):
        scene = route_scene({"a": box((-.5, 0, -.05), (1, .5, .1)),
                             "b": box((.5, 0, .05), (1, .5, .1))},
                            [("a", [-.5, 0, 0]), ("b", [.5, 0, .1])])
        corridor = access_corridors(scene)[0]
        vertices = np.array(corridor["vertices"])
        for plane in corridor["planes"]:
            n = np.array(plane["normal"])
            self.assertAlmostEqual(np.linalg.norm(n), 1)
            self.assertLessEqual(np.max(vertices @ n - plane["offset"]), 1e-12)
        expected = np.array([[x, y, .1*(x+.5)+z] for x, y, z in
                             itertools.product((-.5, .5), (-.15, .15), (1e-6, .7))])
        np.testing.assert_allclose(vertices, expected, atol=1e-12)

    def test_box_vertices_respect_nested_nonuniform_transforms_and_materials(self):
        # Parent scale after child rotation produces a genuine XY shear.
        scene = route_scene({"floor": box(rotation=[0, 0, 45], material=0)})
        scene["materials"] = [{"color": [1, 0, 0]}, {"color": [0, 1, 0]}]
        scene["root"].update(scale=[2, 1, 3], translate=[4, 5, 6], material=1)
        geometry = part_box_geometry(scene, "floor")
        self.assertTrue(geometry["exact"])
        component = geometry["boxes"][0]
        self.assertEqual(component["material_index"], 1)
        c = math.sqrt(.5)
        rotation = np.array([[c, -c, 0], [c, c, 0], [0, 0, 1]])
        vertices = np.array(list(itertools.product((-2, 2), (-.5, .5), (-.1, 0))))
        expected = (vertices @ rotation.T) * [2, 1, 3] + [4, 5, 6]
        np.testing.assert_allclose(component["vertices"], expected, atol=1e-12)
        field = Scene.from_dict(scene)
        np.testing.assert_allclose(field.sample(component["vertices"]), 0, atol=1e-12)
        for face in component["faces"]:
            v = np.array(component["vertices"])[face]
            self.assertGreater(np.cross(v[1]-v[0], v[2]-v[0]) @ (v.mean(axis=0)-component["center"]), 0)

    def test_array_instances_preserve_offsets_and_reference_material_override(self):
        scene = route_scene({"floor": {"type": "array", "count": [3, 1, 1], "step": [-2, 0, 0],
            "centered": True, "rotation": [0, 0, 90], "child": {"type": "instance", "ref": "unit", "material": 1}}})
        scene["objects"] = {"unit": box((0, 0, 0), (1, 1, 1), material=0)}
        scene["materials"] = [{"color": [1, 0, 0]}, {"color": [0, 1, 0]}]
        geometry = part_box_geometry(scene, "floor")
        self.assertTrue(geometry["exact"])
        np.testing.assert_allclose([b["center"] for b in geometry["boxes"]], [[0, 2, 0], [0, 0, 0], [0, -2, 0]])
        self.assertEqual([b["material_index"] for b in geometry["boxes"]], [1, 1, 1])

    def test_outer_material_override_takes_precedence_over_nested_override(self):
        scene = route_scene({"floor": {"type": "transform", "material": 1, "child": box(material=0)}})
        scene["materials"] = [{"color": [1, 0, 0]}, {"color": [0, 1, 0]}, {"color": [0, 0, 1]}]
        scene["root"]["material"] = 2
        scene["assembly"]["parts"][0]["path"] += "/child"
        self.assertEqual(part_box_geometry(scene, "floor")["boxes"][0]["material_index"], 2)

    def test_public_boundary_recompiles_a_mutated_scene(self):
        scene = Scene.from_dict(route_scene())
        self.assertEqual(analyze_access(scene)["status"], "pass")
        scene.document["root"]["children"][0]["size"][1] = .1
        self.assertEqual(analyze_access(scene)["status"], "fail")

    def test_component_budget_never_returns_a_truncated_exact_union(self):
        scene = route_scene({"floor": {"type": "union", "children": [box(), box((0, 0, -1))]}})
        with patch.object(access, "MAX_COMPONENTS", 1):
            self.assertEqual(part_box_geometry(scene, "floor"), {"exact": False, "boxes": []})

    def test_features_below_world_coordinate_precision_stay_unknown(self):
        scene = route_scene({"floor": box((1e8, 0, 0), (1e-10, 1e-10, 1e-10))})
        self.assertEqual(part_box_geometry(scene, "floor"), {"exact": False, "boxes": []})
        self.assertEqual(result(scene, "station/0")["status"], "unknown")


class AccessContractTests(unittest.TestCase):
    def test_absent_access_is_unconstrained(self):
        scene = route_scene()
        del scene["access"]
        self.assertEqual(analyze_access(scene)["status"], "unconstrained")
        self.assertEqual(access_corridors(scene), [])

    def test_inspection_is_normalized_and_explicit_about_scope(self):
        scene = route_scene()
        del scene["access"]["routes"][0]["tolerance"]
        inspection = inspect_access(scene)
        self.assertEqual(inspection["routes"][0]["tolerance"], 1e-6)
        self.assertIn("Declared assembly parts only", inspection["scope"])

    def test_unknown_fields_are_rejected_at_every_access_level(self):
        for level in ("access", "route", "station"):
            with self.subTest(level=level):
                scene = route_scene()
                target = scene["access"] if level == "access" else scene["access"]["routes"][0]
                if level == "station":
                    target = target["stations"][0]
                target["ignore_rails"] = True
                with self.assertRaises(SceneError):
                    inspect_access(scene)

    def test_invalid_limits_do_not_enter_numeric_geometry(self):
        for value in (0, -1, True, float("nan"), float("inf"), 10**400, "0.3"):
            with self.subTest(value=str(value)[:20]), self.assertRaises(SceneError):
                analyze_access(route_scene(clear_width=value))
        with self.assertRaises(SceneError):
            analyze_access(route_scene(tolerance=.02))

    def test_unknown_support_part_and_duplicate_route_id_are_rejected(self):
        scene = route_scene()
        scene["access"]["routes"][0]["stations"][0]["part"] = "absent"
        with self.assertRaises(SceneError):
            inspect_access(scene)
        scene = route_scene()
        scene["access"]["routes"].append(copy.deepcopy(scene["access"]["routes"][0]))
        with self.assertRaises(SceneError):
            inspect_access(scene)

    def test_zero_length_and_vertical_only_segments_are_rejected(self):
        for z in (0, 1):
            with self.subTest(z=z), self.assertRaises(SceneError):
                inspect_access(route_scene(stations=[("floor", [0, 0, 0]), ("floor", [0, 0, z])]))

    def test_route_and_station_budgets_are_enforced(self):
        with patch.object(access, "MAX_ROUTES", 0), self.assertRaises(SceneError):
            inspect_access(route_scene())
        with patch.object(access, "MAX_STATIONS", 1), self.assertRaises(SceneError):
            inspect_access(route_scene())


if __name__ == "__main__":
    unittest.main()
