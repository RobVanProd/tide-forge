"""Validated polygon profiles and bounded extrusion, revolution and tube sweeps.

Profiles are simple closed polygons with implicit closure and either winding.
Extrusion uses their coordinates as local X/Z and is centered along local Y.
Revolution uses (nonnegative radius, local Y) and makes a complete 360° solid.
A sweep is the union of constant-radius capsules along a finite 3D polyline;
it has rounded ends/joins and is not an arbitrary-section or Bezier sweep.
"""
from __future__ import annotations

from dataclasses import dataclass
import math

import numpy as np

from .core import SceneError, _number, _vector


MAX_PROFILE_VERTICES = 256
MAX_PROFILES = 128
MAX_PROFILE_TABLE_VERTICES = 4096
MAX_PATH_POINTS = 128
_EPS = np.finfo(np.float64).eps


def _cross(a, b):
    return a[..., 0] * b[..., 1] - a[..., 1] * b[..., 0]


@dataclass(frozen=True)
class Profile:
    points: np.ndarray
    normalized: np.ndarray
    origin: np.ndarray
    scale: float
    area: float
    perimeter: float
    centroid: np.ndarray
    name: str | None = None

    def describe(self):
        return {"name": self.name, "vertices": len(self.points),
                "points": self.points.tolist(), "closure": "implicit",
                "bounds": [self.points.min(axis=0).tolist(), self.points.max(axis=0).tolist()],
                "area": self.area, "perimeter": self.perimeter,
                "centroid": self.centroid.tolist(),
                "scope": "Simple polygon in its authored local 2D coordinates; no holes or curved segments"}


def _profile_name(value, label):
    if not isinstance(value, str) or not value.strip() or len(value) > 160:
        raise SceneError(f"{label} must be a nonempty string of at most 160 characters")
    return value


def validate_profile(value, label="profile", *, name=None):
    if not isinstance(value, dict) or set(value) != {"points"}:
        raise SceneError(f"{label} must be an object containing only points; holes use a separate Boolean cut")
    raw = value["points"]
    if not isinstance(raw, (list, tuple)) or not 3 <= len(raw) <= MAX_PROFILE_VERTICES + 1:
        raise SceneError(f"{label}.points must contain 3–{MAX_PROFILE_VERTICES} vertices (optional repeated closing vertex)")
    points = []
    for index, point in enumerate(raw):
        if not isinstance(point, (list, tuple)) or len(point) != 2:
            raise SceneError(f"{label}.points[{index}] must contain two finite numbers")
        points.append([_number(v, f"{label}.points[{index}]") for v in point])
    points = np.asarray(points, dtype=np.float64)
    if np.array_equal(points[0], points[-1]):
        points = points[:-1]
    if not 3 <= len(points) <= MAX_PROFILE_VERTICES:
        raise SceneError(f"{label} needs 3–{MAX_PROFILE_VERTICES} distinct polygon vertices")
    origin = points[0].copy()
    scale = float(np.ptp(points, axis=0).max())
    magnitude = float(np.max(np.abs(points)))
    if not math.isfinite(scale) or scale <= max(np.finfo(float).tiny * 1024, 256 * _EPS * magnitude):
        raise SceneError(f"{label} is degenerate or smaller than its coordinate precision")
    p = (points - origin) / scale
    tolerance = max(256 * _EPS, 256 * _EPS * magnitude / scale)
    ends = np.roll(p, -1, axis=0)
    edges = ends - p
    lengths = np.hypot(edges[:, 0], edges[:, 1])
    if np.any(lengths <= tolerance):
        raise SceneError(f"{label} contains a repeated or numerically indistinct edge")
    previous = np.roll(edges, 1, axis=0)
    if np.any((np.abs(_cross(previous, edges)) <= tolerance)
              & (np.einsum('ij,ij->i', previous, edges) < 0)):
        raise SceneError(f"{label} contains a backtracking edge")
    # Reject crossings and nonadjacent touching/overlapping edges. Adjacent
    # endpoints alone are permitted. Work is bounded by 256² edge pairs.
    a, b = p[:, None, :], ends[:, None, :]
    c, d = p[None, :, :], ends[None, :, :]
    o1, o2 = _cross(b-a, c-a), _cross(b-a, d-a)
    o3, o4 = _cross(d-c, a-c), _cross(d-c, b-c)
    boxes_overlap = np.all(np.maximum(np.minimum(a, b), np.minimum(c, d))
                           <= np.minimum(np.maximum(a, b), np.maximum(c, d)) + tolerance, axis=2)
    straddle_ab = ((o1 <= tolerance) & (o2 >= -tolerance)) | ((o2 <= tolerance) & (o1 >= -tolerance))
    straddle_cd = ((o3 <= tolerance) & (o4 >= -tolerance)) | ((o4 <= tolerance) & (o3 >= -tolerance))
    pairs = np.triu(np.ones((len(p), len(p)), dtype=bool), 2)
    pairs[0, -1] = False
    if np.any(pairs & boxes_overlap & straddle_ab & straddle_cd):
        raise SceneError(f"{label} must be simple: nonadjacent edges cross, touch or overlap")
    cross = _cross(p, ends)
    signed_twice_area = float(cross.sum())
    if abs(signed_twice_area) <= tolerance * float(lengths.sum()):
        raise SceneError(f"{label} has zero or numerically unresolved area")
    area = abs(signed_twice_area) * scale * scale / 2
    if area == 0 or not math.isfinite(area):
        raise SceneError(f"{label} area is outside supported floating-point precision")
    centroid = origin + scale * np.sum((p + ends) * cross[:, None], axis=0) / (3 * signed_twice_area)
    return Profile(points.copy(), p, origin, scale,
                   area,
                   float(lengths.sum()) * scale, centroid, name)


def validate_profile_table(value):
    if not isinstance(value, dict) or len(value) > MAX_PROFILES:
        raise SceneError(f"profiles must be a mapping of at most {MAX_PROFILES} named polygons")
    result, vertices = {}, 0
    for name, profile in value.items():
        _profile_name(name, "profile name")
        parsed = validate_profile(profile, f"profiles[{name!r}]", name=name)
        vertices += len(parsed.points)
        if vertices > MAX_PROFILE_TABLE_VERTICES:
            raise SceneError(f"Named profiles exceed {MAX_PROFILE_TABLE_VERTICES} total vertices")
        result[name] = parsed
    return result


def resolve_profile(value, profiles=None, label="profile"):
    profiles = {} if profiles is None else profiles
    if isinstance(value, str):
        if value not in profiles:
            raise SceneError(f"{label} references unknown named profile {value!r}")
        selected = profiles[value]
        return selected if isinstance(selected, Profile) else validate_profile(selected, f"profiles[{value!r}]", name=value)
    return validate_profile(value, label)


def polygon_distance(profile, points, *, omit_axis_edges=False):
    """Signed Euclidean distance to a polygon (or its revolved boundary)."""
    # Project with unit edge vectors in authored coordinates. Scaling a distant
    # query by a tiny polygon span can overflow even when the distance itself
    # is representable. Validation alone uses normalized coordinates.
    q = np.asarray(points, dtype=np.float64)
    inside = np.zeros(len(q), dtype=bool)
    distance = np.full(len(q), np.inf)
    vertices = profile.points
    for index, a in enumerate(vertices):
        b = vertices[(index + 1) % len(vertices)]
        edge = b - a
        relative = q - a
        # A wholly axial profile edge rotates into an internal line, not a
        # boundary surface. Retain its winding contribution but omit it from
        # distance candidates; adjacent nonaxial edges retain real end caps.
        axial = omit_axis_edges and profile.points[index, 0] == 0 and profile.points[(index+1) % len(vertices), 0] == 0
        if not axial:
            length = math.hypot(*edge)
            direction = edge / length
            t = np.clip(relative @ direction, 0, length)
            offset = relative - t[:, None] * direction
            distance = np.minimum(distance, np.hypot(offset[:, 0], offset[:, 1]))
        if b[1] != a[1]:
            crossing = ((a[1] > q[:, 1]) != (b[1] > q[:, 1]))
            fraction = (q[crossing, 1] - a[1]) / edge[1]
            x_intersection = a[0] + fraction * edge[0]
            inside[crossing] ^= q[crossing, 0] < x_intersection
    return np.where(inside, -distance, distance)


def extrusion_field(profile, height):
    half = height / 2
    def evaluate(points):
        planar = polygon_distance(profile, points[:, [0, 2]])
        axial = np.abs(points[:, 1]) - half
        return np.hypot(np.maximum(planar, 0), np.maximum(axial, 0)) + np.minimum(np.maximum(planar, axial), 0)
    return evaluate


def validate_revolution(profile):
    if np.any(profile.points[:, 0] < 0):
        raise SceneError("revolve profile radii must be nonnegative")
    if not np.any(profile.points[:, 0] > 0):
        raise SceneError("revolve needs a positive radius")


def revolution_field(profile):
    validate_revolution(profile)
    def evaluate(points):
        return polygon_distance(profile, np.column_stack((np.hypot(points[:, 0], points[:, 2]), points[:, 1])), omit_axis_edges=True)
    return evaluate


def validate_path(value, closed=False):
    if not isinstance(closed, bool):
        raise SceneError("sweep.closed must be true or false")
    minimum = 3 if closed else 2
    if not isinstance(value, (list, tuple)) or not minimum <= len(value) <= MAX_PATH_POINTS:
        raise SceneError(f"sweep.path must contain {minimum}–{MAX_PATH_POINTS} 3D points")
    points = np.asarray([_vector(point, f"sweep.path[{i}]") for i, point in enumerate(value)])
    ends = np.roll(points, -1, axis=0) if closed else points[1:]
    starts = points if closed else points[:-1]
    lengths = np.linalg.norm(ends - starts, axis=1)
    magnitude = max(float(np.max(np.abs(points))), float(np.ptp(points, axis=0).max()), np.finfo(float).tiny)
    if np.any(lengths <= 256 * _EPS * magnitude) or not np.isfinite(lengths).all():
        raise SceneError("sweep.path contains a repeated or numerically indistinct segment; closed paths close implicitly")
    return points, starts, ends, lengths


def sweep_field(path, radius, closed=False):
    points, starts, ends, lengths = validate_path(path, closed)
    vectors = (ends - starts) / lengths[:, None]
    def evaluate(query):
        distance = np.full(len(query), np.inf)
        for start, direction, length in zip(starts, vectors, lengths):
            relative = query - start
            t = np.clip(relative @ direction, 0, length)
            distance = np.minimum(distance, np.linalg.norm(relative - t[:, None] * direction, axis=1) - radius)
        return distance
    return evaluate, len(lengths)


def node_measurements(node, profiles=None):
    """Describe an operator before its own/ancestor transforms are applied."""
    kind = node.get("type")
    if kind in ("extrude", "revolve"):
        profile = resolve_profile(node.get("profile"), profiles, f"{kind}.profile")
        description = {"type": kind, "frame": "operator local coordinates before node and ancestor transforms",
                       "profile": profile.describe(), "surface_approximation": "Native polygon segments; mesh export adds its separate grid approximation"}
        if kind == "extrude":
            height = _number(node.get("height", 1), "extrude.height", positive=True)
            description.update(profile_coordinates=["X", "Z"], axis="Y", height=height,
                               local_volume=profile.area * height,
                               local_surface_area=2 * profile.area + profile.perimeter * height,
                               field_semantics="Euclidean signed distance before nonuniform transforms")
        else:
            validate_revolution(profile)
            ends = np.roll(profile.points, -1, axis=0)
            lengths = np.linalg.norm(ends - profile.points, axis=1)
            description.update(profile_coordinates=["radius", "Y"], axis="Y", angle_degrees=360,
                               local_volume=2 * math.pi * profile.area * float(profile.centroid[0]),
                               local_surface_area=float(np.sum(math.pi * (profile.points[:, 0] + ends[:, 0]) * lengths)),
                               field_semantics="Euclidean signed distance to the full revolved polygon, excluding internal axis edges")
        return description
    if kind == "sweep":
        points, starts, ends, lengths = validate_path(node.get("path"), node.get("closed", False))
        radius = _number(node.get("radius", .1), "sweep.radius", positive=True)
        result = {"type": kind, "frame": "operator local coordinates before node and ancestor transforms",
                  "section": "circle", "radius": radius, "path_points": points.tolist(),
                  "path_segments": len(lengths), "path_length": float(lengths.sum()),
                  "closed": node.get("closed", False), "end_and_join_style": "rounded capsule union",
                  "field_semantics": "Exact outside the capsule union; conservative distance magnitude inside overlapping capsules",
                  "surface_approximation": "The authored path is piecewise linear, not an inferred Bezier curve",
                  "local_volume_upper_bound": float(math.pi * radius**2 * lengths.sum() + len(lengths) * 4 * math.pi * radius**3 / 3)}
        if len(lengths) == 1:
            result["local_volume"] = result["local_volume_upper_bound"]
        return result
    return None


def inspect_profiles(document):
    """Return named-profile metadata; operator details use node_measurements."""
    from .core import Scene
    scene = Scene.from_dict(document.document if isinstance(document, Scene) else document)
    return {"named": [profile.describe() for profile in scene._profiles.values()],
            "limits": {"max_named_profiles": MAX_PROFILES, "max_profile_vertices": MAX_PROFILE_VERTICES,
                       "max_total_named_vertices": MAX_PROFILE_TABLE_VERTICES, "max_path_points": MAX_PATH_POINTS},
            "limitations": ["Profiles are simple polygons; curved segments and holes are not inferred",
                            "Revolution is full 360 degrees around local Y",
                            "Sweep sections are constant-radius circles on a 3D polyline with rounded ends/joins",
                            "Measurements use local operator coordinates; transformed/Boolean assemblies need separate analysis"]}
