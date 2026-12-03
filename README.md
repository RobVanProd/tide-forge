# Tide Forge

**Build editable geometry. Describe its connections. Check the result.**

[![The Tide Engine: corrected service access, seated turbine housings and blade clearance](artifacts/general-modeling/showcase-after.png)](artifacts/general-modeling/showcase-after.png)

*The current Tide Engine, including corrected service access and turbine joints. Actual Blender Cycles CPU render, 192 samples, no denoising. [Render record](artifacts/general-modeling/showcase-after.json) · [Measured machinery repairs](artifacts/general-modeling/showcase-joints.json).*

[![Geometry and agent tools](https://github.com/RobVanProd/tide-forge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/RobVanProd/tide-forge/actions/workflows/ci.yml)

[Quickstart](#quickstart) · [Profiles and curved surfaces](docs/PROFILES_AND_SURFACES.md) · [Modeling feedback](docs/MODELING_FEEDBACK.md) · [Studio guide](STUDIO.md) · [Agent API](docs/AGENT_TOOLS.md) · [Roadmap](docs/FEATURES.md)

Tide Forge is a local geometry studio for people and agents. Compose shapes, cuts, blends and repeated parts; inspect their placement; then export a mesh or make a CPU render. Native JSON keeps the editable model, intended relationships and repeatable cameras together.

## What you can do

| Workflow | Working capabilities |
| --- | --- |
| Model | Polygon profiles, extrusion, full revolution, circular polyline sweeps, primitives, boolean operations, smooth unions, transforms, named references and arrays |
| Edit | Build/Check panels, point sketch controls, named construction, guarded repair, materials, scene tree, JSON and undo |
| Control with an agent | Nine tools for construction, inspection, feedback, analysis, probing, guarded edits, pixel diagnostics/picking and previews through Python, CLI, HTTP or MCP |
| Check geometry | Declared contact, separation, clearance, feature-point distance, alignment, coaxiality, equal circular radii and access routes, with evidence and explicit unknowns |
| Render and export | NumPy CPU previews; OBJ, STL, PLY and GLB meshes; Blender Cycles CPU renders with glass transmission and IOR |

The project is in active development. The [feature map](docs/FEATURES.md) separates working tools from planned work.

## Quickstart

Python 3.12 is the tested environment. Install the pinned dependencies; a GPU is not required.

```bash
git clone https://github.com/RobVanProd/tide-forge.git
cd tide-forge
python -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
```

See [installation](docs/GETTING_STARTED.md#installation) for Windows activation commands.

### Open the studio

```bash
python serve.py --port 8040
```

Open [127.0.0.1:8040](http://127.0.0.1:8040), choose a preset and edit its dimensions or material. Save the native JSON or export an OBJ. The browser shows a CPU preview; finished path-traced renders use Blender separately. See the [studio guide](STUDIO.md) for controls.

### Work through agent tools

```bash
python -m forge_core.cli inspect examples/tide_access_repaired.json
python -m forge_core.cli analyze examples/tide_access_repaired.json
python -m forge_core.cli preview examples/tide_access_repaired.json \
  --view iso --width 256 --height 192 --output renders/access-preview.png
python -m forge_core diagnose examples/tide_access_repaired.json \
  --output-prefix artifacts/local/access --view iso --width 256 --height 192
python -m forge_core pick examples/tide_access_repaired.json \
  --frame artifacts/local/access.diagnostics.json --pixel 128 96

# Start the stdio MCP server for an agent client.
python -m forge_core.mcp
```

Use the feedback loop: **construct → inspect → feedback → edit → recheck → render**. Address named parts and include the expected scene revision with each transaction. Recheck every declared relationship after an edit. The [agent guide](docs/AGENT_TOOLS.md) documents setup, contracts, evidence and failure states.

[Visual diagnostics](docs/VISUAL_DIAGNOSTICS.md) connect image pixels to named parts through analytic box or sampled curved-surface backends, with depth, normals and explicit unknowns. Inspect the pick status; a pixel can be background or ambiguous. Regenerate the frame after editing.

## Profiles, curved inspection and glass

Version 0.6 extends the complete workflow with a **vase, a handle and a bracket**.
They use a revolved wall profile, a circular sweep along a 3D path, and an extruded
L profile with Boolean mounting holes. Studio now provides point editing and
named construction, plus declared checks and guarded repairs. The material
inspector exposes transmission and refractive index; the final Cycles render
uses those values while the fast preview remains opaque.

[![Revolved glass vase, swept handle and extruded bracket](artifacts/profile-workflow/gallery.png)](artifacts/profile-workflow/gallery.png)

The [construction report](artifacts/profile-workflow/studies.json) records three
measured placement repairs and all nine declared relationships passing without
changing unrelated geometry or intent. [Pixel replays](artifacts/profile-workflow/pixel-repairs.json)
select each misplaced part from its sampled diagnostic frame, reproduce the
same repair and reject all three stale frames. These are scripted exercises,
not an LLM success-rate claim.

The curved backend intersects the complete extracted root mesh before assigning
a named part. It binds the frame to the resolution and mesh digest and preserves
ambiguous seams. Glass picks refer to the first geometric surface in the opaque
diagnostic image, not the object seen through refraction. An independent
[Blender comparison](artifacts/profile-workflow/mesh-parity.json) checks the
same triangles and keeps unverified boundaries visible in its overall status.

See the [construction and inspection guide](docs/PROFILES_AND_SURFACES.md) for
coordinate conventions, material controls, measured quantities, limits and
the [controlled glass comparison](artifacts/profile-workflow/glass/comparison.png).

```bash
python scripts/build_profile_studies.py --render
python scripts/inspect_profile_studies.py
python -m forge_core diagnose examples/profile_handle.json \
  --backend mesh --mesh-resolution 64 --output-prefix artifacts/local/handle
```

## Modeling beyond stairs

Version 0.5 adds append-only part construction and measured feature relationships.
An agent can build with primitives and complete Boolean subtrees, attach named
connection points or axes, and obtain a revision-guarded translation candidate
from a failed relationship. The candidate must pass every declared spatial,
access and modeling check before a guarded edit accepts it.

The [modeling guide](docs/MODELING_FEEDBACK.md) explains the supported features,
five relationship types, construction contract and limits. Geometry-derived
features follow current dimensions and transforms. Authored datums on composite
parts remain explicitly declared intent; they do not establish physical fit.

The [varied exercise report](artifacts/general-modeling/exercises/report.json)
records **12 construction-and-repair cases** across round connections, shafts
with hollow hubs and mounted ornaments. A separate
[13-part desk telescope](examples/feedback_instrument.json) uses the same public
tools for a complete new model. These are reproducible exercises, not a general
model success-rate estimate.

[![Meridian desk telescope: a new native model built and repaired through the public tools](artifacts/general-modeling/instrument/after.png)](artifacts/general-modeling/instrument/after.png)

*A new native model, rendered with Cycles CPU. The [construction and repair
record](artifacts/general-modeling/instrument/report.json) retains the declared
relationships and matched views. A separate renderer fix refines material
boundaries on the unchanged sampled surface; the
[earlier material rendering](artifacts/general-modeling/instrument/renderer-baseline.png)
retains the same scene and camera for comparison.*

The actual showcase also received measured repairs beyond its stairs: both
casings now meet their flanges and rear rings, all 50 fastener heads meet their
flange faces, and both blade assemblies have positive full-rotation clearance
from their casings. The [joint audit](artifacts/general-modeling/showcase-joints.json)
checks evaluated triangles; the [saved-scene access audit](artifacts/general-modeling/showcase-joints-access.json)
confirms the changed machinery preserves the declared route.

```bash
python scripts/modeling_benchmark.py
python -m forge_core feedback examples/feedback_instrument.json
```

## Geometry you can check

[![Matched views of the Tide Engine: full-scene render, native part IDs, depth and geometric normals](artifacts/gallery/visual-diagnostics.png)](artifacts/gallery/visual-diagnostics.png)

*One camera, four views: full-scene render and native assembly diagnostics. The numeric buffers retain part IDs, depth and surface normals. [Panel record](artifacts/gallery/visual-diagnostics.json) · [Original/repaired access comparison](artifacts/showcase-access/access-comparison.png).*

The Tide Engine's access assembly has **200 named parts** driven by native JSON. The recorded benchmark passes **223 checks** of declared spatial and access relationships. Independent tests compare native diagnostic rays with the actual Blender triangles; ambiguous boundaries remain unresolved.

In one recorded agent trial, pixel **[98, 28]** identified the rail blocking an entrance. One guarded edit took the scene from **222/223 to 223/223 checks passed**, preserving all **199 unrelated parts** and every constraint. Reusing the old image frame was rejected. The [trial and replay](docs/VISUAL_DIAGNOSTICS.md#recorded-pixel-to-repair-trial) show the complete evidence; this is one trial, not a success-rate estimate.

These checks establish specific geometric relationships. Contact does not prove load capacity, stability or accessibility compliance, and an inconclusive check remains **unknown**.

| Evidence | What it establishes |
| --- | --- |
| [Version 0.6 verification](artifacts/profile-workflow/verification.json) · [construction and surfaces](docs/PROFILES_AND_SURFACES.md) | Profile/sweep geometry, curved picking, glass control renders, guarded study repairs and Studio regression checks; live layout remains unverified |
| [Access design and reproduction](docs/SHOWCASE_ACCESS.md) · [report](artifacts/showcase-access/report.json) | The real showcase repair and its declared route targets |
| [Actual-scene audit method](docs/SHOWCASE_REVIEW.md) · [current saved-scene results](artifacts/general-modeling/showcase-joints-access.json) | Native box/mesh parity and declared route clearance after the machinery repairs |
| [Visual verification](docs/VISUAL_DIAGNOSTICS.md#recorded-mesh-comparison) | Matching resolved rays in two views, with boundary ambiguity and context limits retained |
| [Pixel-to-repair trial](artifacts/pixel-repair-trial/rationale.md) · [independent replay](artifacts/visual-diagnostics/pixel-repair-replay.json) | A fresh agent identified and repaired the blocking part through the public tools |
| [Automated checks](https://github.com/RobVanProd/tide-forge/actions/workflows/ci.yml) · [Version 0.5 verification](artifacts/general-modeling/verification.json) | Software tests, varied construction/repair exercises, machinery audit and a new native model |
| [Version 0.4 completion record](artifacts/visual-diagnostics/completion/verification.json) | Historical 241 Python tests, 7 DOM tests, recorded repair replay, diagnostic bundles and scoped Blender comparisons |

```bash
python -W error -m unittest discover -s tests -v
python scripts/showcase_access_benchmark.py --native-only
python scripts/replay_pixel_repair_trial.py

# With Blender installed: actual-mesh audits and matched render pairs.
python scripts/showcase_access_benchmark.py --blender blender
```

## Explore the project

| Guide | Contents |
| --- | --- |
| [Getting started](docs/GETTING_STARTED.md) | Installation, native scene format, exports and tests |
| [Studio](STUDIO.md) | Editor controls and local workflow |
| [Agent tools](docs/AGENT_TOOLS.md) | Python, CLI, HTTP and MCP contracts |
| [Modeling feedback](docs/MODELING_FEEDBACK.md) | Construct named geometry, declare connections, measure errors and submit guarded repairs |
| [Profiles and curved surfaces](docs/PROFILES_AND_SURFACES.md) | Extrude/revolve/sweep coordinates, glass controls, sampled mesh picking and three native studies |
| [Visual diagnostics](docs/VISUAL_DIAGNOSTICS.md) | Part, depth and normal views; revision-bound pixel picking |
| [Showcase build](docs/SHOWCASE_BUILD.md) | Rebuild the sculpture, render, denoise and animate |
| [Feature map and roadmap](docs/FEATURES.md) | Current coverage, limits and planned work |
| [Contributor instructions](AGENTS.md) | Editing rules, evidence and required validation |

More from the original showcase: [intake detail](renders/tide_engine_detail.png) · [four-second camera move](renders/tide_engine_motion.mp4) · [editable Blender baseline](Tide_Engine.blend).

The shell and machinery use a separate procedural Blender build; the service access and general modeler use native JSON. The editor cannot yet express every curved showcase component. New builds save the repaired assembly separately from the historical Blender baseline.

## Project origin and license status

Tide Forge independently implements general constructive geometry and implicit-surface methods. It began with a review of [MagicaCSG's public feature descriptions and distribution repository](https://github.com/ephtracy/ephtracy.github.io), which contains its website and downloads, not its modeler engine source. No MagicaCSG executable code, bundled models or UI assets are included; this project has no affiliation or file compatibility with MagicaCSG.

The source is available for review and continued development. A license for the original project code has not yet been selected.
