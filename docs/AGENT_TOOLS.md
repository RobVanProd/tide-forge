# Tide Forge agent tools

Version 0.6 adds profiles, extrusion, full revolution, circular sweeps and
sampled curved-surface picking to the
**construct → inspect → feedback → edit → recheck → render** loop.
Nine tools are available through Python, a JSON CLI, local HTTP and a stdio
MCP server. An agent can create geometry, state intended connections and recheck
all spatial, walking-route and modeling relationships after each guarded edit.

The analytic visual backend covers fully declared native box assemblies. Use
`backend: "mesh"` for the complete sampled curved/Boolean surface. Its triangle
hits do not claim exact continuous geometry. Unsupported or incomplete ownership
remains unknown, and tied boundaries remain ambiguous.
See [visual diagnostics](VISUAL_DIAGNOSTICS.md) for the scope and recorded evidence.

## Start here

```bash
python -m pip install -r requirements.txt
python -m forge_core.cli schema
python -m forge_core.cli inspect examples/agent_stairs_broken.json
python -m forge_core.cli analyze examples/agent_stairs_broken.json
python scripts/agent_benchmark.py
```

The intentionally broken scene returns six failed checks. `analyze` exits with
code **1** for `fail` or `unknown`, **0** for `pass` or `unconstrained`, and **2**
for invalid input. An unconstrained scene has not passed a spatial audit.

The benchmark saves its repair, full evidence and matched images in
`artifacts/agent-benchmark/`. See [the benchmark contract](AGENT_BENCHMARK.md).

## Discoverable tools

| MCP tool | Python function in `forge_core.agent` | Result |
| --- | --- | --- |
| `tide_inspect` | `inspect_document(scene)` | Revision, node paths and editable fields, named physical parts, conservative world bounds, declared constraints and resolved modeling features |
| `tide_analyze` | `analyze_document(scene, resolution=24)` | Spatial, access and modeling pass/fail/unknown, witnesses, measurements, combined counts and work budgets |
| `tide_probe` | `probe_document(scene, points)` | World-space point samples, signed field values, inside flags and material IDs |
| `tide_edit` | `apply_transaction(scene, request)` | New scene, new revision, changed parameter values and post-edit analysis; input remains unchanged |
| `tide_preview` | `preview_document(scene, ...)` | Deterministic CPU PNG plus exact resolved camera, revision, hits, unresolved rays and timing |
| `tide_diagnostics` | `diagnostic_preview_document(scene, ...)` | One part/depth/normal/status PNG plus ID mappings, coverage, camera and immutable frame metadata |
| `tide_pick` | `pick_document(scene, frame, pixel)` | Finite JSON with a unique part/component, surface point, ray depth and normal in the frame's stated backend scope, or explicit background/ambiguous/unknown status |
| `tide_construct` | `construct_document(scene, request)` | Appended named geometry and/or modeling intent, stable existing paths, new revision and combined analysis |
| `tide_feedback` | `feedback_document(scene, resolution=24)` | Scoped failed/unknown findings, affected parts, coverage gaps and unaccepted guarded translation candidates |

For numeric Python access, `diagnostics_document(scene, ...)` returns
`(buffers, metadata)`. The buffers contain part IDs, component IDs, depth, normals,
status and candidate counts. `diagnostic_preview_document` returns `(png, metadata)`;
its `channel` is `parts` (default), `depth`, `normals` or `status`.
Pass `backend="mesh", mesh_resolution=64` to inspect general curved surfaces.
Mesh buffers also include triangle identity. `inspect_document` describes
named profiles, local operator measurements and normalized material parameters;
see [profiles, curved inspection and glass](PROFILES_AND_SURFACES.md).
Mesh picks report `triangle_index`; their analytic `component_id` and
`component_index` are null, even for a uniquely owned part.

Every call takes a complete scene value. Tools are stateless: there is no hidden
active project, shared selection or background scene mutation. The MCP and HTTP
tools do not read or write arbitrary local paths. CLI commands explicitly read
the supplied paths and write the requested outputs.

### MCP

```bash
python -m forge_core.mcp
# Or, from any working directory:
/absolute/path/to/.venv/bin/python /absolute/path/to/tide-forge/agent_server.py
```

Configure an MCP client to launch that Python executable with the absolute
`agent_server.py` path as its argument. It must use the environment where the
dependencies are installed. The server implements MCP **2025-06-18** stdio,
initialization, ping, `tools/list` and `tools/call`. It does not implement a
Streamable HTTP MCP endpoint. Messages are newline-delimited JSON-RPC; stdout is
reserved for protocol data. Preview and diagnostic replies include a real PNG
image content block and JSON metadata. Ordinary tool results include both structured JSON
and its text representation.

The protocol follows the official [stdio transport](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports),
[lifecycle](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle)
and [tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)
contracts. Tests launch the real subprocess, complete initialization, discover
tools, inspect/edit a scene, decode a returned PNG and recover after bad input.

## Describe the intended relationships

Native CSG operands frequently overlap intentionally. A subtraction cutter is
not a physical part. Instead, add optional metadata to identify meaningful
parts and the relationships that matter:

```json
{
  "version": 1,
  "bounds": [[-3, -3, -3], [3, 3, 3]],
  "root": {
    "type": "union",
    "children": [
      {"type": "box", "size": [1, 1, 1], "center": [-0.5, 0, 0]},
      {"type": "box", "size": [1, 1, 1], "center": [0.5, 0, 0]}
    ]
  },
  "assembly": {
    "parts": [
      {"id": "step", "path": "/root/children/0", "role": "tread"},
      {"id": "landing", "path": "/root/children/1", "role": "landing"}
    ],
    "constraints": [
      {"id": "joined", "type": "contact", "a": "step", "b": "landing", "tolerance": 0.000001},
      {"id": "no_crossing", "type": "non_overlap", "a": "step", "b": "landing", "tolerance": 0.000001}
    ]
  }
}
```

Part IDs and paths must be unique. A path can identify `/root`, a union child,
or a transform child, including nested transforms. A whole CSG subtree,
reference occurrence or array can be a part. This release deliberately rejects
paths into cutters, intersection operands, smooth-union operands, reference
definitions and individual array prototypes as physical occurrences. Name the
whole placed subtree instead. Ordinary node inspection still lists editable
definitions; a local edit to a named definition affects all its references.

| Constraint | Meaning |
| --- | --- |
| `non_overlap` | For exact boxes, minimum separating translation must not exceed `tolerance` (default `1e-6` scene units). Touching passes. |
| `clearance` | Requires a nonnegative Euclidean gap of at least `minimum`; penetration fails even when minimum is zero. |
| `contact` | Absolute signed gap must be within `tolerance` (default `1e-6`). Face, edge and point contacts are labeled. |

Contacts do not prove support, strength, stability, stair usability or safe
access. Those require additional intent and analysis. There is no automatic
inference of what a part is supposed to do, and undeclared pairs are not tested.

### Strength of evidence

Axis-aligned boxes, including exact quarter-turn rotations and nested positive
scales, have analytical world bounds. Their results include axis gaps, overlap
widths, Euclidean separation and signed gap. When they penetrate, an interior
point identifies the overlap. `translation_b_to_touch` gives a world-space
translation of part B into contact with A; it is a candidate for that pair,
not a globally valid repair. Recheck every constraint after applying it.

For other geometry, bounds are conservative enclosures. Disjoint enclosures
can prove separation. Overlapping enclosures only select a candidate region.
Deterministic field samples can find a point inside both solids and a lower
bound on penetration. **No witness means unknown**, even if the image looks
fine. Thin surfaces may be missed. Empty parts, unbounded regions and exhausted
budgets also remain unknown when they prevent a proof.

Primitive and transformed field values can be conservative distance bounds.
The tools never label all field magnitudes as exact geometric distances.

### Construct and connect other kinds of parts

The [modeling feedback guide](MODELING_FEEDBACK.md) documents `tide_construct`
and `tide_feedback`. Construction appends named primitives or Boolean subtrees
without rebinding existing part paths. Optional `modeling` metadata describes
geometry-derived cylinder ends/axes, box faces and sphere centers, or explicitly
declared datums on arbitrary parts. Its checks cover coincidence, distance,
direction alignment, coaxiality and equal circular radii.

Analysis retains separate spatial, access and modeling reports and combines
their results. A modeling pass cannot erase an unknown spatial relationship.
Declared datums express intent; their agreement does not prove physical contact
or clearance. Feedback candidates are proposals, not accepted edits.

## Declare a walking route

Optional `access.routes` names a sequence of world-space stations on assembly
parts. Dimensions use scene units; the tools infer no physical scale. A station
must fit the actual horizontal top face of its named support. Arbitrary metadata
cannot turn a displaced or tilted tread into a valid walking surface.

```json
{
  "access": {
    "routes": [{
      "id": "service_route",
      "stations": [
        {"part": "lower_deck", "point": [2.50, -2.0, 2.1175]},
        {"part": "landing_bottom", "point": [3.07, -2.0, 2.1175]}
      ],
      "clear_width": 0.30,
      "headroom": 0.70,
      "max_rise": 0.065,
      "min_going": 0.09,
      "tolerance": 0.000001
    }]
  }
}
```

The example is a metadata fragment; both referenced parts must exist in the
scene. Inspection returns normalized routes. Analysis retains `spatial_summary`,
adds a full `access` report, and combines all present domains into the top-level
`results`, `summary` and `status`. Scenes without `access` or `modeling` keep their
prior result shape. A failed or unknown access check rejects a guarded transaction even if
all pairwise spatial relationships pass.

| Access result | Evidence |
| --- | --- |
| `footprint_support` | The requested station height and full width × minimum-going foot rectangles fit a horizontal box face; turns also need space for the footprint to rotate. |
| `rise_and_going` | Actual top-surface heights and horizontal station distances meet the declared limits. |
| `continuous_support` | Analytic polygon clipping proves the entire projected width strip is covered by the current and next walking surfaces. |
| `route_clearance` | A swept upright width/headroom prism clears every other named part. Complete separating-axis tests handle transformed boxes, including tilted obstacles and inherited shear. |
| `turn_clearance` | A conservative enclosure around the rotating upright width section clears other parts. An enclosure hit remains unknown without a stronger rotation proof. |

Only the current and next support parts are excluded from each clearance test.
A later landing can still block an earlier segment's headroom. General solids
whose enclosures intersect a corridor remain `unknown` unless the supported
exact geometry can resolve them. No finite sample miss certifies clearance.

This route model does not simulate an articulated person or prove structural
load capacity. It covers declared native parts; the separate
[actual Blender context audit](SHOWCASE_REVIEW.md) checks surrounding evaluated
meshes and proves that controlled parts match the native source.

```bash
python -m forge_core.cli inspect examples/tide_access_repaired.json
python -m forge_core.cli analyze examples/tide_access_repaired.json
python -m forge_core.cli preview examples/tide_access_repaired.json --view iso \
  --width 256 --height 192 --output access-preview.png
python scripts/showcase_access_benchmark.py --native-only
```

## Make a guarded edit

Inspect first and copy the returned `revision` into `expected_revision`:

```json
{
  "expected_revision": "<64-character revision from inspect>",
  "operations": [
    {"op": "translate", "part": "step_04", "delta": [0, 0.12, 0], "space": "world"},
    {"op": "set", "part": "landing", "values": {"translate": [0, 2.64, 1.35]}}
  ],
  "require_constraints": true
}
```

The numbers above illustrate the two operation forms; derive values for the
actual inspected scene. `translate` adds a displacement, defaults to world
space, and accounts for ancestor rotation and nonuniform scale. `space: local`
means the parent coordinate frame. `set` uses parent-local values and accepts
only the relevant shape, transform and material fields listed by inspection.
Setting `translate` removes the synonymous `center` field, and vice versa.

Use exactly one `part` ID or `path` per operation. World edits to unplaced
definitions and descendants of array prototypes are ambiguous and rejected.
Edit transactions cannot add/delete parts, change node types, remove constraints,
or lower their tolerances. Use `tide_construct` to append parts and intent;
removal or arbitrary graph reorganization remains a separate JSON authoring task.

```bash
python -m forge_core.cli edit scene.json transaction.json \
  --output repaired.json --report transaction-result.json
```

All operations validate before a result is written. A stale revision, invalid
second operation, or failed final constraint gate rejects the whole batch.
`require_constraints: true` requires **every declared spatial, access and modeling check to pass**;
unknown and unconstrained results reject the edit too. If an intermediate edit
is useful, omit that gate, inspect the returned analysis, then continue. Errors
include machine-readable codes and, for a rejected gate, candidate diagnostics.
Single-file CLI outputs use temporary files and atomic replacement; the scene
and optional report are separate writes, not a multi-file filesystem transaction.

## Use repeatable camera views

```bash
python -m forge_core.cli preview repaired.json --view right \
  --width 640 --height 480 --output right.png
```

The metadata sidecar defaults to `right.preview.json`, preserving a same-stem
analysis file such as `right.json`. `--metadata` can select another sidecar.
Front, right and top are orthographic diagnostic views; iso is perspective.
Fit uses scene bounds, so moving a part inside unchanged bounds does not change
the camera. Before/after comparisons should still reuse the returned explicit
camera to make that invariant visible.

An explicit camera file contains **only the camera object**, not a full render
report. Save its JSON value to a file and pass that path to `--camera-json`:

```json
{
  "position": [4, -7, 6],
  "target": [0, 1.8, 1.2],
  "up": [0, 0, 1],
  "fov_y_degrees": 38,
  "projection": "perspective"
}
```

Orthographic cameras use `projection: orthographic` and positive `ortho_scale`
as their **vertical** visible span. An explicit up vector controls roll. For a
top view it must not be parallel to the view direction. Legacy UI
`yaw/pitch/zoom` remains supported. A saved `scene.camera` is used when there is
no explicit override.

```bash
python -m forge_core.cli preview repaired.json --camera-json camera.json \
  --width 640 --height 480 --output preview.png
python render_cpu.py repaired.json --camera-json camera.json \
  --width 960 --height 720 --samples 64 --resolution 192 --output finished.png
```

Use the same aspect ratio when comparing framing. The Cycles bridge transforms
the world camera with the same centering/scaling as the mesh and records the
original camera. Preview shading and sampled mesh rendering still differ.
`unresolved_rays` counts preview rays that exhausted the step budget; a preview
image alone is not proof of complete geometry.

## Connect an image pixel to an editable part

```bash
python -m forge_core diagnose examples/tide_access_repaired.json \
  --output-prefix artifacts/local/access --view iso --width 256 --height 192
python -m forge_core pick examples/tide_access_repaired.json \
  --frame artifacts/local/access.diagnostics.json --pixel 128 96
```

`diagnose` writes four display PNGs, lossless numeric buffers and a JSON manifest.
`pick` accepts that manifest or its standalone `frame` object. The example pixel
is a coordinate, not a promised hit: inspect the returned status.
The CLI permits up to 8 MiB for `pick --frame` because component mappings can
make a manifest large; other CLI JSON inputs retain the 1 MiB file limit.
Agent scene values still have the separate 512 KiB compact-JSON limit.

Frames contain `version`, `revision`, `camera`, `width`, `height` and `id`.
Mesh frames use version 2 and additionally bind `backend`, `mesh_resolution`
and `mesh_sha256`; version-1 analytic frames remain valid.
Use them unchanged. The ID hashes the other frame fields; a stale scene revision
returns `stale_revision`, and a changed frame checksum returns `invalid_frame`.
The tool recomputes the selected ray against the current geometry. It does not
read colors from an image or trust cached buffer values.

Pixels are integer `[x, y]` coordinates from the image's top-left corner; rays
pass through `(x + 0.5, y + 0.5)`. A unique `hit` includes `part_id`, `path`,
`component_id`, `point`, `depth` and `normal`. An `ambiguous` result retains
candidate evidence but sets unique identity and normal fields to null.
The analytic backend requires complete declared box coverage. The mesh backend
intersects the entire root surface first, then resolves named ownership with
conservative field margins; unsupported ownership cannot produce a unique pick.
Glass diagnostics select the first opaque geometric hit, not a refracted beauty
pixel. Use the unchanged frame that produced the image you are selecting.
The [diagnostics guide](VISUAL_DIAGNOSTICS.md) defines buffer semantics and limits.

The [recorded pixel-to-repair trial](../artifacts/pixel-repair-trial/rationale.md)
uses these commands to identify a blocked-entry rail, derive one guarded edit
and pass all 223 checks while preserving 199 unrelated parts. The
[independent replay](../artifacts/visual-diagnostics/pixel-repair-replay.json)
also verifies stale-frame rejection. This is one recorded agent decision, not
a repair success-rate estimate.

## Local HTTP

Start `python serve.py`. In addition to the existing routes, the loopback
service exposes GET `/api/tools` and the following POST routes. Every POST body
contains the complete `scene` value.

| Route | Additional request fields | Response |
| --- | --- | --- |
| `/api/inspect` | None | Node and part inventory, intent and revision |
| `/api/analyze` | Optional `resolution` | Spatial, access and modeling analysis |
| `/api/probe` | `points` | Field samples |
| `/api/edit` | `request` | New scene, revision and post-edit analysis |
| `/api/construct` | `request` | Appended geometry/intent, new scene, revision and analysis |
| `/api/feedback` | Optional `resolution` | Scoped findings, coverage and unaccepted repair candidates |
| `/api/diagnostics` | Optional `camera` or `view`, `width`, `height`, `channel`, `backend`, `mesh_resolution` | Diagnostic metadata and a base64 PNG |
| `/api/pick` | Unchanged `frame` and integer `pixel: [x, y]` | Finite JSON hit evidence |

`/api/diagnostics` uses the same arguments as `tide_diagnostics`. Its `image`
object contains `mime_type: "image/png"`, `encoding: "base64"` and `data`.
The existing `/api/render` route returns a PNG directly and accepts the shared
camera contract. Stale edits and picks return HTTP 409. Other tool validation
failures return HTTP 400. Host/Origin, body-size, CPU work and local-file protections
remain in force, including the studio's stricter graph limits.

## Budgets and next work

Scenes: 512 KiB compact JSON. Edits: 128 operations. Assembly: 256 named parts
and 256 constraints. Spatial resolution: 8–64 cells per axis within each pair's
overlap enclosure, at most 2 million sample positions and 32 million expanded
primitive evaluations in a call. Agent preview: 480,000 pixels, 256 primitive
evaluations per sample and 12 million pixel × primitive work. Public diagnostic
frames: width 64–960, height 64–720, at most 480,000 pixels. The diagnostic kernel
also caps work at 4,096 box components and 67,108,864 ray-box tests; its direct
low-level limit is 1,048,576 pixels, with each dimension between 1 and 2,048.
MCP transport:
1 MiB per input line. The interactive HTTP renderer retains its 128-primitive
budget. Use a small agent preview, such as 256 × 192, for the 200-part showcase
assembly. Access: eight routes, 512 total stations, 4,096 box components, and
50,000 narrow-phase box-pair tests. Exhausted proof budgets stay unknown.
The native kernel retains its own depth/expansion limits.
Mesh diagnostics add 16–128 longest-axis grid points, 200,000 triangles,
64 million grid × primitive work, 32 million triangle tests, 16 million
hierarchy-node tests and bounded part-field ownership work. Named polygon
profiles allow 256 vertices each, 128 definitions and 4,096 total named vertices;
sweeps allow 128 points. Edges/segments count toward primitive work.

Part IDs, surface buffers and guarded pixel picking cover analytic box assemblies
and the explicitly sampled mesh backend. Next work includes broader exact shape support,
independently editable array occurrences, collision/witness overlays, controlled
lights/materials and load-path checks. Array components have diagnostic identity
now; editing their shared prototype still changes the repeated geometry.

The Tide Engine service access uses the shared representation; its shell and
machinery still use the bespoke build. Run the explicit full-context gate when
checking those surrounding Blender meshes. Native diagnostic coverage alone
does not establish visibility through unregistered Blender geometry.
