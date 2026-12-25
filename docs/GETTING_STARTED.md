# Getting started

[Project home](../README.md) · [Studio controls](../STUDIO.md) · [Agent API](AGENT_TOOLS.md)

Tide Forge uses one native geometry kernel for its editor, agent tools and mesh exports. CPU previews, mesh export and finished Blender renders are separate stages, so you can use the tools you need.

## Installation

Python 3.12 is the tested environment. Use the [pinned requirements](../requirements.txt). Node.js is needed only for the editor's development tests; Blender is needed only for finished renders and actual-scene audits.

```bash
git clone https://github.com/RobVanProd/tide-forge.git
cd tide-forge
python -m venv .venv
```

Activate the environment on Linux or macOS:

```bash
source .venv/bin/activate
```

On Windows PowerShell:

```powershell
.venv\Scripts\Activate.ps1
```

Or on Windows Command Prompt:

```bat
.venv\Scripts\activate.bat
```

Install dependencies after activation:

```bash
python -m pip install -r requirements.txt
```

## Use the visual editor

```bash
python serve.py --port 8040
```

Open [127.0.0.1:8040](http://127.0.0.1:8040). Choose a preset, select a node in the scene tree and change its dimensions or material. Drag to orbit and use the wheel to zoom. The JSON tab exposes the whole graph, including nested operations and named instances. You can save and open project JSON, undo edits or export an OBJ mesh.

The browser displays a PNG calculated by a vectorized NumPy CPU ray marcher through Canvas 2D. The preview uses direct shading and ambient occlusion; finished path-traced renders use the separate Blender bridge. The server binds to loopback and is intended for one local user. See the [studio guide](../STUDIO.md) for the controls and API.

## Use the agent tools

Start by inspecting the schema and a deliberately broken example:

```bash
python -m forge_core.cli schema
python -m forge_core.cli inspect examples/agent_stairs_broken.json
python -m forge_core.cli analyze examples/agent_stairs_broken.json
python scripts/agent_benchmark.py
python -m forge_core.cli preview examples/agent_stairs.json \
  --view right --output renders/stairs-right.png
```

The broken example intentionally fails analysis. The analyze command exits with code 1 for failed or unknown checks, 0 for passed or unconstrained scenes, and 2 for invalid input. An unconstrained scene has no declared relationships to prove.

An agent should inspect the scene and its intent, analyze it, apply a small revision-guarded transaction, then recheck every relationship and inspect matched views. The [agent guide](AGENT_TOOLS.md) defines the nine tools, transaction contract and evidence states.

To start the stdio MCP server:

```bash
python -m forge_core.mcp
```

For an MCP client, configure the absolute path to the environment's Python executable and the repository's `agent_server.py`, as shown in the agent guide.

### Build a new model and use measured feedback

```bash
python scripts/modeling_benchmark.py
python -m forge_core inspect examples/feedback_instrument.json
python -m forge_core feedback examples/feedback_instrument.json
```

The benchmark builds and repairs round connections, shaft/hub assemblies and
mounted ornaments. The desk telescope is a complete native example built with
the same public construction tool. Read [modeling feedback](MODELING_FEEDBACK.md)
for append-only construction, derived features, declared datums and guarded
repair candidates. A passed datum relationship does not certify a physical fit.

### Inspect geometry through an image

Generate exact part, depth, normal and status views for a declared box assembly,
then pick an integer pixel from the saved frame:

```bash
python -m forge_core diagnose examples/tide_access_repaired.json \
  --output-prefix artifacts/local/access --view iso --width 256 --height 192
python -m forge_core pick examples/tide_access_repaired.json \
  --frame artifacts/local/access.diagnostics.json --pixel 128 96
```

The pick returns a status and geometric evidence. The sample coordinate is not
a promised hit. Unsupported geometry remains unknown, tied boundaries remain
ambiguous, and a scene edit invalidates the saved frame. See [visual
diagnostics](VISUAL_DIAGNOSTICS.md) for file formats, pixel coordinates, MCP
usage and scope.

For profiles, round primitives, sweeps and Boolean curved surfaces, select the
sampled mesh backend explicitly:

```bash
python -m forge_core diagnose examples/profile_vase.json \
  --backend mesh --mesh-resolution 64 --width 256 --height 192 \
  --output-prefix artifacts/local/vase
```

Its version-2 frame also binds the resolution and mesh digest. It inspects the
first geometric surface, treating glass as opaque; it does not follow a
refracted beauty-render ray. Read [profiles, curved surfaces and glass](PROFILES_AND_SURFACES.md)
for the vase/handle/bracket exercises and visual Build/Check workflow.

## Understand a native scene

A scene is editable JSON. This example subtracts a cylinder from a rounded box:

```json
{
  "version": 1,
  "bounds": [[-3, -3, -3], [3, 3, 3]],
  "root": {
    "type": "difference",
    "children": [
      {"type": "rounded_box", "size": [4, 4, 4], "radius": 0.3},
      {"type": "cylinder", "radius": 1.2, "height": 6}
    ]
  }
}
```

Z points up. Cylinder, cone and torus axes use local Y. `size` gives full box dimensions. Bounds must surround the entire final solid for a closed mesh export.

| Area | Supported now |
| --- | --- |
| Shapes | Sphere, box, rounded box, torus, capped cylinder, capped cone/frustum, ellipsoid and plane; polygon extrusion, full profile revolution, circular polyline sweep |
| Combining solids | Union, intersection, difference and smooth union |
| Transforms | Translation, XYZ rotation in degrees, positive uniform and nonuniform scales |
| Scene graph | Nested groups, named references and nested grid arrays |
| Materials | Node/group/cut materials; color, metallic, roughness, emission, transmission and IOR. Glass refraction uses the offline Cycles render |

Named references reuse scene definitions; they do not yet share a render acceleration structure. Ellipsoids and nonuniform transforms have correct zero surfaces with conservative distance fields, rather than exact Euclidean distances everywhere. See the [feature map](FEATURES.md) for coverage and remaining work.

## Export and render

```bash
python -m forge_core.cli validate examples/core_demo.json
python -m forge_core.cli export examples/core_demo.json renders/core_demo.glb \
  --resolution 128
python render_cpu.py examples/core_demo.json --output renders/core_demo.png \
  --width 1600 --samples 128 --resolution 160 \
  --save-blend renders/core_demo.blend
```

For the render command, Blender must be installed and available as `blender`, or supplied through `--blender /path/to/blender`. Rendering explicitly selects Cycles CPU. Integrated CPU denoising is used when the installed Blender build supports it; otherwise the metadata records that it was unavailable.

The render bridge defaults to three bounded material-refinement levels.
`--material-refinement 0` retains the earlier whole-triangle material labels.
Refinement subdivides the existing surface where sampled labels disagree and
keeps shared edges consistent. It improves material edges without changing the
native model, mesh silhouette or mesh-grid resolution. The render metadata
records work limits, completed levels and remaining sampled boundary area;
finite probes do not establish exact material boundaries.

Mesh export uses marching cubes at one resolution per export. PLY and GLB preserve sampled vertex colors. STL has no material support, and OBJ vertex color support depends on the importing app. Keep the native JSON as the editable source.

The Tide Engine has its own procedural shell and machinery build. Follow the [showcase build guide](SHOWCASE_BUILD.md) to reproduce that scene, replace its access assembly, denoise stills or render the camera move.

## Verify your changes

```bash
python -W error -m unittest discover -s tests -v
npm ci --ignore-scripts
npm run test:studio
python scripts/showcase_access_benchmark.py --native-only
python scripts/replay_pixel_repair_trial.py
python scripts/modeling_benchmark.py --no-previews
```

Python tests cover geometry, transforms, materials, mesh export, spatial and modeling analysis, construction, transactions, cameras, HTTP and real MCP subprocesses. The editor tests run in a DOM environment and do not establish live browser layout.

The native access benchmark checks the real showcase assembly and a guarded blocked-entry repair. Blender adds actual-mesh and surrounding-scene audits; see [access design and reproduction](SHOWCASE_ACCESS.md).

Further records:

- [Version 0.5 modeling, software and actual-mesh verification](../artifacts/general-modeling/verification.json)
- [Version 0.4 completion checks and Blender verification](../artifacts/visual-diagnostics/completion/verification.json)
- [Original version 0.4 software, diagnostic and repair record](../artifacts/visual-diagnostics/verification.json)
- [Actual-mesh comparison and pixel-to-repair evidence](VISUAL_DIAGNOSTICS.md#recorded-mesh-comparison)
- [Agent verification](AGENT_VERIFICATION.md)
- [Original kernel and export verification](VERIFICATION.md)
- [Contributor instructions and required validation](../AGENTS.md)
