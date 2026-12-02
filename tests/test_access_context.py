"""Adversarial tests for the actual-Blender context audit's proof rules."""

from __future__ import annotations

import copy
from types import SimpleNamespace
import unittest

import numpy as np

from scripts.audit_access_context import (
    _material_displacement_method, _modifier_geometry_error,
    audit_components, audit_meshes, check_box_component, mesh_corridor_relation,
)


TRIANGLES = np.array([
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
])


def box(center=(0, 0, 0), size=(2, 2, 2), rotation=None):
    signs = np.array([[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
                      [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]])
    axes = np.eye(3) if rotation is None else np.asarray(rotation)
    center, half = np.asarray(center), np.asarray(size) / 2
    vertices = signs * half @ axes.T + center
    planes = []
    for axis in range(3):
        for sign in (-1, 1):
            normal = axes[:, axis] * sign
            planes.append({"normal": normal.tolist(), "offset": float(normal @ center + half[axis])})
    return {"vertices": vertices.tolist(), "planes": planes}


def mesh(record, name="object", **metadata):
    return {"id": name, "vertices": np.asarray(record["vertices"], float),
            "triangles": TRIANGLES.copy(), **metadata}


def corridor(record=None, supports=None):
    return {**(record or box()), "id": "route.segment_0", "supports": supports or []}


class EvaluatedClearanceTests(unittest.TestCase):
    def test_render_only_geometry_cannot_use_a_viewport_mesh_as_proof(self):
        nodes = SimpleNamespace(type="NODES", show_render=True, show_viewport=True)
        self.assertIn("Geometry Nodes", _modifier_geometry_error([nodes]))
        multires = SimpleNamespace(type="MULTIRES", show_render=True, show_viewport=True,
                                   render_levels=3, levels=1)
        self.assertIn("subdivision", _modifier_geometry_error([multires]))
        multires.levels = 3
        self.assertIsNone(_modifier_geometry_error([multires]))
        # The real Blender 4.3 runtime exposes displacement on Material itself.
        material = SimpleNamespace(displacement_method="DISPLACEMENT", cycles=SimpleNamespace())
        self.assertEqual(_material_displacement_method(material), "DISPLACEMENT")
        legacy = SimpleNamespace(cycles=SimpleNamespace(displacement_method="BOTH"))
        self.assertEqual(_material_displacement_method(legacy), "BOTH")

    def test_disjoint_actual_bounds_prove_separation(self):
        result = mesh_corridor_relation(mesh(box(center=(5, 0, 0))), corridor())
        self.assertEqual(result["status"], "pass")
        self.assertEqual(result["method"], "evaluated_mesh_aabb_separation")
        self.assertEqual(result["triangle_checks"], 0)

    def test_thin_crossing_triangle_without_vertices_inside_is_detected(self):
        plate = {"id": "plate", "vertices": np.array([[-3, -3, 0], [3, -3, 0], [0, 3, 0]]),
                 "triangles": np.array([[0, 1, 2]])}
        self.assertFalse(np.any(np.all(np.abs(plate["vertices"]) < 1, axis=1)))
        result = mesh_corridor_relation(plate, corridor())
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["method"], "evaluated_triangle_corridor_intersection")
        self.assertTrue(np.all(np.abs(result["witness"]) < 1))

    def test_small_solid_inside_corridor_is_detected(self):
        result = mesh_corridor_relation(mesh(box(size=(.1, .1, .1))), corridor())
        self.assertEqual(result["status"], "fail")

    def test_enclosing_solid_is_not_cleared_by_surface_miss(self):
        result = mesh_corridor_relation(mesh(box(size=(8, 8, 8))), corridor())
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["method"], "closed_convex_containment")

    def test_open_enclosing_mesh_stays_unknown(self):
        item = mesh(box(size=(8, 8, 8)))
        item["triangles"] = item["triangles"][:-1]
        result = mesh_corridor_relation(item, corridor())
        self.assertEqual(result["status"], "unknown")
        self.assertIn("open", result["reason"])
        report = audit_meshes([corridor()], [item], {}, "r1", None, baseline=True)
        self.assertEqual(report["status"], "unknown")
        self.assertEqual(report["clearance"]["candidates"][0]["method"], "unresolved_solid_containment")

    def test_touching_surface_does_not_become_a_false_clear(self):
        result = mesh_corridor_relation(mesh(box(center=(2, 0, 0))), corridor())
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["method"], "surface_boundary_tolerance")

    def test_aabb_overlap_can_be_resolved_without_surface_sampling(self):
        angle = np.pi / 4
        rotation = np.array([[np.cos(angle), -np.sin(angle), 0],
                             [np.sin(angle), np.cos(angle), 0], [0, 0, 1]])
        # This diagonal beam has an overlapping AABB, but sits beyond x+y=2.
        beam = mesh(box(center=(1.4, 1.4, 0), size=(.15, 3, .2), rotation=rotation))
        result = mesh_corridor_relation(beam, corridor())
        self.assertEqual(result["status"], "pass")
        self.assertEqual(result["method"], "exhaustive_surface_separation_and_outside_bounds")

    def test_budget_exhaustion_and_missing_geometry_remain_unknown(self):
        result = mesh_corridor_relation(mesh(box(size=(.2, .2, .2))), corridor(), triangle_budget=0)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["method"], "triangle_budget")
        result = mesh_corridor_relation({"error": "Unsupported render instances"}, corridor())
        self.assertEqual(result["status"], "unknown")

    def test_turn_candidate_missed_by_both_straight_segments_is_not_cleared(self):
        incoming = corridor(box(center=(-.5, 0, .35), size=(1, .3, .7)))
        outgoing = corridor(box(center=(0, .5, .35), size=(.3, 1, .7)))
        turn = {**corridor(box(center=(0, 0, .35), size=(.3, .3, .7))),
                "id": "route.turn_1", "kind": "turn_enclosure"}
        post = mesh(box(center=(.105, -.105, .35), size=(.015, .015, .1)), "corner_post")
        self.assertEqual(mesh_corridor_relation(post, incoming)["status"], "pass")
        self.assertEqual(mesh_corridor_relation(post, outgoing)["status"], "pass")
        result = mesh_corridor_relation(post, turn)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["method"], "conservative_turn_enclosure_hit")
        self.assertEqual(result["enclosure_method"], "evaluated_triangle_corridor_intersection")
        self.assertEqual(result["witness_scope"], "turn_enclosure")
        self.assertFalse(result["collision_proven"])
        report = audit_meshes([incoming, outgoing, turn], [post], {}, "r1", None, baseline=True)
        self.assertEqual(report["clearance"]["status"], "unknown")
        self.assertEqual(report["clearance"]["counts"].get("fail", 0), 0)
        self.assertEqual(report["clearance"]["counts"]["turn_enclosure_pairs"], 1)

    def test_turn_square_corner_hit_does_not_prove_rotation_collision(self):
        turn = {**corridor(box(center=(0, 0, .35), size=(.3, .3, .7))), "kind": "turn_enclosure"}
        post = mesh(box(center=(.14, -.14, .35), size=(.01, .01, .1)))
        # The post fits inside the conservative square but lies outside the
        # radius-.15 disk containing every rotated width-section endpoint.
        self.assertGreater(np.linalg.norm(post["vertices"][:, :2], axis=1).min(), .15)
        result = mesh_corridor_relation(post, turn)
        self.assertEqual(result["status"], "unknown")
        self.assertFalse(result["collision_proven"])

    def test_separation_of_a_complete_turn_enclosure_proves_clearance(self):
        turn = {**corridor(), "kind": "turn_enclosure"}
        result = mesh_corridor_relation(mesh(box(center=(5, 0, 0))), turn)
        self.assertEqual(result["status"], "pass")
        self.assertEqual(result["method"], "evaluated_mesh_aabb_separation")


class NativeParityTests(unittest.TestCase):
    def setUp(self):
        self.shape = box(center=(2, -1, 3), size=(1.5, .6, .05))
        self.part = mesh(self.shape, "tread_object", part_id="tread", component_index=0, revision="r1")
        self.expected = {"tread": {"exact": True, "boxes": [self.shape]}}

    def test_actual_boundary_matches_native_box(self):
        result = check_box_component(self.part, self.shape)
        self.assertEqual(result["status"], "pass")

    def test_same_bounds_and_stale_tags_do_not_hide_moved_vertices(self):
        changed = copy.deepcopy(self.part)
        changed["vertices"][0, 0] += .05
        self.assertTrue(np.array_equal(changed["vertices"].min(axis=0), self.part["vertices"].min(axis=0)))
        self.assertTrue(np.array_equal(changed["vertices"].max(axis=0), self.part["vertices"].max(axis=0)))
        report, proven = audit_components(self.expected, [changed], "r1", "r1")
        self.assertEqual(report["status"], "fail")
        self.assertFalse(proven)

    def test_missing_face_and_interior_diagonals_fail_parity(self):
        changed = copy.deepcopy(self.part)
        changed["triangles"][0] = changed["triangles"][1]
        self.assertEqual(check_box_component(changed, self.shape)["status"], "fail")
        changed = copy.deepcopy(self.part)
        changed["triangles"][0] = [0, 2, 6]
        self.assertEqual(check_box_component(changed, self.shape)["status"], "fail")

    def test_missing_duplicate_and_stale_components_are_rejected(self):
        for objects, scene_tag in (([], "r1"), ([self.part, self.part], "r1"), ([self.part], "old")):
            with self.subTest(objects=len(objects), scene_tag=scene_tag):
                report, _ = audit_components(self.expected, objects, "r1", scene_tag)
                self.assertEqual(report["status"], "fail")
        changed = {**self.part, "revision": "old"}
        report, proven = audit_components(self.expected, [changed], "r1", "r1")
        self.assertEqual(report["status"], "fail")
        self.assertFalse(proven)

    def test_only_proven_current_and_next_supports_are_excluded(self):
        shape = box()
        floor = mesh(shape, "floor", part_id="current", revision="r1")
        other_floor = mesh(box(size=(.1, .1, .1)), "other_floor", part_id="other", revision="r1")
        expected = {"current": {"exact": True, "boxes": [shape]},
                    "other": {"exact": True, "boxes": [box(size=(.1, .1, .1))]}}
        result = audit_meshes([corridor(supports=["current"])], [floor, other_floor], expected, "r1", "r1")
        self.assertEqual(result["parity"]["status"], "pass")
        self.assertEqual(result["clearance"]["status"], "fail")
        self.assertEqual(result["clearance"]["counts"]["permitted_support_pairs"], 1)
        self.assertEqual(result["clearance"]["candidates"][0]["object"], "other_floor")

    def test_mutated_support_is_not_excluded_from_clearance(self):
        shape = box(size=(.1, .1, .1))
        mutated = mesh(box(size=(.2, .2, .2)), "floor", part_id="current", revision="r1")
        result = audit_meshes([corridor(supports=["current"])], [mutated],
                             {"current": {"exact": True, "boxes": [shape]}}, "r1", "r1")
        self.assertEqual(result["parity"]["status"], "fail")
        self.assertEqual(result["clearance"]["status"], "fail")

    def test_untagged_context_obstacle_is_always_checked(self):
        surface = mesh(box(size=(.1, .1, .1)), "forgotten_rail")
        result = audit_meshes([corridor()], [surface], {}, "r1", "r1")
        self.assertEqual(result["clearance"]["status"], "fail")
        self.assertEqual(result["clearance"]["candidates"][0]["object"], "forgotten_rail")

    def test_explicit_legacy_mode_can_never_certify_parity(self):
        far = mesh(box(center=(6, 0, 0)), "legacy_object")
        result = audit_meshes([corridor()], [far], self.expected, "r1", None, baseline=True)
        self.assertEqual(result["clearance"]["status"], "pass")
        self.assertEqual(result["parity"]["status"], "unknown")
        self.assertEqual(result["status"], "unknown")


class AccessTransactionGateTests(unittest.TestCase):
    def test_agent_gate_rejects_overhead_obstacle_when_all_spatial_checks_pass(self):
        from forge_core.agent import AgentError, analyze_document, apply_transaction, inspect_document

        document = {
            "version": 1, "bounds": [[-1, -1, -.2], [2, 3, 1]],
            "root": {"type": "union", "children": [
                {"type": "box", "center": [0, 0, -.05], "size": [1, 1, .1]},
                {"type": "box", "center": [1, 0, -.05], "size": [1, 1, .1]},
                {"type": "box", "center": [.5, 2, .35], "size": [.1, .6, .05]},
            ]},
            "assembly": {
                "parts": [{"id": name, "path": f"/root/children/{i}"}
                          for i, name in enumerate(("floor_a", "floor_b", "beam"))],
                "constraints": [
                    {"id": "floors_join", "type": "contact", "a": "floor_a", "b": "floor_b"},
                    {"id": "beam_above_a", "type": "non_overlap", "a": "beam", "b": "floor_a"},
                    {"id": "beam_above_b", "type": "non_overlap", "a": "beam", "b": "floor_b"},
                ],
            },
            "access": {"routes": [{"id": "walk", "stations": [
                {"part": "floor_a", "point": [0, 0, 0]},
                {"part": "floor_b", "point": [1, 0, 0]},
            ], "clear_width": .3, "headroom": .7, "max_rise": .065,
                "min_going": .09, "tolerance": 1e-6}]},
        }
        snapshot = copy.deepcopy(document)
        inspection = inspect_document(document)
        self.assertEqual(inspection["access"]["routes"][0]["id"], "walk")
        self.assertEqual(analyze_document(document)["status"], "pass")
        request = {"expected_revision": inspection["revision"], "require_constraints": True,
                   "operations": [{"op": "translate", "part": "beam", "delta": [0, -2, 0], "space": "world"}]}
        with self.assertRaises(AgentError) as caught:
            apply_transaction(document, request)
        self.assertEqual(caught.exception.code, "constraint_gate")
        report = caught.exception.details["analysis"]
        self.assertEqual(report["spatial_summary"], {"total": 3, "pass": 3, "fail": 0, "unknown": 0})
        self.assertEqual(report["status"], "fail")
        blocked = [item for item in report["results"]
                   if item["type"] == "route_clearance" and item["status"] == "fail"]
        self.assertEqual(len(blocked), 1)
        self.assertIn("beam", {item["part"] for item in blocked[0]["evidence"]["blockers"]})
        self.assertEqual(document, snapshot)


if __name__ == "__main__":
    unittest.main()
