"""Build a file/command manifest after all recorded commands have finished."""
import datetime
import gzip
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
raw_trace = HERE / "transcript.jsonl"
archived_trace = HERE / "transcript.jsonl.gz"
trace_bytes = raw_trace.read_bytes() if raw_trace.exists() else gzip.decompress(archived_trace.read_bytes())
records = [json.loads(line) for line in trace_bytes.splitlines()]
records.sort(key=lambda record: record["started_utc"])
with (HERE / "commands.txt").open("w") as handle:
    handle.write("Recorded commands in UTC start order; complete original results are in transcript.jsonl.gz, indexed in transcript.txt.\n\n")
    for record in records:
        handle.write(f"{record['started_utc']} exit={record['exit_code']}\n{record['command']}\n\n")

files = {}
for path in sorted(HERE.iterdir()):
    if not path.is_file() or path.name in {"manifest.json", "transcript.lock"}:
        continue
    data = path.read_bytes()
    files[path.name] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
manifest = {
    "created_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "artifact_directory": str(HERE),
    "source_path": "artifacts/showcase-access/blocked-entry.json",
    "source_sha256": "1148bf902d504ff1882d177995ae65e13f9b03b7d3dddd43a5ce43b994c1139c",
    "repaired_scene": "repaired.final.json",
    "repaired_sha256": files["repaired.final.json"]["sha256"],
    "recorded_commands": len(records),
    "public_cli_commands": sum(record["argv"][:3] == ["python", "-m", "forge_core.cli"] for record in records),
    "recorded_nonzero_exit_commands": [
        {"started_utc": record["started_utc"], "command": record["command"], "exit_code": record["exit_code"]}
        for record in records if record["exit_code"] != 0
    ],
    "exclusions": ["manifest.json (self-reference)", "transcript.lock (transient recorder lock)"],
    "files": files,
}
(HERE / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(json.dumps({key: value for key, value in manifest.items() if key != "files"}, indent=2))
print(f"Hashed {len(files)} artifact files.")
