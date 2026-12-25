"""Validated native surface parameters shared by inspection and Cycles.

Color is an sRGB triplet. Transmission is a dielectric BSDF weight, not alpha
opacity. The interactive solid-shading preview does not trace refracted rays.
Material extensions remain data; only the fields below reach the render bridge.
"""
from __future__ import annotations

import numpy as np

from .core import SceneError, _number, _vector


SURFACE_PARAMETERS = {
    "roughness": (0.0, 1.0, .32),
    "metallic": (0.0, 1.0, 0.0),
    "emission": (0.0, 100.0, 0.0),
    "transmission": (0.0, 1.0, 0.0),
    "ior": (1.0, 4.0, 1.5),
}


def material_parameters(material, index=None):
    """Return supported numeric parameters without changing the native record."""
    label = "material" if index is None else f"materials[{index}]"
    if not isinstance(material, dict):
        raise SceneError(f"{label} must be an object")
    if "name" in material and not isinstance(material["name"], str):
        raise SceneError(f"{label}.name must be a string")
    color = _vector(material.get("color", [.76, .8, .78]), f"{label}.color")
    if np.any(color < 0) or np.any(color > 1):
        raise SceneError(f"{label}.color channels must be between 0 and 1")
    result = {"color": color.tolist()}
    for key, (low, high, default) in SURFACE_PARAMETERS.items():
        value = _number(material.get(key, default), f"{label}.{key}", minimum=low)
        if value > high:
            raise SceneError(f"{label}.{key} must be between {low:g} and {high:g}")
        result[key] = value
    return result


def validate_materials(materials):
    if not isinstance(materials, list) or not 1 <= len(materials) <= 256:
        raise SceneError("materials must contain between 1 and 256 entries")
    return [material_parameters(material, i) for i, material in enumerate(materials)]


def linear_color(srgb):
    """Decode normalized sRGB values to the linear shader input convention."""
    color = _vector(srgb, "sRGB color")
    if np.any(color < 0) or np.any(color > 1):
        raise SceneError("sRGB color channels must be between 0 and 1")
    return np.where(color <= .04045, color / 12.92,
                    ((color + .055) / 1.055) ** 2.4).tolist()
