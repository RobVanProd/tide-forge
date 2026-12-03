"""Native glass parameters remain finite, inspectable and reproducible."""
import copy
import unittest

import numpy as np

from forge_core import Scene, SceneError
from forge_core.materials import linear_color, material_parameters, validate_materials


class MaterialTests(unittest.TestCase):
    def test_defaults_preserve_opaque_scenes_and_do_not_mutate_materials(self):
        material = {"name": "Ivory", "color": [.8, .7, .6]}
        original = copy.deepcopy(material)
        values = material_parameters(material)
        self.assertEqual(values["transmission"], 0)
        self.assertEqual(values["ior"], 1.5)
        self.assertEqual(material, original)
        self.assertEqual(validate_materials([material]), [values])

    def test_glass_settings_survive_scene_round_trip(self):
        material = {"name": "Glass", "color": [.94, .99, 1.0],
                    "transmission": 1, "ior": 1.46, "roughness": 0,
                    "metallic": 0, "emission": 0}
        scene = Scene.from_dict({"root": {"type": "sphere"}, "materials": [material]})
        self.assertEqual(scene.document["materials"], [material])
        self.assertEqual(material_parameters(scene.materials[0])["roughness"], 0)
        self.assertEqual(material_parameters(scene.materials[0])["transmission"], 1)

    def test_invalid_material_values_reject_at_the_scene_boundary(self):
        bad_values = {
            "transmission": [-.1, 1.01, True, "1", float("nan"), float("inf")],
            "ior": [.99, 4.01, None, False, "1.5"],
            "roughness": [-.1, 1.1], "metallic": [-.1, 1.1],
            "emission": [-1, 101],
        }
        for key, values in bad_values.items():
            for value in values:
                with self.subTest(key=key, value=value), self.assertRaises(SceneError):
                    Scene.from_dict({"root": {"type": "sphere"}, "materials": [{key: value}]})

    def test_srgb_decoding_preserves_endpoints_and_transfer_curve(self):
        np.testing.assert_allclose(linear_color([0, .04045, 1]), [0, .04045 / 12.92, 1])
        self.assertAlmostEqual(linear_color([.5, .5, .5])[0], .21404114048223255)
        for value in ([-.01, 0, 0], [1.01, 0, 0], [0, 0], [True, 0, 0]):
            with self.subTest(value=value), self.assertRaises(SceneError):
                linear_color(value)


if __name__ == "__main__":
    unittest.main()
