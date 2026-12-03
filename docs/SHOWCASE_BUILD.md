# Build and render the Tide Engine

[Project home](../README.md) · [Getting started](GETTING_STARTED.md) · [Access verification](SHOWCASE_ACCESS.md)

The Tide Engine combines a sampled implicit ceramic shell with procedural machinery, curves, lights and cameras. Its service-access assembly comes from native JSON through an exact box adapter. The finished scene uses Blender Cycles on the CPU.

## Included assets

| Asset | Version |
| --- | --- |
| [Current hero](../artifacts/general-modeling/showcase-after.png) · [render record](../artifacts/general-modeling/showcase-after.json) | Corrected service access and turbine joints; actual Cycles CPU render, 192 samples, no denoising |
| [Hero image](../renders/tide_engine_hero.png) | Original showcase |
| [Intake detail](../renders/tide_engine_detail.png) | Original showcase |
| [Four-second camera move](../renders/tide_engine_motion.mp4) | Original showcase |
| [Editable Blender file](../Tide_Engine.blend) | Historical baseline |
| [Current access render](../artifacts/showcase-access/access-after.png) | Repaired service-access assembly in the full sculpture |
| [Native access source](../examples/tide_access_repaired.json) | Editable geometry and declared spatial/access intent |

New builds use the repaired access assembly and save a separate scene. The original images, clip and tracked Blender file remain useful as the historical baseline.

The sculpture is a fictional visual design. These geometry and render checks do not establish turbine performance, fluid behavior, structural strength or building-code compliance.

## Build the full scene

Install the [Python dependencies](GETTING_STARTED.md#installation) and Blender first. From the repository root:

```bash
python build_sdf.py --spacing 0.045
blender -b --factory-startup -t 8 --python build_scene.py -- --preview
blender -b --factory-startup -t 8 --python build_scene.py -- \
  --width 2400 --samples 96 --output renders/tide_engine_hero_raw.png
blender -b --factory-startup -t 8 --python build_scene.py -- \
  --camera detail --width 1800 --samples 80 --threads 4 \
  --output renders/tide_engine_detail_raw.png
```

The hero build saves `renders/Tide_Engine_access.blend`. Current machinery construction includes the seated casing/fastener/rear-ring planes and blade clearance repair. Choose another output with `--save-blend path.blend`, supply an edited assembly with `--access-scene scene.json`, or use `--save-only` to save without rendering. The available cameras are `hero`, `detail` and `rear`.

Generated shell meshes and Blender files can be large. Keep temporary outputs and runtime dependencies out of git.

## Update the historical scene

To replace the service access in the saved original scene without rebuilding its shell:

```bash
blender -b Tide_Engine.blend --python-exit-code 1 \
  --python scripts/showcase_access_blender.py -- replace \
  --scene examples/tide_access_repaired.json \
  --output-blend renders/Tide_Engine_access.blend \
  --report renders/access-replacement.json
```

The replacement removes the selected legacy access objects, inserts the native box assembly and records the surrounding scene for a preservation check. Use a separate output filename to retain the baseline.

Repair and audit the original machinery in that saved access scene:

```bash
python scripts/check_showcase_joints.py \
  --blend renders/Tide_Engine_access.blend \
  --repair-output-blend renders/Tide_Engine_joints.blend \
  --output artifacts/local/showcase-joints.json
```

The [joint report](../artifacts/general-modeling/showcase-joints.json) records
actual triangle seating and rotation-clearance evidence, six changed objects
and 394 preserved unrelated objects. This is a check of the named turbine
relationships, not of every connection in the sculpture. The
[current access-context report](../artifacts/general-modeling/showcase-joints-access.json)
reopens and checks the repaired saved scene.

## Reproduce the access evidence

```bash
python scripts/showcase_access_benchmark.py --native-only

# Requires Blender: replace, reopen, audit and render matched views.
python scripts/showcase_access_benchmark.py --blender blender
```

The full benchmark checks the evaluated Blender meshes, then audits route clearance against the surrounding scene. It retains reports and matched PNGs while removing its large temporary Blender file by default.

Read the [access design and measured results](SHOWCASE_ACCESS.md) and [actual-scene audit method](SHOWCASE_REVIEW.md) before interpreting a pass.

## Optional standalone denoising

The original finished stills use the official [Intel Open Image Denoise](https://www.openimagedenoise.org/) CPU tool on scene-linear EXR, followed by the saved Blender AgX display transform. The matched access evidence uses raw Cycles output without denoising.

The OIDN binary is an optional external dependency, available from the [official releases](https://github.com/RenderKit/oidn/releases). It is not included in this repository.

```bash
python -m pip install -r requirements-denoise.txt
python denoise_cpu.py renders/tide_engine_hero_raw.exr \
  renders/tide_engine_hero_clean.exr --oidn /path/to/oidnDenoise --threads 8
blender -b renders/Tide_Engine_access.blend -t 1 -P tonemap_cpu.py -- \
  renders/tide_engine_hero_clean.exr renders/tide_engine_hero_clean.png
```

Use the Blender scene associated with the render so its display transform is applied consistently. The original stills used `Tide_Engine.blend`. These commands save a new PNG; they do not replace the historical hero.

## Render the camera move

The included proof clip contains 48 rendered frames at 640 × 480, 12 fps, six samples per pixel and reduced bounce counts. It shows camera parallax and rotating turbine blades. The still images use higher render settings.

With FFmpeg and the optional OIDN tool installed:

```bash
blender -b Tide_Engine.blend -t 4 -P render_motion.py -- \
  --frames 48 --fps 12 --width 640 --samples 6 --threads 4 \
  --oidn /path/to/oidnDenoise --python /path/to/your/venv/bin/python
```

Use `renders/Tide_Engine_access.blend` in place of `Tide_Engine.blend` to animate the repaired assembly.

Renderer, CPU device, settings and timing for the included showcase outputs are recorded in [hero metadata](../renders/tide_engine_hero.json), [detail metadata](../renders/tide_engine_detail.json) and [motion metadata](../renders/tide_engine_motion.json).
