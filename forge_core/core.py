"""CPU field kernel, validation and marching-cubes mesh extraction.

Coordinates are right handed. Cylinder/cone/torus axes are local Y. ``size``
means full dimensions; rounded boxes preserve those outer dimensions. Rotations
are XYZ Euler angles in degrees (local-to-world Rz @ Ry @ Rx).

Instances refer to named nodes in the scene's ``objects`` mapping. Arrays place
copies at integer multiples of ``step``; ``centered: true`` centers the array.
Transforms apply to any node. ``center`` and ``translate`` are aliases and cannot
both be set. All scales are positive; reflection/mirror transforms are not yet
supported. No expression evaluation or arbitrary code runs.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import numpy as np


class SceneError(ValueError):
    """An invalid or unsupported scene, with a user-readable explanation."""


MAX_NODES = 4096
MAX_DEPTH = 48
MAX_INSTANCE_WORK = 4096
MAX_GRID_POINTS = 32_000_000
MAX_POINT_BATCH = 5_000_000


def _number(value: Any, label: str, *, minimum=None, positive=False) -> float:
    if isinstance(value, (bool, str)):
        raise SceneError(f"{label} must be a finite number")
    try:
        v = float(value)
    except (ValueError, TypeError, OverflowError):
        raise SceneError(f"{label} must be a finite number") from None
    if not math.isfinite(v):
        raise SceneError(f"{label} must be finite")
    if positive and v <= 0:
        raise SceneError(f"{label} must be greater than zero")
    if minimum is not None and v < minimum:
        raise SceneError(f"{label} must be at least {minimum}")
    if abs(v) > 1e9:
        raise SceneError(f"{label} magnitude exceeds the supported limit (1e9)")
    return v


def _vector(value: Any, label: str, *, positive=False) -> np.ndarray:
    if not isinstance(value, (list, tuple, np.ndarray)) or len(value) != 3:
        raise SceneError(f"{label} must contain three numbers")
    return np.asarray([_number(v, label, positive=positive) for v in value], dtype=np.float64)


def _integer(value: Any, label: str, minimum: int, maximum: int) -> int:
    v = _number(value, label)
    if v != int(v) or not minimum <= v <= maximum:
        raise SceneError(f"{label} must be an integer from {minimum} to {maximum}")
    return int(v)


def _rotation(degrees: np.ndarray) -> np.ndarray:
    # Preserve equivalent rotations even for large allowed Euler inputs. Exact
    # quarter turns must agree with analytical axis-aligned spatial checks.
    normalized = np.remainder(degrees, 360)
    x, y, z = np.deg2rad(normalized)
    cx, sx, cy, sy, cz, sz = math.cos(x), math.sin(x), math.cos(y), math.sin(y), math.cos(z), math.sin(z)
    rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    matrix = rz @ ry @ rx
    if np.all(np.remainder(normalized, 90) == 0):
        matrix = np.rint(matrix)
    return matrix


@dataclass
class _Node:
    evaluate: Callable
    work: int = 1


class _Compiler:
    def __init__(self, document: dict, material_count: int, *, validated_profiles=None):
        self.document = document
        self.material_count = material_count
        self.objects = document.get("objects", {})
        if not isinstance(self.objects, dict):
            raise SceneError("objects must be a mapping of names to nodes")
        from .profiles import validate_profile_table
        self.profiles = (validate_profile_table(document.get("profiles", {}))
                         if validated_profiles is None else validated_profiles)
        self.profile_work = 0
        self.nodes = 0

    def _material(self, value: Any, label="material") -> int:
        return _integer(value, label, 0, self.material_count - 1)

    def compile(self, node: dict, depth=0, refs=()) -> _Node:
        if depth > MAX_DEPTH:
            raise SceneError(f"Scene graph exceeds maximum depth {MAX_DEPTH}")
        self.nodes += 1
        if self.nodes > MAX_NODES:
            raise SceneError(f"Scene exceeds maximum expanded node count {MAX_NODES}")
        if not isinstance(node, dict):
            raise SceneError("Each scene node must be an object")
        kind = node.get("type")
        if not isinstance(kind, str):
            raise SceneError("Every node needs a string 'type'")
        mat = self._material(node.get("material", 0))
        override_material = "material" in node

        def primitive(fn):
            def evaluate(p, want_material=False):
                d = fn(p)
                return d, np.full(len(p), mat, dtype=np.int32) if want_material else None
            return _Node(evaluate)

        if kind == "sphere":
            radius = _number(node.get("radius", 1), "sphere.radius", positive=True)
            result = primitive(lambda p: np.linalg.norm(p, axis=1) - radius)
        elif kind in ("box", "rounded_box"):
            size = _vector(node.get("size", [2, 2, 2]), "box.size", positive=True)
            rounding = _number(node.get("radius", .1 if kind == "rounded_box" else 0), "box.radius", minimum=0)
            if rounding > float(np.min(size)) / 2:
                raise SceneError("box.radius cannot exceed half the smallest size")
            half = size / 2 - rounding
            def box(p):
                q = np.abs(p) - half
                return np.linalg.norm(np.maximum(q, 0), axis=1) + np.minimum(q.max(axis=1), 0) - rounding
            result = primitive(box)
        elif kind == "torus":
            major = _number(node.get("major_radius", 1), "torus.major_radius", positive=True)
            minor = _number(node.get("minor_radius", .25), "torus.minor_radius", positive=True)
            if minor >= major:
                raise SceneError("torus.minor_radius must be smaller than major_radius")
            result = primitive(lambda p: np.hypot(np.hypot(p[:, 0], p[:, 2]) - major, p[:, 1]) - minor)
        elif kind == "cylinder":
            radius = _number(node.get("radius", 1), "cylinder.radius", positive=True)
            half_height = _number(node.get("height", 2), "cylinder.height", positive=True) / 2
            def cylinder(p):
                q = np.column_stack((np.hypot(p[:, 0], p[:, 2]) - radius, np.abs(p[:, 1]) - half_height))
                return np.minimum(q.max(axis=1), 0) + np.linalg.norm(np.maximum(q, 0), axis=1)
            result = primitive(cylinder)
        elif kind in ("cone", "capped_cone"):
            r0 = _number(node.get("radius_bottom", 1), "cone.radius_bottom", minimum=0)
            r1 = _number(node.get("radius_top", 0), "cone.radius_top", minimum=0)
            if max(r0, r1) == 0:
                raise SceneError("A cone needs at least one positive end radius")
            height = _number(node.get("height", 2), "cone.height", positive=True)
            half_height = height / 2
            side = np.array([r1 - r0, height])
            side_squared = float(side @ side)
            def cone(p):
                # The nearest boundary point is on a cap disk or the revolved
                # straight side segment. This radial 2D construction is exact.
                radial = np.hypot(p[:, 0], p[:, 2])
                q = np.column_stack((radial - r0, p[:, 1] + half_height))
                t = np.clip((q @ side) / side_squared, 0, 1)
                side_distance = np.linalg.norm(q - t[:, None] * side, axis=1)
                lower = np.hypot(np.maximum(radial - r0, 0), p[:, 1] + half_height)
                upper = np.hypot(np.maximum(radial - r1, 0), p[:, 1] - half_height)
                d = np.minimum(side_distance, np.minimum(lower, upper))
                local_radius = r0 + (r1 - r0) * (p[:, 1] + half_height) / height
                inside = (np.abs(p[:, 1]) <= half_height) & (radial <= local_radius)
                return np.where(inside, -d, d)
            result = primitive(cone)
        elif kind == "ellipsoid":
            radii = _vector(node.get("radii", [1, 1, 1]), "ellipsoid.radii", positive=True)
            # The zero surface is exact; this 1-Lipschitz field is a conservative
            # distance bound, deliberately not an alleged exact ellipsoid SDF.
            result = primitive(lambda p: (np.linalg.norm(p / radii, axis=1) - 1) * float(radii.min()))
        elif kind == "plane":
            normal = _vector(node.get("normal", [0, 1, 0]), "plane.normal")
            length = float(np.linalg.norm(normal))
            if length < 1e-12:
                raise SceneError("plane.normal must be nonzero")
            normal /= length
            offset = _number(node.get("offset", 0), "plane.offset")
            result = primitive(lambda p: p @ normal - offset)
        elif kind in ("extrude", "revolve", "sweep"):
            from .profiles import (resolve_profile, extrusion_field,
                                   revolution_field, sweep_field)
            common = {"type", "center", "translate", "rotation", "scale", "material"}
            fields = {"extrude": {"profile", "height"}, "revolve": {"profile"},
                      "sweep": {"path", "radius", "closed"}}
            unknown = set(node) - common - fields[kind]
            if unknown:
                raise SceneError(f"{kind} contains unsupported fields: {', '.join(sorted(unknown))}")
            if kind in ("extrude", "revolve"):
                profile = resolve_profile(node.get("profile"), self.profiles, f"{kind}.profile")
                work = len(profile.points)
                self.profile_work += work
                if self.profile_work > MAX_INSTANCE_WORK:
                    raise SceneError(f"Compiled profile vertices exceed {MAX_INSTANCE_WORK}")
                if kind == "extrude":
                    height = _number(node.get("height", 1), "extrude.height", positive=True)
                    fn = extrusion_field(profile, height)
                else:
                    fn = revolution_field(profile)
            else:
                radius = _number(node.get("radius", .1), "sweep.radius", positive=True)
                fn, work = sweep_field(node.get("path"), radius, node.get("closed", False))
            result = primitive(fn)
            result.work = work
        elif kind in ("union", "intersection", "difference", "smooth_union"):
            children = node.get("children")
            # A one-part union is the natural seed for append-only modeling.
            # Its field/material are exactly its child's; empty solids still
            # have no supported kernel representation in this version.
            minimum = 1 if kind == "union" else 2
            if not isinstance(children, list) or len(children) < minimum:
                raise SceneError(f"{kind}.children needs at least {minimum} node(s)")
            compiled = [self.compile(c, depth + 1, refs) for c in children]
            smoothing = _number(node.get("radius", .2), "smooth_union.radius", positive=True) if kind == "smooth_union" else None
            cut_material = self._material(node["cut_material"], "difference.cut_material") if "cut_material" in node else None
            def combine(p, want_material=False):
                d, m = compiled[0].evaluate(p, want_material)
                for child in compiled[1:]:
                    b, mb = child.evaluate(p, want_material)
                    if kind == "union":
                        select = b < d
                        d = np.minimum(d, b)
                    elif kind == "intersection":
                        select = b > d
                        d = np.maximum(d, b)
                    elif kind == "difference":
                        select = -b > d
                        d = np.maximum(d, -b)
                    else:
                        h = np.clip(.5 + .5 * (b - d) / smoothing, 0, 1)
                        select = h < .5
                        d = b * (1 - h) + d * h - smoothing * h * (1 - h)
                    if want_material:
                        if kind == "difference":
                            if cut_material is not None:
                                m = np.where(select, cut_material, m)
                        else:
                            m = np.where(select, mb, m)
                if want_material and override_material:
                    m = np.full(len(p), mat, dtype=np.int32)
                return d, m
            result = _Node(combine, sum(c.work for c in compiled))
        elif kind == "transform":
            if "child" not in node:
                raise SceneError("transform needs a child node")
            result = self.compile(node["child"], depth + 1, refs)
            if override_material:
                inner = result.evaluate
                result = _Node(lambda p, want_material=False: (inner(p, False)[0], np.full(len(p), mat, np.int32) if want_material else None), result.work)
        elif kind in ("instance", "ref"):
            name = node.get("ref")
            if not isinstance(name, str) or name not in self.objects:
                raise SceneError(f"Unknown instance reference: {name!r}")
            if name in refs:
                raise SceneError(f"Cyclic instance reference: {' -> '.join((*refs, name))}")
            result = self.compile(self.objects[name], depth + 1, (*refs, name))
            if override_material:
                inner = result.evaluate
                result = _Node(lambda p, want_material=False: (inner(p, False)[0], np.full(len(p), mat, np.int32) if want_material else None), result.work)
        elif kind == "array":
            if "child" not in node:
                raise SceneError("array needs a child node")
            count_raw = node.get("count", [2, 1, 1])
            if not isinstance(count_raw, (list, tuple)) or len(count_raw) != 3:
                raise SceneError("array.count must contain three positive integers")
            count = np.array([_integer(v, "array.count", 1, 128) for v in count_raw])
            copies = int(np.prod(count))
            if copies > 512:
                raise SceneError("One array may contain at most 512 copies")
            step = _vector(node.get("step", [2, 0, 0]), "array.step")
            centered = node.get("centered", False)
            if not isinstance(centered, bool):
                raise SceneError("array.centered must be true or false")
            child = self.compile(node["child"], depth + 1, refs)
            work = copies * child.work
            offsets = np.indices(tuple(count)).reshape(3, -1).T.astype(float)
            if centered:
                offsets -= (count - 1) / 2
            offsets *= step
            def array(p, want_material=False):
                d = np.full(len(p), np.inf)
                m = np.full(len(p), mat, dtype=np.int32) if want_material else None
                for offset in offsets:
                    b, mb = child.evaluate(p - offset, want_material)
                    select = b < d
                    d = np.minimum(d, b)
                    if want_material and not override_material:
                        m = np.where(select, mb, m)
                return d, m
            result = _Node(array, work)
        else:
            raise SceneError(f"Unsupported node type: {kind!r}")

        if result.work > MAX_INSTANCE_WORK:
            raise SceneError(f"Scene exceeds {MAX_INSTANCE_WORK} primitive evaluations after arrays/instances")
        if "center" in node and "translate" in node:
            raise SceneError("Use either center or translate on a node, not both")
        translate = _vector(node.get("translate", node.get("center", [0, 0, 0])), "translate")
        rotation = _rotation(_vector(node.get("rotation", [0, 0, 0]), "rotation"))
        scale = node.get("scale", 1)
        if isinstance(scale, (list, tuple, np.ndarray)):
            scale = _vector(scale, "scale", positive=True)
        else:
            scale = np.full(3, _number(scale, "scale", positive=True))
        if float(scale.min()) < 1e-6:
            raise SceneError("scale must be at least 1e-6 on each axis")
        if np.any(translate) or not np.allclose(rotation, np.eye(3), atol=1e-14) or np.any(scale != 1):
            original = result.evaluate
            factor = float(scale.min())
            def transformed(p, want_material=False):
                local = ((p - translate) @ rotation) / scale
                d, m = original(local, want_material)
                return d * factor, m
            result = _Node(transformed, result.work)
        return result


class Scene:
    """Validated, compiled scene. Samples use negative values inside solids."""

    def __init__(self, document: dict):
        if not isinstance(document, dict):
            raise SceneError("Scene document must be an object")
        version = document.get("version", 1)
        if isinstance(version, bool) or version != 1:
            raise SceneError("This release supports scene version 1")
        raw_bounds = document.get("bounds", [[-4, -4, -4], [4, 4, 4]])
        if not isinstance(raw_bounds, (list, tuple)) or len(raw_bounds) != 2:
            raise SceneError("bounds must be [minimum_xyz, maximum_xyz]")
        self.bounds = np.vstack((_vector(raw_bounds[0], "bounds.minimum"), _vector(raw_bounds[1], "bounds.maximum")))
        if np.any(self.bounds[1] <= self.bounds[0]):
            raise SceneError("bounds.maximum must be greater than bounds.minimum on every axis")
        if np.min(self.bounds[1] - self.bounds[0]) < 1e-5:
            raise SceneError("Each bounds extent must be at least 1e-5")
        self.materials = document.get("materials", [{"name": "Ivory", "color": [.76, .8, .78]}])
        from .materials import validate_materials
        validate_materials(self.materials)
        if "root" not in document:
            raise SceneError("Scene needs a root node")
        compiler = _Compiler(document, len(self.materials))
        self._root = compiler.compile(document["root"])
        self._profiles = compiler.profiles
        self.node_count = compiler.nodes
        self.primitive_work = self._root.work
        # Deep-copy plain JSON so changing a UI dictionary cannot invalidate an
        # already validated graph's metadata or save a graph different to it.
        try:
            self.document = json.loads(json.dumps(document, allow_nan=False))
        except (ValueError, TypeError):
            raise SceneError("Scene must contain JSON-compatible finite values") from None
        self.materials = json.loads(json.dumps(self.materials))

    @classmethod
    def from_dict(cls, document: dict) -> "Scene":
        return cls(document)

    @classmethod
    def load(cls, path: str | Path) -> "Scene":
        try:
            return cls.from_dict(json.loads(Path(path).read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError) as e:
            raise SceneError(f"Cannot read scene: {e}") from e

    def _points(self, points: Any) -> np.ndarray:
        try:
            p = np.asarray(points, dtype=np.float64)
        except (TypeError, ValueError):
            raise SceneError("Sample points must be a numeric N×3 array") from None
        if p.ndim != 2 or p.shape[1] != 3:
            raise SceneError("Sample points must have shape (N, 3)")
        if len(p) > MAX_POINT_BATCH:
            raise SceneError(f"Sample in batches of at most {MAX_POINT_BATCH} points")
        if not np.all(np.isfinite(p)):
            raise SceneError("Sample points must all be finite")
        return p

    def sample(self, points: Any) -> np.ndarray:
        return self._root.evaluate(self._points(points), False)[0]

    def sample_with_material(self, points: Any) -> tuple[np.ndarray, np.ndarray]:
        return self._root.evaluate(self._points(points), True)

    def _compile_subtree(self, node: dict) -> _Node:
        """Compile a derived subtree without copying the full scene per part.

        Internal callers must first revalidate a mutable public document by
        constructing a fresh Scene, as diagnostic entry points do. This shares
        the validated profile registry and object definitions for that scene;
        node/depth/material/expanded-work checks still apply to each subtree.
        The returned field consumes already validated N×3 sample arrays.
        """
        compiler = _Compiler(self.document, len(self.materials), validated_profiles=self._profiles)
        return compiler.compile(node)

    def mesh(self, resolution: int = 96, *, allow_clipped=False):
        """Return a trimesh.Trimesh extracted entirely on CPU.

        ``resolution`` counts grid points along the longest bounds dimension.
        The other dimensions preserve approximately cubic voxel spacing. A
        boundary crossing raises by default rather than silently exporting an
        open clipped object. Plane intersections work when the final solid fits.
        """
        from skimage.measure import marching_cubes
        import trimesh

        resolution = _integer(resolution, "resolution", 16, 512)
        extents = self.bounds[1] - self.bounds[0]
        shape = np.maximum(2, np.ceil(extents / extents.max() * (resolution - 1)).astype(int) + 1)
        count = int(np.prod(shape))
        if count > MAX_GRID_POINTS:
            raise SceneError(f"Grid has {count:,} points; maximum is {MAX_GRID_POINTS:,}. Reduce resolution or tighten bounds")
        spacing = extents / (shape - 1)
        xs, ys, zs = [np.linspace(self.bounds[0, i], self.bounds[1, i], shape[i]) for i in range(3)]
        field = np.empty(tuple(shape), dtype=np.float32)
        # Slab sampling bounds temporary memory and avoids constructing one
        # multi-million-point XYZ tensor in addition to the scalar field.
        slab = max(1, min(16, 240_000 // (int(shape[1]) * int(shape[2]))))
        for begin in range(0, int(shape[0]), slab):
            end = min(begin + slab, int(shape[0]))
            grid = np.meshgrid(xs[begin:end], ys, zs, indexing="ij")
            points = np.stack(grid, axis=-1).reshape(-1, 3)
            d = self.sample(points)
            if not np.all(np.isfinite(d)):
                raise SceneError("Scene produced non-finite field values")
            field[begin:end] = d.reshape(end - begin, shape[1], shape[2])
        if not (float(field.min()) < 0 < float(field.max())):
            raise SceneError("No surface crosses the export bounds; check bounds, dimensions or Boolean operations")
        boundary_min = min(float(field[0].min()), float(field[-1].min()), float(field[:, 0].min()), float(field[:, -1].min()), float(field[:, :, 0].min()), float(field[:, :, -1].min()))
        if boundary_min <= 0 and not allow_clipped:
            raise SceneError("Geometry touches/crosses export bounds. Enlarge bounds or explicitly allow a clipped mesh")
        vertices, faces, _, _ = marching_cubes(field, level=0, spacing=tuple(spacing), gradient_direction="descent", allow_degenerate=False)
        vertices = vertices.astype(np.float64) + self.bounds[0]
        mesh = trimesh.Trimesh(vertices=vertices, faces=faces, process=False)
        # Preserve the field's boundary orientation, including inner cavity
        # shells. Making every connected shell positive-volume would reverse
        # cavities and add their volume instead of subtracting it. Descent
        # gives field-outward winding even for explicitly clipped patches;
        # the whole-mesh repair retains the relative signs of all shells.
        mesh.fix_normals(multibody=False)
        _, ids = self.sample_with_material(vertices)
        colors = np.array([m.get("color", [.76, .8, .78]) for m in self.materials])
        rgba = np.column_stack((np.rint(np.clip(colors[ids], 0, 1) * 255).astype(np.uint8), np.full(len(vertices), 255, np.uint8)))
        mesh.visual.vertex_colors = rgba
        mesh.metadata.update({"generator": "Tide Forge CPU field kernel", "resolution": resolution, "grid_shape": shape.tolist(), "node_count": self.node_count, "primitive_work": self.primitive_work, "bounds_clipped": boundary_min <= 0, "distance_semantics": "signed implicit field; some nodes provide conservative distance bounds"})
        return mesh


def validate_scene(document: dict | Scene) -> dict:
    scene = document if isinstance(document, Scene) else Scene.from_dict(document)
    return {"valid": True, "version": 1, "node_count": scene.node_count, "primitive_work": scene.primitive_work, "materials": len(scene.materials), "bounds": scene.bounds.tolist()}


def export_mesh(scene: dict | Scene, path: str | Path, resolution: int = 96, *, allow_clipped=False) -> dict:
    """Write OBJ, STL, PLY or GLB, returning validated mesh statistics.

    PLY/GLB preserve sampled vertex colors. STL does not store materials. OBJ
    vertex-color support varies between readers; inspect after importing.
    """
    scene = scene if isinstance(scene, Scene) else Scene.from_dict(scene)
    destination = Path(path)
    suffix = destination.suffix.lower()
    if suffix not in (".obj", ".stl", ".ply", ".glb"):
        raise SceneError("Export format must be OBJ, STL, PLY or GLB")
    mesh = scene.mesh(resolution, allow_clipped=allow_clipped)
    if not len(mesh.faces) or not np.all(np.isfinite(mesh.vertices)):
        raise SceneError("Mesh extraction did not produce valid geometry")
    destination.parent.mkdir(parents=True, exist_ok=True)
    mesh.export(str(destination))
    return {"path": str(destination), "vertices": len(mesh.vertices), "triangles": len(mesh.faces), "watertight": bool(mesh.is_watertight), "volume": float(mesh.volume), "bounds": mesh.bounds.tolist(), "grid_shape": mesh.metadata["grid_shape"], "bytes": destination.stat().st_size}
