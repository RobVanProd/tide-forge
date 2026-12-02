"""Verify matched metadata without modifying any preview image."""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
summary = {}
for view in ["front", "top", "oblique"]:
    before = json.loads((HERE / f"before.{view}.preview.json").read_text())
    after = json.loads((HERE / f"after.{view}.preview.json").read_text())
    assert before["camera"] == after["camera"]
    assert before["width"] == after["width"] == 256
    assert before["height"] == after["height"] == 192
    (HERE / f"{view}.resolved.camera.json").write_text(json.dumps(before["camera"], indent=2) + "\n")
    summary[view] = {
        "camera_matched": True, "width": 256, "height": 192,
        "before_unresolved_rays": before["unresolved_rays"],
        "after_unresolved_rays": after["unresolved_rays"],
        "before_milliseconds": before["milliseconds"],
        "after_milliseconds": after["milliseconds"],
        "renderer": before["renderer"], "gpu": before["gpu"],
        "before_steps": before["steps"], "after_steps": after["steps"], "rays": before["rays"],
    }
(HERE / "preview-verification.json").write_text(json.dumps(summary, indent=2) + "\n")
print(json.dumps(summary, indent=2))
