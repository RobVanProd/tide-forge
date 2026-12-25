# Tide Forge: implemented features and engineering roadmap

Tide Forge is an original, early CPU solid modeler. It has an editable scene
graph, polygon construction tools, a local browser editor, CPU field previews,
analytic box and sampled curved-surface pixel picking, mesh export, and a bridge
to Blender Cycles for offline CPU path tracing and glass transmission.
It does not reproduce the full
MagicaCSG beta feature set.

The comparison below uses the feature names on the [official MagicaCSG
page](https://ephtracy.github.io/index.html?page=magicacsg), also available in its
[website source](https://github.com/ephtracy/ephtracy.github.io/blob/master/magicacsg.html).
Those names indicate the target capability, not an assertion that the programs
use the same algorithms or file formats. MagicaCSG's public website/distribution
repository does not provide its modeling/rendering engine source.

## What runs now

- **Profile construction and curved inspection:** validated simple polygons,
  centered extrusions, full 360-degree revolves and constant-radius circular
  sweeps along 3D polylines. Inspection reports local profile/path measurements.
  A whole-root sampled mesh backend exposes part IDs, facet normals, depth and
  version-2 pixel frames with mesh identity. See the [vase, handle and bracket
  workflow](PROFILES_AND_SURFACES.md). Numeric and ownership ties stay unresolved.
- **Construction and modeling feedback:** append named primitives or complete
  Boolean subtrees while preserving existing part identity; measure derived
  cylinder ends/axes, box faces, sphere centers and explicitly declared datums.
  Coincidence, distance, alignment, coaxiality and equal circular radii feed the
  same guarded edit gate as spatial/access checks. Feedback offers unaccepted
  translation candidates with measured scope. See [the modeling contract and
  varied exercises](MODELING_FEEDBACK.md). Datum agreement does not prove fit,
  contact or general collision freedom.
- **Agent control:** native part inspection, explicit non-overlap/clearance/contact
  constraints, measured world-space evidence, revision-guarded atomic edits,
  shared orthographic/perspective cameras, and Python/CLI/HTTP/MCP interfaces.
  Exact axis-aligned box proofs coexist with conservative sampled checks that
  can remain unknown. See [the tool contract](AGENT_TOOLS.md) and
  [verification](AGENT_VERIFICATION.md). Explicit access routes add exact box
  foot support, rise/going, continuous strip coverage and swept clearance.
- **Visual diagnostics:** part IDs, world-ray depth, geometric normals, evidence
  status and component mappings for fully declared box assemblies, including
  supported transforms, references and arrays. Revision-bound pixel picking
  connects a visible surface to its editable part. Tied boundaries remain
  ambiguous; unsupported or unnamed geometry makes coverage unknown. Python,
  CLI, HTTP and MCP interfaces are implemented. Two actual-Blender triangle
  comparisons match their tested resolved-ray subsets while retaining all
  boundary ambiguity; see [scope and recorded evidence](VISUAL_DIAGNOSTICS.md).
- **Showcase access:** 200 native, editable service-access parts feed an exact
  Blender box adapter. A separate saved-scene audit checks actual mesh parity
  and the complete render-visible context, with matched CPU renders. See
  [showcase verification](SHOWCASE_ACCESS.md). Physical intent remains explicit.
- **Local editor:** a scene tree, parameter inspector, JSON editing, undo,
  primitive creation/duplication, project-file opening/saving, camera controls,
  seven starting scenes, and OBJ export. Build/Check tabs add named construction,
  profile/path sketch editing, intent forms, measured feedback and explicit
  guarded repairs. Curved diagnostic viewport modes support click-to-select.
  Local structural controls refuse scenes
  with assembly/modeling/access metadata to protect part identity; use the
  construction interface to append parts to those scenes.
- **CPU preview:** NumPy evaluates signed fields and marches rays. Local shading,
  approximate ambient occlusion and specular highlights make geometry readable.
  It is not a path tracer and does not simulate bounced light.
- **Geometry kernel:** sphere, box, rounded box, cylinder, capped cone/frustum,
  torus, ellipsoid and plane; polygon extrusion/revolution and circular polyline
  sweeps; union, intersection, difference and smooth union;
  translation, rotation and positive scale; nested grid arrays and named graph
  references.
- **CPU export:** marching cubes converts a sampled field to triangles. The CLI
  exports OBJ, STL, PLY and GLB. PLY/GLB retain sampled vertex colors; STL cannot
  store these materials, and OBJ vertex-color support depends on the reader.
- **Offline rendering:** `render_cpu.py` meshes a native JSON scene and uses
  Blender Cycles on the CPU. Bounded, conforming subdivision refines sampled
  material boundaries on the existing triangle surface; each resulting face
  receives the original field's material at its centroid. The bridge preserves
  the original smooth normals through midpoint interpolation. This reduces
  material aliasing without changing the native model or repairing geometric
  sampling errors. Metallic, roughness, emission, dielectric transmission and
  index of refraction are validated in the material JSON and exposed in Studio.
  The fast preview remains opaque; volume absorption and dispersion are absent.
  Color triples use sRGB, matching the
  editor's color picker; the Cycles bridge converts them to linear light.
  CPU OpenImageDenoise runs when the chosen
  Blender build includes it; otherwise the bridge records a clean fallback to
  an undenoised render.

The Tide Engine showcase uses additional bespoke geometry and Blender scene
construction. Its elaborate shell and machinery are not proof that every part
is already editable through the general-purpose version-1 JSON kernel. The
generic pressure-vessel scene demonstrates the complete native JSON → CPU mesh
→ CPU Cycles path.

## Feature-by-feature comparison

| MagicaCSG feature | Current Tide Forge status | Exact scope and remaining work |
| --- | --- | --- |
| Personal licence / downloads | Separate project | Original source is published for review and development; no license has been selected for this initial release. No MagicaCSG executable, paid assets or engine code is included. |
| Interactive SDF based path tracer | **Not implemented** | The local viewport is a CPU ray-marched shaded preview. High-quality path tracing uses a separate Blender Cycles process after mesh extraction; it is not direct SDF path tracing. |
| Scene editor and instancing | **Partial** | Tree/inspector/JSON editing and named references work. References compile and evaluate copies of their graph. They are not accelerated renderer instances with a shared spatial structure. |
| Independent volume resolution | **Not implemented** | Each export has one grid resolution, measured along the longest bounds dimension. Other dimensions preserve approximately cubic voxel spacing. There are no independently cached per-object volumes. |
| SDF trim | **Basic alternative only** | Planes and Boolean intersections/differences can cut solids. There is no dedicated trim tool or editable trim-surface system. |
| Nested group array transform | **Partial** | Finite XYZ grid arrays can contain groups and other arrays, with transforms at each node. Rotational arrays, curve-driven distribution and arbitrary array-transform chains are not present. |
| Multiple projects | **File workflow only** | JSON files can be opened and saved. The editor holds one active scene; it has no project tabs, asset manager or dependency-aware multi-project workspace. |
| Mesh SDF | **Not implemented** | Mesh export does not imply mesh-to-field import. No robust sign classification or distance sampling from triangle meshes exists yet. |
| Helix SDF | **Not implemented** | No native helix node. Bespoke showcase curves do not count as an implementation of this feature. |
| Sweep SDF | **Circular polyline sweep** | Constant-radius capsule union along a finite 3D path, with rounded ends and joins. Arbitrary sections, spline paths, framing and taper remain future work. |
| Glyphs SDF | **Not implemented** | No font-outline import, shaping, extrusion or glyph-distance kernel. |
| SVG SDF | **Not implemented** | No SVG importer or vector-path fill/Boolean engine. |
| Instanced CSG SDF | **References only** | Named CSG references can be reused semantically. Their evaluations are expanded; no shared-volume instancing or automatic acceleration is claimed. |
| Circle family SDF | **Limited primitives** | Sphere, cylinder and torus cover some round forms. There is no general circle-family construction system. |
| Variable fillet polygon/polyline | **Not implemented** | Rounded boxes and smooth union are available. They do not provide independent corner radii or robust polygon/polyline fillets. |
| Variable fillet high-quality Bezier | **Not implemented** | No Bezier-distance solver or variable-radius Bezier sweep. |
| High-quality ellipsoid | **Exact surface, bounded field** | The ellipsoid's zero surface is correct. The field scales a normalized sphere by the smallest radius, yielding a conservative distance bound rather than the exact Euclidean distance. This can require more ray steps for elongated shapes. |
| Subgroup Boolean | **Implemented** | Arbitrarily nested union, intersection, difference and smooth-union groups, within explicit depth/work limits. |
| 2D subgroup SDF | **Simple polygon profiles** | Validated polygon distance fields and centered extrusion work. Polygon holes use 3D Boolean cuts; 2D subgroup Booleans and imported curves are absent. |
| Advanced revolve/array transform | **Full profile revolution / grid arrays** | A simple radius/Y polygon revolves 360 degrees around local Y. Partial-angle revolves and advanced array transforms remain future work. |
| Advanced mirror transform | **Not implemented** | Scales must be positive. General reflections are not equivalent to rotations and are not supported in this release. |
| Groove/chamfer/avoid blend | **Basic Boolean/smooth blend only** | Subtraction can form a groove, and smooth union blends fields. There are no dedicated chamfer, groove-profile or avoid-blend operators. |
| Advanced cone mode | **Basic capped cone/frustum** | A circular cone or frustum with independent end radii and height has an exact distance field. Specialized cone profiles and advanced editing modes are absent. |
| Dual materials | **Material selection only** | Per-node material IDs, group overrides and a subtraction cut material work. A surface receives one selected material; there is no continuous dual-material blending or layered scattering model. |
| Scattering materials | **Surface transmission only** | Native color, roughness, metallic, emission, dielectric transmission and IOR reach Cycles. Subsurface, absorption and participating-medium scattering are not exposed. |
| Mesh export | **Implemented, sampled** | CPU marching cubes and OBJ/STL/PLY/GLB export. Resolution controls geometric approximation; sharp edges and thin structures can soften or disappear. Export rejects surfaces touching the supplied bounds by default. |

## Distance fields: the precision distinction

A signed distance field returns the nearest surface distance, with a negative
sign inside the solid. A signed implicit field need only have the correct sign
and zero surface. Tide Forge deliberately distinguishes them:

1. Its sphere, box, rounded box, cylinder, ordinary ring torus, plane and capped
   cone/frustum use exact primitive distance formulas. Simple polygon extrusion
   and full revolution also use exact local distances to their authored surfaces.
2. Rigid transforms and uniform scaling preserve distance semantics.
3. Nonuniform scaling uses the smallest scale factor to give a conservative
   bound. Ellipsoids use the same principle.
4. Boolean combinations preserve the intended solid and surface, but their
   values need not equal the exact nearest-boundary distance everywhere inside
   the composite shape. Smooth union changes the surface as intended and is
   not a geometric fillet of prescribed radius.
5. Marching cubes samples these fields at finite resolution. Its triangle mesh
   is an approximation even when the underlying primitive distance is exact.

The renderer must use conservative stepping and handle unhit rays honestly.
“It looked correct in one picture” is insufficient evidence for a distance
kernel. Numerical tests, contact points, tangencies, extreme aspect ratios and
export topology matter.

Public background for these techniques includes Inigo Quilez's
[Rendering Worlds with Two Triangles](https://iquilezles.org/articles/nvscene2008/rwwtt.pdf)
and [distance-function reference](https://iquilezles.org/articles/distfunctions/).
The former explains lower-bound ray marching and inverse-transforming instance
queries. These are references for general methods, not a claim of a MagicaCSG
port or shared implementation.

## Agent-first next milestone

The control loop operates the original showcase's stairs, catwalks and rail
openings through native metadata. Access proofs cover horizontal box supports
and transformed box obstacles; the surrounding Blender scene has an explicit
evaluated-mesh gate. Part/depth/normal diagnostics and saved-frame pixel picking
now connect supported visible surfaces to the same IDs an agent can edit.
Their exact scope is the complete declared box assembly; unsupported scene
coverage cannot produce an apparently verified hit or background pixel.

Version 0.5 adds general feature relationships and append-only construction,
with 12 varied scripted repair cases and a new native desk telescope. A separate
evaluated-triangle audit repairs and checks turbine seating and full-rotation
casing clearance. These are additional scoped tools; exact pixel picking still
does not cover arbitrary curves.

Version 0.6 adds sampled curved picking, polygon extrusion/revolution, circular
polyline sweeps, glass transmission and Build/Check interface controls. It also
fixes enclosed-cavity mesh orientation. Three native studies exercise construction,
measured repair, pixel selection and rendering together.

Next, add spline and arbitrary-section paths, partial revolves, collision/witness
overlays and load-path checks. Scene lighting controls and render jobs
should use the same revision/camera provenance. The current analytical tests
establish only their declared geometric relationships; they do not establish
that a scene is physically plausible.

## Roadmap ordered by engineering risk

### Phase 1 — Make the small editor dependable

Improve graph editing, preserve transforms when reorganizing nodes, keep basic
editing reachable on narrow screens, expose bounds clearly, and keep loading,
undo and export behavior consistent. Add selection, a fitted camera and better
error locations before introducing many new operators.

**Acceptance gate:** saved scenes reopen with the same geometry/materials;
deleting or regrouping a node cannot silently change unrelated transforms;
invalid edits remain recoverable; the shipped scenes export closed meshes when
their geometry should be closed.

**Main risk:** interface state can diverge from the graph that actually rendered.
The scene graph must remain the authoritative model.

### Phase 2 — Bound evaluation cost

Add conservative per-node bounds, empty-space skipping, compiled-expression
reuse and a clear cancellation/job model. Explore shared grids or sparse bricks
for expensive subtrees. Measure these changes on deep Boolean trees and nested
arrays, not only single primitives. A later GPU backend can use the same scene
semantics, but CPU correctness remains the reference.

**Acceptance gate:** acceleration never skips a surface found by the reference
evaluator; edits invalidate the correct caches; cancellations leave no stale
result presented as the current scene; memory budgets are predictable.

**Main risk:** a fast, nonconservative distance estimate creates holes and missed
surfaces. Performance must not come from silently changing geometry.

### Phase 3 — Curves, 2D profiles and controlled sweeps

Build a 2D path kernel first: lines, circular arcs, quadratic/cubic Beziers,
closed-region fill rules, offsets and robust corner handling. Use it for glyphs
and SVG, then extrusion/revolve. Add helix and curve sweeps with defined frames,
caps, taper and self-intersection behavior. Begin with explicitly bounded
approximations where exact distance is impractical.

**Acceptance gate:** closest-point error is measured against an independent
reference; degenerate curves and tangent joins are handled; tessellation/field
error budgets are visible; rotations and scale do not alter intended topology.

**Main risk:** a “Bezier sweep” label hides several hard problems: finding all
closest-point candidates, orienting the cross-section continuously, and
handling variable radius and self-overlap.

### Phase 4 — Mesh-to-field and production export

Introduce a triangle acceleration structure, unsigned-distance queries, and a
documented inside/outside rule. Handle open/nonmanifold imports explicitly.
Then add adaptive field sampling, sharper-feature extraction and better
material-boundary export.

**Acceptance gate:** sign classification and distance errors are quantified on
closed, open and self-intersecting inputs; thin structures have a stated
minimum supported size; multi-material export survives a round trip through a
second application.

**Main risk:** arbitrary meshes do not always define an unambiguous solid. A
robust importer must describe its assumptions instead of inventing an inside.

### Phase 5 — Materials and rendering depth

Extend the native material schema and the Cycles bridge with documented
parameters, stable texture coordinates and scattering. Only then assess a
native direct-field path tracer if it would improve workflow or fidelity over
the existing mesh/Cycles route.

**Acceptance gate:** material behavior matches reference scenes; lights and
sampling are reproducible; render metadata identifies the actual backend and
device; preview and final rendering differences are clear.

**Main risk:** interactive path tracing combines kernel speed, physically based
light transport, sampling, denoising and editor responsiveness. It is a separate
renderer project, not a small extension to a shaded ray marcher.

These are scope and verification stages, not calendar promises. The next useful
milestone is a reliable small tool people can build with, followed by measured
extensions to its geometry kernel.
