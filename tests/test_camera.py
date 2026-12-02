"""Camera framing, ray geometry and actual headless preview checks."""

from io import BytesIO
import itertools
import math
import unittest

import numpy as np
from PIL import Image

from forge_core import Scene, SceneError
from forge_core.camera import camera_basis, camera_rays, fit_camera, resolve_camera
from forge_core.preview import render_cpu


BOUNDS = [[-3, -2, -1], [5, 4, 3]]


class CameraTests(unittest.TestCase):
    def test_explicit_basis_retains_roll_and_center_ray(self):
        camera = resolve_camera(BOUNDS, {
            "position": [1, -6, 2], "target": [1, 1, 2],
            "up": [1, 0, 1], "fov_y_degrees": 52,
        }, 3, 3)
        forward, right, up = camera_basis(camera)
        np.testing.assert_allclose(np.array([forward, right, up]) @
                                   np.array([forward, right, up]).T, np.eye(3), atol=1e-14)
        np.testing.assert_allclose(up, [2 ** -.5, 0, 2 ** -.5])
        origins, rays = camera_rays(camera, 3, 3)
        np.testing.assert_allclose(rays[4], forward, atol=1e-14)
        np.testing.assert_allclose(origins, np.tile(camera["position"], (9, 1)))

    def test_perspective_uses_vertical_fov_and_image_aspect(self):
        camera = resolve_camera(BOUNDS, {"position": [0, -10, 0], "target": [0, 0, 0],
                                        "fov_y_degrees": 90})
        _, rays = camera_rays(camera, 4, 2)
        # First pixel is x=-.75, y=.5 in normalized image coordinates. Width is
        # twice height, so ray direction ratios are (-1.5, 1, .5).
        np.testing.assert_allclose(rays[0] / rays[0, 1], [-1.5, 1, .5], atol=1e-12)

    def test_resolved_camera_is_exactly_idempotent(self):
        cameras = [fit_camera(BOUNDS, "iso"), resolve_camera(BOUNDS, {
            "position": [7, -10, 7], "target": [0, 0, 0], "up": [.2, .3, 1]})]
        for camera in cameras:
            with self.subTest(camera=camera):
                self.assertEqual(resolve_camera(BOUNDS, camera), camera)
                self.assertEqual(resolve_camera(BOUNDS, resolve_camera(BOUNDS, camera)), camera)

    def test_orthographic_vertical_span_and_parallel_rays(self):
        camera = resolve_camera(BOUNDS, {"position": [0, -10, 0], "target": [0, 0, 0],
                                        "projection": "orthographic", "ortho_scale": 4})
        origins, rays = camera_rays(camera, 4, 2)
        np.testing.assert_allclose(origins[0], [-3, -10, 1])
        np.testing.assert_allclose(origins[-1], [3, -10, -1])
        np.testing.assert_allclose(rays, np.tile([0, 1, 0], (8, 1)))

    def test_named_views_fit_all_bounds_corners_in_wide_and_portrait_frames(self):
        corners = np.array(list(itertools.product(*zip(*BOUNDS))))
        for width, height in ((400, 160), (160, 400)):
            for view in ("front", "right", "top", "iso"):
                with self.subTest(view=view, size=(width, height)):
                    camera = fit_camera(BOUNDS, view, width, height)
                    forward, right, up = camera_basis(camera)
                    relative = corners - camera["position"]
                    z = relative @ forward
                    self.assertTrue(np.all(z > 0))
                    if camera["projection"] == "orthographic":
                        half_y = camera["ortho_scale"] / 2
                    else:
                        half_y = z * math.tan(math.radians(camera["fov_y_degrees"]) / 2)
                    self.assertTrue(np.all(np.abs(relative @ up) < half_y))
                    self.assertTrue(np.all(np.abs(relative @ right) < half_y * width / height))

    def test_named_top_has_nonparallel_up(self):
        camera = resolve_camera(BOUNDS, {"view": "top"})
        forward, right, up = camera_basis(camera)
        np.testing.assert_allclose(forward, [0, 0, -1])
        np.testing.assert_allclose(right, [1, 0, 0])
        np.testing.assert_allclose(up, [0, 1, 0])

    def test_legacy_orbit_formula_and_clamping_remain_supported(self):
        camera = resolve_camera(BOUNDS, {"yaw": .4, "pitch": 20, "zoom": 20})
        center = np.mean(BOUNDS, axis=0)
        radius = np.linalg.norm(np.subtract(BOUNDS[1], BOUNDS[0])) * .5
        expected = center + radius * 2.6 * 4 * np.array([
            math.sin(.4) * math.cos(1.35), -math.cos(.4) * math.cos(1.35), math.sin(1.35)])
        np.testing.assert_allclose(camera["position"], expected)
        self.assertEqual(camera["fov_y_degrees"], 38)

    def test_invalid_cameras_are_rejected(self):
        valid = {"position": [0, -10, 0], "target": [0, 0, 0]}
        invalid = [None, [], {"position": [0, 0, 0]},
                   {**valid, "position": [0, 0, 0]},
                   {**valid, "up": [0, 1, 0]}, {**valid, "up": [0, 0, 0]},
                   {**valid, "position": [math.nan, 0, 0]},
                   {**valid, "projection": "fish_eye"},
                   {**valid, "projection": "orthographic"},
                   {**valid, "projection": "orthographic", "ortho_scale": 0},
                   {**valid, "fov_y_degrees": 180}, {**valid, "fov_y_degrees": True},
                   {**valid, "yaw": 1}, {"view": "front", "zoom": 1},
                   {"yaw": math.inf}, {"pitch": "0.4"}, {"view": "rear"}]
        for camera in invalid:
            if camera is None:  # None is intentionally the legacy default.
                continue
            with self.subTest(camera=camera), self.assertRaises(SceneError):
                resolve_camera(BOUNDS, camera)

    def test_invalid_image_dimensions_are_rejected(self):
        for width, height in ((True, 100), (0, 100), (100.5, 100), (8192, 8192)):
            with self.subTest(size=(width, height)), self.assertRaises(SceneError):
                fit_camera(BOUNDS, "front", width, height)


class HeadlessPreviewTests(unittest.TestCase):
    def make_scene(self, camera=None, offset=0):
        document = {"version": 1, "bounds": [[offset-2, -2, -2], [offset+2, 2, 2]],
                    "root": {"type": "sphere", "radius": 1, "center": [offset, 0, 0]}}
        if camera is not None:
            document["camera"] = camera
        return Scene.from_dict(document)

    def test_saved_camera_is_used_and_explicit_override_wins(self):
        scene = self.make_scene({"view": "front"})
        png, stats = render_cpu(scene, width=96, height=64)
        self.assertEqual(stats["camera"], fit_camera(scene.bounds, "front", 96, 64))
        self.assertGreater(stats["hits"], 500)
        with Image.open(BytesIO(png)) as image:
            self.assertEqual(image.size, (96, 64))
        _, override = render_cpu(scene, {"view": "top"}, width=96, height=64)
        self.assertEqual(override["camera"], fit_camera(scene.bounds, "top", 96, 64))

    def test_preview_pixels_repeat_for_identical_camera(self):
        scene = self.make_scene()
        camera = fit_camera(scene.bounds, "iso", 96, 64)
        first, a = render_cpu(scene, camera, 96, 64)
        second, b = render_cpu(scene, camera, 96, 64)
        self.assertEqual(first, second)
        self.assertEqual(a["hits"], b["hits"])
        self.assertEqual(a["camera"], b["camera"])

    def test_inside_camera_finds_exit_surface(self):
        camera = {"position": [0, 0, 0], "target": [0, 1, 0], "fov_y_degrees": 38}
        _, stats = render_cpu(self.make_scene(), camera, 64, 64)
        self.assertEqual(stats["hits"], 64 * 64)
        self.assertEqual(stats["unresolved_rays"], 0)
        self.assertGreater(stats["steps"], 1)

    def test_parallel_rays_outside_bounds_do_not_hit(self):
        camera = {"position": [0, -10, 0], "target": [0, 0, 0],
                  "projection": "orthographic", "ortho_scale": 8}
        _, stats = render_cpu(self.make_scene(), camera, 64, 64)
        # Analytic projected area: pi * (64 / 8)^2, allowing ray tolerance.
        self.assertLess(abs(stats["hits"] - math.pi * 8**2), 16)

    def test_world_translation_preserves_hit_count(self):
        counts = []
        for offset in (0, 1_000_000):
            scene = self.make_scene(offset=offset)
            _, stats = render_cpu(scene, {"view": "front"}, 96, 64)
            counts.append(stats["hits"])
        self.assertEqual(counts[0], counts[1])


if __name__ == "__main__":
    unittest.main()
