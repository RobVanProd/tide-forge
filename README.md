# Tide Forge

**An original CPU geometry studio, with editable constructive solids and reproducible path-traced artwork.**

Tide Forge is an early working foundation for our own nondestructive modeler. Build a scene from shapes, cuts, blends and repeated parts; preview it on a CPU; export a mesh or send it to Blender Cycles for a finished CPU render.

## Agent-first control — 0.3

Agents can now **inspect parts, check spatial and walking-route relationships, apply
guarded edits, recheck the result, and render from repeatable cameras**. The same
five tools are available through Python, JSON CLI commands, local HTTP and a
stdio MCP server. They report which parts conflict, world-space evidence, and
whether a result is proven or still unknown.

The first reproducible test repairs a deliberately broken staircase: **6 failed
checks → 34 passed**, with 19 unrelated parts preserved. A separate fresh agent
used only the public commands on a rotated and scaled variant: **9 failed
checks → 34 passed** in one transaction. These are bounded placement tests, not
a claim of general visual understanding or structural validation.

![Agent placement test: identical before/after cameras](artifacts/agent-benchmark/comparison.png)

- [Agent tools, MCP setup and scene contract](docs/AGENT_TOOLS.md)
- [Reproducible placement benchmark](docs/AGENT_BENCHMARK.md)
- [Independent agent trial](docs/AGENT_VERIFICATION.md)
- [CPU Cycles render of the repaired assembly](artifacts/agent-benchmark/cycles_after.png)

```bash
python -m forge_core.cli inspect examples/agent_stairs_broken.json
python -m forge_core.cli analyze examples/agent_stairs_broken.json  # exits 1: intentional failures
python scripts/agent_benchmark.py
python -m forge_core.cli preview examples/agent_stairs.json --view right --output right.png
python -m forge_core.mcp
```

Intent is explicit: a join may require contact while another pair must remain
separate. Exact axis-aligned box checks provide analytical measurements;
general geometry uses conservative bounds and signed-field witnesses. A finite
sample that finds no collision returns **unknown**, never an unsupported pass.
The Tide Engine's service stairs, bridges and rail openings now use this same
native representation, with an exact Blender adapter and a separate audit of
the actual surrounding evaluated meshes.

### Tested on the original showcase

The original stair entered an uninterrupted bridge rail. Its 22 increments also
implied a rise of about 297 mm at the scene's stated scale. The repaired access
has two 18-riser flights, three supported landings and an open bridge entry.
Each rise is about 182 mm, with 300 mm tread going. The geometric route targets
900 mm clear width and 2.1 m headroom; these are declared design targets, not a
building-code or structural certification.

![Original and repaired access from the same camera](artifacts/showcase-access/access-comparison.png)

All **223 native checks pass**: 50 spatial relationships and 173 access checks.
The saved Blender audit proves that all **200 controlled parts** match their
native box boundaries and that the declared route clears the full surrounding
scene. The replacement preserves the other 200 scene objects. A guarded test
also restores a blocking rail, detects the failure, and repairs only that part.

- [Access design, results and reproduction](docs/SHOWCASE_ACCESS.md)
- [How actual mesh parity and context clearance are verified](docs/SHOWCASE_REVIEW.md)
- [Full verification report](artifacts/showcase-access/report.json)
- [Native editable access scene](examples/tide_access_repaired.json)

```bash
python scripts/showcase_access_benchmark.py --native-only
# Full gate: actual .blend replacement, context audit and two matched view pairs.
python scripts/showcase_access_benchmark.py --blender blender
```

## The Tide Engine

A monumental ceramic shell opens to reveal copper-lined spiral chambers, two turbine assemblies and maintenance bridges. The construction uses a sampled implicit shell plus original procedural meshes and curves. Every component, camera and light is editable in the included Blender scene.

![The Tide Engine — CPU render](renders/tide_engine_hero.png)

- [Full-size hero image](renders/tide_engine_hero.png)
- [Intake detail](renders/tide_engine_detail.png)
- [Four-second camera move](renders/tide_engine_motion.mp4)
- [Historical editable Blender baseline](Tide_Engine.blend)

The shell and machinery retain a separate procedural build; the native editor
does not yet express every swept shell or curved blade. The service-access
assembly now comes from native JSON through an exact box adapter. The included
large `.blend`, original hero/detail stills and motion clip remain the historical
baseline. The new access evidence above uses the updated geometry.

## Run the studio

Use Python 3.12 with the pinned dependencies below; this is the environment tested for this build. A GPU is not required.

```bash
git clone https://github.com/RobVanProd/tide-forge.git
cd tide-forge
python -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python serve.py --port 8040
```

On Windows, activate the environment with `.venv\Scripts\activate` instead. Open **http://127.0.0.1:8040** in your browser.

Choose a preset, select a node in the scene tree, and change its dimensions or material. Drag to orbit and use the wheel to zoom. The JSON tab exposes the entire graph, including nested operations and named instances. Save/open project JSON, undo edits, or export an OBJ mesh.

The browser displays a PNG calculated by a vectorized NumPy CPU ray marcher. It uses Canvas 2D and no WebGL. This preview uses direct shading and ambient occlusion; it is **not an interactive path tracer**. The server binds only to loopback and is intended for one local user, not public hosting.

## Geometry available now

| Area | Working implementation |
| --- | --- |
| Shapes | Sphere, box, rounded box, torus, capped cylinder, capped cone/frustum, ellipsoid and plane |
| Combining solids | Union, intersection, difference and smooth union |
| Transforms | Translation, XYZ rotation in degrees, positive uniform and nonuniform scales |
| Scene graph | Nested groups, named references and nested grid arrays |
| Materials | Node materials, group overrides and subtraction cut materials |
| Editing | Scene tree, parameter inspector, material colors, add/duplicate/remove, undo, full JSON |
| CPU preview | Orbit/zoom, quick rendering and refined view |
| Export | OBJ from the UI; OBJ, STL, PLY and GLB from the CLI |
| Finished rendering | Native scene → CPU marching cubes → Blender Cycles CPU |

Named references currently reuse scene definitions, not a shared render acceleration structure. Marching cubes uses a single resolution per export. Ellipsoids and nonuniform transforms have correct zero surfaces with conservative distance fields, not exact Euclidean distances everywhere.

See [the feature map and roadmap](docs/FEATURES.md) for the remaining engineering work. This release does not implement MagicaCSG file compatibility, SVG/text geometry, arbitrary curve sweeps, mesh-to-SDF conversion, advanced trimming, true render instancing, scattering-material editing or feature parity with MagicaCSG's beta.

## Native scene example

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

Z points up. Cylinder, cone and torus axes use local Y. `size` gives full box dimensions. Bounds must surround the entire final solid for closed mesh export.

```bash
python -m forge_core.cli validate examples/core_demo.json
python -m forge_core.cli export examples/core_demo.json model.glb --resolution 128
python render_cpu.py examples/core_demo.json --output renders/core_demo.png \
  --width 1600 --samples 128 --resolution 160 --save-blend renders/core_demo.blend
```

Blender must be installed and available as `blender`, or pass `--blender /path/to/blender`. Rendering explicitly selects Cycles CPU. Integrated CPU denoising is used when the installed Blender build supports it; otherwise the metadata records that no integrated denoiser was available. PLY and GLB preserve sampled vertex colors. STL has no material support; OBJ vertex color support depends on the importing app.

## Rebuild the showcase

```bash
python build_sdf.py --spacing 0.045
blender -b --factory-startup -t 8 --python build_scene.py -- --preview
blender -b --factory-startup -t 8 --python build_scene.py -- \
  --width 2400 --samples 96 --output renders/tide_engine_hero_raw.png
blender -b --factory-startup -t 8 --python build_scene.py -- \
  --camera detail --width 1800 --samples 80 --threads 4 --output renders/tide_engine_detail_raw.png
```

Fresh builds use the repaired native access and save the scene to
`renders/Tide_Engine_access.blend`; pass `--save-blend path.blend` to choose a
different output or `--access-scene scene.json` to use an edited native assembly.
The tracked historical baseline is not overwritten. To update the original
saved scene without rebuilding its shell:

```bash
blender -b Tide_Engine.blend --python-exit-code 1 \
  --python scripts/showcase_access_blender.py -- replace \
  --scene examples/tide_access_repaired.json \
  --output-blend renders/Tide_Engine_access.blend \
  --report renders/access-replacement.json
```

The system Blender used here lacks an integrated denoiser. The finished stills use the official [Intel Open Image Denoise](https://www.openimagedenoise.org/) CPU tool on scene-linear EXR, followed by the saved Blender AgX display transform. This removes Monte Carlo noise; it does not synthesize a replacement image.

Optional standalone denoising:

```bash
python -m pip install -r requirements-denoise.txt
python denoise_cpu.py renders/tide_engine_hero_raw.exr renders/tide_engine_hero_clean.exr \
  --oidn /path/to/oidnDenoise --threads 8
blender -b Tide_Engine.blend -t 1 -P tonemap_cpu.py -- \
  renders/tide_engine_hero_clean.exr renders/tide_engine_hero.png
```

The OIDN binary is an optional external dependency and is not included. Download a suitable build from the [official releases](https://github.com/RenderKit/oidn/releases). Small JSON records beside the renders preserve the renderer, CPU device, settings and timing. The sculpture is fictional visual design, not a validated turbine or fluid simulation.

The proof clip uses 48 real frames at 640 × 480, 12 fps, six samples per pixel and reduced bounce counts. It shows camera parallax and rotating turbine blades; the stills have substantially higher image quality. With FFmpeg and the optional OIDN tool installed:

```bash
blender -b Tide_Engine.blend -t 4 -P render_motion.py -- \
  --frames 48 --fps 12 --width 640 --samples 6 --threads 4 \
  --oidn /path/to/oidnDenoise --python /path/to/your/venv/bin/python
```

The final still and clip settings/timings are recorded in [hero metadata](renders/tide_engine_hero.json), [detail metadata](renders/tide_engine_detail.json) and [motion metadata](renders/tide_engine_motion.json).

## Tests

```bash
python -m unittest discover -s tests -v
```

Tests cover shape values, sign conventions, transforms, nested composition, invalid scene graphs, material selection, mesh orientation and closure, a preserved through-hole, real exports, and local HTTP rendering and input limits. See [the verification record](docs/VERIFICATION.md) for the measurements from this build.

The original baseline had 40 Python tests and seven development-only frontend DOM tests. The expanded agent, spatial and camera checks and their measured results are recorded in [agent verification](docs/AGENT_VERIFICATION.md). To run the DOM tests, use `npm ci --ignore-scripts` and `npm run test:studio`. These checks do not claim a live browser layout/end-to-end pass.

## Project origin

This project started by examining [MagicaCSG's public website and distribution repository](https://github.com/ephtracy/ephtracy.github.io). That repository publishes the site and downloads, not the application engine source. The [official feature page](https://ephtracy.github.io/index.html?page=magicacsg) describes a Windows/OpenGL application; it does not provide a CPU source build.

Tide Forge is an independent implementation of general constructive geometry and implicit-surface techniques. No MagicaCSG executable code, bundled models, UI assets, fonts or environment images are included. It is not a MagicaCSG fork, port, compatible replacement, or affiliated product.

The source is available here for review and continued development. No third-party software license has been applied to the original project code in this initial commit.
