"""The new mesh-reference report cannot hide a failed or unverified pixel."""
import unittest

import numpy as np

from scripts.check_mesh_diagnostic_parity import compare


class MeshParityReportTests(unittest.TestCase):
    def setUp(self):
        self.native = {"status": np.array([[0, 1]]), "depth": np.array([[np.nan, 2.]]),
                       "normal": np.array([[[np.nan] * 3, [0., -1., 0.]]])}
        self.actual = {"depth": np.array([np.nan, 2.]), "normal": np.array([[np.nan] * 3, [0., -1., 0.]])}

    def test_matching_hit_and_background_pass(self):
        result = compare(self.native, self.actual)
        self.assertEqual(result["status"], "pass")
        self.assertEqual(result["tested_hit_pixels"], 1)

    def test_single_lost_or_spurious_pixel_fails(self):
        self.actual["depth"][0] = 1.
        self.assertEqual(compare(self.native, self.actual)["status"], "fail")
        self.actual["depth"][:] = np.nan
        self.assertEqual(compare(self.native, self.actual)["status"], "fail")

    def test_depth_and_reversed_normal_fail(self):
        self.actual["depth"][1] = 2.01
        self.assertEqual(compare(self.native, self.actual)["status"], "fail")
        self.actual["depth"][1] = 2.
        self.actual["normal"][1] *= -1
        self.assertEqual(compare(self.native, self.actual)["status"], "fail")

    def test_ambiguous_and_unknown_pixels_prevent_overall_pass(self):
        for status in (2, 3):
            self.native["status"][0, 0] = status
            result = compare(self.native, self.actual)
            self.assertEqual(result["status"], "unknown")
            self.assertEqual(result["tested_subset_status"], "pass")
            self.assertEqual(result["tested_pixels"], 1)

    def test_blank_frame_does_not_establish_meaningful_parity(self):
        self.native["status"][:] = 0
        self.actual["depth"][:] = np.nan
        self.assertEqual(compare(self.native, self.actual)["status"], "unknown")

    def test_nonfinite_or_nonunit_normal_fails(self):
        for normal in ([np.nan, 0, 0], [0, -2, 0]):
            self.actual["normal"][1] = normal
            self.assertEqual(compare(self.native, self.actual)["status"], "fail")


if __name__ == "__main__":
    unittest.main()
