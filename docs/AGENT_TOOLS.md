# Tide Forge agent tools

Version 0.2 adds a public **inspect → analyze → edit → recheck → render** loop.
It exposes the same functions through Python, a JSON CLI, local HTTP, and a
stdio MCP server. The browser editor remains usable; an agent does not need to
click its controls or rewrite the whole scene to change one part.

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
| `tide_inspect` | `inspect_document(scene)` | Revision, node paths and editable fields, named physical parts, conservative world bounds, declared constraints |
| `tide_analyze` | `analyze_document(scene, resolution=24)` | Per-constraint pass/fail/unknown, witnesses, measurements, total counts and work budgets |
| `tide_probe` | `probe_document(scene, points)` | World-space point samples, signed field values, inside flags and material IDs |
| `tide_edit` | `apply_transaction(scene, request)` | New scene, new revision, changed parameter values and post-edit analysis; input remains unchanged |
| `tide_preview` | `preview_document(scene, ...)` | Deterministic CPU PNG plus exact resolved camera, revision, hits, unresolved rays and timing |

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
reserved for protocol data. Preview replies include a real PNG image content
block and JSON metadata. Ordinary tool results include both structured JSON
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
Transactions cannot add/delete parts, change node types, remove constraints,
or lower their tolerances. Full scene authoring remains a separate JSON task.

```bash
python -m forge_core.cli edit scene.json transaction.json \
  --output repaired.json --report transaction-result.json
```

All operations validate before a result is written. A stale revision, invalid
second operation, or failed final constraint gate rejects the whole batch.
`require_constraints: true` requires **every declared constraint to pass**;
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

## Local HTTP

Start `python serve.py`. In addition to the existing routes, the loopback
service exposes GET `/api/tools` and POST `/api/inspect`, `/api/analyze`,
`/api/probe`, `/api/edit`. All POST bodies contain `scene`; analyze optionally
accepts `resolution`, probe accepts `points`, and edit accepts `request`.
The existing `/api/render` PNG route accepts the shared camera contract.
A stale edit returns HTTP 409. The existing Host/Origin, body-size, CPU work
and local-file protections remain in force.

## Budgets and next work

Scenes: 512 KiB compact JSON. Edits: 128 operations. Assembly: 128 named parts
and 256 constraints. Spatial resolution: 8–64 cells per axis within each pair's
overlap enclosure, at most 2 million sample positions and 32 million expanded
primitive evaluations in a call. Preview: 480,000 pixels, 128 primitive
evaluations per sample and 12 million pixel × primitive work. MCP transport:
1 MiB per input line. The native kernel retains its own depth/expansion limits.

Next useful extensions are oriented-box/convex proofs, independently named
array occurrences, analytic support/access constraints, image-space part IDs
and collision overlays, controlled lights/materials, and migration of the
bespoke Tide Engine bridge/stairs into a shared assembly representation. The
current spatial checks do not automatically audit that separate Blender scene.
