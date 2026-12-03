"""Reusable construction-datum feedback for native parts and curved primitives.

Geometry-derived features follow one primitive occurrence through transforms
and references. Declared datums describe intent in a part's local frame; they
never become evidence that a material surface exists there. Relations measure
these datums, not solid intersection, load capacity, fluid continuity or fit.
"""
from __future__ import annotations

import math

import numpy as np

from .core import Scene, SceneError
from .spatial import _read, _transform


MAX_FEATURES = 512
MAX_CONSTRAINTS = 512
MAX_BINDING_STEPS = 16_384
MAX_WORLD_MAGNITUDE = 1e12
_EPS = np.finfo(np.float64).eps
_AXES = {"x": 0, "y": 1, "z": 2}
_FEATURE_TYPES = {"cylinder_end", "cylinder_axis", "box_face", "sphere_center", "declared"}
_CONSTRAINT_FIELDS = {
    "coincident": {"tolerance"},
    "distance": {"minimum", "maximum"},
    "aligned": {"mode", "angle_tolerance_degrees"},
    "coaxial": {"tolerance", "angle_tolerance_degrees"},
    "equal_radius": {"tolerance"},
}
_LIMITATIONS = [
    "Only declared construction-datum relations are checked; a pass is not whole-scene correctness",
    "Declared datums are intent, not proof of a surface, hole, connection or occupied material",
    "Primitive features do not bind through Boolean composites or repeated arrays",
    "Cylinder end features describe construction cross-sections, not a certified opening or fluid path",
    "Equal circular radii do not establish bore clearance, engagement, mechanical fit or contact",
    "Alignment and coaxiality concern datum directions and axes, not complete solid clearance",
    "Suggested translations require a new guarded edit and rechecking every declared relation",
]


def _keys(value, allowed, label):
    if not isinstance(value, dict):
        raise SceneError(f"{label} must be an object")
    extra = set(value) - set(allowed)
    if extra:
        raise SceneError(f"{label} contains unknown keys: {', '.join(sorted(extra))}")


def _name(value, label):
    if not isinstance(value, str) or not value.strip() or len(value) > 160:
        raise SceneError(f"{label} must be a nonempty string of at most 160 characters")
    return value


def _number(value, label, maximum=1e9):
    if (isinstance(value, bool) or not isinstance(value, (int, float)) or
            value < 0 or value > maximum or not math.isfinite(value)):
        raise SceneError(f"{label} must be finite and between zero and {maximum:g}")
    return float(value)


def _vector(value, label):
    if not isinstance(value, list) or len(value) != 3:
        raise SceneError(f"{label} must contain three finite numbers")
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or
           abs(v) > 1e9 or not math.isfinite(v) for v in value):
        raise SceneError(f"{label} must contain finite numbers of magnitude at most 1e9")
    return [float(v) for v in value]


def _read_modeling(scene, parts):
    domain = scene.document.get("modeling", {})
    _keys(domain, {"features", "constraints"}, "modeling")
    features, constraints = domain.get("features", []), domain.get("constraints", [])
    for values, name, maximum in ((features, "features", MAX_FEATURES),
                                  (constraints, "constraints", MAX_CONSTRAINTS)):
        if not isinstance(values, list) or len(values) > maximum:
            raise SceneError(f"modeling.{name} must be a list of at most {maximum} entries")
    normalized, ids = [], set()
    for i, feature in enumerate(features):
        label = f"modeling.features[{i}]"
        if (not isinstance(feature, dict) or not isinstance(feature.get("type"), str) or
                feature["type"] not in _FEATURE_TYPES):
            raise SceneError(f"{label}.type must be one of {', '.join(sorted(_FEATURE_TYPES))}")
        kind = feature["type"]
        extra = ({"side"} if kind == "cylinder_end" else {"axis", "side"} if kind == "box_face"
                 else {"point", "direction", "direction_kind"} if kind == "declared" else set())
        _keys(feature, {"id", "part", "type"} | extra, label)
        id_ = _name(feature.get("id"), label + ".id")
        if id_ in ids:
            raise SceneError(f"Duplicate modeling feature id: {id_!r}")
        ids.add(id_)
        part = _name(feature.get("part"), label + ".part")
        if part not in parts:
            raise SceneError(f"{label}.part must name an assembly part")
        result = {"id": id_, "part": part, "type": kind}
        if "side" in extra:
            if type(feature.get("side")) is not int or feature["side"] not in (-1, 1):
                raise SceneError(f"{label}.side must be the integer -1 or 1")
            result["side"] = feature["side"]
        if kind == "box_face":
            if not isinstance(feature.get("axis"), str) or feature["axis"] not in _AXES:
                raise SceneError(f"{label}.axis must be x, y or z")
            result["axis"] = feature["axis"]
        if kind == "declared":
            result["point"] = _vector(feature.get("point"), label + ".point")
            if "direction" in feature:
                direction = _vector(feature["direction"], label + ".direction")
                if not any(v != 0 for v in direction):
                    raise SceneError(f"{label}.direction must be nonzero")
                direction_kind = feature.get("direction_kind", "axis")
                if direction_kind not in ("axis", "normal"):
                    raise SceneError(f"{label}.direction_kind must be axis or normal")
                result.update(direction=direction, direction_kind=direction_kind)
            elif "direction_kind" in feature:
                raise SceneError(f"{label}.direction_kind requires a direction")
        normalized.append(result)
    normalized_constraints, constraint_ids = [], set()
    for i, constraint in enumerate(constraints):
        label = f"modeling.constraints[{i}]"
        if (not isinstance(constraint, dict) or not isinstance(constraint.get("type"), str) or
                constraint["type"] not in _CONSTRAINT_FIELDS):
            raise SceneError(f"{label}.type must be one of {', '.join(_CONSTRAINT_FIELDS)}")
        kind = constraint["type"]
        required = {"id", "type", "a", "b"} | _CONSTRAINT_FIELDS[kind]
        _keys(constraint, required, label)
        if set(constraint) != required:
            raise SceneError(f"{label} requires {', '.join(sorted(required))}")
        id_ = _name(constraint["id"], label + ".id")
        if id_ in constraint_ids:
            raise SceneError(f"Duplicate modeling constraint id: {id_!r}")
        constraint_ids.add(id_)
        a, b = constraint["a"], constraint["b"]
        if not isinstance(a, str) or not isinstance(b, str) or a not in ids or b not in ids or a == b:
            raise SceneError(f"{label} must reference two distinct known feature ids")
        result = {"id": id_, "type": kind, "a": a, "b": b}
        for key in _CONSTRAINT_FIELDS[kind] - {"mode"}:
            result[key] = _number(constraint[key], label + "." + key,
                                  180 if key == "angle_tolerance_degrees" else 1e9)
        if kind == "distance" and result["minimum"] > result["maximum"]:
            raise SceneError(f"{label}.minimum must not exceed maximum")
        if kind == "aligned":
            if constraint["mode"] not in ("same", "opposed", "undirected"):
                raise SceneError(f"{label}.mode must be same, opposed or undirected")
            result["mode"] = constraint["mode"]
        normalized_constraints.append(result)
    return normalized, normalized_constraints


class _Unsupported(Exception):
    def __init__(self, code, message):
        self.code, self.message = code, message


class _Bindings:
    def __init__(self, scene):
        self.scene = scene
        self.steps = 0
        self.frames = {}
        self.primitives = {}

    def step(self):
        if self.steps >= MAX_BINDING_STEPS:
            raise _Unsupported("binding_budget", "Feature-binding work budget exhausted")
        self.steps += 1

    def compose(self, linear, translation, node):
        self.step()
        local, offset, _ = _transform(node)
        with np.errstate(over="ignore", invalid="ignore"):
            world_translation = translation + linear @ offset
            world_linear = linear @ local
        if (not np.isfinite(world_linear).all() or not np.isfinite(world_translation).all() or
                np.max(np.abs(world_linear)) > MAX_WORLD_MAGNITUDE or
                np.max(np.abs(world_translation)) > MAX_WORLD_MAGNITUDE):
            raise _Unsupported("unsupported_transform", "World transform exceeds the finite feature-coordinate range")
        try:
            condition = float(np.linalg.cond(world_linear))
        except np.linalg.LinAlgError:
            condition = np.inf
        if not math.isfinite(condition) or condition > 1e12:
            raise _Unsupported("ill_conditioned_transform", "World transform is too ill-conditioned for feature measurement")
        return world_linear, world_translation

    def frame(self, part):
        if part.id in self.frames:
            return self.frames[part.id]
        node = self.scene.document["root"]
        tokens = part.path.split("/")[2:]
        linear, translation = np.eye(3), np.zeros(3)
        # _read has already validated this structural root/union/transform path.
        while tokens:
            linear, translation = self.compose(linear, translation, node)
            if tokens[0] == "child":
                node, tokens = node["child"], tokens[1:]
            else:
                node, tokens = node["children"][int(tokens[1])], tokens[2:]
        linear, translation = self.compose(linear, translation, node)
        self.frames[part.id] = (node, linear, translation)
        return self.frames[part.id]

    def primitive(self, part):
        if part.id in self.primitives:
            return self.primitives[part.id]
        node, linear, translation = self.frame(part)
        path, references = part.path, []
        while node["type"] in ("transform", "instance", "ref", "array"):
            if node["type"] == "array":
                if math.prod(node.get("count", [2, 1, 1])) != 1:
                    raise _Unsupported("multiple_primitive_occurrences", "A repeated array has no unique primitive feature; declare a datum or name an individual occurrence")
                node, path = node["child"], path + "/child"
            elif node["type"] == "transform":
                node, path = node["child"], path + "/child"
            else:
                name = node["ref"]
                references.append(name)
                node = self.scene.document["objects"][name]
                path = "/objects/" + name.replace("~", "~0").replace("/", "~1")
            linear, translation = self.compose(linear, translation, node)
        if node["type"] in ("union", "difference", "intersection", "smooth_union"):
            raise _Unsupported("composite_geometry", "A Boolean composite does not expose a proven primitive feature; use an explicitly declared construction datum")
        result = (node, linear, translation, path, references)
        self.primitives[part.id] = result
        return result


def _unit(vector):
    vector = np.asarray(vector, float)
    magnitude = float(np.max(np.abs(vector)))
    if not math.isfinite(magnitude) or magnitude == 0:
        raise _Unsupported("unresolved_direction", "Feature direction is not finite and nonzero after transformation")
    scaled = vector / magnitude
    return scaled / np.linalg.norm(scaled)


def _resolve(feature, part, bindings):
    kind = feature["type"]
    record = {"id": feature["id"], "part": feature["part"], "type": kind,
              "declaration": feature, "part_path": part.path,
              "status": "unknown", "binding": "declared_intent" if kind == "declared" else "geometry_derived",
              "point": None, "direction": None, "direction_kind": None, "axis_direction": None,
              "radius": None, "radius_status": "not_applicable", "cross_section_normal": None,
              "solid_contact_proven": False}
    try:
        if kind == "declared":
            node, linear, translation = bindings.frame(part)
            source_path, references = part.path, []
            point = np.array(feature["point"], float)
            direction = np.array(feature["direction"], float) if "direction" in feature else None
            direction_kind = feature.get("direction_kind")
            scope = "Declared datum in the selected node's local coordinates before its own transform; no material or surface binding"
        else:
            node, linear, translation, source_path, references = bindings.primitive(part)
            primitive = node["type"]
            expected = {"cylinder_end": "cylinder", "cylinder_axis": "cylinder",
                        "box_face": "box", "sphere_center": "sphere"}[kind]
            if primitive != expected:
                raise _Unsupported("primitive_type_mismatch", f"{kind} requires a single {expected} primitive, found {primitive}")
            point, direction, direction_kind = np.zeros(3), None, None
            if kind in ("cylinder_end", "cylinder_axis"):
                if kind == "cylinder_end":
                    point[1] = feature["side"] * node.get("height", 2) / 2
                    direction = np.array([0., feature["side"], 0.])
                    direction_kind = "normal"
                else:
                    direction = np.array([0., 1., 0.])
                    direction_kind = "axis"
                record["axis_direction"] = _unit(linear[:, 1]).tolist()
                cross_normal = _unit(np.linalg.solve(linear.T, [0., 1., 0.]))
                record["cross_section_normal"] = cross_normal.tolist()
                radial = linear[:, [0, 2]] * node.get("radius", 1)
                radii = np.linalg.svd(radial, compute_uv=False)
                circularity_roundoff = 256 * _EPS * float(radii[0])
                record["cross_section_radii"] = radii.tolist()
                record["radius_scope"] = "Transformed local-Y construction cross-section; not a bore or fit certificate"
                if (radii[-1] <= 0 or not np.isfinite(radii).all() or
                        radii[0] > MAX_WORLD_MAGNITUDE):
                    record.update(radius_status="unknown", radius_reason="unresolved_cross_section")
                elif radii[0] - radii[1] > circularity_roundoff:
                    record.update(radius_status="unknown", radius_reason="noncircular_cross_section")
                else:
                    record.update(radius=float((radii[0] + radii[1]) / 2), radius_status="resolved",
                                  radius_roundoff=circularity_roundoff,
                                  circularity_roundoff=circularity_roundoff)
                scope = "Geometry-derived cylinder axis" if kind == "cylinder_axis" else "Geometry-derived cylinder end construction cross-section; not an opening certificate"
            elif kind == "box_face":
                axis, side = _AXES[feature["axis"]], feature["side"]
                point[axis] = side * node.get("size", [2, 2, 2])[axis] / 2
                direction = np.zeros(3)
                direction[axis] = side
                direction_kind = "normal"
                scope = "Geometry-derived primitive box-face center and outward plane normal"
            else:
                scope = "Geometry-derived sphere center; not a surface point"
        with np.errstate(over="ignore", invalid="ignore"):
            world_point = linear @ point + translation
        if not np.isfinite(world_point).all() or np.max(np.abs(world_point)) > MAX_WORLD_MAGNITUDE:
            raise _Unsupported("unresolved_position", "Feature position exceeds the finite world-coordinate range")
        condition = float(np.linalg.cond(linear))
        record.update(status="resolved", point=world_point.tolist(), local_point=point.tolist(),
                      measurement_scope=scope, direction_kind=direction_kind,
                      point_roundoff=float(128 * _EPS * max(1., np.linalg.norm(translation),
                                                          np.linalg.norm(linear, ord=2) * np.linalg.norm(point))),
                      direction_roundoff_degrees=min(180., math.degrees(512 * _EPS * condition)),
                      source={"part_path": part.path, "primitive_path": source_path,
                              "node_type": node["type"], "references": references})
        if direction is not None:
            transformed = np.linalg.solve(linear.T, direction) if direction_kind == "normal" else linear @ direction
            record["direction"] = _unit(transformed).tolist()
            if direction_kind == "axis":
                record["axis_direction"] = record["direction"]
        return record
    except (_Unsupported, np.linalg.LinAlgError) as error:
        code = error.code if isinstance(error, _Unsupported) else "unresolved_transform"
        message = error.message if isinstance(error, _Unsupported) else "Feature transform could not be resolved numerically"
        record.update(status="unknown", point=None, direction=None, axis_direction=None,
                      reason=code, message=message)
        return record


def _prepare(value):
    scene = Scene.from_dict(value.document if isinstance(value, Scene) else value)
    parts, _, _ = _read(scene)
    parts = {part.id: part for part in parts}
    features, constraints = _read_modeling(scene, parts)
    bindings = _Bindings(scene)
    resolved = [_resolve(feature, parts[feature["part"]], bindings) for feature in features]
    warnings = [{"feature": f["id"], "code": f["reason"], "message": f["message"]}
                for f in resolved if f["status"] == "unknown"]
    warnings += [{"feature": f["id"], "code": "declared_intent_only",
                  "message": "This feature describes intent and does not prove a material surface exists"}
                 for f in resolved if f["binding"] == "declared_intent"]
    return {"features": resolved, "constraints": constraints, "warnings": warnings,
            "coordinate_system": "World coordinates; scene units; angles in degrees",
            "coverage": {"features": len(resolved),
                         "resolved_features": sum(f["status"] == "resolved" for f in resolved),
                         "unknown_features": sum(f["status"] == "unknown" for f in resolved),
                         "declared_intent_features": sum(f["binding"] == "declared_intent" for f in resolved)},
            "limits": {"max_features": MAX_FEATURES, "max_constraints": MAX_CONSTRAINTS,
                       "max_binding_steps": MAX_BINDING_STEPS, "max_world_magnitude": MAX_WORLD_MAGNITUDE},
            "work": {"binding_steps": bindings.steps}, "limitations": list(_LIMITATIONS)}


def inspect_modeling(scene):
    """Validate declarations and resolve their current world-space datums."""
    return _prepare(scene)


def _range_status(value, minimum, maximum, uncertainty, ceiling=math.inf):
    lower, upper = max(0., value - uncertainty), min(ceiling, value + uncertainty)
    if upper < minimum or lower > maximum:
        return "fail"
    if lower >= minimum and upper <= maximum:
        return "pass"
    return "unknown"


def _angle(a, b, mode):
    a, b = np.asarray(a, float), np.asarray(b, float)
    dot = float(np.clip(np.dot(a, b), -1., 1.))
    if mode == "opposed":
        dot = -dot
    elif mode == "undirected":
        dot = abs(dot)
    return math.degrees(math.atan2(float(np.linalg.norm(np.cross(a, b))), dot))


def _distinct_parts(a, b):
    left, right = a["part_path"], b["part_path"]
    return (a["part"] != b["part"] and left != right and
            not left.startswith(right + "/") and not right.startswith(left + "/"))


def _evaluate(constraint, features):
    a, b = features[constraint["a"]], features[constraint["b"]]
    kind = constraint["type"]
    evidence = {"bindings": {"a": a["binding"], "b": b["binding"]},
                "parts": {"a": a["part"], "b": b["part"]},
                "solid_contact_proven": False, "solid_clearance_proven": False,
                "physical_fit_proven": False}
    result = {**constraint, "status": "unknown", "method": "construction_datum_measurement",
              "evidence": evidence}
    missing = [f["id"] for f in (a, b) if f["status"] != "resolved"]
    if missing:
        result.update(reason="unresolved_features", message="Required features are unresolved")
        evidence["unresolved_features"] = missing
        return result
    delta = np.asarray(a["point"]) - b["point"]
    distance = float(np.linalg.norm(delta))
    point_error = a["point_roundoff"] + b["point_roundoff"]
    angle_error = min(180., a["direction_roundoff_degrees"] + b["direction_roundoff_degrees"])
    if kind in ("coincident", "distance"):
        minimum, maximum = (0., constraint["tolerance"]) if kind == "coincident" else (constraint["minimum"], constraint["maximum"])
        evidence.update(measurement_scope="Euclidean distance between construction-datum points",
                        point_a=a["point"], point_b=b["point"], distance=distance,
                        allowed_interval=[minimum, maximum], roundoff_allowance=point_error)
        status = _range_status(distance, minimum, maximum, point_error)
        if kind == "coincident" and _distinct_parts(a, b):
            evidence.update(translation_b_to_a=delta.tolist(), translation_candidate_part=b["part"],
                            translation_candidate_requires_recheck=True)
    elif kind == "aligned":
        if a["direction"] is None or b["direction"] is None:
            result.update(reason="missing_direction", message="Both features need a direction for alignment")
            return result
        angle = _angle(a["direction"], b["direction"], constraint["mode"])
        evidence.update(measurement_scope="Alignment of feature directions; normals and axes retain their declared meaning",
                        direction_a=a["direction"], direction_b=b["direction"],
                        direction_kinds=[a["direction_kind"], b["direction_kind"]],
                        angle_degrees=angle, roundoff_allowance_degrees=angle_error)
        status = _range_status(angle, 0., constraint["angle_tolerance_degrees"], angle_error,
                               90. if constraint["mode"] == "undirected" else 180.)
    elif kind == "coaxial":
        if a["axis_direction"] is None or b["axis_direction"] is None:
            result.update(reason="missing_axis", message="Coaxiality needs axis features; a face normal alone does not define a shaft axis")
            return result
        da, db = np.asarray(a["axis_direction"]), np.asarray(b["axis_direction"])
        a_to_b = float(np.linalg.norm(delta - np.dot(delta, db) * db))
        b_to_a = float(np.linalg.norm(delta - np.dot(delta, da) * da))
        angle = _angle(da, db, "undirected")
        lateral_error = point_error + distance * math.sin(math.radians(min(90., angle_error)))
        states = [_range_status(max(a_to_b, b_to_a), 0., constraint["tolerance"], lateral_error),
                  _range_status(angle, 0., constraint["angle_tolerance_degrees"], angle_error, 90.)]
        status = "fail" if "fail" in states else "unknown" if "unknown" in states else "pass"
        evidence.update(measurement_scope="Both datum points against the opposite infinite axis, plus undirected axis angle; no engagement or clearance proof",
                        point_a=a["point"], point_b=b["point"], axis_a=da.tolist(), axis_b=db.tolist(),
                        a_to_b_axis_distance=a_to_b, b_to_a_axis_distance=b_to_a,
                        maximum_axis_distance=max(a_to_b, b_to_a), angle_degrees=angle,
                        distance_roundoff_allowance=lateral_error, angle_roundoff_allowance_degrees=angle_error)
    else:
        if a["radius_status"] != "resolved" or b["radius_status"] != "resolved":
            result.update(reason="unresolved_circular_radius", message="Equal-radius feedback requires two geometry-derived circular cross-sections")
            evidence["radius_status"] = {"a": a["radius_status"], "b": b["radius_status"]}
            evidence["radius_reasons"] = {"a": a.get("radius_reason"), "b": b.get("radius_reason")}
            return result
        difference = abs(a["radius"] - b["radius"])
        radius_error = a["radius_roundoff"] + b["radius_roundoff"]
        evidence.update(measurement_scope="Equality of circular construction cross-section radii; no fit or bore proof",
                        radius_a=a["radius"], radius_b=b["radius"], radius_difference=difference,
                        roundoff_allowance=radius_error)
        status = _range_status(difference, 0., constraint["tolerance"], radius_error)
    result["status"] = status
    result["message"] = ("The declared datum relation is within its limits" if status == "pass" else
                         "The declared datum relation exceeds its limits" if status == "fail" else
                         "Numerical uncertainty reaches the declared limit; the relation remains unresolved")
    if status == "unknown":
        result["reason"] = "numerical_boundary"
    return result


def analyze_modeling(scene):
    """Measure declared datum relations without certifying whole solid geometry."""
    result = _prepare(scene)
    features = {feature["id"]: feature for feature in result["features"]}
    rows = [_evaluate(constraint, features) for constraint in result["constraints"]]
    summary = {"total": len(rows), **{state: sum(row["status"] == state for row in rows)
                                      for state in ("pass", "fail", "unknown")}}
    result.update(results=rows, summary=summary,
                  status="fail" if summary["fail"] else "unknown" if summary["unknown"] else
                         "pass" if rows else "unconstrained")
    return result
