#!/usr/bin/env python3
"""Compare sampled-surface diagnostics with real evaluated Blender triangles.

This independent BVHTree reference validates the extracted mesh intersection,
not its agreement with the continuous native field, material ownership, glass
refraction, or physical fit. Native unknown/ambiguous pixels stay unverified.
Analytic sphere/cylinder and brute ray-plane tests provide separate checks.

Example::
    python scripts/check_mesh_diagnostic_parity.py --blender blender \
        --scene examples/profile_vase.json --scene examples/profile_handle.json \
        --scene examples/profile_bracket.json \
        --output artifacts/curved-construction/mesh-parity.json
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

import numpy as np


ROOT = Path(__file__).resolve().parents[1]
DEPTH_TOLERANCE = 2e-5
NORMAL_TOLERANCE = 5e-4
SOURCE_FILES = ["scripts/check_mesh_diagnostic_parity.py", "forge_core/mesh_diagnostics.py",
                "forge_core/core.py", "forge_core/profiles.py", "forge_core/camera.py", "forge_core/agent.py"]


def compare(native, actual):
    """Check every uniquely resolved pixel; no erosion or area forgiveness."""
    status = np.asarray(native["status"]).reshape(-1)
    expected_depth = np.asarray(native["depth"]).reshape(-1)
    expected_normal = np.asarray(native["normal"]).reshape(-1, 3)
    actual_depth = np.asarray(actual["depth"]).reshape(-1)
    actual_normal = np.asarray(actual["normal"]).reshape(-1, 3)
    if (expected_depth.shape != status.shape or actual_depth.shape != status.shape or
            expected_normal.shape != (len(status), 3) or actual_normal.shape != (len(status), 3) or
            not np.isin(status, [0, 1, 2, 3]).all()):
        raise ValueError("Parity arrays have incompatible shapes or statuses")
    tested = (status == 0) | (status == 1)
    expected_hit, actual_hit = status == 1, np.isfinite(actual_depth)
    mismatch_hit = tested & (expected_hit != actual_hit)
    both = tested & expected_hit & actual_hit
    valid = (np.isfinite(expected_depth) & (expected_depth >= 0) & (actual_depth >= 0) &
             np.isfinite(expected_normal).all(axis=1) & np.isfinite(actual_normal).all(axis=1) &
             (np.abs(np.linalg.norm(expected_normal, axis=1) - 1) <= NORMAL_TOLERANCE) &
             (np.abs(np.linalg.norm(actual_normal, axis=1) - 1) <= NORMAL_TOLERANCE))
    with np.errstate(invalid="ignore"):
        depth_error = np.abs(expected_depth - actual_depth)
        normal_error = np.linalg.norm(expected_normal - actual_normal, axis=1)
    reasons = {"hit_or_background": mismatch_hit, "invalid_hit_data": both & ~valid,
               "depth": both & valid & (depth_error > DEPTH_TOLERANCE),
               "facet_normal": both & valid & (normal_error > NORMAL_TOLERANCE)}
    mismatch = np.logical_or.reduce(list(reasons.values()))
    meaningful = np.any(both & valid)
    tested_status = "fail" if mismatch.any() else "pass" if meaningful else "unknown"
    coverage = "pass" if np.all(tested) and meaningful else "unknown"
    status_name = "fail" if mismatch.any() else "pass" if coverage == "pass" else "unknown"
    good = both & valid
    return {"status": status_name, "tested_subset_status": tested_status, "coverage_status": coverage,
            "pixels": len(status), "tested_pixels": int(tested.sum()), "tested_hit_pixels": int(both.sum()),
            "ambiguous_pixels": int(np.sum(status == 2)), "unknown_pixels": int(np.sum(status == 3)),
            "mismatched_pixels": int(mismatch.sum()),
            "mismatches_by_kind": {key: int(value.sum()) for key, value in reasons.items()},
            "maximum_depth_error": float(depth_error[good].max()) if good.any() else None,
            "maximum_normal_error": float(normal_error[good].max()) if good.any() else None,
            "depth_absolute_tolerance": DEPTH_TOLERANCE, "normal_l2_tolerance": NORMAL_TOLERANCE,
            "mismatch_pixel_indices": np.flatnonzero(mismatch)[:50].tolist()}


def worker(input_path, output_path):
    import bpy
    from mathutils import Vector
    from mathutils.bvhtree import BVHTree
    with np.load(input_path, allow_pickle=False) as source:
        vertices, faces = source["vertices"], source["faces"]
        origins, directions = source["origins"], source["directions"]
    mesh = bpy.data.meshes.new("sampled-full-root-surface")
    mesh.from_pydata(vertices.tolist(), [], faces.tolist())
    mesh.update()
    obj = bpy.data.objects.new("sampled-full-root-surface", mesh)
    bpy.context.collection.objects.link(obj)
    evaluated = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    actual_mesh = evaluated.to_mesh()
    actual_mesh.calc_loop_triangles()
    actual_vertices = np.array([tuple(obj.matrix_world @ vertex.co) for vertex in actual_mesh.vertices], dtype=np.float64)
    actual_faces = np.array([tuple(triangle.vertices) for triangle in actual_mesh.loop_triangles], dtype=np.int64)
    tree = BVHTree.FromPolygons(actual_vertices.tolist(), actual_faces.tolist(), all_triangles=True, epsilon=0.)
    depth = np.full(len(origins), np.nan)
    normal = np.full((len(origins), 3), np.nan)
    triangle_index = np.full(len(origins), -1, dtype=np.int32)
    for index, (origin, direction) in enumerate(zip(origins, directions)):
        location, vector, face, distance = tree.ray_cast(Vector(origin), Vector(direction))
        if location is not None:
            depth[index], normal[index], triangle_index[index] = distance, tuple(vector), face
    version = bpy.app.version_string
    coordinate_error = float(np.max(np.abs(vertices - actual_vertices))) if vertices.shape == actual_vertices.shape else np.inf
    if not np.isfinite(coordinate_error):
        raise RuntimeError("Blender evaluation changed vertex count")
    np.savez_compressed(output_path, depth=depth, normal=normal, triangle_index=triangle_index,
                        blender_version=np.array(version), coordinate_error=np.array(coordinate_error),
                        faces_unchanged=np.array(np.array_equal(faces, actual_faces)))
    evaluated.to_mesh_clear()


def run(args):
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from forge_core.agent import diagnostics_document, scene_revision
    from forge_core.camera import camera_rays
    from forge_core.core import Scene
    from forge_core.mesh_diagnostics import mesh_digest
    executable = shutil.which(args.blender)
    if executable is None:
        raise ValueError("Blender executable was not found")
    if not 64 <= args.width <= 256 or not 64 <= args.height <= 256 or args.width * args.height > 65536:
        raise ValueError("Parity images must be 64–256 pixels per side, at most 65,536 pixels")
    if not 16 <= args.mesh_resolution <= 128:
        raise ValueError("mesh_resolution must be 16–128")
    inputs = [Path(path).resolve() for path in args.scene]
    output = Path(args.output).resolve()
    if output in inputs or output in [(ROOT / relative).resolve() for relative in SOURCE_FILES]:
        raise ValueError("Parity output must not overwrite a scene or source file")
    studies = []
    with tempfile.TemporaryDirectory(prefix="tide-mesh-parity-") as temp:
        for index, path in enumerate(inputs):
            document = json.loads(path.read_text())
            scene = Scene.from_dict(document)
            buffers, metadata = diagnostics_document(document, backend="mesh", mesh_resolution=args.mesh_resolution,
                                                      view=args.view, width=args.width, height=args.height)
            mesh = scene.mesh(args.mesh_resolution)
            if mesh_digest(mesh) != metadata["mesh_sha256"]:
                raise ValueError("Mesh extraction was not deterministic within the reference run")
            origins, directions = camera_rays(metadata["camera"], args.width, args.height)
            request, answer = Path(temp) / f"request-{index}.npz", Path(temp) / f"answer-{index}.npz"
            np.savez_compressed(request, vertices=np.asarray(mesh.vertices), faces=np.asarray(mesh.faces),
                                origins=origins, directions=directions)
            command = [executable, "--background", "--factory-startup", "--python", str(Path(__file__).resolve()),
                       "--", "--worker", str(request), str(answer)]
            process = subprocess.run(command, capture_output=True, text=True, timeout=120)
            if process.returncode != 0 or not answer.exists():
                raise RuntimeError("Blender mesh reference did not produce a fresh result: " + process.stderr[-3000:] + process.stdout[-3000:])
            with np.load(answer, allow_pickle=False) as actual:
                checked = compare(buffers, actual)
                blender = str(actual["blender_version"])
                coordinate_error = float(actual["coordinate_error"])
                faces_unchanged = bool(actual["faces_unchanged"])
            if not faces_unchanged:
                checked["status"] = checked["tested_subset_status"] = "fail"
                checked["topology_changed"] = True
            studies.append({"scene": str(path.relative_to(ROOT)) if path.is_relative_to(ROOT) else path.name,
                            "scene_sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "revision": scene_revision(scene),
                            "frame": metadata["frame"], "mesh": metadata["mesh"],
                            "binding_status_counts": metadata["status_counts"], "comparison": checked,
                            "reference": {"backend": "Blender evaluated mesh / mathutils.BVHTree", "blender_version": blender,
                                          "world_vertex_max_rounding": coordinate_error, "triangle_topology_unchanged": faces_unchanged}})
    statuses = [study["comparison"]["status"] for study in studies]
    status = "fail" if "fail" in statuses else "unknown" if "unknown" in statuses else "pass"
    report = {"status": status, "created_utc": datetime.now(timezone.utc).isoformat(),
              "scope": "First opaque intersections with the exact extracted root mesh imported into Blender; no rendered-image decoding",
              "limitations": ["Tests sampled-mesh ray/depth/facet-normal agreement, not exact continuous geometry",
                              "Part attribution uses native field probes and is not independently certified by this Blender reference",
                              "Unknown/ambiguous pixels remain unverified and prevent an overall pass",
                              "Blender BVH uses float32 coordinates; depth/normal tolerances and observed vertex rounding are reported",
                              "No glass refraction, full-scene context, load, fit or clearance certification"],
              "source_sha256": {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in SOURCE_FILES},
              "studies": studies}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(json.dumps({"status": status, "output": str(output),
                      "studies": [{"scene": study["scene"], **study["comparison"]} for study in studies]}, indent=2))
    return 0 if status == "pass" else 1


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if "--worker" in argv:
        index = argv.index("--worker")
        worker(argv[index + 1], argv[index + 2])
        return 0
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--blender", default="blender")
    parser.add_argument("--scene", action="append", required=True)
    parser.add_argument("--view", choices=("front", "right", "top", "iso"), default="iso")
    parser.add_argument("--width", type=int, default=128)
    parser.add_argument("--height", type=int, default=96)
    parser.add_argument("--mesh-resolution", type=int, default=64)
    parser.add_argument("--output", required=True)
    try:
        return run(parser.parse_args(argv))
    except (ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(str(error), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
