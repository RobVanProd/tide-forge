# Verification record

This record describes observed checks in the build environment, not a promise of performance on every computer. Final image metadata lives beside each rendered artifact.

## Environment

- Python 3.12.
- NumPy 2.3.5, SciPy 1.17.0, scikit-image 0.26.0, trimesh 5.2.2, Pillow 13.0.0.
- Blender 4.3.2, Cycles compiled in, CPU rendering selected explicitly.
- The installed Blender build exposes no integrated denoiser. The showcase uses standalone Intel Open Image Denoise 2.5.1 on CPU.
- Nine logical CPUs were reported by the environment. Render jobs have explicit thread limits. Timings vary under concurrent load.
- No GPU, diffusion image generation, downloaded artwork or third-party 3D asset was used to create the showcase.

## Geometry kernel and local server

Forty Python tests passed after the implementation and integration review: 28 kernel tests and 12 local HTTP tests. The final local rerun completed in 2.359 seconds. Seven additional frontend DOM tests passed in 1.817 seconds.

The checks include:

- Analytic sphere, box, rounded box, cylinder, torus and capped-cone values.
- Correct ellipsoid zero surface and conservative distance semantics.
- Translation, rotation, uniform and nonuniform scale.
- Boolean sign conventions, smooth blending, cut material, group overrides.
- Nested arrays and named references; cyclic references and oversized graphs rejected.
- Closed, outward sphere mesh; volume error below 0.8% in the tested grid.
- A Boolean through-hole surviving mesh extraction with the expected topology.
- Real OBJ, STL, PLY and GLB writes.
- CPU-rendered PNG response, nonuniform scale preview and OBJ HTTP export.
- Malformed/oversized input, static path traversal, foreign Host/Origin and excessive preview work.

Run the checks with:

```bash
python -m unittest discover -s tests -v
```

### Preview measurements

Each measurement used 320 × 240 pixels in the initial local check.

| Scene | Observed CPU render time |
| --- | ---: |
| Bore study | 466 ms |
| Soft union | 173 ms |
| Orbital assembly | 175 ms |
| Lattice crop | 749 ms |

These are shaded ray-marched previews, not path-traced frames. Scene complexity, image size and other CPU jobs affect latency.

The cloud browser could not connect to this workspace's loopback server. Therefore this record does not claim a live browser end-to-end pass. HTTP and source/DOM-level checks cover the local app; a browser test on a user's machine remains a useful next validation step.

### Frontend interaction checks

The seven jsdom tests run the actual editor source with fixture API responses and stubbed image decoding/canvas APIs. They check preset replacement, inspector mutations, blank-number rejection, undo, nested duplication, Boolean collapse, invalid JSON/schema recovery, one-material project imports, and rendering the latest scene after rapid changes. They do not verify browser layout or real image decoding. Run `npm ci --ignore-scripts` then `npm run test:studio` for this development-only suite.

## Generic native-scene path tracing

`render_cpu.py examples/core_demo.json` was exercised at 320 × 213, eight samples and a 48-point longest-axis extraction grid. It produced 7,688 triangles and a real Cycles CPU image with ceramic, cut-surface copper and teal repeated studs. The corrected sRGB-to-linear color run took 13.7 seconds total under concurrent rendering load. CPU-only settings and absent integrated denoising are recorded in its JSON log.

## Tide Engine geometry

The shell uses an original implicit sweep construction. It is not an exact global Euclidean SDF and does not depend on MagicaCSG executable code.

At 0.045-unit grid spacing:

- Sampling and extraction took 20.75 seconds.
- Main shell: 251,764 vertices and 503,528 triangles.
- Optional separate cut-rim mesh: 31,697 vertices and 63,398 triangles. The finished scene uses the shell's own pale cut material instead.
- Both generated meshes have one connected component, no boundary edges and no nonmanifold edges in the inspection.
- Comparing the implicit envelope against 8,193 densely sampled sweep sections at 1,800 randomly selected points found no inside/outside classification differences for the tested outer and inner fields. This is a sample check, not a proof of exactness.

The mechanism adds 78 original mesh objects, 51,280 vertices and 49,614 faces, including two cambered blade assemblies. The entire Blender scene has 424 objects, 313,872 mesh vertices and 563,498 mesh polygons before evaluating curve and bevel modifiers.

## Render provenance

The completed hero is 2400 × 1800 pixels, with up to 96 adaptive samples per pixel. CPU path tracing took 422.807 seconds using eight configured threads. Standalone CPU OIDN denoising of the scene-linear image took 6.004 seconds. AgX with Medium High Contrast and exposure +0.23 produced the display PNG.

The intake detail is 1800 × 1200 pixels with up to 80 adaptive samples per pixel. CPU path tracing took 377.358 seconds using four configured threads; CPU denoising took 2.892 seconds. It uses the same AgX settings as the hero.

The proof clip contains 48 separately CPU-rendered frames at 640 × 480, 12 fps and exactly 4.000 seconds. Rendering, CPU denoising and H.264 encoding took 296.6 seconds; median frame rendering took 4.52 seconds. FFprobe confirmed the frame count/format and FFmpeg decoded every frame without error. First, middle and final frames were inspected. The still is the higher-quality presentation image; the clip demonstrates consistent depth, camera parallax and rotor motion.

The Blender scene was losslessly recompressed for repository delivery. The decoded 34,552,132 Blender bytes are identical before and after compression; the compressed size dropped from 12,732,215 to 12,209,199 bytes. The compact file reopened successfully with all 424 objects, the hero camera and CPU Cycles settings. Provenance records retain original render-source hashes and identify the packaged-source hash separately.

`build_scene.py` writes settings and measured times beside its PNG. Full-size runs also save scene-linear EXR. `denoise_cpu.py` records CPU selection and denoising duration. `tonemap_cpu.py` records the AgX view transform, contrast look and exposure.

The final display image is a rendering of actual geometry with CPU noise removal and color conversion. The scene is a fictional artwork; the turbine and water-system design has not undergone engineering validation or fluid simulation.
