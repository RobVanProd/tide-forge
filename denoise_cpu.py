"""CPU-only Intel Open Image Denoise wrapper for PNG, PFM and linear EXR.

Examples:
    python3 denoise_cpu.py noisy.png clean.png
    python3 denoise_cpu.py linear.exr clean.exr --albedo albedo.exr --normal normal.exr

EXR output deliberately stays scene-linear. Apply Blender's existing view
transform only when saving the final display image; do not tone-map twice.
"""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

import numpy as np
from PIL import Image

TOOLS = Path(__file__).resolve().parent.parent / "tools"
sys.path.insert(0, str(TOOLS / "python_deps"))
DEFAULT_OIDN = TOOLS / "oidn-2.5.1.x86_64.linux/bin/oidnDenoise"


def read_pfm(path):
    with open(path, "rb") as stream:
        magic = stream.readline().strip()
        if magic not in (b"PF", b"Pf"):
            raise ValueError("Not a PFM file")
        line = stream.readline()
        while line.startswith(b"#"):
            line = stream.readline()
        width, height = map(int, line.split())
        scale = float(stream.readline())
        dtype = "<f4" if scale < 0 else ">f4"
        channels = 3 if magic == b"PF" else 1
        data = np.frombuffer(stream.read(), dtype=dtype).reshape(height, width, channels)
        data = np.flipud(data).astype(np.float32, copy=True)
        if channels == 1:
            data = np.repeat(data, 3, axis=2)
        return data


def write_pfm(path, image):
    image = np.asarray(image, dtype="<f4")
    height, width, channels = image.shape
    if channels != 3:
        raise ValueError("PFM adapter expects three channels")
    with open(path, "wb") as stream:
        stream.write(("PF\n%d %d\n-1.0\n" % (width, height)).encode("ascii"))
        stream.write(np.ascontiguousarray(np.flipud(image)).tobytes())


def read_exr(path):
    import OpenEXR
    import Imath
    source = OpenEXR.InputFile(str(path))
    header = source.header()
    window = header["dataWindow"]
    width = window.max.x - window.min.x + 1
    height = window.max.y - window.min.y + 1
    float_pixel = Imath.PixelType(Imath.PixelType.FLOAT)
    available = header["channels"]
    if all(channel in available for channel in ("R", "G", "B")):
        channel_names = ("R", "G", "B")
    else:
        # Blender multilayer outputs prefix their combined color channels.
        suffixes = [name[:-1] for name in available if name.endswith("R")]
        prefix = next((p for p in suffixes if p+"G" in available and p+"B" in available
                       and "Combined" in p), None)
        if prefix is None:
            raise ValueError("EXR has no direct RGB or Combined RGB channels: %r" % list(available))
        channel_names = tuple(prefix+c for c in "RGB")
    rgb = np.stack([np.frombuffer(source.channel(c, float_pixel), dtype=np.float32)
                    .reshape(height, width) for c in channel_names], axis=-1)
    alpha = None
    alpha_name = channel_names[0][:-1]+"A"
    if alpha_name in available:
        alpha = np.frombuffer(source.channel(alpha_name, float_pixel), dtype=np.float32).reshape(height,width).copy()
    source.close()
    return rgb, alpha


def write_exr(path, rgb, alpha=None):
    import OpenEXR
    import Imath
    height,width,_ = rgb.shape
    header = OpenEXR.Header(width,height)
    channel = Imath.Channel(Imath.PixelType(Imath.PixelType.FLOAT))
    header["channels"] = {c:channel for c in "RGB"}
    data={c:np.ascontiguousarray(rgb[:,:,i],dtype=np.float32).tobytes() for i,c in enumerate("RGB")}
    if alpha is not None:
        header["channels"]["A"]=channel
        data["A"]=np.ascontiguousarray(alpha,dtype=np.float32).tobytes()
    target=OpenEXR.OutputFile(str(path),header)
    target.writePixels(data)
    target.close()


def load(path):
    if path.suffix.lower()==".exr":
        rgb,alpha=read_exr(path)
        return rgb,alpha,True
    if path.suffix.lower()==".pfm":
        return read_pfm(path),None,True
    img=Image.open(path).convert("RGBA")
    arr=np.asarray(img,dtype=np.float32)/255.0
    return arr[:,:,:3],arr[:,:,3],False


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input",type=Path)
    parser.add_argument("output",type=Path)
    parser.add_argument("--albedo",type=Path)
    parser.add_argument("--normal",type=Path)
    parser.add_argument("--oidn",type=Path,default=DEFAULT_OIDN)
    parser.add_argument("--threads",type=int,default=9)
    parser.add_argument("--quality",choices=("high","balanced","fast"),default="high")
    parser.add_argument("--clean-aux",action="store_true",help="Only for known clean auxiliary images")
    args=parser.parse_args()
    rgb,alpha,hdr=load(args.input)
    if hdr and args.output.suffix.lower() not in (".exr",".pfm"):
        raise ValueError("HDR denoising must output EXR/PFM; apply Blender's view transform separately")
    start=time.perf_counter()
    with tempfile.TemporaryDirectory(prefix="tide_oidn_") as directory:
        folder=Path(directory)
        source=folder/"input.pfm"
        output=folder/"output.pfm"
        write_pfm(source,rgb)
        command=[str(args.oidn),"--device","cpu","--hdr" if hdr else "--ldr",str(source),
                 "--output",str(output),"--threads",str(args.threads),"--quality",args.quality]
        if not hdr:
            command.append("--srgb")
        for flag,path in (("--alb",args.albedo),("--nrm",args.normal)):
            if path:
                auxiliary,_,_=load(path)
                if auxiliary.shape!=rgb.shape:
                    raise ValueError("Auxiliary dimensions differ from beauty image")
                target=folder/(flag[2:]+".pfm")
                write_pfm(target,auxiliary)
                command += [flag,str(target)]
        if args.clean_aux:
            command.append("--clean_aux")
        result=subprocess.run(command,check=True,capture_output=True,text=True)
        print(result.stdout,end="")
        if result.stderr:
            print(result.stderr,file=sys.stderr,end="")
        cleaned=read_pfm(output)
    args.output.parent.mkdir(parents=True,exist_ok=True)
    suffix=args.output.suffix.lower()
    if suffix==".exr":
        write_exr(args.output,cleaned,alpha)
    elif suffix==".pfm":
        write_pfm(args.output,cleaned)
    else:
        data=np.clip(np.rint(cleaned*255.0),0,255).astype(np.uint8)
        if alpha is not None and np.any(alpha<.999):
            data=np.dstack((data,np.clip(np.rint(alpha*255.0),0,255).astype(np.uint8)))
        Image.fromarray(data).save(args.output)
    info={"input":str(args.input),"output":str(args.output),"device":"CPU",
          "denoiser":"Intel Open Image Denoise 2.5.1","quality":args.quality,
          "threads":args.threads,"scene_linear":hdr,"width":int(rgb.shape[1]),
          "height":int(rgb.shape[0]),"seconds":time.perf_counter()-start,
          "albedo":str(args.albedo) if args.albedo else None,
          "normal":str(args.normal) if args.normal else None}
    args.output.with_suffix(args.output.suffix+".denoise.json").write_text(json.dumps(info,indent=2))
    print(json.dumps(info,indent=2))


if __name__=="__main__":
    main()
