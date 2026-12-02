"""Shared world-space camera conventions for preview and Cycles.

The vertical field of view and orthographic vertical span are independent of
image aspect. Front looks along +Y, right along -X, and top along -Z. Z is up
except in the top view, where image-up is +Y. Legacy studio orbit controls are
accepted by ``resolve_camera`` and converted to the same explicit format.
"""

from __future__ import annotations

import itertools
import math

import numpy as np

from .core import SceneError


VIEWS = ("front", "right", "top", "iso")


def _number(value, label):
    if isinstance(value, (bool, str)):
        raise SceneError(f"{label} must be a finite number")
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        raise SceneError(f"{label} must be a finite number") from None
    if not math.isfinite(result) or abs(result) > 1e12:
        raise SceneError(f"{label} must be finite and have magnitude at most 1e12")
    return result


def _vector(value, label):
    if not isinstance(value, (list, tuple, np.ndarray)) or len(value) != 3:
        raise SceneError(f"{label} must contain three finite numbers")
    return np.array([_number(v, label) for v in value], dtype=np.float64)


def _bounds(value):
    if not isinstance(value, (list, tuple, np.ndarray)) or len(value) != 2:
        raise SceneError("Camera bounds must contain minimum and maximum XYZ")
    bounds = np.array([_vector(v, "Camera bounds") for v in value])
    if np.any(bounds[1] <= bounds[0]):
        raise SceneError("Camera bounds must have positive extents")
    return bounds


def _dimensions(width, height):
    values = []
    for name, value in (("width", width), ("height", height)):
        value = _number(value, name)
        if value != int(value) or not 1 <= value <= 8192:
            raise SceneError(f"{name} must be an integer from 1 to 8192")
        values.append(int(value))
    if values[0] * values[1] > 33_554_432:
        raise SceneError("Image size exceeds the 33.5-million-pixel limit")
    return tuple(values)


def camera_basis(camera):
    """Return forward, image-right and image-up as unit world-space vectors."""
    position = _vector(camera.get("position"), "camera.position")
    target = _vector(camera.get("target"), "camera.target")
    up = _vector(camera.get("up", [0, 0, 1]), "camera.up")
    forward = target - position
    distance = float(np.linalg.norm(forward))
    up_length = float(np.linalg.norm(up))
    if distance <= 1e-12:
        raise SceneError("camera.position and camera.target must differ")
    if up_length <= 1e-12:
        raise SceneError("camera.up must be nonzero")
    forward /= distance
    right = np.cross(forward, up / up_length)
    right_length = float(np.linalg.norm(right))
    if right_length <= 1e-8:
        raise SceneError("camera.up must not be parallel to the viewing direction")
    right /= right_length
    up = np.cross(right, forward)
    return forward, right, up


def _explicit(camera):
    allowed = {"position", "target", "up", "fov_y_degrees", "projection", "ortho_scale"}
    unknown = set(camera) - allowed
    if unknown:
        raise SceneError("Unsupported camera fields: " + ", ".join(sorted(unknown)))
    if "position" not in camera or "target" not in camera:
        raise SceneError("An explicit camera needs both position and target")
    projection = camera.get("projection", "perspective")
    if projection not in ("perspective", "orthographic"):
        raise SceneError("camera.projection must be perspective or orthographic")
    fov = _number(camera.get("fov_y_degrees", 38), "camera.fov_y_degrees")
    if not 1 <= fov <= 175:
        raise SceneError("camera.fov_y_degrees must be between 1 and 175")
    position = _vector(camera["position"], "camera.position")
    target = _vector(camera["target"], "camera.target")
    camera_basis(camera)  # Validate the frame without repeatedly rounding its up hint.
    up = _vector(camera.get("up", [0, 0, 1]), "camera.up")
    result = {"position": position.tolist(), "target": target.tolist(),
              "up": up.tolist(), "fov_y_degrees": fov, "projection": projection}
    if projection == "orthographic":
        span = _number(camera.get("ortho_scale"), "camera.ortho_scale")
        if span <= 0:
            raise SceneError("camera.ortho_scale must be a positive vertical span")
        result["ortho_scale"] = span
    elif "ortho_scale" in camera:
        raise SceneError("camera.ortho_scale is only used with orthographic projection")
    return result


def fit_camera(bounds, view="iso", width=320, height=240):
    """Fit the supplied bounds, returning explicit JSON camera settings.

    Front, right and top are orthographic inspection views. Iso is perspective.
    The bounds, not sampled geometry, determine framing, so changing one part
    without changing bounds keeps before/after cameras fixed.
    """
    bounds = _bounds(bounds)
    width, height = _dimensions(width, height)
    if not isinstance(view, str) or view not in VIEWS:
        raise SceneError("Camera view must be front, right, top or iso")
    center = bounds.mean(axis=0)
    extents = bounds[1] - bounds[0]
    diagonal = float(np.linalg.norm(extents))
    directions = {"front": [0, -1, 0], "right": [1, 0, 0],
                  "top": [0, 0, 1], "iso": [1.25, -2.8, 1.65]}
    outward = np.asarray(directions[view], dtype=np.float64)
    outward /= np.linalg.norm(outward)
    up_hint = [0, 1, 0] if view == "top" else [0, 0, 1]
    preliminary = {"position": (center + outward * diagonal).tolist(),
                   "target": center.tolist(), "up": up_hint}
    _, right, up = camera_basis(preliminary)
    corners = np.array(list(itertools.product(*zip(bounds[0], bounds[1])))) - center
    aspect = width / height
    if view == "iso":
        tangent = math.tan(math.radians(38) / 2)
        required = np.maximum(np.abs(corners @ right) / (tangent * aspect),
                              np.abs(corners @ up) / tangent) + corners @ outward
        distance = max(float(required.max()) * 1.12, diagonal * .55)
        preliminary.update(position=(center + outward * distance).tolist(),
                           projection="perspective", fov_y_degrees=38)
    else:
        span = 2 * max(float(np.abs(corners @ up).max()),
                       float(np.abs(corners @ right).max()) / aspect) * 1.12
        preliminary.update(projection="orthographic", ortho_scale=span,
                           fov_y_degrees=38)
    return _explicit(preliminary)


def resolve_camera(bounds, camera=None, width=320, height=240):
    """Validate explicit cameras, named views, or the legacy yaw/pitch/zoom."""
    bounds = _bounds(bounds)
    width, height = _dimensions(width, height)
    if camera is None:
        camera = {}
    if not isinstance(camera, dict):
        raise SceneError("camera must be a JSON object")
    if "view" in camera:
        if set(camera) != {"view"}:
            raise SceneError("A named camera view cannot be mixed with other camera fields")
        return fit_camera(bounds, camera["view"], width, height)
    if set(camera) - {"yaw", "pitch", "zoom"}:
        return _explicit(camera)
    yaw = _number(camera.get("yaw", .65), "camera.yaw")
    pitch = np.clip(_number(camera.get("pitch", .35), "camera.pitch"), -1.35, 1.35)
    zoom = np.clip(_number(camera.get("zoom", 1), "camera.zoom"), .35, 4)
    center = bounds.mean(axis=0)
    radius = float(np.linalg.norm(bounds[1] - bounds[0])) * .5
    position = center + radius * 2.6 * zoom * np.array([
        math.sin(yaw) * math.cos(pitch), -math.cos(yaw) * math.cos(pitch), math.sin(pitch)])
    return _explicit({"position": position.tolist(), "target": center.tolist(),
                      "up": [0, 0, 1], "fov_y_degrees": 38, "projection": "perspective"})


def camera_rays(camera, width, height):
    """Return per-pixel ray origins/directions, ordered top-to-bottom, left-to-right."""
    width, height = _dimensions(width, height)
    camera = _explicit(camera)
    forward, right, up = camera_basis(camera)
    x = (np.arange(width, dtype=np.float64) + .5) / width * 2 - 1
    y = 1 - (np.arange(height, dtype=np.float64) + .5) / height * 2
    xx, yy = np.meshgrid(x, y)
    aspect = width / height
    position = np.asarray(camera["position"], dtype=np.float64)
    if camera["projection"] == "orthographic":
        half_span = camera["ortho_scale"] / 2
        origins = (position + xx[..., None] * aspect * half_span * right +
                   yy[..., None] * half_span * up).reshape(-1, 3)
        directions = np.broadcast_to(forward, origins.shape)
    else:
        tangent = math.tan(math.radians(camera["fov_y_degrees"]) / 2)
        directions = (forward + xx[..., None] * aspect * tangent * right +
                      yy[..., None] * tangent * up).reshape(-1, 3)
        directions /= np.linalg.norm(directions, axis=1, keepdims=True)
        origins = np.broadcast_to(position, directions.shape)
    return origins, directions
