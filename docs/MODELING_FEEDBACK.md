# Build, connect and review geometry

[Project home](../README.md) · [Agent API](AGENT_TOOLS.md) · [Feature map](FEATURES.md)

Tide Forge 0.5 extends the agent workflow beyond the service stairs. Agents can
append named primitives or complete Boolean subtrees, declare their intended
connections, read world-space errors and submit a guarded repair. Existing
spatial and access checks remain part of the same analysis gate.

This is geometric feedback about stated design intent. It does not infer the
purpose of an object or turn a matching pair of datums into a physical fit.

## Create parts without losing their identity

`tide_construct` / `construct_document(scene, request)` returns a revised copy.
The input scene and request are unchanged. A one-child root union is a valid
starting model; its field and material are identical to its child's.

```json
{
  "expected_revision": "<revision from inspect>",
  "operations": [
    {
      "op": "add_part",
      "id": "collar",
      "role": "connection",
      "node": {"type": "cylinder", "radius": 0.4, "height": 0.25}
    },
    {
      "op": "duplicate_part",
      "source_part": "collar",
      "id": "second_collar",
      "delta": [0, 1.5, 0]
    }
  ],
  "require_constraints": false
}
```

`add_part` geometry uses the root union's local coordinates. `duplicate_part`
preserves the source placement and inherited material, then applies `delta` in
world coordinates, including under rotated and nonuniformly scaled parents.
Explicit named references remain shared references; the tool does not expand
their definitions. New parts append to the root, so existing JSON pointers keep
addressing the same geometry.

Geometry appends require a root union that is not itself registered as a physical
part. Other scenes get an actionable error; the tool does not silently regroup
the graph. Removal, arbitrary reparenting and automatic copying of constraints
are not part of this operation.

The request can also contain `add_features` and `add_constraints`, which append
new entries to `modeling.features` and `modeling.constraints`. Existing IDs cannot
be replaced. Omitted lists default to empty, but at least one addition is
required. Intent-only requests work without adding geometry, including on a
nonunion root. A single transaction validates references after all additions.

The limits are 128 operations, 256 total named parts, 512 modeling features and
512 modeling constraints, plus the existing 512 KiB document and geometry-work
budgets. `require_constraints: true` rejects the entire candidate unless every
declared relationship is proven to pass. During construction, a valid new scene
may intentionally fail its checks while the agent works on its placement.

The Studio retains scalar editing and authored JSON updates. Its local
add/duplicate/remove and Boolean-kind controls refuse scenes containing assembly,
modeling or access metadata, because local sibling edits could otherwise rebind
part IDs. Use the construction API for these scenes. The Studio does not yet
provide a visual front end for the new construction API.

## Declare features that follow the geometry

Features refer to existing assembly part IDs. The resolver applies the complete
transform chain and recalculates supported primitive features after each edit.

| Feature `type` | Extra fields | Measured construction feature |
| --- | --- | --- |
| `cylinder_end` | `side: -1` or `1` | Local-Y end center, outward face normal, separate shaft-axis direction and circular section data |
| `cylinder_axis` | None | Center, local-Y axis and circular section data |
| `box_face` | `axis: "x"`, `"y"` or `"z"`; `side: -1` or `1` | Current face center and outward plane normal |
| `sphere_center` | None | Current sphere center; not a surface point |
| `declared` | `point: [x,y,z]`; optional `direction` and `direction_kind: "axis"` or `"normal"` | A design datum in the selected part's local frame |

Every feature also has a unique `id` and a `part`. Geometry-derived features
follow unique primitive occurrences through transforms and references. Boolean
composites and repeated occurrences do not supply an invented primitive feature;
unsupported bindings remain unknown.

Declared datums allow a CSG body, housing or ornament to express its intended
attachment. They are labeled `binding: declared_intent` in inspection and
analysis. A fixed declared point does not automatically track a changed internal
dimension; it is an authored design datum. It does not prove material exists at
that location. In particular, the center of a tube opening can lie in empty space.

Points use the full affine transform. Axes use its linear transform; face normals
use the inverse transpose. Those directions differ under shear. A circular
cross-section requires its two transformed radial dimensions to agree within
numerical precision. An ellipse does not receive an averaged circular radius.

## State the relationship to check

```json
{
  "modeling": {
    "features": [
      {"id": "body_end", "part": "body", "type": "cylinder_end", "side": 1},
      {"id": "cap_end", "part": "cap", "type": "cylinder_end", "side": -1}
    ],
    "constraints": [
      {"id": "join", "type": "coincident", "a": "body_end", "b": "cap_end", "tolerance": 0.000001},
      {"id": "face_direction", "type": "aligned", "a": "body_end", "b": "cap_end", "mode": "opposed", "angle_tolerance_degrees": 0.01}
    ]
  }
}
```

This is a metadata fragment: `body` and `cap` must be named parts in the scene.

| Constraint | Required measurement fields | What the result establishes |
| --- | --- | --- |
| `coincident` | `tolerance` | Distance between two feature points is within tolerance |
| `distance` | `minimum`, `maximum` | Feature-point distance lies in the declared interval |
| `aligned` | `mode: same/opposed/undirected`, `angle_tolerance_degrees` | Feature directions have the requested angular relationship |
| `coaxial` | `tolerance`, `angle_tolerance_degrees` | Both anchor-to-opposite-axis distances and the undirected axis angle meet their limits |
| `equal_radius` | `tolerance` | Two supported circular construction sections have equal radii within tolerance |

Constraints have unique `id` values; `a` and `b` select distinct feature IDs.
Dimensions use scene units and angles use degrees. Measured results retain
numerical uncertainty: a result too close to a threshold can remain unknown.

An axis can align while insertion depth remains free. A point can coincide while
orientation remains free. Equal radii do not establish a shaft/bore clearance,
and mating datums do not establish fluid continuity, load capacity or complete
surface contact. Use spatial constraints and actual-mesh checks where those
separate questions matter.

## Read feedback and repair

`tide_feedback` / `feedback_document(scene)` aggregates failed and unknown
relationships, their measurements, affected parts and declared-coverage gaps.
It reports `complete_design_proof: false` and keeps the analysis result's scope
explicit. An unconstrained model has not passed a design review.

When justified, a failed point-coincidence or supported spatial gap result
provides an **unaccepted translation candidate**. Its request contains the
current revision and `require_constraints: true`. The agent must submit it to
`tide_edit`; the edit can still reject it because of another relationship.
Candidates never remove geometry, rewrite intent or widen tolerances.

```python
from forge_core.agent import feedback_document, apply_transaction

feedback = feedback_document(scene)
for finding in feedback["findings"]:
    print(finding["message"], finding["constraint"]["evidence"])

# Review the candidate and its scope before selecting one.
candidate = feedback["candidates"][0]
result = apply_transaction(scene, candidate["request"])
scene = result["scene"]
```

A feature pass cannot erase a spatial or access unknown. The combined analysis
and guarded-edit gate include every domain. Adding a new unconstrained part is
also visible in the feedback coverage rather than being presented as a complete
scene proof.

CLI and HTTP equivalents:

```bash
python -m forge_core construct seed.json construction.json --output built.json --report construction-result.json
python -m forge_core feedback built.json
python -m forge_core edit built.json repair.json --output repaired.json
```

POST `/api/construct` accepts `scene` and `request`; POST `/api/feedback` accepts
`scene` and optional `resolution`. The existing loopback, request-size, finite
JSON and work limits apply. Stale revisions return HTTP 409. The CLI feedback
command returns exit code 1 for failed or unknown declared checks, 0 for passed
or unconstrained checks, and 2 for invalid input. Always inspect the status.

Exact pixel picking still covers complete box assemblies. The new feature
measurements work with the stated curved-primitive and declared-datum bindings;
they do not expand the exact pixel backend to arbitrary curved geometry.

## Reproduce the exercises

```bash
python scripts/modeling_benchmark.py
python -W error -m unittest discover -s tests -v
npm run test:studio
```

The [exercise report](../artifacts/general-modeling/exercises/report.json) records
12 cases across round connections, a shaft and CSG hub, and a composite ornament
on a mount. Names, dimensions, transforms and initial displacements vary. Each
case constructs the new part and intent through the public API, derives its
translation only from public feedback, preserves unrelated geometry and intent,
and rejects a stale revision. These are scripted engineering exercises, not a
model success-rate benchmark or a general collision certificate.

### A complete new model

The [Meridian desk telescope](../examples/feedback_instrument.json) is a native
13-part assembly: a base, trim, pedestal, fork, hollow barrel, collars, lens
display disk, eyepiece, saddle, pins and knobs. Its builder starts from one part
and submits all 12 additions through the public construction tool.

```bash
python scripts/build_feedback_instrument.py --render --blender blender
```

The [recorded exercise](../artifacts/general-modeling/instrument/report.json)
displaces the rear collar. A repair routine reads inspection and feedback,
ranks the measured candidates, and submits a guarded translation without a
stored target coordinate. The result changes 15/17 passing relationships to
17/17, preserving all 12 other parts and every declaration. Of 27 resolved
features, 23 are explicitly declared datums and four derive from primitive
geometry. The renders retain one camera for each before/after comparison.

Image review remains a separate part of this workflow. The first rendering
exposed a shallow lens seat, a camera that hid the eyepiece, and jagged material
boundaries. The first two prompted a recorded visual refinement; the material
edge problem prompted a separate renderer investigation. Passing the connection
checks did not imply that the image or every surface was correct.

### Refine material boundaries without changing the model

The native Cycles bridge now refines the existing triangle surface where
sampled material labels disagree. Shared edges split consistently, keeping the
mesh closed when the input is closed. New face labels still come from the
original native field; Boolean cuts, group overrides and first-child ties keep
their existing semantics. The bridge interpolates the original Blender smooth
normals through the new vertices to avoid recalculating shading from a different
triangle layout.

`render_cpu.py --material-refinement 3` is the default. Zero disables this
stage for a direct comparison. Refinement stops at its level, triangle, probe
or coordinate-precision limit and reports why. Default additional-work limits
are 750,000 total output
triangles, 2,000,000 sample points and 128,000,000 primitive evaluations. A base
mesh already above the triangle limit remains intact and skips refinement.

This stage changes material tessellation, not the underlying sampled surface.
Increasing mesh-grid resolution remains a separate choice for silhouettes,
thin walls and small geometric details. Finite material probes can miss small
islands, and each final triangle still receives one material. Metadata retains
the unresolved approximation rather than claiming an exact boundary proof.

The historical lens uses an opaque reflective material; the native material
bridge did not expose transmission in version 0.5. Version 0.6 adds glass
controls, while this example keeps its opaque disk. This is a visual model with declared
construction relationships, not an optical design or a fabrication drawing.

## Defects in the actual Tide Engine

The [actual-mesh joint report](../artifacts/general-modeling/showcase-joints.json)
records seating gaps at both rotor assemblies and a blade/casing penetration
witness in each original casing. The corrected build seats the casing, bolt
heads and rear ring, and uses the existing flange bore as the casing's bore.

The reusable checker measures evaluated world triangles. Seating needs an actual
lateral surface-contact witness for every disconnected fastener. Rotation
clearance uses a conservative radial envelope over the complete projected casing
triangles. A failed clearance bound remains unknown unless an actual penetration
witness establishes a collision.

The [saved-scene access audit](../artifacts/general-modeling/showcase-joints-access.json)
checks that the repaired machinery preserves the working service route. These
records concern the repaired scene; earlier full-context records retain their
original scene hashes.
