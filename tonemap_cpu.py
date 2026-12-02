"""Apply the loaded Blender scene's display transform to a denoised linear EXR.

    blender -b Tide_Engine.blend -t 1 -P tonemap_cpu.py -- clean.exr final.png
    blender -b -t 1 -P tonemap_cpu.py -- clean.exr final.png --exposure 0.25

This does not render geometry or invoke a GPU.  Blender's CPU image writer
applies the same OpenColorIO/AgX view used by the originating scene.
"""

import argparse
import json
from pathlib import Path
import sys

import bpy


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input",type=Path)
    parser.add_argument("output",type=Path)
    parser.add_argument("--exposure",type=float)
    parser.add_argument("--look")
    parser.add_argument("--view-transform",default="AgX")
    parser.add_argument("--bits",choices=("8","16"),default="8")
    args=parser.parse_args(sys.argv[sys.argv.index("--")+1:] if "--" in sys.argv else [])
    scene=bpy.context.scene
    scene.view_settings.view_transform=args.view_transform
    # A scene loaded on Blender's command line already supplies the exact look.
    # The standalone fallback follows the hero scene's intended color treatment.
    if args.look:
        scene.view_settings.look=args.look
    elif not bpy.data.filepath:
        scene.view_settings.look="AgX - Medium High Contrast"
    if args.exposure is not None:
        scene.view_settings.exposure=args.exposure
    elif not bpy.data.filepath:
        scene.view_settings.exposure=.65
    scene.render.image_settings.file_format="PNG"
    scene.render.image_settings.color_mode="RGB"
    scene.render.image_settings.color_depth=args.bits
    scene.render.image_settings.compression=30
    image=bpy.data.images.load(str(args.input.resolve()),check_existing=False)
    args.output.parent.mkdir(parents=True,exist_ok=True)
    image.save_render(str(args.output.resolve()),scene=scene)
    info={"input":str(args.input),"output":str(args.output),
          "view_transform":scene.view_settings.view_transform,
          "look":scene.view_settings.look,"exposure":scene.view_settings.exposure,
          "image_colorspace":image.colorspace_settings.name,
          "source_scene":bpy.data.filepath or None,"bits":int(args.bits),
          "operation":"CPU OpenColorIO display transform; no geometry re-render"}
    args.output.with_suffix(args.output.suffix+".tonemap.json").write_text(json.dumps(info,indent=2))
    print("TIDE_TONEMAP="+json.dumps(info))


if __name__=="__main__":
    main()
