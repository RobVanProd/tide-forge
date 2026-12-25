"""Write the native scenes: ``python game/assets/author [id ...]``.

The JSON files in ``game/assets/scenes`` are the source of truth for the bake.
This program only records how they were dimensioned; running it overwrites them.
"""
import importlib.util
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
spec = importlib.util.spec_from_file_location("windsurf_bake", HERE.parents[2] / "scripts" / "build_windsurf_assets.py")
tools = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tools)

import boards  # noqa: E402
import props  # noqa: E402
import rider  # noqa: E402

BUILDERS = {name: (lambda name=name: boards.build(name, tools)) for name in boards.SPECS}
BUILDERS["rider"] = lambda: rider.build(tools)
BUILDERS.update({name: (lambda make=make: make(tools)) for name, make in props.BUILDERS.items()})


def main(names):
    for name in names or BUILDERS:
        scene = BUILDERS[name]()
        path = tools.SCENES / f"{name}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(scene, indent=1) + "\n", encoding="utf-8")
        print(name, path.stat().st_size, "bytes")


if __name__ == "__main__":
    main(sys.argv[1:])
