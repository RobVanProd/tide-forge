"""Record exact public commands and their actual results for this trial."""
import argparse
import datetime
import fcntl
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys

HERE = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument("--save")
parser.add_argument("--quiet", action="store_true")
parser.add_argument("command", nargs=argparse.REMAINDER)
args = parser.parse_args()
env = os.environ.copy()
env["PYTHONDONTWRITEBYTECODE"] = "1"
stamp = datetime.datetime.now(datetime.timezone.utc).isoformat()
result = subprocess.run(args.command, capture_output=True, text=True, env=env)
entry = {"started_utc": stamp, "cwd": os.getcwd(), "argv": args.command,
         "command": shlex.join(args.command), "exit_code": result.returncode,
         "stdout": result.stdout, "stderr": result.stderr}
with (HERE / "transcript.lock").open("a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    with (HERE / "transcript.jsonl").open("a") as handle:
        handle.write(json.dumps(entry) + "\n")
    with (HERE / "transcript.txt").open("a") as handle:
        handle.write(f"\n[{stamp}] $ {entry['command']}\n")
        handle.write(result.stdout)
        if result.stderr:
            handle.write("\n[stderr]\n" + result.stderr)
        handle.write(f"\n[exit_code={result.returncode}]\n")
if args.save:
    output = HERE / args.save
    if output.parent != HERE:
        raise ValueError("Saved output must be directly in the trial directory")
    output.write_text(result.stdout)
if args.quiet:
    print(json.dumps({"command": entry["command"], "exit_code": result.returncode,
                      "saved_stdout": args.save, "stdout_bytes": len(result.stdout)}))
else:
    sys.stdout.write(result.stdout)
sys.stderr.write(result.stderr)
raise SystemExit(result.returncode)
