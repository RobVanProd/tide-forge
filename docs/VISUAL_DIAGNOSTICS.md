# Visual diagnostics and pixel picking

[Project home](../README.md) · [Agent API](AGENT_TOOLS.md) · [Actual-scene audit](SHOWCASE_REVIEW.md)

**Two backends are available:** the original analytic backend for complete native
box assemblies, and `backend="mesh"` for a sampled curved/Boolean surface.
The latter extracts the whole root, retains occluders and binds version-2 frames
to the mesh digest and resolution. Boundary ambiguity and unknown coverage stay
explicit. See [profiles and curved inspection](PROFILES_AND_SURFACES.md#curved-surface-pixel-picking)
for the new contract and [the historical box records](#recorded-mesh-comparison)
for their separate scope.

The historical [v0.4 completion record](../artifacts/visual-diagnostics/completion/verification.json)
records 241 passing Python tests with warnings treated as errors, seven passing
DOM tests, the recorded repair replay and fresh Blender comparisons after the
interior-origin verifier fix. It explicitly sets `complete_visual_proof: false`.
The [original v0.4 record](../artifacts/visual-diagnostics/verification.json)
and its source hashes remain unchanged as historical evidence.

A render helps an agent judge composition, but its colors and shading do not identify the geometry that produced a pixel. Visual diagnostics expose part identity, surface depth, surface direction and evidence status from a repeatable camera. A saved frame then lets the agent select a specific visible surface without guessing its part ID.

These tools complement spatial and access analysis. A visible surface is not proof that two parts fit, that a route clears an obstacle or that a structure can carry a load.

## Generate a diagnostic frame

From the repository root, using the same Python environment as the studio:

```bash
python -m forge_core diagnose examples/tide_access_repaired.json \
  --output-prefix artifacts/local/access \
  --view iso --width 256 --height 192
```

To use an explicit world-space camera, replace `--view iso` with `--camera-json camera.json`. The named views are `front`, `right`, `top` and `iso`. Keep the resolved camera and image dimensions unchanged when comparing two versions of a scene.

The command writes:

| File suffix | Contents | Use |
| --- | --- | --- |
| `.parts.png` | Display colors for the explicit part/component ID map | Find which named geometry occupies a pixel |
| `.depth.png` | A display view of surface distance | Inspect depth order and occlusion |
| `.normals.png` | A display view of world-space geometric normals | Inspect surface orientation |
| `.status.png` | Evidence status for each pixel | Locate unresolved or ambiguous results |
| `.buffers.npz` | Numeric diagnostic arrays | Read the actual measurements and IDs |
| `.diagnostics.json` | Frame identity, camera, resolution, mappings and metadata | Interpret buffers and make a reproducible pick |

PNG colors are for display. They are not authoritative IDs or numeric measurements. Use the explicit mappings and numeric buffers when feeding results into another tool.

Each output is written through an atomic file replacement. The JSON manifest is
written last and records each image/buffer filename, byte count and SHA-256 hash.
The bundle is not one filesystem transaction: consumers should verify its file
hashes before combining artifacts from a run.

### Numeric buffers and IDs

Load the NPZ with `numpy.load(path, allow_pickle=False)`. Arrays use row-major
`[y, x]` indexing; `normal` has a final XYZ axis.

| Array | Shape and type | Meaning |
| --- | --- | --- |
| `part_id` | `(height, width)`, int32 | One-based index into the explicit `parts` mapping |
| `component_id` | `(height, width)`, int32 | Analytic: one-based `components` index. Mesh: always zero; no analytic component identity is claimed |
| `candidate_count` | `(height, width)`, uint16 | Analytic: tied components. Mesh: root coverage leaves within the ownership margin |
| `status` | `(height, width)`, uint8 | 0 background, 1 hit, 2 ambiguous, 3 unknown |
| `depth` | `(height, width)`, float64 | Normalized world-ray distance; NaN for background or unknown |
| `normal` | `(height, width, 3)`, float64 | Outward geometric world normal; NaN unless status is hit |

The mesh backend additionally supplies `triangle_id` (one-based ordered face
index), `triangle_count`, `surface_depth` and `surface_normal`. These separate
sampled surface evidence from part attribution; a visible surface can have
unresolved ownership. Mesh `pick` returns zero-based `triangle_index` and null
component identity. Consult the surface's own status and reasons before using it.

Part indices follow sorted part IDs. Analytic component records give their parent part,
zero-based component index within that part and material index. Zero in an ID
buffer means no assigned component; consult the status to distinguish why.

Analytic ambiguous pixels can have finite depth and representative nonzero IDs. Those IDs
select the first tied component deterministically and **do not identify a unique
surface**. Use `pick` to inspect all candidates. An edge or grazing hit can be
ambiguous with only one component, because its surface normal is not unique.
Mesh ambiguity withholds the unique part index and ordinary normal; triangle
and optional `surface_*` evidence retain their separately stated scope.

### Depth and normals

Depth is distance along a **normalized world-space camera ray**, measured in scene units. It is not camera-axis depth, a color value or an assumed number of meters. The scene must define any physical unit conversion.

For a ray with origin `o`, unit direction `d` and depth `t`, its hit point is `o + t d`. In an orthographic camera, ray origins differ across the image; preserve the camera description rather than reconstructing depth from the PNG alone.

Normals describe the geometry's world-space surface direction. They do not include material bump maps, smooth shading, lighting, reflections or refraction. A normal image helps expose a flipped face or unexpected orientation; it does not predict the final shaded appearance.

Read the evidence status alongside every buffer. A placeholder value for an unsupported or empty pixel is not a measured surface.

## Pick an exact pixel

Pass the saved diagnostics frame with the scene that created it:

```bash
python -m forge_core pick examples/tide_access_repaired.json \
  --frame artifacts/local/access.diagnostics.json \
  --pixel 128 96
```

The example selects a valid pixel coordinate; inspect the returned status to learn whether it hits a part. A successful exact hit returns finite JSON describing its named part/component and geometric surface evidence.

The CLI accepts either a complete diagnostics manifest or its standalone `frame`
object. `pick --frame` allows files up to 8 MiB so large component mappings can
round-trip; other CLI JSON inputs remain limited to 1 MiB. The picker uses the
frame to recompute geometry, so editing the manifest's part table cannot change
which part it returns.

Pixel coordinates use a **top-left origin**. X increases to the right and Y increases downward. Supply integer coordinates in the original image:

- `0 <= X < width`
- `0 <= Y < height`
- Each ray passes through the pixel center `(X + 0.5, Y + 0.5)`.

If a viewer scales, crops or pads the image, map the pointer back to the original diagnostic image before picking. Coordinates from a resized screenshot do not select the same ray automatically.

### Frames belong to a specific scene

A frame binds the scene revision, resolved camera, image dimensions and frame hash. Keep the returned frame intact and pass it back to the tool.

After any scene edit, regenerate the diagnostics before picking again. A stale frame must not silently select new geometry using old image coordinates. The same rule applies when changing the camera or resolution.

An analytic version-1 frame contains exactly `version`, `revision`, `camera`,
`width`, `height` and `id`. A mesh version-2 frame adds `backend`,
`mesh_resolution` and `mesh_sha256`. A stale revision returns `stale_revision`;
a changed frame checksum returns
`invalid_frame`. The tool recalculates the ray and intersection rather than
reading display colors or trusting a saved buffer.
Mesh picking also recomputes the ordered surface digest; changed extraction
identity returns `stale_mesh` even when the native document is unchanged.

The frame hash makes the identity of the frame reproducible. It is not a substitute for checking the current scene revision, and it is not an authorization or security credential.

Successful `diagnose` and `pick` commands exit with code 0 even when their valid
result is unknown or ambiguous. Inspect the coverage/status fields. Invalid
requests exit with code 2. Use `analyze` for the separate constraint gate.

## What can be exact?

The initial backend covers scenes whose visible solids are fully represented by named box assemblies, including supported transforms, references and arrays. The diagnostic metadata supplies the part/component mapping; a repeated component is not inferred from its display color.

| Situation | Interpretation |
| --- | --- |
| A uniquely nearest surface in a fully covered supported assembly | An exact geometric hit within the declared numerical tolerances |
| No intersected surface in a fully covered supported assembly | Background for that camera ray |
| Unsupported geometry or an unnamed solid prevents complete coverage | Unknown; do not treat the visible named subset as the whole scene |
| Tied nearest candidates | Ambiguous; do not choose a part arbitrarily |
| A frame from another scene revision, camera or image size | Invalid for this pick; regenerate the frame |

An exact hit proves which supported surface the ray intersects. It does not turn arbitrary CSG, curved machinery or missing scene context into supported geometry. Unknown and ambiguous results must remain visible to the agent.

The backend intersects the union boundary, suppressing internal box faces. A ray
starting inside the union returns its first exposed exit. An origin on a box
boundary remains ambiguous at zero distance. Ties use scale-aware floating-point
tolerances rather than a fixed ray-march step.

## Python interface

```python
import json
from pathlib import Path
from forge_core.agent import diagnostics_document, pick_document

scene = json.loads(Path("examples/tide_access_repaired.json").read_text())
buffers, metadata = diagnostics_document(scene, view="iso", width=256, height=192)
result = pick_document(scene, metadata["frame"], [128, 96])
print(result["status"])
```

For an image plus metadata, use
`diagnostic_preview_document(scene, view="iso", width=256, height=192, channel="parts")`.
It returns `(png_bytes, metadata)`. The other channels are `depth`, `normals` and
`status`. `pick_document` returns finite JSON: absent identity/normal fields are
null, including on ambiguous results, and `candidates` retains the evidence.

## Use diagnostics in an agent loop

1. Inspect the scene, named parts, intent and revision.
2. Generate diagnostics from a recorded camera.
3. Pick a useful pixel and inspect the hit's part/component evidence.
4. Make a small guarded edit to the named part.
5. Recheck all spatial and access constraints.
6. Generate new diagnostics and inspect the result from the same camera and other relevant views.
7. Render the final image and preserve the source, transaction and evidence.

Use the picked part as an address for further inspection. Derive an edit from geometric measurements and declared intent; a pixel label alone does not determine how far or in which direction a part should move.

## MCP interface

The tools join the existing stateless agent interface:

| Tool | Purpose |
| --- | --- |
| `tide_diagnostics` | Return a chosen diagnostic PNG channel plus frame metadata |
| `tide_pick` | Consume the scene, saved frame and integer pixel to return geometric hit evidence |

`tide_diagnostics` accepts the full `scene`, optional `camera` or `view`, optional
`width`/`height`, a `channel` that defaults to `parts`, `backend` (`analytic` or
`mesh`) and `mesh_resolution` (default 64). `tide_pick` requires
`scene`, the unchanged `frame` object from that response, and `pixel: [x, y]`.

Discover the exact request schemas through `tools/list`, or print the local schemas:

```bash
python -m forge_core.cli schema
```

As with the existing agent tools, requests contain the scene value. The MCP tools do not infer an active editor selection or read arbitrary local image paths. The CLI writes the file bundle; MCP returns image content and metadata to the client.

### Local HTTP

POST `/api/diagnostics` accepts the same arguments as `tide_diagnostics` and
returns metadata plus `image: {"mime_type": "image/png", "encoding": "base64",
"data": "..."}`. POST `/api/pick` accepts the same arguments as `tide_pick` and
returns finite JSON. Stale picks return HTTP 409. The studio's request-size,
graph and loopback protections also apply. See the [HTTP contract](AGENT_TOOLS.md#local-http).

## Resource limits

| Boundary | Limits |
| --- | --- |
| Public Python, CLI, HTTP and MCP diagnostic frames | Width 64–960, height 64–720, at most 480,000 pixels |
| Direct diagnostic kernel | Each dimension 1–2,048; at most 1,048,576 pixels |
| Box work | At most 4,096 components and 67,108,864 ray-box tests |
| Mesh work | 16–128 longest-axis grid points; 200,000 triangles; 64 million grid × primitive work; 32 million triangle tests; 16 million hierarchy-node tests; additional ownership budgets |
| Agent scene | At most 512 KiB of compact JSON; existing native graph/assembly limits also apply |
| CLI JSON input | 1 MiB per file, except `pick --frame` allows an 8 MiB diagnostic manifest |

For a complete frame, ray-box work is width × height × component count. Lower
resolution when a scene exceeds that budget. A 256 × 192 frame of the 200-part
access assembly requires 9,830,400 ray-box tests. Unknown coverage is reported
before claiming any visible subset is complete.

## Verify against Blender geometry

Native ray tests need an independent check against the geometry sent to Blender.
The verification opens the saved Blender scene, evaluates its actual meshes and
checks that all 200 controlled box boundaries match their native source.

Two scopes matter:

- **Controlled assembly:** compare every resolved native ray against an independent float64 triangle-intersection reference. A conservative world-space bounding-box filter skips triangles the ray cannot reach; all remaining actual assembly triangles are tested. Blender's BVH is retained as a separate numerical cross-check.
- **Full scene context:** include the surrounding sculpture, retaining unregistered geometry as context. Its much larger mesh set uses bounded Blender BVH traversal, followed by float64 re-intersection of each returned triangle. This can establish an occluder for a ray, but it cannot exclude BVH traversal misses or incorrectly ordered nearly tied surfaces.

A native assembly hit must not be described as visible in the full scene when an unregistered surface is in front of it. The context audit must report that distinction.

This check concerns geometric intersections. Transparency, material shading, reflections, refraction, volumetrics and image-denoising behavior are outside its scope. A Cycles beauty pixel can depict light from another surface even when the first geometric ray intersection is known.

### Recorded mesh comparison

Both saved-scene runs use 256 × 192 images: **49,152 rays per view**. Both verify
the actual boundaries of all **200 controlled components**. The independent
triangle reference finds zero part, component, depth or normal mismatches in the
tested resolved-ray subset.

| View and report | Resolved rays tested | Unique surface hits | Ambiguous pixels | Triangle-reference mismatches |
| --- | ---: | ---: | ---: | ---: |
| [Access](../artifacts/visual-diagnostics/completion/blender-access.json) | 49,072 | 8,989 | 80 | 0 |
| [Rear](../artifacts/visual-diagnostics/completion/blender-rear.json) | 49,079 | 8,836 | 73 | 0 |

These fresh runs rebuild the repaired scene from the tracked historical Blender
file. The evaluated geometry hash and numerical buffers reproduce the original
records. Both cameras start outside the assembly, so the conservative
interior-origin exclusion described below removes no rays from these results.

The remaining tested rays are background. Maximum depth errors are
`3.544e-6` scene units in the access view and `3.200e-6` in the rear view, below
the declared `2e-5` tolerance. Maximum normal-vector errors are approximately
`5.174e-6` and `1.242e-5`, below the declared `2e-4` tolerance. These are measured numerical
agreements for this saved geometry and these cameras.

Both reports retain overall `status: unknown` and
`ray_parity.tested_subset_status: pass`. **Ambiguous pixels are not counted as
passed rays.** Complete declared geometry coverage does not make every boundary
or surface identity unambiguous.

The separate Blender BVH cross-check preserves a rear-view disagreement at
pixel **[89, 79]**: BVH traversal reports a hit, but the original float64 ray
misses that actual triangle. The exhaustive assembly reference resolves the ray
as background. The disagreement remains in the report; the pixel was not removed
from the comparison or relabeled ambiguous to make a test pass.

### Context visibility remains bounded

The full-scene reports include 188 surrounding meshes as well as the 200
registered components. They identify **102 native hit pixels hidden by context
across 9 parts** in the access view, and **8,439 across 162 parts** in the rear
view. These counts show why a native part mask alone cannot establish visibility
in the full sculpture.

The access view retains 81 unverified context pixels: 80 native boundary
ambiguities and one BVH candidate whose float64 triangle recheck does not confirm
the hit, at shell pixel **[54, 50]**. The rear view retains 73 unverified boundary pixels. Both full-context
results remain `unknown`.

Hit refinement cannot prove that BVH traversal found every possible surface or
ordered near ties correctly. An exhaustive full-context triangle reference would
exceed the declared 25-million ray-triangle work budget in these scenes, so the
reports explicitly do not claim one. The mesh verifier conservatively marks
origins strictly inside **any** native component as unverified. A ray that starts
inside just one box can enter an overlapping second box before leaving the
union: the separate opaque meshes expose that internal entry, while native
diagnostics correctly return the union's outer exit. Some interior rays would
agree, but the verifier does not claim that additional coverage. Boundary origins
retain their native ambiguity, and exterior-camera comparisons are unchanged.
New reports count these exclusions in
`coverage.component_interior_origin_pixels`; the NPZ mask remains
`interior_union_semantics_unverified`.

### Recorded pixel-to-repair trial

An independent agent received a blocked-entry scene and its diagnostic frame.
Pixel **[98, 28]** picked `upper_deck_rail_front_0_high`. Inspection, failed-route
evidence and neighboring rails/posts let the agent derive a shorter rail span;
it did not read the reference repair.

The first guarded candidate was accepted. It changed two scalar fields on that
one rail and moved the combined analysis from **222 pass / 1 fail** to **223 pass /
0 fail**, with zero unknown checks. All **199 unrelated parts**, all assembly and
access intent, and all other scene content were preserved. The old frame returned
`stale_revision`; a regenerated frame returned background at the original pixel.
The separate route analysis establishes the repaired clearance.

Read the [agent rationale](../artifacts/pixel-repair-trial/rationale.md),
[trial summary](../artifacts/pixel-repair-trial/trial-summary.json) and
[independent replay](../artifacts/visual-diagnostics/pixel-repair-replay.json).
The replay repeats the recorded decision and verifies its preserved parts,
constraint gate and stale-frame refusal:

```bash
python scripts/replay_pixel_repair_trial.py
```

This is one recorded agent trial, not a success-rate benchmark. The trial and
its replay check native geometry; they do not run a new full-context Blender
audit or certify structural behavior.

### Reproduce the checks

```bash
python -W error -m unittest discover -s tests -v
npm ci --ignore-scripts
npm run test:studio
python scripts/replay_pixel_repair_trial.py
```

For actual-mesh verification, first create the repaired Blender scene using the
[showcase build guide](SHOWCASE_BUILD.md#update-the-historical-scene), then run:

```bash
python scripts/check_diagnostic_parity.py --blender blender \
  --blend renders/Tide_Engine_access.blend \
  --scene examples/tide_access_repaired.json \
  --camera-json artifacts/visual-diagnostics/access.camera.json \
  --width 256 --height 192 --output artifacts/local/blender-access.json
```

Repeat with `rear.camera.json` and a separate output path for the rear view.
The parity script exits with code 1 when its overall result is fail **or unknown**;
these recorded views retain unknown coverage. Read `tested_subset_status`,
ambiguity counts, context limits and mismatch evidence before interpreting that
exit code. Reports preserve source, scene, camera and evaluated-geometry hashes.
