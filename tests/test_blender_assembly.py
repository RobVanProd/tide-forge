"""Preflight must refuse a misleading partial Blender representation."""
import copy
import unittest

from forge_core.blender_assembly import assembly_plan
from forge_core.core import SceneError


def fixture():
    return {"root": {"type": "union", "children": [
        {"type": "box", "size": [1, 2, 3], "center": [2, 3, 4], "rotation": [0, 20, 30]},
        {"type": "box", "size": [2, 2, 1], "center": [-3, 0, 0]}]},
        "assembly": {"parts": [{"id": "a", "path": "/root/children/0"},
                                {"id": "b", "path": "/root/children/1"}]}}


class BlenderAssemblyPlanTests(unittest.TestCase):
    def test_complete_assembly_keeps_world_box_geometry(self):
        plan = assembly_plan(fixture())
        self.assertEqual(plan["component_count"], 2)
        self.assertEqual([part["id"] for part in plan["parts"]], ["a", "b"])
        self.assertEqual(plan["parts"][0]["boxes"][0]["center"], [2, 3, 4])
        self.assertEqual(len(plan["parts"][0]["boxes"][0]["vertices"]), 8)

    def test_unnamed_root_geometry_is_rejected(self):
        document = fixture()
        document["assembly"]["parts"].pop()
        with self.assertRaisesRegex(SceneError, "Every root child"):
            assembly_plan(document)

    def test_partial_component_of_a_group_cannot_hide_other_geometry(self):
        document = fixture()
        document["root"]["children"][0] = {"type": "union", "children": [
            copy.deepcopy(document["root"]["children"][0]), {"type": "sphere"}]}
        document["assembly"]["parts"][0]["path"] += "/children/0"
        with self.assertRaisesRegex(SceneError, "Every root child"):
            assembly_plan(document)

    def test_unsupported_solid_does_not_fall_back_to_a_box_proxy(self):
        document = fixture()
        document["root"]["children"][0] = {"type": "sphere"}
        with self.assertRaisesRegex(SceneError, "not an exact box"):
            assembly_plan(document)

    def test_boolean_root_cannot_be_exported_as_independent_operands(self):
        document = fixture()
        document["root"]["type"] = "difference"
        document["assembly"]["parts"] = [{"id": "cut", "path": "/root"}]
        with self.assertRaisesRegex(SceneError, "root union"):
            assembly_plan(document)


if __name__ == "__main__":
    unittest.main()
