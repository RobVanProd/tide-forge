"""Losslessly archive the original verbatim trace and make its text index small."""
import gzip
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
raw_path = HERE / "transcript.jsonl"
archive_path = HERE / "transcript.jsonl.gz"
if not raw_path.exists():
    raise SystemExit("Original JSONL already archived; refusing to rewrite its evidence")
raw = raw_path.read_bytes()
records = [json.loads(line) for line in raw.splitlines()]
compressed = gzip.compress(raw, compresslevel=9, mtime=0)
archive_path.write_bytes(compressed)
assert gzip.decompress(archive_path.read_bytes()) == raw
assert archive_path.read_bytes() == gzip.compress(raw, compresslevel=9, mtime=0)
sha = lambda data: hashlib.sha256(data).hexdigest()
artifact_matches = {}
for path in sorted(HERE.iterdir()):
    if not path.is_file() or path.name.startswith("transcript.") or path.name == "manifest.json":
        continue
    artifact_matches.setdefault(sha(path.read_bytes()), []).append(path.name)

index_records = []
for number, record in enumerate(records, start=1):
    indexed = {key: record[key] for key in ["started_utc", "cwd", "argv", "command", "exit_code"]}
    indexed["original_jsonl_record"] = number
    for stream in ["stdout", "stderr"]:
        data = record[stream].encode()
        digest = sha(data)
        matches = artifact_matches.get(digest, []) if data else []
        if data and not matches:
            name = f"trace.{number:02d}.{stream}.txt"
            (HERE / name).write_bytes(data)
            matches = [name]
            artifact_matches[digest] = matches
        indexed[stream] = {"bytes": len(data), "sha256": digest, "artifacts": matches}
    index_records.append(indexed)

index = {
    "archive": archive_path.name,
    "archive_description": "Deterministic gzip (mtime=0) of the original verbatim raw JSONL command trace",
    "archive_bytes": len(compressed), "archive_sha256": sha(compressed),
    "original_raw_bytes": len(raw), "original_raw_sha256": sha(raw),
    "decompression_verified_byte_identical": True,
    "record_count": len(records), "records": index_records,
}
(HERE / "trace-index.json").write_text(json.dumps(index, indent=2) + "\n")
with (HERE / "transcript.txt").open("w") as handle:
    handle.write("Original verbatim raw trace: transcript.jsonl.gz (deterministic gzip, mtime=0).\n")
    handle.write(f"Raw bytes: {len(raw)}; raw SHA-256: {sha(raw)}\n")
    handle.write(f"Archive bytes: {len(compressed)}; archive SHA-256: {sha(compressed)}\n")
    handle.write("Decompression verified byte-identical before deleting the redundant uncompressed JSONL.\n")
    handle.write("Commands below are sorted by UTC start; raw_record identifies their original JSONL record.\n\n")
    for record in sorted(index_records, key=lambda item: item["started_utc"]):
        handle.write(f"[{record['started_utc']}] raw_record={record['original_jsonl_record']} exit={record['exit_code']}\n")
        handle.write(f"cwd: {record['cwd']}\n$ {record['command']}\n")
        for stream in ["stdout", "stderr"]:
            info = record[stream]
            handle.write(f"{stream}: {info['bytes']} bytes; SHA-256 {info['sha256']}\n")
            if info["artifacts"]:
                handle.write(f"{stream} artifacts: {', '.join(info['artifacts'])}\n")
        handle.write("\n")
raw_path.unlink()
lock = HERE / "transcript.lock"
if lock.exists():
    assert lock.stat().st_size == 0
    lock.unlink()
print(json.dumps({key: value for key, value in index.items() if key != "records"}, indent=2))
