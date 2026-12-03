"""Bounded, conforming material refinement of an already extracted mesh.

Only shared-edge midpoints are added. They remain on the original piecewise
linear surface, so this does not improve or change the field-to-mesh geometry
approximation. Every new face material comes from the original scene sampler;
Boolean winners, overrides and deterministic ties keep their native semantics.
Finite probes cannot prove that every possible material island was found.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .core import SceneError


@dataclass
class MaterialMesh:
    vertices: np.ndarray
    faces: np.ndarray
    face_material: np.ndarray
    base_faces: np.ndarray
    base_vertex_count: int
    normal_parents: np.ndarray
    face_sources: np.ndarray
    report: dict


def _areas(vertices, faces):
    tri = vertices[faces]
    return np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1) * .5


def _split(faces, source_ids, face_midpoints):
    """Conform each face to its 0/1/2/3 globally marked edges."""
    masks = np.sum((face_midpoints >= 0) * np.array([1, 2, 4]), axis=1)
    # Slots 0/1/2 are original corners; 3/4/5 are AB/BC/CA midpoints.
    templates = {
        0: [(0, 1, 2)],
        1: [(0, 3, 2), (3, 1, 2)],
        2: [(1, 4, 0), (4, 2, 0)],
        4: [(2, 5, 1), (5, 0, 1)],
        3: [(1, 4, 3), (0, 3, 2), (3, 4, 2)],
        6: [(2, 5, 4), (1, 4, 0), (4, 5, 0)],
        5: [(0, 3, 5), (2, 5, 1), (5, 3, 1)],
        7: [(0, 3, 5), (3, 1, 4), (5, 4, 2), (3, 4, 5)],
    }
    all_faces, all_sources = [], []
    slots = np.column_stack((faces, face_midpoints))
    for mask, template in templates.items():
        selected = np.flatnonzero(masks == mask)
        if not len(selected):
            continue
        children = slots[selected][:, np.asarray(template, dtype=np.int64)]
        all_faces.append(children.reshape(-1, 3))
        all_sources.append(np.repeat(source_ids[selected], len(template)))
    return np.vstack(all_faces), np.concatenate(all_sources)


def refine_material_mesh(scene, vertices, faces, face_material=None, *, max_levels=3,
                         max_triangles=750_000, max_sample_points=2_000_000,
                         max_primitive_evaluations=128_000_000):
    """Refine sampled material seams while retaining the original surface.

    ``normal_parents`` records the two older vertex indices for every new
    midpoint. A renderer can interpolate its own base-mesh smooth normals from
    this ancestry, instead of recomputing normals after changing tessellation.
    Budgets apply to additional material probes, excluding supplied baseline
    face labels. A stopped refinement remains a usable, explicitly bounded
    approximation; it never drops a face or invents a verified boundary.
    """
    for name, value, low, high in (
            ("max_levels", max_levels, 0, 6),
            ("max_triangles", max_triangles, 1, 2_000_000),
            ("max_sample_points", max_sample_points, 0, 8_000_000),
            ("max_primitive_evaluations", max_primitive_evaluations, 0, 512_000_000)):
        if type(value) is not int or not low <= value <= high:
            raise SceneError(f"{name} must be an integer from {low} to {high}")
    vertices = np.asarray(vertices, dtype=np.float64).copy()
    source_faces = np.asarray(faces)
    if (vertices.ndim != 2 or vertices.shape[1:] != (3,) or not np.isfinite(vertices).all()
            or source_faces.ndim != 2 or source_faces.shape[1:] != (3,)
            or source_faces.dtype.kind not in "iu" or not len(source_faces)
            or np.any(source_faces < 0) or np.any(source_faces >= len(vertices))):
        raise SceneError("Material refinement requires finite vertices and valid indexed triangles")
    faces = source_faces.astype(np.int64, copy=True)
    base_faces, base_count = faces.copy(), len(vertices)
    sources = np.arange(len(faces), dtype=np.int64)
    parents = []
    sampled = 0
    primitive_work = int(scene.primitive_work)

    def can_sample(count):
        return (sampled + count <= max_sample_points
                and (sampled + count) * primitive_work <= max_primitive_evaluations)

    def sample(points):
        nonlocal sampled
        if not can_sample(len(points)):
            raise SceneError("Material label probes exceed their declared work budget")
        result = np.empty(len(points), dtype=np.int32)
        for first in range(0, len(points), 65_536):
            last = min(first + 65_536, len(points))
            values, materials = scene.sample_with_material(points[first:last])
            if not np.isfinite(values).all():
                raise SceneError("Nonfinite field during material refinement")
            result[first:last] = materials
        sampled += len(points)
        return result

    if face_material is None:
        face_material = sample(vertices[faces].mean(axis=1))
    else:
        face_material = np.asarray(face_material)
        if face_material.shape != (len(faces),) or face_material.dtype.kind not in "iu":
            raise SceneError("Each base triangle needs one integer material label")
    if np.any(face_material < 0) or np.any(face_material >= len(scene.materials)):
        raise SceneError("Base triangle materials are outside the scene material table")
    # Validate in the caller's integer width before narrowing; an invalid
    # int64/uint64 label must not wrap to an otherwise valid table index.
    face_material = face_material.astype(np.int32, copy=True)

    initial_area = float(_areas(vertices, faces).sum())
    history = []
    initial_mixed_count = initial_mixed_area = None
    vertex_material = None
    stopping_reason = "level_limit" if max_levels else "disabled"
    if max_levels and len(faces) > max_triangles:
        stopping_reason = "base_mesh_exceeds_triangle_budget"
    elif max_levels and not can_sample(len(vertices)):
        stopping_reason = "probe_budget"
    elif max_levels:
        vertex_material = sample(vertices)
        initial_mixed = np.any(vertex_material[faces] != face_material[:, None], axis=1)
        initial_mixed_count = int(initial_mixed.sum())
        initial_mixed_area = float(_areas(vertices, faces)[initial_mixed].sum())
        for level in range(max_levels):
            raw_edges = faces[:, [[0, 1], [1, 2], [2, 0]]]
            edges, inverse = np.unique(np.sort(raw_edges.reshape(-1, 2), axis=1), axis=0, return_inverse=True)
            face_edges = inverse.reshape(-1, 3)
            if not can_sample(len(edges)):
                stopping_reason = "probe_budget"
                break
            midpoints = vertices[edges[:, 0]] + (vertices[edges[:, 1]] - vertices[edges[:, 0]]) * .5
            midpoint_material = sample(midpoints)
            mixed = (np.any(vertex_material[faces] != face_material[:, None], axis=1)
                     | np.any(midpoint_material[face_edges] != face_material[:, None], axis=1))
            if not np.any(mixed):
                stopping_reason = "sample_agreement"
                break
            marked = np.zeros(len(edges), dtype=bool)
            marked[face_edges[mixed].reshape(-1)] = True
            next_count = len(faces) + int(marked[face_edges].sum())
            if next_count > max_triangles:
                stopping_reason = "triangle_budget"
                break
            if not can_sample(next_count):
                stopping_reason = "probe_budget"
                break
            selected = np.flatnonzero(marked)
            # At extreme world coordinates, floating-point midpoints can
            # collapse onto an endpoint or drift off the original edge.
            # Keep the current mesh when there is insufficient precision for
            # a well-balanced split, rather than inventing smaller geometry.
            first, last = vertices[edges[selected, 0]], vertices[edges[selected, 1]]
            left, right = midpoints[selected] - first, last - midpoints[selected]
            lengths = np.linalg.norm(last - first, axis=1)
            if (np.any(lengths == 0) or np.any(np.linalg.norm(left, axis=1) == 0)
                    or np.any(np.linalg.norm(right, axis=1) == 0)
                    or np.any(np.linalg.norm(left - right, axis=1) > lengths * 1e-10)):
                stopping_reason = "coordinate_precision"
                break
            midpoint_indices = np.full(len(edges), -1, dtype=np.int64)
            midpoint_indices[selected] = np.arange(len(vertices), len(vertices) + len(selected))
            before_count = len(faces)
            parents.append(edges[selected])
            vertices = np.vstack((vertices, midpoints[selected]))
            vertex_material = np.concatenate((vertex_material, midpoint_material[selected]))
            faces, sources = _split(faces, sources, midpoint_indices[face_edges])
            if len(faces) != next_count:
                raise AssertionError("Conforming split count differs from its work estimate")
            face_material = sample(vertices[faces].mean(axis=1))
            history.append({"level": level + 1, "faces_before": before_count, "faces_after": len(faces),
                            "sampled_mixed_faces_before": int(mixed.sum()), "split_edges": len(selected)})

    remaining_mixed_count = remaining_mixed_area = None
    if vertex_material is not None:
        remaining = np.any(vertex_material[faces] != face_material[:, None], axis=1)
        remaining_mixed_count = int(remaining.sum())
        remaining_mixed_area = float(_areas(vertices, faces)[remaining].sum())
    final_area = float(_areas(vertices, faces).sum())
    report = {
        "method": "adaptive_conforming_material_subdivision" if history else "centroid_material_labels",
        "status": "bounded_approximation", "stopping_reason": stopping_reason,
        "levels_requested": max_levels, "levels_completed": len(history),
        "base_vertices": base_count, "base_triangles": len(base_faces),
        "vertices": len(vertices), "triangles": len(faces),
        "sampled_boundary_metric": "Area of faces with a vertex material different from their centroid label; finite probes are not an exhaustive boundary proof",
        "initial_mixed_faces": initial_mixed_count, "initial_mixed_area": initial_mixed_area,
        "remaining_mixed_faces": remaining_mixed_count, "remaining_mixed_area": remaining_mixed_area,
        "base_surface_area": initial_area, "refined_surface_area": final_area,
        "added_material_samples": sampled, "added_primitive_evaluations": sampled * primitive_work,
        "max_triangles": max_triangles, "max_sample_points": max_sample_points,
        "max_primitive_evaluations": max_primitive_evaluations,
        "coordinate_precision_relative_tolerance": 1e-10,
        "geometry_changed": False, "base_vertices_preserved": True,
        "conforming_shared_edges": True, "complete_material_boundary_proof": False,
        "normal_policy": "Interpolate the renderer's original smooth vertex normals through midpoint ancestry",
        "history": history,
        "limitations": ["The original sampled piecewise-linear geometry is retained within floating-point precision, including any silhouette or thin-feature errors",
                        "Insufficient coordinate precision stops refinement before an imbalanced or collapsed midpoint split",
                        "A small material island can evade finite vertex, midpoint and centroid probes",
                        "Material labels remain one per final triangle; unresolved seams retain finite tessellation error",
                        "Native material sampling determines all labels, including Boolean cuts, overrides and first-child ties"],
    }
    return MaterialMesh(vertices, faces, face_material, base_faces, base_count,
                        np.vstack(parents) if parents else np.empty((0, 2), dtype=np.int64), sources, report)
