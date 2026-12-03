# Tide Forge local studio

Run `python serve.py` from this directory and open **http://127.0.0.1:8040**.
Use `python serve.py --port 8041` to choose a different local port.

The studio uses Python, NumPy, Pillow and `forge_core`. Its browser canvas
displays a PNG returned by a **CPU ray marcher**. It does not use WebGL or a
GPU. Its diffuse/specular shading and ambient-occlusion approximation are an
interactive preview, not a path-traced image or physical lighting simulation.

## Controls

- Drag the image to orbit; use the mouse wheel to zoom.
- Choose Front, 3/4 or the reset arrow for a fixed perspective view.
- Select a scene-tree node and edit its position, dimensions, rotation or material.
- Add a sphere, rounded box, torus or cylinder. Duplicate, remove or undo edits.
- Edit the complete scene under **Scene JSON**, then choose **Apply changes**.
- Save JSON downloads the portable source; Open restores a JSON scene.
- Export mesh samples the field on the CPU and downloads an OBJ mesh.
- Render preview uses 320×240 pixels; Refine view uses 640×480 pixels.
- Ctrl/Cmd+Enter applies JSON; Ctrl/Cmd+S saves the current applied scene.

For scenes containing assembly, modeling or access metadata, local add,
duplicate, remove and Boolean-kind controls are disabled with an explanation.
Those operations could otherwise rebind existing part paths. Scalar editing,
materials, JSON authoring and undo still work. Use the
[construction API](docs/MODELING_FEEDBACK.md) to append named parts while
preserving identity; the Studio does not yet expose that API through a visual
construction panel.

The view uses Z up. Core cylinders and tori use local Y as their axis; a
90-degree X rotation makes them vertical. Bounds in the JSON define the
preview/mesh volume and camera framing. Expand the bounds if edits extend
outside them. The surface renderer uses conservative steps for approximate
distance fields, but complex grazing rays can still exhaust the preview's
step budget. The mesh exporter is useful for checking the actual zero set.

For a separate high-quality image, the native graph can also be meshed and
rendered by Blender Cycles on the CPU:

```bash
python render_cpu.py examples/core_demo.json --output renders/model.png \
  --width 960 --samples 64 --blender /path/to/blender
```

Use `--save-blend renders/model.blend` to retain the Blender scene. This is separate from the
interactive preview and takes longer. If Blender has no supported denoiser,
the bridge saves the raw sampled render and records that choice in metadata.

## Local service

The server binds only to `127.0.0.1`. It checks Host and Origin, serves a fixed
allowlist of static files, caps JSON bodies at 512 KB, validates finite bounds
and limits expanded scene trees. Export files live in controlled temporary
directories. It has no endpoint for reading or writing arbitrary local paths.
Preview and mesh work are serialized to avoid competing CPU jobs. Do not
expose this development server through a public reverse proxy.

Routes: GET `/api/health`, GET `/api/presets`, POST `/api/validate`,
POST `/api/render` (PNG), and POST `/api/export` (OBJ). POST requests use JSON
with a `scene` property. Render also accepts `camera: {yaw,pitch,zoom}`,
`width`, `height` and `refined`; export accepts a `resolution` from 24 to 160.

The agent service also exposes GET `/api/tools` and POST `/api/inspect`,
`/api/analyze`, `/api/probe`, `/api/edit`, `/api/construct`, `/api/feedback`,
`/api/diagnostics` and `/api/pick`. The PNG renderer accepts explicit
world cameras and `{view: "front"|"right"|"top"|"iso"}`. The agent API is
stateless and shares the same geometry with the editor. See
[the agent contract](docs/AGENT_TOOLS.md) for request/response shapes, guarded
transactions, declared part relationships and the separate stdio MCP server.

## Frontend logic checks

```bash
npm ci --ignore-scripts
npm run test:studio
```

These tests execute our own editor JavaScript in **jsdom**, with fixture API
responses and stubbed canvas/image decoding. They check state changes and
request scheduling; they do not launch a browser, prove responsive layout, or
replace browser end-to-end testing. Python HTTP tests exercise real rendering:
`python -m unittest discover -s tests -v`.
