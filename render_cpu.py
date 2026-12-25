#!/usr/bin/env python3
"""Render any native Tide Forge scene with Blender Cycles on the CPU.

Example:
    python render_cpu.py examples/core_demo.json --output renders/core_demo.png \
        --width 960 --samples 64 --resolution 128 --blender blender

Scene files remain data: the tool never evaluates code in a scene. This bridge
samples the original field, labels triangle faces by their centroid material,
and sends only arrays and validated settings to our fixed Blender script.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

import numpy as np

from forge_core import Scene, SceneError
from forge_core.camera import VIEWS, fit_camera, resolve_camera
from forge_core.material_mesh import refine_material_mesh
from forge_core.materials import material_parameters


def bounded_integer(low, high):
    def parse(value):
        try:
            number = int(value)
        except ValueError:
            raise argparse.ArgumentTypeError(f"Expected an integer from {low} to {high}") from None
        if not low <= number <= high:
            raise argparse.ArgumentTypeError(f"Expected an integer from {low} to {high}")
        return number
    return parse


def main(argv=None):
    parser = argparse.ArgumentParser(description="Render a native Tide Forge scene with Blender Cycles CPU")
    parser.add_argument("scene", type=Path, help="Native version-1 JSON scene")
    parser.add_argument("--output", type=Path, required=True, help="Destination PNG image")
    parser.add_argument("--width", type=bounded_integer(64, 8192), default=960)
    parser.add_argument("--height", type=bounded_integer(64, 8192), help="Defaults to two thirds of width")
    parser.add_argument("--samples", type=bounded_integer(1, 4096), default=64)
    parser.add_argument("--resolution", type=bounded_integer(16, 512), default=96, help="Longest-axis mesh grid resolution")
    parser.add_argument("--material-refinement", type=bounded_integer(0, 6), default=3,
                        help="Conforming material-boundary subdivision levels (0 keeps legacy centroid labels; default 3)")
    parser.add_argument("--threads", type=bounded_integer(1, 256), default=max(1, min(32, os.cpu_count() or 1)))
    parser.add_argument("--blender", default="blender", help="Blender executable name or absolute path")
    parser.add_argument("--timeout", type=bounded_integer(10, 86400), default=3600, help="Maximum Blender subprocess seconds")
    parser.add_argument("--no-denoise", action="store_true", help="Disable CPU OpenImageDenoise even when available")
    parser.add_argument("--save-blend", type=Path, help="Optional editable Blender scene")
    cameras = parser.add_mutually_exclusive_group()
    cameras.add_argument("--camera-json", type=Path, help="JSON file containing an explicit world-space camera")
    cameras.add_argument("--view", choices=VIEWS, help="Fit a shared front/right/top/iso camera to scene bounds")
    args = parser.parse_args(argv)
    started = time.perf_counter()
    output = args.output.expanduser().resolve()
    metadata_path = output.with_suffix(".json")
    log_path = output.with_suffix(".log")
    if output.suffix.lower() != ".png":
        parser.error("--output must end in .png")
    if args.save_blend and args.save_blend.suffix.lower() != ".blend":
        parser.error("--save-blend must end in .blend")
    if args.width * (args.height or round(args.width * 2 / 3)) > 33_554_432:
        parser.error("Image size exceeds the 33.5-million-pixel limit")
    scene_path = args.scene.expanduser().resolve()
    inputs = {scene_path}
    if args.camera_json:
        args.camera_json = args.camera_json.expanduser().resolve()
        inputs.add(args.camera_json)
    if any(path in inputs for path in (output, metadata_path, log_path)):
        parser.error("Render outputs would overwrite a scene/camera input; choose a different output name")
    executable = shutil.which(args.blender)
    if executable is None:
        parser.error(f"Blender executable not found: {args.blender!r}. Install Blender or pass --blender /path/to/blender")
    try:
        scene = Scene.load(scene_path)
        height = args.height or round(args.width * 2 / 3)
        camera = None
        camera_source = "legacy_fitted"
        if args.camera_json:
            if args.camera_json.stat().st_size > 64 * 1024:
                raise SceneError("Camera JSON must be at most 64 KB")
            camera_data = json.loads(args.camera_json.read_text(encoding="utf-8"))
            if not isinstance(camera_data, dict):
                raise SceneError("Camera JSON must contain a camera object")
            camera = resolve_camera(scene.bounds, camera_data, args.width, height)
            camera_source = "camera_json"
        elif args.view:
            camera = fit_camera(scene.bounds, args.view, args.width, height)
            camera_source = "view:" + args.view
        elif "camera" in scene.document:
            camera = resolve_camera(scene.bounds, scene.document["camera"], args.width, height)
            camera_source = "scene"
        # mesh() rejects clipped bounds; a high-quality render should not quietly
        # turn missing export geometry into a plausible-looking final image.
        mesh = scene.mesh(args.resolution)
        centroids = np.asarray(mesh.triangles_center)
        face_material = np.empty(len(mesh.faces), dtype=np.int32)
        for first in range(0, len(centroids), 200_000):
            last = min(first + 200_000, len(centroids))
            _, face_material[first:last] = scene.sample_with_material(centroids[first:last])
        refined = refine_material_mesh(scene, mesh.vertices, mesh.faces, face_material,
                                       max_levels=args.material_refinement)
        if len(refined.normal_parents):
            import trimesh
            refined_mesh = trimesh.Trimesh(vertices=refined.vertices, faces=refined.faces, process=False)
            watertight = bool(refined_mesh.is_watertight)
            if mesh.is_watertight and not watertight:
                raise SceneError("Material refinement changed a watertight mesh's topology")
        else:
            watertight = bool(mesh.is_watertight)
        output.parent.mkdir(parents=True, exist_ok=True)
        if args.save_blend:
            args.save_blend = args.save_blend.expanduser().resolve()
            args.save_blend.parent.mkdir(parents=True, exist_ok=True)
        mesh_seconds = time.perf_counter() - started
        config = {
            "output": str(output),
            "metadata": str(metadata_path),
            "width": args.width,
            "height": height,
            "camera": camera,
            "camera_source": camera_source,
            "samples": args.samples,
            "threads": args.threads,
            "resolution": args.resolution,
            "denoise_requested": not args.no_denoise,
            "save_blend": str(args.save_blend) if args.save_blend else None,
            "materials": [{"name": material.get("name", f"Material {index}"),
                           **material_parameters(material, index)}
                          for index, material in enumerate(scene.materials)],
            "scene_name": scene.document.get("name", scene_path.stem),
            "source_file": str(scene_path),
            "source_sha256": hashlib.sha256(scene_path.read_bytes()).hexdigest(),
            "node_count": scene.node_count,
            "primitive_work": scene.primitive_work,
            "vertices": len(refined.vertices),
            "triangles": len(refined.faces),
            "watertight": watertight,
            "base_vertex_count": refined.base_vertex_count,
            "material_refinement": refined.report,
            "mesh_seconds": round(mesh_seconds, 4),
        }
        with tempfile.TemporaryDirectory(prefix="tide-forge-render-") as temp:
            temp = Path(temp)
            # Preserve world-coordinate precision until Blender normalizes the
            # object for lighting; float32 here can erase small distant models.
            geometry = {"vertices": refined.vertices, "faces": refined.faces.astype(np.int32),
                        "face_material": refined.face_material}
            if len(refined.normal_parents):
                geometry["base_faces"] = refined.base_faces.astype(np.int32)
                geometry["normal_parents"] = refined.normal_parents.astype(np.int32)
            np.savez_compressed(temp / "geometry.npz", **geometry)
            config["geometry"] = str(temp / "geometry.npz")
            (temp / "config.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
            script = Path(__file__).resolve().parent / "forge_core" / "cycles_scene.py"
            command = [executable, "--background", "--factory-startup", "--python-exit-code", "1", "--python", str(script), "--", str(temp / "config.json")]
            print(f"Tide Forge: {len(refined.faces):,} triangles ({len(mesh.faces):,} base); rendering {config['width']}×{config['height']} at {args.samples} samples on CPU", flush=True)
            with log_path.open("w", encoding="utf-8") as log:
                result = subprocess.run(command, stdout=log, stderr=subprocess.STDOUT, timeout=args.timeout, check=False)
            if result.returncode != 0:
                tail = log_path.read_text(encoding="utf-8", errors="replace")[-5000:]
                raise SceneError(f"Blender failed with exit code {result.returncode}. See {log_path}\n{tail}")
        if not output.is_file() or output.stat().st_size < 100 or not metadata_path.is_file():
            raise SceneError(f"Blender did not produce the expected image/metadata. See {log_path}")
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
        metadata["total_seconds"] = round(time.perf_counter() - started, 4)
        metadata["log_file"] = str(log_path)
        metadata["output_bytes"] = output.stat().st_size
        metadata_path.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
        print(json.dumps({"image": str(output), "metadata": str(metadata_path), "render_device": metadata["device"], "denoiser": metadata["denoiser"], "total_seconds": metadata["total_seconds"]}, indent=2))
    except (SceneError, OSError, json.JSONDecodeError, subprocess.TimeoutExpired) as error:
        print(f"Tide Forge render error: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
