"""Independent shape fixtures for actual-mesh seating and rotating clearances."""
from __future__ import annotations

import math
import contextlib
import copy
from io import StringIO
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

from scripts.check_showcase_joints import (closest_triangle_point, measure_axial_seat,
                                          measure_radial_clearance, winding_number)
from scripts import check_showcase_joints as joints


FACES = np.array([[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
                  [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
                  [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]])


def box(center=(0, 0, 0), size=(2, 2, 2)):
    signs = np.array([[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
                      [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]])
    return {"vertices": signs * np.asarray(size) / 2 + center, "triangles": FACES.copy()}


def joined(*meshes):
    vertices, triangles, offset = [], [], 0
    for mesh in meshes:
        vertices.extend(mesh["vertices"])
        triangles.extend(mesh["triangles"] + offset)
        offset += len(mesh["vertices"])
    return {"vertices": np.asarray(vertices), "triangles": np.asarray(triangles)}


def hollow_square():
    # A square tube assembled as four disjoint-touching closed bars. This makes
    # the void and the minimum face distance independent of circle construction.
    return joined(box((1.5, 0, 0), (1, 4, 4)), box((-1.5, 0, 0), (1, 4, 4)),
                  box((0, 0, 1.5), (2, 4, 1)), box((0, 0, -1.5), (2, 4, 1)))


class ShowcaseJointTests(unittest.TestCase):
    def test_seated_faces_need_actual_surface_contact(self):
        result = measure_axial_seat(box(), box((0, 2, 0)))
        self.assertEqual(result["status"], "pass")
        self.assertEqual(result["seated_components"], 1)
        self.assertLess(result["components"][0]["contact"]["distance"], 1e-12)

    def test_small_gap_and_crossed_end_planes_both_fail(self):
        for y, sign in ((2.003, 1), (1.997, -1)):
            result = measure_axial_seat(box(), box((0, y, 0)))
            self.assertEqual(result["status"], "fail")
            self.assertAlmostEqual(result["components"][0]["signed_gap"], .003 * sign)

    def test_aligned_planes_without_lateral_contact_cannot_pass(self):
        result = measure_axial_seat(box(), box((4, 2, 0)))
        self.assertEqual(result["status"], "unknown")
        self.assertIsNone(result["components"][0]["contact"])

    def test_orphan_vertex_cannot_invent_a_mating_surface(self):
        second = box((4, 3, 0))
        second["vertices"] = np.vstack((second["vertices"], [0, 1, 0]))
        result = measure_axial_seat(box(), second)
        self.assertEqual(result["status"], "fail")
        self.assertAlmostEqual(result["components"][0]["signed_gap"], 1.)
        self.assertIsNone(result["components"][0]["contact"])

    def test_orphan_rotor_vertex_cannot_become_a_collision_witness(self):
        rotor = box(size=(.4, .4, .4))
        clean = measure_radial_clearance(rotor, hollow_square(), [0, 0, 0])
        rotor["vertices"] = np.vstack((rotor["vertices"], [1.5, 0, 0]))
        loose = measure_radial_clearance(rotor, hollow_square(), [0, 0, 0])
        self.assertEqual(loose, clean)
        self.assertEqual(loose["status"], "pass")

    def test_degenerate_triangle_cannot_promote_a_loose_point_into_a_seat(self):
        second = box((4, 3, 0))
        second["vertices"] = np.vstack((second["vertices"], [0, 1, 0]))
        second["triangles"] = np.vstack((second["triangles"], [8, 8, 8]))
        with self.assertRaisesRegex(ValueError, "Degenerate triangles"):
            measure_axial_seat(box(), second)

    def test_invalid_tolerances_are_rejected_before_classification(self):
        for value in (-1., float("nan"), float("inf"), -float("inf"), True):
            with self.subTest(tolerance=value):
                with self.assertRaises(ValueError):
                    measure_axial_seat(box(), box((0, 2, 0)), tolerance=value)
                with self.assertRaises(ValueError):
                    measure_radial_clearance(box(), hollow_square(), [0, 0, 0], tolerance=value)
        self.assertEqual(measure_axial_seat(box(), box((0, 2, 0)), tolerance=0.)["status"], "pass")

    def test_every_disconnected_fastener_is_checked(self):
        first = joined(box((-1, 0, 0), (.2, 2, .2)), box((1, -.01, 0), (.2, 2, .2)))
        result = measure_axial_seat(first, box((0, 2, 0), (4, 2, 4)))
        self.assertEqual(result["component_count"], 2)
        self.assertEqual(result["seated_components"], 1)
        self.assertEqual(result["status"], "fail")
        self.assertAlmostEqual(result["maximum_absolute_gap"], .01)

    def test_rotated_translated_seats_measure_world_geometry(self):
        angle = .63
        rotation = np.array([[math.cos(angle), -math.sin(angle), 0],
                             [math.sin(angle), math.cos(angle), 0], [0, 0, 1]])
        first, second = box(), box((0, 2, 0))
        for item in (first, second):
            item["vertices"] = item["vertices"] @ rotation.T + [5, -3, 1]
        result = measure_axial_seat(first, second, rotation @ [0, 1, 0])
        self.assertEqual(result["status"], "pass")

    def test_crossing_faces_need_no_contained_vertex(self):
        first = box(size=(4, 2, .4))
        second = box((0, 2, 0), (.4, 2, 4))
        result = measure_axial_seat(first, second)
        self.assertEqual(result["status"], "pass")
        self.assertEqual(result["components"][0]["contact"]["method"], "evaluated_planar_triangle_intersection")

    def test_nearest_triangle_point_interior_edge_and_degenerate(self):
        face = np.array([[[0, 0, 0], [2, 0, 0], [0, 2, 0]]])
        distance, point, _ = closest_triangle_point([.5, .5, 3], face)
        self.assertAlmostEqual(distance, 3)
        np.testing.assert_allclose(point, [.5, .5, 0])
        distance, point, _ = closest_triangle_point([2, 2, 0], face)
        self.assertAlmostEqual(distance, math.sqrt(2))
        np.testing.assert_allclose(point, [1, 1, 0])
        line = np.array([[[0, 0, 0], [2, 0, 0], [1, 0, 0]]])
        distance, point, _ = closest_triangle_point([1, 1, 0], line)
        self.assertAlmostEqual(distance, 1)

    def test_radial_clearance_uses_face_distance_not_vertex_radius(self):
        rotor = box(size=(1.2, .2, 1.2))
        result = measure_radial_clearance(rotor, hollow_square(), [0, 0, 0])
        self.assertEqual(result["status"], "pass")
        self.assertAlmostEqual(result["minimum_casing_surface_radius"], 1.)
        self.assertAlmostEqual(result["clearance_lower_bound"], 1 - math.sqrt(.72))
        self.assertEqual(result["rotation_degrees"], 360)

    def test_actual_rotor_penetration_returns_interior_witness(self):
        rotor = box((1.1, 0, 0), (.2, .2, .2))
        result = measure_radial_clearance(rotor, hollow_square(), [0, 0, 0])
        self.assertEqual(result["status"], "fail")
        self.assertGreater(result["interior_witness"]["distance_to_surface"], 0)
        self.assertAlmostEqual(abs(result["interior_witness"]["winding_number"]), 1.)

    def test_surface_overlap_without_proven_clash_stays_unknown(self):
        rotor = box((0, 8, 0), (3, .2, .2))
        result = measure_radial_clearance(rotor, hollow_square(), [0, 0, 0])
        self.assertEqual(result["status"], "unknown")
        self.assertIsNone(result["interior_witness"])

    def test_open_casing_cannot_make_interior_witness_claim(self):
        casing = hollow_square()
        casing["triangles"] = casing["triangles"][:-1]
        result = measure_radial_clearance(box((1.1, 0, 0), (.2, .2, .2)), casing, [0, 0, 0])
        self.assertEqual(result["status"], "unknown")

    def test_open_casing_positive_surface_gap_does_not_certify_a_solid(self):
        casing = hollow_square()
        casing["triangles"] = casing["triangles"][:-1]
        result = measure_radial_clearance(box(size=(1.2, .2, 1.2)), casing, [0, 0, 0])
        self.assertGreater(result["clearance_lower_bound"], 0)
        self.assertEqual(result["status"], "unknown")
        self.assertFalse(result["casing_boundary_closed"])

    def test_winding_distinguishes_solid_from_hole(self):
        shape = hollow_square()
        triangles = shape["vertices"][shape["triangles"]]
        self.assertAlmostEqual(winding_number([0, 0, 0], triangles), 0)
        self.assertAlmostEqual(abs(winding_number([1.5, 0, 0], triangles)), 1)


class ShowcaseJointCommandTests(unittest.TestCase):
    def test_existing_stale_pass_cannot_replace_a_fresh_worker_report(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, output = root / "scene.blend", root / "audit.json"
            source.write_bytes(b"unchanged scene")
            stale = {"status": "pass", "identity": {"run_id": "previous-run"}}
            output.write_text(json.dumps(stale))
            with patch.object(joints.shutil, "which", return_value="/fake/blender"), \
                    patch.object(joints.subprocess, "run", return_value=SimpleNamespace(returncode=0)), \
                    contextlib.redirect_stderr(StringIO()):
                code = joints.main(["--blend", str(source), "--output", str(output)])
            self.assertEqual(code, 1)
            self.assertEqual(json.loads(output.read_text()), stale)
            self.assertEqual(source.read_bytes(), b"unchanged scene")

    def test_parent_detects_input_or_source_changes_despite_fresh_token(self):
        for changed_kind in ("input", "implementation"):
            with self.subTest(changed=changed_kind), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                source, implementation, output = root / "scene.blend", root / "source.py", root / "audit.json"
                source.write_bytes(b"original scene")
                implementation.write_bytes(b"original implementation")

                def pretend_worker(command, **kwargs):
                    config = json.loads(Path(command[-1]).read_text())
                    identity = copy.deepcopy(config["identity"])
                    identity["loaded_input_blend"] = str(source.resolve())
                    output.write_text(json.dumps({"status": "pass", "identity": identity}))
                    (source if changed_kind == "input" else implementation).write_bytes(b"changed during audit")
                    return SimpleNamespace(returncode=0)

                with patch.object(joints, "ROOT", root), patch.object(joints, "SOURCES", ("source.py",)), \
                        patch.object(joints.shutil, "which", return_value="/fake/blender"), \
                        patch.object(joints.subprocess, "run", side_effect=pretend_worker), \
                        contextlib.redirect_stdout(StringIO()):
                    code = joints.main(["--blend", str(source), "--output", str(output)])
                result = json.loads(output.read_text())
                self.assertEqual(code, 1)
                self.assertEqual(result["status"], "unknown")
                self.assertTrue(result["parent_validation"]["fresh_run_verified"])
                self.assertFalse(result["parent_validation"]["input_and_source_hashes_verified"])
                self.assertIn(str(source if changed_kind == "input" else implementation), result["identity_errors"])

    def test_report_log_and_repair_aliases_cannot_overwrite_input(self):
        for target in ("report", "log", "repair"):
            for kind in ("symlink", "hardlink"):
                with self.subTest(target=target, kind=kind), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    source, output, repair = root / "source.blend", root / "audit.json", root / "repaired.blend"
                    original = b"scene must survive before any worker starts"
                    source.write_bytes(original)
                    alias = {"report": output, "log": output.with_suffix(".blender.log"), "repair": repair}[target]
                    alias.symlink_to(source) if kind == "symlink" else os.link(source, alias)
                    arguments = ["--blend", str(source), "--output", str(output)]
                    if target == "repair":
                        arguments += ["--repair-output-blend", str(repair)]
                    with patch.object(joints.shutil, "which", return_value="/fake/blender"), \
                            patch.object(joints.subprocess, "run") as worker, \
                            contextlib.redirect_stderr(StringIO()):
                        with self.assertRaises(SystemExit) as error:
                            joints.main(arguments)
                    self.assertEqual(error.exception.code, 2)
                    worker.assert_not_called()
                    self.assertEqual(source.read_bytes(), original)
                    if target != "report":
                        self.assertFalse(output.exists())

    def test_comparison_scene_is_protected_from_log_symlink(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, other, output = root / "source.blend", root / "other.blend", root / "audit.json"
            source.write_bytes(b"source")
            other.write_bytes(b"comparison must survive")
            output.with_suffix(".blender.log").symlink_to(other)
            with patch.object(joints.shutil, "which", return_value="/fake/blender"), \
                    patch.object(joints.subprocess, "run") as worker, contextlib.redirect_stderr(StringIO()):
                with self.assertRaises(SystemExit) as error:
                    joints.main(["--blend", str(source), "--compare-blend", str(other), "--output", str(output)])
            self.assertEqual(error.exception.code, 2)
            worker.assert_not_called()
            self.assertEqual(other.read_bytes(), b"comparison must survive")


if __name__ == "__main__":
    unittest.main()
