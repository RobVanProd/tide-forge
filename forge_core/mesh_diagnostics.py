"""Bounded, float64 pixel inspection of the complete sampled native surface.

This backend intersects the mesh extracted from the *whole* root field. It
never renders named parts separately, so cutters and undeclared occluders stay
in the image. Results describe this particular marching-cubes mesh, not an
exact continuous solid or a physical fit certificate. Transparent materials
are treated as opaque first surfaces; this is not picking a refracted beauty
render. The older analytic box diagnostic is a separate, unchanged backend.
"""
from __future__ import annotations

import hashlib
import json

import numpy as np

from .camera import camera_rays, resolve_camera
from .core import Scene, SceneError
from .diagnostics import BACKGROUND, HIT, AMBIGUOUS, UNKNOWN, STATUS_NAMES, _color, _counts, _dimensions, _empty


MAX_MESH_TRIANGLES = 200_000
MAX_MESH_GRID_WORK = 64_000_000
MAX_RAY_TRIANGLE_TESTS = 32_000_000
MAX_RAY_NODE_TESTS = 16_000_000
MAX_PART_SAMPLE_WORK = 32_000_000
MAX_OWNER_VALUES = 1_000_000
MAX_COVERAGE_LEAVES = 512
_EPS = np.finfo(np.float64).eps
_LEAF_SIZE = 8


def _resolution(value):
    if isinstance(value, bool) or not isinstance(value, (int, np.integer)) or not 16 <= value <= 128:
        raise SceneError("mesh_resolution must be an integer from 16 to 128")
    return int(value)


def mesh_digest(mesh):
    """Identity includes ordered coordinates and triangle indices, not colors."""
    vertices = np.asarray(mesh.vertices, dtype="<f8", order="C")
    faces = np.asarray(mesh.faces, dtype="<i8", order="C")
    digest = hashlib.sha256(b"tide-forge-sampled-surface-v1\0")
    digest.update(json.dumps([list(vertices.shape), list(faces.shape)], separators=(",", ":")).encode())
    digest.update(vertices.tobytes())
    digest.update(faces.tobytes())
    return digest.hexdigest()


class TriangleBVH:
    """Median BVH with packet traversal and bounded ray/triangle arithmetic.

    It is two-sided: a camera inside material sees the first forward exit.
    Coplanar rays and non-coplanar face ties stay unresolved. Shared triangle
    edges on one plane do not invent a second physical surface.
    """

    def __init__(self, vertices, faces):
        self.vertices = np.asarray(vertices, dtype=np.float64)
        self.faces = np.asarray(faces, dtype=np.int64)
        if (self.vertices.ndim != 2 or self.vertices.shape[1] != 3 or
                self.faces.ndim != 2 or self.faces.shape[1] != 3 or not len(self.faces) or
                len(self.faces) > MAX_MESH_TRIANGLES or not np.isfinite(self.vertices).all() or
                np.min(self.faces) < 0 or np.max(self.faces) >= len(self.vertices)):
            raise SceneError("Mesh diagnostics require finite triangles within the 200,000-triangle budget")
        triangles = self.vertices[self.faces]
        self.a = triangles[:, 0]
        self.e1 = triangles[:, 1] - triangles[:, 0]
        self.e2 = triangles[:, 2] - triangles[:, 0]
        cross = np.cross(self.e1, self.e2)
        self.area2 = np.linalg.norm(cross, axis=1)
        if not np.isfinite(self.area2).all() or np.any(self.area2 <= 0):
            raise SceneError("Mesh contains degenerate triangles; change bounds or mesh_resolution")
        self.normals = cross / self.area2[:, None]
        self.lower, self.upper = triangles.min(axis=1), triangles.max(axis=1)
        self.scale = max(1., float(np.max(np.abs(self.vertices))))
        self.nodes = []
        centers = self.lower * .5 + self.upper * .5

        def build(indices):
            index = len(self.nodes)
            lo, hi = self.lower[indices].min(axis=0), self.upper[indices].max(axis=0)
            self.nodes.append(None)
            if len(indices) <= _LEAF_SIZE:
                self.nodes[index] = (lo, hi, -1, -1, indices)
            else:
                axis = int(np.argmax(np.ptp(centers[indices], axis=0)))
                order = indices[np.argsort(centers[indices, axis], kind="stable")]
                half = len(order) // 2
                left, right = build(order[:half]), build(order[half:])
                self.nodes[index] = (lo, hi, left, right, None)
            return index

        build(np.arange(len(self.faces), dtype=np.int64))

    @staticmethod
    def _slab(origins, directions, lower, upper, tolerance):
        parallel = directions == 0
        with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
            a, b = (lower - origins) / directions, (upper - origins) / directions
        near = np.max(np.where(parallel, -np.inf, np.minimum(a, b)), axis=-1)
        far = np.min(np.where(parallel, np.inf, np.maximum(a, b)), axis=-1)
        outside = np.any(parallel & ((origins < lower - tolerance[..., None]) |
                                    (origins > upper + tolerance[..., None])), axis=-1)
        valid = ~outside & (far >= np.maximum(near, 0.) - tolerance)
        return valid, near

    def trace(self, origins, directions):
        origins, directions = np.asarray(origins, dtype=float), np.asarray(directions, dtype=float)
        if (origins.shape != directions.shape or origins.ndim != 2 or origins.shape[1] != 3 or
                not np.isfinite(origins).all() or not np.isfinite(directions).all()):
            raise SceneError("Mesh ray origins and directions must be finite XYZ arrays")
        if not np.allclose(np.linalg.norm(directions, axis=1), 1., atol=1e-12, rtol=1e-12):
            raise SceneError("Mesh rays must have unit directions")
        count = len(origins)
        depth = np.full(count, np.inf)
        triangle = np.full(count, -1, dtype=np.int32)
        ties = np.zeros(count, dtype=np.uint16)
        bent = np.zeros(count, dtype=bool)
        numeric = np.zeros(count, dtype=bool)
        coplanar_depth = np.full(count, np.inf)
        tolerance = 256 * _EPS * np.maximum(self.scale, np.max(np.abs(origins), axis=1))
        work = {"ray_node_tests": 0, "ray_triangle_tests": 0}
        # Each packet is a bounded group of rays. A traversal never allocates a
        # full image by full triangle matrix.
        for start in range(0, count, 8192):
            pending = [(0, np.arange(start, min(start + 8192, count)))]
            while pending:
                node_index, rays = pending.pop()
                work["ray_node_tests"] += len(rays)
                if work["ray_node_tests"] > MAX_RAY_NODE_TESTS:
                    raise SceneError("Mesh diagnostics exceed the ray-node work budget; lower image or mesh resolution")
                lower, upper, left, right, faces = self.nodes[node_index]
                valid, near = self._slab(origins[rays], directions[rays], lower, upper, tolerance[rays])
                rays = rays[valid & (near <= depth[rays] + tolerance[rays])]
                if not len(rays):
                    continue
                if faces is None:
                    pending.append((right, rays))
                    pending.append((left, rays))
                    continue
                work["ray_triangle_tests"] += len(rays) * len(faces)
                if work["ray_triangle_tests"] > MAX_RAY_TRIANGLE_TESTS:
                    raise SceneError("Mesh diagnostics exceed the ray-triangle work budget; lower image or mesh resolution")
                o, d = origins[rays, None, :], directions[rays, None, :]
                edge1, edge2 = self.e1[faces], self.e2[faces]
                h = np.cross(d, edge2[None])
                determinant = np.sum(edge1[None] * h, axis=2)
                parallel = np.abs(determinant) <= 64 * _EPS * self.area2[faces][None]
                s = o - self.a[faces][None]
                q = np.cross(s, edge1[None])
                with np.errstate(divide="ignore", invalid="ignore"):
                    u = np.sum(s * h, axis=2) / determinant
                    v = np.sum(d * q, axis=2) / determinant
                    t = np.sum(edge2[None] * q, axis=2) / determinant
                # Coordinate subtraction and thin triangles both enlarge the
                # barycentric roundoff allowance. Such edge uncertainty cannot
                # silently become a background miss.
                edge_scale = np.linalg.norm(edge1, axis=1) + np.linalg.norm(edge2, axis=1)
                bary_tol = 128 * _EPS + tolerance[rays, None] * edge_scale[None] / self.area2[faces][None]
                with np.errstate(invalid="ignore"):
                    inside = (u >= -bary_tol) & (v >= -bary_tol) & (u + v <= 1 + bary_tol)
                hit = ~parallel & inside & (t >= -tolerance[rays, None])
                with np.errstate(invalid="ignore"):
                    outside_roundoff = (u < 0) | (v < 0) | (u + v > 1) | (t < 0)
                t = np.where(hit, np.maximum(t, 0.), np.inf)
                # A ray in a triangle's plane has no unique point/normal. An
                # AABB candidate is deliberately conservative, not a hit claim.
                in_plane = np.abs(np.sum(s * self.normals[faces][None], axis=2)) <= tolerance[rays, None]
                maybe_parallel = parallel & in_plane
                if np.any(maybe_parallel):
                    possible, entry = self._slab(o, d, self.lower[faces][None], self.upper[faces][None], tolerance[rays, None])
                    candidate = np.min(np.where(maybe_parallel & possible, np.maximum(entry, 0.), np.inf), axis=1)
                    coplanar_depth[rays] = np.minimum(coplanar_depth[rays], candidate)
                # Leaf size is small; update each face in deterministic order.
                # This also retains edge ties found in a different BVH leaf.
                for column, face in enumerate(faces):
                    values = t[:, column]
                    closer = values < depth[rays] - tolerance[rays]
                    rows = rays[closer]
                    depth[rows], triangle[rows], ties[rows], bent[rows] = values[closer], face, 1, False
                    numeric[rows] = outside_roundoff[closer, column]
                    with np.errstate(invalid="ignore"):
                        tied = np.isfinite(values) & ~closer & (np.abs(values - depth[rays]) <= tolerance[rays])
                    rows = rays[tied]
                    if len(rows):
                        previous = triangle[rows]
                        cosine = self.normals[previous] @ self.normals[face]
                        plane_offset = np.abs(np.sum((self.a[face] - self.a[previous]) * self.normals[previous], axis=1))
                        local_scale = np.maximum(np.linalg.norm(self.e1[previous], axis=1) +
                                                 np.linalg.norm(self.e2[previous], axis=1), edge_scale[column])
                        # Distant cameras enlarge depth roundoff. Opposite or
                        # distinct parallel sheets within that allowance must
                        # not collapse into an apparently unique front face.
                        bent[rows] |= (cosine < 1 - 1e-10) | (plane_offset > 128 * _EPS * local_scale)
                        numeric[rows] |= outside_roundoff[tied, column]
                        ties[rows] = np.minimum(ties[rows].astype(np.uint32) + 1, 65535)
                        smaller = face < previous
                        triangle[rows[smaller]] = face
        unresolved = np.isfinite(coplanar_depth) & (coplanar_depth <= depth + tolerance)
        on_surface = np.isfinite(depth) & (depth <= tolerance)
        return {"depth": depth, "triangle": triangle, "triangle_count": ties,
                "bent": bent, "coplanar": unresolved, "on_surface": on_surface,
                "numeric": numeric,
                "tolerance": tolerance, "work": work}


def _coverage(scene):
    from .spatial import _part_node, _read
    declared, _, _ = _read(scene)
    declared = sorted(declared, key=lambda part: part.id)
    parts = [{"index": index, "id": part.id, "path": part.path, "role": part.role,
              "color": _color(part.id), "exact": False} for index, part in enumerate(declared, 1)]
    paths = {part["path"]: part for part in parts}
    leaves, issues = [], []

    def walk(node, path):
        part = paths.get(path)
        descendants = [p["id"] for p in parts if p["path"].startswith(path + "/")]
        if part is not None:
            if descendants:
                issues.append({"code": "overlapping_part_declarations", "path": path,
                               "part_id": part["id"], "descendant_parts": descendants})
            leaves.append((path, 0 if descendants else part["index"]))
        elif node["type"] == "union":
            for index, child in enumerate(node["children"]):
                walk(child, path + f"/children/{index}")
        elif node["type"] == "transform":
            walk(node["child"], path + "/child")
        else:
            issues.append({"code": "undeclared_geometry", "path": path, "type": node["type"]})
            leaves.append((path, 0))
        if len(leaves) > MAX_COVERAGE_LEAVES:
            raise SceneError("Mesh part attribution exceeds 512 root coverage leaves; group subtrees as named parts")

    walk(scene.document["root"], "/root")
    compiled = []
    for path, index in leaves:
        node = _part_node(scene.document, path, "mesh coverage leaf")
        # A fresh/revalidated root Scene owns the shared profile/object
        # registry. Rebuilding a complete Scene for every leaf would multiply
        # profile validation and whole-document copies by up to 512.
        compiled.append((scene._compile_subtree(node), index, path))
    return compiled, parts, {"status": "unknown" if issues else "complete", "issues": issues,
                             "surface_coverage": "complete root mesh, including undeclared geometry",
                             "binding": "Only uniquely owned sampled surfaces receive an editable part"}


def _prepare(scene, camera, view, width, height, mesh_resolution):
    from .agent import scene_revision
    scene = Scene.from_dict(scene.document if isinstance(scene, Scene) else scene)
    width, height = _dimensions(width, height)
    resolution = _resolution(mesh_resolution)
    if camera is not None and view is not None:
        raise SceneError("Specify either a diagnostic camera or view, not both")
    if camera is None and view is None:
        camera = scene.document.get("camera")
    camera = resolve_camera(scene.bounds, {"view": view} if view is not None else camera, width, height)
    extents = scene.bounds[1] - scene.bounds[0]
    shape = np.maximum(2, np.ceil(extents / np.max(extents) * (resolution - 1)).astype(int) + 1)
    grid_work = int(np.prod(shape)) * scene.primitive_work
    if grid_work > MAX_MESH_GRID_WORK:
        raise SceneError(f"Mesh extraction needs {grid_work:,} field work, above the {MAX_MESH_GRID_WORK:,} budget; lower mesh_resolution")
    mesh = scene.mesh(resolution=resolution)
    bvh = TriangleBVH(mesh.vertices, mesh.faces)
    leaves, parts, coverage = _coverage(scene)
    spacing = extents / (shape - 1)
    diagonal = float(np.linalg.norm(spacing))
    metadata = {
        "revision": scene_revision(scene), "camera": camera, "width": width, "height": height,
        "backend": "sampled_mesh_bvh", "surface_model": "sampled_native_mesh", "geometry_status": "sampled",
        "mesh_resolution": resolution, "mesh_sha256": mesh_digest(mesh),
        "mesh": {"vertices": len(mesh.vertices), "triangles": len(mesh.faces),
                 "watertight": bool(mesh.is_watertight), "grid_shape": shape.tolist(),
                 "cell_spacing": spacing.tolist(), "cell_diagonal": diagonal,
                 "bounds_clipped": bool(mesh.metadata.get("bounds_clipped", False))},
        "coverage": coverage, "parts": parts, "components": [],
        "status_codes": {name: code for code, name in STATUS_NAMES.items()},
        "semantics": {
            "layout": "top-left origin; [y,x]; normalized pixel-centre camera rays",
            "scope": "first two-sided intersection of the complete root marching-cubes mesh; no ground, lighting, Blender context or antialiasing",
            "transparency": "opaque geometry-ID diagnostic, including glass; never a refracted beauty-render ray",
            "depth": "world ray distance to this sampled mesh; not exact continuous geometry",
            "normal": "triangle facet normal oriented toward increasing native field by sided probes; not the analytic curved-surface normal",
            "triangle_id": "one-based ordered mesh face index; zero means absent; pick triangle_index is zero-based",
            "part_id": "one-based sorted declared part ID; zero means unassigned",
            "component_id": "always zero: sampled CSG triangles do not assert analytic component identity",
            "candidate_count": "near-active root coverage leaves; triangle_count separately records nearest triangle ties",
            "binding": "unique minimum native leaf field with separation greater than twice a grid-cell diagonal; this conservative margin can leave seams ambiguous",
            "inside": "first forward mesh exit; internal CSG faces are absent from the root mesh",
            "background": "no intersected triangle in this sampled mesh; does not rule out sub-grid geometry",
            "numeric": "float64 BVH and triangle intersections; coplanar rays, non-coplanar edge ties and surface origins are unresolved",
            "error": "Cell spacing reports sampling scale, not a global surface-error bound. Thin features can be omitted. No physical fit or clearance proof.",
        },
        "limits": {"max_mesh_resolution": 128, "max_triangles": MAX_MESH_TRIANGLES,
                   "max_mesh_grid_work": MAX_MESH_GRID_WORK, "max_ray_triangle_tests": MAX_RAY_TRIANGLE_TESTS,
                   "max_ray_node_tests": MAX_RAY_NODE_TESTS, "max_part_sample_work": MAX_PART_SAMPLE_WORK,
                   "max_coverage_leaves": MAX_COVERAGE_LEAVES},
        "work": {"mesh_grid_work": grid_work, "coverage_leaves": len(leaves)},
    }
    return scene, bvh, leaves, metadata


def _trace(scene, bvh, leaves, metadata, origins, directions, collect=False):
    raw = bvh.trace(origins, directions)
    count = len(origins)
    buffers = _empty(count)
    buffers.update(triangle_id=np.zeros(count, dtype=np.int32),
                   triangle_count=raw["triangle_count"],
                   surface_depth=np.full(count, np.nan),
                   surface_normal=np.full((count, 3), np.nan))
    rows = np.flatnonzero(np.isfinite(raw["depth"]))
    buffers["status"][rows] = HIT
    buffers["surface_depth"][rows] = raw["depth"][rows]
    buffers["triangle_id"][rows] = raw["triangle"][rows] + 1
    # The display's ordinary normal/depth retain the v1 invalid-value rules.
    # Extra surface_* channels preserve mesh evidence even without a part ID.
    candidate_records = [[] for _ in range(count)] if collect else None
    reasons = [[] for _ in range(count)] if collect else None
    work = 0
    field_work = sum(leaf.work for leaf, _, _ in leaves)
    probe_work = len(rows) * (field_work + 3 * scene.primitive_work)
    if probe_work > MAX_PART_SAMPLE_WORK:
        raise SceneError("Mesh attribution and normal probes exceed the field-work budget; lower image resolution or simplify geometry")
    margin = 2 * metadata["mesh"]["cell_diagonal"]
    leaf_ids = np.asarray([index for _, index, _ in leaves], dtype=np.int32)
    batch_size = min(8192, max(1, MAX_OWNER_VALUES // max(1, len(leaves))))
    for start in range(0, len(rows), batch_size):
        selected = rows[start:start + batch_size]
        points = origins[selected] + directions[selected] * raw["depth"][selected, None]
        values = np.stack([leaf.evaluate(points, False)[0] for leaf, _, _ in leaves], axis=1)
        work += len(selected) * field_work
        finite = np.isfinite(values).all(axis=1)
        minimum = np.min(values, axis=1)
        near = values <= minimum[:, None] + margin + raw["tolerance"][selected, None]
        nearest = np.argmin(values, axis=1)
        number = near.sum(axis=1)
        unnamed = np.any(near & (leaf_ids[None] == 0), axis=1)
        owner = leaf_ids[nearest]
        buffers["candidate_count"][selected] = number
        status = np.where(number > 1, AMBIGUOUS, HIT).astype(np.uint8)
        status[unnamed | ~finite] = UNKNOWN
        # Preserve the source normal even when the declared owner is unknown.
        normals = bvh.normals[raw["triangle"][selected]].copy()
        step = np.maximum(metadata["mesh"]["cell_diagonal"] * .001,
                          4096 * _EPS * np.maximum(1., np.max(np.abs(points), axis=1)))
        positive, negative = scene.sample(points + step[:, None] * normals), scene.sample(points - step[:, None] * normals)
        delta = positive - negative
        normal_ok = np.isfinite(delta) & (np.abs(delta) > 128 * _EPS * np.maximum(1., np.maximum(np.abs(positive), np.abs(negative))))
        normals[delta < 0] *= -1
        normals[~normal_ok] = np.nan
        normals[raw["bent"][selected] | raw["coplanar"][selected] | raw["numeric"][selected]] = np.nan
        buffers["surface_normal"][selected] = normals
        work += 2 * len(selected) * scene.primitive_work
        status[~normal_ok] = UNKNOWN
        geometric_tie = raw["bent"][selected] | raw["on_surface"][selected]
        status[geometric_tie & (status != UNKNOWN)] = AMBIGUOUS
        status[raw["coplanar"][selected] | raw["numeric"][selected]] = UNKNOWN
        buffers["status"][selected] = status
        hit = status == HIT
        buffers["part_id"][selected[hit]] = owner[hit]
        buffers["normal"][selected[hit]] = normals[hit]
        buffers["depth"][selected[status != UNKNOWN]] = raw["depth"][selected[status != UNKNOWN]]
        if collect:
            for local, row in enumerate(selected):
                for leaf_index in np.flatnonzero(near[local]):
                    index = int(leaf_ids[leaf_index])
                    part = metadata["parts"][index - 1] if index else None
                    candidate_records[row].append({"part_id": part["id"] if part else None,
                                                   "path": leaves[leaf_index][2],
                                                   "field_value": float(values[local, leaf_index]) if finite[local] else None,
                                                   "binding": "declared" if part else "undeclared_or_overlapping"})
                if number[local] > 1:
                    reasons[row].append("part_ownership_within_sampling_margin")
                if unnamed[local]:
                    reasons[row].append("undeclared_or_overlapping_surface_owner")
                if not finite[local]:
                    reasons[row].append("nonfinite_part_field")
                if not normal_ok[local]:
                    reasons[row].append("unresolved_normal_orientation")
                if raw["bent"][row]:
                    reasons[row].append("noncoplanar_triangle_tie")
                if raw["on_surface"][row]:
                    reasons[row].append("ray_origin_on_surface")
                if raw["numeric"][row]:
                    reasons[row].append("unresolved_floating_point_triangle_boundary")
    buffers["status"][raw["coplanar"]] = UNKNOWN
    if collect:
        for row in np.flatnonzero(raw["coplanar"]):
            reasons[row].append("coplanar_triangle_candidate")
    metadata["work"].update(raw["work"], rays=count, part_and_normal_field_work=work)
    return buffers, candidate_records, reasons


def render_diagnostics(scene, camera=None, view=None, width=320, height=240, mesh_resolution=64):
    scene, bvh, leaves, metadata = _prepare(scene, camera, view, width, height, mesh_resolution)
    width, height = metadata["width"], metadata["height"]
    origins, directions = camera_rays(metadata["camera"], width, height)
    buffers, _, _ = _trace(scene, bvh, leaves, metadata, origins, directions)
    for name, values in buffers.items():
        buffers[name] = values.reshape((height, width, 3) if values.ndim == 2 else (height, width))
    _counts(buffers, metadata)
    return buffers, metadata


def pick_pixel(scene, x, y, camera=None, view=None, width=320, height=240,
               mesh_resolution=64, expected_mesh_sha256=None):
    scene, bvh, leaves, metadata = _prepare(scene, camera, view, width, height, mesh_resolution)
    width, height = metadata["width"], metadata["height"]
    for name, value, limit in (("x", x, width), ("y", y, height)):
        if isinstance(value, bool) or not isinstance(value, (int, np.integer)) or not 0 <= value < limit:
            raise SceneError(f"Pixel {name} must be an integer in [0,{limit - 1}]")
    if expected_mesh_sha256 is not None and expected_mesh_sha256 != metadata["mesh_sha256"]:
        from .agent import AgentError
        raise AgentError("stale_mesh", "Sampled mesh identity changed; regenerate the diagnostic frame",
                         {"actual_mesh_sha256": metadata["mesh_sha256"], "frame_mesh_sha256": expected_mesh_sha256})
    origins, directions = camera_rays(metadata["camera"], width, height)
    row = y * width + x
    o, d = origins[row:row + 1], directions[row:row + 1]
    buffers, candidates, reasons = _trace(scene, bvh, leaves, metadata, o, d, collect=True)
    code = int(buffers["status"][0])
    result = {"status": STATUS_NAMES[code], "revision": metadata["revision"], "camera": metadata["camera"],
              "width": width, "height": height, "pixel": {"x": int(x), "y": int(y)},
              "backend": metadata["backend"], "surface_model": metadata["surface_model"],
              "mesh_resolution": metadata["mesh_resolution"], "mesh_sha256": metadata["mesh_sha256"],
              "mesh": metadata["mesh"], "coverage": metadata["coverage"],
              "part_id": None, "part_index": None, "path": None, "role": None,
              "component_id": None, "component_index": None, "material_index": None,
              "depth": None, "point": None, "normal": None, "triangle_index": None,
              "candidates": candidates[0], "reasons": reasons[0], "surface": None,
              "ray": {"origin": o[0].tolist(), "direction": d[0].tolist()},
              "semantics": metadata["semantics"], "work": metadata["work"]}
    if np.isfinite(buffers["surface_depth"][0]):
        depth = float(buffers["surface_depth"][0])
        point = o[0] + d[0] * depth
        normal = buffers["surface_normal"][0]
        triangle_index = int(buffers["triangle_id"][0] - 1)
        numeric_reasons = {"coplanar_triangle_candidate", "unresolved_floating_point_triangle_boundary"}
        geometric_ties = {"noncoplanar_triangle_tie", "ray_origin_on_surface"}
        surface_status = ("unknown" if numeric_reasons.intersection(result["reasons"]) else
                          "ambiguous" if geometric_ties.intersection(result["reasons"]) else "hit")
        result["surface"] = {"status": surface_status, "depth": depth, "point": point.tolist(), "triangle_index": triangle_index,
                             "triangle_count": int(buffers["triangle_count"][0]),
                             "normal": normal.tolist() if np.isfinite(normal).all() else None,
                             "binding_margin": 2 * metadata["mesh"]["cell_diagonal"]}
        if code in (HIT, AMBIGUOUS):
            result.update(depth=depth, point=point.tolist(), triangle_index=triangle_index)
        if code == HIT:
            part = metadata["parts"][int(buffers["part_id"][0]) - 1]
            _, materials = scene.sample_with_material(point[None])
            result.update(part_id=part["id"], part_index=part["index"], path=part["path"], role=part["role"],
                          material_index=int(materials[0]), normal=normal.tolist())
    if code in (UNKNOWN, AMBIGUOUS):
        result["action"] = "Inspect the reasons and candidate paths; change view, refine mesh resolution or declare disjoint complete parts before editing from a pixel."
    return result
