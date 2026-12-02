"""Check the final public replay against preserved initial trial evidence."""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
read = lambda name: json.loads((HERE / name).read_text())
before = read("final.before.analysis.json")
after = read("final.after.analysis.json")
assert before["summary"] == {"total": 223, "pass": 222, "fail": 1, "unknown": 0}
assert after["summary"] == {"total": 223, "pass": 223, "fail": 0, "unknown": 0}
assert before["access"]["summary"] == {"total": 173, "pass": 172, "fail": 1, "unknown": 0}
assert after["access"]["summary"] == {"total": 173, "pass": 173, "fail": 0, "unknown": 0}
assert after["status"] == "pass"
assert read("after.inspect.json") == read("final.after.inspect.json")
original_edit = read("transaction-result.json")
final_edit = read("final.transaction-result.json")
assert original_edit["changes"] == final_edit["changes"]
assert original_edit["revision"] == final_edit["revision"]
hash_lines = (HERE / "final.sha256").read_text().splitlines()
hashes = {line.split(maxsplit=1)[1].strip(): line.split(maxsplit=1)[0] for line in hash_lines}
assert hashes["artifacts/showcase-access/blocked-entry.json"] == "1148bf902d504ff1882d177995ae65e13f9b03b7d3dddd43a5ce43b994c1139c"
assert hashes["artifacts/showcase-agent-trial/repaired.json"] == hashes["artifacts/showcase-agent-trial/repaired.final.json"]
result = {
    "final_before_summary": before["summary"], "final_after_summary": after["summary"],
    "final_before_access_summary": before["access"]["summary"],
    "final_after_access_summary": after["access"]["summary"],
    "final_spatial_summary": after["spatial_summary"],
    "same_transaction_replayed": True, "same_changes_and_output_revision": True,
    "same_public_output_inspection": True, "original_and_final_repair_byte_identical": True,
    "input_file_unchanged": True, "file_sha256": hashes,
    "preview_reuse": "All matched previews depict the same byte-identical repaired scene; no rerender needed for checker-only change",
    "source_version_note": "See source-provenance.json; initial and final tool runs are distinct, with parent-supplied final source fingerprints",
}
(HERE / "final.verification.json").write_text(json.dumps(result, indent=2) + "\n")
print(json.dumps(result, indent=2))
