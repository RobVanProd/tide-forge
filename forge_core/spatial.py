"""Explicit assembly inspection and bounded spatial checks for agents.

The CSG graph describes a solid, not the intention behind its parts. Optional
``assembly`` metadata names physical parts by JSON pointer and declares the
relations to check. Boolean operands are never automatically called collisions.

Axis-aligned boxes get analytical separation tests. Other solids use conservative
enclosing bounds and, when needed, deterministic field samples. A sample inside
both solids proves overlap; missing an overlap does not prove its absence.
``contact`` means geometric touching within a tolerance, including edge/point
contact. It is not evidence of support, stability, strength, or a usable walkway.
"""

from __future__ import annotations

from dataclasses import dataclass
import math
import re
from typing import Any

import numpy as np

from .core import Scene, SceneError, _rotation


MAX_PARTS = 256
MAX_CONSTRAINTS = 256
MAX_SAMPLE_POINTS = 2_000_000
MAX_SAMPLE_WORK = 32_000_000
DEFAULT_TOLERANCE = 1e-6


@dataclass
class _Bounds:
    lower: np.ndarray | None = None
    upper: np.ndarray | None = None
    kind: str = "unbounded"

    def json(self):
        return [self.lower.tolist(), self.upper.tolist()] if self.kind == "finite" else None


@dataclass
class _Part:
    id: str
    path: str
    role: str | None
    node: dict
    bounds: _Bounds
    exact_box: bool

    def json(self):
        return {"id": self.id, "path": self.path, "role": self.role,
                "bounds": self.bounds.json(), "bounds_kind": self.bounds.kind,
                "exact_box": self.exact_box}


def _finite_bounds(lower, upper):
    lower, upper = np.asarray(lower, float), np.asarray(upper, float)
    # Reserve arithmetic headroom for differences, diagonals and sample spacing.
    if not np.all(np.isfinite([lower, upper])) or np.any(np.abs([lower, upper]) > np.finfo(float).max / 16):
        return _Bounds()
    if np.any(upper < lower):
        return _Bounds(kind="empty")
    return _Bounds(lower, upper, "finite")


def _join_bounds(items, intersection=False):
    if intersection:
        if any(b.kind == "empty" for b in items):
            return _Bounds(kind="empty")
        finite = [b for b in items if b.kind == "finite"]
        if not finite:
            return _Bounds()
        return _finite_bounds(np.max([b.lower for b in finite], axis=0),
                              np.min([b.upper for b in finite], axis=0))
    if any(b.kind == "unbounded" for b in items):
        return _Bounds()
    finite = [b for b in items if b.kind == "finite"]
    if not finite:
        return _Bounds(kind="empty")
    return _finite_bounds(np.min([b.lower for b in finite], axis=0),
                          np.max([b.upper for b in finite], axis=0))


def _transform(node):
    scale = np.asarray(node.get("scale", 1), dtype=float)
    if scale.ndim == 0:
        scale = np.full(3, scale)
    angles = np.asarray(node.get("rotation", [0, 0, 0]), dtype=float)
    rotation = _rotation(angles)
    # Exact right angles should not acquire a false microscopic tilt from sin(pi).
    if np.all(np.remainder(angles, 90) == 0):
        rotation = np.rint(rotation)
    matrix = rotation * scale[None, :]
    translation = np.asarray(node.get("translate", node.get("center", [0, 0, 0])), float)
    return matrix, translation, float(np.min(scale))


def _apply_bounds(bounds, matrix, translation):
    if bounds.kind != "finite":
        return bounds
    # This form also handles reflections from right-angle rotations.
    with np.errstate(over="ignore", invalid="ignore"):
        lo = np.sum(np.minimum(matrix * bounds.lower, matrix * bounds.upper), axis=1) + translation
        hi = np.sum(np.maximum(matrix * bounds.lower, matrix * bounds.upper), axis=1) + translation
    return _finite_bounds(lo, hi)


def _node_bounds(node, objects, level=0.0, profiles=None):
    """Enclose {p: field(node, p) <= level}, with level >= 0.

    Threshold-aware recursion is essential: a conservative distance field under
    nonuniform scaling cannot be inflated by pretending its values are distances.
    Sequential smooth unions can lower their input fields by at most radius/4 at
    each fold. Each child is bounded at the accumulated field threshold.
    """
    matrix, translation, factor = _transform(node)
    with np.errstate(over="ignore", invalid="ignore", divide="ignore"):
        local_level = level / factor
    if not math.isfinite(local_level):
        return _Bounds()
    kind = node["type"]
    if kind == "sphere":
        extent = np.full(3, node.get("radius", 1) + local_level)
    elif kind in ("box", "rounded_box"):
        extent = np.asarray(node.get("size", [2, 2, 2]), float) / 2 + local_level
    elif kind == "ellipsoid":
        radii = np.asarray(node.get("radii", [1, 1, 1]), float)
        extent = radii * (1 + local_level / float(radii.min()))
    elif kind == "torus":
        major, minor = node.get("major_radius", 1), node.get("minor_radius", .25)
        extent = np.array([major + minor, minor, major + minor]) + local_level
    elif kind == "cylinder":
        radius, half_height = node.get("radius", 1), node.get("height", 2) / 2
        extent = np.array([radius, half_height, radius]) + local_level
    elif kind in ("cone", "capped_cone"):
        radius = max(node.get("radius_bottom", 1), node.get("radius_top", 0))
        extent = np.array([radius, node.get("height", 2) / 2, radius]) + local_level
    elif kind == "plane":
        return _Bounds()
    else:
        extent = None

    if kind in ("extrude", "revolve", "sweep"):
        from .profiles import resolve_profile, validate_path
        if kind == "sweep":
            points, _, _, _ = validate_path(node.get("path"), node.get("closed", False))
            margin = node.get("radius", .1) + local_level
            bounds = _finite_bounds(points.min(axis=0) - margin, points.max(axis=0) + margin)
        else:
            profile = resolve_profile(node.get("profile"), profiles, f"{kind}.profile")
            lo, hi = profile.points.min(axis=0), profile.points.max(axis=0)
            if kind == "extrude":
                half = node.get("height", 1) / 2
                bounds = _finite_bounds(np.array([lo[0], -half, lo[1]]) - local_level,
                                        np.array([hi[0], half, hi[1]]) + local_level)
            else:
                radius = hi[0]
                bounds = _finite_bounds(np.array([-radius, lo[1], -radius]) - local_level,
                                        np.array([radius, hi[1], radius]) + local_level)
    elif extent is not None:
        bounds = _finite_bounds(-extent, extent)
    elif kind in ("union", "intersection", "smooth_union"):
        children = node["children"]
        child_level = local_level
        if kind == "smooth_union":
            child_level += (len(children) - 1) * node.get("radius", .2) / 4
        bounds = _join_bounds([_node_bounds(child, objects, child_level, profiles) for child in children],
                              intersection=kind == "intersection")
    elif kind == "difference":
        bounds = _node_bounds(node["children"][0], objects, local_level, profiles)
    elif kind == "transform":
        bounds = _node_bounds(node["child"], objects, local_level, profiles)
    elif kind in ("instance", "ref"):
        bounds = _node_bounds(objects[node["ref"]], objects, local_level, profiles)
    elif kind == "array":
        bounds = _node_bounds(node["child"], objects, local_level, profiles)
        if bounds.kind == "finite":
            count = np.asarray(node.get("count", [2, 1, 1]), float)
            step = np.asarray(node.get("step", [2, 0, 0]), float)
            end = (count - 1) * step
            begin = np.zeros(3)
            if node.get("centered", False):
                begin, end = -end / 2, end / 2
            bounds = _finite_bounds(bounds.lower + np.minimum(begin, end),
                                     bounds.upper + np.maximum(begin, end))
    else:  # Scene validation has already checked supported node kinds.
        raise SceneError(f"Cannot bound unsupported node {kind!r}")
    return _apply_bounds(bounds, matrix, translation)


def _is_axis_box(node, objects):
    """A finite solid box with only right-angle axis permutations and scaling."""
    angles = np.asarray(node.get("rotation", [0, 0, 0]), float)
    if not np.all(np.remainder(angles, 90) == 0):
        return False
    kind = node["type"]
    if kind in ("box", "rounded_box"):
        return node.get("radius", .1 if kind == "rounded_box" else 0) == 0
    if kind == "transform":
        return _is_axis_box(node["child"], objects)
    if kind in ("instance", "ref"):
        return _is_axis_box(objects[node["ref"]], objects)
    return False


def _part_node(document, path, label):
    if not isinstance(path, str) or not path.startswith("/") or len(path) > 4096:
        raise SceneError(f"{label}.path must be a JSON pointer starting at /root")
    # No escaped names are supported by these structural paths; reject invalid
    # escape sequences instead of resolving a different tree accidentally.
    if re.search(r"~(?![01])", path):
        raise SceneError(f"{label}.path has an invalid JSON pointer escape")
    tokens = [token.replace("~1", "/").replace("~0", "~") for token in path.split("/")[1:]]
    if not tokens or tokens.pop(0) != "root":
        raise SceneError(f"{label}.path must refer to /root or a rendered descendant")
    node, ancestors = document["root"], []
    while tokens:
        kind = node["type"]
        if kind not in ("union", "transform"):
            raise SceneError(f"{label}.path cannot descend through {kind!r}; name the whole subtree as a part")
        ancestors.append(node)
        if kind == "transform" and tokens.pop(0) == "child":
            node = node["child"]
        elif kind == "union" and len(tokens) >= 2 and tokens[0] == "children" and re.fullmatch(r"0|[1-9]\d*", tokens[1]):
            if len(tokens[1]) > 6:
                raise SceneError(f"{label}.path child index is out of range")
            index = int(tokens[1])
            tokens = tokens[2:]
            if index >= len(node["children"]):
                raise SceneError(f"{label}.path child index is out of range")
            node = node["children"][index]
        else:
            raise SceneError(f"{label}.path does not identify a scene node")
    for ancestor in reversed(ancestors):
        wrapper = {"type": "transform", "child": node}
        for key in ("center", "translate", "rotation", "scale"):
            if key in ancestor:
                wrapper[key] = ancestor[key]
        node = wrapper
    return node


def _name(value, label):
    if not isinstance(value, str) or not value.strip() or len(value) > 160:
        raise SceneError(f"{label} must be a nonempty string of at most 160 characters")
    return value


def _nonnegative(value, label):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0 or value > 1e9 or not math.isfinite(value):
        raise SceneError(f"{label} must be a finite number from zero to 1e9")
    return float(value)


def _keys(value, allowed, label):
    if not isinstance(value, dict):
        raise SceneError(f"{label} must be an object")
    extra = set(value) - allowed
    if extra:
        raise SceneError(f"{label} contains unknown keys: {', '.join(sorted(extra))}")


def _read(scene):
    assembly = scene.document.get("assembly", {})
    _keys(assembly, {"parts", "constraints"}, "assembly")
    declarations, constraints = assembly.get("parts", []), assembly.get("constraints", [])
    if not isinstance(declarations, list) or len(declarations) > MAX_PARTS:
        raise SceneError(f"assembly.parts must be a list of at most {MAX_PARTS} entries")
    if not isinstance(constraints, list) or len(constraints) > MAX_CONSTRAINTS:
        raise SceneError(f"assembly.constraints must be a list of at most {MAX_CONSTRAINTS} entries")
    objects, parts, seen, paths, warnings = scene.document.get("objects", {}), [], set(), set(), []
    for i, declaration in enumerate(declarations):
        label = f"assembly.parts[{i}]"
        _keys(declaration, {"id", "path", "role"}, label)
        id_ = _name(declaration.get("id"), f"{label}.id")
        if id_ in seen:
            raise SceneError(f"Duplicate assembly part id: {id_!r}")
        seen.add(id_)
        role = _name(declaration["role"], f"{label}.role") if "role" in declaration else None
        node = _part_node(scene.document, declaration.get("path"), label)
        if declaration["path"] in paths:
            raise SceneError(f"Duplicate assembly part path: {declaration['path']!r}")
        paths.add(declaration["path"])
        with np.errstate(over="ignore", invalid="ignore", divide="ignore"):
            bounds = _node_bounds(node, objects, profiles=scene._profiles)
        part = _Part(id_, declaration["path"], role, node, bounds,
                     bounds.kind == "finite" and _is_axis_box(node, objects))
        parts.append(part)
        if bounds.kind != "finite":
            warnings.append({"part": id_, "code": f"{bounds.kind}_bounds",
                             "message": "No finite enclosure is available" if bounds.kind == "unbounded" else "The part's enclosing intersection is empty"})
        elif np.any(bounds.lower < scene.bounds[0]) or np.any(bounds.upper > scene.bounds[1]):
            warnings.append({"part": id_, "code": "bounds_may_escape_export",
                             "message": "The conservative part enclosure extends outside scene export bounds; this alone does not prove clipping"})
    normalized, ids = [], set()
    for i, constraint in enumerate(constraints):
        label = f"assembly.constraints[{i}]"
        _keys(constraint, {"id", "type", "a", "b", "minimum", "tolerance"}, label)
        id_ = _name(constraint.get("id"), f"{label}.id")
        if id_ in ids:
            raise SceneError(f"Duplicate assembly constraint id: {id_!r}")
        ids.add(id_)
        kind = constraint.get("type")
        if kind not in ("non_overlap", "clearance", "contact"):
            raise SceneError(f"{label}.type must be non_overlap, clearance or contact")
        a, b = constraint.get("a"), constraint.get("b")
        if not isinstance(a, str) or not isinstance(b, str) or a not in seen or b not in seen:
            raise SceneError(f"{label} must reference two known assembly part ids")
        if a == b:
            raise SceneError(f"{label} must reference distinct parts")
        result = {"id": id_, "type": kind, "a": a, "b": b}
        if kind == "clearance":
            if "tolerance" in constraint:
                raise SceneError(f"{label}: clearance uses minimum, not tolerance")
            result["minimum"] = _nonnegative(constraint.get("minimum"), f"{label}.minimum")
        else:
            if "minimum" in constraint:
                raise SceneError(f"{label}: {kind} uses tolerance, not minimum")
            result["tolerance"] = _nonnegative(constraint.get("tolerance", DEFAULT_TOLERANCE), f"{label}.tolerance")
        normalized.append(result)
    return parts, normalized, warnings


def inspect_scene(scene: dict | Scene) -> dict:
    """Return named parts with world enclosures and normalized relations."""
    # Scene.document is public; recompilation keeps field, metadata and bounds
    # aligned even after a caller deliberately changes that dictionary.
    scene = Scene.from_dict(scene.document if isinstance(scene, Scene) else scene)
    parts, constraints, warnings = _read(scene)
    return {"parts": [p.json() for p in parts], "constraints": constraints,
            "warnings": warnings, "coordinate_system": "right handed; Z up; scene units",
            "bounds_semantics": "conservative enclosures, exact for axis-aligned boxes"}


def _box_metrics(a, b):
    gaps = np.maximum(a.lower - b.upper, b.lower - a.upper)
    overlap = np.minimum(a.upper, b.upper) - np.maximum(a.lower, b.lower)
    distance = math.hypot(*np.maximum(gaps, 0))
    signed_gap = distance if np.any(gaps > 0) else float(np.max(gaps))
    return {"bounds_a": a.json(), "bounds_b": b.json(),
            "axis_gaps": gaps.tolist(), "axis_overlap": np.maximum(overlap, 0).tolist(),
            "signed_gap": signed_gap, "separation": distance}


def _exact_result(constraint, a, b):
    evidence = _box_metrics(a.bounds, b.bounds)
    gap, kind = evidence["signed_gap"], constraint["type"]
    translation = np.zeros(3)
    if gap > 0:
        translation = np.where(b.bounds.lower > a.bounds.upper, a.bounds.upper - b.bounds.lower,
                      np.where(a.bounds.lower > b.bounds.upper, a.bounds.lower - b.bounds.upper, 0))
    elif gap < 0:
        axis = int(np.argmax(evidence["axis_gaps"]))
        forward = a.bounds.upper[axis] - b.bounds.lower[axis]
        backward = a.bounds.lower[axis] - b.bounds.upper[axis]
        translation[axis] = forward if abs(forward) <= abs(backward) else backward
        lo, hi = np.maximum(a.bounds.lower, b.bounds.lower), np.minimum(a.bounds.upper, b.bounds.upper)
        evidence["witness"] = (lo + (hi - lo) / 2).tolist()
    evidence["translation_b_to_touch"] = translation.tolist()
    if kind == "non_overlap":
        passed = gap >= -constraint["tolerance"]
        message = "Minimum separating translation is within the allowed penetration tolerance" if passed else "Parts interpenetrate beyond the allowed tolerance"
    elif kind == "clearance":
        passed = gap >= constraint["minimum"]
        message = "Euclidean separation meets minimum clearance" if passed else "Parts do not meet minimum clearance"
    else:
        tolerance = constraint["tolerance"]
        passed = abs(gap) <= tolerance
        # A near contact uses tolerance to classify dimensions of its footprint.
        positive_axes = sum(float(x) > tolerance for x in evidence["axis_overlap"])
        evidence["contact_kind"] = {2: "face", 1: "edge", 0: "point"}.get(positive_axes, "penetrating")
        evidence["support_proven"] = False
        message = "Geometric touch is within tolerance; this does not prove support" if passed else "Parts have a gap or excessive interpenetration"
    return {**constraint, "status": "pass" if passed else "fail",
            "method": "exact_axis_aligned_boxes", "evidence": evidence, "message": message}


def analyze_scene(scene: dict | Scene, resolution: int = 24) -> dict:
    """Evaluate declared relations without converting an inconclusive sample to pass.

    ``non_overlap.tolerance`` allows that much separating translation for exact
    boxes. ``clearance.minimum`` requires Euclidean gap and forbids penetration.
    ``contact.tolerance`` bounds the absolute signed gap. Generic fields can prove
    a violation with a common interior ball, or prove separation from enclosing
    boxes; all remaining generic cases are explicitly unknown.
    """
    scene = Scene.from_dict(scene.document if isinstance(scene, Scene) else scene)
    if isinstance(resolution, bool) or not isinstance(resolution, int) or not 8 <= resolution <= 64:
        raise SceneError("Spatial sample resolution must be an integer from 8 to 64")
    parts, constraints, warnings = _read(scene)
    lookup, compiled, results = {p.id: p for p in parts}, {}, []
    sample_points, sample_work = 0, 0

    def part_scene(part):
        if part.id not in compiled:
            compiled[part.id] = Scene.from_dict({"version": 1, "bounds": scene.bounds.tolist(),
                "materials": scene.materials, "objects": scene.document.get("objects", {}),
                "profiles": scene.document.get("profiles", {}), "root": part.node})
        return compiled[part.id]

    for constraint in constraints:
        a, b = lookup[constraint["a"]], lookup[constraint["b"]]
        if a.exact_box and b.exact_box:
            results.append(_exact_result(constraint, a, b))
            continue
        result = {**constraint, "status": "unknown", "method": "conservative_bounds",
                  "evidence": {"bounds_a": a.bounds.json(), "bounds_b": b.bounds.json()},
                  "message": "No exact relation proof is available for these parts"}
        if a.bounds.kind == "empty" or b.bounds.kind == "empty":
            result["message"] = "An empty part cannot establish the intended physical relation"
            results.append(result)
            continue
        kind = constraint["type"]
        if a.bounds.kind == b.bounds.kind == "finite":
            metrics = _box_metrics(a.bounds, b.bounds)
            # Bounds metrics are not the distance or penetration of the solids.
            result["evidence"]["enclosure_metrics"] = metrics
            separated = any(v >= 0 for v in metrics["axis_gaps"])
            lower_bound = metrics["separation"]
            result["evidence"]["separation_lower_bound"] = lower_bound
            if separated and (kind == "non_overlap" or (kind == "clearance" and lower_bound >= constraint["minimum"])):
                result.update(status="pass", message="Conservative enclosing boxes prove the declared separation")
                results.append(result)
                continue
            if kind == "contact" and lower_bound > constraint["tolerance"]:
                result.update(status="fail", message="Even the enclosing boxes are farther apart than the contact tolerance")
                results.append(result)
                continue
        overlap_bounds = _join_bounds([a.bounds, b.bounds], intersection=True)
        if overlap_bounds.kind != "finite" or np.any(overlap_bounds.upper <= overlap_bounds.lower):
            result["message"] = "Finite overlap sampling cannot settle this relation"
            results.append(result)
            continue
        sa, sb = part_scene(a), part_scene(b)
        count = resolution ** 3
        work = count * (sa.primitive_work + sb.primitive_work)
        if sample_points + count > MAX_SAMPLE_POINTS or sample_work + work > MAX_SAMPLE_WORK:
            result.update(method="budget_limit", message="Spatial sampling budget exhausted; relation remains unknown")
            results.append(result)
            continue
        spacing = (overlap_bounds.upper - overlap_bounds.lower) / resolution
        axes = [overlap_bounds.lower[i] + (np.arange(resolution) + .5) * spacing[i] for i in range(3)]
        points = np.stack(np.meshgrid(*axes, indexing="ij"), axis=-1).reshape(-1, 3)
        with np.errstate(over="ignore", invalid="ignore", divide="ignore"):
            da, db = sa.sample(points), sb.sample(points)
        sample_points += count
        sample_work += work
        result["method"] = "deterministic_field_witness"
        result["evidence"].update(sample_count=count, spacing=spacing.tolist(),
                                  sample_bounds=overlap_bounds.json(),
                                  sampling="cell centers; absence of a witness is not proof")
        if not np.all(np.isfinite(da)) or not np.all(np.isfinite(db)):
            result["message"] = "Field evaluation produced non-finite values; relation remains unknown"
            results.append(result)
            continue
        radii = np.minimum(-da, -db)
        best = int(np.argmax(radii))
        radius = float(radii[best])
        if radius > 0:
            penetration_bound = 2 * radius
            result["evidence"].update(witness=points[best].tolist(),
                field_values=[float(da[best]), float(db[best])],
                common_interior_radius_lower_bound=radius,
                separating_translation_lower_bound=penetration_bound)
            tolerance = constraint.get("tolerance", 0)
            if kind == "clearance" or penetration_bound > tolerance:
                result.update(status="fail", message="A sampled point lies inside both parts; a common interior ball proves excessive overlap")
            else:
                result["message"] = "Overlap exists, but its extent relative to tolerance is not proven"
        else:
            result["message"] = "No overlap witness was found; this finite sample does not certify the relation"
        results.append(result)
    summary = {"total": len(results), **{status: sum(r["status"] == status for r in results) for status in ("pass", "fail", "unknown")}}
    status = "fail" if summary["fail"] else "unknown" if summary["unknown"] else "pass" if results else "unconstrained"
    return {"parts": [p.json() for p in parts], "constraints": constraints,
            "warnings": warnings, "results": results, "summary": summary, "status": status,
            "sampling": {"resolution": resolution, "sample_points": sample_points,
                "primitive_evaluations": sample_work, "max_sample_points": MAX_SAMPLE_POINTS,
                "max_primitive_evaluations": MAX_SAMPLE_WORK},
            "limitations": ["Only declared part relations are checked",
                "Generic checks can remain unknown; sampled misses never certify non-overlap",
                "Contact includes edge and point touch and does not establish support or stability",
                "Conservative bounds outside export bounds do not alone prove clipping"]}
