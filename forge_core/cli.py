"""Headless geometry, agent inspection, transactions and rendering tools."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

from .core import Scene, SceneError, export_mesh, validate_scene


def load_json(path, *, max_bytes=1024 * 1024):
    source = Path(path)
    if source.stat().st_size > max_bytes:
        raise SceneError(f"JSON input exceeds its {max_bytes // (1024 * 1024)} MiB size limit")
    try:
        return json.loads(source.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeError) as error:
        raise SceneError(f"Cannot read JSON: {error}") from error


def atomic_write(path, data):
    """Replace one output only after it is completely written and flushed."""
    destination = Path(path).expanduser().resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix="." + destination.name + "-", dir=destination.parent)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return str(destination)


def json_bytes(value):
    return (json.dumps(value, indent=2, allow_nan=False) + "\n").encode("utf-8")


def main(argv=None):
    parser = argparse.ArgumentParser(description="Tide Forge CPU geometry and agent tools")
    sub = parser.add_subparsers(dest="command", required=True)
    for name, help_text in (("validate", "Validate native graph and resource limits"),
                            ("inspect", "Inspect node paths, named parts and world bounds"),
                            ("analyze", "Check declared spatial, access and modeling constraints; fail/unknown exit 1"),
                            ("feedback", "Explain measured errors, correction candidates and coverage gaps")):
        command = sub.add_parser(name, help=help_text)
        command.add_argument("scene")
        if name in ("analyze", "feedback"):
            command.add_argument("--resolution", type=int, default=24)
    export = sub.add_parser("export", help="Extract a CPU mesh with marching cubes")
    export.add_argument("scene")
    export.add_argument("output", help=".obj, .stl, .ply or .glb destination")
    export.add_argument("--resolution", type=int, default=96, help="Longest-axis grid points (16–512, subject to memory limit)")
    export.add_argument("--allow-clipped", action="store_true", help="Allow an open mesh where bounds cut through the solid")
    probe = sub.add_parser("probe", help="Sample signed fields at world XYZ positions")
    probe.add_argument("scene")
    probe.add_argument("points", help="JSON file containing a list of XYZ positions")
    edit = sub.add_parser("edit", help="Apply a guarded transaction atomically to a new scene file")
    edit.add_argument("scene")
    edit.add_argument("transaction", help="JSON expected_revision and operations")
    edit.add_argument("--output", required=True, help="Result scene JSON")
    edit.add_argument("--report", help="Optional transaction/analysis JSON record")
    construct = sub.add_parser("construct", help="Append named geometry and new modeling intent atomically")
    construct.add_argument("scene")
    construct.add_argument("transaction", help="JSON expected_revision, operations and optional new declarations")
    construct.add_argument("--output", required=True, help="Result scene JSON")
    construct.add_argument("--report", help="Optional transaction/analysis JSON record")
    preview = sub.add_parser("preview", help="Render a CPU PNG with a reproducible camera")
    preview.add_argument("scene")
    preview.add_argument("--output", required=True)
    preview.add_argument("--metadata", help="Metadata JSON (default: <image stem>.preview.json)")
    preview.add_argument("--width", type=int, default=320)
    preview.add_argument("--height", type=int, default=240)
    preview.add_argument("--refined", action="store_true")
    camera = preview.add_mutually_exclusive_group()
    camera.add_argument("--view", choices=("front", "right", "top", "iso"))
    camera.add_argument("--camera-json", help="Path to a JSON file containing the explicit world camera")
    diagnose = sub.add_parser("diagnose", help="Save analytic or sampled-mesh diagnostics and a bound frame for picking")
    diagnose.add_argument("scene")
    diagnose.add_argument("--output-prefix", required=True, help="Prefix for .parts.png, .depth.png, .normals.png, .status.png, .buffers.npz and .diagnostics.json")
    diagnose.add_argument("--width", type=int, default=320)
    diagnose.add_argument("--height", type=int, default=240)
    diagnose.add_argument("--backend", choices=("analytic", "mesh"), default="analytic")
    diagnose.add_argument("--mesh-resolution", type=int, default=64, help="Mesh longest-axis grid points (16–128); sampled surface only")
    camera = diagnose.add_mutually_exclusive_group()
    camera.add_argument("--view", choices=("front", "right", "top", "iso"))
    camera.add_argument("--camera-json", help="Path to the explicit world camera object")
    pick = sub.add_parser("pick", help="Resolve a pixel within its saved analytic or sampled-mesh diagnostic frame")
    pick.add_argument("scene")
    pick.add_argument("--frame", required=True, help="Diagnostics metadata JSON or its standalone frame object")
    pick.add_argument("--pixel", type=int, nargs=2, metavar=("X", "Y"), required=True)
    sub.add_parser("schema", help="Print discoverable MCP tool input schemas")
    sub.add_parser("mcp", help="Run the stateless MCP tools over stdio")
    args = parser.parse_args(argv)
    from .agent import (AgentError, analyze_document, apply_transaction, inspect_document,
                        construct_document, feedback_document, diagnostics_document,
                        pick_document, preview_document, probe_document, tool_definitions)
    try:
        if args.command == "mcp":
            from .mcp import serve_stdio
            return serve_stdio()
        if args.command == "schema":
            result = {"tools": tool_definitions()}
        else:
            scene = Scene.from_dict(load_json(args.scene))
            if args.command == "validate":
                inspect_document(scene)
                result = validate_scene(scene)
            elif args.command == "inspect":
                result = inspect_document(scene)
            elif args.command == "analyze":
                result = analyze_document(scene, resolution=args.resolution)
            elif args.command == "feedback":
                result = feedback_document(scene, resolution=args.resolution)
            elif args.command == "probe":
                result = probe_document(scene, load_json(args.points))
            elif args.command in ("edit", "construct"):
                if Path(args.output).resolve() == Path(args.transaction).resolve():
                    raise SceneError("Scene output cannot overwrite the transaction file")
                if args.report and Path(args.report).resolve() in {Path(args.output).resolve(), Path(args.scene).resolve(), Path(args.transaction).resolve()}:
                    raise SceneError("Report output must be separate from scene and transaction files")
                apply = construct_document if args.command == "construct" else apply_transaction
                result = apply(scene, load_json(args.transaction))
                result["output"] = atomic_write(args.output, json_bytes(result["scene"]))
                if args.report:
                    atomic_write(args.report, json_bytes(result))
            elif args.command == "preview":
                if Path(args.output).suffix.lower() != ".png":
                    raise SceneError("Preview output must end in .png")
                camera_value = load_json(args.camera_json) if args.camera_json else None
                png, result = preview_document(scene, camera=camera_value, view=args.view,
                                               width=args.width, height=args.height, refined=args.refined)
                metadata = Path(args.metadata) if args.metadata else Path(args.output).with_suffix(".preview.json")
                inputs = {Path(args.scene).resolve()}
                if args.camera_json:
                    inputs.add(Path(args.camera_json).resolve())
                if metadata.resolve() in inputs or metadata.resolve() == Path(args.output).resolve():
                    raise SceneError("Preview metadata would overwrite a scene/camera input; choose a different output name")
                result["image"] = atomic_write(args.output, png)
                result["metadata"] = str(metadata.resolve())
                atomic_write(metadata, json_bytes(result))
            elif args.command == "diagnose":
                from .diagnostic_io import CHANNELS, buffers_npz, diagnostic_png
                prefix = Path(args.output_prefix).expanduser().resolve()
                destinations = {channel: Path(str(prefix) + f".{channel}.png") for channel in CHANNELS}
                destinations["buffers"] = Path(str(prefix) + ".buffers.npz")
                metadata = Path(str(prefix) + ".diagnostics.json")
                inputs = {Path(args.scene).expanduser().resolve()}
                if args.camera_json:
                    inputs.add(Path(args.camera_json).expanduser().resolve())
                if any(path.resolve() in inputs for path in [*destinations.values(), metadata]):
                    raise SceneError("Diagnostic outputs must not overwrite scene or camera inputs")
                camera_value = load_json(args.camera_json) if args.camera_json else None
                buffers, result = diagnostics_document(scene, camera=camera_value, view=args.view,
                                                        width=args.width, height=args.height,
                                                        backend=args.backend, mesh_resolution=args.mesh_resolution)
                contents = {channel: diagnostic_png(buffers, result, channel) for channel in CHANNELS}
                contents["buffers"] = buffers_npz(buffers)
                result["files"] = {key: {"path": path.name, "sha256": hashlib.sha256(contents[key]).hexdigest(),
                                         "bytes": len(contents[key])} for key, path in destinations.items()}
                # Each file is atomically replaced; publish the hash manifest last
                # so a partial multi-file write is detectable by consumers.
                for key, path in destinations.items():
                    atomic_write(path, contents[key])
                atomic_write(metadata, json_bytes(result))
                result["metadata"] = str(metadata)
            elif args.command == "pick":
                # Component mappings can legitimately exceed the scene input
                # limit even when the source and immutable frame are tiny.
                saved = load_json(args.frame, max_bytes=8 * 1024 * 1024)
                if isinstance(saved, dict) and "frame" in saved:
                    saved = saved["frame"]
                result = pick_document(scene, saved, args.pixel)
            else:
                result = export_mesh(scene, args.output, args.resolution, allow_clipped=args.allow_clipped)
    except AgentError as error:
        print(json.dumps(error.as_dict(), allow_nan=False), file=sys.stderr)
        return 2
    except (SceneError, OSError, ValueError, TypeError) as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2, allow_nan=False))
    if args.command in ("analyze", "feedback") and result["status"] in ("fail", "unknown"):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
