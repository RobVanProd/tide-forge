"""Lossless diagnostic data and clearly labeled display images.

The numeric arrays and their mappings are authoritative. Palette colors and
8-bit depth/normal PNGs are visual aids, never a source for geometric picking.
"""
from __future__ import annotations

from io import BytesIO

import numpy as np
from PIL import Image

from .core import SceneError


CHANNELS = ("parts", "depth", "normals", "status")
STATUS_COLORS = {
    0: (12, 20, 28),
    1: (45, 212, 157),
    2: (244, 94, 198),
    3: (242, 174, 57),
}
STATUS_NAMES = {0: "background", 1: "hit", 2: "ambiguous", 3: "unknown"}


def _status_image(buffers):
    status = np.asarray(buffers["status"])
    if status.ndim != 2 or not np.isin(status, list(STATUS_COLORS)).all():
        raise SceneError("Invalid diagnostic status buffer")
    result = np.empty((*status.shape, 3), dtype=np.uint8)
    for code, color in STATUS_COLORS.items():
        result[status == code] = color
    return result


def display_metadata(buffers):
    """Record the units and transfer functions used by the preview images."""
    valid = (buffers["status"] == 1) & np.isfinite(buffers["depth"])
    depths = buffers["depth"][valid]
    depth_range = [float(depths.min()), float(depths.max())] if depths.size else None
    return {
        "channels": list(CHANNELS),
        "status_legend": [{"value": key, "name": STATUS_NAMES[key], "color": list(color)}
                          for key, color in STATUS_COLORS.items()],
        "depth": {"units": "scene units along a normalized world ray",
                  "valid_range": depth_range,
                  "display": "linear grayscale: nearest 255, farthest 48; exact values are in buffers.npz"},
        "normals": {"space": "world", "kind": "outward geometric surface normal",
                    "display": "RGB = round(255 * (XYZ + 1) / 2); exact values are in buffers.npz"},
        "parts": "Palette colors are display-only; use numeric part_id and the parts mapping, or tide_pick",
        "invalid_values": "depth is NaN for background/unknown and may be finite for ambiguous boundaries; normal is NaN unless status is hit. Status is authoritative",
    }


def diagnostic_png(buffers, metadata, channel="parts"):
    if channel not in CHANNELS:
        raise SceneError(f"Diagnostic channel must be one of {', '.join(CHANNELS)}")
    pixels = _status_image(buffers)
    valid = buffers["status"] == 1
    if channel == "parts":
        assigned = np.zeros(valid.shape, dtype=bool)
        for part in metadata["parts"]:
            mask = valid & (buffers["part_id"] == part["index"])
            pixels[mask] = np.asarray(part["color"], dtype=np.uint8)
            assigned |= mask
        if np.any(valid & ~assigned):
            raise SceneError("Diagnostic hit has no part mapping")
    elif channel == "depth" and np.any(valid):
        depths = buffers["depth"][valid]
        if not np.isfinite(depths).all():
            raise SceneError("Diagnostic hit has non-finite depth")
        near, far = float(depths.min()), float(depths.max())
        values = np.full(depths.shape, 255, dtype=np.uint8)
        if far > near:
            values = np.rint(255 - 207 * (depths - near) / (far - near)).astype(np.uint8)
        pixels[valid] = values[:, None]
    elif channel == "normals" and np.any(valid):
        normals = buffers["normal"][valid]
        if not np.isfinite(normals).all():
            raise SceneError("Diagnostic hit has non-finite normal")
        pixels[valid] = np.rint(np.clip((normals + 1) * 127.5, 0, 255)).astype(np.uint8)
    output = BytesIO()
    Image.fromarray(pixels).save(output, format="PNG", compress_level=3)
    return output.getvalue()


def buffers_npz(buffers):
    """Serialize only numeric arrays; loading never requires pickle."""
    if any(not isinstance(value, np.ndarray) or value.dtype.kind not in "biuf"
           for value in buffers.values()):
        raise SceneError("Diagnostic buffers must be numeric arrays")
    output = BytesIO()
    np.savez_compressed(output, **buffers)
    return output.getvalue()
