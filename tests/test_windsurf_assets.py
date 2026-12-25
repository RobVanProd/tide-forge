"""Windsurf scenes and the baked files made from them.

The checks read the baked files back through the layout stored in their JSON,
as the game does, and compare them with the native scenes.
"""
import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "scripts")]

import build_windsurf_assets as tools  # noqa: E402
from forge_core.agent import analyze_document  # noqa: E402
from forge_core.core import Scene  # noqa: E402

BOARDS = {  # length, beam, mass from docs/windsurf/CALIBRATION.md; litres, the rsx volume is a design choice
    "wave85": (2.26, .575, 6.05, 85), "freeride115": (2.41, .69, 7.0, 115),
    "slalom125": (2.44, .74, 7.4, 125), "rsx": (2.86, .93, 19.5, 220)}
# Scenery declares no spatial intent. The analyzer cannot settle the gap between
# the rider's feet; that stays unknown here and is measured on the mesh below.
UNCONSTRAINED = {"buoy", "helmet", "rib", "tower", "palm_tall", "palm_lean"}
UNDECIDED = {"rider": {"feet_apart"}}
BUDGET = {"board": (15_000, 30_000), "rider": (20_000, 35_000)}
TYPES = {"float32": "<f4", "int16": "<i2", "uint8": "u1", "uint16": "<u2", "uint32": "<u4"}


def baked(identifier):
    data = json.loads((tools.BAKED / f"{identifier}.json").read_text(encoding="utf-8"))
    mesh = data["mesh"]
    blob = (tools.BAKED / mesh["file"]).read_bytes()
    out = {}
    for name, a in mesh["attributes"].items():
        raw = np.frombuffer(blob, np.uint8, mesh["vertexCount"] * mesh["stride"], mesh["vertexOffset"]).reshape(-1, mesh["stride"])
        kind = np.dtype(TYPES[a["type"]])
        out[name] = raw[:, a["offset"]:a["offset"] + a["size"] * kind.itemsize].copy().view(kind)
    out["index"] = np.frombuffer(blob, TYPES[mesh["indexType"]], mesh["indexCount"], mesh["indexOffset"]).astype(np.int64)
    return data, blob, out


def welded(position, triangles):
    """Triangles over distinct positions: shading seams share their points exactly."""
    used, T = np.unique(triangles, return_inverse=True)
    points, back = np.unique(position[used], axis=0, return_inverse=True)
    return points.astype(float), back.ravel()[T].reshape(-1, 3)


def closed(T):
    """Every directed edge has exactly one opposite partner."""
    e = np.stack([T, np.roll(T, -1, 1)], -1).reshape(-1, 2)
    n = T.max() + 1
    ahead, back = np.sort(e[:, 0] * n + e[:, 1]), np.sort(e[:, 1] * n + e[:, 0])
    return bool((ahead[1:] != ahead[:-1]).all() and (ahead == back).all())


def volume(P, T):
    return float(np.einsum("ij,ij->", P[T[:, 0]], np.cross(P[T[:, 1]], P[T[:, 2]])) / 6)


class Scenes(unittest.TestCase):
    def test_scenes_load_and_declared_intent_passes(self):
        for identifier in tools.scene_ids():
            with self.subTest(identifier):
                document = tools.load_scene(identifier)
                Scene(document)
                report = analyze_document(document)
                open_items = {r["id"] for r in report["results"] if r["status"] != "pass"}
                self.assertEqual(open_items, UNDECIDED.get(identifier, set()))
                self.assertFalse([r for r in report["results"] if r["status"] == "fail"])
                expected = "unconstrained" if identifier in UNCONSTRAINED else "unknown" if identifier in UNDECIDED else "pass"
                self.assertEqual(report["status"], expected)

    def test_declared_intent_can_fail(self):
        document = tools.load_scene("freeride115")
        broken = copy.deepcopy(document)
        names = [p["id"] for p in broken["assembly"]["parts"]]
        a, b = names.index("strap_front_port"), names.index("strap_front_starboard")
        broken["root"]["children"][b] = copy.deepcopy(broken["root"]["children"][a])
        self.assertNotEqual(analyze_document(broken)["status"], "pass")


class Baked(unittest.TestCase):
    def test_files_match_scenes_and_budgets(self):
        total = 0
        for identifier in tools.scene_ids():
            with self.subTest(identifier):
                data, blob, a = baked(identifier)
                mesh = data["mesh"]
                self.assertEqual(data["source"]["sha256"], tools.scene_hash(tools.load_scene(identifier)), "scene changed since the bake")
                self.assertEqual(tools.hashlib.sha256(blob).hexdigest(), mesh["sha256"])
                self.assertEqual(len(blob), mesh["byteLength"])
                self.assertLess(a["index"].max(), mesh["vertexCount"])
                self.assertLess(int(a["material"].max()), len(mesh["materials"]))
                length = np.linalg.norm(a["normal"] / 32767, axis=1)
                self.assertLess(np.abs(length - 1).max(), 1e-3)
                self.assertTrue((a["position"] >= np.array(mesh["bounds"][0]) - 1e-5).all() and (a["position"] <= np.array(mesh["bounds"][1]) + 1e-5).all())
                low, high = BUDGET.get(data["kind"], (1_000, 8_000))
                self.assertTrue(low <= mesh["lods"][0]["triangles"] <= high, mesh["lods"][0]["triangles"])
        total = sum(p.stat().st_size for p in tools.BAKED.iterdir())
        self.assertLess(total, 6e6)

    def test_closed_parts_are_closed_and_face_outward(self):
        for identifier in tools.scene_ids():
            data, _, a = baked(identifier)
            mesh = data["mesh"]
            self.assertTrue(mesh["watertight"], identifier)
            for lod in mesh["lods"]:
                for g in lod["groups"]:
                    with self.subTest(identifier, part=g["name"], triangles=g["count"] // 3):
                        T = a["index"][g["first"]:g["first"] + g["count"]].reshape(-1, 3)
                        P, W = welded(a["position"], T)
                        face = np.cross(P[W[:, 1]] - P[W[:, 0]], P[W[:, 2]] - P[W[:, 0]])
                        shade = a["normal"][T].astype(float).sum(1)
                        area = np.linalg.norm(face, axis=1)
                        with_normal = area[np.einsum("ij,ij->i", face, shade) > 0].sum() / area.sum()
                        self.assertGreater(with_normal, .99)
                        if g["name"] in mesh["openParts"]:
                            self.assertFalse(closed(W))
                        else:
                            self.assertTrue(closed(W))
                            self.assertGreater(volume(P, W), 0)

    def test_the_closed_test_sees_a_hole(self):
        _, _, a = baked("fin_slalom")
        T = a["index"][:3 * 500].reshape(-1, 3)
        self.assertFalse(closed(welded(a["position"], T)[1]))

    def test_small_asset_rebakes_to_the_same_bytes(self):
        # A process of its own: the script fixes the BLAS kernel before numpy loads.
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run([sys.executable, str(ROOT / "scripts" / "build_windsurf_assets.py"), "--only", "fin_slalom", "--out", folder],
                           check=True, stdout=subprocess.DEVNULL)
            for suffix in ("json", "bin"):
                name = f"fin_slalom.{suffix}"
                self.assertEqual((Path(folder) / name).read_bytes(), (tools.BAKED / name).read_bytes())


class Hulls(unittest.TestCase):
    def test_dimensions_and_volume(self):
        for identifier, (length, beam, mass, litres) in BOARDS.items():
            with self.subTest(identifier):
                data, _, a = baked(identifier)
                self.assertEqual((data["length"], data["mass"]), (length, mass))
                self.assertAlmostEqual(data["beam"], beam, delta=.002)
                st = data["stations"]
                area = [np.trapezoid(np.subtract(s["zt"], s["zb"]), s["y"]) * 2 for s in st]
                table = np.trapezoid(area, [s["x"] for s in st]) * 1000
                self.assertAlmostEqual(table, data["volume"], delta=.02)
                hull = data["mesh"]["lods"][0]["groups"][0]
                self.assertEqual(hull["name"], "hull")
                P, T = welded(a["position"], a["index"][hull["first"]:hull["first"] + hull["count"]].reshape(-1, 3))
                for other in (litres, volume(P, T) * 1000, data["volumeCheck"]["kernel"]):
                    self.assertLess(abs(table / other - 1), .02)
                self.assertAlmostEqual(P[:, 0].min(), 0, delta=.003)
                self.assertAlmostEqual(P[:, 0].max(), length, delta=.003)
                self.assertTrue(.10 <= data["noseLift"] <= .20)

    def test_station_tables(self):
        for identifier in BOARDS:
            with self.subTest(identifier):
                data, _, _ = baked(identifier)
                st = data["stations"]
                x = np.array([s["x"] for s in st])
                self.assertTrue((np.diff(x) > 0).all() and 0 <= x[0] < 1e-3 and x[-1] <= data["length"])
                self.assertTrue(24 <= len(st) <= 32)
                hull = tools.Field(tools.load_scene(identifier), geometry="hull")
                for s in st:
                    y, zb, zt = (np.array(s[k]) for k in ("y", "zb", "zt"))
                    self.assertTrue(len(y) == len(zb) == len(zt) >= 9)
                    self.assertTrue(y[0] == 0 and abs(y[-1] - s["halfBeam"]) < 2e-6 and (np.diff(y) > 0).all())
                    self.assertTrue((zt >= zb - 1e-6).all())
                x = np.repeat(x, len(st[0]["y"]))
                y, zb, zt = (np.concatenate([s[k] for s in st]) for k in ("y", "zb", "zt"))
                middle = np.column_stack([x, y, (zb + zt) / 2])
                bottom, top = np.column_stack([x, y, zb]), np.column_stack([x, y, zt])
                # The surface is where the table says, on both sides of the keel.
                for side in (1, -1):
                    flip = np.array([1, side, 1])
                    self.assertLess(np.abs(hull(bottom * flip)).max(), 2e-5)
                    self.assertLess(np.abs(hull(top * flip)).max(), 2e-5)
                    self.assertLess(hull(middle * flip).max(), 2e-5)

    def test_physics_shape(self):
        for identifier in BOARDS:
            with self.subTest(identifier):
                data, _, _ = baked(identifier)
                st = data["stations"]
                x, keel = np.array([s["x"] for s in st]), np.array([s["zb"][0] for s in st])
                run = (x > .37 if identifier == "wave85" else x > .01) & (x < data["flatRun"] - .005)
                self.assertGreater(run.sum(), 4)
                self.assertLess(np.abs(keel[run]).max(), 2e-4)
                self.assertTrue((np.diff(keel[x > data["flatRun"]]) > 0).all())
                kick = data["tailLift"]
                self.assertTrue(kick > .004 if identifier == "wave85" else abs(kick) < 1e-3)
                # Hard rail aft: bottom and deck meet on the running surface. Round rail
                # forward: the widest point sits well above it.
                aft = min(st, key=lambda s: abs(s["x"] - .3))
                fore = min(st, key=lambda s: abs(s["x"] - .6 * data["length"]))
                self.assertLess(aft["zb"][-1] - aft["zb"][-3], .002)
                self.assertGreater(fore["zb"][-1] - fore["zb"][-3], .010)


class Rider(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data, _, cls.a = baked("rider")
        cls.bones = [b["name"] for b in cls.data["skeleton"]["bones"]]
        w = np.zeros((len(cls.a["position"]), len(cls.bones)))
        np.add.at(w, (np.arange(len(w))[:, None], cls.a["joints"]), cls.a["weights"] / 255)
        cls.w = w

    def own(self, *names):
        return self.w[:, [self.bones.index(n) for n in names]].sum(1)

    def part(self, name):
        g = next(g for g in self.data["mesh"]["lods"][0]["groups"] if g["name"] == name)
        return np.unique(self.a["index"][g["first"]:g["first"] + g["count"]])

    def test_weights_sum_to_one(self):
        self.assertTrue((self.a["weights"].astype(int).sum(1) == 255).all())
        self.assertLess(self.a["joints"].max(), len(self.bones))
        parents = [b["parent"] for b in self.data["skeleton"]["bones"]]
        self.assertTrue(all(p is None or p == -1 or (self.bones.index(p) if isinstance(p, str) else p) < i for i, p in enumerate(parents)))

    def test_no_bleeding(self):
        y = self.a["position"][:, 1]
        legs = {s: self.own(*[f"{n}{s}" for n in ("upperLeg", "lowerLeg", "foot")]) for s in "LR"}
        arms = {s: self.own(*[f"{n}{s}" for n in ("upperArm", "lowerArm", "hand")]) for s in "LR"}
        for s, sign in (("L", 1), ("R", -1)):
            self.assertLess(legs[s][sign * y < -.02].max(), 1e-9)
            self.assertLess(arms[s][sign * y < .09].max(), 1e-9)
            side = "left" if s == "L" else "right"
            self.assertGreater(arms[s][self.part(f"arm_{side}")].min(), .999)
            self.assertGreater(legs[s][self.part(f"foot_{side}")].min(), .999)
        self.assertLess(np.minimum(arms["L"] + arms["R"], legs["L"] + legs["R"]).max(), 1e-9)

    def test_feet_are_apart(self):
        P = self.a["position"]
        gap = P[self.part("foot_left"), 1].min() - P[self.part("foot_right"), 1].max()
        self.assertGreater(gap, .15)

    def test_stature(self):
        z = self.a["position"][:, 2]
        self.assertAlmostEqual(z.min(), self.data["skeleton"]["soleZ"], delta=.004)
        skull = z[self.part("head")].max()
        self.assertAlmostEqual(skull, self.data["skeleton"]["height"], delta=.03)


if __name__ == "__main__":
    unittest.main()
