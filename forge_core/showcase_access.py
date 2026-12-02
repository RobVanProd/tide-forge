"""Native, editable access assembly for the original Tide Engine showcase.

The repaired scene is the authoritative geometry: every declared part is one
box (possibly rotated), suitable for an exact one-object Blender adapter. The
legacy variant records original deck/tread placements and conservative box
enclosures for round rails; it is diagnostic data, not a replacement claim for
the original evaluated Blender meshes.
"""
from __future__ import annotations

import copy
import json
import math
from pathlib import Path

import numpy as np


METRES_PER_UNIT = 3.0
LOWER_TOP = 2.1175
UPPER_TOP = 4.2975
FOUNDATION_TOP = .55
TREAD_COUNT = 36
RISE = (UPPER_TOP - LOWER_TOP) / TREAD_COUNT
GOING = .10
TREAD_WIDTH = .48
TREAD_THICKNESS = .045


def _srgb(color):
    return [12.92 * value if value <= .0031308 else 1.055 * value ** (1 / 2.4) - .055 for value in color]


PALETTE = [
    {"name": "Blue black steel", "showcase_key": "dark_metal", "color": _srgb([.022, .039, .042]), "metallic": .82, "roughness": .31},
    {"name": "Machined champagne bronze", "showcase_key": "bronze", "color": _srgb([.57, .34, .135]), "metallic": .87, "roughness": .25},
    {"name": "Warm inspection light", "showcase_key": "warm_light", "color": _srgb([.95, .48, .12]), "emission": 3.5, "roughness": .3},
]


class _Builder:
    def __init__(self, variant):
        self.variant = variant
        self.nodes, self.parts, self.constraints, self.stations = [], [], [], []

    def add(self, identifier, node, role):
        if any(part["id"] == identifier for part in self.parts):
            raise ValueError(f"Duplicate showcase part: {identifier}")
        node = copy.deepcopy(node)
        node["name"] = identifier
        self.parts.append({"id": identifier, "path": f"/root/children/{len(self.nodes)}", "role": role})
        self.nodes.append(node)
        return identifier

    def box(self, identifier, center, size, role, material=0, rotation=None, proxy=False):
        node = {"type": "box", "center": list(map(float, center)), "size": list(map(float, size)), "material": material}
        if rotation is not None:
            node["rotation"] = list(map(float, rotation))
        if proxy:
            node["legacy_proxy"] = "Rectangular enclosure of the original round member; verify collision against original evaluated mesh"
        return self.add(identifier, node, role)

    def beam(self, identifier, a, b, width, depth, role, material=1, proxy=False):
        """A local-X box between endpoints; local Y is horizontal side."""
        a, b = np.asarray(a, float), np.asarray(b, float)
        delta = b - a
        length = float(np.linalg.norm(delta))
        horizontal = math.hypot(delta[0], delta[1])
        if length <= 0:
            raise ValueError("Beam endpoints must differ")
        yaw = math.degrees(math.atan2(delta[1], delta[0])) if horizontal else 0
        pitch = -math.degrees(math.atan2(delta[2], horizontal))
        return self.box(identifier, (a + b) / 2, [length, width, depth], role, material,
                        rotation=[0, pitch, yaw], proxy=proxy)

    def station(self, part, point):
        self.stations.append({"part": part, "point": list(map(float, point))})

    def contact(self, identifier, a, b):
        self.constraints.append({"id": identifier, "type": "contact", "a": a, "b": b, "tolerance": 1e-6})

    def separate(self, identifier, a, b):
        self.constraints.append({"id": identifier, "type": "non_overlap", "a": a, "b": b, "tolerance": 1e-6})

    def scene(self):
        return {
            "version": 1,
            "name": "Tide Engine — repaired service access" if self.variant == "repaired" else "Tide Engine — legacy access diagnostic enclosures",
            "units": "scene units; one scene unit represents three metres",
            "bounds": [[-5.0, -2.6, .35], [7.7, -.30, 5.15]],
            "materials": copy.deepcopy(PALETTE),
            "root": {"type": "union", "children": self.nodes},
            "assembly": {"parts": self.parts, "constraints": self.constraints},
            "access": {"routes": [{"id": "lower_to_intake", "stations": self.stations,
                                     "clear_width": .30, "headroom": .70, "max_rise": .065,
                                     "min_going": .09, "tolerance": 1e-6}]},
            "showcase_access": {
                "variant": self.variant, "metres_per_unit": METRES_PER_UNIT,
                "geometry_contract": "Each repaired assembly part is exactly one native box with no bevel or hidden duplicate geometry",
                "design_targets": {"clear_width_metres": .9, "headroom_metres": 2.1,
                                   "maximum_rise_metres": .195, "minimum_going_metres": .27},
                "support_interface": {"existing_object": "Flooded basalt foundation", "world_top_z": FOUNDATION_TOP,
                                      "scope": "Landing posts terminate at this known surface; no load or strength calculation is claimed"},
                "scope": "Chosen visual/access geometry targets, not a building-code or structural certification",
                "legacy_approximation": None if self.variant == "repaired" else
                    "Original positions and sizes; unbeveled deck/tread box enclosures, rectangular enclosures of round rails/posts/stringers. Actual legacy render and collision ground truth use the original Blender scene.",
            },
        }


def _bridge(builder, identifier, x0, x1, y, z_center, width, *, opening=None, legacy=False):
    length = x1 - x0
    if legacy:
        count = max(3, int(length / .11))
        children = []
        for i in range(count):
            children.append({"type": "box", "center": [x0 + length * (i + .5) / count, y, z_center],
                             "size": [length / count * .73, width, .035], "material": 0})
        builder.add(identifier, {"type": "union", "children": children}, "walking_deck")
    else:
        builder.box(identifier, [(x0 + x1) / 2, y, z_center], [length, width, .035], "walking_deck")
    # The repaired solid deck retains the original bridge footprint and height.
    # The intentional change from grate gaps is recorded in the design metadata.
    for sign, side in ((-1, "front"), (1, "rear")):
        edge_y = y + width * .51 * sign
        builder.beam(f"{identifier}_edge_{side}", [x0, edge_y, z_center - .035],
                     [x1, edge_y, z_center - .035], .056, .056, "edge_beam", proxy=legacy)
        spans = [(x0, x1)]
        if opening is not None and sign == -1:
            spans = [(x0, opening[0]), (opening[1], x1)]
        for j, (left, right) in enumerate(spans):
            for height, level in ((.19, "mid"), (.36, "high")):
                builder.beam(f"{identifier}_rail_{side}_{j}_{level}", [left, edge_y, z_center + height],
                             [right, edge_y, z_center + height], .024, .024, "guard_rail", proxy=legacy)
            count = int((right - left) / .47) + 1
            for i in range(count + 1):
                x = left + (right - left) * i / count
                builder.box(f"{identifier}_post_{side}_{j}_{i:02}", [x, edge_y, z_center + .18],
                            [.024, .024, .36], "guard_post", material=0, proxy=legacy)


def _landing(builder, identifier, x0, x1, y0, y1, top):
    builder.box(identifier, [(x0 + x1) / 2, (y0 + y1) / 2, top - TREAD_THICKNESS / 2],
                [x1 - x0, y1 - y0, TREAD_THICKNESS], "landing")
    # Four visibly supported corners land on the original solid plinth.
    underside = top - TREAD_THICKNESS
    for i, (x, y) in enumerate(((x0 + .04, y0 + .04), (x1 - .04, y0 + .04),
                                (x0 + .04, y1 - .04), (x1 - .04, y1 - .04))):
        name = f"{identifier}_support_{i}"
        builder.box(name, [x, y, (FOUNDATION_TOP + underside) / 2], [.07, .07, underside - FOUNDATION_TOP], "landing_support", material=1)
        builder.contact(f"{identifier}_bearing_{i}", name, identifier)


def _landing_guard(builder, identifier, a, b):
    for height, level in ((.1725, "mid"), (.3425, "high")):
        aa, bb = np.array(a, float) + [0, 0, height], np.array(b, float) + [0, 0, height]
        builder.beam(f"{identifier}_{level}", aa, bb, .024, .024, "guard_rail")
    for i, endpoint in enumerate((a, b)):
        builder.box(f"{identifier}_post_{i}", np.array(endpoint, float) + [0, 0, .17125],
                    [.024, .024, .3425], "guard_post")


def _flight(builder, first_number, start_x, direction, y, base_top):
    # Each horizontal tread has the same exact run and rise. The side stringers
    # penetrate only the outer underside strips, leaving every walking top clear.
    slope = math.atan2(RISE, GOING)
    stringer_depth = .06
    stringer_offset = RISE / 2 - TREAD_THICKNESS - stringer_depth / (2 * math.cos(slope))
    for i in range(18):
        number = first_number + i
        x = start_x + direction * (i + .5) * GOING
        top = base_top + (i + 1) * RISE
        name = f"tread_{number:02}"
        builder.box(name, [x, y, top - TREAD_THICKNESS / 2], [GOING, TREAD_WIDTH, TREAD_THICKNESS], "stair_tread")
        builder.station(name, [x, y, top])
        if i:
            builder.separate(f"treads_{number-1:02}_{number:02}_separate", f"tread_{number-1:02}", name)
    end_x = start_x + direction * 18 * GOING
    end_top = base_top + 18 * RISE
    for sign, side in ((-1, "front"), (1, "rear")):
        builder.beam(f"flight_{first_number:02}_stringer_{side}",
                     [start_x, y + sign * .24, base_top + stringer_offset],
                     [end_x, y + sign * .24, end_top + stringer_offset],
                     .08, stringer_depth, "stair_stringer")
        # The rail follows the rise over successive tread centers. Handrail
        # endpoints stop at the landings; no rail closes a walking connection.
        rail_y = y + sign * .24
        builder.beam(f"flight_{first_number:02}_handrail_{side}",
                     [start_x, rail_y, base_top + .3425], [end_x, rail_y, end_top + .3425],
                     .028, .028, "guard_rail")
        for i in (0, 3, 6, 9, 12, 15, 17):
            x = start_x + direction * (i + .5) * GOING
            top = base_top + (i + 1) * RISE
            # Carry the post down through the tread into the stringer instead
            # of leaving its foot suspended outside the thin tread's edge.
            post_bottom = top - TREAD_THICKNESS - .02
            post_top = top + .3425 - RISE / 2
            post_height = post_top - post_bottom
            builder.box(f"flight_{first_number:02}_post_{side}_{i:02}",
                        [x, rail_y, (post_bottom + post_top) / 2], [.024, .024, post_height], "guard_post")


def _repaired():
    b = _Builder("repaired")
    _bridge(b, "upper_deck", 2.8, 7.3, -.74, 4.28, .48, opening=(2.90, 3.50))
    _bridge(b, "lower_deck", -4.65, 2.7, -2.0, 2.1, .45)
    _landing(b, "landing_bottom", 2.7, 3.44, -2.24, -1.76, LOWER_TOP)
    _landing(b, "landing_mid", 5.24, 5.74, -2.24, -1.11, LOWER_TOP + 18 * RISE)
    _landing(b, "landing_top", 2.96, 3.44, -1.59, -.98, UPPER_TOP)
    b.station("lower_deck", [2.50, -2.0, LOWER_TOP])
    b.station("landing_bottom", [3.07, -2.0, LOWER_TOP])
    _flight(b, 1, 3.44, 1, -2.0, LOWER_TOP)
    b.station("landing_mid", [5.49, -2.0, LOWER_TOP + 18 * RISE])
    b.station("landing_mid", [5.49, -1.35, LOWER_TOP + 18 * RISE])
    _flight(b, 19, 5.24, -1, -1.35, LOWER_TOP + 18 * RISE)
    b.station("landing_top", [3.20, -1.35, UPPER_TOP])
    b.station("upper_deck", [3.20, -.74, UPPER_TOP])
    b.station("upper_deck", [4.50, -.74, UPPER_TOP])
    b.contact("lower_deck_to_bottom_landing", "lower_deck", "landing_bottom")
    b.contact("first_flight_to_mid_landing", "tread_18", "landing_mid")
    b.contact("second_flight_to_top_landing", "tread_36", "landing_top")
    b.contact("top_landing_to_upper_deck", "landing_top", "upper_deck")
    # Exposed platform edges have guards; the entry/exit edges remain open.
    _landing_guard(b, "bottom_guard_front", [2.7, -2.24, LOWER_TOP], [3.44, -2.24, LOWER_TOP])
    _landing_guard(b, "bottom_guard_rear", [2.7, -1.76, LOWER_TOP], [3.44, -1.76, LOWER_TOP])
    mid_top = LOWER_TOP + 18 * RISE
    _landing_guard(b, "mid_guard_front", [5.24, -2.24, mid_top], [5.74, -2.24, mid_top])
    _landing_guard(b, "mid_guard_outer", [5.74, -2.24, mid_top], [5.74, -1.11, mid_top])
    _landing_guard(b, "mid_guard_rear", [5.24, -1.11, mid_top], [5.74, -1.11, mid_top])
    _landing_guard(b, "mid_guard_inner", [5.24, -1.76, mid_top], [5.24, -1.59, mid_top])
    _landing_guard(b, "top_guard_west", [2.96, -1.59, UPPER_TOP], [2.96, -.98, UPPER_TOP])
    _landing_guard(b, "top_guard_south", [2.96, -1.59, UPPER_TOP], [3.44, -1.59, UPPER_TOP])
    # Short return from the north side of flight 2 to the bridge opening edge.
    _landing_guard(b, "top_guard_east_return", [3.44, -1.11, UPPER_TOP], [3.44, -.98, UPPER_TOP])
    for side, left, right in (("west", 2.90, 2.96), ("east", 3.44, 3.50)):
        for height, level in ((.1725, "mid"), (.3425, "high")):
            b.beam(f"upper_entry_return_{side}_{level}",
                   [left, -.9848, UPPER_TOP + height], [right, -.9848, UPPER_TOP + height],
                   .024, .024, "guard_rail")
    scene = b.scene()
    scene["showcase_access"]["design"] = {
        "layout": "Two 18-riser flights with a U-turn landing, bottom landing and upper bridge entry landing",
        "riser_count": 36, "rise_per_step": RISE, "going_per_step": GOING,
        "tread_width": TREAD_WIDTH, "upper_front_rail_opening": [2.90, 3.50],
        "upper_entry_clear_width": .456,
        "deck_change": "Continuous box decks replace legacy open gratings at the same footprint and top surface",
    }
    return scene


def _legacy():
    b = _Builder("legacy")
    _bridge(b, "upper_deck", 2.8, 7.3, -.74, 4.28, .48, legacy=True)
    _bridge(b, "lower_deck", -4.65, 2.7, -2.0, 2.1, .45, legacy=True)
    start, finish = np.array([2.7, -2.0, 2.1]), np.array([4.5, -.74, 4.28])
    delta = finish - start
    direction = delta.copy(); direction[2] = 0; direction /= np.linalg.norm(direction)
    side = np.array([-direction[1], direction[0], 0])
    angle = math.degrees(math.atan2(delta[1], delta[0])) - 90
    b.station("lower_deck", [2.50, -2.0, LOWER_TOP])
    for i in range(22):
        center = start + delta * (i + .5) / 22
        identifier = f"legacy_tread_{i+1:02}"
        b.box(identifier, center, [.49, .125, .045], "stair_tread", rotation=[0, 0, angle])
        b.station(identifier, center + [0, 0, .0225])
    b.station("upper_deck", [4.5, -.74, UPPER_TOP])
    b.station("upper_deck", [4.9, -.74, UPPER_TOP])
    for sign, side_name in ((-1, "right"), (1, "left")):
        aa, bb = start + side * .27 * sign, finish + side * .27 * sign
        b.beam(f"legacy_stringer_{side_name}", aa - [0, 0, .08], bb - [0, 0, .08], .07, .07, "stair_stringer", proxy=True)
        b.beam(f"legacy_handrail_{side_name}", aa + [0, 0, .36], bb + [0, 0, .36], .028, .028, "guard_rail", proxy=True)
        for i, t in enumerate(np.linspace(0, 1, 7)):
            point = aa + (bb - aa) * t
            b.box(f"legacy_post_{side_name}_{i}", point + [0, 0, .18], [.024, .024, .36], "guard_post", proxy=True)
    scene = b.scene()
    scene["showcase_access"]["design"] = {"layout": "Original diagonal 22-tread flight and uninterrupted upper bridge rails",
        "riser_count": 22, "nominal_middle_rise": float(delta[2] / 22),
        "nominal_middle_going": float(np.linalg.norm(delta[:2]) / 22), "tread_width": .49}
    return scene


def build_access_scene(variant="repaired"):
    """Return a fresh native scene document without accessing Blender or files."""
    if variant == "repaired":
        return _repaired()
    if variant == "legacy":
        return _legacy()
    raise ValueError("Access variant must be repaired or legacy")


def write_examples(directory=None):
    directory = Path(directory) if directory is not None else Path(__file__).resolve().parents[1] / "examples"
    directory.mkdir(parents=True, exist_ok=True)
    result = []
    for variant in ("legacy", "repaired"):
        path = directory / f"tide_access_{variant}.json"
        path.write_text(json.dumps(build_access_scene(variant), indent=2, allow_nan=False) + "\n", encoding="utf-8")
        result.append(str(path))
    return result


if __name__ == "__main__":
    print(json.dumps({"examples": write_examples()}, indent=2))
