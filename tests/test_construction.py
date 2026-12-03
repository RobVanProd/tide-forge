"""Construction safety and world-space preservation regressions."""
from __future__ import annotations

import copy
import unittest

import numpy as np

from forge_core import Scene, SceneError
from forge_core.agent import AgentError, inspect_document, scene_revision
from forge_core.construction import construct_document
from forge_core.spatial import _part_node, _transform


def seed():
    return {"version": 1, "bounds": [[-50, -50, -50], [50, 50, 50]],
            "materials": [{"color": [.8, .8, .8]}, {"color": [.2, .7, .6]}],
            "root": {"type": "union", "children": [
                {"type": "box", "size": [1, 1, 1], "center": [-2, 0, 0]},
                {"type": "box", "size": [1, 1, 1], "center": [2, 0, 0]}]},
            "assembly": {"parts": [{"id": "a", "path": "/root/children/0", "role": "mount"},
                                     {"id": "b", "path": "/root/children/1"}],
                         "constraints": [{"id": "gap", "type": "clearance", "a": "a", "b": "b", "minimum": .5}]}}


def request(document, operations=None, **options):
    return {"expected_revision": scene_revision(document),
            "operations": [] if operations is None else operations, **options}


def add(id_="new", **node):
    return {"op": "add_part", "id": id_, "node": {"type": "sphere", "radius": .25, **node}}


class ConstructionTests(unittest.TestCase):
    def test_append_csg_preserves_existing_geometry_paths_intent_and_inputs(self):
        document = seed()
        document["modeling"] = {"features": [{"id": "a_top", "part": "a", "type": "box_face", "axis": "z", "side": 1}],
                                "constraints": []}
        document["access"] = {"routes": []}
        document["camera"] = {"note": "opaque metadata stays unchanged"}
        pipe = {"type": "difference", "children": [
            {"type": "cylinder", "radius": .4, "height": 2},
            {"type": "cylinder", "radius": .2, "height": 3}]}
        command = request(document, [{"op": "add_part", "id": "pipe", "node": pipe, "role": "conduit"}],
                          require_constraints=True)
        original, original_command = copy.deepcopy(document), copy.deepcopy(command)
        result = construct_document(document, command)
        self.assertEqual(document, original)
        self.assertEqual(command, original_command)
        self.assertEqual(result["scene"]["root"]["children"][:-1], original["root"]["children"])
        self.assertEqual(result["scene"]["root"]["children"][-1], pipe)
        self.assertEqual(result["scene"]["assembly"]["parts"][:-1], original["assembly"]["parts"])
        self.assertEqual(result["scene"]["assembly"]["parts"][-1],
                         {"id": "pipe", "path": "/root/children/2", "role": "conduit"})
        for key in ("modeling", "access", "camera", "materials", "bounds"):
            self.assertEqual(result["scene"][key], original[key])
        self.assertEqual(result["scene"]["assembly"]["constraints"], original["assembly"]["constraints"])
        self.assertEqual(result["analysis"]["status"], "pass")
        self.assertEqual(result["input_revision"], command["expected_revision"])
        self.assertNotEqual(result["revision"], result["input_revision"])
        self.assertEqual(result["revision"], scene_revision(result["scene"]))

    def test_add_part_uses_root_local_coordinates_and_does_not_wrap_root(self):
        document = seed()
        document["root"].update(rotation=[0, 0, 90], scale=[2, 3, 1], center=[1, 2, 3])
        result = construct_document(document, request(document, [
            {"op": "add_part", "id": "marker", "node": {"type": "box", "size": [1, 1, 1], "center": [2, 0, 0]}}]))
        part = next(p for p in inspect_document(result["scene"])["parts"] if p["id"] == "marker")
        np.testing.assert_allclose(np.mean(part["bounds"], axis=0), [1, 6, 3], atol=1e-12)
        self.assertEqual(result["scene"]["root"]["rotation"], [0, 0, 90])
        self.assertEqual(result["scene"]["assembly"]["parts"][0]["path"], "/root/children/0")

    def test_nested_duplicate_obeys_world_delta_under_nonuniform_parents(self):
        document = seed()
        source_node = {"type": "sphere", "radius": .4, "center": [-2, 0, 0], "material": 0}
        nested_union = {"type": "union", "center": [.5, 0, 0], "rotation": [15, 0, 0], "material": 1,
                        "children": [source_node, {"type": "box", "size": [1, 1, 1], "center": [2, 0, 0]}]}
        nested = {"type": "transform", "center": [2, 0, 1], "rotation": [0, 25, 10],
                  "scale": [1, 2, 1], "child": nested_union}
        document["root"].update(rotation=[10, 20, 30], scale=[2, 3, 1], center=[1, 2, 3])
        document["root"]["children"] = [nested, {"type": "box", "center": [-10, 0, 0], "size": [1, 1, 1]}]
        source_path = "/root/children/0/child/children/0"
        document["assembly"] = {"parts": [{"id": "a", "path": source_path, "role": "ornament"},
                                           {"id": "b", "path": "/root/children/1"}], "constraints": []}
        original = copy.deepcopy(document)
        delta = np.array([12., -9., 8.])
        result = construct_document(document, request(document, [
            {"op": "duplicate_part", "source_part": "a", "id": "copy", "delta": delta.tolist()}]))
        self.assertEqual(document, original)
        self.assertEqual(result["scene"]["root"]["children"][:2], original["root"]["children"])
        self.assertEqual(result["scene"]["assembly"]["parts"][-1]["role"], "ornament")
        source = Scene.from_dict({**document, "root": _part_node(document, source_path, "source")})
        copied = Scene.from_dict({**result["scene"], "root": _part_node(result["scene"], "/root/children/2", "copy")})
        points = np.random.default_rng(73).normal(size=(80, 3)) * 5
        np.testing.assert_allclose(copied.sample(points + delta), source.sample(points), rtol=2e-12, atol=2e-12)
        center = np.zeros(3)
        for node in reversed([document["root"], nested, nested_union, source_node]):
            linear, translation, _ = _transform(node)
            center = linear @ center + translation
        _, materials = Scene.from_dict(result["scene"]).sample_with_material([center, center + delta])
        np.testing.assert_array_equal(materials, [1, 1])

    def test_duplicate_does_not_copy_features_constraints_or_routes(self):
        document = seed()
        document["modeling"] = {"features": [{"id": "top", "part": "a", "type": "box_face", "axis": "z", "side": 1}],
                                "constraints": []}
        document["access"] = {"routes": []}
        result = construct_document(document, request(document, [
            {"op": "duplicate_part", "source_part": "a", "id": "copy", "delta": [0, 3, 0]}]))
        self.assertEqual(result["scene"]["modeling"], document["modeling"])
        self.assertEqual(result["scene"]["access"], document["access"])
        self.assertEqual(result["scene"]["assembly"]["constraints"], document["assembly"]["constraints"])

    def test_later_operation_can_duplicate_a_part_added_in_same_transaction(self):
        document = seed()
        result = construct_document(document, request(document, [add("a_new", center=[0, 4, 0]),
            {"op": "duplicate_part", "source_part": "a_new", "id": "another", "delta": [0, 2, 0]}]))
        parts = inspect_document(result["scene"])["parts"]
        np.testing.assert_allclose(np.mean(parts[-1]["bounds"], axis=0), [0, 6, 0])
        self.assertEqual([p["path"] for p in parts], [f"/root/children/{i}" for i in range(4)])

    def test_construct_and_declare_new_geometry_in_one_guarded_transaction(self):
        document = seed()
        result = construct_document(document, request(document, [add("marker", center=[0, 3, 0])],
            add_features=[{"id": "left", "part": "a", "type": "declared", "point": [0, 0, 0]},
                          {"id": "new_center", "part": "marker", "type": "sphere_center"}],
            add_constraints=[{"id": "offset", "type": "distance", "a": "left", "b": "new_center",
                              "minimum": 3.6, "maximum": 3.7}], require_constraints=True))
        self.assertEqual(result["analysis"]["status"], "pass")
        self.assertEqual(len(result["scene"]["modeling"]["features"]), 2)
        self.assertEqual(result["scene"]["modeling"]["constraints"][0]["id"], "offset")
        self.assertNotIn("modeling", document)

    def test_intent_only_transaction_can_describe_a_nonunion_existing_part(self):
        document = {"root": {"type": "sphere", "radius": 1},
                    "assembly": {"parts": [{"id": "sphere", "path": "/root"}]}}
        result = construct_document(document, request(document, add_features=[
            {"id": "center", "part": "sphere", "type": "sphere_center"}]))
        self.assertEqual(result["scene"]["root"], document["root"])
        self.assertEqual(result["scene"]["assembly"], document["assembly"])
        self.assertEqual(result["analysis"]["status"], "unconstrained")
        omitted_operations = {"expected_revision": scene_revision(document), "add_features": [
            {"id": "center", "part": "sphere", "type": "sphere_center"}]}
        self.assertEqual(construct_document(document, omitted_operations)["scene"], result["scene"])

    def test_existing_feature_and_constraint_declarations_remain_verbatim(self):
        document = seed()
        document["modeling"] = {"features": [
            {"id": "left", "part": "a", "type": "declared", "point": [0, 0, 0]},
            {"id": "right", "part": "b", "type": "declared", "point": [0, 0, 0]}],
            "constraints": [{"id": "separation", "type": "distance", "a": "left", "b": "right", "minimum": 4, "maximum": 4}]}
        result = construct_document(document, request(document,
            add_features=[{"id": "top", "part": "a", "type": "box_face", "axis": "z", "side": 1}],
            add_constraints=[{"id": "height", "type": "distance", "a": "left", "b": "top", "minimum": .5, "maximum": .5}]))
        for field in ("features", "constraints"):
            self.assertEqual(result["scene"]["modeling"][field][:-1], document["modeling"][field])
        # Exact zero-width target intervals remain numerically unresolved; the
        # construction operation must preserve them instead of widening them.
        self.assertEqual(result["analysis"]["status"], "unknown")

    def test_failed_gate_leaves_geometry_and_intent_unchanged(self):
        document = seed()
        original = copy.deepcopy(document)
        with self.assertRaises(AgentError) as caught:
            construct_document(document, request(document, [add("marker", center=[0, 3, 0])],
                add_features=[{"id": "left", "part": "a", "type": "declared", "point": [0, 0, 0]},
                              {"id": "new_center", "part": "marker", "type": "sphere_center"}],
                add_constraints=[{"id": "too_far", "type": "coincident", "a": "left", "b": "new_center", "tolerance": .01}],
                require_constraints=True))
        self.assertEqual(caught.exception.code, "constraint_gate")
        self.assertEqual(caught.exception.details["analysis"]["status"], "fail")
        self.assertEqual(document, original)

    def test_late_invalid_operation_is_atomic(self):
        document = seed()
        original = copy.deepcopy(document)
        command = request(document, [add("good"), add("bad", radius=-1)])
        original_command = copy.deepcopy(command)
        with self.assertRaises(SceneError):
            construct_document(document, command)
        self.assertEqual(document, original)
        self.assertEqual(command, original_command)

    def test_missing_or_stale_revision_rejects(self):
        document = seed()
        for revision in (None, "0" * 64):
            with self.subTest(revision=revision), self.assertRaises(AgentError) as caught:
                construct_document(document, {"expected_revision": revision, "operations": [add()]})
            self.assertEqual(caught.exception.code, "stale_revision")

    def test_root_wrapping_and_modifying_a_named_root_are_refused(self):
        for document in ({"root": {"type": "sphere"}},
                         {**seed(), "assembly": {"parts": [{"id": "whole", "path": "/root"}]}}):
            original = copy.deepcopy(document)
            with self.subTest(root=document["root"]["type"]), self.assertRaises(AgentError) as caught:
                construct_document(document, request(document, [add()]))
            self.assertEqual(caught.exception.code, "construction_root")
            self.assertEqual(document, original)

    def test_duplicate_part_ids_and_missing_sources_are_refused(self):
        document = seed()
        operations = [[add("a")], [add("same"), add("same")],
                      [{"op": "duplicate_part", "source_part": "missing", "id": "new", "delta": [0, 0, 1]}]]
        for ops in operations:
            with self.subTest(operations=ops), self.assertRaises(AgentError):
                construct_document(document, request(document, ops))

    def test_invalid_names_references_and_unknown_fields_reject(self):
        document = seed()
        bad = [add(" "), add("x" * 161), {**add(), "role": ""},
               {"op": "add_part", "id": "bad", "node": {"type": "ref", "ref": "missing"}},
               {**add(), "drop_constraints": True},
               {"op": "duplicate_part", "source_part": "a", "id": "new", "delta": [True, 0, 0]},
               {"op": "remove_part", "id": "a"}]
        for operation in bad:
            with self.subTest(operation=operation), self.assertRaises(SceneError):
                construct_document(document, request(document, [operation]))

    def test_empty_invalid_and_oversized_requests_reject(self):
        document = seed()
        cases = [request(document), request(document, [add(str(i)) for i in range(129)]),
                 request(document, add_features=None), request(document, add_constraints=[{}] * 513),
                 request(document, [add()], require_constraints=1),
                 request(document, [add()], resolution=True), request(document, [add()], remove_constraints=[])]
        for command in cases:
            with self.subTest(keys=list(command)), self.assertRaises(SceneError):
                construct_document(document, command)

    def test_256_part_budget_and_document_byte_budget_reject(self):
        document = seed()
        document["root"]["children"] = [{"type": "sphere", "radius": .1, "center": [i / 10, 0, 0]} for i in range(256)]
        document["assembly"] = {"parts": [{"id": str(i), "path": f"/root/children/{i}"} for i in range(256)]}
        with self.assertRaises(AgentError) as caught:
            construct_document(document, request(document, [add()]))
        self.assertEqual(caught.exception.code, "part_budget")
        document = seed()
        with self.assertRaises(AgentError) as caught:
            construct_document(document, request(document, [add(note="x" * (512 * 1024))]))
        self.assertEqual(caught.exception.code, "document_budget")

    def test_duplicate_modeling_ids_and_dangling_new_references_reject(self):
        document = seed()
        feature = {"id": "existing", "part": "a", "type": "box_face", "axis": "z", "side": 1}
        document["modeling"] = {"features": [feature], "constraints": []}
        cases = [{"add_features": [feature]},
                 {"add_features": [{**feature, "id": "new"}, {**feature, "id": "new"}]},
                 {"add_features": [{**feature, "id": "new", "part": "missing"}]},
                 {"add_constraints": [{"id": "new", "type": "coincident", "a": "existing", "b": "missing", "tolerance": 0}]}]
        for options in cases:
            original = copy.deepcopy(document)
            with self.subTest(options=options), self.assertRaises(SceneError):
                construct_document(document, request(document, **options))
            self.assertEqual(document, original)


if __name__ == "__main__":
    unittest.main()
