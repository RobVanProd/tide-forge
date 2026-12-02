"""Behavioral acceptance tests for the first agent placement workflow."""
from __future__ import annotations

import copy
from io import BytesIO
import unittest

import numpy as np
from PIL import Image

from forge_core.agent import AgentError, analyze_document, apply_transaction, preview_document, scene_revision
from scripts.agent_benchmark import (
    EXPECTED_CONSTRAINTS,
    EXPECTED_FAILURES,
    execute_task,
    fixture,
    propose_repair,
    verify_repair,
)


class AgentPlacementBenchmarkTests(unittest.TestCase):
    def test_detect_repair_and_independently_verify_geometry(self):
        result = execute_task()
        self.assertEqual(result['before']['summary']['fail'], 6)
        self.assertEqual(result['after']['summary']['pass'], EXPECTED_CONSTRAINTS)
        self.assertEqual(result['after']['summary']['fail'], 0)
        self.assertEqual(result['after']['summary']['unknown'], 0)
        self.assertEqual(result['independent_checks']['unaffected_nodes_preserved'], 19)
        self.assertGreater(result['independent_checks']['reference_probe_points'], 9000)
        self.assertLess(result['independent_checks']['maximum_reference_field_error'], 1e-9)

    def test_diagnosis_measures_known_overlap_and_gaps(self):
        report = analyze_document(fixture())
        checks = {item['id']: item for item in report['results']}
        failures = {identifier for identifier, item in checks.items() if item['status'] == 'fail'}
        self.assertEqual(failures, EXPECTED_FAILURES)
        # These values follow directly from authored dimensions, not a second
        # implementation of the analyzer's box-intersection routine.
        self.assertAlmostEqual(checks['step_03_step_04_non_overlap']['evidence']['signed_gap'], -.12)
        self.assertAlmostEqual(checks['step_04_step_05_contact']['evidence']['signed_gap'], .12)
        self.assertAlmostEqual(checks['top_step_landing_contact']['evidence']['signed_gap'], .35)
        self.assertAlmostEqual(checks['landing_post_left_near_contact']['evidence']['signed_gap'], .10)

    def test_repair_is_derived_from_measurements_across_displacements(self):
        for step_offset, landing_offset in [(.07, .19), (-.23, .52), (-.04, -.12), (.11, .35)]:
            with self.subTest(step_offset=step_offset, landing_offset=landing_offset):
                scene = fixture('agent_stairs.json')
                scene['root']['children'][4]['center'][1] += step_offset
                scene['root']['children'][9]['center'][1] += landing_offset
                request = propose_repair(scene)
                np.testing.assert_allclose(request['operations'][0]['delta'], [0, -step_offset, 0], atol=1e-12)
                np.testing.assert_allclose(request['operations'][1]['delta'], [0, -landing_offset, 0], atol=1e-12)
                fixed = apply_transaction(scene, request)['scene']
                self.assertEqual(analyze_document(fixed)['summary']['pass'], EXPECTED_CONSTRAINTS)
                verify_repair(scene, fixed)

    def test_incomplete_repair_is_rejected_without_mutating_source(self):
        scene = fixture()
        untouched = copy.deepcopy(scene)
        request = propose_repair(scene)
        request['operations'] = request['operations'][:1]
        with self.assertRaises(AgentError):
            apply_transaction(scene, request)
        self.assertEqual(scene, untouched)

    def test_old_repair_cannot_be_replayed_on_a_new_revision(self):
        scene = fixture()
        request = propose_repair(scene)
        repaired = apply_transaction(scene, request)['scene']
        self.assertNotEqual(scene_revision(scene), scene_revision(repaired))
        with self.assertRaises(AgentError):
            apply_transaction(repaired, request)

    def test_policy_refuses_to_guess_when_neighbors_leave_wrong_width(self):
        scene = fixture()
        scene['root']['children'][5]['center'][1] += .02
        with self.assertRaisesRegex(AssertionError, 'one tread-width'):
            propose_repair(scene)

    def test_declared_constraints_do_not_reject_intentional_guard_joints(self):
        report = analyze_document(fixture('agent_stairs.json'))
        self.assertEqual(report['summary']['pass'], EXPECTED_CONSTRAINTS)
        self.assertEqual(report['summary']['fail'], 0)
        self.assertEqual(report['summary']['unknown'], 0)

    def test_preview_keeps_the_resolved_camera_across_repair(self):
        result = execute_task()
        before_png, before_meta = preview_document(result['broken'], view='right', width=128, height=96)
        after_png, after_meta = preview_document(result['repaired'], camera=before_meta['camera'], width=128, height=96)
        repeated_png, _ = preview_document(result['repaired'], camera=before_meta['camera'], width=128, height=96)
        self.assertEqual(before_meta['camera'], after_meta['camera'])
        self.assertEqual(after_png, repeated_png)
        self.assertNotEqual(before_png, after_png)
        for png in (before_png, after_png):
            with Image.open(BytesIO(png)) as image:
                self.assertEqual(image.size, (128, 96))


if __name__ == '__main__':
    unittest.main()
