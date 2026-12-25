"""Author the four boards as native scenes.

Frame: x forward, y port, z up; z = 0 is the plane of the flat run at the keel.
Everything below is a constant-radius or elliptic surface, so each number has a
direct meaning on a real shaping plan:

* outline: an ellipse forward of the widest point, large circular arcs aft of it;
* rocker: a plane aft, tangent to an elliptic cylinder forward (scoop), and for
  the wave board to a second one aft (tail kick);
* vee: the bottom rolled by the vee angle to each side and intersected. The
  scoop is also yawed, so vee grows toward the nose;
* deck: one large ellipsoid; its fullness is solved so the volume is nominal;
* rails: rounded over the top everywhere, sharp below aft, tucked and rounded
  below forward. The tuck deepens with x (see hull_objects).

DESIGN CHOICE: every value in SPECS except length, beam, volume, mass, fin span,
the RS:X mean beam, straps and mast foot and the two flat runs, which come from
CALIBRATION.md. They are ordinary dimensions for each board type, not measurements
of a product.
"""
import copy
import math

import numpy as np

from nodes import (BIG, blend, box, complement, difference, ellipsoid, half_space, intersection, material, move,  # noqa: F401
                   node, r6, ref, rod, round_intersection, sphere, union)

SPECS = {
    "wave85": dict(
        name="Wave board 85 L", length=2.26, beam=.575, volume=.085, mass=6.05,
        widest=1.12, tail_foot=.345, sharp=.030, corner=.035, tail_curve=(.50, .39), flat=(.36, .86), kick=.009,
        nose=.150, scoop=1.13, vee=2.4, scoop_yaw=9, deck_radius=1.0, deck_ends=(.047, .190),
        rail=.055, tuck=.050, hard=(.42, .95), mast=(1.18, 1.34), fin_x=.235,
        fin=dict(id="fin_wave", span=.29, area=.0247, rakeDeg=30),
        front=(.78, .165, 52), rear=(.285, 0., 82),
        colors=("#f4f1ea", "#e4572e", "#1b2a34", "#f2b134"), deck_grip="#2b3138", graphic="wave"),
    "freeride115": dict(
        name="Freeride board 115 L", length=2.41, beam=.69, volume=.115, mass=7.0,
        widest=1.17, tail_foot=.45, sharp=.012, corner=.08, flat=(0, .94), kick=0,
        nose=.125, scoop=1.15, vee=1.8, scoop_yaw=8, deck_radius=1.15, deck_ends=(.055, .172),
        rail=.055, tuck=.045, hard=(.62, 1.15), mast=(1.22, 1.40), fin_x=.175,
        fin=dict(id="fin_freeride", span=.40, area=.0381, rakeDeg=14),
        front=(.80, .205, 50), rear=(.265, .135, 76),
        colors=("#f3f5f4", "#1583a8", "#12313f", "#ff9f1c"), deck_grip="#30363c", graphic="freeride"),
    "slalom125": dict(
        name="Slalom board 125 L", length=2.44, beam=.74, volume=.125, mass=7.4,
        widest=1.20, tail_foot=.535, sharp=.012, corner=.05, flat=(0, 1.05), kick=0,
        nose=.112, scoop=1.13, vee=1.2, scoop_yaw=7, deck_radius=1.5, deck_ends=(.056, .160),
        rail=.050, tuck=.042, hard=(.75, 1.28), mast=(1.20, 1.40), fin_x=.165,
        fin=dict(id="fin_slalom", span=.42, area=.0387, rakeDeg=6),
        front=(.74, .245, 50), rear=(.225, .20, 74),
        colors=("#20242a", "#d7ef3c", "#f4f4f2", "#111417"), deck_grip="#23272c", graphic="slalom"),
    "rsx": dict(
        name="RS:X class board", length=2.86, beam=.93, volume=.220, mass=19.5,
        widest=1.42, tail_foot=None, mean_beam=.77, sharp=.012, corner=.06, flat=(0, 1.30), kick=0,
        nose=.140, scoop=1.12, vee=1.0, scoop_yaw=6, deck_radius=2.4, deck_ends=(.066, .190),
        rail=.055, tuck=.045, hard=(.95, 1.55), mast=(1.28, 1.60), fin_x=.195,
        fin=dict(id="fin_rsx", span=.655, area=.063, rakeDeg=8),
        front=(.88, .45, 48), rear=(.30, .31, 70),
        colors=("#f1f3f3", "#1c4e9c", "#b9c4cc", "#d62f3a"), deck_grip="#3a424b", graphic="rsx"),
}


def tail_radius(spec):
    """Radius of the aft outline arcs that gives the tail beam one foot off."""
    narrow = (spec["beam"] - spec["tail_foot"]) / 2
    return ((spec["widest"] - .3048) ** 2 + narrow ** 2) / (2 * narrow)


def outline(spec, aft):
    """Plan shape as a vertical prism."""
    b, xm, d = spec["beam"] / 2 + spec["beam_extra"], spec["widest"], spec["sharp"]
    # Two ellipses set apart by d meet in a slightly pointed nose at x = length.
    fore = (spec["length"] + spec["nose_extra"] - xm) / math.sqrt(1 - (d / (b + d)) ** 2)
    prism = lambda a, half, y: node("cylinder", radius=1, height=6, scale=[a, 1, half], rotation=[90, 0, 0], center=[xm, y, 0])
    nose = intersection(prism(fore, b + d, -d), prism(fore, b + d, d))
    arc = lambda side: node("cylinder", radius=aft, height=6, rotation=[90, 0, 0], center=[xm, side * (b - aft), 0])
    return union(nose, intersection(arc(1), arc(-1), half_space([1, 0, 0], xm)))


def transom(spec):
    """What ends the plan aft: a straight cut, or half an ellipse for a rounded tail."""
    if "tail_curve" not in spec:
        return half_space([-1, 0, 0], spec["tail_extra"])
    a, b = spec["tail_curve"]
    x = a - spec["tail_extra"]
    return union(half_space([-1, 0, 0], -x), node("cylinder", radius=1, height=6, scale=[a, 1, b], rotation=[90, 0, 0], center=[x, 0, 0]))


def bottom(spec):
    """Rocker and vee: everything above the hull bottom."""
    f0, f1 = spec["flat"]
    a = spec["scoop"] * (spec["length"] - f1)
    # The nose end of the scoop reaches the requested lift.
    c = spec["nose"] / (1 - math.sqrt(1 - ((spec["length"] - f1) / a) ** 2))
    pieces = [node("cylinder", radius=1, height=3, scale=[a, 1, c], center=[0, 0, c]),
              intersection(half_space([0, 0, -1]), half_space([1, 0, 0]), *([half_space([-1, 0, 0], f1 - f0)] if f0 else []))]
    if spec["kick"]:
        radius = f0 * f0 / (2 * spec["kick"])
        pieces.append(node("cylinder", radius=radius, height=3, center=[f0 - f1, 0, radius]))
    halves = []
    for sign in (1, -1):
        yawed = move(union(*pieces), rotation=[0, 0, sign * spec["scoop_yaw"]])
        if f0:  # keep the tail kick square to the keel
            yawed = union(move(union(pieces[0], pieces[1]), rotation=[0, 0, sign * spec["scoop_yaw"]]), pieces[2],
                          intersection(half_space([0, 0, -1]), half_space([1, 0, 0]), half_space([-1, 0, 0], f1 - f0)))
        halves.append(move(yawed, translate=[f1, 0, 0], rotation=[sign * spec["vee"], 0, 0]))
    return intersection(*halves)


def deck(spec, sag):
    """Ellipsoid through the tail and nose deck heights, ``sag`` above the chord amidships."""
    c, L = .5, spec["length"]
    tail, nose = spec["deck_ends"]
    p = math.atan((nose - tail) / L)
    lengthwise = (L / math.cos(p)) ** 2 / (8 * sag)
    x, z = L / 2 - sag * math.sin(p), (tail + nose) / 2 + sag * math.cos(p)
    return ellipsoid([math.sqrt(lengthwise * c), math.sqrt(spec["deck_radius"] * c), c],
                     [x + c * math.sin(p), 0, z - c * math.cos(p)], rotation=[0, -math.degrees(p), 0])


def ends(field, length):
    """Smallest and largest x reached by the hull on the centre plane."""
    zs = np.linspace(.0, .33, 1651)
    found = []
    for inner, outer in ((.4, -.2), (length - .4, length + .2)):
        for _ in range(22):
            x = (inner + outer) / 2
            inside = (field(np.column_stack([np.full(1651, x), np.zeros(1651), zs])) < 0).any()
            inner, outer = (x, outer) if inside else (inner, x)
        found.append(inner)
    return found


def hull_objects(spec, aft, sag):
    """Named definitions; the last one, ``hull``, is the solid the table is read from."""
    x1, x2 = spec["hard"]
    half = spec["beam"] / 2
    # Variable rail: the rounding acts between the top and a lowered copy of the
    # bottom. Ahead of x2 the copy is the bottom itself and the edge is fully
    # round; aft of x2 it drops away, so the real bottom cuts the rounding off
    # at a growing angle until, at x1, nothing is left but a sharp corner.
    drop = math.degrees(math.atan(spec["tuck"] / (x2 - x1)))
    limits = box([spec["length"] + .04, spec["beam"] + .02, .5], [spec["length"] / 2, 0, .22])
    return {
        "plan": round_intersection(spec["corner"], outline(spec, aft), transom(spec)),
        "top": round_intersection(spec["rail"], ref("plan"), deck(spec, sag)),
        "bottom": bottom(spec),
        "lowered": union(ref("bottom"), move(move(ref("bottom"), translate=[-x2, 0, 0]), rotation=[0, -drop, 0], translate=[x2, 0, 0])),
        "hull": intersection(limits, ref("bottom"), round_intersection(spec["tuck"], ref("top"), ref("lowered"))),
    }


def outset(name, distance):
    """A solid grown by ``distance``: the smooth union of a body with itself."""
    return blend(4 * abs(distance), ref(name), ref(name))


def strap(point, normal, toe_degrees, side, webbing, sleeve):
    """Foot strap: a flattened torus, half buried, across the foot direction."""
    tilt = math.degrees(math.atan2(-normal[1], normal[2]))
    pitch = math.degrees(math.atan2(normal[0], normal[2]))
    yaw = -90 - side * toe_degrees + 180
    band = intersection(node("torus", major_radius=.080, minor_radius=.0055, scale=[1, 5.2, .98]), half_space([0, 0, -1], .012), material=webbing)
    pad = intersection(node("torus", major_radius=.080, minor_radius=.0095, scale=[1, 3.9, .98]), half_space([0, 0, -1], -.012), material=sleeve)
    return move(move(union(pad, band), rotation=[0, 0, yaw]), translate=list(point), rotation=[tilt, pitch, 0])


def plugs(point, normal, toe_degrees, side):
    """Where the two strap screws enter the deck."""
    a = math.radians(-side * toe_degrees + 90)
    return [[point[0] + s * .080 * math.cos(a), point[1] + s * .080 * math.sin(a), point[2]] for s in (1, -1)]


def stripe(center, size, degrees):
    return box([*size, 1], [*center, 0], rotation=[0, 0, degrees])


def graphics(spec):
    """Deck and bottom colours: (region, material index), first match wins."""
    L, b = spec["length"], spec["beam"] / 2
    kind = spec["graphic"]
    out = []
    if kind == "wave":
        out += [(stripe([1.86, .03], [.055, 2], 32), 4), (stripe([1.97, .03], [.10, 2], 32), 3)]
        out += [(union(*[stripe([1.62, .03], [.018, 2], 32)]), 3)]
        out += [(half_space([-1, 0, 0], -(L - .13)), 4)]
    elif kind == "freeride":
        out += [(intersection(stripe([1.80, 0], [.95, .05], 9), half_space([-1, 0, 0], -1.50)), 5)]
        out += [(intersection(stripe([2.02, .37], [1.3, .55], -9), half_space([-1, 0, 0], -1.50)), 3)]
        out += [(intersection(stripe([2.02, -.42], [1.3, .55], 9), half_space([-1, 0, 0], -1.50)), 4)]
    elif kind == "slalom":
        out += [(stripe([1.62, y], [.020, .95], a), 3) for y, a in ((.42, -58), (-.42, 58))]
        out += [(intersection(stripe([2.14, y], [.11, .95], a)), 3) for y, a in ((.42, -58), (-.42, 58))]
        out += [(intersection(stripe([1.92, y], [.045, .95], a)), 4) for y, a in ((.42, -58), (-.42, 58))]
    else:
        out += [(intersection(stripe([2.0, .20], [2.4, .11], 5), half_space([-1, 0, 0], -1.72)), 3)]
        out += [(intersection(stripe([2.0, -.20], [2.4, .11], -5), half_space([-1, 0, 0], -1.72)), 3)]
        out += [(intersection(stripe([2.0, .315], [2.4, .025], 5), half_space([-1, 0, 0], -1.72)), 5)]
        out += [(intersection(stripe([2.0, -.315], [2.4, .025], -5), half_space([-1, 0, 0], -1.72)), 5)]
    return out


def build(identifier, tools):
    """Return the scene. ``tools`` is the bake module, used to solve and measure."""
    spec = {**copy.deepcopy(SPECS[identifier]), "nose_extra": .06, "tail_extra": .01, "beam_extra": .006}
    L, half = spec["length"], spec["beam"] / 2
    bounds = [[-.05, -half - .05, -.06], [L + .05, half + .05, .34]]
    materials = [material("Deck", spec["colors"][0], .34), material("Hull bottom", "#e9ecec" if identifier != "slalom125" else "#17191d", .16),
                 material("Grip pad", spec["deck_grip"], .92), material("Graphic A", spec["colors"][1], .3),
                 material("Graphic B", spec["colors"][2], .3), material("Accent", spec["colors"][3], .3),
                 material("Track", "#0d0f11", .55), material("Webbing", "#15171a", .85), material("Strap sleeve", spec["colors"][1] if identifier != "rsx" else "#2a2f36", .8),
                 material("Metal", "#aeb4b8", .3, .9)]
    stub = {"bounds": bounds, "materials": materials}

    def shape(aft, sag):
        return tools.Field({**stub, "objects": r6(hull_objects(spec, aft, sag)), "root": ref("hull")})

    def measure(aft, sag):
        """Rounding eats into the plan; extend it until ends and beam are as stated."""
        for _ in range(20):
            field = shape(aft, sag)
            tail, nose = ends(field, L)
            narrow = half - tools.station_table(field, L, np.linspace(.7, 1.2, 9) * spec["widest"], 3)["halfBeam"].max()
            if abs(L - nose) < 2e-5 and abs(tail + 5e-4) < 5e-5 and abs(narrow) < 3e-5:
                break
            spec["beam_extra"] += narrow
            spec["nose_extra"] += 1.9 * (L - nose)  # the tip moves about half as fast
            spec["tail_extra"] += tail + 5e-4
        else:
            raise ValueError("ends did not settle")
        return field, tools.station_table(field, L, tools.station_positions(L), 13)

    aft = tail_radius(spec) if spec["tail_foot"] else None
    sag = .015
    if not aft:  # the RS:X sheet gives a mean beam, not a tail beam
        low, high = 1.5, 15.0
        for _ in range(12):
            aft = (low + high) / 2
            table = measure(aft, sag)[1]
            mean = np.trapezoid(2 * table["halfBeam"], table["x"]) / L
            low, high = (aft, high) if mean < spec["mean_beam"] else (low, aft)
    low, high = .0005, .06
    for _ in range(14):
        sag = (low + high) / 2
        volume = tools.table_volume(measure(aft, sag)[1])
        low, high = (sag, high) if volume < spec["volume"] else (low, sag)
    objects = hull_objects(spec, aft, sag)
    field, table = measure(aft, sag)
    print(f"{identifier}: deck sag {sag * 1000:.1f} mm, volume {tools.table_volume(table) * 1000:.2f} L, "
          f"thickness {(table['zt'][:, 0] - table['zb'][:, 0]).max():.4f}, extra {spec['nose_extra']:.4f} {spec['tail_extra']:.4f}, aft {aft:.3f}")

    def on_deck(x, y):
        zs = np.linspace(.34, 0, 6801)
        z = zs[np.argmax(field(np.column_stack([np.full(6801, x), np.full(6801, y), zs])) < 0)]
        point = [x, y, float(z)]
        return point, field.normal(np.array([point]))[0]

    # Straps. For the RS:X the sheet's 0.45 m is where the heel presses, right at
    # the rail; the strap itself has to sit inboard of it.
    placed, parts, anchors = [], [], []
    for name in ("front", "rear"):
        x, y, toe = spec[name]
        row = tools.station_table(field, L, [x], 3)
        drawn = min(y, float(row["halfBeam"][0]) - .125)
        for side in ((1, -1) if y else (1,)):
            point, normal = on_deck(x, side * drawn)
            anchors += plugs(point, normal, toe, side if y else 1)
            placed.append((f"strap_{name}" + ("_port" if side > 0 else "_starboard") * bool(y), strap(point, normal, toe, side, 7, 8), point))

    # Grip pads: the deck grown by 4 mm, cut to a region inside the rails.
    front_x, rear_x = spec["front"][0], spec["rear"][0]
    reach = front_x + .15
    inset = complement(blend(.18, complement(ref("plan")), complement(ref("plan"))))  # shrunk by 45 mm
    objects["pad_area"] = intersection(
        inset, half_space([-1, 0, 0], -.045), half_space([0, 0, -1], -.030),
        union(node("cylinder", radius=1, height=2, rotation=[90, 0, 0], scale=[reach - rear_x, 1, half * 1.25], center=[rear_x, 0, 0])),
        *([difference(BIG, box([2, .012, 1], [.05 + rear_x + .16 + 1, 0, 0]))]),
        *([difference(BIG, box([.012, 2, 1], [(front_x + rear_x) / 2, 0, 0]))]))
    pads = intersection(outset("hull", .004), difference(BIG, move(ref("hull"), translate=[0, 0, -.004])), ref("pad_area"), material=2)

    m0, m1 = spec["mast"]
    fin = spec["fin"]
    below = intersection(difference(BIG, move(ref("bottom"), translate=[0, 0, .018])), half_space([-1, 0, 0], -.02))
    paint = [(box([.20, .030, .2], [spec["fin_x"] - .02, 0, -.09]), 6), (below, 1)]
    paint += [(box([m1 - m0 + .05, .021, 1], [(m0 + m1) / 2, 0, .5]), 6)]
    paint += [(sphere(.011, a), 9) for a in anchors]
    paint += [(node("cylinder", radius=.012, height=1, rotation=[90, 0, 0], center=[m0 - .16, 0, .5]), 6)]
    paint += graphics(spec)
    hull = union(*[intersection(ref("hull"), region, material=index) for region, index in paint], ref("hull", material=0))

    children = [hull, pads] + [p[1] for p in placed]
    names = ["hull", "grip_pads"] + [p[0] for p in placed]
    # Where the pads end, the strap roots and the track are stated as intent.
    features, constraints = [], []
    for name, _, point in placed:
        features += [{"id": f"{name}_seat", "part": name, "type": "declared", "point": [0, 0, 0], "direction": [0, 0, 1], "direction_kind": "normal"},
                     {"id": f"{name}_deck", "part": "hull", "type": "declared", "point": point}]
        constraints += [{"id": f"{name}_on_deck", "type": "coincident", "a": f"{name}_seat", "b": f"{name}_deck", "tolerance": 1e-5}]
    track, _ = on_deck((m0 + m1) / 2, 0)
    features += [{"id": "fin_root", "part": "hull", "type": "declared", "point": [spec["fin_x"], 0, 0], "direction": [0, 0, -1], "direction_kind": "normal"},
                 {"id": "mast_track", "part": "hull", "type": "declared", "point": track}]
    constraints += [{"id": "fin_to_mast", "type": "distance", "a": "fin_root", "b": "mast_track", "minimum": m0 - spec["fin_x"], "maximum": m1 - spec["fin_x"]}]
    spatial = []
    if spec["rear"][1]:
        spatial += [{"id": f"{n}_straps_apart", "type": "clearance", "a": f"strap_{n}_port", "b": f"strap_{n}_starboard", "minimum": .02} for n in ("front", "rear")]
    first_rear = next(p[0] for p in placed if p[0].startswith("strap_rear"))
    spatial += [{"id": "stance", "type": "clearance", "a": "strap_front_port", "b": first_rear, "minimum": .15}]

    strap_facts = {"front": [spec["front"][0], spec["front"][1]], "rear": [spec["rear"][0], spec["rear"][1]],
                   "frontToeDeg": spec["front"][2], "rearToeDeg": spec["rear"][2],
                   "drawn": {name: point for name, _, point in placed}}
    return r6({
        "version": 1, "name": spec["name"], "bounds": bounds, "materials": materials,
        "camera": {"position": [L / 2 - 1.6, -3.0, 1.9], "target": [L / 2, 0, .06], "up": [0, 0, 1], "projection": "perspective", "fov_y_degrees": 38},
        "objects": objects, "root": {"type": "union", "children": children},
        "assembly": {"parts": [{"id": n, "path": f"/root/children/{i}", "role": "hull" if not i else "fitting"} for i, n in enumerate(names)],
                     "constraints": spatial},
        "modeling": {"features": features, "constraints": constraints},
        "windsurf": {"kind": "board", "length": L, "beam": spec["beam"], "volumeLitres": spec["volume"] * 1000, "mass": spec["mass"],
                     "flatRun": spec["flat"][1], "vee": spec["vee"], "finX": spec["fin_x"], "fin": fin, "mastX": list(spec["mast"]), "straps": strap_facts},
        "bake": {"hull": "hull", "parts": [
            {"name": "hull", "geometry": "hull", "cell": .008, "triangles": [16000, 2600], "occlusion": .05},
            {"name": "grip_pads", "cell": .0045, "triangles": [3600, 500], "occlusion": .03, "tolerance": 4e-5, "hidden_by": {"child": 0, "geometry": "hull", "depth": .0008}}] +
            [{"name": p[0], "cell": .004, "triangles": [900, 160], "occlusion": .04} for p in placed]},
    })
