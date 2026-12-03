"""Stateless, bounded tools for an inspect/check/edit/render agent loop.

Scenes remain plain data. Edits return a new document and never mutate the
input, write a file, evaluate expressions, or change a declared constraint.
The CLI and MCP transport use this same API.
"""

from __future__ import annotations

import copy
import hashlib
import json
from typing import Any

import numpy as np

from .core import Scene, SceneError, _integer, _rotation, _vector, validate_scene


API_VERSION = 1
MAX_DOCUMENT_BYTES = 512 * 1024
MAX_OPERATIONS = 128
MAX_PROBE_POINTS = 4096
MAX_PROBE_WORK = 4_000_000

# Structural changes are deliberately separate from a placement transaction:
# a repair must not "succeed" by deleting the failing part or its constraint.
EDIT_FIELDS = frozenset({
    "center", "translate", "rotation", "scale", "material", "cut_material",
    "size", "radius", "major_radius", "minor_radius", "height", "radii",
    "radius_bottom", "radius_top", "normal", "offset", "step", "count", "centered",
    "profile", "path", "closed",
})
COMMON_FIELDS = frozenset({"center", "translate", "rotation", "scale", "material"})
SHAPE_FIELDS = {
    "sphere": {"radius"}, "box": {"size", "radius"},
    "rounded_box": {"size", "radius"}, "torus": {"major_radius", "minor_radius"},
    "cylinder": {"radius", "height"},
    "cone": {"radius_bottom", "radius_top", "height"},
    "capped_cone": {"radius_bottom", "radius_top", "height"},
    "ellipsoid": {"radii"}, "plane": {"normal", "offset"},
    "smooth_union": {"radius"}, "difference": {"cut_material"},
    "array": {"step", "count", "centered"},
    "extrude": {"profile", "height"}, "revolve": {"profile"},
    "sweep": {"path", "radius", "closed"},
}


class AgentError(SceneError):
    """An actionable tool error, including diagnostics for a rejected edit."""

    def __init__(self, code: str, message: str, details: Any = None):
        super().__init__(message)
        self.code = code
        self.details = details

    def as_dict(self):
        result = {"error": {"code": self.code, "message": str(self)}}
        if self.details is not None:
            result["error"]["details"] = self.details
        return result


def _json_bytes(document) -> bytes:
    try:
        return json.dumps(document, sort_keys=True, separators=(",", ":"),
                          ensure_ascii=True, allow_nan=False).encode("utf-8")
    except (TypeError, ValueError, OverflowError, RecursionError) as error:
        raise AgentError("invalid_json", "Document must contain finite JSON data") from error


def _scene(value) -> Scene:
    document = value.document if isinstance(value, Scene) else value
    if len(_json_bytes(document)) > MAX_DOCUMENT_BYTES:
        raise AgentError("document_budget", "Agent scenes are limited to 512 KiB of compact JSON")
    # Scene.document is public and can be changed after compilation. Recompile
    # at this boundary so revision, inspection and sampled geometry agree.
    return Scene.from_dict(document)


def scene_revision(scene) -> str:
    """Canonical document SHA-256, including camera and assembly intent."""
    return hashlib.sha256(_json_bytes(_scene(scene).document)).hexdigest()


def _envelope(scene: Scene, result: dict) -> dict:
    return {"api_version": API_VERSION, "revision": scene_revision(scene), **result}


def _escape(token):
    return token.replace("~", "~0").replace("/", "~1")


def _inventory(document):
    stack = [(document["root"], "/root", [])]
    stack.extend((node, "/objects/" + _escape(name), [])
                 for name, node in document.get("objects", {}).items())
    count = 0
    while stack:
        node, path, ancestors = stack.pop()
        count += 1
        if count > 4096 or len(ancestors) > 48:
            raise AgentError("inventory_budget", "Node inventory exceeds its 4096-node/48-level budget")
        if not isinstance(node, dict) or not isinstance(node.get("type"), str):
            raise AgentError("invalid_node", f"Invalid node at {path}")
        yield node, path, ancestors
        kind = node["type"]
        if kind in ("transform", "array") and "child" in node:
            stack.append((node["child"], path + "/child", ancestors + [node]))
        children = node.get("children", []) if kind in ("union", "intersection", "difference", "smooth_union") else []
        if not isinstance(children, list):
            raise AgentError("invalid_node", f"children must be an array at {path}")
        for i in range(len(children) - 1, -1, -1):
            stack.append((children[i], f"{path}/children/{i}", ancestors + [node]))


def inspect_document(document) -> dict:
    from .spatial import inspect_scene
    from .profiles import inspect_profiles, node_measurements
    from .materials import material_parameters
    scene = _scene(document)
    spatial = inspect_scene(scene)
    nodes = [{"path": path, "type": node["type"],
              "parameters": {key: copy.deepcopy(value) for key, value in node.items()
                             if key not in ("child", "children")},
              "editable_fields": sorted(COMMON_FIELDS | SHAPE_FIELDS.get(node["type"], set()))}
             for node, path, _ in _inventory(scene.document)]
    for entry, (node, _, _) in zip(nodes, _inventory(scene.document)):
        if node["type"] in ("extrude", "revolve", "sweep"):
            entry["construction_geometry"] = node_measurements(node, scene._profiles)
    result = {
        **spatial, "nodes": nodes, "geometry": validate_scene(scene),
        "profiles": inspect_profiles(scene),
        "material_parameters": [{"index": index, **material_parameters(material, index)}
                                for index, material in enumerate(scene.materials)],
        "render_scope": {"preview": "opaque solid-shading preview; no transmission or refracted rays",
                         "cycles": "native materials support transmission and index of refraction",
                         "diagnostics": "opaque first geometry surface, including glass; never a refracted beauty-render pick"},
        "coordinates": {"up": "Z", "length": "scene units (no implied physical scale)",
                        "rotation": "XYZ degrees; local-to-parent Rz @ Ry @ Rx",
                        "primitive_axis": "cylinder, cone, torus and revolve: local Y; extrusion along local Y",
                        "size": "full box dimensions", "field": "negative inside"},
    }
    if "access" in scene.document:
        from .access import inspect_access
        result["access"] = inspect_access(scene)
    if "modeling" in scene.document:
        from .modeling import inspect_modeling
        result["modeling"] = inspect_modeling(scene)
    return _envelope(scene, result)


def analyze_document(document, resolution=24) -> dict:
    from .spatial import analyze_scene
    scene = _scene(document)
    result = analyze_scene(scene, resolution=resolution)
    domains = []
    if "access" in scene.document:
        from .access import analyze_access
        domains.append(("access", analyze_access(scene)))
    if "modeling" in scene.document:
        from .modeling import analyze_modeling
        domains.append(("modeling", analyze_modeling(scene)))
    if domains:
        result["spatial_summary"] = dict(result["summary"])
        result["results"] = [{**entry, "domain": "spatial"} for entry in result["results"]]
    for domain, analysis in domains:
        result[domain] = analysis
        result["results"].extend({**entry, "domain": domain} for entry in analysis["results"])
        result["summary"] = {key: result["summary"].get(key, 0) + analysis["summary"].get(key, 0)
                             for key in ("total", "pass", "fail", "unknown")}
        counts = result["summary"]
        result["status"] = ("fail" if counts["fail"] else "unknown" if counts["unknown"]
                            else "pass" if counts["total"] else "unconstrained")
        result["limitations"] = list(dict.fromkeys(result["limitations"] + analysis.get("limitations", [])))
    return _envelope(scene, result)


def construct_document(document, request):
    """Append named geometry and new intent without rebinding existing parts."""
    from .construction import construct_document as construct
    return construct(document, request)


def feedback_document(document, resolution=24):
    """Return actionable measurements and explicit gaps in declared coverage."""
    from .feedback import feedback_document as feedback
    return feedback(document, resolution=resolution)


def probe_document(document, points) -> dict:
    scene = _scene(document)
    if not isinstance(points, list) or not 1 <= len(points) <= MAX_PROBE_POINTS:
        raise AgentError("probe_budget", f"points must contain 1–{MAX_PROBE_POINTS} XYZ positions")
    if len(points) * scene.primitive_work > MAX_PROBE_WORK:
        raise AgentError("probe_budget", "Point count × expanded primitive work exceeds 4,000,000")
    positions = np.array([_vector(p, "point") for p in points])
    values, materials = scene.sample_with_material(positions)
    if not np.isfinite(values).all():
        raise AgentError("nonfinite_field", "Scene produced non-finite field values")
    return _envelope(scene, {
        "points": positions.tolist(), "field_values": values.tolist(),
        "inside": (values < 0).tolist(), "material_ids": materials.tolist(),
        "semantics": "Negative inside; field magnitudes may be conservative bounds, not exact distances",
    })


def _check_keys(value, allowed, label):
    if not isinstance(value, dict):
        raise AgentError("invalid_request", f"{label} must be an object")
    extra = set(value) - set(allowed)
    if extra:
        raise AgentError("invalid_request", f"Unsupported {label} fields: {', '.join(sorted(extra))}")


def _select(document, operation):
    has_part, has_path = "part" in operation, "path" in operation
    if has_part == has_path:
        raise AgentError("invalid_selector", "Select exactly one part ID or node path")
    path = operation.get("path")
    if has_part:
        parts = document.get("assembly", {}).get("parts", [])
        matches = [part for part in parts if part.get("id") == operation["part"]]
        if len(matches) != 1:
            raise AgentError("unknown_part", f"Part ID must select exactly one part: {operation['part']!r}")
        path = matches[0]["path"]
    if not isinstance(path, str):
        raise AgentError("invalid_selector", "A node path must be a JSON Pointer string")
    for node, candidate, ancestors in _inventory(document):
        if candidate == path:
            return node, path, ancestors
    raise AgentError("unknown_path", f"No scene node at {path!r}")


def _parent_linear(ancestors):
    result = np.eye(3)
    for parent in ancestors:
        if parent["type"] == "array":
            raise AgentError("ambiguous_world_edit", "An array prototype has multiple world occurrences; edit it in local space")
        scale = parent.get("scale", 1)
        scale = np.asarray(scale if isinstance(scale, list) else [scale] * 3, dtype=float)
        result = result @ _rotation(np.array(parent.get("rotation", [0, 0, 0]), dtype=float)) @ np.diag(scale)
    if not np.isfinite(result).all() or np.linalg.cond(result) > 1e12:
        raise AgentError("singular_parent", "Parent transform is too ill-conditioned for a world-space edit")
    return result


def apply_transaction(document, request) -> dict:
    """Apply a guarded batch to a copy; reject the whole batch on any error.

    ``set`` uses parent-local values. ``translate`` adds a displacement in
    parent-local or world coordinates. World translation accounts for every
    ancestor rotation and scale. Constraints are checked only after all edits.
    """
    from .spatial import inspect_scene
    scene = _scene(document)
    inspect_scene(scene)  # validate all selectors and declarations first
    _check_keys(request, {"expected_revision", "operations", "require_constraints", "resolution"}, "transaction")
    revision = scene_revision(scene)
    if request.get("expected_revision") != revision:
        raise AgentError("stale_revision", "Scene changed or expected_revision is missing; inspect it before editing",
                         {"actual_revision": revision})
    operations = request.get("operations")
    if not isinstance(operations, list) or not 1 <= len(operations) <= MAX_OPERATIONS:
        raise AgentError("invalid_operations", "A transaction requires 1–128 operations")
    require = request.get("require_constraints", False)
    if not isinstance(require, bool):
        raise AgentError("invalid_request", "require_constraints must be true or false")
    # Validate resolution even for transactions with no sampling constraints.
    resolution = _integer(request.get("resolution", 24), "resolution", 8, 64)
    updated = copy.deepcopy(scene.document)
    changes = []
    for index, operation in enumerate(operations):
        _check_keys(operation, {"op", "part", "path", "values", "delta", "space"}, "operation")
        node, path, ancestors = _select(updated, operation)
        before = {key: copy.deepcopy(value) for key, value in node.items() if key in EDIT_FIELDS}
        if operation.get("op") == "set":
            if "delta" in operation or "space" in operation:
                raise AgentError("invalid_operation", "set accepts values, not delta or space")
            values = operation.get("values")
            if not isinstance(values, dict) or not values:
                raise AgentError("invalid_operation", "set requires a nonempty values object")
            allowed = COMMON_FIELDS | SHAPE_FIELDS.get(node["type"], set())
            if not set(values) <= allowed:
                raise AgentError("invalid_field", f"Unsupported fields for {node['type']}: {sorted(set(values) - allowed)}")
            if "center" in values and "translate" in values:
                raise AgentError("invalid_field", "Set center or translate, never both")
            if "translate" in values:
                node.pop("center", None)
            if "center" in values:
                node.pop("translate", None)
            node.update(copy.deepcopy(values))
        elif operation.get("op") == "translate":
            if "values" in operation:
                raise AgentError("invalid_operation", "translate accepts delta and space, not values")
            displacement = _vector(operation.get("delta"), "delta")
            space = operation.get("space", "world")
            if space not in ("world", "local"):
                raise AgentError("invalid_operation", "Translation space must be world or local")
            if space == "world":
                if not path.startswith("/root"):
                    raise AgentError("ambiguous_world_edit", "A named definition has no unique world frame; edit it in local space")
                displacement = np.linalg.solve(_parent_linear(ancestors), displacement)
            previous = _vector(node.get("translate", node.get("center", [0, 0, 0])), "translate")
            node.pop("center", None)
            node["translate"] = (previous + displacement).tolist()
        else:
            raise AgentError("invalid_operation", "Supported operations are set and translate")
        # Check even an unused named definition, which the root compiler would
        # otherwise never visit. The original graph is still untouched.
        Scene.from_dict({**updated, "root": node})
        changes.append({"index": index, "part": operation.get("part"), "path": path,
                        "before": before, "after": {key: copy.deepcopy(value) for key, value in node.items() if key in EDIT_FIELDS}})
    candidate = _scene(updated)
    analysis = analyze_document(candidate, resolution=resolution)
    if require and analysis["status"] != "pass":
        raise AgentError("constraint_gate", "Transaction rejected: every declared constraint must be proven pass",
                         {"candidate_revision": scene_revision(candidate), "analysis": analysis})
    return _envelope(candidate, {"applied": True, "input_revision": revision,
                                 "scene": candidate.document, "changes": changes, "analysis": analysis})


def preview_document(document, camera=None, view=None, width=320, height=240, refined=False):
    from .camera import fit_camera
    from .preview import render_cpu
    scene = _scene(document)
    width, height = _integer(width, "width", 64, 960), _integer(height, "height", 64, 720)
    if width * height > 480_000 or width * height * scene.primitive_work > 12_000_000:
        raise AgentError("preview_budget", "Preview exceeds 480,000 pixels or 12,000,000 pixel × primitive work")
    if scene.primitive_work > 256:
        raise AgentError("preview_budget", "Agent preview supports up to 256 expanded primitive evaluations; reduce image size to stay within the pixel work budget")
    if not isinstance(refined, bool):
        raise AgentError("invalid_request", "refined must be true or false")
    if camera is not None and view is not None:
        raise AgentError("invalid_camera", "Provide camera or view, not both")
    if view is not None:
        camera = fit_camera(scene.bounds, view=view, width=width, height=height)
    png, stats = render_cpu(scene, camera=camera, width=width, height=height, refined=refined)
    return png, _envelope(scene, {"renderer": "NumPy CPU ray marcher", "gpu": False, **stats})


def diagnostics_document(document, camera=None, view=None, width=320, height=240,
                         backend="analytic", mesh_resolution=64):
    """Diagnostic buffers with a revision/camera/backend-bound frame token."""
    from .diagnostic_io import display_metadata
    scene = _scene(document)
    if backend not in ("analytic", "mesh"):
        raise AgentError("invalid_backend", "backend must be analytic or mesh")
    from .mesh_diagnostics import _resolution
    mesh_resolution = _resolution(mesh_resolution)
    width, height = _integer(width, "width", 64, 960), _integer(height, "height", 64, 720)
    if width * height > 480_000:
        raise AgentError("diagnostic_budget", "Diagnostics are limited to 480,000 pixels")
    if backend == "mesh":
        from .mesh_diagnostics import render_diagnostics
        buffers, result = render_diagnostics(scene, camera=camera, view=view, width=width, height=height,
                                             mesh_resolution=mesh_resolution)
    else:
        from .diagnostics import render_diagnostics
        buffers, result = render_diagnostics(scene, camera=camera, view=view, width=width, height=height)
    revision = scene_revision(scene)
    frame = {"version": 1, "revision": revision, "camera": copy.deepcopy(result["camera"]),
             "width": width, "height": height}
    if backend == "mesh":
        frame.update(version=2, backend="mesh", mesh_resolution=mesh_resolution,
                     mesh_sha256=result["mesh_sha256"])
    frame["id"] = hashlib.sha256(_json_bytes(frame)).hexdigest()
    display = display_metadata(buffers)
    if backend == "mesh":
        display["normals"]["kind"] = "sampled triangle facet normal oriented by native field sided probes"
        display["depth"]["scope"] = "distance to the sampled mesh; not exact continuous geometry"
    return buffers, _envelope(scene, {**result, "frame": frame,
                                     "display": display})


def diagnostic_preview_document(document, camera=None, view=None, width=320, height=240, channel="parts",
                                backend="analytic", mesh_resolution=64):
    from .diagnostic_io import CHANNELS, diagnostic_png
    if not isinstance(channel, str) or channel not in CHANNELS:
        raise AgentError("invalid_channel", f"channel must be one of {', '.join(CHANNELS)}")
    buffers, result = diagnostics_document(document, camera=camera, view=view, width=width, height=height,
                                          backend=backend, mesh_resolution=mesh_resolution)
    return diagnostic_png(buffers, result, channel), {**result, "channel": channel}


def pick_document(document, frame, pixel):
    """Resolve a saved diagnostic pixel without silently changing its frame.

    The checksum detects accidental frame edits; it is not an authentication
    token. The scene is recompiled and the ray is recomputed at every call.
    """
    scene = _scene(document)
    keys = {"version", "revision", "camera", "width", "height", "id"}
    version = frame.get("version") if isinstance(frame, dict) else None
    if type(version) is int and version == 2:
        keys |= {"backend", "mesh_resolution", "mesh_sha256"}
    _check_keys(frame, keys, "frame")
    if set(frame) != keys or type(version) is not int or version not in (1, 2):
        raise AgentError("invalid_frame", "Use the complete unmodified frame returned by tide_diagnostics")
    if version == 2:
        from .mesh_diagnostics import _resolution
        if frame["backend"] != "mesh":
            raise AgentError("invalid_frame", "Version-2 frames require the mesh backend")
        _resolution(frame["mesh_resolution"])
        digest = frame["mesh_sha256"]
        if not isinstance(digest, str) or len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
            raise AgentError("invalid_frame", "Mesh frame requires a SHA-256 surface identity")
    if frame["revision"] != scene_revision(scene):
        raise AgentError("stale_revision", "Diagnostic frame belongs to a different scene revision; regenerate diagnostics",
                         {"actual_revision": scene_revision(scene), "frame_revision": frame["revision"]})
    expected = hashlib.sha256(_json_bytes({key: value for key, value in frame.items() if key != "id"})).hexdigest()
    if not isinstance(frame["id"], str) or frame["id"] != expected:
        raise AgentError("invalid_frame", "Diagnostic frame checksum changed; regenerate diagnostics")
    width = _integer(frame["width"], "frame width", 64, 960)
    height = _integer(frame["height"], "frame height", 64, 720)
    if width * height > 480_000:
        raise AgentError("diagnostic_budget", "Diagnostic frame exceeds 480,000 pixels")
    if not isinstance(pixel, list) or len(pixel) != 2 or any(type(v) is not int for v in pixel):
        raise AgentError("invalid_pixel", "pixel must contain two integer coordinates [x, y]")
    x, y = pixel
    if not 0 <= x < width or not 0 <= y < height:
        raise AgentError("invalid_pixel", "Pixel is outside the saved diagnostic frame")
    if version == 2:
        from .mesh_diagnostics import pick_pixel
        result = pick_pixel(scene, x=x, y=y, camera=frame["camera"], width=width, height=height,
                            mesh_resolution=frame["mesh_resolution"], expected_mesh_sha256=frame["mesh_sha256"])
    else:
        from .diagnostics import pick_pixel
        result = pick_pixel(scene, x=x, y=y, camera=frame["camera"], width=width, height=height)
    return _envelope(scene, {**result, "frame_id": frame["id"], "pixel": pixel})


def tool_definitions() -> list[dict]:
    """Discoverable MCP tool schemas; same data is exposed by CLI schema."""
    scene = {"type": "object", "description": "Complete native version-1 Tide Forge scene JSON"}
    selector = {"part": {"type": "string", "description": "assembly part ID"},
                "path": {"type": "string", "description": "Exact node path from inspect"}}
    vector = {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3}
    operation = {"type": "object", "additionalProperties": False, "properties": {
        "op": {"enum": ["set", "translate"]}, **selector,
        "values": {"type": "object", "minProperties": 1,
                   "description": "Geometry fields listed by inspect; values are parent-local"},
        "delta": vector, "space": {"enum": ["world", "local"], "default": "world"}},
        "required": ["op"], "oneOf": [{"required": ["part"]}, {"required": ["path"]}]}
    request = {"type": "object", "additionalProperties": False, "properties": {
        "expected_revision": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
        "operations": {"type": "array", "items": operation, "minItems": 1, "maxItems": MAX_OPERATIONS},
        "require_constraints": {"type": "boolean", "default": False},
        "resolution": {"type": "integer", "minimum": 8, "maximum": 64, "default": 24}},
        "required": ["expected_revision", "operations"]}
    modeling_name = {"type": "string", "minLength": 1, "maxLength": 160, "pattern": r"\S"}
    modeling_vector = {"type": "array", "minItems": 3, "maxItems": 3,
                       "items": {"type": "number", "minimum": -1e9, "maximum": 1e9}}
    modeling_distance = {"type": "number", "minimum": 0, "maximum": 1e9,
                         "description": "Finite distance in scene units"}
    modeling_angle = {"type": "number", "minimum": 0, "maximum": 180,
                      "description": "Finite angle tolerance in degrees"}

    def feature_schema(kind, description, extra=None, required=()):
        return {"type": "object", "additionalProperties": False, "description": description,
                "properties": {"id": {**modeling_name, "description": "New unique modeling feature ID"},
                               "part": {**modeling_name, "description": "Named assembly part ID, including a part added in this transaction"},
                               "type": {"const": kind}, **(extra or {})},
                "required": ["id", "part", "type", *required]}

    side = {"type": "integer", "enum": [-1, 1], "description": "Negative or positive local end/face"}
    declared = feature_schema(
        "declared", "Authored datum in the selected part's local frame. It is design intent, not proof of a material surface, opening, contact or physical fit.",
        {"point": {**modeling_vector, "description": "Authored local point; does not automatically follow changes to internal dimensions"},
         "direction": {**modeling_vector, "not": {"const": [0, 0, 0]},
                       "description": "Optional nonzero local direction"},
         "direction_kind": {"type": "string", "enum": ["axis", "normal"], "default": "axis",
                            "description": "Requires direction. Axes use the linear transform; normals use its inverse transpose"}},
        ("point",))
    declared["anyOf"] = [{"required": ["direction"]}, {"not": {"required": ["direction_kind"]}}]
    feature_variants = [
        feature_schema("cylinder_end", "Derived end center, outward normal, shaft axis and section data for one supported local-Y cylinder occurrence. This is not a certified open bore or physical connection.",
                       {"side": side}, ("side",)),
        feature_schema("cylinder_axis", "Derived center, local-Y shaft axis and section data for one supported cylinder occurrence. Circular radius is unavailable when the transformed section is elliptical."),
        feature_schema("box_face", "Derived face center and outward plane normal for one supported box occurrence, recalculated from its current dimensions and transforms.",
                       {"axis": {"type": "string", "enum": ["x", "y", "z"]}, "side": side}, ("axis", "side")),
        feature_schema("sphere_center", "Derived center of one supported sphere occurrence. The center is not a surface point."),
        declared,
    ]

    def constraint_schema(kind, description, extra):
        return {"type": "object", "additionalProperties": False, "description": description,
                "properties": {"id": {**modeling_name, "description": "New unique modeling constraint ID"},
                               "type": {"const": kind},
                               "a": {**modeling_name, "description": "Known modeling feature ID"},
                               "b": {**modeling_name, "description": "Known modeling feature ID distinct from a"},
                               **extra},
                "required": ["id", "type", "a", "b", *extra]}

    constraint_variants = [
        constraint_schema("coincident", "Require the two feature points to coincide within tolerance; this alone does not prove solid contact.",
                          {"tolerance": modeling_distance}),
        constraint_schema("distance", "Require feature-point distance within [minimum, maximum]. minimum must not exceed maximum; this is not complete solid-to-solid clearance.",
                          {"minimum": modeling_distance, "maximum": modeling_distance}),
        constraint_schema("aligned", "Require feature directions to have the stated angular relationship. Twist and insertion depth can remain unconstrained.",
                          {"mode": {"type": "string", "enum": ["same", "opposed", "undirected"]},
                           "angle_tolerance_degrees": modeling_angle}),
        constraint_schema("coaxial", "Require both anchor-to-opposite-axis distances and the undirected axis angle to meet tolerance. Features need axis directions; face normals alone do not establish shaft axes.",
                          {"tolerance": modeling_distance, "angle_tolerance_degrees": modeling_angle}),
        constraint_schema("equal_radius", "Require two supported circular construction sections to have equal radii. This does not establish bore clearance, engagement or physical fit.",
                          {"tolerance": modeling_distance}),
    ]
    frame_common = {"revision": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
                    "id": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
                    "camera": {"type": "object"},
                    "width": {"type": "integer", "minimum": 64, "maximum": 960},
                    "height": {"type": "integer", "minimum": 64, "maximum": 720}}
    frame_variants = []
    for version, extra in ((1, {}), (2, {"backend": {"const": "mesh"},
                                        "mesh_resolution": {"type": "integer", "minimum": 16, "maximum": 128},
                                        "mesh_sha256": {"type": "string", "pattern": "^[a-f0-9]{64}$"}})):
        properties = {"version": {"const": version}, **frame_common, **extra}
        frame_variants.append({"type": "object", "additionalProperties": False,
                               "properties": properties, "required": list(properties)})
    definitions = [
        ("tide_inspect", "Inspect scene nodes, part IDs, world bounds, intent and revision before editing.", {}, []),
        ("tide_analyze", "Check declared spatial, access-route and modeling feature constraints. Unknown is not a pass.",
         {"resolution": {"type": "integer", "minimum": 8, "maximum": 64, "default": 24}}, []),
        ("tide_feedback", "Explain failed/unknown relationships, measurements, guarded translation candidates and undeclared coverage. Does not invent intent or certify the whole design.",
         {"resolution": {"type": "integer", "minimum": 8, "maximum": 64, "default": 24}}, []),
        ("tide_construct", "Append new named parts, duplicate parts, and append new modeling features/constraints in a revision-guarded copy. Existing parts and intent are preserved.",
         {"request": {"type": "object", "additionalProperties": False,
                      "properties": {
                          "expected_revision": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
                          "operations": {"type": "array", "maxItems": MAX_OPERATIONS, "items": {
                              "oneOf": [
                                  {"type": "object", "additionalProperties": False,
                                   "properties": {"op": {"const": "add_part"}, "id": {"type": "string"},
                                                  "node": {"type": "object"}, "role": {"type": "string"}},
                                   "required": ["op", "id", "node"]},
                                  {"type": "object", "additionalProperties": False,
                                   "properties": {"op": {"const": "duplicate_part"}, "id": {"type": "string"},
                                                  "source_part": {"type": "string"}, "delta": vector},
                                   "required": ["op", "id", "source_part", "delta"]}]}},
                          "add_features": {"type": "array", "maxItems": 512,
                                           "description": "Append new uniquely named modeling features; at most 512 total. Derived bindings through Boolean composites or repeated occurrences remain unknown. Declared bindings are authored intent.",
                                           "items": {"oneOf": feature_variants}},
                          "add_constraints": {"type": "array", "maxItems": 512,
                                              "description": "Append new uniquely named datum relationships; at most 512 total. a and b must select distinct existing or newly added feature IDs. Unknown is not a pass.",
                                              "items": {"oneOf": constraint_variants}},
                          "require_constraints": {"type": "boolean", "default": False},
                          "resolution": {"type": "integer", "minimum": 8, "maximum": 64, "default": 24}},
                      "required": ["expected_revision"]}}, ["request"]),
        ("tide_probe", "Sample the final signed field and material at world positions; magnitudes may be conservative.",
         {"points": {"type": "array", "items": vector, "minItems": 1, "maxItems": MAX_PROBE_POINTS}}, ["points"]),
        ("tide_edit", "Return an atomically edited copy using an expected revision; never writes files or changes constraints.",
         {"request": request}, ["request"]),
        ("tide_preview", "Return a CPU-rendered PNG plus exact camera and revision for matched diagnostic views.",
         {"camera": {"type": "object"}, "view": {"enum": ["front", "right", "top", "iso"]},
          "width": {"type": "integer", "minimum": 64, "maximum": 960, "default": 320},
          "height": {"type": "integer", "minimum": 64, "maximum": 720, "default": 240},
          "refined": {"type": "boolean", "default": False}}, []),
        ("tide_diagnostics", "Return a geometry-ID PNG and a bound frame. analytic supports exact boxes; mesh inspects the sampled full root surface, including curved/CSG geometry and unnamed occluders. Glass is opaque here; palette colors are not IDs.",
         {"camera": {"type": "object"}, "view": {"enum": ["front", "right", "top", "iso"]},
          "width": {"type": "integer", "minimum": 64, "maximum": 960, "default": 320},
          "height": {"type": "integer", "minimum": 64, "maximum": 720, "default": 240},
          "backend": {"enum": ["analytic", "mesh"], "default": "analytic"},
          "mesh_resolution": {"type": "integer", "minimum": 16, "maximum": 128, "default": 64,
                              "description": "Longest-axis sampling grid for mesh backend; no global continuous-surface error bound"},
          "channel": {"enum": ["parts", "depth", "normals", "status"], "default": "parts"}}, []),
        ("tide_pick", "Resolve a saved diagnostic pixel to part, world point, depth and normal within its analytic or sampled-mesh scope. Mesh frames also bind resolution and triangle identity. Stale/changed frames reject; ambiguous and unknown targets are never guessed.",
         {"frame": {"description": "Unmodified frame object from tide_diagnostics", "oneOf": frame_variants},
          "pixel": {"type": "array", "items": {"type": "integer", "minimum": 0},
                    "minItems": 2, "maxItems": 2}}, ["frame", "pixel"]),
    ]
    return [{"name": name, "description": description,
             "inputSchema": {"type": "object", "properties": {"scene": scene, **props},
                             "required": ["scene", *required], "additionalProperties": False},
             "annotations": {"readOnlyHint": True, "destructiveHint": False,
                             "idempotentHint": True, "openWorldHint": False}}
            for name, description, props, required in definitions]


def call_tool(name, arguments):
    """Return (JSON result, optional PNG bytes), with strict top-level keys."""
    definitions = {item["name"]: item for item in tool_definitions()}
    if name not in definitions:
        raise AgentError("unknown_tool", f"Unknown Tide Forge tool {name!r}")
    schema = definitions[name]["inputSchema"]
    _check_keys(arguments, schema["properties"], "arguments")
    missing = set(schema["required"]) - set(arguments)
    if missing:
        raise AgentError("invalid_request", f"Missing arguments: {sorted(missing)}")
    if name == "tide_preview":
        image, result = preview_document(arguments["scene"], **{k: v for k, v in arguments.items() if k != "scene"})
        return result, image
    if name == "tide_diagnostics":
        image, result = diagnostic_preview_document(arguments["scene"], **{k: v for k, v in arguments.items() if k != "scene"})
        return result, image
    if name == "tide_inspect":
        result = inspect_document(arguments["scene"])
    elif name == "tide_analyze":
        result = analyze_document(arguments["scene"], arguments.get("resolution", 24))
    elif name == "tide_feedback":
        result = feedback_document(arguments["scene"], arguments.get("resolution", 24))
    elif name == "tide_construct":
        result = construct_document(arguments["scene"], arguments["request"])
    elif name == "tide_probe":
        result = probe_document(arguments["scene"], arguments["points"])
    elif name == "tide_pick":
        result = pick_document(arguments["scene"], arguments["frame"], arguments["pixel"])
    else:
        result = apply_transaction(arguments["scene"], arguments["request"])
    return result, None
