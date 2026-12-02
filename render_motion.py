"""Render and encode a short proof-of-3D camera arc using CPU Cycles and OIDN.

Run after the final hero scene has been saved:

  blender -b Tide_Engine.blend -t 4 -P render_motion.py -- \
    --frames 48 --fps 12 --width 640 --samples 6 --threads 4

The saved .blend is never modified.  Camera, render and timeline changes exist
only in this Blender process.  Use --resume after interruption, or --skip-render
to repeat only the denoise/encode stages using existing raw frames.
"""

import argparse
import hashlib
import json
import math
from pathlib import Path
import shutil
import subprocess
import sys
import time

import bpy
from mathutils import Matrix, Vector


ROOT=Path(__file__).resolve().parent


def parse_args():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--blend",type=Path,default=ROOT/"Tide_Engine.blend")
    parser.add_argument("--frames",type=int,default=48)
    parser.add_argument("--fps",type=int,default=12)
    parser.add_argument("--width",type=int,default=640)
    parser.add_argument("--samples",type=int,default=6)
    parser.add_argument("--threads",type=int,default=4)
    parser.add_argument("--max-bounces",type=int,default=4)
    parser.add_argument("--diffuse-bounces",type=int,default=1)
    parser.add_argument("--glossy-bounces",type=int,default=2)
    parser.add_argument("--caustics",action=argparse.BooleanOptionalAction,default=False)
    parser.add_argument("--control-file",type=Path,default=ROOT/"renders/motion_control.json",
                        help="Optional JSON with threads or stop_after_frame; checked between frames")
    parser.add_argument("--orbit-degrees",type=float,default=14.0,
                        help="Full arc width, centered on saved hero camera")
    parser.add_argument("--oidn",type=Path)
    parser.add_argument("--python",default=shutil.which("python3") or "python3")
    parser.add_argument("--ffmpeg",default=shutil.which("ffmpeg") or "ffmpeg")
    parser.add_argument("--output",type=Path,default=ROOT/"renders/tide_engine_motion.mp4")
    parser.add_argument("--raw-dir",type=Path,default=ROOT/"renders/motion_raw")
    parser.add_argument("--clean-dir",type=Path,default=ROOT/"renders/motion_clean")
    parser.add_argument("--resume",action="store_true")
    parser.add_argument("--skip-render",action="store_true")
    parser.add_argument("--render-only",action="store_true")
    parser.add_argument("--crf",type=int,default=18)
    args=parser.parse_args(sys.argv[sys.argv.index("--")+1:] if "--" in sys.argv else [])
    if min(args.frames,args.fps,args.width,args.samples,args.threads)<1:
        parser.error("Frame count, frame rate, width, samples and threads must be positive")
    if args.width%2:
        parser.error("Width must be even for H.264 yuv420p encoding")
    return args


def main():
    args=parse_args()
    started=time.perf_counter()
    if not bpy.data.filepath:
        bpy.ops.wm.open_mainfile(filepath=str(args.blend.resolve()))
    loaded_scene=Path(bpy.data.filepath).resolve()
    scene=bpy.context.scene
    camera=bpy.data.objects.get("Camera | HERO") or scene.camera
    if camera is None or camera.type!="CAMERA":
        raise RuntimeError("The saved scene has no hero camera")
    scene.camera=camera
    scene.render.engine="CYCLES"
    scene.cycles.device="CPU"
    scene.cycles.use_denoising=False
    scene.cycles.samples=args.samples
    scene.cycles.use_adaptive_sampling=False
    scene.cycles.max_bounces=args.max_bounces
    scene.cycles.diffuse_bounces=args.diffuse_bounces
    scene.cycles.glossy_bounces=args.glossy_bounces
    scene.cycles.caustics_reflective=args.caustics
    scene.cycles.caustics_refractive=args.caustics
    scene.render.threads_mode="FIXED"
    scene.render.threads=args.threads
    scene.render.use_persistent_data=True
    scene.render.resolution_x=args.width
    scene.render.resolution_y=2*round(args.width*.75/2)
    scene.render.resolution_percentage=100
    scene.render.pixel_aspect_x=1
    scene.render.pixel_aspect_y=1
    scene.render.fps=args.fps
    scene.render.fps_base=1
    scene.render.image_settings.file_format="PNG"
    scene.render.image_settings.color_mode="RGB"
    scene.render.image_settings.color_depth="8"
    scene.render.image_settings.compression=15
    scene.render.use_file_extension=True
    scene.render.film_transparent=False
    if hasattr(scene.render,"use_motion_blur"):
        scene.render.use_motion_blur=False

    target=Vector((.7,0,6.5))
    scene.frame_set(1)
    base_location=camera.location.copy()
    offset=base_location-target
    source_frame_start=1
    source_frame_end=120
    args.raw_dir.mkdir(parents=True,exist_ok=True)
    args.clean_dir.mkdir(parents=True,exist_ok=True)
    args.output.parent.mkdir(parents=True,exist_ok=True)
    manifest_path=args.output.with_suffix(".json")
    config={
        "source_blend":str(loaded_scene),
        "source_sha256":hashlib.sha256(loaded_scene.read_bytes()).hexdigest(),
        "renderer":"Blender Cycles",
        "blender_version":bpy.app.version_string,
        "device":"CPU",
        "samples":args.samples,
        "max_bounces":args.max_bounces,
        "diffuse_bounces":args.diffuse_bounces,
        "glossy_bounces":args.glossy_bounces,
        "caustics":args.caustics,
        "width":scene.render.resolution_x,
        "height":scene.render.resolution_y,
        "frame_count":args.frames,
        "fps":args.fps,
        "duration_seconds":args.frames/args.fps,
        "orbit_degrees":args.orbit_degrees,
        "camera_base":list(base_location),
        "camera_target":list(target),
        "lens_mm":camera.data.lens,
        "view_transform":scene.view_settings.view_transform,
        "look":scene.view_settings.look,
        "exposure":scene.view_settings.exposure,
        "source_animation_frames":[source_frame_start,source_frame_end],
        "raw_directory":str(args.raw_dir),
        "clean_directory":str(args.clean_dir),
    }
    previous=None
    if args.resume and manifest_path.exists():
        previous=json.loads(manifest_path.read_text())
        if previous.get("config")!=config:
            raise RuntimeError("Resume settings or source scene differ from the stored manifest; use fresh output folders or omit --resume")
    manifest={"config":config,"threads":args.threads,"frame_timings":[],
              "thread_history":[{"first_frame":1,"threads":args.threads}],
              "status":"rendering","output":str(args.output)}

    def record():
        manifest["elapsed_seconds"]=time.perf_counter()-started
        manifest_path.write_text(json.dumps(manifest,indent=2))

    def control(next_frame):
        if not args.control_file.exists():
            return False
        try:
            settings=json.loads(args.control_file.read_text())
        except (OSError,ValueError):
            return False
        threads=settings.get("threads",args.threads)
        if isinstance(threads,int) and 1<=threads<=64 and threads!=args.threads:
            args.threads=threads
            scene.render.threads=threads
            manifest["threads"]=threads
            manifest["thread_history"].append({"first_frame":next_frame,"threads":threads})
            print("MOTION_THREADS %d from frame%d"%(threads,next_frame),flush=True)
        return settings.get("stop_after_frame",False) is True

    record()
    if not args.skip_render:
        for i in range(args.frames):
            index=i+1
            if control(index):
                manifest["status"]="stopped_between_frames"
                record()
                print("MOTION_STOPPED before frame%d"%index,flush=True)
                return
            output=args.raw_dir/("frame_%04d.png"%index)
            if args.resume and output.exists() and output.stat().st_size>100:
                print("MOTION_FRAME %d/%d resumed %s"%(index,args.frames,output.name),flush=True)
                continue
            progress=i/(args.frames-1) if args.frames>1 else .5
            eased=progress*progress*(3-2*progress)
            angle=math.radians(args.orbit_degrees)*(eased-.5)
            source_frame=source_frame_start+progress*(source_frame_end-source_frame_start)
            scene.frame_set(int(source_frame),subframe=source_frame%1)
            camera.location=target+Matrix.Rotation(angle,4,"Z")@offset
            camera.rotation_euler=(target-camera.location).to_track_quat("-Z","Y").to_euler()
            scene.render.filepath=str(output.resolve())
            frame_start=time.perf_counter()
            bpy.ops.render.render(write_still=True)
            duration=time.perf_counter()-frame_start
            entry={"frame":index,"seconds":duration,"camera_angle_deg":math.degrees(angle),
                   "source_frame":source_frame,"bytes":output.stat().st_size}
            manifest["frame_timings"].append(entry)
            record()
            print("MOTION_FRAME %d/%d %.3fs angle=%+.3fdeg"%(index,args.frames,duration,math.degrees(angle)),flush=True)
    for index in range(1,args.frames+1):
        source=args.raw_dir/("frame_%04d.png"%index)
        if not source.exists():
            raise FileNotFoundError("Missing required motion frame: "+str(source))
    if args.render_only:
        manifest["status"]="rendered_raw_frames"
        record()
        print("MOTION_RENDER_COMPLETE "+str(manifest_path),flush=True)
        return

    manifest["status"]="denoising"
    record()
    denoise_started=time.perf_counter()
    for index in range(1,args.frames+1):
        source=args.raw_dir/("frame_%04d.png"%index)
        output=args.clean_dir/source.name
        if args.resume and output.exists() and output.stat().st_size>100:
            print("MOTION_DENOISE %d/%d resumed"%(index,args.frames),flush=True)
            continue
        command=[args.python,str(ROOT/"denoise_cpu.py"),str(source),str(output),
                 "--threads",str(args.threads),"--quality","high"]
        if args.oidn:
            command += ["--oidn",str(args.oidn)]
        frame_start=time.perf_counter()
        result=subprocess.run(command,check=True,capture_output=True,text=True)
        print("MOTION_DENOISE %d/%d %.3fs"%(index,args.frames,time.perf_counter()-frame_start),flush=True)
    manifest["denoise_seconds"]=time.perf_counter()-denoise_started
    manifest["denoiser"]="Intel Open Image Denoise; explicit CPU device; sRGB LDR"
    manifest["status"]="encoding"
    record()
    command=[args.ffmpeg,"-hide_banner","-loglevel","error","-y",
             "-framerate",str(args.fps),"-start_number","1",
             "-i",str(args.clean_dir/"frame_%04d.png"),
             "-frames:v",str(args.frames),"-c:v","libx264","-preset","slow",
             "-crf",str(args.crf),"-pix_fmt","yuv420p","-movflags","+faststart",
             "-threads",str(args.threads),"-an",str(args.output)]
    subprocess.run(command,check=True)
    manifest["status"]="complete"
    manifest["encoder"]={"codec":"H.264/libx264","crf":args.crf,"pixel_format":"yuv420p"}
    manifest["output_bytes"]=args.output.stat().st_size
    record()
    print("MOTION_COMPLETE "+json.dumps({"video":str(args.output),"manifest":str(manifest_path),
                                        "frames":args.frames,"fps":args.fps,
                                        "elapsed_seconds":manifest["elapsed_seconds"]}),flush=True)


if __name__=="__main__":
    main()
