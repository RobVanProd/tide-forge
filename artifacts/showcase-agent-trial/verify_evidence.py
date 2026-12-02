"""Check public-response invariants and existing-post guard connectivity.

This script imports no Tide Forge code and never reads a native scene file.
"""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
read = lambda name: json.loads((HERE / name).read_text())
before = read("before.inspect.json")
after = read("after.inspect.json")
pre_analysis = read("before.analysis.json")
post_analysis = read("after.analysis.json")
before_nodes = {node["path"]: node for node in before["nodes"]}
after_nodes = {node["path"]: node for node in after["nodes"]}
changed_paths = [path for path in before_nodes if before_nodes[path] != after_nodes[path]]
target_path = "/root/children/3"
assert changed_paths == [target_path], changed_paths
old_params = before_nodes[target_path]["parameters"]
new_params = after_nodes[target_path]["parameters"]
changed_fields = [field for field in old_params if old_params[field] != new_params[field]]
assert sorted(changed_fields) == ["center", "size"], changed_fields
assert old_params["center"][1:] == new_params["center"][1:]
assert old_params["size"][1:] == new_params["size"][1:]
assert before["constraints"] == after["constraints"]
assert before["access"] == after["access"]
assert before["geometry"] == after["geometry"]
assert len(before["parts"]) == len(after["parts"]) == 200
assert len(before_nodes) == len(after_nodes) == 201
assert all({k: v for k, v in a.items() if k != "bounds"} ==
           {k: v for k, v in b.items() if k != "bounds"}
           for a, b in zip(before["parts"], after["parts"]))
assert [part for part in before["parts"] if part["path"] != target_path] == [
    part for part in after["parts"] if part["path"] != target_path]
assert post_analysis["status"] == "pass"
assert post_analysis["summary"] == {"total": 219, "pass": 219, "fail": 0, "unknown": 0}

parts = {part["id"]: part for part in after["parts"]}
def bounds(part):
    entry = parts[part]
    assert entry["exact_box"] is True
    return entry["bounds"]
def overlapping_axes(a, b):
    lo_a, hi_a = bounds(a)
    lo_b, hi_b = bounds(b)
    return [min(hi_a[i], hi_b[i]) - max(lo_a[i], lo_b[i]) for i in range(3)]

rail = "upper_deck_rail_front_0_high"
post_ids = ["upper_deck_post_front_0_00", "upper_deck_post_front_0_01"]
post_overlaps = {part: overlapping_axes(rail, part) for part in post_ids}
assert all(all(width > 0 for width in widths) for widths in post_overlaps.values())
guard_segments = {}
for level in ["mid", "high"]:
    for side, ids, expected in [
        ("west", [f"upper_deck_rail_front_0_{level}", f"upper_entry_return_west_{level}"], [2.8, 2.96]),
        ("east", [f"upper_entry_return_east_{level}", f"upper_deck_rail_front_1_{level}"], [3.44, 7.3]),
    ]:
        spans = [[bounds(part)[0][0], bounds(part)[1][0]] for part in ids]
        gap = spans[1][0] - spans[0][1]
        assert gap <= 1e-6
        assert abs(spans[0][0] - expected[0]) <= 1e-6
        assert abs(spans[-1][1] - expected[1]) <= 1e-6
        assert all(width >= -1e-6 for width in overlapping_axes(*ids))
        guard_segments[f"{side}_{level}"] = {"parts": ids, "x_intervals": spans,
                                                "join_gap": gap, "coverage": expected}

result = {
    "method": "Equality and arithmetic checks on saved public CLI inspect/analyze responses only",
    "input_revision": before["revision"], "output_revision": after["revision"],
    "before_summary": pre_analysis["summary"], "after_summary": post_analysis["summary"],
    "before_access_summary": pre_analysis["access"]["summary"],
    "after_access_summary": post_analysis["access"]["summary"],
    "changed_node_paths": changed_paths, "changed_fields": changed_fields,
    "part_count_unchanged": 200, "node_count_unchanged": 201,
    "unrelated_nodes_unchanged": True, "unrelated_part_bounds_unchanged": True,
    "part_declarations_unchanged": True, "constraint_declarations_unchanged": True,
    "access_declarations_unchanged": True, "geometry_header_unchanged": True,
    "rail_endpoint_post_overlap_widths": post_overlaps,
    "guard_segments_outside_entry": guard_segments,
    "guard_evidence_limit": "Exact-box continuity is not a structural or code-compliance certificate",
}
(HERE / "verification.json").write_text(json.dumps(result, indent=2) + "\n")
print(json.dumps(result, indent=2))
