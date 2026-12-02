# Working on Tide Forge

Tide Forge is a CPU geometry tool designed to be operated by agents as well as
people. Read `docs/AGENT_TOOLS.md` for the public control contract. Native scene
JSON is the source of truth; the Tide Engine's bespoke Blender showcase is a
separate construction path.

## Use the feedback loop

1. Inspect node paths, assembly part IDs, bounds and the current revision.
2. Read the declared intent before deciding whether an overlap is a mistake.
3. Analyze. Keep `unknown` and `unconstrained` distinct from `pass`.
4. Apply a small transaction with `expected_revision`. Use world-space
   translation when parent transforms would otherwise complicate placement.
5. Recheck all intended relationships and inspect multiple matched camera views.
6. Preserve the source scene, transaction, diagnostic evidence and camera when
   recording a render result.

The tool must not repair a test by removing its constraints, hiding parts,
loosening tolerances, or changing unrelated geometry. A contact is a geometric
relationship; it is not a load-bearing, stability or accessibility certificate.
Do not claim that a sampled miss proves arbitrary geometry is collision free.

## Validation

Run `python -m unittest discover -s tests -v` for geometry, spatial checks,
transactions, HTTP and real MCP subprocess tests. Run `npm ci --ignore-scripts`
and `npm run test:studio` when changing editor behavior or its server contract.
The DOM tests do not prove live browser layout.

`python scripts/agent_benchmark.py` reproduces the deliberately broken stair
assembly, repairs it through the public API, and saves matched diagnostic views.
It is a scripted policy, not an LLM success-rate benchmark.

When changing shared camera math or the Blender camera bridge, run
`python scripts/check_camera_parity.py --blender blender`. It renders and reopens
real Blender scenes, compares world rays, and records a small report. Blender is
optional for the ordinary test suite.

Keep reports honest about the backend, CPU device, denoising availability,
sampling resolution, resource budgets and limits of the checks. Keep large
temporary meshes, Blender files and runtime dependencies out of git.
