"""Derive the local repair solely from saved public inspection responses."""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
document = json.loads((HERE / "before.inspect.json").read_text())
parts = {part["id"]: part for part in document["parts"]}
nodes = {node["path"]: node for node in document["nodes"]}
def params(part):
    return nodes[parts[part]["path"]]["parameters"]

rail = params("upper_deck_rail_front_0_high")
west = params("upper_deck_post_front_0_00")["center"]
east = params("upper_deck_post_front_0_01")["center"]
new_center = [(west[0] + east[0]) / 2, rail["center"][1], rail["center"][2]]
new_size = [east[0] - west[0], rail["size"][1], rail["size"][2]]
transaction = {
    "expected_revision": document["revision"],
    "operations": [{"op": "set", "part": "upper_deck_rail_front_0_high",
                    "values": {"center": new_center, "size": new_size}}],
    "require_constraints": True,
}
(HERE / "transaction.json").write_text(json.dumps(transaction, indent=2) + "\n")
cameras = {
    "front": {"position": [3.2, -5.5, 4.49], "target": [3.2, -0.98, 4.49],
              "up": [0, 0, 1], "projection": "orthographic", "ortho_scale": 1.1},
    "top": {"position": [3.2, -1.05, 8.4], "target": [3.2, -1.05, 4.4],
            "up": [0, 1, 0], "projection": "orthographic", "ortho_scale": 1.4},
}
for name, camera in cameras.items():
    (HERE / f"{name}.requested.camera.json").write_text(json.dumps(camera, indent=2) + "\n")
print(json.dumps({"source_revision": document["revision"],
                  "rail_before": rail, "west_post_center": west,
                  "east_post_center": east, "transaction": transaction,
                  "requested_cameras": cameras}, indent=2))
