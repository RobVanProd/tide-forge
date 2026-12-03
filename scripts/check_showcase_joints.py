#!/usr/bin/env python3
"""Measure actual rotor seats and full-rotation casing clearance in Blender.

The numerical helpers operate on evaluated world triangles and arbitrary axes.
The showcase supplies only object names and intended mating ends. Distances are
not copied from construction parameters. An optional rebuild writes a separate
scene, preserves unrelated geometry, and never overwrites its input.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.audit_access_context import _closed_manifold, _clip_triangle, _geometry_digest

TOLERANCE = 2e-6
LABELS = ("Intake", "Recirculation")
CHANGED_NAMES = {label + " " + suffix for label in LABELS for suffix in
                 ("structural casing", "flange fasteners", "rear pressure ring")}
SOURCES = ("add_engine_details.py", "scripts/check_showcase_joints.py",
           "scripts/audit_access_context.py", "scripts/showcase_access_blender.py")


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def geometry(mesh):
    vertices = np.asarray(mesh["vertices"], dtype=np.float64)
    indices = np.asarray(mesh["triangles"])
    if indices.dtype.kind not in "iu":
        raise ValueError("Triangle indices must be integers")
    triangles = np.asarray(indices, dtype=np.int64)
    if (vertices.ndim != 2 or vertices.shape[1:] != (3,) or not len(vertices)
            or not np.isfinite(vertices).all() or triangles.ndim != 2
            or triangles.shape[1:] != (3,) or not len(triangles)
            or np.any(triangles < 0) or np.any(triangles >= len(vertices))):
        raise ValueError("Expected finite vertices and indexed triangles")
    faces = vertices[triangles]
    normals = np.cross(faces[:, 1] - faces[:, 0], faces[:, 2] - faces[:, 0])
    if not np.isfinite(normals).all() or np.any(np.all(normals == 0, axis=1)):
        raise ValueError("Degenerate triangles cannot establish a surface relationship")
    # Loose vertices are not part of a triangle surface. They must not alter a
    # support plane, invent a contact, enlarge a rotor, or become a clash witness.
    used, remapped = np.unique(triangles, return_inverse=True)
    return vertices[used], remapped.reshape(triangles.shape)


def checked_tolerance(value):
    if isinstance(value, (bool, np.bool_)) or not np.isscalar(value):
        raise ValueError("Tolerance must be a finite nonnegative number")
    try:
        tolerance = float(value)
    except (TypeError, ValueError, OverflowError) as error:
        raise ValueError("Tolerance must be a finite nonnegative number") from error
    if not np.isfinite(tolerance) or tolerance < 0:
        raise ValueError("Tolerance must be a finite nonnegative number")
    return tolerance


def unit_axis(axis):
    axis = np.asarray(axis, dtype=np.float64)
    if axis.shape != (3,) or not np.isfinite(axis).all() or np.linalg.norm(axis) < 1e-12:
        raise ValueError("Expected a finite nonzero axis")
    return axis / np.linalg.norm(axis)


def closest_triangle_point(point, triangles):
    """Nearest point on a nonempty triangle set, using float64 faces and edges."""
    point, triangles = np.asarray(point, float), np.asarray(triangles, float)
    a, b, c = triangles[:, 0], triangles[:, 1], triangles[:, 2]
    ab, ac = b - a, c - a
    normals = np.cross(ab, ac)
    norm2 = np.einsum("ij,ij->i", normals, normals)
    valid = norm2 > np.finfo(float).tiny
    safe = np.where(valid, norm2, 1.)
    projection = point - normals * (np.einsum("ij,ij->i", point - a, normals) / safe)[:, None]
    ap = projection - a
    u = np.einsum("ij,ij->i", np.cross(ap, ac), normals) / safe
    v = np.einsum("ij,ij->i", np.cross(ab, ap), normals) / safe
    inside = valid & (u >= 0) & (v >= 0) & (u + v <= 1)
    candidates = [projection]
    distances = [np.where(inside, np.linalg.norm(projection - point, axis=1), np.inf)]
    for start, end in ((a, b), (b, c), (c, a)):
        edge = end - start
        lengths = np.einsum("ij,ij->i", edge, edge)
        t = np.clip(np.einsum("ij,ij->i", point - start, edge) / np.where(lengths > 0, lengths, 1.), 0, 1)
        candidate = start + t[:, None] * edge
        candidates.append(candidate)
        distances.append(np.linalg.norm(candidate - point, axis=1))
    distances = np.asarray(distances)
    kind, index = np.unravel_index(np.argmin(distances), distances.shape)
    return float(distances[kind, index]), candidates[kind][index], int(index)


def components(vertices, triangles):
    parents = list(range(len(vertices)))

    def root(index):
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    for face in triangles:
        for index in face[1:]:
            parents[root(int(index))] = root(int(face[0]))
    groups = {}
    for index in np.unique(triangles):
        groups.setdefault(root(int(index)), []).append(int(index))
    return [np.asarray(ids, int) for ids in groups.values()]


def _seat_contact(a_points, a_faces, b_points, b_faces, axis, tolerance):
    for points, faces in ((a_points, b_faces), (b_points, a_faces)):
        if not len(faces):
            continue
        for point in points:
            distance, closest, triangle = closest_triangle_point(point, faces)
            if distance <= tolerance:
                return {"point": point.tolist(), "other_point": closest.tolist(),
                        "distance": distance, "method": "evaluated_vertex_on_mating_triangle"}
    # Crossing planar faces can meet without containing each other's vertices.
    for first in a_faces:
        for second in b_faces:
            if np.any(first.max(axis=0) + tolerance < second.min(axis=0)) or np.any(second.max(axis=0) + tolerance < first.min(axis=0)):
                continue
            edges = np.roll(second, -1, axis=0) - second
            normals = np.cross(edges, axis)
            lengths = np.linalg.norm(normals, axis=1)
            if np.any(lengths < 1e-12):
                continue
            normals /= lengths[:, None]
            offsets = np.einsum("ij,ij->i", normals, second)
            flip = second.mean(axis=0) @ normals.T > offsets
            normals[flip] *= -1
            offsets[flip] *= -1
            clipped = _clip_triangle(first, normals, offsets, 0.)
            if len(clipped):
                point = clipped.mean(axis=0)
                distance, closest, _ = closest_triangle_point(point, second[None])
                if distance <= tolerance:
                    return {"point": point.tolist(), "other_point": closest.tolist(),
                            "distance": distance, "method": "evaluated_planar_triangle_intersection"}
    return None


def measure_axial_seat(first, second, axis=(0, 1, 0), tolerance=TOLERANCE):
    """Require every disconnected first part's +axis end to seat on the -axis end.

    The extreme-plane gap is exact for these evaluated meshes. A pass also needs
    an actual surface-contact witness for every first component; overlapping
    bounding boxes alone never establish contact. Curved unresolved seats stay
    unknown. This is geometric seating, not load-bearing or fastener engagement.
    """
    tolerance = checked_tolerance(tolerance)
    axis = unit_axis(axis)
    av, at = geometry(first)
    bv, bt = geometry(second)
    bproj = bv @ axis
    bplane = float(bproj.min())
    bpoints = bv[np.abs(bproj - bplane) <= tolerance]
    bfaces = bv[bt[np.all(np.abs(bproj[bt] - bplane) <= tolerance, axis=1)]]
    results = []
    for index, ids in enumerate(components(av, at)):
        aproj = av[ids] @ axis
        aplane = float(aproj.max())
        gap = bplane - aplane
        result = {"component": index, "first_plane": aplane, "second_plane": bplane,
                  "signed_gap": gap, "status": "fail", "contact": None}
        if abs(gap) > tolerance:
            result["reason"] = "Mating end planes are separated" if gap > 0 else "Mating end planes cross"
        else:
            apoints = av[ids[np.abs(aproj - aplane) <= tolerance]]
            face_mask = np.isin(at, ids).all(axis=1) & np.all(np.abs(av[at] @ axis - aplane) <= tolerance, axis=1)
            afaces = av[at[face_mask]]
            contact = _seat_contact(apoints, afaces, bpoints, bfaces, axis, tolerance)
            result.update(status="pass" if contact else "unknown", contact=contact,
                          reason="Actual mating surfaces touch" if contact else "No proven lateral surface contact")
        results.append(result)
    status = "fail" if any(r["status"] == "fail" for r in results) else "unknown" if any(r["status"] != "pass" for r in results) else "pass"
    return {"status": status, "axis": axis.tolist(), "numerical_tolerance": tolerance,
            "components": results, "component_count": len(results),
            "seated_components": sum(r["status"] == "pass" for r in results),
            "maximum_absolute_gap": max(abs(r["signed_gap"]) for r in results)}


def winding_number(point, triangles):
    a, b, c = (triangles[:, i] - point for i in range(3))
    la, lb, lc = (np.linalg.norm(v, axis=1) for v in (a, b, c))
    numerator = np.einsum("ij,ij->i", a, np.cross(b, c))
    denominator = (la * lb * lc + np.einsum("ij,ij->i", a, b) * lc
                   + np.einsum("ij,ij->i", b, c) * la + np.einsum("ij,ij->i", c, a) * lb)
    return float(np.sum(2 * np.arctan2(numerator, denominator)) / (4 * np.pi))


def measure_radial_clearance(rotating, casing, center, axis=(0, 1, 0), tolerance=TOLERANCE):
    """Bound a complete 360-degree rigid rotation using actual triangle surfaces.

    Every rotating triangle lies within its vertices' maximum-radius cylinder.
    Minimum projected triangle distance (including edges/interiors, not just
    vertices) bounds the casing away from that entire cylinder. If the bound
    fails, an independently classified actual interior point can prove a clash;
    absence of a sampled witness is never a clearance pass.
    """
    tolerance = checked_tolerance(tolerance)
    axis = unit_axis(axis)
    center = np.asarray(center, float)
    if center.shape != (3,) or not np.isfinite(center).all():
        raise ValueError("Expected a finite three-dimensional rotation center")
    rv, rt = geometry(rotating)
    cv, ct = geometry(casing)
    reference = np.eye(3)[np.argmin(np.abs(axis))]
    u = np.cross(axis, reference)
    u /= np.linalg.norm(u)
    v = np.cross(axis, u)
    basis = np.stack((u, v), axis=1)
    radial = np.linalg.norm((rv - center) @ basis, axis=1)
    radius = float(radial.max())
    projected = (cv[ct] - center) @ basis
    # Embed the projected triangles into XY, then measure the complete faces.
    flat = np.concatenate((projected, np.zeros((*projected.shape[:2], 1))), axis=2)
    minimum, closest, closest_index = closest_triangle_point(np.zeros(3), flat)
    gap = minimum - radius
    result = {"status": "unknown", "method": "complete_triangle_radial_envelope",
              "axis": axis.tolist(), "center": center.tolist(), "rotation_degrees": 360,
              "maximum_rotating_radius": radius, "minimum_casing_surface_radius": minimum,
              "clearance_lower_bound": gap, "numerical_tolerance": tolerance,
              "closest_casing_triangle": closest_index, "interior_witness": None,
              "scope": "This rotating object and casing only; no guarantee about other scene objects"}
    result["casing_boundary_closed"] = _closed_manifold(ct)
    if not result["casing_boundary_closed"]:
        result["reason"] = "Surface distances do not establish solid clearance for an open or inconsistently oriented casing"
        return result
    if gap > tolerance:
        result.update(status="pass", reason="Every actual casing triangle lies outside the full rotation cylinder")
        return result
    # A positive collision witness is useful; a miss in this finite search is not proof.
    candidates = np.argsort(radial)[::-1]
    candidates = candidates[radial[candidates] > minimum + tolerance][:256]
    triangles = cv[ct]
    for index in candidates:
        point = rv[index]
        if np.any(point < cv.min(axis=0)) or np.any(point > cv.max(axis=0)):
            continue
        winding = winding_number(point, triangles)
        if abs(abs(winding) - 1.) < 1e-5:
            distance, near, face = closest_triangle_point(point, triangles)
            if distance > tolerance:
                result.update(status="fail", reason="An actual rotor vertex lies inside the closed casing mesh",
                              interior_witness={"vertex": int(index), "point": point.tolist(),
                                                "winding_number": winding, "distance_to_surface": distance,
                                                "nearest_point": near.tolist(), "triangle": face})
                return result
    result["reason"] = "The radial envelope overlaps the casing, but no resolved interior witness was established"
    return result


def _evaluated_mesh(bpy, name):
    obj = bpy.data.objects.get(name)
    if obj is None or obj.hide_render:
        raise ValueError(f"Missing or hidden object: {name}")
    evaluated = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    mesh = evaluated.to_mesh()
    mesh.calc_loop_triangles()
    vertices = np.asarray([tuple(evaluated.matrix_world @ vertex.co) for vertex in mesh.vertices], float)
    triangles = np.asarray([tuple(face.vertices) for face in mesh.loop_triangles], int)
    evaluated.to_mesh_clear()
    return {"vertices": vertices, "triangles": triangles}


def _audit(bpy):
    results = {}
    for label in LABELS:
        meshes = {suffix: _evaluated_mesh(bpy, label + " " + suffix) for suffix in
                  ("copper front flange", "structural casing", "flange fasteners", "rear pressure ring", "swept turbine blades")}
        axis_obj = bpy.data.objects["Rotor_" + label + "_Assembly"]
        center = np.asarray(axis_obj.matrix_world.translation, float)
        axis = np.asarray(axis_obj.matrix_world.to_3x3() @ __import__("mathutils").Vector((0, 1, 0)), float)
        checks = {
            "front_flange_to_casing": measure_axial_seat(meshes["copper front flange"], meshes["structural casing"], axis),
            "fasteners_to_flange": measure_axial_seat(meshes["flange fasteners"], meshes["copper front flange"], axis),
            "casing_to_rear_ring": measure_axial_seat(meshes["structural casing"], meshes["rear pressure ring"], axis),
            "blade_rotation_clearance": measure_radial_clearance(meshes["swept turbine blades"], meshes["structural casing"], center, axis),
        }
        results[label] = {"checks": checks, "geometry_sha256": {name: _geometry_digest(m["vertices"], m["triangles"]) for name, m in meshes.items()}}
    statuses = [check["status"] for rotor in results.values() for check in rotor["checks"].values()]
    status = "fail" if "fail" in statuses else "unknown" if "unknown" in statuses else "pass"
    return {"status": status, "rotors": results,
            "limits": ["Seats establish geometric contact, not bolt preload, strength, sealing or fluid performance.",
                       "Rotation clearance covers each blade assembly against its casing only.",
                       "Other machinery, unnamed joints and aesthetic defects remain outside these declared checks."]}


def _rebuild_copy(bpy, output):
    from add_engine_details import build_details
    from scripts.showcase_access_blender import _context_snapshot
    before = _context_snapshot(bpy, CHANGED_NAMES)
    collection = bpy.data.collections.get("Mechanism")
    if collection is None:
        raise ValueError("Saved scene has no Mechanism collection")
    actions = {obj.name: obj.animation_data.action for obj in collection.objects if obj.animation_data and obj.animation_data.action}
    materials = {key: bpy.data.materials.get(name) for key, name in {
        "copper": "Satin aged copper", "bronze": "Machined champagne bronze", "dark_metal": "Blue black steel",
        "teal": "Turquoise channel guide", "warm_light": "Warm inspection light"}.items()}
    if not all(materials.values()):
        raise ValueError("Saved scene lacks the original machinery materials")
    for obj in list(collection.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    build_details(materials)
    for name, action in actions.items():
        obj = bpy.data.objects[name]
        obj.animation_data_create()
        obj.animation_data.action = action
    bpy.context.scene.frame_set(bpy.context.scene.frame_current)
    bpy.context.view_layer.update()
    after = _context_snapshot(bpy, CHANGED_NAMES)
    changes = sorted(name for name in before.keys() | after.keys() if before.get(name) != after.get(name))
    if changes:
        raise RuntimeError(f"Unrelated evaluated objects changed: {changes}")
    output.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(output), compress=True)
    return {"status": "pass", "unchanged_objects": len(before), "unrelated_changes": changes,
            "permitted_changes": sorted(CHANGED_NAMES), "output_blend_sha256": sha256(output)}


def _compare_saved(bpy, other):
    from scripts.showcase_access_blender import _context_snapshot
    before = _context_snapshot(bpy, CHANGED_NAMES)
    bpy.ops.wm.open_mainfile(filepath=str(other))
    after = _context_snapshot(bpy, CHANGED_NAMES)
    changes = sorted(name for name in before.keys() | after.keys() if before.get(name) != after.get(name))
    if changes:
        raise RuntimeError(f"Unrelated evaluated objects changed: {changes}")
    return {"status": "pass", "unchanged_objects": len(before), "unrelated_changes": changes,
            "permitted_changes": sorted(CHANGED_NAMES), "output_blend_sha256": sha256(other),
            "mode": "read_only_comparison_of_saved_scenes"}


def _worker(config):
    import bpy
    source = Path(bpy.data.filepath).resolve()
    original_hash = sha256(source)
    identity = dict(config["identity"])
    if str(source) != identity["input_blend"] or original_hash != identity["input_blend_sha256"]:
        raise RuntimeError("Loaded scene differs from the parent-verified input")
    identity["loaded_input_blend"] = str(source)
    before = _audit(bpy)
    report = {"schema_version": 1, "tested_at_utc": datetime.now(timezone.utc).isoformat(),
              "blender_version": bpy.app.version_string, "source": str(source),
              "source_blend_sha256": original_hash, "source_sha256": identity["source_sha256"], "identity": identity,
              "method": "Evaluated triangle end-plane seating and complete radial envelope with actual interior witnesses",
              "before": before, "after": None, "preservation": None}
    if config.get("repair_output_blend"):
        report["preservation"] = _rebuild_copy(bpy, Path(config["repair_output_blend"]))
        report["after"] = _audit(bpy)
        report["output_blend"] = config["repair_output_blend"]
    elif config.get("compare_blend"):
        other = Path(config["compare_blend"])
        if sha256(other) != identity["comparison_blend_sha256"]:
            raise RuntimeError("Comparison scene changed before it was loaded")
        report["preservation"] = _compare_saved(bpy, other)
        report["after"] = _audit(bpy)
        report["output_blend"] = str(other)
        identity["loaded_comparison_blend"] = str(Path(bpy.data.filepath).resolve())
    report["status"] = (report["after"] or before)["status"]
    report["baseline_unchanged"] = sha256(source) == original_hash
    if not report["baseline_unchanged"]:
        report["status"] = "unknown"
    output = Path(config["output"])
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print("TIDE_SHOWCASE_JOINTS=" + json.dumps({"status": report["status"], "report": str(output)}))


def _same_file(first, second):
    return first == second or (first.exists() and second.exists() and first.samefile(second))


def _validated_paths(parser, source, output, repair=None, comparison=None):
    """Resolve every write target, including existing log symlinks, before writes."""
    source, output = source.resolve(), output.resolve()
    repair = repair.resolve() if repair else None
    comparison = comparison.resolve() if comparison else None
    log = output.with_suffix(".blender.log").resolve()
    protected = {source, (ROOT / "Tide_Engine.blend").resolve(), *((ROOT / path).resolve() for path in SOURCES)}
    if comparison:
        protected.add(comparison)
    writes = [path for path in (output, log, repair) if path is not None]
    if (any(_same_file(path, item) for path in writes for item in protected)
            or any(_same_file(first, second) for i, first in enumerate(writes) for second in writes[i + 1:])):
        parser.error("Outputs must be distinct and must not overwrite input or source files")
    return source, output, log, repair, comparison


def _validate_result(report, identity, source, comparison, repair):
    """Reject stale worker output and invalidate any changed input/source bytes."""
    recorded = report.get("identity", {})
    if recorded.get("run_id") != identity["run_id"]:
        raise ValueError("Blender did not produce a fresh report for this run")
    if any(recorded.get(key) != value for key, value in identity.items()):
        raise ValueError("Worker report identity differs from the requested inputs")
    errors = []
    checks = {source: identity["input_blend_sha256"],
              **{ROOT / path: value for path, value in identity["source_sha256"].items()}}
    if comparison:
        checks[comparison] = identity["comparison_blend_sha256"]
    for path, digest in checks.items():
        if not path.is_file() or sha256(path) != digest:
            errors.append(str(path))
    if recorded.get("loaded_input_blend") != str(source):
        errors.append("Loaded input scene differs from the requested path")
    if comparison and recorded.get("loaded_comparison_blend") != str(comparison):
        errors.append("Loaded comparison scene differs from the requested path")
    final_scene = repair or comparison
    if final_scene and (not final_scene.is_file() or report.get("preservation", {}).get("output_blend_sha256") != sha256(final_scene)):
        errors.append("Measured output scene hash differs from the saved file")
    recorded["read_only_inputs_verified"] = not errors
    report["parent_validation"] = {"fresh_run_verified": True, "input_and_source_hashes_verified": not errors}
    if errors:
        report["identity_errors"] = errors
        report["status"] = "unknown"
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--blender", default="blender")
    parser.add_argument("--blend", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--repair-output-blend", type=Path)
    mode.add_argument("--compare-blend", type=Path, help="Compare an existing repaired scene without changing either .blend")
    args = parser.parse_args(argv)
    executable = shutil.which(args.blender)
    if executable is None or not args.blend.is_file() or (args.compare_blend and not args.compare_blend.is_file()):
        parser.error("An installed Blender and an existing input .blend are required")
    source, output, log, repair, comparison = _validated_paths(
        parser, args.blend, args.output, args.repair_output_blend, args.compare_blend)
    identity = {"run_id": secrets.token_hex(16), "input_blend": str(source),
                "input_blend_sha256": sha256(source), "source_sha256": {path: sha256(ROOT / path) for path in SOURCES}}
    if comparison:
        identity.update(comparison_blend=str(comparison), comparison_blend_sha256=sha256(comparison))
    output.parent.mkdir(parents=True, exist_ok=True)
    config = {"output": str(output), "repair_output_blend": str(repair) if repair else None,
              "compare_blend": str(comparison) if comparison else None, "identity": identity}
    with tempfile.TemporaryDirectory(prefix="tide-joints-") as directory:
        config_path = Path(directory) / "config.json"
        config_path.write_text(json.dumps(config))
        with log.open("w") as stream:
            completed = subprocess.run([executable, "-b", str(source), "-t", "8", "--python-exit-code", "1",
                                        "--python", str(Path(__file__).resolve()), "--", "--inside-blender", str(config_path)],
                                       stdout=stream, stderr=subprocess.STDOUT)
    if completed.returncode or not output.is_file():
        print(f"Blender joint audit failed; see {log}", file=sys.stderr)
        return 1
    try:
        report = _validate_result(json.loads(output.read_text()), identity, source, comparison, repair)
    except (ValueError, TypeError, KeyError) as error:
        print(f"Blender joint report rejected: {error}; see {log}", file=sys.stderr)
        return 1
    report["worker_log"] = str(log)
    output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    final_scene = repair or comparison
    print(json.dumps({"status": report["status"], "report": str(output), "output_blend": str(final_scene) if final_scene else None}))
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    if argv and argv[0] == "--inside-blender":
        _worker(json.loads(Path(argv[1]).read_text()))
    else:
        raise SystemExit(main(argv))
