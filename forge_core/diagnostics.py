"""Exact-box visibility and pixel picking for declared native assemblies.

This is an analytic, float64 diagnostic of the complete native box union. It
does not sample a signed-distance field, triangulate a mesh, or infer that an
unregistered solid is absent. Unsupported geometry or incomplete part coverage
makes the whole frame unknown. Blender-only context is outside this contract.

All images use top-left origin, rows then columns, and pixel-centre rays from
``camera.camera_rays``. Depth is world distance along each normalized ray, not
camera Z. Surface normals point out of the union. A ray starting inside a union
returns its exposed exit, including when several component interiors overlap.
Boundary ties have an explicit ambiguous status rather than a claimed unique
part or normal. The diagnostic has no lighting, ground plane, or antialiasing.
"""

from __future__ import annotations

import hashlib

import numpy as np

from .access import MAX_COMPONENTS, _Model
from .camera import camera_rays, resolve_camera
from .core import SceneError


BACKGROUND, HIT, AMBIGUOUS, UNKNOWN = range(4)
STATUS_NAMES = {BACKGROUND: "background", HIT: "hit", AMBIGUOUS: "ambiguous", UNKNOWN: "unknown"}
MAX_PIXELS = 1_048_576
MAX_RAY_BOX_TESTS = 67_108_864
MAX_INTERVAL_VALUES = 1_048_576
_EPS = np.finfo(np.float64).eps


def _dimensions(width, height):
    for name, value in (("width", width), ("height", height)):
        if isinstance(value, bool) or not isinstance(value, (int, np.integer)) or not 1 <= value <= 2048:
            raise SceneError(f"Diagnostic {name} must be an integer from 1 to 2048")
    width, height = int(width), int(height)
    if width * height > MAX_PIXELS:
        raise SceneError(f"Diagnostic image exceeds the {MAX_PIXELS:,}-pixel budget; lower its resolution")
    return width, height


def _color(part_id):
    digest = hashlib.sha256(part_id.encode("utf-8")).digest()
    return [64 + value % 176 for value in digest[:3]]


def _coverage(document, parts):
    paths = {part.path: part.id for part in parts}
    issues = []

    def walk(node, path):
        if path in paths:
            descendants = [name for child, name in paths.items() if child.startswith(path + "/")]
            if descendants:
                issues.append({"code": "overlapping_part_declarations", "path": path,
                               "part_id": paths[path], "descendant_parts": sorted(descendants)})
            return
        if node["type"] == "union":
            for i, child in enumerate(node["children"]):
                walk(child, path + f"/children/{i}")
        elif node["type"] == "transform":
            walk(node["child"], path + "/child")
        else:
            issues.append({"code": "undeclared_geometry", "path": path, "type": node["type"]})

    walk(document["root"], "/root")
    return issues


def _prepare(scene, camera, view, width, height, ray_count):
    # One shared model caches all boxes. Calling part_box_geometry for every
    # part would repeatedly validate and compile the entire document.
    from .agent import scene_revision

    width, height = _dimensions(width, height)
    revision = scene_revision(scene)  # Revalidates mutable Scene.document and the JSON budget.
    model = _Model(scene)
    if camera is not None and view is not None:
        raise SceneError("Specify either a diagnostic camera or view, not both")
    if camera is None and view is None:
        camera = model.scene.document.get("camera")
    camera = resolve_camera(model.scene.bounds, {"view": view} if view is not None else camera,
                            width, height)
    declared = sorted(model.parts.values(), key=lambda part: part.id)
    issues = _coverage(model.scene.document, declared)
    parts, components, boxes = [], [], []
    for part_index, part in enumerate(declared, 1):
        exact, part_boxes = model.components(part.id)
        part_info = {"index": part_index, "id": part.id, "path": part.path,
                     "role": part.role, "color": _color(part.id),
                     "component_count": len(part_boxes), "exact": bool(exact and part_boxes)}
        parts.append(part_info)
        if not exact or not part_boxes:
            issues.append({"code": "unsupported_part_geometry", "part_id": part.id, "path": part.path})
            continue
        if len(boxes) + len(part_boxes) > MAX_COMPONENTS:
            raise SceneError(f"Diagnostics exceed the {MAX_COMPONENTS:,}-box budget")
        for native_index, box in enumerate(part_boxes):
            components.append({"index": len(components) + 1, "part_index": part_index,
                               "part_id": part.id, "component_index": native_index,
                               "material_index": box.material})
            boxes.append(box)
    work = ray_count * len(boxes)
    if not issues and work > MAX_RAY_BOX_TESTS:
        raise SceneError(f"Diagnostics require {work:,} ray-box tests, above the {MAX_RAY_BOX_TESTS:,} budget; lower the resolution")
    coverage = {"status": "unknown" if issues else "complete", "issues": issues}
    if issues:
        coverage["action"] = ("Declare every rendered root solid exactly once in assembly.parts, using disjoint "
                              "subtree paths. Exact diagnostics support plain boxes and box unions, transforms, "
                              "instances and arrays; inspect unsupported geometry with a mesh/render backend.")
    metadata = {
        "revision": revision, "camera": camera, "width": width, "height": height,
        "backend": "analytic_affine_box_union", "geometry_status": "unknown" if issues else "exact",
        "coverage": coverage, "parts": parts, "components": components,
        "status_codes": {name: code for code, name in STATUS_NAMES.items()},
        "semantics": {
            "layout": "top-left origin; row-major [y,x]; rays pass through pixel centres (x+0.5,y+0.5)",
            "depth": "world distance along a normalized camera ray, not camera Z; NaN when absent",
            "normal": "outward unit world-space surface normal; NaN unless the hit is unique",
            "ids": "one-based sorted part IDs and component order; zero means no assigned component",
            "ambiguous": "IDs select the first tied component deterministically; they do not assert a unique hit",
            "candidate_count": "number of tied components, not number of tied faces; pick returns full candidates",
            "inside": "first exposed union exit; internal box faces are suppressed",
            "surface_origin": "an origin on a component boundary is ambiguous at distance zero",
            "scope": "complete declared native box union only; no Blender-only context, ground, lighting or antialiasing",
            "numeric": "float64 closed-form intersections; scale-aware roundoff ties remain ambiguous",
        },
        "limits": {"max_pixels": MAX_PIXELS, "max_components": MAX_COMPONENTS,
                   "max_ray_box_tests": MAX_RAY_BOX_TESTS},
        "work": {"rays": ray_count, "components": len(boxes), "ray_box_tests": 0 if issues else work},
    }
    return boxes, metadata


def _empty(count):
    return {"part_id": np.zeros(count, dtype=np.int32),
            "component_id": np.zeros(count, dtype=np.int32),
            "status": np.zeros(count, dtype=np.uint8),
            "candidate_count": np.zeros(count, dtype=np.uint16),
            "depth": np.full(count, np.nan, dtype=np.float64),
            "normal": np.full((count, 3), np.nan, dtype=np.float64)}


def _intervals(boxes, inverses, origins, directions):
    """Affine slab intervals in world ray distance, with bounded batch storage."""
    count, component_count = len(origins), len(boxes)
    enters = np.full((count, component_count), np.inf)
    exits = np.full((count, component_count), -np.inf)
    tolerances = np.empty((count, component_count))
    surface_origins = np.zeros((count, component_count), dtype=bool)
    origin_scale = np.max(np.abs(origins), axis=1)
    o = origins[:1] if origins.strides[0] == 0 else origins
    d = directions[:1] if directions.strides[0] == 0 else directions
    for i, (box, inverse) in enumerate(zip(boxes, inverses)):
        local_origin = (o - box.center) @ inverse.T
        local_direction = d @ inverse.T
        # A magnitude-dependent bound avoids treating tiny but representable
        # rails as an arbitrary fixed ray-march epsilon.
        tolerance = 128 * _EPS * np.maximum(1., np.maximum(origin_scale, np.max(np.abs(box.vertices))))
        tolerances[:, i] = tolerance
        local_tolerance = tolerance[:, None] * np.linalg.norm(inverse, axis=1)[None, :] + 32 * _EPS
        parallel = local_direction == 0
        with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
            a = (-1 - local_origin) / local_direction
            b = (1 - local_origin) / local_direction
        near = np.where(parallel, -np.inf, np.minimum(a, b))
        far = np.where(parallel, np.inf, np.maximum(a, b))
        enter, leave = np.max(near, axis=1), np.min(far, axis=1)
        outside_parallel = np.any(parallel & (np.abs(local_origin) > 1 + local_tolerance), axis=1)
        valid = ~outside_parallel & (leave >= np.maximum(enter, 0) - tolerance)
        enters[:, i] = np.where(valid, enter, np.inf)
        exits[:, i] = np.where(valid, leave, -np.inf)
        surface_origins[:, i] = (np.all(np.abs(local_origin) <= 1 + local_tolerance, axis=1) &
                                  np.any(np.abs(np.abs(local_origin) - 1) <= local_tolerance, axis=1))
    return enters, exits, tolerances, surface_origins


def _faces(box, inverse, origin, direction, depth, tolerance):
    local = (origin - box.center) @ inverse.T + (direction @ inverse.T) * depth
    allowances = tolerance * np.linalg.norm(inverse, axis=1) + 64 * _EPS * np.maximum(1., np.abs(local))
    axes = np.flatnonzero(np.abs(np.abs(local) - 1) <= allowances)
    faces = []
    for axis in axes:
        sign = -1 if local[axis] < 0 else 1
        normal = sign * inverse[axis] / np.linalg.norm(inverse[axis])
        faces.append({"axis": int(axis), "sign": sign, "normal": normal.tolist()})
    return faces


def _trace(boxes, components, origins, directions, collect_candidates=False):
    count = len(origins)
    result = _empty(count)
    if not boxes:
        return result, []
    inverses = [np.linalg.inv(box.edges) for box in boxes]
    part_indices = np.array([component["part_index"] for component in components], dtype=np.int32)
    candidate_records = []
    batch_size = min(8192, max(1, MAX_INTERVAL_VALUES // len(boxes)))
    for start in range(0, count, batch_size):
        end = min(start + batch_size, count)
        o, d = origins[start:end], directions[start:end]
        enters, exits, tolerances, surface_origins = _intervals(boxes, inverses, o, d)
        inside = np.any((enters < -tolerances) & (exits > tolerances), axis=1)
        on_surface = np.any(surface_origins, axis=1)
        forward_entries = np.where(enters >= 0, enters, np.inf)
        depth = np.min(forward_entries, axis=1)
        # Only inside rays need interval merging. Sorting and cumulative maxima
        # identify the connected interval containing t=0, including nested boxes.
        inside_rows = np.flatnonzero(inside)
        if len(inside_rows):
            order = np.argsort(enters[inside_rows], axis=1, kind="stable")
            sorted_enter = np.take_along_axis(enters[inside_rows], order, axis=1)
            sorted_exit = np.take_along_axis(exits[inside_rows], order, axis=1)
            union_end = np.maximum.accumulate(sorted_exit, axis=1)
            gaps = sorted_enter[:, 1:] > union_end[:, :-1]
            first_gap = np.argmax(gaps, axis=1) if gaps.shape[1] else np.zeros(len(inside_rows), dtype=int)
            last = np.where(np.any(gaps, axis=1), first_gap, len(boxes) - 1)
            depth[inside_rows] = union_end[np.arange(len(inside_rows)), last]
        depth[on_surface] = 0.
        active = np.isfinite(depth)
        safe_depth = np.where(active, depth, 0.)
        boundary = np.where(inside[:, None], exits, enters)
        nearest = np.argmin(np.abs(boundary - safe_depth[:, None]), axis=1)
        selected_tolerance = tolerances[np.arange(end - start), nearest]
        allowance = tolerances + selected_tolerance[:, None]
        candidates = np.abs(boundary - safe_depth[:, None]) <= allowance
        # A nearly coincident next entry at an inside exit is an unresolved
        # connection, rather than proof of a visible gap.
        candidates |= inside[:, None] & (np.abs(enters - safe_depth[:, None]) <= allowance)
        candidates = np.where(on_surface[:, None], surface_origins, candidates)
        candidates &= active[:, None]
        number = np.sum(candidates, axis=1)
        selected = np.argmax(candidates, axis=1)
        result["candidate_count"][start:end] = number
        local_status = np.where(active, HIT, BACKGROUND).astype(np.uint8)
        local_status[active & ((number != 1) | on_surface)] = AMBIGUOUS
        local_status[active & (number == 0)] = UNKNOWN
        result["depth"][start:end] = np.where(active, depth, np.nan)
        assigned = active & (number > 0)
        result["component_id"][start:end] = np.where(assigned, selected + 1, 0)
        result["part_id"][start:end] = np.where(assigned, part_indices[selected], 0)
        face_ambiguity = np.zeros(end - start, dtype=bool)
        numeric_unknown = np.zeros(end - start, dtype=bool)
        for component_index, (box, inverse) in enumerate(zip(boxes, inverses)):
            rows = np.flatnonzero(assigned & (selected == component_index))
            if not len(rows):
                continue
            local = ((o[rows] - box.center) @ inverse.T +
                     (d[rows] @ inverse.T) * depth[rows, None])
            face_tolerance = (allowance[rows, component_index, None] * np.linalg.norm(inverse, axis=1) +
                              64 * _EPS * np.maximum(1., np.abs(local)))
            faces = np.abs(np.abs(local) - 1) <= face_tolerance
            face_count = np.sum(faces, axis=1)
            grazing = exits[rows, component_index] - enters[rows, component_index] <= allowance[rows, component_index]
            face_ambiguity[rows] = (face_count > 1) | grazing
            numeric_unknown[rows] = (face_count == 0) | ~np.isfinite(local).all(axis=1)
            axes = np.argmax(faces, axis=1)
            normals = inverse[axes] * np.where(local[np.arange(len(rows)), axes] < 0, -1, 1)[:, None]
            normals /= np.linalg.norm(normals, axis=1)[:, None]
            result["normal"][start + rows] = normals
        local_status[assigned & face_ambiguity] = AMBIGUOUS
        local_status[numeric_unknown] = UNKNOWN
        result["status"][start:end] = local_status
        result["normal"][start:end][local_status != HIT] = np.nan
        unknown = local_status == UNKNOWN
        for name in ("part_id", "component_id", "candidate_count"):
            result[name][start:end][unknown] = 0
        result["depth"][start:end][unknown] = np.nan
        if collect_candidates:
            for row in range(end - start):
                records = []
                if local_status[row] in (HIT, AMBIGUOUS):
                    for i in np.flatnonzero(candidates[row]):
                        faces = _faces(boxes[i], inverses[i], o[row], d[row], depth[row], allowance[row, i])
                        records.append({**components[i], "faces": faces,
                                        "normal": faces[0]["normal"] if len(faces) == 1 else None})
                reasons = []
                if on_surface[row]:
                    reasons.append("ray_origin_on_component_boundary")
                if number[row] > 1:
                    reasons.append("coincident_component_boundaries")
                if face_ambiguity[row]:
                    reasons.append("edge_vertex_or_grazing_boundary")
                if numeric_unknown[row] or (active[row] and not number[row]):
                    reasons.append("unresolved_floating_point_boundary")
                candidate_records.append({"candidates": records, "reasons": reasons})
    return result, candidate_records


def _counts(buffers, metadata):
    metadata["status_counts"] = {name: int(np.count_nonzero(buffers["status"] == code))
                                 for code, name in STATUS_NAMES.items()}
    unique, counts = np.unique(buffers["candidate_count"], return_counts=True)
    metadata["candidate_counts"] = {str(int(number)): int(count) for number, count in zip(unique, counts)}


def render_diagnostics(scene, camera=None, view=None, width=320, height=240):
    """Return ``(numpy_buffers, JSON_metadata)`` for the complete native assembly.

    Integer buffers are ``part_id``, ``component_id``, ``candidate_count`` and
    ``status``, all shaped ``(height,width)``. Float64 buffers are ``depth`` with
    the same shape and ``normal`` shaped ``(height,width,3)``. Status is
    authoritative: 0 background, 1 unique hit, 2 ambiguous boundary, 3 unknown.
    Unknown geometry never becomes apparently verified background.
    """
    width, height = _dimensions(width, height)
    boxes, metadata = _prepare(scene, camera, view, width, height, width * height)
    if metadata["coverage"]["status"] == "unknown":
        buffers = _empty(width * height)
        buffers["status"][:] = UNKNOWN
    else:
        origins, directions = camera_rays(metadata["camera"], width, height)
        buffers, _ = _trace(boxes, metadata["components"], origins, directions)
    for name, values in buffers.items():
        buffers[name] = values.reshape((height, width, 3) if name == "normal" else (height, width))
    _counts(buffers, metadata)
    return buffers, metadata


def pick_pixel(scene, x, y, camera=None, view=None, width=320, height=240):
    """Pick an integer pixel centre and return finite, portable JSON evidence.

    Ambiguous results include candidates but deliberately omit a unique part,
    normal and component. Unsupported/incomplete scenes return unknown even
    where the supported subset alone would have appeared to miss all geometry.
    A revision-locked public frame token is enforced by the agent API wrapper.
    """
    width, height = _dimensions(width, height)
    for name, value, limit in (("x", x, width), ("y", y, height)):
        if isinstance(value, bool) or not isinstance(value, (int, np.integer)) or not 0 <= value < limit:
            raise SceneError(f"Pixel {name} must be an integer in [0,{limit - 1}]")
    x, y = int(x), int(y)
    boxes, metadata = _prepare(scene, camera, view, width, height, 1)
    result = {"status": "unknown", "revision": metadata["revision"], "camera": metadata["camera"],
              "width": width, "height": height, "pixel": {"x": x, "y": y},
              "part_id": None, "part_index": None, "path": None, "role": None,
              "component_id": None, "component_index": None, "material_index": None,
              "depth": None, "point": None, "normal": None, "candidates": [], "reasons": []}
    if metadata["coverage"]["status"] == "unknown":
        result["coverage"] = metadata["coverage"]
        result["reasons"] = sorted({issue["code"] for issue in metadata["coverage"]["issues"]})
        result["action"] = metadata["coverage"]["action"]
        return result
    # Keep a single source of camera math, including orthographic ray origins,
    # aspect, roll and pixel-centre placement. Generation is bounded by MAX_PIXELS.
    origins, directions = camera_rays(metadata["camera"], width, height)
    index = y * width + x
    o, d = origins[index:index + 1], directions[index:index + 1]
    buffers, records = _trace(boxes, metadata["components"], o, d, collect_candidates=True)
    status = int(buffers["status"][0])
    result["status"] = STATUS_NAMES[status]
    result["ray"] = {"origin": o[0].tolist(), "direction": d[0].tolist()}
    result.update(records[0])
    if status in (HIT, AMBIGUOUS):
        result["depth"] = float(buffers["depth"][0])
        result["point"] = (o[0] + d[0] * result["depth"]).tolist()
    if status == HIT:
        component = metadata["components"][int(buffers["component_id"][0]) - 1]
        part = metadata["parts"][component["part_index"] - 1]
        result.update(part_id=part["id"], part_index=part["index"], path=part["path"], role=part["role"],
                      component_id=component["index"], component_index=component["component_index"],
                      material_index=component["material_index"], normal=buffers["normal"][0].tolist())
    elif status == AMBIGUOUS:
        result["action"] = "Inspect the candidate parts or pick a nearby face-interior pixel before applying a placement edit."
    elif status == UNKNOWN:
        result["action"] = "The numerical boundary is unresolved; inspect from another view or use a mesh/render backend."
    return result
