# Tide Forge

**Build editable geometry. Check placement. Render on the CPU.**

[![The Tide Engine: a ceramic and copper mechanism with its corrected service-access assembly](artifacts/gallery/tide-engine-current.png)](artifacts/gallery/tide-engine-current.png)

*The current Tide Engine, including the corrected service access. Actual Blender Cycles CPU render, 192 samples, no denoising. [Render record](artifacts/gallery/tide-engine-current.json).*

[![Geometry and agent tools](https://github.com/RobVanProd/tide-forge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/RobVanProd/tide-forge/actions/workflows/ci.yml)

[Quickstart](#quickstart) · [Studio guide](STUDIO.md) · [Agent API](docs/AGENT_TOOLS.md) · [Render guide](docs/SHOWCASE_BUILD.md) · [Roadmap](docs/FEATURES.md)

Tide Forge is a local geometry studio for people and agents. Compose shapes, cuts, blends and repeated parts; inspect their placement; then export a mesh or make a CPU render. Native JSON keeps the editable model, intended relationships and repeatable cameras together.

## What you can do

| Workflow | Working capabilities |
| --- | --- |
| Model | Primitives, boolean operations, smooth unions, transforms, named references and arrays |
| Edit | Local scene tree, parameter inspector, materials, full JSON and undo |
| Control with an agent | Inspect, analyze, probe, diagnose, pick surfaces, make revision-guarded edits and preview through Python, CLI, HTTP or MCP |
| Check geometry | Declared contact, separation, clearance, foot support, step dimensions and access routes, with evidence and explicit unknowns |
| Render and export | NumPy CPU previews; OBJ, STL, PLY and GLB meshes; Blender Cycles CPU renders |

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

Use the feedback loop: **inspect → analyze → edit → recheck → render**. Address named parts and include the expected scene revision with each transaction. Recheck every declared relationship after an edit. The [agent guide](docs/AGENT_TOOLS.md) documents setup, contracts, evidence and failure states.

[Visual diagnostics](docs/VISUAL_DIAGNOSTICS.md) connect image pixels to named box parts, with depth, normals and explicit unknowns. Inspect the pick status; a pixel can be background or ambiguous. Regenerate the frame after editing.

## Geometry you can check

[![Matched views of the Tide Engine: full-scene render, native part IDs, depth and geometric normals](artifacts/gallery/visual-diagnostics.png)](artifacts/gallery/visual-diagnostics.png)

*One camera, four views: full-scene render and native assembly diagnostics. The numeric buffers retain part IDs, depth and surface normals. [Panel record](artifacts/gallery/visual-diagnostics.json) · [Original/repaired access comparison](artifacts/showcase-access/access-comparison.png).*

The Tide Engine's access assembly has **200 named parts** driven by native JSON. The recorded benchmark passes **223 checks** of declared spatial and access relationships. Independent tests compare native diagnostic rays with the actual Blender triangles; ambiguous boundaries remain unresolved.

In one recorded agent trial, pixel **[98, 28]** identified the rail blocking an entrance. One guarded edit took the scene from **222/223 to 223/223 checks passed**, preserving all **199 unrelated parts** and every constraint. Reusing the old image frame was rejected. The [trial and replay](docs/VISUAL_DIAGNOSTICS.md#recorded-pixel-to-repair-trial) show the complete evidence; this is one trial, not a success-rate estimate.

These checks establish specific geometric relationships. Contact does not prove load capacity, stability or accessibility compliance, and an inconclusive check remains **unknown**.

| Evidence | What it establishes |
| --- | --- |
| [Access design and reproduction](docs/SHOWCASE_ACCESS.md) · [report](artifacts/showcase-access/report.json) | The real showcase repair and its declared route targets |
| [Actual-scene audit](docs/SHOWCASE_REVIEW.md) · [saved-scene results](artifacts/showcase-access/context-after.json) | Native box/mesh parity and declared route clearance in the audited scene |
| [Visual verification](docs/VISUAL_DIAGNOSTICS.md#recorded-mesh-comparison) | Matching resolved rays in two views, with boundary ambiguity and context limits retained |
| [Pixel-to-repair trial](artifacts/pixel-repair-trial/rationale.md) · [independent replay](artifacts/visual-diagnostics/pixel-repair-replay.json) | A fresh agent identified and repaired the blocking part through the public tools |
| [Automated checks](https://github.com/RobVanProd/tide-forge/actions/workflows/ci.yml) · [Completion verification](artifacts/visual-diagnostics/completion/verification.json) | 241 Python tests, 7 DOM tests, recorded repair replay, complete diagnostic bundles and fresh scoped Blender comparisons |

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
| [Visual diagnostics](docs/VISUAL_DIAGNOSTICS.md) | Part, depth and normal views; revision-bound pixel picking |
| [Showcase build](docs/SHOWCASE_BUILD.md) | Rebuild the sculpture, render, denoise and animate |
| [Feature map and roadmap](docs/FEATURES.md) | Current coverage, limits and planned work |
| [Contributor instructions](AGENTS.md) | Editing rules, evidence and required validation |

More from the original showcase: [intake detail](renders/tide_engine_detail.png) · [four-second camera move](renders/tide_engine_motion.mp4) · [editable Blender baseline](Tide_Engine.blend).

The shell and machinery use a separate procedural Blender build; the service access and general modeler use native JSON. The editor cannot yet express every curved showcase component. New builds save the repaired assembly separately from the historical Blender baseline.

## Project origin and license status

Tide Forge independently implements general constructive geometry and implicit-surface methods. It began with a review of [MagicaCSG's public feature descriptions and distribution repository](https://github.com/ephtracy/ephtracy.github.io), which contains its website and downloads, not its modeler engine source. No MagicaCSG executable code, bundled models or UI assets are included; this project has no affiliation or file compatibility with MagicaCSG.

The source is available for review and continued development. A license for the original project code has not yet been selected.
