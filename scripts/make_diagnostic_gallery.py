#!/usr/bin/env python3
"""Lay out the recorded render and native diagnostic channels for the README.

This is a labeled comparison sheet. It does not infer IDs from beauty colors
or modify the geometry. Native pixel coordinates refer to the original images.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from forge_core.cli import atomic_write, json_bytes


def main():
    source = ROOT / "artifacts" / "visual-diagnostics"
    output = ROOT / "artifacts" / "gallery" / "visual-diagnostics.png"
    metadata = json.loads((source / "access.diagnostics.json").read_text())
    for record in metadata["files"].values():
        if hashlib.sha256((source / record["path"]).read_bytes()).hexdigest() != record["sha256"]:
            raise ValueError("Diagnostic files no longer match their saved manifest")
    render = ROOT / "artifacts" / "showcase-access" / "access-after.png"
    inputs = [render, *(source / f"access.{channel}.png" for channel in ("parts", "depth", "normals"))]
    labels = [("FULL SCENE", "Blender Cycles reference"),
              ("NATIVE PART IDs", "Exact box intersections; colors are labels"),
              ("NATIVE DEPTH", "Distance along each world ray"),
              ("NATIVE NORMALS", "Outward world-space surface directions")]
    width, height, gap = 512, 384, 24
    canvas = Image.new("RGB", (width * 2 + gap * 3, 1056), "#10191e")
    draw = ImageDraw.Draw(canvas)
    def font(size):
        try:
            return ImageFont.truetype("DejaVuSans.ttf", size)
        except OSError:
            return ImageFont.load_default()
    heading, title, body = font(27), font(17), font(14)
    draw.text((gap, 22), "See a surface. Address its geometry.", font=heading, fill="#f2f6f4")
    draw.text((gap, 62), "Matched camera  /  200 named access parts  /  original diagnostics: 256 × 192", font=body, fill="#b4c8ca")
    for index, (path, label) in enumerate(zip(inputs, labels)):
        x = gap + (index % 2) * (width + gap)
        y = 102 + (index // 2) * 448
        draw.text((x, y), label[0], font=title, fill="#5be0bc")
        draw.text((x, y + 25), label[1], font=body, fill="#b4c8ca")
        with Image.open(path) as image:
            image = image.convert("RGB").resize((width, height), Image.Resampling.LANCZOS if index == 0 else Image.Resampling.NEAREST)
            canvas.paste(image, (x, y + 48))
    draw.text((gap, 1001), "Boundary ties remain ambiguous; read the status map for exact classification.", font=body, fill="#b4c8ca")
    draw.text((gap, 1024), "Native channels omit Blender-only machinery. Palette and normal colors are display values.", font=body, fill="#b4c8ca")
    output.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(output)
    record = {"image": output.name, "sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
              "kind": "Labeled comparison sheet; diagnostic panels use nearest-neighbor enlargement",
              "native_revision": metadata["revision"], "frame": metadata["frame"],
              "inputs_sha256": {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest() for path in inputs},
              "scope": "Full-scene beauty reference and native-only diagnostic views; image shading is not part identification"}
    atomic_write(output.with_suffix(".json"), json_bytes(record))
    print(json.dumps({"image": str(output), "native_revision": metadata["revision"]}))


if __name__ == "__main__":
    main()
