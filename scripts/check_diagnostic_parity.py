#!/usr/bin/env python3
"""Compare exact native diagnostic rays with a real saved Blender scene.

Ordinary Python launches a read-only Blender worker::

    python scripts/check_diagnostic_parity.py --blender blender \
        --blend /tmp/repaired.blend --scene examples/tide_access_repaired.json \
        --camera-json /tmp/access-camera.json --width 256 --height 192 \
        --output /tmp/diagnostic-parity/report.json

The independent assembly reference intersects actual evaluated triangles in
float64, after conservative world-AABB filtering. Blender's BVH supplies a
separate cross-check and a bounded full-context query. It does not intersect
the native box equations a second time. Assembly parity and full-scene
visibility are separate results: machinery can legitimately hide a correctly
matched native part. Samples are pixel-center geometric rays, with no
antialiasing, shading, transparency or image decoding.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
import secrets
import struct
import subprocess
import sys
import tempfile
import zlib

import numpy as np


REPO = Path(__file__).resolve().parents[1]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

DEPTH_TOLERANCE = 2e-5
NORMAL_TOLERANCE = 2e-4
MAX_PIXELS = 262_144
MAX_REFERENCE_PAIRS = 25_000_000
SOURCES = (
    "scripts/check_diagnostic_parity.py", "scripts/audit_access_context.py",
    "forge_core/diagnostics.py", "forge_core/camera.py", "forge_core/core.py",
    "forge_core/access.py", "forge_core/spatial.py", "forge_core/agent.py",
)
VISIBILITY = {
    "0": "background", "1": "registered_part_visible",
    "2": "unregistered_context_visible", "3": "assembly_context_depth_tie",
    "4": "unverified",
}


def _sha256(path):
    result = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def _state(states):
    return "fail" if "fail" in states else "unknown" if "unknown" in states else "pass"


def empty_surface(shape):
    """A miss is ID zero and NaN floating data, never a zero-distance hit."""
    return {"part_id": np.zeros(shape, np.int32),
            "component_id": np.zeros(shape, np.int32),
            "object_id": np.zeros(shape, np.int32),
            "depth": np.full(shape, np.nan, np.float64),
            "normal": np.full((*shape, 3), np.nan, np.float64)}


def compare_buffers(native, actual, *, unverified=None,
                    depth_tolerance=DEPTH_TOLERANCE,
                    normal_tolerance=NORMAL_TOLERANCE):
    """Compare every unambiguous sample; retain incomplete coverage as unknown.

    This function deliberately detects a lost one-pixel rail. There is no image
    erosion, minimum object area, average-only metric or boundary forgiveness.
    """
    status = np.asarray(native["status"])
    shape = status.shape
    if status.ndim != 2:
        raise ValueError("Native status must be a height-by-width array")
    for values in (native, actual):
        for key in ("part_id", "component_id", "depth", "normal"):
            expected = (*shape, 3) if key == "normal" else shape
            if np.shape(values[key]) != expected:
                raise ValueError(f"Invalid {key} buffer shape")
    if not np.isin(status, [0, 1, 2, 3]).all():
        raise ValueError("Unknown native diagnostic status code")
    excluded = np.zeros(shape, bool) if unverified is None else np.asarray(unverified, bool)
    if excluded.shape != shape:
        raise ValueError("Unverified mask must match the image shape")
    known = ((status == 0) | (status == 1)) & ~excluded
    nhit, ahit = status == 1, actual["part_id"] > 0
    reasons = {
        "hit_or_background": known & (nhit != ahit),
        "part_id": known & nhit & ahit & (native["part_id"] != actual["part_id"]),
        "component_id": known & nhit & ahit & (native["component_id"] != actual["component_id"]),
    }
    hits = known & nhit & ahit
    with np.errstate(invalid="ignore"):
        depth_error = np.abs(native["depth"] - actual["depth"])
        normal_error = np.linalg.norm(native["normal"] - actual["normal"], axis=-1)
        finite = (np.isfinite(native["depth"]) & np.isfinite(actual["depth"]) &
                  np.isfinite(native["normal"]).all(axis=-1) &
                  np.isfinite(actual["normal"]).all(axis=-1))
        valid = (finite & (native["depth"] >= 0) & (actual["depth"] >= 0) &
                 (native["part_id"] > 0) & (native["component_id"] > 0) &
                 (actual["component_id"] > 0) &
                 (np.abs(np.linalg.norm(native["normal"], axis=-1) - 1) <= normal_tolerance) &
                 (np.abs(np.linalg.norm(actual["normal"], axis=-1) - 1) <= normal_tolerance))
        reasons["invalid_hit_data"] = hits & ~valid
        reasons["depth"] = hits & valid & (depth_error > depth_tolerance)
        reasons["world_geometric_normal"] = hits & valid & (normal_error > normal_tolerance)
    mismatch = np.logical_or.reduce(list(reasons.values()))
    counts = {key: int(mask.sum()) for key, mask in reasons.items()}
    unknown = (status == 3) | excluded
    ambiguous = status == 2
    tested_status = "fail" if mismatch.any() else "pass" if hits.any() else "unknown"
    coverage_status = "unknown" if (unknown | ambiguous).any() or not hits.any() else "pass"
    samples = []
    for y, x in np.argwhere(mismatch)[:100]:
        samples.append({"x": int(x), "y": int(y),
                        "reasons": [key for key, mask in reasons.items() if mask[y, x]],
                        "native_part_id": int(native["part_id"][y, x]),
                        "actual_part_id": int(actual["part_id"][y, x]),
                        "native_component_id": int(native["component_id"][y, x]),
                        "actual_component_id": int(actual["component_id"][y, x])})
    finite_hits = hits & finite
    return {"status": _state([tested_status, coverage_status]),
            "tested_subset_status": tested_status,
            "coverage_status": coverage_status,
            "pixels": int(status.size), "tested_pixels": int(known.sum()),
            "tested_hit_pixels": int(hits.sum()),
            "ambiguous_pixels": int(ambiguous.sum()),
            "unknown_pixels": int(unknown.sum()),
            "mismatched_pixels": int(mismatch.sum()), "mismatches_by_kind": counts,
            "maximum_depth_error": float(depth_error[finite_hits].max()) if finite_hits.any() else None,
            "maximum_normal_l2_error": float(normal_error[finite_hits].max()) if finite_hits.any() else None,
            "depth_absolute_tolerance": depth_tolerance,
            "normal_l2_tolerance": normal_tolerance,
            "mismatch_examples": samples,
            "examples_truncated": int(mismatch.sum()) > len(samples)}


def combine_surfaces(assembly, context, native_status, *, unverified=None,
                     depth_tolerance=DEPTH_TOLERANCE):
    """Merge independent mesh BVHs and mark true context occlusion explicitly.

    A separate context BVH exposes coplanar assembly/context ties even when a
    single combined BVH would arbitrarily return the registered triangle first.
    """
    shape = np.shape(native_status)
    ahit, chit = assembly["object_id"] > 0, context["object_id"] > 0
    both = ahit & chit
    with np.errstate(invalid="ignore"):
        context_first = chit & (~ahit | (context["depth"] < assembly["depth"]))
        tied = both & (np.abs(context["depth"] - assembly["depth"]) <= depth_tolerance)
        occluded = both & (context["depth"] < assembly["depth"] - depth_tolerance)
    full = {key: np.where(context_first[..., None], context[key], assembly[key])
            if key == "normal" else np.where(context_first, context[key], assembly[key])
            for key in assembly}
    visibility = np.zeros(shape, np.uint8)
    visibility[ahit] = 1
    visibility[context_first] = 2
    visibility[tied] = 3
    unknown = np.isin(native_status, [2, 3])
    if unverified is not None:
        unknown |= unverified
    visibility[unknown] = 4
    report = {"status": "unknown" if (tied | unknown).any() else "pass",
              "status_codes": VISIBILITY,
              "counts": {name: int((visibility == int(code)).sum())
                         for code, name in VISIBILITY.items()},
              "context_occluded_native_pixels": int((occluded & ~unknown).sum()),
              "context_only_pixels": int((chit & ~ahit & ~unknown).sum()),
              "occluded_native_part_pixels": {
                  str(int(index)): int(count) for index, count in
                  zip(*np.unique(assembly["part_id"][occluded & ~unknown], return_counts=True))},
              "tie_depth_absolute_tolerance": depth_tolerance}
    return full, visibility, report


def component_interior_origins(origins, boxes):
    """Separate-box interior surfaces and a native solid union can disagree.

    Conservatively exclude every origin strictly inside any component. Even an
    origin inside only one box can enter another overlapping box before leaving
    the union: the separate-triangle reference then sees an internal entry while
    the native diagnostic correctly returns the exposed union exit. Some
    interior rays would agree, but proving that requires a ray-specific union
    reference. Boundary origins retain the native diagnostic's ambiguity.
    """
    origins = np.asarray(origins, np.float64)
    unique, inverse = np.unique(origins, axis=0, return_inverse=True)
    inside = np.zeros(len(unique), bool)
    for box in boxes:
        normals = np.asarray([p["normal"] for p in box["planes"]], np.float64)
        offsets = np.asarray([p["offset"] for p in box["planes"]], np.float64)
        inside |= np.all(unique @ normals.T < offsets, axis=1)
    return inside[inverse]


def intersect_triangles(origins, directions, triangles):
    """Float64 Möller–Trumbore intersections of actual evaluated triangles.

    Inputs broadcast over their leading dimensions. No barycentric expansion
    accepts an exterior ray as a hit. AABB padding is only a candidate filter;
    this independent triangle test decides whether a surface was hit.
    """
    triangles = np.asarray(triangles, np.float64)
    origins, directions = np.asarray(origins, np.float64), np.asarray(directions, np.float64)
    edge1, edge2 = triangles[..., 1, :] - triangles[..., 0, :], triangles[..., 2, :] - triangles[..., 0, :]
    pvec = np.cross(directions, edge2)
    determinant = np.sum(edge1 * pvec, axis=-1)
    tvec = origins - triangles[..., 0, :]
    qvec = np.cross(tvec, edge1)
    with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
        u = np.sum(tvec * pvec, axis=-1) / determinant
        v = np.sum(directions * qvec, axis=-1) / determinant
        depth = np.sum(edge2 * qvec, axis=-1) / determinant
        normals = np.cross(edge1, edge2)
        normals = normals / np.linalg.norm(normals, axis=-1)[..., None]
        valid = ((determinant != 0) & np.isfinite(depth) & np.isfinite(u) & np.isfinite(v) &
                 (depth >= 0) & (u >= 0) & (v >= 0) & (u + v <= 1))
        barycentric = np.stack([1 - u - v, u, v], axis=-1)
    return depth, normals, valid, barycentric


def aabb_candidates(vertices, origins, directions):
    """Conservative world-AABB filter; never a surface-hit reference."""
    vertices = np.asarray(vertices, np.float64)
    scale = max(1., float(np.max(np.abs(vertices))), float(np.max(np.abs(origins))))
    padding = 128 * np.finfo(np.float64).eps * scale
    lower, upper = vertices.min(axis=0) - padding, vertices.max(axis=0) + padding
    parallel = directions == 0
    with np.errstate(divide="ignore", invalid="ignore"):
        a, b = (lower - origins) / directions, (upper - origins) / directions
    near = np.where(parallel, -np.inf, np.minimum(a, b)).max(axis=1)
    far = np.where(parallel, np.inf, np.maximum(a, b)).min(axis=1)
    outside = np.any(parallel & ((origins < lower) | (origins > upper)), axis=1)
    return np.flatnonzero(~outside & (far >= np.maximum(near, 0)))


def trace_triangle_meshes(meshes, object_indices, part_indices, component_indices, origins, directions, shape):
    """Exhaustive actual-mesh reference after conservative per-mesh filtering."""
    result = empty_surface(shape)
    candidates = [(mesh, aabb_candidates(mesh["vertices"], origins, directions)) for mesh in meshes]
    work = sum(len(rows) * len(mesh["triangles"]) for mesh, rows in candidates)
    report = {"status": "pass", "method": "float64_actual_triangles_after_conservative_world_aabb_filter",
              "ray_triangle_pairs": work, "maximum_ray_triangle_pairs": MAX_REFERENCE_PAIRS}
    if work > MAX_REFERENCE_PAIRS:
        return result, {**report, "status": "unknown", "reason": "Independent triangle reference exceeds its explicit work budget"}
    flat = {key: array.reshape((-1, 3) if key == "normal" else -1) for key, array in result.items()}
    for mesh, rows in candidates:
        if not len(rows):
            continue
        triangles = np.asarray(mesh["vertices"], np.float64)[np.asarray(mesh["triangles"], np.int64)]
        # Box parity ensures twelve triangles per registered component, but
        # retain a bounded batch if this helper is reused for larger meshes.
        batch = max(1, 131_072 // max(len(triangles), 1))
        for start in range(0, len(rows), batch):
            selected = rows[start:start + batch]
            depths, normals, valid, _ = intersect_triangles(origins[selected, None, :],
                                                            directions[selected, None, :], triangles[None, ...])
            depths = np.where(valid, depths, np.inf)
            closest = depths.argmin(axis=1)
            distance = depths[np.arange(len(selected)), closest]
            prior = np.where(np.isfinite(flat["depth"][selected]), flat["depth"][selected], np.inf)
            nearer = np.isfinite(distance) & (distance < prior)
            hit_rows = selected[nearer]
            flat["depth"][hit_rows] = distance[nearer]
            flat["normal"][hit_rows] = normals[0, closest[nearer]]
            flat["object_id"][hit_rows] = object_indices[mesh["id"]]
            flat["part_id"][hit_rows] = part_indices.get(mesh["id"], -1)
            flat["component_id"][hit_rows] = component_indices.get(mesh["id"], 0)
    return result, report


def _trace_meshes(meshes, object_indices, part_indices, component_indices, origins, directions, shape):
    from mathutils import Vector
    from mathutils.bvhtree import BVHTree

    result = empty_surface(shape)
    validation = {"status": "pass", "unverified_hit_pixels": 0, "examples": [],
                  "unknown_mask": np.zeros(shape, bool)}
    if not meshes:
        return result, result.copy(), validation
    vertices, triangles, owners = [], [], []
    offset = 0
    for mesh in meshes:
        vertices.extend(np.asarray(mesh["vertices"]).tolist())
        faces = np.asarray(mesh["triangles"], np.int64)
        triangles.extend((faces + offset).tolist())
        owners.extend([mesh["id"]] * len(faces))
        offset += len(mesh["vertices"])
    tree = BVHTree.FromPolygons(vertices, triangles, all_triangles=True, epsilon=0)
    flat = {key: array.reshape((-1, 3) if key == "normal" else -1)
            for key, array in result.items()}
    triangle_ids = np.full(len(origins), -1, np.int64)
    for index, (origin, direction) in enumerate(zip(origins, directions)):
        location, normal, triangle, distance = tree.ray_cast(Vector(origin), Vector(direction))
        if location is None:
            continue
        owner = owners[triangle]
        triangle_ids[index] = triangle
        flat["object_id"][index] = object_indices[owner]
        flat["part_id"][index] = part_indices.get(owner, -1)
        flat["component_id"][index] = component_indices.get(owner, 0)
        # BVH uses float32 internally. Reproject its returned world point onto
        # the original double-precision normalized ray for a shared distance.
        flat["depth"][index] = np.dot(np.asarray(location) - origin, direction)
        values = np.asarray(normal, np.float64)
        flat["normal"][index] = values / np.linalg.norm(values)
    refined = {key: value.copy() for key, value in result.items()}
    selected = np.flatnonzero(triangle_ids >= 0)
    if len(selected):
        actual_triangles = np.asarray(vertices, np.float64)[np.asarray(triangles, np.int64)[triangle_ids[selected]]]
        depth, normal, valid, barycentric = intersect_triangles(origins[selected], directions[selected], actual_triangles)
        good = selected[valid]
        refined["depth"].reshape(-1)[good] = depth[valid]
        refined["normal"].reshape(-1, 3)[good] = normal[valid]
        bad = selected[~valid]
        validation["unknown_mask"].reshape(-1)[bad] = True
        validation["unverified_hit_pixels"] = len(bad)
        validation["status"] = "unknown" if len(bad) else "pass"
        for local_index in np.flatnonzero(~valid)[:20]:
            index = int(selected[local_index])
            validation["examples"].append({
                "x": index % shape[1], "y": index // shape[1],
                "object": owners[triangle_ids[index]],
                "reason": "BVH candidate triangle is not intersected by the original float64 world ray",
                "bvh_depth": float(result["depth"].reshape(-1)[index]),
                "triangle_plane_depth": float(depth[local_index]) if np.isfinite(depth[local_index]) else None,
                "barycentric": [float(v) if np.isfinite(v) else None for v in barycentric[local_index]],
                "ray_origin": origins[index].tolist(), "ray_direction": directions[index].tolist(),
                "actual_triangle": actual_triangles[local_index].tolist(),
            })
    return result, refined, validation


def _write_png(path, rgb):
    """Lossless RGB display maps; integer IDs remain in NPZ, never in colors."""
    rgb = np.ascontiguousarray(rgb, np.uint8)
    height, width, channels = rgb.shape
    if channels != 3:
        raise ValueError("Expected RGB pixels")
    def chunk(kind, content):
        return struct.pack(">I", len(content)) + kind + content + struct.pack(">I", zlib.crc32(kind + content))
    raw = b"".join(b"\0" + row.tobytes() for row in rgb)
    path.write_bytes(b"\x89PNG\r\n\x1a\n" +
                     chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) +
                     chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def _artifact_paths(output):
    return {name: output.with_name(output.stem + suffix) for name, suffix in
            (("buffers", ".buffers.npz"), ("parts", ".parts.png"),
             ("depth", ".depth.png"), ("normals", ".normals.png"))}


def _save_artifacts(output, arrays, metadata, full, visibility):
    paths = _artifact_paths(output)
    np.savez_compressed(paths["buffers"], **arrays)
    shape = full["part_id"].shape
    colors = np.full((*shape, 3), [16, 21, 29], np.uint8)
    colors[full["part_id"] == -1] = [105, 112, 124]
    palette = {}
    for part in metadata["parts"]:
        rgb = [64 + value % 176 for value in hashlib.sha256(part["id"].encode()).digest()[:3]]
        palette[str(part["index"])] = rgb
        colors[full["part_id"] == part["index"]] = rgb
    colors[visibility == 3] = [255, 57, 216]
    colors[visibility == 4] = [255, 178, 45]
    _write_png(paths["parts"], colors)
    valid = np.isfinite(full["depth"])
    depth_image = np.zeros((*shape, 3), np.uint8)
    limits = [float(full["depth"][valid].min()), float(full["depth"][valid].max())] if valid.any() else None
    if limits:
        values = np.zeros(shape)
        values[valid] = 1 - (full["depth"][valid] - limits[0]) / max(limits[1] - limits[0], 1e-12)
        depth_image[valid] = np.repeat((32 + 223 * values[valid]).astype(np.uint8)[:, None], 3, axis=1)
    _write_png(paths["depth"], depth_image)
    normal_image = np.zeros((*shape, 3), np.uint8)
    normal_image[valid] = np.clip((full["normal"][valid] + 1) * 127.5, 0, 255).astype(np.uint8)
    _write_png(paths["normals"], normal_image)
    return {"files": {key: {"path": str(path), "sha256": _sha256(path)}
                      for key, path in paths.items()},
            "part_palette_rgb": palette,
            "context_rgb": [105, 112, 124], "background_rgb": [16, 21, 29],
            "ambiguous_rgb": [255, 57, 216], "unverified_rgb": [255, 178, 45],
            "depth_display_range": limits,
            "depth_display": "Nearer is brighter; raw world ray distances are in NPZ",
            "normal_display": "RGB = (world triangle-winding normal + 1) / 2",
            "id_storage": "Integer NPZ IDs are authoritative; PNG colors are display only"}


def _pick_evidence(scene, native, assembly, full, visibility, metadata, origins, directions):
    """Check bounded representative picks against maps and actual mesh hits.

    Favor the least-covered visible parts, so small rails participate. Include
    native points hidden by real scene context and explicitly ambiguous points.
    These examples supplement the exhaustive map comparison; they do not stand
    in for it.
    """
    from forge_core.diagnostics import pick_pixel

    height, width = native["status"].shape
    selections = {}
    hit = native["status"] == 1
    part_ids, counts = np.unique(native["part_id"][hit], return_counts=True)
    for index in np.argsort(counts, kind="stable")[:12]:
        candidates = np.argwhere(hit & (native["part_id"] == part_ids[index]))
        y, x = candidates[len(candidates) // 2]
        selections[(int(x), int(y))] = "small_visible_native_part"
    for mask, label, limit in (
            (hit & (visibility == 2) & (assembly["object_id"] > 0), "native_part_hidden_by_context", 4),
            (native["status"] == 2, "ambiguous_native_boundary", 4),
            (native["status"] == 0, "native_background", 1)):
        candidates = np.argwhere(mask)
        if len(candidates):
            for index in np.linspace(0, len(candidates) - 1, min(limit, len(candidates)), dtype=int):
                y, x = candidates[index]
                selections[(int(x), int(y))] = label
    records, failures, unknown_count = [], 0, 0
    names = {0: "background", 1: "hit", 2: "ambiguous", 3: "unknown"}
    for (x, y), selection in selections.items():
        picked = pick_pixel(scene, x, y, camera=metadata["camera"], width=width, height=height)
        errors = []
        if picked["status"] != names[int(native["status"][y, x])]:
            errors.append("Pick status differs from native map")
        verified = visibility[y, x] != 4
        if picked["status"] == "hit" and verified:
            component = metadata["components"][int(native["component_id"][y, x]) - 1]
            if (picked["part_id"] != component["part_id"] or
                    picked["component_id"] != int(assembly["component_id"][y, x])):
                errors.append("Pick identity differs from actual assembly mesh")
            if abs(picked["depth"] - assembly["depth"][y, x]) > DEPTH_TOLERANCE:
                errors.append("Pick depth differs from actual assembly mesh")
            if np.linalg.norm(np.asarray(picked["normal"]) - assembly["normal"][y, x]) > NORMAL_TOLERANCE:
                errors.append("Pick world geometric normal differs from actual assembly mesh")
            ray_index = y * width + x
            expected_point = origins[ray_index] + directions[ray_index] * assembly["depth"][y, x]
            if np.linalg.norm(np.asarray(picked["point"]) - expected_point) > DEPTH_TOLERANCE:
                errors.append("Pick world point differs from actual assembly mesh")
        failures += bool(errors)
        unknown_count += not verified
        records.append({"selection": selection,
                        "status": "fail" if errors else "pass" if verified else "unknown",
                        "errors": errors, "pick": picked,
                        "full_scene_visibility": VISIBILITY[str(int(visibility[y, x]))],
                        "actual_full_object_index": int(full["object_id"][y, x]),
                        "actual_full_part_index": int(full["part_id"][y, x]),
                        "actual_full_depth": float(full["depth"][y, x]) if np.isfinite(full["depth"][y, x]) else None})
    tested = "fail" if failures else "pass" if len(records) > unknown_count else "unknown"
    return {"status": _state([tested, "unknown" if unknown_count else "pass"]),
            "tested_subset_status": tested, "unknown_examples": unknown_count,
            "scope": "Representative native picks agree with the map and actual assembly mesh; full-scene occlusion is reported separately",
            "examples": records, "failed_examples": failures}


def _worker(config):
    import bpy
    from forge_core.access import part_box_geometry
    from forge_core.agent import scene_revision
    from forge_core.camera import camera_rays
    from forge_core.core import Scene
    from forge_core.diagnostics import render_diagnostics
    from scripts.audit_access_context import audit_components, collect_blender_meshes, _geometry_digest

    scene_path, output = Path(config["scene"]), Path(config["output"])
    document = json.loads(scene_path.read_text(encoding="utf-8"))
    scene = Scene.from_dict(document)
    revision = scene_revision(scene)
    width, height = config["width"], config["height"]
    native, metadata = render_diagnostics(scene, camera=config.get("camera"),
                                          view=config.get("view"), width=width, height=height)
    origins, directions = camera_rays(metadata["camera"], width, height)
    expected = {part["id"]: part_box_geometry(scene, part["id"])
                for part in document.get("assembly", {}).get("parts", [])}
    meshes, excluded = collect_blender_meshes(bpy)
    parity, proven = audit_components(expected, meshes, revision,
                                      bpy.context.scene.get("tide_access_revision"))
    unresolved = [m for m in meshes if m.get("error")]
    supported = [m for m in meshes if not m.get("error")]
    object_indices = {m["id"]: index for index, m in enumerate(meshes, 1)}
    parts = {part["id"]: part["index"] for part in metadata["parts"]}
    components = {(c["part_id"], c["component_index"]): c["index"] for c in metadata["components"]}
    part_indices = {m["id"]: parts[m["part_id"]] for m in supported if m["id"] in proven and m["part_id"] in parts}
    component_indices = {m["id"]: components[(m["part_id"], m["component_index"])]
                         for m in supported if m["id"] in part_indices}
    assembly_meshes = [m for m in supported if m["id"] in proven]
    context_meshes = [m for m in supported if m["id"] not in proven]
    assembly, reference = trace_triangle_meshes(assembly_meshes, object_indices, part_indices,
                                               component_indices, origins, directions, (height, width))
    assembly_bvh, _, assembly_validation = _trace_meshes(assembly_meshes, object_indices,
                                                        part_indices, component_indices,
                                                        origins, directions, (height, width))
    context_bvh, context, context_validation = _trace_meshes(context_meshes, object_indices,
                                                            {}, {}, origins, directions, (height, width))
    boxes = [box for geometry in expected.values() for box in geometry.get("boxes", [])]
    interior = component_interior_origins(origins, boxes).reshape(height, width)
    unverified = interior.copy()
    if unresolved or parity["status"] != "pass" or reference["status"] != "pass":
        unverified[:] = True
    comparison = compare_buffers(native, assembly, unverified=unverified)
    bvh_comparison = compare_buffers(native, assembly_bvh, unverified=unverified)
    bvh_precision_status = "unknown" if bvh_comparison["mismatched_pixels"] else "pass"
    context_unverified = unverified | context_validation["unknown_mask"]
    full, visibility, context_report = combine_surfaces(assembly, context, native["status"], unverified=context_unverified)
    context_pairs = sum(len(aabb_candidates(m["vertices"], origins, directions)) * len(m["triangles"])
                        for m in context_meshes)
    context_report["numerical_reference"] = {
        "method": "Float32 Blender BVH traversal; each returned triangle intersected again in float64",
        "limitation": "Hit refinement cannot exclude a BVH boundary false miss or a wrongly ordered near-tied first hit; full-context visibility is not a float64 exhaustive certificate",
        "unverified_hit_pixels": context_validation["unverified_hit_pixels"],
        "exhaustive_world_aabb_ray_triangle_pairs": context_pairs,
        "exhaustive_reference_budget": MAX_REFERENCE_PAIRS,
    }
    inventory = [{"index": object_indices[m["id"]], "id": m["id"],
                  "part_id": m.get("part_id"), "native_parity_proven": m["id"] in proven,
                  **({"error": m["error"]} if m.get("error") else
                     {"vertices": len(m["vertices"]), "triangles": len(m["triangles"]),
                      "geometry_sha256": _geometry_digest(m["vertices"], m["triangles"])})}
                 for m in meshes]
    geometry_digest = hashlib.sha256(json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    arrays = {"native_" + key: value for key, value in native.items() if isinstance(value, np.ndarray)}
    for prefix, buffers in (("assembly", assembly), ("assembly_bvh", assembly_bvh),
                            ("context", context), ("context_bvh", context_bvh), ("full", full)):
        arrays.update({prefix + "_" + key: value for key, value in buffers.items()})
    arrays.update(visibility_status=visibility, interior_union_semantics_unverified=interior,
                  context_bvh_unverified=context_validation["unknown_mask"],
                  assembly_bvh_unverified=assembly_validation["unknown_mask"])
    output.parent.mkdir(parents=True, exist_ok=True)
    artifacts = _save_artifacts(output, arrays, metadata, full, visibility)
    picks = _pick_evidence(scene, native, assembly, full, visibility, metadata, origins, directions)
    part_counts = []
    for part in metadata["parts"]:
        index = part["index"]
        part_counts.append({**part,
                            "native_hit_pixels": int(((native["part_id"] == index) & (native["status"] == 1)).sum()),
                            "assembly_mesh_hit_pixels": int((assembly["part_id"] == index).sum()),
                            "full_scene_visible_pixels": int(((full["part_id"] == index) & (visibility == 1)).sum()),
                            "context_occluded_pixels": context_report["occluded_native_part_pixels"].get(str(index), 0)})
    report = {
        "schema_version": 1, "status": _state([parity["status"], reference["status"], comparison["status"], context_report["status"], picks["status"], bvh_precision_status]),
        "tested_at_utc": datetime.now(timezone.utc).isoformat(), "read_only": True,
        "blender_version": bpy.app.version_string,
        "method": "Independent float64 actual-assembly triangle intersections; evaluated context BVH with float64 hit refinement",
        "identity": {**config["identity"], "scene_revision": revision,
                     "loaded_blend": str(Path(bpy.data.filepath).resolve()),
                     "evaluated_geometry_sha256": geometry_digest},
        "camera": metadata["camera"], "resolution": {"width": width, "height": height},
        "semantics": {
            "pixel_coordinates": "Integer x,y; top-left origin; one normalized world ray through each pixel center",
            "depth": "World distance along the normalized ray from its per-pixel origin; NaN on miss",
            "normal": "World geometric triangle-winding normal; outward for verified native boxes; never a bump or shaded normal",
            "visibility": "First geometric triangle surface, treating all meshes as opaque; merges the actual assembly reference and unregistered context",
            "clipping": "Forward rays only; native camera has no near/far clipping planes",
            "context_ties": "An assembly/context depth tie is unresolved; context-object ties may select either context triangle",
            "excluded_image_effects": ["antialiasing", "transparency", "reflections", "refraction", "lighting", "bump normals"],
            "unsupported_interior": "Origins strictly inside any native box component are conservatively unverified: a ray can encounter an internal overlapping-component entry before the exposed union exit, even when it starts inside only one component",
        },
        "coverage": {"pixels": width * height, "render_visible_meshes": len(meshes),
                     "registered_components": len(proven), "context_meshes": len(supported) - len(proven),
                     "unsupported_objects": [{"id": m["id"], "reason": m["error"]} for m in unresolved],
                     "component_interior_origin_pixels": int(interior.sum()), "excluded_objects": excluded},
        "component_geometry_parity": parity, "triangle_reference": reference, "ray_parity": comparison,
        "blender_bvh_crosscheck": {"precision_status": bvh_precision_status, "comparison": bvh_comparison,
                                   "assembly_hit_refinement": {k: v for k, v in assembly_validation.items() if k != "unknown_mask"},
                                   "context_hit_refinement": {k: v for k, v in context_validation.items() if k != "unknown_mask"},
                                   "role": "Independent numerical cross-check; native parity uses all actual assembly triangles in float64, not the BVH's candidate choice"},
        "full_scene_visibility": context_report, "pick_evidence": picks, "parts": part_counts,
        "components": metadata["components"], "objects": inventory,
        "native_metadata": metadata, "artifacts": artifacts,
    }
    output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print("TIDE_DIAGNOSTIC_PARITY=" + json.dumps({"status": report["status"], "report": str(output),
          "ray_parity": comparison["status"], "context_occluded_native_pixels": context_report["context_occluded_native_pixels"]}))
    # The wrapper preserves and prints unknown/fail reports. Blender process
    # failure is reserved for crashes or worker exceptions.
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--blender", default="blender")
    parser.add_argument("--blend", type=Path, required=True)
    parser.add_argument("--scene", type=Path, required=True)
    framing = parser.add_mutually_exclusive_group()
    framing.add_argument("--camera-json", type=Path)
    framing.add_argument("--view", choices=("front", "right", "top", "iso"))
    parser.add_argument("--width", type=int, default=256)
    parser.add_argument("--height", type=int, default=192)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    if not 1 <= args.width <= 2048 or not 1 <= args.height <= 2048 or args.width * args.height > MAX_PIXELS:
        parser.error(f"Resolution must use 1..2048 pixels per side and at most {MAX_PIXELS} pixels")
    executable = shutil.which(args.blender)
    if executable is None:
        parser.error(f"Blender executable not found: {args.blender}")
    inputs = [args.blend.resolve(), args.scene.resolve()]
    if args.camera_json:
        inputs.append(args.camera_json.resolve())
    for path in inputs:
        if not path.is_file():
            parser.error(f"Input file not found: {path}")
    output = args.output.resolve()
    protected = {*inputs, *(REPO / path for path in SOURCES)}
    log_path = output.with_name(output.stem + ".blender.log")
    if any(path.resolve() in protected for path in [output, log_path, *_artifact_paths(output).values()]):
        parser.error("Outputs must not overwrite source, camera, or scene files")
    identity = {"run_id": secrets.token_hex(16),
                "blend": str(inputs[0]), "blend_sha256": _sha256(inputs[0]),
                "scene": str(inputs[1]), "scene_file_sha256": _sha256(inputs[1]),
                "source_sha256": {path: _sha256(REPO / path) for path in SOURCES}}
    camera = None
    if args.camera_json:
        camera = json.loads(args.camera_json.read_text(encoding="utf-8"))
        identity.update(camera_file=str(inputs[2]), camera_file_sha256=_sha256(inputs[2]))
    config = {"scene": str(inputs[1]), "output": str(output), "identity": identity,
              "camera": camera, "view": args.view if camera is None else None,
              "width": args.width, "height": args.height}
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="tide-diagnostic-parity-") as directory:
        config_path = Path(directory) / "config.json"
        config_path.write_text(json.dumps(config, allow_nan=False), encoding="utf-8")
        command = [executable, "-b", str(inputs[0]), "--python-exit-code", "1",
                   "--python", str(Path(__file__).resolve()), "--", "--inside-blender", str(config_path)]
        with log_path.open("w", encoding="utf-8") as stream:
            completed = subprocess.run(command, stdout=stream, stderr=subprocess.STDOUT, check=False)
    if completed.returncode != 0 or not output.is_file():
        print(f"Blender diagnostic worker failed; see {log_path}", file=sys.stderr)
        return 1
    report = json.loads(output.read_text(encoding="utf-8"))
    if report.get("identity", {}).get("run_id") != identity["run_id"]:
        print(f"Blender did not produce a fresh report for this run; see {log_path}", file=sys.stderr)
        return 1
    changed = []
    checks = {inputs[0]: identity["blend_sha256"], inputs[1]: identity["scene_file_sha256"],
              **{REPO / path: value for path, value in identity["source_sha256"].items()}}
    if args.camera_json:
        checks[inputs[2]] = identity["camera_file_sha256"]
    for path, digest in checks.items():
        if not path.is_file() or _sha256(path) != digest:
            changed.append(str(path))
    if report["identity"]["loaded_blend"] != str(inputs[0]):
        changed.append("Loaded Blender file differs from the requested input")
    report["identity"]["read_only_verified"] = not changed
    report["worker_log"] = str(log_path)
    if changed:
        report["status"] = "unknown"
        report["identity_errors"] = changed
    output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(json.dumps({"status": report["status"], "report": str(output),
                      "ray_parity": report["ray_parity"]["status"],
                      "context_occluded_native_pixels": report["full_scene_visibility"]["context_occluded_native_pixels"]}))
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    arguments = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    if arguments and arguments[0] == "--inside-blender":
        raise SystemExit(_worker(json.loads(Path(arguments[1]).read_text(encoding="utf-8"))))
    raise SystemExit(main(arguments))
