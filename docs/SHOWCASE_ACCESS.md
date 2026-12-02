# Agent-controlled access in the Tide Engine

The service stairs, bridges, landings, posts and rails now share one native JSON
source with the agent tools and the Blender showcase. The surrounding sculpture
keeps its original geometry, materials and lights.

![Matched access comparison](../artifacts/showcase-access/access-comparison.png)

## What changed

The original diagonal stair entered the upper bridge through uninterrupted
rails. Its 22 elevation increments also implied roughly 297 mm rise at the
showcase's stated scale of three metres per scene unit. These were concrete
geometry problems visible in the original scene, rather than defects inferred
from its visual style. The actual saved-mesh audit reproduces intersections
with the upper front rails.

The replacement uses two flights with 18 risers each, a bottom entry landing,
a middle turn landing, and a top landing connecting to an opening in the upper
bridge. Twelve landing posts meet the known foundation top and the undersides
of their landings. Field witnesses test tread/stringer and post/stringer joins.
The bridges retain their original footprint and walking height. Continuous
box decks replace the original open grating; this is an intentional geometry
change recorded in the source metadata.

| Property | Repaired geometry or declared target |
| --- | --- |
| Controlled parts | 200 individually named boxes |
| Rise per step | 181.67 mm |
| Going per tread | 300 mm |
| Tread width | 1.44 m |
| Required clear route width | 900 mm |
| Required headroom | 2.1 m |
| Maximum permitted rise in this test | 195 mm |
| Minimum permitted going in this test | 270 mm |
| Route stations | 43 |
| Unrelated original scene objects retained | 200 |

These are declared geometry targets. This fictional sculpture has not received
a structural calculation or building-code review. In particular, a post meeting
a foundation does not establish that its height, section, bracing and connections
can carry the intended loads.

## What the tools can now check

The agent receives stable part IDs, editable parameter paths, actual world
geometry, route intent and a scene revision. The combined analysis checks
pairwise spatial relationships plus foot support, rise/going, full-width
projected support, swept headroom and turns. Guards reject a transaction if any
declared result fails or remains unknown. The agent cannot repair a report by
editing route dimensions, deleting constraints or hiding parts.

This separates several questions that an image alone cannot settle:

1. Does the tread exist at the station's declared location and height?
2. Can the requested foot rectangle fit on its actual top face?
3. Do the two successive surfaces cover the whole walking strip, with a
   permitted change in elevation?
4. Does the required width/headroom space clear every other named part,
   including later floors and landings?
5. Do the actual rendered meshes match those native parts, and does the
   surrounding Blender scene also clear the route?

Straight segments use exact convex box tests in native analysis. Turns use a
conservative enclosure around the rotating upright width section: complete
separation proves clearance; an enclosure intersection alone remains unknown.
Generic unsupported geometry also stays unknown. This is a geometric route
model, not a simulation of an articulated person.

## Evidence and independent checks

The [full benchmark report](../artifacts/showcase-access/report.json) records
the exact current counts, implementation hashes, source scene revision, CPU
render settings and matched camera metadata. Its related files include:

| Evidence | File |
| --- | --- |
| Native repaired scene and all checks | [native-after.json](../artifacts/showcase-access/native-after.json) |
| Local suite: 180 Python tests and seven DOM tests | [verification.json](../artifacts/showcase-access/verification.json) |
| Actual repaired mesh parity and full context | [context-after.json](../artifacts/showcase-access/context-after.json) |
| Actual original rail obstruction witnesses | [context-before.json](../artifacts/showcase-access/context-before.json) |
| Preserved unrelated objects and geometry hashes | [replacement.json](../artifacts/showcase-access/replacement.json) |
| Guarded single-rail repair | [entry-repair-result.json](../artifacts/showcase-access/entry-repair-result.json) |
| Matched frontal view | [front-comparison.png](../artifacts/showcase-access/front-comparison.png) |
| Full shell regeneration and fresh showcase build | [fresh-build.json](../artifacts/showcase-access/fresh-build.json) |

The actual-scene audit proves every controlled box's eight corners, closed
boundary and six complete faces. It evaluates all render-visible context
objects, including curves and supported modifiers. Tags identify the intended
mapping; tags alone never establish parity. The matched renders use Cycles CPU,
960 × 720 pixels, 64 samples, the same seed, cameras, lights and display transform,
with no denoising. They are real renders of the evaluated scene.

The final native result is **223 passed checks**: 50 spatial checks and 173
access checks. The actual repaired scene has 388 render-visible collider
objects. Its 42 straight segments and four turn enclosures produce 17,762
non-support pairs, all proven separated, plus 86 explicit support exemptions.
All 200 controlled components match their native box boundaries, with maximum
corner discrepancy about 3.07 × 10⁻⁷ scene units. The full fresh build from
`build_sdf.py` and `build_scene.py` also passes the same strict context audit.

The legacy native scene uses rectangular diagnostic enclosures for round rails
and original tread/deck placements. Its walking grates remain unsupported in the
native footprint proof. Its actual saved scene has no verified part tags, so
the baseline audit retains unknown native parity and cannot exempt the original
treads as proven supports. Do not treat its aggregate collision count as a
like-for-like defect count. The named upper-front-rail triangle witnesses show
the original obstruction directly.

The scripted intervention restores one rail across the repaired entry, checks
that clearance fails, and repairs its center and length through the public
revision-guarded edit API. The other 199 parts and all intent remain identical.
A separate fresh-agent trial uses the public CLI and records its decisions and
commands in [showcase-agent-trial](../artifacts/showcase-agent-trial/). That is
one observed task, not a measured general success rate.

## Reproduce the work

The source and both diagnostic variants regenerate from the shared builder:

```bash
python -m forge_core.showcase_access
python -m forge_core.cli inspect examples/tide_access_repaired.json
python -m forge_core.cli analyze examples/tide_access_repaired.json
python scripts/showcase_access_benchmark.py --native-only
python -m unittest discover -s tests -v
```

With Blender installed, reproduce replacement, actual-mesh audits and both
matched view pairs:

```bash
python scripts/showcase_access_benchmark.py --blender blender
```

The complete run uses the checked-in historical `Tide_Engine.blend`. It removes
only the legacy access object families, constructs the exact native boxes,
verifies that retained context geometry/material assignments and lights have
not changed, and saves a temporary repaired scene for independent reopening.
The temporary large `.blend` is deleted after the run. Reports and PNGs stay in
`artifacts/showcase-access/`. The historical baseline remains untouched.

To keep a repaired `.blend` for editing:

```bash
blender -b Tide_Engine.blend --python-exit-code 1 \
  --python scripts/showcase_access_blender.py -- replace \
  --scene examples/tide_access_repaired.json \
  --output-blend renders/Tide_Engine_access.blend \
  --report renders/access-replacement.json
```

`build_scene.py` also uses this same native assembly for a complete fresh build.
It saves to `renders/Tide_Engine_access.blend` by default. The source scene,
generated historical baseline, and new evidence therefore have explicit roles;
opening the historical file does not silently show the new geometry.

See [the tool contract](AGENT_TOOLS.md) for the route schema and agent commands,
and [the independent audit contract](SHOWCASE_REVIEW.md) for proof strength,
unknown results, numerical tolerances and unsupported Blender features.
