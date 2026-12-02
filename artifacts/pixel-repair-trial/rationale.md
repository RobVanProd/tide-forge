# Independent pixel-to-repair trial

## Result

One independently derived guarded edit cleared the blocked upper service-deck entrance. The first candidate was accepted; **1 attempted, 0 rejected, 1 accepted**. This is one recorded trial, not a success-rate benchmark.

| Check domain | Before | After |
| --- | --- | --- |
| Spatial | 50 pass, 0 fail, 0 unknown | 50 pass, 0 fail, 0 unknown |
| Access | 172 pass, 1 fail, 0 unknown | 173 pass, 0 fail, 0 unknown |
| Combined | 222 pass, 1 fail, 0 unknown | 223 pass, 0 fail, 0 unknown |

## Evidence and repair

The public command `python -m forge_core pick artifacts/showcase-access/blocked-entry.json --frame artifacts/visual-diagnostics/blocked-access.diagnostics.json --pixel 98 28` returned a unique exact hit on `upper_deck_rail_front_0_high`, at `/root/children/3`. Inspection and analysis independently tied that part to the only failing check: `lower_to_intake/segment/40/clearance`.

The entrance corridor runs from `[3.2, -1.35, 4.2975]` to `[3.2, -0.74, 4.2975]`, with declared width 0.30 and headroom 0.70. Its x extent is 3.05–3.35. The picked rail spanned x = 2.8–3.5 and crossed the corridor. The neighboring mid rail spans x = 2.8–2.9, matching the existing post centers at 2.8 and 2.9. I used those nearby parts to infer the intended short rail span.

The transaction changes only the picked rail's x center from 3.15 to 2.85 and x size from 0.7 to 0.1. Its new x extent is 2.8–2.9, giving 0.15 scene units of separation from the corridor. The y/z coordinates, thickness, material, rotation and part identity remain unchanged. The transaction copies the inspected revision into `expected_revision` and sets `require_constraints: true`.

The recursive scene comparison found exactly two changed scalar fields. All **199 unrelated parts** remain identical. All 200 parts, 50 spatial constraint declarations, the complete access route and all other scene content are preserved. The original source file remains unchanged.

## Diagnostics and revision guard

Both diagnostic bundles use the original camera and 256 × 192 dimensions. The regenerated before frame equals the supplied frame; the regenerated before parts image has the same SHA-256 as the supplied PNG. Every new bundle file matches its manifest hash and byte count.

The after bundle reports complete native geometry coverage, with 8,989 unique-hit pixels, 80 ambiguous boundary pixels, 40,083 background pixels and zero unknown pixels. Complete geometry coverage does not mean every pixel has a unique hit.

Picking the repaired scene through the old input frame was refused with CLI exit code 2 and `stale_revision`. Picking `[98, 28]` through the newly generated frame returns `background`, consistent with removal of the obstruction along that camera ray. The separate post-edit analysis supplies the route-clearance evidence.

## Recorded artifacts

- `action-log.json`: actual CLI commands, return codes, output paths and supporting actions.
- `input-pick.json`, `input-inspection.json`, `input-analysis.json`: public tool evidence before the edit.
- `repair-derivation.json`: failed corridor, picked geometry and neighboring rail/post evidence.
- `proposed-transaction.json`: exact revision-guarded candidate.
- `transaction-result.json`, `repaired-scene.json`: accepted transaction and new native scene.
- `final-inspection.json`, `final-analysis.json`, `trial-summary.json`: recheck, complete preservation comparison and counts.
- `matched-camera.json`, `matched-before.*`, `matched-after.*`: matched-camera diagnostics, numeric buffers and manifests.
- `stale-frame-refusal.json`, `fresh-frame-pick.json`: stale-frame rejection and valid new-frame result.

The supplied scene, manifest and parts image were copied into `input-scene.json` and `input-frame.*` for provenance. The original input manifest remains unmodified; the complete self-contained regenerated diagnostic bundles are `matched-before.*` and `matched-after.*`.

## Scope and limits

I read only the supplied scene/frame/image, allowed public tool documentation, public CLI outputs and this trial's own evidence. I did not read repaired examples, showcase build/source scripts, previous repair transactions or previous result files. No source code or remote state changed.

The evidence applies to declared native box geometry and the declared route dimensions. No Blender full-context audit or beauty render was run. It does not establish visibility through external Blender geometry, physical unit conversion, structural strength, stability or real-world guard-rail/safety compliance. Boundary ambiguity remains explicit. One successful trial does not measure general repair reliability.
