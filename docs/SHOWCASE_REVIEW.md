# Verifying access in the actual Tide Engine scene

The native access model and a rendered scene must agree before a clear native
route means anything about the image. `scripts/audit_access_context.py` opens
that question explicitly: it reads an already saved Blender scene, evaluates its
visible geometry, checks the native component mapping, and tests the declared
walking corridor against the full surrounding scene.

```bash
blender -b artifacts/showcase-access/repaired.blend \
  --python scripts/audit_access_context.py -- \
  --scene examples/tide_access_repaired.json \
  --output artifacts/showcase-access/context.json
```

The output file is a report. The audit does not save or alter the Blender source.
Use the actual saved scene from the showcase builder; a separate clean test
assembly would omit the shell, machinery, technicians, control pedestal and
remaining bridge supports.

## What must agree

Each controlled object carries `tide_part_id`, `tide_component_index`, and
`tide_access_revision`; the Blender scene carries the same revision. These tags
identify geometry but do not prove it. The audit independently checks each
evaluated mesh against the expected native box: eight matching corners, twelve
distinct triangles, a closed boundary, and two triangles on each of its six
faces. A shifted corner, missing face, hidden component, duplicate component,
stale revision or undeclared tag fails parity. Geometric bevels are deliberately
absent from the controlled repaired boxes.

The report records the original `.blend` hash, native scene file hash, canonical
scene revision, implementation hashes, every collider ID, and a hash of each
evaluated world-space triangle mesh. It also records all excluded objects and
unresolved geometry. Changes to the sources during the audit invalidate its
overall result.

## What clearance means

The audit imports the same `access_corridors` helper used by native access
analysis. For each pair of stations, it sweeps the declared width and upright
headroom along the straight segment between their actual walking top heights.
At each direction change it also checks an upright square enclosure centered on
the station. This square encloses the width section throughout its rotation;
the straight segments alone can miss a post near the outside of a turn.

The report includes each complete convex volume, its `kind` (`segment` or
`turn_enclosure`), and its supporting part IDs. Only parity-proven components of
the current and next supporting parts are excluded for a straight segment. A
turn excludes only the supporting part at that station. Other treads, other
landings, rails, posts and all untagged context objects still participate. Read
the report's `coverage.segments`, `coverage.turn_enclosures` and pair counts for
the actual tested scene; they are calculated from the shared geometry.

The checker uses the complete evaluated mesh, including curve bevel geometry
and enabled modifiers. It does not use Blender's sometimes loose curve
`bound_box` property or a finite cloud of sample points.

| Evidence | Result |
| --- | --- |
| Disjoint conservative bounds of the complete evaluated mesh and corridor | Pass for that pair |
| An evaluated triangle intersects an exact straight-segment corridor interior | Fail with triangle ID and an interior witness |
| All triangles are separated, and a corridor point lies outside the object's bounds | Pass; the whole corridor cannot be contained in that solid |
| A closed convex evaluated solid contains an exact straight-segment corridor | Fail with a containment witness |
| The complete turn enclosure is separated from an evaluated object | Pass; the enclosed rotation also has clearance |
| An evaluated surface intersects a conservative turn enclosure | Unknown with an enclosure witness; the smaller actual rotation sweep may still be clear |
| Surface contact within numerical tolerance, unresolved nonconvex/open containment, or exhausted work budget | Unknown |
| Render instancing, particles, Geometry Nodes, unsupported surfaces, different viewport/render modifier geometry, or render displacement | Unknown; never silently omitted |

The complete mesh bounds and corridor geometry make every broad-phase separation
reproducible. Detailed results are retained for pairs that need triangle or
containment checks. Numerical tolerance is recorded separately from the native
route's chosen dimensions.

## Original scene and repaired scene

The original staircase rises 2.18 scene units in 22 increments, about 0.297 m
per increment at the showcase's stated three metres per scene unit. It enters
the middle of the upper bridge, whose front rails originally have no opening.
The original steps overlap in horizontal projection, but their different
heights mean that fact alone does not establish a solid collision.

`examples/tide_access_legacy.json` records the original positions and conservative
enclosures for round members. It is useful for native diagnostics, but its
enclosures are not the original evaluated surfaces. Audit the original saved
scene with the explicit baseline option:

```bash
blender -b Tide_Engine.blend \
  --python scripts/audit_access_context.py -- \
  --scene examples/tide_access_legacy.json \
  --allow-untagged-baseline \
  --output artifacts/showcase-access/context-before.json
```

That option preserves `unknown` native parity. It can reveal a real obstruction,
but it cannot certify that the legacy native model and saved Blender mesh agree.
Do not treat it as a way to bypass parity for the repaired scene.

The repaired source has two 18-riser flights, intermediate and entry landings,
an opening in the upper bridge's front rail, and explicit platform supports.
It retains the original bridge footprints and walking top heights. Continuous
box decks replace the original grate gaps; this change is recorded in the
source's design metadata. The route starts near the right end of the lower
promenade and ends on the upper bridge. It does not claim to audit every possible
path across either bridge or to exclude moving occupants elsewhere.

These are geometric checks against declared design targets. They do not prove
structural strength, handrail adequacy, building-code compliance, or a human's
complete walking and turning motion. Keep native rise/going/support results,
full-context clearance results and matched renders together when reviewing a
change.

## Adversarial coverage

`python -m unittest discover -s tests -p test_access_context.py -v` tests thin
crossing surfaces with no vertex inside the corridor, complete solid
containment, ambiguous open surfaces, exact boundary contact, false broad-phase
candidates, exhausted work budgets, stale tags, altered geometry with unchanged
bounds, incomplete box faces, duplicates, and unregistered context obstacles.
It also verifies that an unrelated floor is not exempted just because it belongs
to a route, and that a mutated supporting object cannot use its tag to escape
collision checks. Turn regressions cover a post missed by both straight segments
and a square-corner hit outside the actual rotation disk; neither may become a
false clear or an unjustified collision verdict. The ordinary unit suite does
not replace a real saved-scene audit.
