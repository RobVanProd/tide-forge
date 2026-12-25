"""Bake the native windsurf scenes into game data.

    python scripts/build_windsurf_assets.py [--only id ...] [--check] [--out DIR]

Input: ``game/assets/scenes/*.json`` (native Tide Forge scenes, the source of
truth). Output: ``game/assets/baked/<id>.json`` and ``<id>.bin``. The drawn mesh
and the hydrodynamic station table are both evaluated from the kernel's field;
the table never reads the mesh.

Every child of the root union is meshed on its own, so a strap that enters the
deck or a hand inside a cuff stays a closed surface of its own. The scene's
``bake`` block holds the cell size and triangle budget per child, and its
``windsurf`` block the facts that are not geometry (mass, fin position, straps).

Mesher: cells that can hold the surface are found by subdivision, which is safe
because every kernel node is 1-Lipschitz; dual contouring then places vertices
on creases, material borders are cut into the triangles, and quadric edge
collapse brings the count down. Normals are field gradients, split at creases.

Simplification compares collapse costs, so a last-digit difference in a matrix
product picks other edges and gives another mesh. OpenBLAS rounds differently per
processor; run as a script, this file therefore fixes one of its kernels. The same
scene then gives the same bytes on x86-64 processors with AVX2. Other processors
give an equivalent mesh with other bytes.

Binary layout: interleaved little-endian vertices, then the indices. Offsets,
types and stride are listed under ``mesh.attributes`` in the JSON.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys

if __name__ == "__main__":  # read once, when numpy loads
    os.environ["OPENBLAS_CORETYPE"] = "Haswell"

import numpy as np
from scipy import sparse

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from forge_core.core import Scene, SceneError, _rotation  # noqa: E402

SCENES = ROOT / "game" / "assets" / "scenes"
BAKED = ROOT / "game" / "assets" / "baked"
FORMAT = 1
BATCH = 16_384  # keeps the working arrays in cache


# ---------------------------------------------------------------- field access

class Field:
    """A compiled scene evaluated in bounded batches.

    A painted solid repeats its shape once per colour region. ``geometry`` names
    the plain definition to use for the surface; materials still come from root.
    """

    def __init__(self, document, root=None, geometry=None):
        doc = {"version": 1, "bounds": document["bounds"], "materials": document["materials"],
               "objects": document.get("objects", {}), "root": root or document["root"]}
        self.painted = Scene.from_dict(doc)
        self.scene = Scene.from_dict({**doc, "root": {"type": "ref", "ref": geometry}}) if geometry else self.painted
        self.bounds = self.scene.bounds

    def __call__(self, p):
        p = np.asarray(p, float)
        if len(p) <= BATCH:
            return self.scene.sample(p) if len(p) else np.zeros(0)
        return np.concatenate([self.scene.sample(p[i:i + BATCH]) for i in range(0, len(p), BATCH)])

    def material(self, p):
        return np.concatenate([self.painted.sample_with_material(p[i:i + BATCH])[1]
                               for i in range(0, max(len(p), 1), BATCH)])

    def gradient(self, p, eps=2e-6):
        """Unnormalised central-difference gradient."""
        g = np.empty((len(p), 3))
        for a in range(3):
            step = np.zeros(3)
            step[a] = eps
            g[:, a] = (self(p + step) - self(p - step)) / (2 * eps)
        return g

    def normal(self, p):
        g = self.gradient(p)
        return g / np.maximum(np.linalg.norm(g, axis=1, keepdims=True), 1e-12)


# ------------------------------------------------------------ dual contouring

# Corner c = i + 2j + 4k. The 12 cell edges, as (axis, low corner).
_EDGES = [(a, c) for a in range(3) for c in range(8) if not c >> a & 1]


def _component_table():
    """For each corner sign pattern, which cell edges share a surface sheet.

    Dual vertices are made per sheet instead of per cell, which keeps thin and
    nearly touching parts manifold. On an ambiguous face each inside corner is
    cut off on its own; both cells see the same face, so they agree.
    """
    table = np.full((256, 12), -1, np.int8)
    index = {}
    for e, (a, c) in enumerate(_EDGES):
        index[frozenset((c, c | 1 << a))] = e
    faces = []
    for a in range(3):
        b, d = (a + 1) % 3, (a + 2) % 3
        for side in (0, 1):
            base = side << a
            faces.append([base, base | 1 << b, base | 1 << b | 1 << d, base | 1 << d])
    for signs in range(256):
        inside = [signs >> c & 1 for c in range(8)]
        parent = list(range(12))

        def find(i):
            while parent[i] != i:
                i = parent[i]
            return i

        for ring in faces:
            cut = [index[frozenset((ring[i], ring[(i + 1) % 4]))] for i in range(4)
                   if inside[ring[i]] != inside[ring[(i + 1) % 4]]]
            if len(cut) == 2:
                parent[find(cut[0])] = find(cut[1])
            elif len(cut) == 4:
                for i in range(4):
                    if inside[ring[i]]:
                        before = index[frozenset((ring[i - 1], ring[i]))]
                        after = index[frozenset((ring[i], ring[(i + 1) % 4]))]
                        parent[find(before)] = find(after)
        names = {}
        for e, (a, c) in enumerate(_EDGES):
            if inside[c] != inside[c | 1 << a]:
                table[signs, e] = names.setdefault(find(e), len(names))
    return table


_COMPONENTS = _component_table()


def surface_cells(field, h, origin):
    """Integer cells that may contain the surface, by safe subdivision."""
    low = np.floor((field.bounds[0] - origin) / h).astype(np.int64)
    high = np.ceil((field.bounds[1] - origin) / h).astype(np.int64)
    size = 64
    axes = [np.arange(low[i], high[i] + 1, size) for i in range(3)]
    cells = np.stack(np.meshgrid(*axes, indexing="ij"), -1).reshape(-1, 3)
    while True:
        center = origin + (cells + size / 2) * h
        cells = cells[np.abs(field(center)) <= size * h * np.sqrt(3) / 2 * 1.0001]
        if size == 1:
            return cells
        size //= 2
        offsets = np.stack(np.meshgrid([0, size], [0, size], [0, size], indexing="ij"), -1).reshape(-1, 3)
        cells = (cells[:, None] + offsets[None]).reshape(-1, 3)


def dual_contour(field, h):
    """Closed triangle mesh with vertices on creases. Returns vertices, faces."""
    origin = np.full(3, -h / 2)  # y = 0 falls mid-cell, so the keel line is hit
    cells = surface_cells(field, h, origin)
    if not len(cells):
        raise SceneError("No surface found inside the bounds")
    base = cells.min(0) - 2
    span = cells.max(0) - base + 4
    key = lambda c: ((c[..., 0] - base[0]) * span[1] + (c[..., 1] - base[1])) * span[2] + (c[..., 2] - base[2])
    corner = np.array([[c & 1, c >> 1 & 1, c >> 2 & 1] for c in range(8)])
    all_corners = cells[:, None] + corner[None]
    keys, first, inverse = np.unique(key(all_corners).ravel(), return_index=True, return_inverse=True)
    grid = all_corners.reshape(-1, 3)[first]
    value = field(origin + grid * h)
    inverse = inverse.reshape(-1, 8)
    signs = (value[inverse] < 0) @ (1 << np.arange(8))
    active = (signs > 0) & (signs < 255)
    cells, inverse, signs = cells[active], inverse[active], signs[active]

    # One record per (cell, cut edge); four cells must share every cut edge.
    comp = _COMPONENTS[signs]
    cell_id, edge = np.nonzero(comp >= 0)
    axis = np.array([a for a, _ in _EDGES])[edge]
    low_corner = np.array([c for _, c in _EDGES])[edge]
    lo = inverse[cell_id, low_corner]
    hi = inverse[cell_id, low_corner | 1 << axis]
    edge_key = lo * 3 + axis
    unique, first, edge_of, uses = np.unique(edge_key, return_index=True, return_inverse=True, return_counts=True)
    if np.any(uses != 4):
        raise SceneError("Surface leaves the scene bounds")
    a, b = lo[first], hi[first]
    pa, pb = origin + grid[a] * h, origin + grid[b] * h
    fa, fb = value[a].copy(), value[b].copy()
    ta, tb = np.zeros(len(a)), np.ones(len(a))
    for step in range(9):  # bracketed; alternate secant and bisection
        t = ta + (tb - ta) * (np.clip(fa / (fa - fb), .02, .98) if step % 3 < 2 else .5)
        f = field(pa + (pb - pa) * t[:, None])
        same = (f < 0) == (fa < 0)
        ta, fa = np.where(same, t, ta), np.where(same, f, fa)
        tb, fb = np.where(same, tb, t), np.where(same, fb, f)
    t = ta + (tb - ta) * fa / np.where(fa == fb, 1, fa - fb)
    hit = pa + (pb - pa) * np.clip(t, 0, 1)[:, None]
    normal = field.normal(hit)

    # One vertex per (cell, sheet): least squares to the edge planes.
    vertex_key = cell_id * 4 + comp[cell_id, edge]
    _, first_v, vertex = np.unique(vertex_key, return_index=True, return_inverse=True)
    n = len(first_v)
    P, N = hit[edge_of], normal[edge_of]
    count = np.bincount(vertex, minlength=n)
    mean = np.stack([np.bincount(vertex, P[:, i], n) for i in range(3)], 1) / count[:, None]
    rel = np.einsum("ij,ij->i", N, P - mean[vertex])
    ata = np.empty((n, 3, 3))
    atb = np.empty((n, 3))
    for i in range(3):
        atb[:, i] = np.bincount(vertex, N[:, i] * rel, n)
        for j in range(3):
            ata[:, i, j] = np.bincount(vertex, N[:, i] * N[:, j], n)
    w, u = np.linalg.eigh(ata)
    inv = np.where(w > .02 * w[:, 2:], 1 / np.maximum(w, 1e-12), 0)
    offset = np.einsum("nij,nj,nkj,nk->ni", u, inv, u, atb)
    cell_low = origin + cells[cell_id[first_v]] * h
    V = np.clip(mean + offset, cell_low, cell_low + h)

    # Quads: order the four cells counter-clockwise about the edge.
    b1, b2 = (axis + 1) % 3, (axis + 2) % 3
    ob = low_corner >> b1 & 1
    oc = low_corner >> b2 & 1
    slot = np.array([[0, 3], [1, 2]])[ob, oc]
    quad = np.empty((len(unique), 4), np.int64)
    quad[edge_of, slot] = vertex
    flip = value[a] >= 0
    quad[flip] = quad[flip][:, ::-1]
    one = np.stack([quad[:, [0, 1, 2]], quad[:, [0, 2, 3]]], 1)
    two = np.stack([quad[:, [0, 1, 3]], quad[:, [1, 2, 3]]], 1)
    score = [np.einsum("nki,ni->nk", _unit(_cross(V, x.reshape(-1, 3))).reshape(-1, 2, 3), normal).min(1)
             for x in (one, two)]
    F = np.where((score[0] >= score[1] - 1e-9)[:, None, None], one, two).reshape(-1, 3)
    return V, F


def _cross(V, F):
    return np.cross(V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]])


def _edge_codes(F, n):
    """One integer per triangle side, equal for both directions."""
    a, b = F.ravel(), np.roll(F, -1, 1).ravel()
    return np.minimum(a, b) * n + np.maximum(a, b)


def _unit(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-30)


# ------------------------------------------------------------ material borders

def split_materials(field, V, F):
    """Cut triangles where the kernel's material changes; label every face."""
    if len(field.scene.materials) < 2:
        return V, F, np.zeros(len(F), np.int64)
    label = field.material(V)
    codes, index = np.unique(_edge_codes(F, len(V)), return_inverse=True)
    edges, index = np.stack(np.divmod(codes, len(V)), 1), index.reshape(-1, 3)
    cut = label[edges[:, 0]] != label[edges[:, 1]]
    if cut.any():
        a, b = V[edges[cut, 0]], V[edges[cut, 1]]
        la, t0, t1 = label[edges[cut, 0]], np.zeros(cut.sum()), np.ones(cut.sum())
        for _ in range(12):
            t = (t0 + t1) / 2
            same = field.material(a + (b - a) * t[:, None]) == la
            t0, t1 = np.where(same, t, t0), np.where(same, t1, t)
        point = np.full(len(edges), -1)
        point[cut] = len(V) + np.arange(cut.sum())
        t = np.clip((t0 + t1) / 2, .03, .97)
        V = np.vstack([V, a + (b - a) * t[:, None]])
        mid = point[index]
        parts = [F[(mid < 0).all(1)]]
        for corner in range(3):
            i, j, k = corner, (corner + 1) % 3, (corner + 2) % 3
            two = (mid[:, i] >= 0) & (mid[:, k] >= 0) & (mid[:, j] < 0)  # corner i is alone
            p, q = mid[two, i], mid[two, k]
            f = F[two]
            parts += [np.stack(x, 1) for x in ((f[:, i], p, q), (p, f[:, j], f[:, k]), (p, f[:, k], q))]
        three = (mid >= 0).all(1)
        f, m = F[three], mid[three]
        parts += [np.stack(x, 1) for x in ((f[:, 0], m[:, 0], m[:, 2]), (f[:, 1], m[:, 1], m[:, 0]),
                                           (f[:, 2], m[:, 2], m[:, 1]), (m[:, 0], m[:, 1], m[:, 2]))]
        F = np.vstack(parts)
    return V, F, field.material(V[F].mean(1))


# ------------------------------------------------------ quadric edge collapse

def decimate(V, F, M, target, tolerance, detail=()):
    """Batched quadric edge collapse on a closed or open triangle mesh.

    Runs to ``target`` faces, then on while the RMS plane distance stays under
    ``tolerance`` metres. Collapses are chosen so that no two share a triangle,
    which makes each round order independent. Topology is preserved (link
    condition); triangles may not flip. ``detail`` raises the cost of collapses
    near given points.
    """
    V, F, M = V.copy(), F.copy(), M.copy()
    n = len(V)
    area2 = np.linalg.norm(_cross(V, F), axis=1)
    normal = _unit(_cross(V, F))
    plane = np.column_stack([normal, -np.einsum("ij,ij->i", normal, V[F[:, 0]])])
    K = np.einsum("ni,nj->nij", plane, plane) * area2[:, None, None] / 2
    Q = np.zeros((n, 4, 4))
    for c in range(3):
        np.add.at(Q, F[:, c], K)
    mass = np.bincount(F.ravel(), np.repeat(area2 / 2, 3), n)
    # A plane through every material border keeps the drawn line in place.
    owner = np.repeat(np.arange(len(F)), 3)
    S = _edge_codes(F, n)
    order = np.argsort(S, kind="stable")
    S = S[order]
    pair = np.nonzero(S[1:] == S[:-1])[0]
    f0, f1 = owner[order[pair]], owner[order[pair + 1]]
    border = M[f0] != M[f1]
    ends = np.stack(np.divmod(S[pair[border]], n), 1)
    if len(ends):
        d = V[ends[:, 1]] - V[ends[:, 0]]
        side = _unit(np.cross(d, normal[f0[border]] + normal[f1[border]]))
        p = np.column_stack([side, -np.einsum("ij,ij->i", side, V[ends[:, 0]])])
        k = np.einsum("ni,nj->nij", p, p) * (d ** 2).sum(1)[:, None, None]
        np.add.at(Q, ends[:, 0], k)
        np.add.at(Q, ends[:, 1], k)
    importance = np.ones(n)
    for spot in detail:
        far = np.linalg.norm(V - np.asarray(spot["center"], float), axis=1) / spot["radius"]
        importance = np.maximum(importance, 1 + (spot["weight"] - 1) * np.clip(2 - far, 0, 1))
    banned = np.zeros(0, np.int64)
    for _ in range(400):
        code = np.unique(_edge_codes(F, n))
        u, v = np.divmod(code, n)
        q = Q[u] + Q[v]
        m = mass[u] + mass[v]
        middle = (V[u] + V[v]) / 2
        length2 = ((V[u] - V[v]) ** 2).sum(1)
        # Pull weakly toward the midpoint so flat regions stay well shaped.
        lam = 1e-4 * m
        A = q[:, :3, :3] + lam[:, None, None] * np.eye(3)
        rhs = -q[:, :3, 3] + lam[:, None] * middle
        x = np.linalg.solve(A, rhs[..., None])[..., 0]
        x = np.where((((x - middle) ** 2).sum(1) > length2)[:, None], middle, x)
        h = np.column_stack([x, np.ones(len(x))])
        cost = np.maximum(np.einsum("ni,nij,nj->n", h, q, h), 0)
        error = np.sqrt(cost / np.maximum(m, 1e-18))
        rank_cost = (cost + 1e-6 * m * length2) * np.maximum(importance[u], importance[v]) ** 2
        rank_cost[np.isin(code, banned)] = np.inf
        excess = len(F) - target
        if excess <= 0:
            rank_cost[error > tolerance] = np.inf
        good = np.isfinite(rank_cost)
        if not good.any():
            break
        order = np.lexsort((code, rank_cost))
        limit = max(200, int(.3 * good.sum()))
        rank = np.full(len(code), len(code) + 1)
        chosen = order[:min(limit, good.sum())]
        rank[chosen] = np.arange(len(chosen))
        best = np.full(n, len(code) + 1)
        np.minimum.at(best, u, rank)
        np.minimum.at(best, v, rank)
        near = best.copy()
        np.minimum.at(near, u, best[v])
        np.minimum.at(near, v, best[u])
        select = np.nonzero((rank <= len(code)) & (near[u] == rank) & (near[v] == rank))[0]
        # Link condition: exactly two shared neighbours.
        ones = np.ones(len(code))
        adjacency = sparse.csr_matrix((np.concatenate([ones, ones]), (np.concatenate([u, v]), np.concatenate([v, u]))), (n, n))
        shared = np.asarray(adjacency[u[select]].multiply(adjacency[v[select]]).sum(1)).ravel()
        bad = shared != 2
        rejected = [code[select[bad]]]
        select = select[~bad]
        if excess > 0:
            select = select[np.argsort(rank[select], kind="stable")][:max(1, (excess + 1) // 2)]
        if not len(select):
            banned = np.concatenate([banned, *rejected])
            continue
        into = np.arange(n)
        into[v[select]] = u[select]
        which = np.full(n, -1)
        which[u[select]] = which[v[select]] = np.arange(len(select))
        moved = V.copy()
        moved[u[select]] = moved[v[select]] = x[select]
        touched = which[F].max(1)
        ring = np.nonzero((touched >= 0) & ((which[F] >= 0).sum(1) == 1))[0]
        before, after = _cross(V, F[ring]), _cross(moved, F[ring])
        la, lb = np.linalg.norm(after, axis=1), np.linalg.norm(before, axis=1)
        turn = np.einsum("ij,ij->i", before, after) / np.maximum(la * lb, 1e-30)
        tri = moved[F[ring]]
        longest = np.max([((tri[:, i] - tri[:, i - 1]) ** 2).sum(1) for i in range(3)], axis=0)
        wrong = (turn < .5) & (lb > 1e-12) | (la < .02 * longest)
        refuse = np.zeros(len(select), bool)
        refuse[touched[ring[wrong]]] = True
        rejected.append(code[select[refuse]])
        keep = select[~refuse]
        banned = np.concatenate([banned, *rejected])
        if not len(keep):
            continue
        into = np.arange(n)
        into[v[keep]] = u[keep]
        V[u[keep]] = x[keep]
        Q[u[keep]] += Q[v[keep]]
        mass[u[keep]] += mass[v[keep]]
        importance[u[keep]] = np.maximum(importance[u[keep]], importance[v[keep]])
        changed = np.zeros(n, bool)
        changed[u[keep]] = changed[v[keep]] = True
        banned = banned[~(changed[banned // n] | changed[banned % n])]
        F = into[F]
        alive = (F[:, 0] != F[:, 1]) & (F[:, 1] != F[:, 2]) & (F[:, 2] != F[:, 0])
        F, M = F[alive], M[alive]
    used, F = np.unique(F, return_inverse=True)
    return V[used], F.reshape(-1, 3), M


# --------------------------------------------------------- normals and packing

def project(field, V, F, h):
    """Move vertices back onto the zero surface, except where it has a crease."""
    normal = _unit(_cross(V, F))
    g = field.gradient(V)
    size = np.maximum((g ** 2).sum(1), 1e-6)
    step = -(field(V) / size)[:, None] * g
    sharp = np.zeros(len(V), bool)
    direction = _unit(g)
    for c in range(3):
        sharp[F[np.einsum("ij,ij->i", normal, direction[F[:, c]]) < .75, c]] = True
    step[sharp | (np.linalg.norm(step, axis=1) > h)] = 0
    moved = V + step
    better = np.abs(field(moved)) < np.abs(field(V))
    return np.where(better[:, None], moved, V)


def corner_normals(field, V, F, M, crease_degrees=32):
    """Smooth field normals, split into groups where the surface has an edge."""
    limit = np.cos(np.radians(crease_degrees))
    face = _unit(_cross(V, F))
    at_vertex = field.normal(V)
    center = V[F].mean(1)
    corner = np.empty((len(F), 3, 3))
    for c in range(3):
        p = V[F[:, c]]
        inner = field.normal(p + (center - p) * .12)
        # A chord can sit across a crease; then the face itself is the evidence.
        inner = np.where((np.einsum("ij,ij->i", inner, face) < .5)[:, None], face, inner)
        nv = at_vertex[F[:, c]]
        corner[:, c] = np.where((np.einsum("ij,ij->i", inner, nv) > limit)[:, None], nv, inner)
    # Average nearly equal corner normals at a vertex so the seam stays smooth.
    flat, vert = corner.reshape(-1, 3), F.ravel()
    exact = np.einsum("ij,ij->i", flat, at_vertex[vert]) > 1 - 1e-12
    group = np.where(exact, 0, -1)
    todo = np.nonzero(~exact)[0]
    todo = todo[np.argsort(vert[todo], kind="stable")]
    starts = np.nonzero(np.r_[True, vert[todo][1:] != vert[todo][:-1]])[0] if len(todo) else []
    for start, end in zip(starts, np.r_[starts[1:], len(todo)] if len(todo) else []):
        items = todo[start:end]
        seeds = []
        for item in items:
            for g, seed in enumerate(seeds):
                if flat[item] @ seed > limit:
                    group[item] = g + 1
                    break
            else:
                seeds.append(flat[item])
                group[item] = len(seeds)
        for g in range(1, len(seeds) + 1):
            member = items[group[items] == g]
            flat[member] = _unit(flat[member].sum(0))
    keys = np.stack([vert, group, np.repeat(M, 3)], 1)
    _, first, index = np.unique(keys, axis=0, return_index=True, return_inverse=True)
    return V[vert[first]], flat[first], np.repeat(M, 3)[first], index.reshape(-1, 3)


def occlusion(field, P, N, reach):
    """Ambient occlusion from occupancy of a fixed set of hemisphere points.

    ``field`` is the whole scene, so a strap darkens the deck and hair the brow.
    Only the sign region of the field is used; its magnitude is not a distance
    for ellipsoids. 1 is open.
    """
    if not len(P):
        return np.zeros(0)
    tangent = _unit(np.cross(N, np.where(np.abs(N[:, 2:]) < .8, [[0., 0, 1]], [[1., 0, 0]])))
    other = np.cross(N, tangent)
    total, weight = np.zeros(len(P)), 0.0
    for i in range(14):  # cosine-weighted golden-angle directions
        r2 = (i + .5) / 14
        r, a = np.sqrt(r2), i * 2.399963
        d = N * np.sqrt(1 - r2) + tangent * r * np.cos(a) + other * r * np.sin(a)
        for step, w in ((.2, 1.), (.5, .8), (1., .5)):
            s = reach * step
            f = field(P + N * .0008 + d * s)
            total += w * _smooth(.12 * s, -.12 * s, f)
            weight += w
    return np.clip(1 - 1.25 * total / weight, 0, 1)


def order_triangles(F, count):
    """Greedy-free locality order: sort faces by lowest vertex after renumbering."""
    seen, renumber = np.unique(F.ravel(), return_index=True)
    rank = np.empty(count, np.int64)
    rank[seen[np.argsort(renumber, kind="stable")]] = np.arange(len(seen))
    return rank


def srgb_to_linear(c):
    c = np.asarray(c, float)
    return np.where(c <= .04045, c / 12.92, ((c + .055) / 1.055) ** 2.4)


def mesh_part(document, index, settings):
    """Mesh one root child at every level of detail."""
    child = document["root"]["children"][index]
    copies = settings.get("copies_of")
    if copies:  # a union of placed references to one definition: mesh it once
        local = {**document, "bounds": settings["local_bounds"]}
        field = Field(local, {"type": "ref", "ref": copies})
    else:
        field = Field(document, child, settings.get("geometry"))
    # Two sheets can still pinch at one grid edge; a slightly finer grid parts them.
    for attempt in range(5):
        h = settings["cell"] * .94 ** attempt
        V, F = dual_contour(field, h)
        if watertight(F):
            break
    V, F, M = split_materials(field, V, F)
    solid_volume = float(np.einsum("ij,ij->i", V[F[:, 0]], np.cross(V[F[:, 1]], V[F[:, 2]])).sum() / 6)
    if copies:
        solid_volume *= sum(float(np.prod(np.broadcast_to(node.get("scale", 1), 3))) for node in child["children"])
    hidden = settings.get("hidden_by")
    if hidden:
        buried = Field(document, document["root"]["children"][hidden["child"]], hidden.get("geometry"))
    levels = []
    targets = settings["triangles"] if isinstance(settings["triangles"], list) else [settings["triangles"]]
    for level, target in enumerate(targets):
        V, F, M = decimate(V, F, M, target, settings.get("tolerance", 2e-5) * (6 if level else 1),
                           settings.get("detail", ()))
        W = project(field, V, F, h)
        closed = watertight(F)
        drawn = np.ones(len(F), bool)
        if hidden:  # drop triangles buried in another part, for drawing only
            drawn = ~(buried(W) < -hidden["depth"])[F].all(1)
        P, N, material, T = corner_normals(field, W, F[drawn], M[drawn])
        if copies:
            P, N, material, T = place_copies(child, copies, P, N, material, T)
        levels.append({"P": P, "N": N, "material": material, "T": T, "watertight": closed, "open": not drawn.all()})
    return field, levels, solid_volume


def place_copies(child, name, P, N, material, T):
    """Repeat a mesh at every reference of a union, with the kernel's transforms."""
    out = []
    for i, node in enumerate(child["children"]):
        if child["type"] != "union" or node.get("type") != "ref" or node["ref"] != name:
            raise SceneError("copies_of needs a plain union of references to that definition")
        scale = np.broadcast_to(np.asarray(node.get("scale", 1), float), 3)
        turn = _rotation(np.asarray(node.get("rotation", [0, 0, 0]), float))
        out.append((P * scale @ turn.T + np.asarray(node.get("translate", [0, 0, 0]), float),
                    _unit(N / scale @ turn.T), material, T + i * len(P)))
    return tuple(np.concatenate(x) for x in zip(*out))


def watertight(F):
    """Every edge used exactly twice, once in each direction."""
    E = np.stack([F, np.roll(F, -1, 1)], -1).reshape(-1, 2)
    n = int(F.max()) + 1
    forward = E[:, 0] * n + E[:, 1]
    backward = E[:, 1] * n + E[:, 0]
    return bool(len(np.unique(forward)) == len(forward) and np.array_equal(np.sort(forward), np.sort(backward)))


# ------------------------------------------------------------------- hull table

def station_table(field, length, xs, K):
    """Half beam, bottom and top heights at each station, by root finding.

    Sections are treated as star shaped about a point on the centre plane, which
    the hull scenes guarantee: they have no slots or cutouts.
    """
    xs = np.asarray(xs, float)
    n = len(xs)

    def bisect(p_in, p_out, steps=46):
        a, b = np.zeros(len(p_in)), np.ones(len(p_in))
        for _ in range(steps):
            t = (a + b) / 2
            inside = field(p_in + (p_out - p_in) * t[:, None]) < 0
            a, b = np.where(inside, t, a), np.where(inside, b, t)
        return p_in + (p_out - p_in) * a[:, None]

    # A point inside on the centre plane, from a dense vertical scan.
    zs = np.linspace(field.bounds[0, 2], field.bounds[1, 2], 1201)
    scan = np.stack(np.meshgrid(xs, [0.], zs, indexing="ij"), -1).reshape(-1, 3)
    inside = (field(scan) < 0).reshape(n, -1)
    if not inside.any(1).all():
        raise SceneError("A hull station misses the hull")
    middle = np.array([zs[row].mean() for row in inside])
    at = lambda y, z: np.column_stack([xs, np.broadcast_to(y, n), z])
    top = bisect(at(0, middle), at(0, np.full(n, zs[-1])))[:, 2]
    bottom = bisect(at(0, middle), at(0, np.full(n, zs[0])))[:, 2]
    # Widest level: scan, then refine around the best level twice.
    wide = field.bounds[1, 1] * 1.01
    low, high = bottom + 1e-7, top - 1e-7
    for _ in range(4):
        z = low[:, None] + (high - low)[:, None] * np.linspace(0, 1, 41)
        p = np.stack([np.repeat(xs, 41), np.zeros(n * 41), z.ravel()], 1)
        q = p.copy()
        q[:, 1] = wide
        ok = field(p) < 0
        edge = np.where(ok, bisect(p, q)[:, 1], 0).reshape(n, 41)
        # On a flat rail wall take the middle of the widest band.
        best = edge.max(1, keepdims=True)
        flat = edge >= best - 1e-9
        level = (z * flat).sum(1) / flat.sum(1)
        half = best[:, 0]
        width = (high - low) / 20
        low, high = np.maximum(level - width, bottom + 1e-7), np.minimum(level + width, top - 1e-7)
    # Lateral samples bunch toward the rail, where the section turns fastest.
    fraction = np.sin(np.linspace(0, np.pi / 2, K)) ** .8
    fraction[-1] = 1
    y = half[:, None] * fraction
    inner = np.minimum(y, half[:, None] * (1 - 1e-7))
    p = np.stack([np.repeat(xs, K), inner.ravel(),
                  (middle[:, None] + (level - middle)[:, None] * (inner / half[:, None])).ravel()], 1)
    down, up = p.copy(), p.copy()
    down[:, 2], up[:, 2] = zs[0], zs[-1]
    zb = bisect(p, down)[:, 2].reshape(n, K)
    zt = bisect(p, up)[:, 2].reshape(n, K)
    return {"x": xs, "halfBeam": half, "y": y, "zb": zb, "zt": zt}


def table_volume(table):
    thickness = table["zt"] - table["zb"]
    area = 2 * np.trapezoid(thickness, table["y"], axis=1)
    return float(np.trapezoid(area, table["x"]))


def kernel_volume(field, h=.005):
    """Reference volume from the field alone.

    Blocks proven full or empty by the field value are not subdivided; the
    remaining cells of size ``h`` count by the linear share inside.
    """
    size, total = 32, 0.0
    low = field.bounds[0]
    count = np.ceil((field.bounds[1] - low) / (size * h)).astype(int)
    cells = np.stack(np.meshgrid(*[np.arange(c) * size for c in count], indexing="ij"), -1).reshape(-1, 3)
    while size > 1:
        value = field(low + (cells + size / 2) * h)
        reach = size * h * np.sqrt(3) / 2
        total += (value < -reach).sum() * float(size) ** 3
        cells = cells[np.abs(value) <= reach]
        size //= 2
        offsets = np.stack(np.meshgrid([0, size], [0, size], [0, size], indexing="ij"), -1).reshape(-1, 3)
        cells = (cells[:, None] + offsets[None]).reshape(-1, 3)
    p = low + (cells + .5) * h
    slope = np.maximum(np.linalg.norm(field.gradient(p), axis=1), .05)
    total += float(np.clip(.5 - field(p) / (slope * h), 0, 1).sum())
    return total * h ** 3


def station_positions(length):
    """31 stations, close at the tail corners and the nose; the last is 2 mm short of the tip."""
    tail = [1e-6, .008, .020, .040, .070, .110, .160, .220]
    nose = [length - v for v in (.250, .170, .110, .065, .035, .015, .002)]
    middle = np.linspace(tail[-1], nose[0], 18)[1:-1]
    return np.concatenate([tail, middle, nose])


def bake_board(document, out):
    info = document["windsurf"]
    hull = Field(document, geometry=document["bake"]["hull"])
    length = info["length"]
    table = station_table(hull, length, station_positions(length), 13)
    volume = table_volume(table)
    beam_index = int(np.argmax(table["halfBeam"]))
    fine = station_table(hull, length, np.linspace(table["x"][max(beam_index - 1, 0)], table["x"][beam_index + 1], 41), 3)
    r = lambda v: float(np.round(v, 6))
    # Where the running surface ends: the outermost point whose bottom slope is
    # still below 45 degrees. On the sharp aft rails that is the rail itself.
    dense = station_table(hull, length, table["x"], 161)
    steep = np.diff(dense["zb"], axis=1) > np.diff(dense["y"], axis=1)
    last = np.where(steep.any(1), steep.argmax(1), 160)
    chine = dense["y"][np.arange(len(last)), last]
    def deck(x, y):
        """Deck height at a point, from the field."""
        row = station_table(hull, length, [x], 3)
        y = min(abs(y), row["halfBeam"][0] * .9995)
        zs = np.linspace(hull.bounds[1, 2], hull.bounds[0, 2], 4001)
        f = hull(np.column_stack([np.full(4001, x), np.full(4001, y), zs]))
        return r(zs[np.argmax(f < 0)])
    straps = {}
    for name in ("front", "rear"):
        # x and y are where the load acts, which can be out at the rail; the sole
        # stands on the deck under the strap, so z is the deck height there.
        x, y = info["straps"][name][:2]
        drawn = info["straps"]["drawn"]
        under = drawn.get(f"strap_{name}_port") or drawn[f"strap_{name}"]
        straps[name] = [x, y, deck(under[0], under[1])]
    for key, value in info["straps"].items():
        straps.setdefault(key, value)
    mast_mid = sum(info["mastX"]) / 2
    area = float(np.trapezoid(2 * table["halfBeam"], table["x"]))
    out.update({
        "kind": "board", "length": length, "beam": r(2 * fine["halfBeam"].max()), "volume": round(volume * 1000, 3),
        "mass": info["mass"], "thickness": r(max((t["zt"][0] - t["zb"][0]) for t in
                                                 [dict(zt=a, zb=b) for a, b in zip(table["zt"], table["zb"])])),
        "flatRun": info["flatRun"], "planArea": r(area), "meanBeam": r(area / length),
        "widestX": r(fine["x"][int(np.argmax(fine["halfBeam"]))]),
        "noseLift": r(table["zb"][-1, 0]), "tailLift": r(table["zb"][0, 0]), "vee": info["vee"],
        "zReference": "z = 0 is the plane of the flat run at the keel; the tail bottom is at tailLift",
        "stations": [{"x": r(x), "halfBeam": r(b), "y": [r(v) for v in y], "zb": [r(v) for v in zb], "zt": [r(v) for v in zt], "chine": r(c)}
                     for x, b, y, zb, zt, c in zip(*(table[k] for k in ("x", "halfBeam", "y", "zb", "zt")), chine)],
        "finX": info["finX"], "fin": info["fin"], "mastX": info["mastX"], "straps": straps,
        "deckZ": deck(mast_mid, 0), "finZ": r(np.interp(info["finX"], table["x"], table["zb"][:, 0])),
        "volumeCheck": {"unit": "litre", "nominal": info["volumeLitres"], "table": round(volume * 1000, 3), "kernel": round(kernel_volume(hull) * 1000, 3)},
    })
    return out


# ------------------------------------------------------------------ rider skin

def _smooth(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def rider_weights(P, skeleton):
    """Bone weights as a function of position only, so clothing layers agree.

    Each limb owns points near its own axis, measured in limb radii. Along the
    chain, weight passes from parent to child across the joint plane. Legs are
    also separated by the sign of y, and an arm never reaches past its shoulder.
    """
    bones = {b["name"]: i for i, b in enumerate(skeleton["bones"])}
    head = {b["name"]: np.array(b["head"]) for b in skeleton["bones"]}
    tail = {b["name"]: np.array(b["tail"]) for b in skeleton["bones"]}
    W = np.zeros((len(P), len(bones)))
    s = skeleton["skin"]

    def to_axis(a, b):
        d = b - a
        t = np.clip((P - a) @ d / (d @ d), 0, 1)
        return np.linalg.norm(P - a - t[:, None] * d, axis=1)

    # Trunk: pass upward at each joint height.
    trunk = np.zeros_like(W)
    chain = ["pelvis", "spine", "chest", "neck", "head"]
    above = np.ones(len(P))
    for lower, upper in zip(chain, chain[1:]):
        joint, axis = head[upper], _unit(tail[lower] - head[lower]) + _unit(tail[upper] - head[upper])
        step = _smooth(-s["blend"][upper], s["blend"][upper], (P - joint) @ _unit(axis))
        trunk[:, bones[lower]] = above * (1 - step)
        above = above * step
    trunk[:, bones["head"]] = above
    share = np.ones(len(P))  # what the limbs leave for the trunk
    for side, sign in (("L", 1), ("R", -1)):
        for limb in ("arm", "leg"):
            names = [n + side for n in (("upperArm", "lowerArm", "hand") if limb == "arm" else ("upperLeg", "lowerLeg", "foot"))]
            root = head[names[0]]
            first = _unit(tail[names[0]] - root)
            distance = np.min([to_axis(head[n], tail[n]) / s["radius"][n] for n in names], axis=0)
            if limb == "arm":
                own = _smooth(2.1, 1.15, distance) * _smooth(-s["blend"]["arm"], s["blend"]["arm"], (P - root) @ first)
                own *= _smooth(.10, .15, sign * P[:, 1])
            else:
                # The hip crease runs up and outward from the crotch.
                own = _smooth(-s["blend"]["leg"], s["blend"]["leg"], (P - root) @ _unit(np.array([.10, .12 * sign, -1.])))
                own *= _smooth(-.018, .018, sign * P[:, 1]) * _smooth(3.0, 1.9, distance)
            rest = own.copy()
            for upper, lower in zip(names, names[1:]):
                axis = _unit(_unit(tail[upper] - head[upper]) + _unit(tail[lower] - head[lower]))
                step = _smooth(-s["blend"][lower], s["blend"][lower], (P - head[lower]) @ axis)
                W[:, bones[upper]] += rest * (1 - step)
                rest = rest * step
            W[:, bones[names[-1]]] += rest
            share -= own
    W += np.maximum(share, 0)[:, None] * trunk
    keep = np.argsort(-W, axis=1, kind="stable")[:, :4]
    top = np.take_along_axis(W, keep, 1)
    top[top < 1 / 512] = 0
    top /= top.sum(1, keepdims=True)
    # Quantise so that every row still sums to exactly 255.
    q = np.floor(top * 255).astype(int)
    q[:, 0] += 255 - q.sum(1)
    keep[q == 0] = 0
    return keep.astype(np.uint8), q.astype(np.uint8)


def part_weights(P, skeleton, settings):
    joints, weights = rider_weights(P, skeleton)
    fixed = settings.get("bone")
    if fixed:
        index = [b["name"] for b in skeleton["bones"]].index(fixed)
        joints[:] = [index, 0, 0, 0]
        weights[:] = [255, 0, 0, 0]
    return joints, weights


# ----------------------------------------------------------------------- bake

def bake(document, identifier, out_dir):
    """Write ``<id>.json`` and ``<id>.bin``; returns the JSON value."""
    settings, info = document["bake"], document["windsurf"]
    result = {"id": identifier, "name": document["name"], "format": FORMAT, "kind": info["kind"]}
    if info["kind"] == "board":
        bake_board(document, result)
    else:
        result.update({k: v for k, v in info.items() if k != "kind"})
    skeleton = info.get("skeleton")
    # The unpainted shapes of all parts, for shading only.
    whole = Field(document, {"type": "union", "children": [
        {"type": "ref", "ref": part["geometry"]} if "geometry" in part else document["root"]["children"][i]
        for i, part in enumerate(settings["parts"])]})
    levels, closed, volumes, open_parts = [[], []], True, {}, []
    for index, part in enumerate(settings["parts"]):
        field, meshes, volume = mesh_part(document, index, part)
        volumes[part["name"]] = round(volume, 6)
        for level, mesh in enumerate(meshes):
            mesh["name"] = part["name"]
            mesh["ao"] = occlusion(whole, mesh["P"], mesh["N"], part.get("occlusion", .05))
            if skeleton:
                mesh["joints"], mesh["weights"] = part_weights(mesh["P"], skeleton, part)
            levels[level].append(mesh)
        closed &= meshes[0]["watertight"]
        if any(mesh["open"] for mesh in meshes):
            open_parts.append(part["name"])
    stride = 32 if skeleton else 24
    vertex_bytes, index_lists, offset, lods = [], [], 0, []
    lower, upper = np.full(3, np.inf), np.full(3, -np.inf)
    first_index = 0
    for meshes in levels:
        if not meshes:
            continue
        groups = []
        start = first_index
        for mesh in meshes:
            rank = order_triangles(mesh["T"], len(mesh["P"]))
            order = np.argsort(rank)
            T = rank[mesh["T"]]
            T = T[np.lexsort((T.max(1), T.min(1)))]
            n = len(order)
            record = np.zeros(n, dtype=[("p", "<f4", 3), ("n", "<i2", 3), ("pad", "<i2"), ("m", "u1"), ("ao", "u1"), ("s", "<u2")]
                              + ([("j", "u1", 4), ("w", "u1", 4)] if skeleton else []))
            record["p"] = mesh["P"][order]
            record["n"] = np.rint(mesh["N"][order] * 32767)
            record["m"] = mesh["material"][order]
            record["ao"] = np.rint(mesh["ao"][order] * 255)
            if skeleton:
                record["j"], record["w"] = mesh["joints"][order], mesh["weights"][order]
            assert record.dtype.itemsize == stride
            vertex_bytes.append(record.tobytes())
            index_lists.append((T + offset).ravel())
            groups.append({"name": mesh["name"], "first": first_index, "count": int(T.size)})
            lower, upper = np.minimum(lower, record["p"].min(0)), np.maximum(upper, record["p"].max(0))
            offset += n
            first_index += T.size
        lods.append({"first": start, "count": int(first_index - start), "triangles": int((first_index - start) // 3), "groups": groups})
    wide = offset > 65535
    indices = np.concatenate(index_lists).astype("<u4" if wide else "<u2").tobytes()
    blob = b"".join(vertex_bytes)
    data = blob + indices
    attributes = {
        "position": {"offset": 0, "size": 3, "type": "float32", "normalized": False},
        "normal": {"offset": 12, "size": 3, "type": "int16", "normalized": True},
        "material": {"offset": 20, "size": 1, "type": "uint8", "normalized": False},
        "ao": {"offset": 21, "size": 1, "type": "uint8", "normalized": True},
    }
    if skeleton:
        attributes["joints"] = {"offset": 24, "size": 4, "type": "uint8", "normalized": False}
        attributes["weights"] = {"offset": 28, "size": 4, "type": "uint8", "normalized": True}
    result["mesh"] = {
        "file": f"{identifier}.bin", "byteLength": len(data), "stride": stride, "vertexOffset": 0, "vertexCount": offset,
        "indexOffset": len(blob), "indexCount": first_index, "indexType": "uint32" if wide else "uint16",
        "attributes": attributes, "bounds": [np.round(lower, 6).tolist(), np.round(upper, 6).tolist()],
        "lods": lods, "watertight": closed, "openParts": open_parts, "partVolume": volumes,
        "materials": [{"name": m["name"], "color": np.round(srgb_to_linear(m["color"]), 5).tolist(),
                       "roughness": m.get("roughness", .5), "metalness": m.get("metallic", 0)} for m in document["materials"]],
        "sha256": hashlib.sha256(data).hexdigest(),
    }
    result["source"] = {"scene": f"scenes/{identifier}.json", "sha256": scene_hash(document)}
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / f"{identifier}.bin").write_bytes(data)
    (out_dir / f"{identifier}.json").write_text(json.dumps(result, separators=(",", ":")) + "\n", encoding="utf-8")
    return result


def scene_hash(document):
    return hashlib.sha256(json.dumps(document, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def load_scene(identifier):
    return json.loads((SCENES / f"{identifier}.json").read_text(encoding="utf-8"))


def scene_ids():
    return sorted(p.stem for p in SCENES.glob("*.json"))


def write_manifest(out_dir):
    entries = []
    for path in sorted(out_dir.glob("*.json")):
        if path.name == "manifest.json":
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        entries.append({"id": data["id"], "kind": data["kind"], "name": data["name"],
                        "triangles": data["mesh"]["lods"][0]["triangles"], "bytes": data["mesh"]["byteLength"]})
    total = sum(p.stat().st_size for p in out_dir.iterdir() if p.is_file() and p.name != "manifest.json")
    (out_dir / "manifest.json").write_text(json.dumps({"format": FORMAT, "bytes": total, "assets": entries}, indent=1) + "\n", encoding="utf-8")
    return total


def check(identifier):
    """Rebake into a temporary folder and compare with the stored files."""
    import tempfile
    with tempfile.TemporaryDirectory() as folder:
        fresh = bake(load_scene(identifier), identifier, Path(folder))
        stored_path = BAKED / f"{identifier}.json"
        if not stored_path.exists():
            return "missing"
        stored = json.loads(stored_path.read_text(encoding="utf-8"))
        blob = (BAKED / stored["mesh"]["file"]).read_bytes()
        if hashlib.sha256(blob).hexdigest() != stored["mesh"]["sha256"]:
            return "stored binary does not match its own hash"
        if fresh["source"] != stored["source"]:
            return "scene changed since the last bake"
        return "ok" if json.loads(json.dumps(fresh)) == stored else "rebake differs"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--only", nargs="+", metavar="ID", help="bake only these scenes")
    parser.add_argument("--check", action="store_true", help="rebake in a temporary folder and compare; writes nothing")
    parser.add_argument("--out", type=Path, default=BAKED)
    args = parser.parse_args(argv)
    known = scene_ids()
    ids = args.only or known
    unknown = sorted(set(ids) - set(known))
    if unknown:
        parser.error(f"unknown scene id: {', '.join(unknown)}")
    if args.check:
        states = {i: check(i) for i in ids}
        for name, state in states.items():
            print(f"{name:14s} {state}")
        return 0 if all(s == "ok" for s in states.values()) else 1
    for identifier in ids:
        data = bake(load_scene(identifier), identifier, args.out)
        mesh = data["mesh"]
        extra = f"  volume {data['volume']:.2f} L" if data["kind"] == "board" else ""
        print(f"{identifier:14s} {mesh['lods'][0]['triangles']:6d} triangles {mesh['byteLength'] / 1024:7.1f} KB"
              f"  watertight {mesh['watertight']}{extra}")
    print(f"total {write_manifest(args.out) / 1e6:.2f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
