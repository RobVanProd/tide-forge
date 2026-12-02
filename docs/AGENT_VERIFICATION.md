# Agent tooling verification — 2 December 2026

The original 40 Python tests passed before implementation. The completed 0.2
slice passes **103 Python tests** and **7 frontend DOM tests**, plus an actual
Blender camera integration check, a scripted placement benchmark, and one
fresh-agent CLI trial. The browser interface was not changed visually; no new
live-browser layout verification is claimed.

## What changed

The native geometry kernel now has a separate intent/inspection layer and a
shared public agent API. Tools expose part IDs, world bounds, declared
relationships, overlap witnesses, separation measurements, guarded edits and
matched cameras. CLI, local HTTP and stdio MCP use that API. Preview and final
Cycles rendering share explicit camera semantics. Exact quarter-turn rotations
are normalized consistently between the field kernel and analytical checks.

The earlier renderer and scene graph remain the foundation. This work adds
feedback and control; it does not introduce new curve/sweep primitives or claim
photorealistic rendering improvements from a new light transport algorithm.

## Verification matrix

| Gate | Observed result | Scope |
| --- | --- | --- |
| Python suite | 103/103 passed in 3.683 s on this host | Kernel/export, spatial checks, camera math, preview, atomic edits, HTTP and real MCP subprocess |
| Editor DOM suite | 7/7 passed | Existing editor state and render scheduling in jsdom |
| Scripted stair benchmark | 6 failures → 34 passes, 0 unknown | Two measured placement repairs; 19 unrelated parts preserved |
| Fresh-agent trial | 9 failures → 34 passes, 0 unknown | Three repairs under a rotated, nonuniformly scaled parent; 18 other parts preserved |
| Blender camera parity | Both cases passed | Five pixel rays each for orthographic and rolled perspective cameras, after coordinate normalization |
| Native CPU Cycles image | Render completed, 960 × 720, 64 samples, 119,134 triangles | Repaired stair fixture; actual CPU path trace; integrated denoising unavailable |

Host Python: 3.12.16. Blender: 4.3.2. Python dependencies are pinned in
`requirements.txt`. Timings describe this execution, not a performance promise
for other machines. GitHub Actions runs the Python/DOM tests and reproduces the
placement evidence; the Blender gate remains an explicit optional local check.

## Scripted placement benchmark

The native fixture has 21 named physical parts and 34 declared relationships.
A deliberately misplaced tread intersects its predecessor and disconnects from
its successor. A shifted landing disconnects from the top tread and two posts.
The task-specific policy measures the relevant part bounds, proposes two
translations through the public API, and requires all constraints to pass.

- Before: 28 pass, 6 fail, 0 unknown.
- After: 34 pass, 0 fail, 0 unknown.
- `step_04`: world translation `[0, +0.12, 0]`.
- `landing`: world translation `[0, -0.35, 0]`, within floating-point precision.
- Every non-target node and all constraints remain unchanged.
- The repaired field matches the independent reference at **9,150 positions**
  with maximum difference **0.0**.
- Four other displacement pairs also pass the acceptance tests.
- Before/after front, right, top and iso previews use identical explicit cameras.

This is a deterministic scripted policy, not a general autonomous-agent
evaluation. [Full benchmark contract](AGENT_BENCHMARK.md),
[machine-readable report](../artifacts/agent-benchmark/report.json),
[comparison image](../artifacts/agent-benchmark/comparison.png).

## Fresh-agent trial

A separate agent started without the implementation, tests, scripted repair
policy or expected scene. It could inspect only the supplied input, public CLI
help/schema, and command outputs. The task allowed translation of three named
parts while preserving all other scene data. Its scene had a 90° parent rotation,
nonuniform scale `[1.15, 0.9, 1.2]`, a world translation, and three different
displacements from the scripted benchmark.

The agent used the reported `translation_b_to_touch` candidates for contact
pairs and submitted **one** transaction with `expected_revision` and
`require_constraints: true`.

| Part | World displacement | Parent-local displacement |
| --- | --- | --- |
| `step_02` | `[+0.081, 0, 0]` | `[0, -0.09, 0]` |
| `step_06` | `[-0.117, 0, 0]` | `[0, +0.13, 0]` |
| `landing` | `[+0.252, 0, 0]` | `[0, -0.28, 0]` |

Before: 25 pass, 9 fail. After: 34 pass, 0 fail, 0 unknown. All 18 other parts,
shape fields, materials, bounds, root transforms and constraints were preserved.
The 640 × 480 before/after previews used identical cameras and both reported
zero unresolved rays. Root independently compared the repaired field with the
withheld reference at **10,000 positions**: maximum difference
**1.249 × 10⁻¹⁵** scene units.

This is one successful bounded task, not a measured LLM success rate or proof
that an agent can infer arbitrary assembly intent. The reference was published
after the agent completed the trial. The recorded decision can be replayed:

```bash
python scripts/replay_agent_trial.py
```

Replay does not rerun a model. It checks that the recorded transaction still
produces the saved scene, preserves unrelated content and matches the reference.

[Trial report](../artifacts/agent-trial/report.json) ·
[tool action log](../artifacts/agent-trial/actions.json) ·
[transaction](../artifacts/agent-trial/request.json) ·
[independent reference](../artifacts/agent-trial/expected.json) ·
[before](../artifacts/agent-trial/before.png) ·
[after](../artifacts/agent-trial/after.png)

### Problems the trial and reviews caught

The first preview command wrote a sibling `.json` metadata file and overwrote
the agent's same-stem analysis. The CLI now uses `.preview.json` and has a
regression test preserving existing analysis. Camera-option help now says it
expects a file path. The action log preserves both original command failures
and their recovery; it has not been rewritten as an error-free session.

Independent reviews also caught and fixed:

- Public `Scene.document` mutations could leave compiled geometry inconsistent
  with its reported revision. Agent/spatial boundaries now recompile that data.
- Re-resolving a camera changed its up vector by about `1e-16`. Resolved camera
  JSON is now exactly idempotent.
- Advertised and accepted spatial resolution ranges differed; both are 8–64.
- Primitive nodes could expose ignored child fields as editable geometry.
  Inventory now traverses only structural fields the compiler actually uses.
- Large equivalent quarter-turn Euler angles could disagree between numerical
  fields and analytical bounds. Shared rotation normalization now covers them.

## Camera agreement with actual Blender

`scripts/check_camera_parity.py` sends a scene centered at
`[1000, 2000, 3000]` through the production Cycles bridge, saves and reopens its
Blender files, and compares five world pixel rays with the preview's camera.
Intermediate images and `.blend` files are temporary; a small report preserves
the fixture, cameras, source hashes, Blender version and errors.

| Camera | Raster | Maximum direction error | Maximum world-origin error |
| --- | --- | ---: | ---: |
| Top orthographic | 160 × 120 | 0 | 1.7153 × 10⁻⁷ |
| Rolled perspective | 120 × 160 | 1.6216 × 10⁻⁷ | 2.6934 × 10⁻⁷ |

Directions use unit-vector L2 error; positions use scene units. The comparison
allows Blender's float precision and checks framing/roll, not identical lighting
or pixel values between the preview and Cycles.

[Measured camera report](../artifacts/camera-parity/report.json).

```bash
python scripts/check_camera_parity.py --blender blender
```

## CPU render evidence

The repaired native scene was rendered using:

```bash
python render_cpu.py artifacts/agent-benchmark/repaired_scene.json \
  --output artifacts/agent-benchmark/cycles_after.png --view iso \
  --width 960 --height 720 --samples 64 --resolution 192 --threads 8
```

It completed in **22.7261 seconds** total on this host, with Cycles explicitly
set to CPU. The installed Blender build lacks integrated OpenImageDenoise, so
this image is the sampled render without denoising or generated replacement
pixels. [Image](../artifacts/agent-benchmark/cycles_after.png) ·
[settings and timing](../artifacts/agent-benchmark/cycles_after.json).

## Important limits

Only declared relationships are checked. Analytical proofs currently cover
axis-aligned boxes; generic CSG uses conservative bounds and finite samples.
The suite includes a real thin overlap deliberately missed by the sample grid
and requires the result to remain unknown. Contact includes edge/point touch
and cannot establish physical support, a walkable connection or structural
strength. Bounds warnings do not by themselves prove clipping.

The original Tide Engine's stairs, catwalks and rails are generated by a
separate Blender script. Review found that its rails do not create an opening
where a stair joins the intake bridge. This native tool layer does **not** claim
to have fixed or certified that bespoke showcase. Migrating those components
and adding access-path constraints is the next concrete application.

## Reproduce the ordinary checks

```bash
python -m unittest discover -s tests -v
npm ci --ignore-scripts
npm run test:studio
python scripts/agent_benchmark.py
python scripts/replay_agent_trial.py
```
