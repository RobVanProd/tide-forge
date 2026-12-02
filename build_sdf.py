#!/usr/bin/env python3
"""Build the Tide Engine's cutaway nautilus using an original implicit CSG field.

No MagicaCSG code or assets are used. The envelope is the union of ellipsoids
swept along a logarithmic spiral. Its field has correct inside/outside signs;
it is an ellipsoid-distance approximation, not a globally exact SDF.

Usage: python build_sdf.py --spacing .045 --output geometry
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import time

import numpy as np
from skimage.measure import marching_cubes


PARAMS = dict(center=[0.0, 0.0, 8.4], theta_outer=-0.45,
              theta_inner=-0.45 - 4 * math.pi, radius_outer=5.9,
              growth=0.145, outer_radius_scale=0.45,
              outer_radius_offset=0.13, inner_radius_scale=0.35,
              inner_radius_offset=0.10, depth_offset=0.75,
              depth_scale=0.22, depth_wall=0.23,
              cut_y_offset=-0.12, cut_y_x_slope=0.045)


def radius(theta):
    return PARAMS['radius_outer'] * np.exp(
        PARAMS['growth'] * (theta - PARAMS['theta_outer']))


def section(theta):
    r = radius(np.asarray(theta))
    return dict(theta=float(theta), radius=float(r),
                center=[float(r * np.cos(theta)), 0.0,
                        float(PARAMS['center'][2] + r * np.sin(theta))],
                outer_cross_radius=float(.45*r+.13),
                inner_cross_radius=float(.35*r+.10),
                outer_depth=float(.75+.22*r),
                inner_depth=float(.75+.22*r-.23))


def minimum_envelope(rho, phi, y2, inner=False):
    """Minimize ellipsoid implicit value over three angular branches.

    The spiral spans two turns. Each ray from the spiral center can have
    three candidate branches including end caps. Safeguarded Newton steps
    find each nearby minimum; explicit end-cap evaluations close the sweep.
    Arrays broadcast over an XZ plane and a short slab in Y.
    """
    p = PARAMS
    growth = p['growth']
    lo, hi = p['theta_inner'], p['theta_outer']
    scale = p['inner_radius_scale'] if inner else p['outer_radius_scale']
    offset = p['inner_radius_offset'] if inner else p['outer_radius_offset']
    h_offset = p['depth_offset'] - (p['depth_wall'] if inner else 0)
    shape = np.broadcast_shapes(rho.shape, y2.shape)
    result = np.full(shape, np.inf, np.float32)

    def values(theta, derivatives=False):
        r = radius(theta)
        a = scale*r + offset
        h = p['depth_scale']*r + h_offset
        delta = phi-theta
        cs, sn = np.cos(delta), np.sin(delta)
        q = np.maximum(rho*rho+r*r-2*rho*r*cs, 0)
        a2, h2 = a*a, h*h
        value = q/a2 + y2/h2 - 1
        if not derivatives:
            return value, np.minimum(a, h)
        rp = growth*r
        ap = scale*rp
        hp = p['depth_scale']*rp
        app, hpp = growth*ap, growth*hp
        qp = 2*growth*r*r-2*rho*r*(growth*cs+sn)
        qpp = 4*growth*growth*r*r - 2*rho*r*(
            (growth*growth-1)*cs + 2*growth*sn)
        first = qp/a2 - 2*q*ap/(a2*a) - 2*y2*hp/(h2*h)
        second = (qpp/a2 - 4*qp*ap/(a2*a) - 2*q*app/(a2*a)
                  + 6*q*ap*ap/(a2*a2) - 2*y2*hpp/(h2*h)
                  + 6*y2*hp*hp/(h2*h2))
        return value, first, second

    # Each branch starts on the polar ray. An endpoint also supplies the
    # rounded terminal chamber, even when no branch enters its angle range.
    for turn in (-2, -1, 0):
        theta = np.broadcast_to(np.clip(phi + turn*2*math.pi, lo, hi),
                                shape).copy()
        best_g = np.full(shape, np.inf, np.float32)
        best_theta = theta.copy()
        for _ in range(9):
            g, first, second = values(theta, derivatives=True)
            improved = g < best_g
            best_g = np.minimum(best_g, g)
            np.copyto(best_theta, theta, where=improved)
            step = np.where(second > 1.e-5,
                            first / np.maximum(second, 1.e-5),
                            np.sign(first)*0.16)
            theta = np.clip(theta - np.clip(step, -.22, .22), lo, hi)
        g, size = values(best_theta)
        # The positive scale preserves the union's level set while giving
        # marching cubes a roughly metric field near the zero surface.
        result = np.minimum(result, g*size*.5)
    for endpoint in (lo, hi):
        g, size = values(np.float32(endpoint))
        result = np.minimum(result, g*size*.5)
    return result


def mesh_field(field, spacing, origin, path):
    vertices, faces, normals, _ = marching_cubes(
        field, 0.0, spacing=(spacing, spacing, spacing),
        gradient_direction='ascent', allow_degenerate=False)
    vertices += np.asarray(origin, np.float32)
    # Explicit positive-volume check protects the renderer from inverted
    # winding, independent of library convention changes.
    v0, v1, v2 = (vertices[faces[:, i]].astype(np.float64) for i in range(3))
    volume = float(np.einsum('ij,ij->i',v0,np.cross(v1,v2)).sum()/6)
    if volume < 0:
        faces = faces[:, ::-1]
        volume = -volume
    np.savez_compressed(path, vertices=vertices.astype(np.float32),
                        faces=faces.astype(np.int32))
    return dict(file=str(path.name), vertices=len(vertices),
                triangles=len(faces), signed_volume=volume,
                bounds=[vertices.min(axis=0).tolist(),
                        vertices.max(axis=0).tolist()])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--spacing', type=float, default=.045,
                        help='Uniform field cell width in scene units.')
    parser.add_argument('--output', type=Path, default=Path(__file__).parent/'geometry')
    parser.add_argument('--slab', type=int, default=4,
                        help='Y slices evaluated together; limits peak memory.')
    args = parser.parse_args()
    if not .015 <= args.spacing <= .25:
        parser.error('spacing must be between .015 and .25')
    args.output.mkdir(parents=True, exist_ok=True)
    start = time.time()
    ts = np.linspace(PARAMS['theta_inner'], PARAMS['theta_outer'], 4096)
    rs = radius(ts)
    cross = .45*rs+.13
    cx, cz = rs*np.cos(ts), PARAMS['center'][2]+rs*np.sin(ts)
    margin = args.spacing*3
    # Only the retained back half is sampled. Some front margin is needed
    # for the slightly proud metal cut-rim cap.
    xmin, xmax = float(np.min(cx-cross)-margin), float(np.max(cx+cross)+margin)
    zmin, zmax = float(np.min(cz-cross)-margin), float(np.max(cz+cross)+margin)
    ymin = float(PARAMS['cut_y_offset'] + PARAMS['cut_y_x_slope']*xmin-.08-margin)
    ymax = float(np.max(.75+.22*rs)+margin)
    origin = [math.floor(v/args.spacing)*args.spacing for v in (xmin,ymin,zmin)]
    xs, ys, zs = [np.arange(a, b+args.spacing, args.spacing, dtype=np.float32)
                  for a,b in zip(origin,(xmax,ymax,zmax))]
    shape = (len(xs),len(ys),len(zs))
    # Two complete scalar fields are retained; derivatives exist only for
    # a four-slice slab. At default settings total memory stays well below
    # 1 GB rather than allocating a point cloud for every candidate.
    field = np.empty(shape,np.float32)
    rim_field = np.empty(shape,np.float32)
    xx, zz = np.meshgrid(xs,zs-PARAMS['center'][2],indexing='ij')
    rho = np.hypot(xx,zz)[:,None,:]
    phi = np.arctan2(zz,xx)[:,None,:]
    cut = (PARAMS['cut_y_offset']+PARAMS['cut_y_x_slope']*xx)[:,None,:]
    print(json.dumps(dict(stage='sampling', shape=shape, spacing=args.spacing,
                          scalar_fields_mb=field.nbytes*2/1e6)),flush=True)
    for i in range(0,len(ys),args.slab):
        j = min(i+args.slab,len(ys))
        yy = ys[None,i:j,None]
        outer = minimum_envelope(rho,phi,yy*yy,False)
        cavity = minimum_envelope(rho,phi,yy*yy,True)
        body = np.maximum(outer,-cavity)
        field[:,i:j,:] = np.maximum(body,cut-yy)
        # Metal cladding stands 0.020 ahead of the main shell's cut face.
        # The thickness lies mostly inside the stone, avoiding a thin gap.
        rim_field[:,i:j,:] = np.maximum(body,
                                       np.maximum(cut-.020-yy,yy-(cut+.060)))
        print(f'Y slab {j}/{len(ys)} ({time.time()-start:.1f}s)',flush=True)
    shell = mesh_field(field,args.spacing,origin,args.output/'nautilus_shell.npz')
    # A rim thinner than one cell can disappear at an arbitrary grid phase.
    # Sampling thickness .080 gives at least one crossing at default spacing.
    rim = mesh_field(rim_field,args.spacing,origin,args.output/'nautilus_cut_rim.npz')
    metadata = dict(description='Original implicit CSG cutaway nautilus shell',
        field_type='Union of swept ellipsoid implicit approximations; not an exact global SDF',
        orientation='Z up; front camera on negative Y; shell retains Y >= -.12+.045*X',
        parameters=PARAMS, spacing=args.spacing, grid_shape=shape,
        grid_origin=origin, meshes=[shell,rim], elapsed_seconds=time.time()-start,
        spiral_sections=[section(t) for t in np.linspace(PARAMS['theta_inner'],
                                                         PARAMS['theta_outer'],193)])
    (args.output/'nautilus_metadata.json').write_text(json.dumps(metadata,indent=2)+'\n')
    print(json.dumps(dict(stage='done',meshes=[shell,rim],
                          elapsed_seconds=metadata['elapsed_seconds'])),flush=True)


if __name__ == '__main__':
    main()
