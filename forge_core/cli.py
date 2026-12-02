"""Command-line scene validation and CPU mesh export."""

import argparse
import json
import sys

from .core import Scene, SceneError, export_mesh, validate_scene


def main(argv=None):
    parser = argparse.ArgumentParser(description="Tide Forge CPU implicit/CSG tools")
    sub = parser.add_subparsers(dest="command", required=True)
    check = sub.add_parser("validate", help="Validate a scene graph and its resource limits")
    check.add_argument("scene")
    export = sub.add_parser("export", help="Extract a CPU mesh with marching cubes")
    export.add_argument("scene")
    export.add_argument("output", help=".obj, .stl, .ply or .glb destination")
    export.add_argument("--resolution", type=int, default=96, help="Longest-axis grid points (16–512, subject to memory limit)")
    export.add_argument("--allow-clipped", action="store_true", help="Allow an open mesh where bounds cut through the solid")
    args = parser.parse_args(argv)
    try:
        scene = Scene.load(args.scene)
        if args.command == "validate":
            result = validate_scene(scene)
        else:
            result = export_mesh(scene, args.output, args.resolution, allow_clipped=args.allow_clipped)
    except (SceneError, OSError) as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
