# Working on Tide Forge

Tide Forge is a CPU geometry tool designed to be operated by agents as well as
people. Read `docs/AGENT_TOOLS.md` for the public control contract. Native scene
JSON is the source of truth. The Tide Engine's service-access assembly now shares
that source through an exact box adapter; its shell and machinery retain their
bespoke Blender construction path.

## Use the feedback loop

1. Inspect node paths, assembly part IDs, bounds and the current revision.
2. Read the declared intent before deciding whether an overlap is a mistake.
3. When selecting from an image, use `tide_diagnostics` and pass its unchanged
   frame to `tide_pick`. Pixel coordinates refer to the original image size.
   Refresh diagnostics after any edit; never guess a unique part at an
   ambiguous boundary or infer IDs from palette colors.
4. Analyze. Keep `unknown` and `unconstrained` distinct from `pass`.
5. Apply a small transaction with `expected_revision`. Use world-space
   translation when parent transforms would otherwise complicate placement.
6. Recheck all intended relationships and inspect multiple matched camera views.
7. Preserve the source scene, transaction, diagnostic evidence and camera when
   recording a render result.

Use `tide_construct` to append named geometry and new modeling intent without
rebinding existing part paths. A one-child root union is a valid seed. Use
`tide_feedback` to read measurements and unaccepted guarded candidates. Modeling
features distinguish geometry-derived datums from declared intent; a matching
datum is not proof of solid contact, support, bore fit or full-scene clearance.
Dimension edits must recalculate supported primitive features. Keep circular
section checks unknown under unsupported elliptic/sheared transformations.

Profiles use explicit polygon coordinates: extrusions are X/Z sections centered
along local Y, and full revolves use radius/Y about that same axis. Sweeps are
constant-radius capsule unions along a 3D polyline. Keep local operator
measurements separate from transformed/Boolean solid measurements. Do not call
a declared profile datum a geometry-derived cylinder feature.

Use backend="mesh" for curved diagnostics and retain its version-2 frame,
resolution and mesh digest. Intersect the complete root before attributing a
named part. Numeric ties and uncertain ownership stay ambiguous/unknown. Glass
is opaque in these diagnostic images; never pass a refracted beauty pixel as
though it belonged to the sampled diagnostic surface. Keep the analytic box
backend's separate scope and compatibility intact.

When changing profiles, sweeps or curved picking, run the profile study builder
and pixel replay. Real Blender mesh parity is scoped to resolved triangle hits;
unverified ambiguous pixels keep its overall status unknown. When changing
glass rendering, run check_glass_transmission.py and preserve its reopened
shader-socket evidence and controlled IOR comparison. Cavity shells must retain
inward-to-void winding; independent outward repair per shell adds void volume.

`python scripts/modeling_benchmark.py` exercises public construction and measured
translation repairs across three non-stair assembly families. It is a scripted
engineering exercise, not a model success-rate benchmark. The actual rotor joint
audit in `scripts/check_showcase_joints.py` uses evaluated triangles for face
seating and full-rotation radial clearance; preserve source/scene hashes and
unrelated geometry when changing the showcase.

Native Cycles rendering refines sampled material boundaries on the existing
triangle surface. When changing that stage, preserve the native scene and camera
for comparison, check shared-edge topology and surface preservation, and retain
its probe/work/coordinate-precision limits. A cleaner material edge does not
prove that the underlying sampled geometry or every material island is exact.

Access routes add foot-support, rise/going, continuous-strip support and swept
width/headroom checks. Only each segment's current and next supports are exempt
from clearance. A later floor can block earlier headroom. Keep generic unknowns
visible and run the actual Blender context audit before claiming the surrounding
showcase geometry clears a route.

The tool must not repair a test by removing its constraints, hiding parts,
loosening tolerances, or changing unrelated geometry. A contact is a geometric
relationship; it is not a load-bearing, stability or accessibility certificate.
Do not claim that a sampled miss proves arbitrary geometry is collision free.

## Validation

Run `python -m unittest discover -s tests -v` for geometry, spatial checks,
transactions, HTTP and real MCP subprocess tests. Run `npm ci --ignore-scripts`
and `npm run test:studio` when changing editor behavior or its server contract.
The DOM tests do not prove live browser layout.

`python scripts/replay_pixel_repair_trial.py` replays the recorded pixel-guided
rail repair through the public tools and verifies that stale frames reject.
This checks a recorded decision; it does not rerun an LLM or measure a success rate.

`python scripts/agent_benchmark.py` reproduces the deliberately broken stair
assembly, repairs it through the public API, and saves matched diagnostic views.
It is a scripted policy, not an LLM success-rate benchmark.

`python scripts/showcase_access_benchmark.py --native-only` checks the real access
assembly and a guarded blocked-entry intervention. With Blender installed, omit
`--native-only` to replace access in the saved historical scene, audit evaluated
mesh parity and surrounding objects, and render matched before/after views. The
historical `Tide_Engine.blend` remains the baseline; large repaired `.blend` files
are reproducible outputs, not checked-in evidence.

When changing shared camera math or the Blender camera bridge, run
`python scripts/check_camera_parity.py --blender blender`. It renders and reopens
real Blender scenes, compares world rays, and records a small report. Blender is
optional for the ordinary test suite.

When changing exact diagnostics or their mesh reference, run
`scripts/check_diagnostic_parity.py` on the saved repaired Blender scene with
both cameras in `artifacts/visual-diagnostics/`. It compares native rays against
actual assembly triangles in float64. Keep Blender BVH precision findings and
full-context traversal limits visible. Overall `unknown` exits 1 even when
every unambiguous native pixel agrees; never erase ties to obtain a pass.

Keep reports honest about the backend, CPU device, denoising availability,
sampling resolution, resource budgets and limits of the checks. Keep large
temporary meshes, Blender files and runtime dependencies out of git.
