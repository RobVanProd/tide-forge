"""Append-only construction transactions for named native geometry.

Placement repairs keep their narrower contract in :mod:`forge_core.agent`.
Construction can add parts and intent, but never removes or rewrites an existing
part, constraint, feature or route. New parts append to a root union so existing
JSON pointers keep selecting the same geometry.
"""

from __future__ import annotations

import copy

import numpy as np

from .core import _integer, _vector
from .spatial import MAX_PARTS, _name, _part_node


MAX_OPERATIONS = 128
MAX_DECLARATIONS = 512


def construct_document(document, request) -> dict:
    """Return a revised scene after an atomic, append-only transaction.

    ``add_part`` receives geometry in the root union's local coordinates.
    ``duplicate_part`` preserves the source's evaluated placement and inherited
    material, then applies the requested world-space displacement. Copies become
    independent subtrees, except that explicitly named geometry references still
    refer to the same scene definitions. Features and constraints are never
    duplicated implicitly; ``add_features`` and ``add_constraints`` append new
    declarations to the modeling domain.
    """
    # The public API imports this module when dispatching the construction tool.
    # Defer the reverse import so both modules can expose their public functions.
    from .agent import (AgentError, _check_keys, _envelope, _parent_linear,
                        _scene, _select, analyze_document, inspect_document,
                        scene_revision)

    scene = _scene(document)
    inspect_document(scene)
    _check_keys(request, {"expected_revision", "operations", "add_features",
                          "add_constraints", "require_constraints", "resolution"},
                "construction transaction")
    revision = scene_revision(scene)
    if request.get("expected_revision") != revision:
        raise AgentError("stale_revision",
                         "Scene changed or expected_revision is missing; inspect it before constructing",
                         {"actual_revision": revision})

    operations = request.get("operations", [])
    if not isinstance(operations, list) or len(operations) > MAX_OPERATIONS:
        raise AgentError("invalid_operations", "Construction requires an operations array with 0–128 entries")
    additions = {}
    for field in ("add_features", "add_constraints"):
        value = request.get(field, [])
        if not isinstance(value, list) or len(value) > MAX_DECLARATIONS:
            raise AgentError("invalid_declarations", f"{field} must be an array with at most 512 entries")
        additions[field] = value
    if not operations and not any(additions.values()):
        raise AgentError("empty_construction", "Add at least one part, feature or modeling constraint")
    require = request.get("require_constraints", False)
    if not isinstance(require, bool):
        raise AgentError("invalid_request", "require_constraints must be true or false")
    resolution = _integer(request.get("resolution", 24), "resolution", 8, 64)

    if operations:
        if scene.document["root"]["type"] != "union":
            raise AgentError("construction_root",
                             "Part construction requires a root union; author a union and its part paths explicitly before appending")
        if any(part["path"] == "/root" for part in scene.document.get("assembly", {}).get("parts", [])):
            raise AgentError("construction_root",
                             "The root union is itself a named part; register its child subtrees before appending so existing parts stay unchanged")

    updated = copy.deepcopy(scene.document)
    changes = []
    if operations:
        parts = updated.setdefault("assembly", {}).setdefault("parts", [])
        for index, operation in enumerate(operations):
            if not isinstance(operation, dict):
                raise AgentError("invalid_operation", "Each construction operation must be an object")
            kind = operation.get("op")
            if kind == "add_part":
                _check_keys(operation, {"op", "id", "node", "role"}, "add_part operation")
            elif kind == "duplicate_part":
                _check_keys(operation, {"op", "source_part", "id", "delta"}, "duplicate_part operation")
            else:
                raise AgentError("invalid_operation", "Construction supports add_part and duplicate_part")

            new_id = _name(operation.get("id"), "new part id")
            if any(part["id"] == new_id for part in parts):
                raise AgentError("duplicate_part", f"Part ID already exists: {new_id!r}")
            if len(parts) >= MAX_PARTS:
                raise AgentError("part_budget", "Construction is limited to 256 named parts")

            declaration = {"id": new_id, "path": f"/root/children/{len(updated['root']['children'])}"}
            change = {"index": index, "op": kind, "part": new_id, "path": declaration["path"]}
            if kind == "add_part":
                if not isinstance(operation.get("node"), dict):
                    raise AgentError("invalid_node", "add_part requires a native geometry node object")
                node = copy.deepcopy(operation["node"])
                if "role" in operation:
                    declaration["role"] = _name(operation["role"], "new part role")
            else:
                source_id = _name(operation.get("source_part"), "source_part")
                source = next((part for part in parts if part["id"] == source_id), None)
                if source is None:
                    raise AgentError("unknown_part", f"No source part named {source_id!r}")
                delta = _vector(operation.get("delta"), "delta")
                _, _, ancestors = _select(updated, {"part": source_id})
                # _part_node wraps the selected subtree with every ancestor's
                # geometry transform. Remove only its outer root wrapper: the
                # appended node will inherit that same root transform once.
                world_node = copy.deepcopy(_part_node(updated, source["path"], "source_part"))
                node = world_node["child"]
                cursor = node
                for ancestor in ancestors[1:]:
                    if "material" in ancestor:
                        cursor["material"] = ancestor["material"]
                    cursor = cursor["child"]
                local_delta = np.linalg.solve(_parent_linear([updated["root"]]), delta)
                node = {"type": "transform", "translate": local_delta.tolist(), "child": node}
                if "role" in source:
                    declaration["role"] = source["role"]
                change.update(source_part=source_id, delta=delta.tolist(), space="world")

            updated["root"]["children"].append(node)
            parts.append(declaration)
            # Validate references, primitive parameters, expansion and byte
            # budgets after each append. A later failure discards the copy.
            _scene(updated)
            changes.append(change)

    for request_field, domain_field, operation in (
            ("add_features", "features", "add_feature"),
            ("add_constraints", "constraints", "add_constraint")):
        entries = additions[request_field]
        if not entries:
            continue
        existing = updated.setdefault("modeling", {}).setdefault(domain_field, [])
        ids = {entry["id"] for entry in existing}
        if len(existing) + len(entries) > MAX_DECLARATIONS:
            raise AgentError("declaration_budget", f"modeling.{domain_field} is limited to 512 entries")
        for entry in entries:
            if not isinstance(entry, dict):
                raise AgentError("invalid_declarations", f"{request_field} entries must be objects")
            id_ = _name(entry.get("id"), f"new modeling {domain_field} id")
            if id_ in ids:
                raise AgentError("duplicate_declaration", f"Modeling {domain_field} ID already exists: {id_!r}")
            ids.add(id_)
            path = f"/modeling/{domain_field}/{len(existing)}"
            existing.append(copy.deepcopy(entry))
            changes.append({"op": operation, "id": id_, "path": path})

    candidate = _scene(updated)
    analysis = analyze_document(candidate, resolution=resolution)
    if require and analysis["status"] != "pass":
        raise AgentError("constraint_gate", "Construction rejected: every declared constraint must be proven pass",
                         {"candidate_revision": scene_revision(candidate), "analysis": analysis})
    return _envelope(candidate, {"applied": True, "input_revision": revision,
                                 "scene": candidate.document, "changes": changes,
                                 "analysis": analysis})
