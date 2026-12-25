# Tide Forge local studio

Run `python serve.py` from this directory and open **http://127.0.0.1:8040**.
Use `python serve.py --port 8041` to choose a different local port.

The Studio runs geometry and rendering on the CPU. Its solid preview is a PNG
from the native ray marcher. Its surface views use a sampled native triangle
mesh. Neither mode needs WebGL or a GPU. A separate Blender Cycles command
produces the final image, including glass refraction.

The seven starting points include the original four studies plus a hollow
revolved vase, a swept handle, and a bracket made from an extruded section and
Boolean bolt holes. Select a starting point, or use **New model** to build your
own first named part. Undo returns to the previous scene.

## Build named geometry

Open **Build** to create an extrusion, full revolve, circular-section sweep,
box, rounded box, sphere, cylinder or torus. Give the part a unique ID, choose a
material, and set its position and rotation. New geometry uses the root union's
local coordinates. Named duplication takes a displacement in world coordinates.

For a profile or path, the panel provides both a visual sketch and coordinate
rows:

- Drag a point in the sketch, or type its coordinates below it.
- Focus a point and use arrow keys to move it by 0.05 units; Shift changes the
  step to 0.5 units. The numbered row button selects the same point.
- **+ Point** inserts a midpoint after the selected point, or extends the last
  point of an open sweep. **Remove point** respects the minimum point count.
- **Fit** fits the sketch to its points. **Reset** restores the construction's
  example section or path.

An **extrusion** closes a polygon in local X/Z and extrudes it through the given
depth, centered on local Y. A **revolve** closes a polygon in radius/Y and makes
a full turn around local Y. Radii must be nonnegative. The starting revolve
section includes an inner wall and a bottom, so it produces a hollow vase
rather than a solid outline. Polygons use straight edges and may not cross
themselves; they support 3–256 points and do not support holes in one profile.
Use a Boolean difference for a separate cutout.

A **sweep** moves a constant circular section along a 3D polyline. The sketch
shows its X/Z projection; each coordinate row also exposes Y. Ends and joins
are rounded. Open paths need 2–128 points; a closed loop needs at least three
and must not repeat its first point at the end. This is a round-section path
tool, not an arbitrary-section or spline sweep.

The scene uses Z up. Cylinders, tori and revolves use local Y as their axis;
the Build form starts those shapes at 90 degrees about X to stand them upright.
The axis labels stay local so the section and transform remain distinct.

**Add named part** sends a construction transaction with a freshly inspected
revision. It appends to an existing root union, preserving every existing part
path. A root that is itself a named physical part cannot receive additions.
For other scene structures, **Start new model** creates a one-child root union
using the current form; it does not regroup the existing scene or change its
references. The previous model remains in undo history.

**Duplicate a named part** creates a new identity and preserves the source's
placement and inherited material before applying the requested world
translation. Connections are not copied. All construction forms use the
returned scene only after success. A rejected transaction leaves the applied
scene and undo history unchanged. Late replies cannot replace a newer scene
or an unapplied JSON draft.

Select an extrusion, revolve or sweep in **Inspect**, then choose **Edit profile
visually** or **Edit path visually** to load it into Build. **Apply sketch to
selected node** submits a revision-guarded edit. Named profile definitions load
as a copy; applying the sketch writes an inline profile on that selected node.
It does not change other users of the shared profile. Position, rotation and
material still have their own inspector controls.

Bounds define the visible and exported volume. **Expand bounds around named
parts** reads finite world bounds from inspection and expands the current
working bounds; it never shrinks them. Unnamed geometry may require a separate
bounds edit in JSON. New models receive bounds fitted to their first part.

## Declare and review connections

Open **Check** to add a construction feature on a named part: a cylinder end or
axis, box face, sphere center, or an authored local datum. A declared datum can
include an axis or normal direction. It follows the part's transform; it does
not automatically follow a change to an internal dimension.

Add a relationship between two different feature IDs: coincident points,
distance, direction alignment, common axis or equal circular radius. Enter the
length or angle limits explicitly. Features and relationships append through
the same guarded construction API. The optional **Require all declared checks
to pass** gate applies to new additions and profile edits; leave it off while
building a model whose placement is still unfinished.

**Review declared checks** shows the combined pass/fail/unknown counts,
measured findings, resolved features, coverage gaps and review limits. A model
without declared relationships stays **unconstrained**. Unknown is not pass.
A matching datum or axis does not prove solid contact, bore clearance, support,
strength or a complete design.

When measured feedback supplies a translation candidate, the panel displays
its displacement, scope and full transaction. **Apply guarded repair** submits
the candidate's original revision and requires every declared relationship to
pass. A conflicting or stale repair rejects atomically. A successful repair
can be undone and triggers a fresh feedback review. No repair deletes parts,
changes declared intent or loosens tolerances.

## Inspect curved surfaces

Use the viewport selector to switch between **Solid preview** and four surface
views: **part IDs**, **normals**, **depth**, and **certainty**. Surface views use
a 256×192 image and a selectable mesh resolution of 32, 48, 64, 96 or 128 grid
samples along the longest dimension. Shorter axes scale with the scene bounds.
The preview label reports the chosen resolution; it is not an accuracy claim.

Click an interior surface pixel to select its registered named part. Studio
passes the saved frame unchanged with the original image pixel coordinates,
including when the image is scaled or letterboxed. It does not read a palette
color to infer an ID. A scene, camera, channel or mesh-resolution change
invalidates the frame immediately until the matching image finishes.

The inspector reports the last selected world point, geometric normal, ray
depth and triangle index. These values describe the sampled surface. The
certainty colors are green for a unique hit, pink for an ambiguous boundary,
and amber for unknown attribution. An ambiguous or unknown pixel keeps the
existing selection. Unnamed foreground geometry remains an occluder instead
of allowing a click through to a named part behind it.

Depth is bright near the camera and dark farther away. Normal-view RGB maps
world X/Y/Z from −1 to +1 into the display range. Those 8-bit images are visual
aids; the picking response carries numeric measurements. The backend has
triangle and ray-work limits and can reject an expensive request. Reduce its
resolution or inspect a simpler model in that case.

Surface inspection finds the first geometric surface, including glass. It does
not follow a refracted ray, certify fabrication tolerances, or prove that thin
features survived sampling. Use multiple views, suitable resolution and the
native geometric checks for the question being asked.

## Materials and ordinary editing

**Inspect** edits the selected node's position, dimensions, rotation and material
assignment. Shared material controls expose color, metallic, roughness, glass
transmission, index of refraction and emission strength. Changing one shared
material affects all nodes that use it. An ancestor can override a node’s local
material; Inspect identifies that override and links to its node. Transmission ranges from 0 to 1; IOR ranges from 1 to 4 and
defaults to 1.5. Emission strength ranges from 0 to 100 and defaults to 0.

**The solid preview stays opaque.** It uses the material color with fixed
surface shading and an ambient-occlusion approximation. Roughness, metallic,
emission, transmission and IOR take effect in the Cycles final render.
Cycles uses the material's transmission and IOR for dielectric surface
refraction. The current material model does not add volume absorption or
spectral dispersion.

The legacy scene-tree controls still add primitives, duplicate/remove nodes and
change Boolean kinds in scenes without declared metadata. In scenes containing
assembly, modeling or access metadata, these structural actions refuse with an
explanation because a local sibling edit could rebind existing part paths. Use
**Build** for named additions. Scalar editing, materials, explicit JSON
authoring and undo remain available.

Other controls:

- Drag the viewport to orbit; use the mouse wheel to zoom. A drag does not pick.
- Choose Front, 3/4 or reset for a fixed perspective view.
- Edit the complete scene under **JSON**, then choose **Apply changes**.
- **Save JSON** downloads the applied source; **Open** validates and loads a file.
- **Export mesh** samples the field on the CPU and downloads an OBJ mesh.
- **Render preview** uses 320×240 pixels; **Refine view** uses 640×480 pixels.
- Ctrl/Cmd+Enter applies JSON; Ctrl/Cmd+S saves the current applied scene.
- Tab reaches controls; left/right arrows, Home and End switch tool tabs when
  a tab has focus.

For a final Cycles image:

```bash
python render_cpu.py examples/profile_vase.json --output renders/vase.png \
  --width 960 --samples 96 --blender /path/to/blender
```

Use `--save-blend renders/vase.blend` to retain the Blender scene. The separate
renderer takes longer. If Blender has no supported denoiser, the bridge saves
the raw sampled render and records that choice in metadata.

## Local service

The server binds only to `127.0.0.1`. It checks Host and Origin, serves a fixed
allowlist of static files, caps JSON bodies at 512 KB, validates finite bounds
and limits expanded scene trees. Export files live in controlled temporary
directories. It has no endpoint for reading or writing arbitrary local paths.
Preview and mesh work are serialized to avoid competing CPU jobs. Do not
expose this development server through a public reverse proxy.

Routes: GET `/api/health`, GET `/api/presets`, POST `/api/validate`,
POST `/api/render` (PNG), and POST `/api/export` (OBJ). POST requests use JSON
with a `scene` property. Render also accepts `camera: {yaw,pitch,zoom}`,
`width`, `height` and `refined`; export accepts a `resolution` from 24 to 160.

The agent service also exposes GET `/api/tools` and POST `/api/inspect`,
`/api/analyze`, `/api/probe`, `/api/edit`, `/api/construct`, `/api/feedback`,
`/api/diagnostics` and `/api/pick`. The PNG renderer accepts explicit world
cameras and `{view: "front"|"right"|"top"|"iso"}`. Studio surface requests use
`backend: "mesh"` and `mesh_resolution`; the returned frame binds revision,
resolved camera, image size, mesh settings and the generated mesh hash.
See [the agent contract](docs/AGENT_TOOLS.md) and
[construction feedback](docs/MODELING_FEEDBACK.md) for the full API.

## Frontend checks

```bash
npm ci --ignore-scripts
npm run test:studio
```

These tests execute the editor JavaScript in **jsdom**, with fixture API
responses and stubbed canvas/image decoding. They check real UI event handling,
request payloads, revision guards, undo, atomic failure, stale replies, profile
editing, feedback, picking and material validation. Responsive assertions check
CSS rules only. They do not launch a browser, establish visual layout quality,
or replace browser end-to-end tests. Python HTTP tests exercise the actual
backend: `python -m unittest discover -s tests -v`.
