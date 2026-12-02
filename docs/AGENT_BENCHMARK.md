# Agent placement benchmark

This benchmark checks whether Tide Forge's new tools can close a useful loop:
inspect named parts, measure geometric defects, apply a targeted transaction,
check the result, and render the same views before and after.

The fixture is a native JSON stair assembly. It does not use the separate
procedural Tide Engine showcase or Blender objects. It has **21 identified
parts** and **34 explicit constraints**. Constrained parts are exact,
axis-aligned boxes, so this first acceptance test has known geometric answers.

## Reproduce

From the repository root, after installing `requirements.txt`:

```bash
python scripts/agent_benchmark.py
python -m unittest discover -s tests -p 'test_agent_benchmark.py' -v
```

The script writes its report, full before/after analyses, repair request,
repaired scene, eight PNG previews and a contact sheet into
`artifacts/agent-benchmark/`. `--output PATH` selects another directory.
The recorded command sequence is replayable without network access or a model.

## Deliberate defects and expected evidence

The staircase rises along +Y; Z is up. Each step has a 0.30 m run and a
0.18 m rise. The fixture's units are declared as metres. This is a geometry
exercise, not a load-rated stair design.

| Injected edit | Geometric result | Expected failed checks |
| --- | --- | --- |
| Move `step_04` 0.12 m toward the preceding step | 0.12 m penetration into `step_03`; 0.12 m gap before `step_05` | Preceding pair's non-overlap and contact checks; following pair's contact check |
| Move `landing` 0.35 m away from the stair | 0.35 m gap at the top step; 0.10 m gap from the near posts | Top step/landing contact; left and right near-post contact |

The broken scene must produce **six failures and zero unknown results**.
The repaired scene must produce **34 passes, zero failures and zero unknown
results**. The other 19 nodes must remain byte-for-byte equivalent as JSON
objects. Top-level metadata, materials, constraints and bounds must also stay
unchanged.

The repair policy reads bounds from `inspect_document`. It places the displaced
step in the one-step-wide interval between its two neighbors, then aligns the
landing's entry face to the final step's exit face. It submits two world-space
translations in one revision-checked transaction, with
`require_constraints: true`. The policy refuses to guess if the neighboring
interval has the wrong width.

After the transaction, a separate reference scene supplies the expected field
values at more than 9,000 deterministic probe points. That comparison checks
geometry itself rather than trusting a successful transaction response.
Tests also repeat the repair with four other displacement pairs, reject an
incomplete repair, reject a stale revision, and verify deterministic previews.

## Render evidence

The four views are `iso`, `right`, `front` and `top`. The script resolves each
camera once from the broken scene and passes that exact camera to the repaired
scene. Bounds, image dimensions, camera projection and framing remain fixed.
The report records each image's SHA-256 hash and the resolved camera. The
contact sheet labels the before and after views.

These images come from the native NumPy CPU preview. They show actual source
geometry and are not synthesized illustrations or Cycles path-traced renders.
The CLI and renderer can use the same camera contract for subsequent Cycles
work.

## What this demonstrates

The workflow gives an agent stable part identifiers, quantitative defects,
scoped edits, stale-edit protection, a constraint gate and repeatable views.
The deliberately joined guardrail pieces also show why every overlapping CSG
primitive must not automatically count as a modeling error. A scene needs
explicit intent about which relationships should hold.

This is a **task-specific deterministic tool policy**, not a measured success
rate for an unconstrained autonomous agent. The repair knows the relevant
neighbor relationships; it does not infer arbitrary design intent. Contact
means geometric touch. It does not establish sufficient bearing area,
strength, accessibility or structural safety. Passing the fixture certifies
only its declared checks, not the whole scene or all future models.

Curved and rotated parts require separate adversarial tests of the spatial
analyzer. A sampled search that finds no overlap is not a proof of absence;
those checks must retain an unresolved result when the available evidence
cannot certify the relationship.
