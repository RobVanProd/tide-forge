"""Geometric walking-route checks over named native assembly parts.

This is an explicitly dimensioned geometric test, not a human motion, strength
or building-code model. Horizontal box surfaces support foot rectangles; a
continuous width strip connects stations. An upright width/headroom section is
swept along each station pair and checked against every other named part.
Only the current and next walking surfaces are exempt from that pair's obstacle
test. A later landing therefore remains an obstacle above an earlier flight.
At heading changes, a square enclosure covers every orientation of the upright
width section. A clear enclosure proves turning clearance; a hit stays unknown.

All dimensions and station positions are in world scene units. General geometry
may remain unknown. No sampled absence is used to certify support or clearance.
"""
from __future__ import annotations

from dataclasses import dataclass
import itertools
import math

import numpy as np

from .core import Scene, SceneError, _vector
from .spatial import _read, _transform


MAX_ROUTES = 8
MAX_STATIONS = 512
MAX_COMPONENTS = 4096
MAX_PAIR_TESTS = 50_000
_SIGNS = np.array(list(itertools.product((-1., 1.), repeat=3)))
_FACES = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1],
          [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]]


def _keys(value, allowed, label):
    if not isinstance(value, dict):
        raise SceneError(f"{label} must be an object")
    extra = set(value) - set(allowed)
    if extra:
        raise SceneError(f"{label} contains unsupported keys: {sorted(extra)}")


def _number(value, label, positive=True):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise SceneError(f"{label} must be a finite number")
    try:
        result = float(value)
    except (ValueError, OverflowError):
        raise SceneError(f"{label} must be a finite number") from None
    if not math.isfinite(result) or result < 0 or result > 1e9 or (positive and result == 0):
        raise SceneError(f"{label} must be {'positive' if positive else 'nonnegative'}, finite and at most 1e9")
    return result


def _name(value, label):
    if not isinstance(value, str) or not value.strip() or len(value) > 160:
        raise SceneError(f"{label} must be a nonempty string of at most 160 characters")
    return value


@dataclass
class _Box:
    center: np.ndarray
    edges: np.ndarray  # half-edge vectors are columns; shear is permitted
    material: int = 0

    @property
    def vertices(self):
        return self.center + _SIGNS @ self.edges.T

    def planes(self):
        inverse = np.linalg.inv(self.edges)
        planes = []
        for row in inverse:
            length = float(np.linalg.norm(row))
            for sign in (-1., 1.):
                normal = sign * row / length
                planes.append({"normal": normal.tolist(),
                               "offset": float(normal @ self.center + 1 / length)})
        return planes

    def json(self, component_index=0):
        return {"center": self.center.tolist(), "edges": self.edges.tolist(),
                "vertices": self.vertices.tolist(), "faces": _FACES,
                "planes": self.planes(), "material_index": self.material,
                "component_index": component_index}


def _valid_box(center, edges, material=0):
    with np.errstate(over="ignore", invalid="ignore"):
        center, edges = np.asarray(center, float), np.asarray(edges, float)
        if not np.isfinite(center).all() or not np.isfinite(edges).all():
            return None
        if np.max(np.abs(center)) > 1e12 or np.max(np.abs(edges)) > 1e12:
            return None
        singular_values = np.linalg.svd(edges, compute_uv=False)
        numeric_scale = max(1., float(np.max(np.abs(center))), float(np.max(np.abs(edges))))
        # A feature smaller than coordinate precision cannot provide an exact
        # world-space box. This also avoids collapsed vertices and degenerate
        # face normals for extreme nested scales.
        if singular_values[-1] <= 64 * np.finfo(float).eps * numeric_scale:
            return None
        if singular_values[0] / singular_values[-1] > 1e12:
            return None
        box = _Box(center, edges, material)
        if not np.isfinite(box.vertices).all():
            return None
        return box


def _ancestor_material(document, path):
    tokens = path.split("/")[2:]
    node = document["root"]
    override = None
    while tokens:
        if override is None and "material" in node:
            override = node["material"]
        if tokens[0] == "child":
            node = node["child"]
            tokens = tokens[1:]
        else:
            node = node["children"][int(tokens[1])]
            tokens = tokens[2:]
    return override


def _components(node, objects, matrix=None, origin=None, override=None, output=None):
    """Flatten box unions without treating CSG cutters as physical obstacles."""
    output = [] if output is None else output
    matrix = np.eye(3) if matrix is None else matrix
    origin = np.zeros(3) if origin is None else origin
    linear, translation, _ = _transform(node)
    with np.errstate(over="ignore", invalid="ignore"):
        origin = origin + matrix @ translation
        matrix = matrix @ linear
    material = override if override is not None else node.get("material")
    kind = node["type"]
    if kind in ("box", "rounded_box") and node.get("radius", .1 if kind == "rounded_box" else 0) == 0:
        box = _valid_box(origin, matrix @ np.diag(np.asarray(node.get("size", [2, 2, 2]), float) / 2), material or 0)
        if box is None or len(output) >= MAX_COMPONENTS:
            return False
        output.append(box)
        return True
    if kind == "union":
        return all(_components(child, objects, matrix, origin, material, output) for child in node["children"])
    if kind == "transform":
        return _components(node["child"], objects, matrix, origin, material, output)
    if kind in ("instance", "ref"):
        return _components(objects[node["ref"]], objects, matrix, origin, material, output)
    if kind == "array":
        count = np.asarray(node.get("count", [2, 1, 1]), int)
        step = np.asarray(node.get("step", [2, 0, 0]), float)
        centered = (count - 1) / 2 if node.get("centered", False) else np.zeros(3)
        for index in np.ndindex(*count):
            offset = (np.array(index) - centered) * step
            if not _components(node["child"], objects, matrix, origin + matrix @ offset, material, output):
                return False
        return True
    return False


def _area(polygon):
    if len(polygon) < 3:
        return 0.
    p = np.asarray(polygon) - np.asarray(polygon)[0]
    return abs(float(np.sum(p[:, 0] * np.roll(p[:, 1], -1) - p[:, 1] * np.roll(p[:, 0], -1)))) / 2


def _ordered(points):
    points = np.asarray(points, float)
    centered = points - points.mean(axis=0)
    return points[np.argsort(np.arctan2(centered[:, 1], centered[:, 0]))]


def _top(box):
    # An angular epsilon can hide a material height error on a very long box.
    # Quarter turns already snap exactly in the shared transform compiler;
    # other residual tilt stays unsupported instead of inventing a flat top.
    vertical = np.flatnonzero(np.all(box.edges[:2] == 0, axis=0) & (box.edges[2] != 0))
    if len(vertical) != 1:
        return None
    horizontal = [i for i in range(3) if i != vertical[0]]
    if np.any(box.edges[2, horizontal] != 0):
        return None
    vectors = box.edges[:2, horizontal]
    polygon = _ordered([box.center[:2] + vectors @ np.array(signs)
                        for signs in itertools.product((-1., 1.), repeat=2)])
    return {"polygon": polygon, "height": float(box.center[2] + abs(box.edges[2, vertical[0]]))}


def _cross(a, b):
    return a[0] * b[1] - a[1] * b[0]


def _clip(subject, clip):
    """Sutherland-Hodgman clipping of convex CCW XY polygons."""
    result = [np.asarray(p, float) for p in subject]
    for a, b in zip(clip, np.roll(clip, -1, axis=0)):
        if not result:
            break
        edge = b - a
        source, result = result, []
        previous = source[-1]
        prev_distance = _cross(edge, previous - a)
        for point in source:
            distance = _cross(edge, point - a)
            inside, previous_inside = distance >= 0, prev_distance >= 0
            if inside != previous_inside:
                fraction = prev_distance / (prev_distance - distance)
                result.append(previous + fraction * (point - previous))
            if inside:
                result.append(point)
            previous, prev_distance = point, distance
    return np.asarray(result).reshape(-1, 2)


def _margin(points, polygon):
    margins = []
    for a, b in zip(polygon, np.roll(polygon, -1, axis=0)):
        edge = b - a
        margins.extend(_cross(edge, point - a) / np.linalg.norm(edge) for point in points)
    return float(min(margins))


def _rect(point, direction, length, width):
    side = np.array([-direction[1], direction[0]])
    return _ordered([point + direction * x * length / 2 + side * y * width / 2
                     for x, y in itertools.product((-1., 1.), repeat=2)])


def _sat(a, b, tolerance):
    """Full parallelepiped SAT: face normals plus cross-products of edges."""
    aa, bb = a.edges.T, b.edges.T
    candidates = [np.cross(edges[i], edges[j]) for edges in (aa, bb)
                  for i, j in ((0, 1), (1, 2), (2, 0))]
    candidates.extend(np.cross(x, y) for x in aa for y in bb)
    axes = []
    for axis in candidates:
        length = float(np.linalg.norm(axis))
        if length > 0 and math.isfinite(length):
            axes.append(axis / length)
    axes = np.asarray(axes)
    delta = b.center - a.center
    radii = np.sum(np.abs(axes @ a.edges), axis=1) + np.sum(np.abs(axes @ b.edges), axis=1)
    gaps = np.abs(axes @ delta) - radii
    index = int(np.argmax(gaps))
    gap = float(gaps[index])
    roundoff = 128 * np.finfo(float).eps * max(1., float(np.max(np.abs(a.vertices))), float(np.max(np.abs(b.vertices))))
    status = "pass" if gap > -tolerance + roundoff else "fail" if gap < -tolerance - roundoff else "unknown"
    return {"status": status, "maximum_separating_axis_gap": gap,
            "axis": axes[index].tolist(), "roundoff_allowance": roundoff,
            "tolerance": tolerance}


class _Model:
    def __init__(self, document):
        self.scene = Scene.from_dict(document.document if isinstance(document, Scene) else document)
        parts, _, _ = _read(self.scene)
        self.parts = {part.id: part for part in parts}
        self.boxes = {}

    def components(self, part_id):
        if part_id not in self.parts:
            raise SceneError(f"Unknown access assembly part: {part_id!r}")
        if part_id not in self.boxes:
            part = self.parts[part_id]
            boxes = []
            exact = _components(part.node, self.scene.document.get("objects", {}),
                                override=_ancestor_material(self.scene.document, part.path), output=boxes)
            self.boxes[part_id] = (exact, boxes if exact else [])
        return self.boxes[part_id]

    def surface(self, part_id):
        exact, boxes = self.components(part_id)
        return _top(boxes[0]) if exact and len(boxes) == 1 else None

    def routes(self):
        access = self.scene.document.get("access", {})
        _keys(access, {"routes"}, "access")
        routes = access.get("routes", [])
        if not isinstance(routes, list) or len(routes) > MAX_ROUTES:
            raise SceneError(f"access.routes must be an array of at most {MAX_ROUTES} routes")
        result, names, station_count = [], set(), 0
        for i, source in enumerate(routes):
            label = f"access.routes[{i}]"
            _keys(source, {"id", "stations", "clear_width", "headroom", "max_rise", "min_going", "tolerance"}, label)
            name = _name(source.get("id"), label + ".id")
            if name in names:
                raise SceneError(f"Duplicate access route id: {name!r}")
            names.add(name)
            route = {"id": name}
            for key in ("clear_width", "headroom", "max_rise", "min_going"):
                route[key] = _number(source.get(key), f"{label}.{key}")
            route["tolerance"] = _number(source.get("tolerance", 1e-6), label + ".tolerance", False)
            if route["tolerance"] >= min(route[k] for k in ("clear_width", "headroom", "max_rise", "min_going")) / 10:
                raise SceneError(f"{label}.tolerance must be smaller than one tenth of every route dimension")
            stations = source.get("stations")
            if not isinstance(stations, list) or len(stations) < 2:
                raise SceneError(f"{label}.stations needs at least two stations")
            station_count += len(stations)
            if station_count > MAX_STATIONS:
                raise SceneError(f"Access routes exceed {MAX_STATIONS} total stations")
            route["stations"] = []
            for j, station in enumerate(stations):
                _keys(station, {"part", "point"}, f"{label}.stations[{j}]")
                part = station.get("part")
                if not isinstance(part, str) or part not in self.parts:
                    raise SceneError(f"{label}.stations[{j}].part must name an assembly part")
                point = _vector(station.get("point"), f"{label}.stations[{j}].point")
                route["stations"].append({"part": part, "point": point.tolist()})
            for a, b in zip(route["stations"], route["stations"][1:]):
                if np.linalg.norm(np.asarray(b["point"][:2]) - a["point"][:2]) <= route["tolerance"]:
                    raise SceneError(f"{label} has a zero-length horizontal segment")
            result.append(route)
        return result


def part_box_geometry(scene, part_id):
    """World box components for a native adapter; boxes include material IDs.

    ``exact: false`` means a generic mesh path is needed. No partial union is
    returned as though it represented an unsupported full part.
    """
    model = _Model(scene)
    exact, boxes = model.components(part_id)
    return {"exact": exact, "boxes": [box.json(i) for i, box in enumerate(boxes)]}


def _corridors(model, routes):
    records = []
    for route in routes:
        for i, (a, b) in enumerate(zip(route["stations"], route["stations"][1:])):
            p, q = np.array(a["point"]), np.array(b["point"])
            sa, sb = model.surface(a["part"]), model.surface(b["part"])
            if sa is not None:
                p[2] = sa["height"]
            if sb is not None:
                q[2] = sb["height"]
            direction = q[:2] - p[:2]
            direction /= np.linalg.norm(direction)
            side = np.array([-direction[1], direction[0], 0.])
            bottom, top = route["tolerance"], route["headroom"]
            center = (p + q) / 2 + np.array([0, 0, (bottom + top) / 2])
            edges = np.column_stack(((q - p) / 2, side * route["clear_width"] / 2, [0, 0, (top - bottom) / 2]))
            box = _valid_box(center, edges)
            record = {"id": f"{route['id']}/segment/{i}", "kind": "segment",
                      "route": route["id"], "index": i,
                      "start": p.tolist(), "end": q.tolist(), "supports": [a["part"], b["part"]],
                      "floor_epsilon": bottom, "width": route["clear_width"], "headroom": top,
                      "supported_surface_geometry_known": sa is not None and sb is not None}
            if box is not None:
                record.update(vertices=box.vertices.tolist(), planes=box.planes())
            records.append((record, box))
        for i in range(1, len(route["stations"]) - 1):
            station = route["stations"][i]
            p = np.array(station["point"])
            incoming = p[:2] - route["stations"][i-1]["point"][:2]
            outgoing = np.array(route["stations"][i+1]["point"][:2]) - p[:2]
            incoming /= np.linalg.norm(incoming)
            outgoing /= np.linalg.norm(outgoing)
            if float(incoming @ outgoing) >= 1 - 1e-12:
                continue
            surface = model.surface(station["part"])
            if surface is not None:
                p[2] = surface["height"]
            bottom, top = route["tolerance"], route["headroom"]
            radius = route["clear_width"] / 2
            center = p + np.array([0, 0, (bottom + top) / 2])
            box = _valid_box(center, np.diag([radius, radius, (top-bottom)/2]))
            record = {"id": f"{route['id']}/turn/{i}", "kind": "turn_enclosure",
                      "route": route["id"], "index": i, "start": p.tolist(), "end": p.tolist(),
                      "supports": [station["part"]], "floor_epsilon": bottom,
                      "width": route["clear_width"], "headroom": top, "enclosure_radius": radius,
                      "supported_surface_geometry_known": surface is not None}
            if box is not None:
                record.update(vertices=box.vertices.tolist(), planes=box.planes())
            records.append((record, box))
    return records


def access_corridors(scene):
    """Shared corridor polyhedra for native and actual-Blender audits.

    Each normalized plane is ``normal dot world_position <= offset``. Corridors
    follow the actual top heights of supported box stations. Unsupported surface
    geometry is explicitly marked and uses requested station heights for review.
    ``kind: turn_enclosure`` records enclose in-place heading changes; unlike a
    segment, an enclosure intersection alone does not prove a motion collision.
    """
    model = _Model(scene)
    return [record for record, _ in _corridors(model, model.routes())]


def inspect_access(scene):
    model = _Model(scene)
    return {"routes": model.routes(), "scope": "Declared assembly parts only; external meshes require a separate context audit"}


def _result(id_, type_, status, evidence, message):
    return {"id": id_, "type": type_, "status": status, "evidence": evidence, "message": message}


def _clearance(model, record, corridor, tolerance, pair_tests):
    turning = record["kind"] == "turn_enclosure"
    blockers, unresolved = [], []
    if corridor is None:
        unresolved.append({"reason": "Corridor geometry is numerically ill-conditioned"})
    else:
        cmin, cmax = corridor.vertices.min(axis=0), corridor.vertices.max(axis=0)
        for part_id, part in model.parts.items():
            if part_id in record["supports"]:
                continue
            if part.bounds.kind == "finite":
                gaps = np.maximum(part.bounds.lower - cmax, cmin - part.bounds.upper)
                if np.any(gaps > tolerance):
                    continue
            exact, boxes = model.components(part_id)
            if not exact:
                unresolved.append({"part": part_id, "reason": "A non-box enclosure intersects the corridor"})
                continue
            for index, obstacle in enumerate(boxes):
                if pair_tests >= MAX_PAIR_TESTS:
                    unresolved.append({"part": part_id, "reason": "Access box-pair budget exhausted"})
                    break
                pair_tests += 1
                relation = _sat(corridor, obstacle, tolerance)
                hit = {"part": part_id, "component_index": index, **relation}
                if relation["status"] == "fail" and turning:
                    unresolved.append({**hit, "status": "unknown", "enclosure_intersection": True,
                        "reason": "A conservative turn enclosure intersects a part; exact rotational clearance is unresolved"})
                elif relation["status"] == "fail":
                    blockers.append(hit)
                elif relation["status"] == "unknown":
                    unresolved.append(hit)
    status = ("fail" if blockers else "unknown" if unresolved or not record["supported_surface_geometry_known"]
              else "pass")
    if turning:
        message = ("Every other named part clears the enclosure of all upright width-section orientations" if status == "pass"
                   else "A conservative turn enclosure intersects geometry or its clearance is unresolved")
    else:
        message = ("Every other named part clears the swept width/headroom section" if status == "pass"
                   else "A named part blocks the route or available geometry cannot settle clearance")
    return _result(record["id"] + "/clearance", "turn_clearance" if turning else "route_clearance", status,
        {"corridor": record, "blockers": blockers, "unresolved": unresolved,
         "method": "complete convex separating-axis test for transformed boxes"}, message), pair_tests


def analyze_access(scene):
    """Check foot support, rise/going, continuous support and swept clearance."""
    model = _Model(scene)
    routes = model.routes()
    results, pair_tests = [], 0
    corridor_lookup = {record["id"]: (record, box) for record, box in _corridors(model, routes)}
    for route in routes:
        stations = route["stations"]
        tolerance = route["tolerance"]
        for i, station in enumerate(stations):
            label = f"{route['id']}/station/{i}"
            surface = model.surface(station["part"])
            evidence = {"part": station["part"], "point": station["point"],
                        "required_width": route["clear_width"], "required_going": route["min_going"]}
            if surface is None:
                results.append(_result(label, "footprint_support", "unknown", evidence,
                                       "Support requires one exact box with a horizontal top face"))
                continue
            point = np.array(station["point"])
            directions = []
            if i:
                directions.append(point[:2] - stations[i - 1]["point"][:2])
            if i + 1 < len(stations):
                directions.append(np.array(stations[i + 1]["point"][:2]) - point[:2])
            directions = [d / np.linalg.norm(d) for d in directions]
            rectangles = [_rect(point[:2], d, route["min_going"], route["clear_width"]) for d in directions]
            margin = min(_margin(rect, surface["polygon"]) for rect in rectangles)
            height_error = abs(point[2] - surface["height"])
            evidence.update(actual_top=surface["height"], height_error=float(height_error),
                            footprint_margin=margin, footprints=[r.tolist() for r in rectangles])
            turn_ok = True
            if len(directions) == 2 and float(directions[0] @ directions[1]) < 1 - 1e-12:
                turn_radius = math.hypot(route["clear_width"], route["min_going"]) / 2
                turn_margin = _margin([point[:2]], surface["polygon"]) - turn_radius
                evidence.update(turn_support_radius=turn_radius, turn_margin=turn_margin)
                turn_ok = turn_margin >= -tolerance
            passed = height_error <= tolerance and margin >= -tolerance and turn_ok
            results.append(_result(label, "footprint_support", "pass" if passed else "fail", evidence,
                                   "Foot rectangles and any turning footprint fit the actual top face" if passed else
                                   "Station height, full foot rectangle or turning footprint does not fit its actual walking surface"))

        for i, (a, b) in enumerate(zip(stations, stations[1:])):
            label = f"{route['id']}/segment/{i}"
            record, corridor = corridor_lookup[label]
            sa, sb = model.surface(a["part"]), model.surface(b["part"])
            p, q = np.array(record["start"]), np.array(record["end"])
            delta = q[:2] - p[:2]
            going = float(np.linalg.norm(delta))
            rise = float(q[2] - p[2])
            evidence = {"supports": record["supports"], "rise": rise, "going": going,
                        "max_rise": route["max_rise"], "min_going": route["min_going"]}
            if sa is None or sb is None:
                status = "unknown"
            else:
                status = "pass" if abs(rise) <= route["max_rise"] + tolerance and (abs(rise) <= tolerance or going >= route["min_going"] - tolerance) else "fail"
            results.append(_result(label + "/step", "rise_and_going", status, evidence,
                                   "Measured top-surface rise and station going meet the declared limits" if status == "pass" else
                                   "Step dimensions fail or actual walking-surface geometry is unsupported"))

            if sa is None or sb is None:
                results.append(_result(label + "/support", "continuous_support", "unknown", evidence,
                                       "Continuous support requires two exact horizontal box surfaces"))
            else:
                # Work near the segment origin to avoid subtracting large areas
                # for a small stair far from world zero.
                strip = _rect(delta / 2, delta / going, going, route["clear_width"])
                poly_a, poly_b = sa["polygon"] - p[:2], sb["polygon"] - p[:2]
                total = going * route["clear_width"]
                covered = _area(_clip(strip, poly_a)) + _area(_clip(strip, poly_b)) - _area(_clip(_clip(strip, poly_a), poly_b))
                missing = max(0., total - covered)
                # Polygon clipping above already uses coordinates local to p.
                # Scaling this allowance by absolute world position would
                # silently accept measurable cracks far from the origin.
                local_scale = max(1., going, route["clear_width"],
                                  float(np.max(np.abs(poly_a))), float(np.max(np.abs(poly_b))))
                roundoff = 256 * np.finfo(float).eps * local_scale ** 2
                passed = missing <= roundoff
                results.append(_result(label + "/support", "continuous_support", "pass" if passed else "fail",
                    {**evidence, "width": route["clear_width"], "strip_area": total,
                     "covered_area": covered, "uncovered_area": missing, "roundoff_area_allowance": roundoff,
                     "method": "convex polygon clipping and two-surface inclusion-exclusion"},
                    "The full-width strip is covered by the two walking-surface footprints" if passed else
                    "A nonzero area of the walking strip has no declared supporting surface"))

            clearance, pair_tests = _clearance(model, record, corridor, tolerance, pair_tests)
            results.append(clearance)

        for record, corridor in corridor_lookup.values():
            if record["route"] == route["id"] and record["kind"] == "turn_enclosure":
                clearance, pair_tests = _clearance(model, record, corridor, tolerance, pair_tests)
                results.append(clearance)

    summary = {"total": len(results), **{key: sum(r["status"] == key for r in results) for key in ("pass", "fail", "unknown")}}
    status = "fail" if summary["fail"] else "unknown" if summary["unknown"] else "pass" if results else "unconstrained"
    return {"routes": routes, "results": results, "summary": summary, "status": status,
            "budget": {"box_pair_tests": pair_tests, "maximum_box_pair_tests": MAX_PAIR_TESTS,
                       "maximum_routes": MAX_ROUTES, "maximum_stations": MAX_STATIONS},
            "scope": "Declared assembly parts only; external meshes require a separate context audit",
            "limitations": ["This is a geometric route, not a human motion or building-code model",
                "Foot support does not establish load capacity, stability or a path to the foundation",
                "Only current and next walking surfaces are exempt from each clearance segment",
                "Turn enclosures exempt only the station surface; an enclosure hit stays unknown",
                "Generic surfaces and obstacles can remain unknown; no sample miss proves clearance",
                "The corridor sweeps an upright width/headroom section; it is not a full articulated body"]}
