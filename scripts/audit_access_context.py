#!/usr/bin/env python3
"""Read-only clearance audit of the geometry in an actual saved Blender scene.

Run with Blender, not with its renderer's proxy geometry::

    blender -b saved_scene.blend --python scripts/audit_access_context.py -- \
        --scene examples/tide_access_repaired.json --output context.json

The native access helper supplies the same swept corridor used by the agent's
analysis. Every render-visible evaluated surface participates. A conservative
bounding-box separation is a proof; an overlapping box is only a candidate.
Candidates receive exhaustive triangle clipping, followed by containment checks.
Unsupported geometry and unresolved containment stay unknown. Nothing is saved
back to the Blender file.
"""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import sys

import numpy as np


REPO = Path(__file__).resolve().parents[1]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

NUMERIC_TOLERANCE = 2e-6
MAX_TRIANGLE_CHECKS = 5_000_000
MAX_CONVEX_WORK = 2_000_000
GEOMETRY_TYPES = {"MESH", "CURVE", "SURFACE", "FONT", "META"}
NO_GEOMETRY_TYPES = {"CAMERA", "LIGHT", "LIGHT_PROBE", "ARMATURE", "LATTICE"}
SOURCES = ("scripts/audit_access_context.py", "forge_core/access.py", "forge_core/core.py",
           "forge_core/spatial.py", "forge_core/agent.py", "forge_core/showcase_access.py")


def _sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _geometry_digest(vertices, triangles):
    digest = hashlib.sha256()
    for values, dtype in ((vertices, "<f8"), (triangles, "<i8")):
        array = np.ascontiguousarray(values, dtype=dtype)
        digest.update(np.asarray(array.shape, dtype="<i8").tobytes())
        digest.update(array.tobytes())
    return digest.hexdigest()


def _planes(record):
    normals = np.asarray([p["normal"] for p in record["planes"]], float)
    offsets = np.asarray([p["offset"] for p in record["planes"]], float)
    lengths = np.linalg.norm(normals, axis=1)
    if (normals.shape != (6, 3) or offsets.shape != (6,) or
            not np.isfinite(normals).all() or not np.isfinite(offsets).all() or
            np.any(lengths <= 0)):
        raise ValueError("A corridor/box must have six finite nonzero planes")
    return normals / lengths[:, None], offsets / lengths


def _bounds(vertices):
    return np.asarray([np.min(vertices, axis=0), np.max(vertices, axis=0)])


def _bounds_gap(a, b):
    return np.maximum(a[0] - b[1], b[0] - a[1])


def _closed_manifold(triangles):
    """Require two opposite directed uses of every triangulated surface edge."""
    if len(triangles) == 0:
        return False
    edges = np.concatenate([triangles[:, [0, 1]], triangles[:, [1, 2]],
                            triangles[:, [2, 0]]])
    if np.any(edges[:, 0] == edges[:, 1]):
        return False
    keys, inverse, counts = np.unique(np.sort(edges, axis=1), axis=0,
                                      return_inverse=True, return_counts=True)
    directions = np.where(edges[:, 0] < edges[:, 1], 1, -1)
    sums = np.bincount(inverse, weights=directions, minlength=len(keys))
    return bool(np.all(counts == 2) and np.all(sums == 0))


def check_box_component(mesh, box, tolerance=NUMERIC_TOLERANCE):
    """Verify the actual closed mesh, rather than trusting an ID or an AABB.

    A supported component is the complete boundary of one plain box: its eight
    distinct expected corners, twelve distinct triangles, and exactly two
    triangles on each expected face. Bevels and decorative substitutes fail.
    """
    vertices = np.asarray(mesh["vertices"], float)
    triangles = np.asarray(mesh["triangles"], int)
    corners = np.asarray(box["vertices"], float)
    result = {"status": "fail", "method": "evaluated_box_boundary_parity"}
    if vertices.shape != (8, 3) or triangles.shape != (12, 3) or corners.shape != (8, 3):
        return {**result, "reason": "Expected eight vertices and twelve triangles",
                "actual_vertices": len(vertices), "actual_triangles": len(triangles)}
    if (not np.isfinite(vertices).all() or np.any(triangles < 0) or
            np.any(triangles >= len(vertices))):
        return {**result, "reason": "Invalid evaluated mesh"}
    distances = np.linalg.norm(vertices[:, None, :] - corners[None, :, :], axis=2)
    assignment = distances.argmin(axis=1)
    error = float(distances[np.arange(8), assignment].max())
    result["maximum_corner_error"] = error
    if error > tolerance or len(set(assignment.tolist())) != 8:
        return {**result, "reason": "Evaluated corners differ from the native box"}
    if (len(np.unique(np.sort(triangles, axis=1), axis=0)) != 12 or
            not _closed_manifold(triangles)):
        return {**result, "reason": "Evaluated boundary is not a closed box surface"}
    normals, offsets = _planes(box)
    on_plane = np.abs(vertices @ normals.T - offsets) <= tolerance
    face_counts = np.zeros(6, int)
    for triangle in triangles:
        faces = np.flatnonzero(np.all(on_plane[triangle], axis=0))
        if len(faces) != 1:
            return {**result, "reason": "A triangle cuts through the box or misses a face"}
        face_counts[faces[0]] += 1
    if not np.all(face_counts == 2):
        return {**result, "reason": "The mesh does not cover each native box face"}
    return {**result, "status": "pass", "reason": "Actual box boundary matches native geometry",
            "face_triangle_counts": face_counts.tolist()}


def _clip_triangle(triangle, normals, offsets, tolerance):
    """Clip an entire triangle against expanded halfspaces; no point sampling."""
    polygon = [np.array(v, float) for v in triangle]
    for normal, offset in zip(normals, offsets):
        if not polygon:
            break
        clipped = []
        previous = polygon[-1]
        previous_d = float(previous @ normal - offset - tolerance)
        for current in polygon:
            current_d = float(current @ normal - offset - tolerance)
            previous_inside, current_inside = previous_d <= 0, current_d <= 0
            if previous_inside != current_inside:
                fraction = previous_d / (previous_d - current_d)
                clipped.append(previous + fraction * (current - previous))
            if current_inside:
                clipped.append(current)
            previous, previous_d = current, current_d
        polygon = clipped
    return np.asarray(polygon, float)


def _convex_containment(vertices, triangles, point, tolerance):
    """Resolve containment only for a closed convex evaluated mesh.

    Nonconvex/open/self-overlapping meshes are not given a sampled outside
    verdict. They remain unknown if complete surface separation plus an outside
    AABB witness cannot already rule out containment.
    """
    if len(vertices) * len(triangles) > MAX_CONVEX_WORK:
        return {"status": "unknown", "reason": "Containment work budget exceeded"}
    if not _closed_manifold(triangles):
        return {"status": "unknown", "reason": "Overlapping enclosure has an open or nonmanifold boundary"}
    faces = vertices[triangles]
    normals = np.cross(faces[:, 1] - faces[:, 0], faces[:, 2] - faces[:, 0])
    lengths = np.linalg.norm(normals, axis=1)
    if np.any(lengths <= np.finfo(float).eps):
        return {"status": "unknown", "reason": "Degenerate faces prevent a solid containment proof"}
    normals /= lengths[:, None]
    offsets = np.einsum("ij,ij->i", normals, faces[:, 0])
    center = np.mean(vertices, axis=0)
    flip = center @ normals.T > offsets
    normals[flip] *= -1
    offsets[flip] *= -1
    for start in range(0, len(normals), 256):
        if np.any(vertices @ normals[start:start + 256].T - offsets[start:start + 256] > tolerance):
            return {"status": "unknown", "reason": "Nonconvex containment requires a stronger solid check"}
    margins = offsets - point @ normals.T
    if np.min(margins) > tolerance:
        return {"status": "fail", "method": "closed_convex_containment",
                "witness": point.tolist(), "minimum_interior_margin": float(margins.min()),
                "reason": "The corridor lies inside a closed evaluated solid"}
    if np.min(margins) < -tolerance:
        return {"status": "pass", "method": "closed_convex_exterior",
                "reason": "Complete surface separation and an exterior point exclude containment"}
    return {"status": "unknown", "reason": "Containment is within numerical tolerance of a surface"}


def mesh_corridor_relation(mesh, corridor, tolerance=NUMERIC_TOLERANCE,
                           triangle_budget=MAX_TRIANGLE_CHECKS):
    """Check an exact segment or conservative enclosure against an actual mesh.

    The square turn volume encloses a rotating width section. Hitting that
    square does not establish a hit on the smaller rotation sweep, so a turn
    enclosure hit remains unknown even when its triangle witness is exact.
    """
    result = _mesh_volume_relation(mesh, corridor, tolerance, triangle_budget)
    if corridor.get("kind", "segment") == "turn_enclosure" and result["status"] == "fail":
        return {**result, "status": "unknown", "method": "conservative_turn_enclosure_hit",
                "enclosure_method": result["method"], "witness_scope": "turn_enclosure",
                "collision_proven": False,
                "reason": "An actual surface intersects the turn enclosure; the narrower rotation sweep needs further analysis"}
    return result


def _mesh_volume_relation(mesh, corridor, tolerance, triangle_budget):
    """Conservative clearance verdict for one complete evaluated mesh/volume."""
    if "vertices" not in corridor or "planes" not in corridor:
        return {"status": "unknown", "method": "invalid_corridor",
                "reason": "The declared route has no finite corridor polyhedron", "triangle_checks": 0}
    if mesh.get("error"):
        return {"status": "unknown", "method": "unsupported_evaluated_geometry",
                "reason": mesh["error"], "triangle_checks": 0}
    vertices = np.asarray(mesh["vertices"], float)
    triangles = np.asarray(mesh["triangles"], int)
    volume = np.asarray(corridor["vertices"], float)
    if (vertices.ndim != 2 or vertices.shape[1:] != (3,) or not len(vertices) or
            not np.isfinite(vertices).all() or triangles.ndim != 2 or triangles.shape[1:] != (3,) or
            not len(triangles) or np.any(triangles < 0) or np.any(triangles >= len(vertices))):
        return {"status": "unknown", "method": "invalid_evaluated_geometry",
                "reason": "No finite complete evaluated triangle surface", "triangle_checks": 0}
    object_bounds, corridor_bounds = _bounds(vertices), _bounds(volume)
    gap = _bounds_gap(object_bounds, corridor_bounds)
    if np.max(gap) > tolerance:
        return {"status": "pass", "method": "evaluated_mesh_aabb_separation",
                "axis_gaps": gap.tolist(), "triangle_checks": 0}
    normals, offsets = _planes(corridor)
    faces = vertices[triangles]
    lower, upper = faces.min(axis=1), faces.max(axis=1)
    selected = np.flatnonzero(np.all(upper >= corridor_bounds[0] - tolerance, axis=1) &
                              np.all(lower <= corridor_bounds[1] + tolerance, axis=1))
    if len(selected) > triangle_budget:
        return {"status": "unknown", "method": "triangle_budget",
                "reason": "Candidate triangle work budget exceeded", "triangle_checks": 0,
                "candidate_triangles": int(len(selected))}
    boundary = None
    for count, index in enumerate(selected, 1):
        polygon = _clip_triangle(faces[index], normals, offsets, tolerance)
        if not len(polygon):
            continue
        witness = polygon.mean(axis=0)
        margins = offsets - witness @ normals.T
        if np.min(margins) > tolerance:
            return {"status": "fail", "method": "evaluated_triangle_corridor_intersection",
                    "triangle": int(index), "witness": witness.tolist(),
                    "minimum_interior_margin": float(margins.min()), "triangle_checks": count,
                    "reason": "An actual evaluated surface enters the walking corridor"}
        boundary = {"triangle": int(index), "witness": witness.tolist()}
    checked = int(len(selected))
    if boundary is not None:
        return {"status": "unknown", "method": "surface_boundary_tolerance",
                "reason": "An evaluated surface touches the corridor within numerical tolerance",
                **boundary, "triangle_checks": checked}
    # With every boundary triangle separated, a connected corridor can be
    # contained only if all its points lie inside the solid's enclosing box.
    outside = np.any((volume < object_bounds[0] - tolerance) |
                     (volume > object_bounds[1] + tolerance), axis=1)
    if np.any(outside):
        return {"status": "pass", "method": "exhaustive_surface_separation_and_outside_bounds",
                "outside_witness": volume[np.flatnonzero(outside)[0]].tolist(),
                "triangle_checks": checked,
                "reason": "All triangles are separated; an exterior bounds witness excludes containment"}
    containment = _convex_containment(vertices, triangles, volume.mean(axis=0), tolerance)
    return {"method": "unresolved_solid_containment", **containment, "triangle_checks": checked}


def audit_components(expected_parts, meshes, revision, scene_tag, *, baseline=False,
                     tolerance=NUMERIC_TOLERANCE):
    """Check every declared component and return proven support object IDs."""
    tagged = defaultdict(list)
    for mesh in meshes:
        if mesh.get("part_id") is not None:
            tagged[mesh["part_id"]].append(mesh)
    checks, proven = [], set()
    if baseline:
        return ({"status": "unknown", "mode": "untagged_legacy_baseline",
                 "reason": "Original showcase uses separately constructed geometry; no native parity claim",
                 "components": [], "missing_parts": sorted(set(expected_parts) - set(tagged))}, proven)
    if scene_tag != revision:
        checks.append({"status": "fail", "reason": "Saved scene revision tag differs from native source",
                       "actual": scene_tag, "expected": revision})
    for part_id in sorted(set(tagged) - set(expected_parts)):
        checks.append({"status": "fail", "part": part_id,
                       "reason": "Tagged object refers to an undeclared part"})
    for part_id, geometry in expected_parts.items():
        matches = tagged.get(part_id, [])
        if not geometry.get("exact"):
            checks.append({"status": "unknown", "part": part_id,
                           "reason": "Native part is not a supported exact box assembly"})
            continue
        boxes = geometry["boxes"]
        indexed = defaultdict(list)
        for mesh in matches:
            component = mesh.get("component_index", 0 if len(boxes) == 1 else None)
            indexed[component].append(mesh)
        for component in set(indexed) - set(range(len(boxes))):
            checks.append({"status": "fail", "part": part_id, "component": component,
                           "reason": "Unexpected or missing component index"})
        for index, box in enumerate(boxes):
            selected = indexed.get(index, [])
            base = {"part": part_id, "component": index,
                    "objects": [m["id"] for m in selected]}
            if len(selected) != 1:
                checks.append({**base, "status": "fail",
                               "reason": "Expected exactly one visible object for the native component"})
                continue
            mesh = selected[0]
            if mesh.get("revision") != revision:
                checks.append({**base, "status": "fail", "reason": "Object revision tag differs from native source"})
                continue
            if mesh.get("error"):
                checks.append({**base, "status": "unknown", "reason": mesh["error"]})
                continue
            parity = check_box_component(mesh, box, tolerance)
            checks.append({**base, **parity})
            if parity["status"] == "pass":
                proven.add(mesh["id"])
    status = _combined_status(checks)
    return {"status": status, "mode": "exact_evaluated_box_boundary",
            "components": checks, "proven_components": len(proven)}, proven


def _combined_status(checks):
    states = {check["status"] for check in checks}
    return "fail" if "fail" in states else "unknown" if "unknown" in states or not checks else "pass"


def audit_meshes(corridors, meshes, expected_parts, revision, scene_tag, *, baseline=False):
    parity, proven = audit_components(expected_parts, meshes, revision, scene_tag, baseline=baseline)
    counts = Counter()
    candidates, inventory = [], []
    remaining = MAX_TRIANGLE_CHECKS
    for mesh in meshes:
        record = {key: value for key, value in mesh.items() if key not in {"vertices", "triangles"}}
        if not mesh.get("error"):
            vertices, triangles = np.asarray(mesh["vertices"]), np.asarray(mesh["triangles"])
            record.update(vertices=len(vertices), triangles=len(triangles),
                          bounds=_bounds(vertices).tolist() if len(vertices) else None,
                          geometry_sha256=_geometry_digest(vertices, triangles))
        inventory.append(record)
        for corridor in corridors:
            counts["pairs"] += 1
            counts[corridor.get("kind", "segment") + "_pairs"] += 1
            if (mesh["id"] in proven and mesh.get("part_id") in corridor["supports"]):
                counts["permitted_support_pairs"] += 1
                continue
            relation = mesh_corridor_relation(mesh, corridor, triangle_budget=remaining)
            remaining -= relation["triangle_checks"]
            counts[relation["status"]] += 1
            counts[relation["method"]] += 1
            if relation["method"] != "evaluated_mesh_aabb_separation":
                candidates.append({"corridor": corridor["id"], "object": mesh["id"],
                                   "corridor_kind": corridor.get("kind", "segment"),
                                   "part": mesh.get("part_id"), **relation})
    clearance_status = "fail" if counts["fail"] else "unknown" if counts["unknown"] or not corridors else "pass"
    aggregate = hashlib.sha256(json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"status": _combined_status([parity, {"status": clearance_status}]),
            "scope": "Declared swept route clearance and exact native-to-Blender box parity; no structural or code compliance claim",
            "parity": parity, "clearance": {"status": clearance_status, "counts": dict(counts),
                "triangle_checks": MAX_TRIANGLE_CHECKS - remaining, "candidates": candidates},
            "corridors": corridors, "colliders": inventory, "evaluated_geometry_sha256": aggregate,
            "numerical_tolerance": NUMERIC_TOLERANCE, "triangle_check_budget": MAX_TRIANGLE_CHECKS,
            "support_policy": "Only current/next proven support components are excluded per segment; turn enclosures exclude only their station support",
            "turn_policy": "Whole-enclosure separation proves clearance; an enclosure hit stays unknown without proof about the actual rotating section"}


def _visible_objects(scene):
    visible, hidden = set(), set()

    def visit(collection, parent_hidden=False):
        is_hidden = parent_hidden or collection.hide_render
        (hidden if is_hidden else visible).update(o.name for o in collection.objects)
        for child in collection.children:
            visit(child, is_hidden)

    visit(scene.collection)
    return visible, hidden - visible


def _modifier_geometry_error(modifiers):
    for modifier in modifiers:
        if modifier.show_render != modifier.show_viewport:
            return "Render and viewport modifier visibility differ"
        if not modifier.show_render:
            continue
        if modifier.type == "NODES":
            return "Geometry Nodes may branch on render versus viewport context"
        if modifier.type in {"SUBSURF", "MULTIRES"} and modifier.render_levels != modifier.levels:
            return "Render and viewport subdivision geometry differ"
    return None


def _material_displacement_method(material):
    # Blender 4 moved this setting onto Material; older files/APIs expose it
    # through CyclesMaterialSettings. Bump-only shading does not move vertices.
    return getattr(material, "displacement_method",
                   getattr(getattr(material, "cycles", None), "displacement_method", "BUMP"))


def collect_blender_meshes(bpy):
    """Evaluate all render-visible objects, retaining unsupported ones as unknown."""
    scene = bpy.context.scene
    visible, hidden_collections = _visible_objects(scene)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    meshes, excluded = [], []
    for obj in sorted(scene.objects, key=lambda item: item.name):
        base = {"id": obj.name, "name": obj.name, "type": obj.type,
                "part_id": obj.get("tide_part_id"),
                "component_index": obj.get("tide_component_index", 0),
                "revision": obj.get("tide_access_revision")}
        if obj.hide_render or obj.name in hidden_collections or obj.name not in visible:
            excluded.append({"id": obj.name, "reason": "hidden_from_render"})
            continue
        if obj.type in NO_GEOMETRY_TYPES or (obj.type == "EMPTY" and obj.instance_type == "NONE"):
            excluded.append({"id": obj.name, "reason": "no_render_surface"})
            continue
        error = None
        if obj.type not in GEOMETRY_TYPES or obj.instance_type != "NONE":
            error = "Render instancing or this surface type is not covered by the evaluator"
        elif obj.hide_viewport or obj.hide_get() or obj.name not in bpy.context.view_layer.objects:
            error = "Render-visible object is hidden from the evaluated viewport dependency graph"
        elif getattr(obj, "particle_systems", None):
            error = "Particle-generated render geometry is not covered"
        elif (modifier_error := _modifier_geometry_error(obj.modifiers)) is not None:
            error = modifier_error
        elif obj.type in {"CURVE", "SURFACE", "FONT"} and obj.data.render_resolution_u not in (0, obj.data.resolution_u):
            error = "Render and viewport curve resolutions differ"
        for slot in obj.material_slots:
            material = slot.material
            if material is not None and material.use_nodes and _material_displacement_method(material) != "BUMP":
                if any(node.type == "OUTPUT_MATERIAL" and node.inputs["Displacement"].is_linked
                       for node in material.node_tree.nodes):
                    error = "Render-time material displacement is not present in evaluated mesh geometry"
        if error:
            meshes.append({**base, "error": error})
            continue
        evaluated = obj.evaluated_get(depsgraph)
        try:
            mesh = evaluated.to_mesh(preserve_all_data_layers=False, depsgraph=depsgraph)
            if mesh is None or not len(mesh.vertices):
                meshes.append({**base, "error": "Render-visible object has no evaluated mesh"})
                continue
            mesh.calc_loop_triangles()
            vertices = np.empty(len(mesh.vertices) * 3, dtype=np.float64)
            mesh.vertices.foreach_get("co", vertices)
            vertices = vertices.reshape((-1, 3))
            matrix = np.asarray(evaluated.matrix_world, float)
            vertices = vertices @ matrix[:3, :3].T + matrix[:3, 3]
            triangles = np.empty(len(mesh.loop_triangles) * 3, dtype=np.int64)
            mesh.loop_triangles.foreach_get("vertices", triangles)
            meshes.append({**base, "vertices": vertices, "triangles": triangles.reshape((-1, 3))})
        except (RuntimeError, ValueError, TypeError) as exception:
            meshes.append({**base, "error": f"Evaluated mesh unavailable: {exception}"})
        finally:
            evaluated.to_mesh_clear()
    return meshes, excluded


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scene", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--allow-untagged-baseline", action="store_true",
                        help="Inspect legacy surfaces while retaining unknown native parity; never certifies a clear baseline")
    args = parser.parse_args(argv)
    try:
        import bpy
    except ImportError:
        parser.error("Run this script inside Blender with -b saved_scene.blend --python ... --")
    source_hashes = {path: _sha256(REPO / path) for path in SOURCES if (REPO / path).is_file()}
    from forge_core.access import access_corridors, part_box_geometry
    from forge_core.agent import scene_revision
    from forge_core.core import Scene

    source_bytes = args.scene.read_bytes()
    scene_file_hash = hashlib.sha256(source_bytes).hexdigest()
    document = json.loads(source_bytes)
    scene = Scene.from_dict(document)
    revision = scene_revision(scene)
    corridors = access_corridors(scene)
    expected = {part["id"]: part_box_geometry(scene, part["id"])
                for part in document.get("assembly", {}).get("parts", [])}
    blend_path = Path(bpy.data.filepath)
    if not blend_path.is_file():
        parser.error("Open a saved Blender file before running this audit")
    protected = {args.scene.resolve(), blend_path.resolve(), *(REPO / path for path in SOURCES)}
    if args.output.resolve() in protected:
        parser.error("The report output must not overwrite a scene or source file")
    original_hash = _sha256(blend_path)
    meshes, excluded = collect_blender_meshes(bpy)
    report = audit_meshes(corridors, meshes, expected, revision,
                          bpy.context.scene.get("tide_access_revision"),
                          baseline=args.allow_untagged_baseline)
    report.update(schema_version=1, tested_at_utc=datetime.now(timezone.utc).isoformat(),
                  blender_version=bpy.app.version_string,
                  identity={"blend": str(blend_path), "blend_sha256": original_hash,
                            "scene": str(args.scene), "scene_file_sha256": scene_file_hash,
                            "scene_revision": revision,
                            "source_sha256": source_hashes},
                  coverage={"render_visible_colliders": len(meshes), "excluded": excluded,
                            "unresolved_objects": [m["id"] for m in meshes if m.get("error")],
                            "declared_parts": len(expected), "corridors": len(corridors),
                            "segments": sum(c.get("kind", "segment") == "segment" for c in corridors),
                            "turn_enclosures": sum(c.get("kind") == "turn_enclosure" for c in corridors)},
                  read_only=True)
    identity_errors = []
    if _sha256(blend_path) != original_hash:
        identity_errors.append("Saved Blender source changed while the audit ran")
    if _sha256(args.scene) != scene_file_hash:
        identity_errors.append("Native scene source changed while the audit ran")
    if any(not (REPO / path).is_file() or _sha256(REPO / path) != value
           for path, value in source_hashes.items()):
        identity_errors.append("Audit implementation changed while it was running")
    if identity_errors:
        report["status"] = "unknown"
        report["identity_errors"] = identity_errors
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print("TIDE_ACCESS_CONTEXT=" + json.dumps({"status": report["status"],
          "clearance": report["clearance"]["status"], "parity": report["parity"]["status"],
          "report": str(args.output)}))
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    arguments = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    raise SystemExit(main(arguments))
