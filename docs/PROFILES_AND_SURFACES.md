# Profiles, curved surfaces and glass

Version 0.6 adds polygon profiles, extrusion, full revolution and circular tube
sweeps to the native geometry kernel. The same nodes work in Boolean groups,
transforms, references, arrays, construction transactions, previews and mesh
exports. A separate sampled-mesh diagnostic connects curved surfaces to named
parts, with explicit uncertainty. Studio's Build and Check tabs expose these
tools without requiring a handwritten transaction.

The three examples are complete native scenes:

| Study | Construction | What inspection explains |
| --- | --- | --- |
| [Glass vase](../examples/profile_vase.json) | A closed wall section revolved around its axis, including a solid bottom and open mouth | Polygon area/perimeter, exact local revolved volume and surface area, sampled facet normals, named glass body and trim |
| [Handle](../examples/profile_handle.json) | A circular section swept along a 25-point 3D path; an extruded mounting plate | Section radius, path length, capsule joins, part ownership and endpoint datums |
| [Bracket](../examples/profile_bracket.json) | A concave L section extruded across its width; four Boolean hole cuts | Section area, uncut extrusion volume, final sampled surfaces and mounting datums |

![Three controlled glass render states](../artifacts/profile-workflow/glass/comparison.png)

*One native vase and stripe target, with its geometry and camera held fixed.
Transmission reveals the target; increasing the index of refraction bends its
appearance. The [glass report](../artifacts/profile-workflow/glass/report.json)
records actual shader sockets reopened from the production Blender files,
render settings and image differences. The opaque render uses the bridge's
lower bounce defaults; the two transmitting renders share their bounce limits.*

## Coordinates and native format

The scene uses Z as world up. Operator coordinates are local and pass through
the node's normal transforms. A `[90, 0, 0]` rotation points local Y upward.

| Operator | Input | Result |
| --- | --- | --- |
| `extrude` | A closed polygon in local `(X, Z)` plus positive `height` | A solid centered along local Y, from `-height/2` to `+height/2` |
| `revolve` | A closed polygon in `(radius, local Y)` with nonnegative radius | A complete 360-degree revolution about local Y |
| `sweep` | A 3D `path`, positive `radius`, optional `closed` boolean | The union of constant-radius capsules along the path, with rounded joins and open-path ends |

Profiles close implicitly; a repeated final copy of the first vertex is also
accepted. Either winding is valid. Profiles must be simple: crossing,
backtracking, nonadjacent touching, repeated edges and unresolved area reject.
A polygon has no inner loop. Make holes with a separate Boolean subtraction,
or author a single wall section as in the revolved vase.

```json
{
  "version": 1,
  "bounds": [[-3, -3, -3], [3, 3, 3]],
  "profiles": {
    "angle": {"points": [[0, 0], [2, 0], [2, 0.3], [0.3, 0.3], [0.3, 2], [0, 2]]}
  },
  "root": {"type": "extrude", "profile": "angle", "height": 0.8}
}
```

A node can use an inline profile instead of a named one:

```json
{"type": "revolve", "profile": {"points": [[0.7, -1], [1, -1], [1, 1], [0.7, 1]]}}
```

This produces a hollow cylindrical wall, open at both ends. An edge that lies
entirely on the revolution axis is internal when the section contains the
axis. The distance calculation excludes that edge as a surface candidate;
otherwise a solid cylinder would incorrectly have a zero-distance line through
its center.

```json
{"type": "sweep", "path": [[-1, 0, 0], [-1, -0.3, 1], [1, -0.3, 1], [1, 0, 0]], "radius": 0.15}
```

The path is a polyline. It does not imply a fitted spline, a sharp mitered joint,
taper or a transported arbitrary cross-section. Overlapping capsules become
one solid. Their field is exact outside the union and can underestimate the
distance magnitude inside overlapping segments. A closed path adds the final
segment automatically; do not repeat the first point at the end.

## Construction and measurements

Pass these nodes to `tide_construct`'s existing `add_part` operation. As before,
the scene needs an explicit root union whose child paths remain stable. New
parts append to that union; existing parts, features and constraints keep their
identity. `duplicate_part` creates an independent subtree with a new part ID.
Inspect the revision before construction or edits.

`tide_inspect` now returns:

- `profiles.named`: points, bounds, area, perimeter and centroid for named
  polygons, plus validation limits.
- `nodes[].construction_geometry`: the operator's coordinate convention,
  profile/path measurements and field semantics.
- `material_parameters`: supported, validated values with defaults applied.
- `render_scope`: the distinction between opaque preview/diagnostics and final
  Cycles transmission.

Extrusion volume is polygon area times height. Revolved volume is
`2 × pi × profile area × radial centroid`. Surface-area measurements include
the authored polygon edges. These describe a single operator before transforms
and Boolean operations. A bracket's uncut extrusion volume is not its final
volume after hole subtraction. A nonuniform scale changes these dimensions;
the report states its local coordinate scope rather than silently treating
them as world measurements. Multi-segment sweeps report an upper bound on
volume because segment capsules can overlap.

General profile nodes currently use **declared datums** for modeling
relationships. Cylinder-end or axis features cannot be applied to a revolve
merely because it resembles a cylinder. The reported profile geometry and
sampled surface are separate evidence from the authored connection points.

## Curved-surface pixel picking

Select the mesh backend explicitly through Python, CLI, HTTP or MCP:

```bash
python -m forge_core diagnose examples/profile_handle.json \
  --backend mesh --mesh-resolution 64 --width 256 --height 192 \
  --output-prefix artifacts/local/handle
python -m forge_core pick examples/profile_handle.json \
  --frame artifacts/local/handle.diagnostics.json --pixel 132 80
```

The example pixel is from the recorded handle study camera. For another scene
or camera, select a pixel in its own saved frame; do not reuse this coordinate.

The backend extracts the **entire root field**, then intersects those triangles
with a bounded CPU hierarchy. Boolean cutters, unnamed solids and occluders
therefore participate in the visible surface. It does not render each named
part independently and accidentally reveal surfaces hidden by the rest of the
model.

A version-2 frame binds the scene revision, camera, image size, mesh resolution,
ordered mesh digest and backend. Picking recomputes that surface identity and
rejects stale or changed frames. A unique hit includes the part ID/path, world
position, ray distance, triangle ID and an outward facet normal checked against
the native field. The normal is not a smoothed shading normal or an exact
continuous-surface normal.

Named-part ownership requires complete, disjoint declarations over root
union/transform branches and a sufficient field margin from other owners.
Nearby seams and tied noncoplanar facets remain ambiguous; uncertain numeric
boundaries remain unresolved and can return unknown. Unnamed or unsupported coverage can return unknown while still
preserving the geometric occlusion. Do not turn either state into a unique
editable target. The original analytic box backend and version-1 frames remain
available and keep their separate exact scope.

Glass is treated as an opaque first geometric surface in diagnostic images.
This does **not** identify whatever appears behind glass in a refracted beauty
render. The beauty render can also use a finer mesh resolution than diagnostics;
its pixels must not be passed to a different frame as though the surfaces match.

## Glass material controls

```json
{"name": "Glass", "color": [0.83, 0.98, 0.95], "roughness": 0.065,
 "metallic": 0, "transmission": 1, "ior": 1.46}
```

| Parameter | Valid range | Default | Meaning in the Cycles bridge |
| --- | --- | --- | --- |
| `color` | Three values from 0 to 1 | `[0.76, 0.8, 0.78]` | sRGB base color converted to linear shader input |
| `roughness` | 0–1 | 0.32 | Principled surface roughness |
| `metallic` | 0–1 | 0 | Principled metallic weight; fully metallic surfaces do not behave as transmissive glass |
| `emission` | 0–100 | 0 | Emission strength using the base color |
| `transmission` | 0–1 | 0 | Principled dielectric transmission weight, not alpha opacity |
| `ior` | 1–4 | 1.5 | Index of refraction |

Known numeric fields reject booleans, strings, nonfinite and out-of-range values
at the scene boundary. Default normalization does not rewrite the source
document or change its revision. Unrecognized material extension fields remain
native data and do not reach the render bridge.

Studio exposes these values, but its fast solid preview does not trace
transmission. Use `render_cpu.py` for the final Cycles result. When transmission
is present, the bridge raises total/transmission bounce limits to 12/8 and
records the actual shader values. It does not expose volume absorption,
dispersion, subsurface scattering or a physical optical-validation model.
Closed wall thickness and correctly oriented inner faces matter: version 0.6
also repairs an older meshing defect that flipped enclosed cavity shells and
added their volume instead of subtracting it.

## Studio workflow

1. Choose Glass vase, Swept handle or Profile bracket, or start a new model.
2. In **Build**, choose extrusion, revolve or sweep. Edit point coordinates,
   drag sketch points or use their keyboard controls. Set position, rotation,
   dimensions, material and part identity, then add the named part.
3. Select an existing operator to load its sketch. Applying that sketch writes
   an inline copy on this occurrence, preserving shared profile definitions.
4. In **Check**, add features and relationships, review measured results and
   explicitly apply a guarded repair candidate when appropriate.
5. Choose **Surface · part IDs**, normals, depth or certainty to generate a
   mesh diagnostic. Click a unique surface to select its named part. Changing
   the scene or camera invalidates the saved pick frame.
6. Save native JSON, export a mesh, or run the offline CPU render.

Undo covers construction, sketch edits and repairs. Invalid or stale async
responses cannot overwrite a newer scene. See the [Studio guide](../STUDIO.md)
for controls and the distinction between DOM checks and live layout review.

## Evidence and reproduction

```bash
python scripts/build_profile_studies.py --render
python scripts/inspect_profile_studies.py
python scripts/check_glass_transmission.py
python scripts/check_mesh_diagnostic_parity.py --help
python scripts/check_camera_parity.py --output artifacts/local/camera-parity.json
```

The [study report](../artifacts/profile-workflow/studies.json) retains the
construction inputs, before/after scenes, failed measurements, guarded repairs,
operator measurements and render metadata. All nine declared checks pass after
three measured translations, with unrelated geometry and intent preserved.
The [pixel replays](../artifacts/profile-workflow/pixel-repairs.json) reproduce
those final scenes after selecting each offending part through a saved mesh
frame; all three old frames then reject. These are deterministic exercises,
not a new agent success-rate benchmark.

The [independent mesh comparison](../artifacts/profile-workflow/mesh-parity.json)
uses Blender's triangle hierarchy on the same extracted surface. It verifies
intersection behavior, not equality between a sampled mesh and an ideal solid.
Analytic primitive/profile tests and cavity-winding tests address other parts
of that distinction. Finite sampling can still miss thin features between grid
points; choosing a finer resolution is not a universal error certificate.

Limits include 256 vertices per profile, 128 named profiles, 4,096 vertices
across the named-profile table and 128 sweep path points. Profile edges and
path segments count toward the compiler's 4,096 work limit. Mesh diagnostics
allow 16–128 longest-axis grid points, at most 200,000 triangles and additional
grid, traversal and ownership budgets. Larger scenes can hit a budget before
their selected resolution; the software reports that failure explicitly.
