# Independent public CLI repair trial

## Outcome

I repaired one native service bridge rail through one guarded public CLI transaction. The rail now spans its existing two posts and the stair entry is open. The final public replay passes all 223 checks: 173 access checks and 50 spatial checks, with no failures or unknowns.

The first completed analysis run had 219 checks. The parent agent subsequently notified me that the route checker was receiving a separate turn-clearance fix. I retained the initial evidence, waited for the stable-code signal, and replayed the unchanged transaction through the public CLI. The original and final repaired scene files are byte-identical. The geometry repair was already derived and applied before that notification.

| Tool stage | Input pass / fail / unknown | Repaired pass / fail / unknown | Total checks |
| --- | --- | --- | ---: |
| Original trial | 218 / 1 / 0 | 219 / 0 / 0 | 219 |
| Final stable-code replay | 222 / 1 / 0 | 223 / 0 / 0 | 223 |

Final scene: `repaired.final.json`. Final reports: `final.before.analysis.json`, `final.transaction-result.json`, `final.after.analysis.json`, `final.after.inspect.json` and `final.verification.json`.

## Evidence boundary

The only project documents I read were `AGENTS.md` and `docs/AGENT_TOOLS.md`. I obtained scene information through public `python -m forge_core.cli` schema, inspect, analyze, edit and preview commands. I did not read native scene JSON directly, implementation code, generators, canonical scenes, legacy scenes, parent reports or reference solutions. The helper scripts read saved public CLI responses; they do not import Tide Forge internals.

The source scene remains at `artifacts/showcase-access/blocked-entry.json`. Its SHA-256 was identical before and after the repair:

`1148bf902d504ff1882d177995ae65e13f9b03b7d3dddd43a5ce43b994c1139c`

Input scene revision: `31dfa0dbbcf5a0e22bd51b9da4cbaa931ad774bc23a9aa1435758fb234ebc278`.

Repaired scene revision: `11f2314984ae7e26e8446a0e1d512ece476e3ecd9f5ee9e092186aaacd80eb3f`.

Both the initial and final repaired scene files have SHA-256 `698efc9cd7ebd44c0593521bb69e0632d46343c63bd9898305ec308da6729fe4`. The final source hash check also confirmed the input file remained unchanged. The parent supplied stable checker file fingerprints; these are preserved with their provenance in `source-provenance.json`. I did not read or hash implementation files, and I do not claim an exact fingerprint for the initial tool checkout.

## Diagnosis and repair rationale

The first analysis identified `lower_to_intake/segment/40/clearance` as the only failing check. Its blocker was `upper_deck_rail_front_0_high`. Segment 40 crosses from `landing_top` to `upper_deck` at x = 3.2. Its declared 0.3-wide corridor occupies x = 3.05 to 3.35, with headroom from just above z = 4.2975 to z = 4.9975.

Public inspection showed the high rail at `/root/children/3` spanning x = 2.8 to 3.5, y = -0.9968 to -0.9728, and z = 4.628 to 4.652. It therefore crossed the entry corridor. The existing endpoint posts were centered at x = 2.8 and 2.9. The adjacent mid rail already ran between those posts, and the existing west return continued from x = 2.9 to 2.96.

I derived the high rail length from the two post centers, 2.9 - 2.8 = 0.1 scene unit, and its center from their midpoint, (2.8 + 2.9) / 2 = 2.85. One `set` operation changed only its center.x and size.x. The exact floating point values returned by public inspection were retained in `transaction.json`. Rail height, cross section, material and rotation stayed unchanged.

The transaction used the inspected `expected_revision` and `require_constraints: true`. The CLI accepted it on the first attempt and wrote `repaired.json` and `transaction-result.json`. I then independently inspected and analyzed the saved output.

## Guard continuity and preservation

Arithmetic checks on the exact box bounds returned by public inspection establish the following:

| Guard region | Mid rail coverage | High rail coverage |
| --- | --- | --- |
| West of stair entry | x = 2.8 to 2.96 | x = 2.8 to 2.96 |
| East of stair entry | x = 3.44 to 7.3 | x = 3.44 to 7.3 |

The repaired high rail ends at the two existing post centers. Each endpoint intersects its post by approximately 0.012 in x, 0.024 in y and 0.012 in z. The rail joins the existing west return at x = 2.9. The east guard and returns were already continuous and were not edited. The intended entry remains between x = 2.96 and 3.44, with the existing corner posts protruding into that span as before.

`verification.json` records equality checks on all saved public inspection responses. Only `/root/children/3` changed, and only its `center` and `size` fields changed; within those arrays only the x values changed. All 200 part IDs, paths and roles remain. All 199 unrelated parts retain their bounds and parameters. Node count remains 201. The 50 spatial constraint declarations, complete access-route declarations and geometry header are identical before and after. No rail was deleted, hidden or moved to an unrelated location.

Guard continuity is a geometric check derived from the reported exact box bounds. It is not a new hidden constraint, and I did not modify or supplement the source declarations to manufacture an analysis pass.

## Matched previews

All images use the public NumPy CPU ray marcher at 256 × 192, 49,152 rays, without GPU rendering. Each before/after pair has identical resolved camera metadata. Front and top after previews reuse the resolved camera from their corresponding before preview. The oblique pair uses one explicit camera file; the returned resolved cameras compare equal.

| View | Before unresolved rays | After unresolved rays | Use |
| --- | ---: | ---: | --- |
| Front | 732 | 731 | Background guards overlap the entry in projection, so this view cannot establish the opening |
| Top | 951 | 957 | Shows the rail crossing before and the open entry after |
| Oblique | 0 | 0 | Shows the entry and remaining guards together |

The oblique pair is the clearest visual evidence. Its recorded render times were 18.539 and 18.946 seconds. The front/top views reached 96 steps for some rays; their unresolved counts are retained. A resolved preview still does not prove arbitrary geometry is collision-free. The access conclusion rests on the CLI's geometric checks.

Files: `before.oblique.png`, `after.oblique.png`, `before.top.png`, `after.top.png`, `before.front.png`, `after.front.png`, their `.preview.json` metadata, and the explicit camera JSON files.

## Transcript and reproducibility

`transcript.jsonl.gz` is a deterministic gzip archive (mtime = 0) of the original verbatim raw JSONL command trace. It contains exact command arguments, working directory, UTC start times, actual stdout/stderr and exit codes for every public CLI command. Decompression was verified byte-identical to the original bytes before removing the redundant uncompressed JSONL. `trace-index.json` retains raw and compressed hashes, lengths and per-command stdout/stderr hashes. `transcript.txt` is a readable command/timestamp/exit-code index with stdout artifact references and hashes; large JSON bodies remain in their evidence artifacts and the compressed original trace. The initial and final input `analyze` exit codes 1 are preserved with their failed-check evidence. There were no rejected edit attempts. Inspection and analysis outputs were saved in full before producing compact derived summaries.

`run_command.py` records commands, `derive_transaction.py` derives the one-operation transaction from public inspection, `verify_evidence.py` compares inspection outputs and guard endpoints, and `verify_previews.py` compares camera metadata. These helpers are confined to this artifact directory. `compact_trace.py` performed the verified archive/index conversion only after all commands finished. The original recorder remains available for replay and creates new uncompressed logs when invoked. The transcript does not claim to be a shell-session screen recording; one-time directory/script setup, image-viewer calls and final evidence packaging are not public CLI calls.

`verify_final_replay.py` confirms final check totals, identical inspection output, identical edit changes and output revision, unchanged source hash and byte-identical repaired scene hashes. `commands.txt` lists recorded commands in UTC start order with their real exit codes. `manifest.json` contains hashes and sizes for all evidence files, excluding itself and the recorder's transient lock file.

## Tool observations and remaining limits

The public documentation read during this trial describes a 128-part limit, while the public CLI accepted and inspected this 200-part input. The schema advertises route analysis, but the read documentation's constraint table does not describe that route contract. The CLI responses supplied enough measurements to complete this repair; the documentation and schema should be reconciled by the project owner.

The route covers named assembly parts only. External meshes need a separate context audit. The declared scene has no physical unit scale, and the geometric route model does not establish human motion, building-code compliance, structural load capacity, stability or a path to the foundation. The preserved initial report contains these limitations. No claim is made about a renderer other than the named CPU preview backend.

This is one independent agent repair trial. It is not a measured general agent success rate. The checker changed during the session, so the original and final tool results must remain labeled separately.
