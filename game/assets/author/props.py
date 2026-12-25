"""Author fins, rig fittings and scenery.

Frames: a fin hangs from its root (origin on the hull bottom at the root quarter
chord, x forward, z up, blade below). The boom uses the rig frame (z up the
mast, x from mast to clew, origin on the mast axis at the clamp). Mast base:
origin on the deck. Boats, buoy: origin on the still waterline. Shore: on the
ground.

DESIGN CHOICE: all dimensions except fin span and area, which match the kits.
"""
import math

import numpy as np

from nodes import (BIG, blend, box, complement, difference, ellipsoid, half_space, intersection, limb, material, move, node, r6,  # noqa: F401
                   ref, rod, round_intersection, sphere, taper, union)


def scene(name, bounds, materials, children, parts, kind, camera, objects=None, facts=None, assembly=(), features=(), constraints=()):
    names = [p["name"] for p in parts]
    return r6({
        "version": 1, "name": name, "bounds": bounds, "materials": materials,
        "camera": {"position": camera[0], "target": camera[1], "up": [0, 0, 1], "projection": "perspective", "fov_y_degrees": 34},
        "objects": objects or {}, "root": {"type": "union", "children": children},
        "assembly": {"parts": [{"id": n, "path": f"/root/children/{i}", "role": kind} for i, n in enumerate(names)], "constraints": list(assembly)},
        "modeling": {"features": list(features), "constraints": list(constraints)},
        "windsurf": {"kind": kind, **(facts or {})}, "bake": {"parts": parts}})


def part(name, cell, triangles, low, **more):
    return {"name": name, "cell": cell, "triangles": [triangles, low], "tolerance": more.pop("tolerance", 5e-5), "occlusion": more.pop("occlusion", .04), **more}


def torus(major, minor, center, rotation=None, **fields):
    out = node("torus", major_radius=major, minor_radius=minor, center=list(center), **fields)
    if rotation:
        out["rotation"] = list(rotation)
    return out


# ------------------------------------------------------------------------ fins

FINS = {  # span, area, rake (deg), thickness ratio: the first two follow the kits
    "fin_wave": ("Wave fin 29 cm", .290, .0247, 30, .095, "#0f2f3b"),
    "fin_freeride": ("Freeride fin 40 cm", .400, .0381, 14, .098, "#e8e9e4"),
    "fin_slalom": ("Slalom fin 42 cm", .420, .0387, 6, .094, "#16181b"),
    "fin_rsx": ("RS:X fin 65.5 cm", .655, .063, 8, .100, "#f0f1ee")}


def blade(chord, reach, rake, ratio):
    """Elliptic planform with a biconvex section: two spheres, stretched along the span."""
    half, thick = chord / 2, chord * ratio
    big = (half * half + thick * thick / 4) / thick
    lens = round_intersection(.0035, *[sphere(big, [0, s * (big - thick / 2), 0]) for s in (1, -1)])
    return move(move(lens, scale=[1, 1, reach / half]), rotation=[0, rake, 0], translate=[-chord / 4, 0, 0])


def fin(identifier, tools):
    name, span, area, rake, ratio, color = FINS[identifier]
    chord, reach = area / span * 4 / math.pi, span / math.cos(math.radians(rake))
    cut = half_space([0, 0, 1], 0)
    stub = {"materials": [{"color": [1, 1, 1]}], "bounds": [[-.6, -.05, -span - .1], [.3, .05, .1]]}
    for _ in range(25):
        field = tools.Field({**stub, "root": intersection(blade(chord, reach, rake, ratio), cut)})
        x, z = np.meshgrid(np.arange(-.5, .25, .0015), np.arange(-span - .05, 0, .0015) + .00075, indexing="ij")
        inside = field(np.column_stack([x.ravel(), np.zeros(x.size), z.ravel()])).reshape(x.shape) < 0
        measured, depth = inside.sum() * .0015 ** 2, -z[inside].min()
        chord *= (area / measured) ** .9
        reach += span - depth
        if abs(measured / area - 1) < .002 and abs(depth - span) < .0015:
            break
    x_root = [-.75 * chord, .25 * chord]
    body = blade(chord, reach, rake, ratio)
    band = lambda a, b: box([1, .2, b - a], [0, 0, -(a + b) / 2])
    painted = union(intersection(ref("blade"), band(span * .74, span * 1.2), material=1), intersection(ref("blade"), band(span * .70, span * .72), material=1), ref("blade", material=0))
    head = box([chord * .82, .0115, .032], [-chord * .22, 0, .0155], .003, material=2)
    objects = {"blade": intersection(body, cut)}
    return scene(name, [[-span * .75, -.03, -span - .02], [.12, .03, .05]],
                 [material("Blade", color, .22), material("Tip", "#d8372c", .3), material("Head", "#2b2f33", .5)], [painted, head],
                 [part("blade", .0024, 2600, 500, geometry="blade", tolerance=2e-5, occlusion=.02), part("head", .0022, 300, 100)], "fin",
                 [[.5, -1.0, .1], [-.03, 0, -span / 2]], objects=objects,
                 facts={"span": span, "area": area, "rakeDeg": rake, "rootChord": chord, "meanChord": area / span, "thicknessRatio": ratio,
                        "rootX": x_root, "origin": "root quarter chord on the hull bottom"},
                 features=[{"id": "root_blade", "part": "blade", "type": "declared", "point": [0, 0, 0], "direction": [0, 0, 1], "direction_kind": "normal"},
                           {"id": "root_head", "part": "head", "type": "declared", "point": [chord * .22, 0, -.0155], "direction": [0, 0, -1], "direction_kind": "normal"}],
                 constraints=[{"id": "head_on_root", "type": "coincident", "a": "root_blade", "b": "root_head", "tolerance": 1e-5},
                              {"id": "head_square", "type": "aligned", "a": "root_blade", "b": "root_head", "mode": "opposed", "angle_tolerance_degrees": .01}])


# --------------------------------------------------------------- mast fittings

JOINT = .062  # height of the flexible joint above the deck


def mast_base(tools=None):
    """Board side of the joint: plate, screw and the lower half of the tendon."""
    plate = blend(.006, box([.120, .058, .012], [0, 0, .008], .005), node("cylinder", radius=.030, height=.016, rotation=[90, 0, 0], center=[0, 0, .010]))
    knob = union(node("cylinder", radius=.011, height=.012, rotation=[90, 0, 0], center=[.043, 0, .018]),
                 box([.026, .006, .010], [.043, 0, .026], .002))
    cup = node("cylinder", radius=.024, height=.014, rotation=[90, 0, 0], center=[0, 0, .025])
    tendon = blend(.016, taper([0, 0, .028], [0, 0, JOINT], .0185, .0125), taper([0, 0, JOINT], [0, 0, JOINT + .034], .0125, .0185))
    strap = intersection(node("torus", major_radius=.032, minor_radius=.0032, scale=[1, 3.8, 1.05], center=[0, 0, JOINT]), box([.2, .05, .068], [0, 0, JOINT]))
    kids = [move(plate, material=0), move(knob, material=1), move(cup, material=1), move(tendon, material=2), move(strap, material=3)]
    parts = [part("plate", .0025, 900, 200), part("knob", .0016, 500, 80), part("cup", .0022, 400, 80), part("tendon", .0022, 700, 120), part("safety_strap", .0022, 700, 120)]
    return scene("Mast base", [[-.08, -.05, -.005], [.08, .05, .13]],
                 [material("Plate", "#1d2024", .5), material("Steel", "#b9bec2", .25, .95), material("Tendon", "#26282b", .75), material("Webbing", "#3a3f45", .9)],
                 kids, parts, "fitting", [[.25, -.3, .2], [0, 0, .045]],
                 facts={"jointZ": JOINT, "origin": "on the deck, on the mast track"},
                 features=[{"id": "cup_axis", "part": "cup", "type": "cylinder_axis"}, {"id": "tendon_axis", "part": "tendon", "type": "declared", "point": [0, 0, JOINT], "direction": [0, 0, 1]},
                           {"id": "cup_bottom", "part": "cup", "type": "cylinder_end", "side": -1}, {"id": "plate_top", "part": "plate", "type": "declared", "point": [0, 0, .018]}],
                 constraints=[{"id": "tendon_on_cup_axis", "type": "coaxial", "a": "cup_axis", "b": "tendon_axis", "tolerance": 1e-5, "angle_tolerance_degrees": .01},
                              {"id": "cup_on_plate", "type": "coincident", "a": "cup_bottom", "b": "plate_top", "tolerance": 1e-5}])


def mast_foot(tools=None):
    """Rig side: cup, extension with pulley collar, up to where the mast begins."""
    tube = node("cylinder", radius=.0236, height=.29, rotation=[90, 0, 0], center=[0, 0, .189], material=0)
    cup = move(round_intersection(.005, node("cylinder", radius=.0295, height=.030, rotation=[90, 0, 0], center=[0, 0, .045]), taper([0, 0, .010], [0, 0, .080], .036, .021)), material=1)
    collar = move(difference(round_intersection(.006, node("cylinder", radius=.036, height=.050, rotation=[90, 0, 0], center=[0, 0, .105]), box([.09, .062, .06], [0, 0, .105])),
                             box([.004, .1, .026], [.021, 0, .105]), box([.004, .1, .026], [-.021, 0, .105])), material=2)
    cleat = move(blend(.004, box([.030, .020, .030], [.040, 0, .100], .004), box([.018, .026, .012], [.050, 0, .112], .003)), material=2)
    sheaves = union(*[node("cylinder", radius=.013, height=.005, center=[x, y, .105], rotation=[0, 0, 0]) for x in (.013, -.013) for y in (.030, -.030)], material=1)
    rope = union(*[torus(.0262, .0024, [0, 0, z], rotation=[90, 0, 0]) for z in (.142, .1462, .1504, .1546)],
                 limb([.048, .010, .108], [.052, .014, .020], .0024, .0024), material=3)
    kids = [tube, cup, collar, cleat, sheaves, rope]
    parts = [part("tube", .004, 500, 80), part("cup", .0024, 400, 80), part("collar", .0024, 900, 160), part("cleat", .0018, 500, 80), part("sheaves", .0016, 600, 100), part("rope", .0014, 1400, 200)]
    return scene("Mast foot", [[-.06, -.06, .005], [.07, .06, .345]],
                 [material("Extension", "#23272b", .35, .4), material("Steel", "#b9bec2", .25, .95), material("Collar", "#c8412f", .5), material("Rope", "#e9e4d2", .85)],
                 kids, parts, "fitting", [[.45, -.5, .4], [0, 0, .16]],
                 facts={"origin": "joint centre, rig frame: z up the mast, x toward the clew", "mastStartZ": .16, "tubeRadius": .0236,
                        # For the sail renderer: a standard-diameter mast and flat rod battens.
                        "mast": {"radiusBase": .0265, "radiusTip": .0125}, "batten": {"width": .011, "thickness": .005}},
                 features=[{"id": "tube_axis", "part": "tube", "type": "cylinder_axis"}, {"id": "cup_axis", "part": "cup", "type": "declared", "point": [0, 0, .040], "direction": [0, 0, 1]}],
                 constraints=[{"id": "tube_in_cup", "type": "coaxial", "a": "tube_axis", "b": "cup_axis", "tolerance": 1e-5, "angle_tolerance_degrees": .01}])


# ---------------------------------------------------------------------- helmet

def helmet(tools=None):
    """Water-sports helmet in the rider's bind frame, worn over the modelled hair."""
    import rider
    egg = lambda grow: ellipsoid([.137 + grow, .114 + grow, .127 + grow], [-.002, 0, 1.724])
    rim = blend(.030, half_space([-.287348, 0, .957826], 1.700 * .957826), ellipsoid([.040, .06, .050], [-.008, .115, 1.668]), ellipsoid([.040, .06, .050], [-.008, -.115, 1.668]))
    # Vent slots run fore and aft; the shell is 9 mm thick.
    top = lambda x, y: 1.720 + .127 * math.sqrt(1 - ((x + .002) / .137) ** 2 - (y / .114) ** 2)
    vents = [ellipsoid([.027, .0070, .017], [x, y, top(x, y)], rotation=[0, tilt, 0]) for x, tilt in ((-.047, -17), (.043, 17)) for y in (-.036, 0, .036)]
    shell = round_intersection(.005, egg(0), complement(egg(-.009)), complement(rim), *[complement(v) for v in vents])
    band = ellipsoid([.4, .013, .4], [0, 0, 1.70])
    # The strap follows the head itself: a slab of a shell 1.5 to 4 mm off the skin.
    skin = ref("skin")
    over, under = blend(.016, skin, skin), blend(.006, skin, skin)
    slab = box([.016, .30, .32], [.027, 0, 1.633], rotation=[0, -22, 0])
    strap = intersection(over, complement(under), slab, half_space([0, 0, 1], 1.712), complement(half_space([.526935, 0, .849898], 1.585 * .849898)))
    kids = [union(intersection(ref("shell"), band, material=1), ref("shell", material=0)), move(strap, material=2)]
    return scene("Helmet", [[-.17, -.14, 1.50], [.16, .14, 1.86]],
                 [material("Shell", "#f3f5f4", .3), material("Stripe", "#e2462f", .35), material("Webbing", "#1c1f23", .85)],
                 kids, [part("shell", .0034, 2600, 500, geometry="shell"), part("chin_strap", .0016, 900, 200)],
                 "fitting", [[.9, -.6, 1.85], [0, 0, 1.68]], objects={"skin": rider.head()[0], "shell": shell},
                 facts={"bone": "head", "origin": "rider model origin: draw with the head bone's matrix, bind pose coordinates"})


# ------------------------------------------------------------------------ boom

BOOMS = {"boom_150": 1.50, "boom_190": 1.90, "boom_230": 2.30}


def boom(identifier, tools=None):
    """Wishbone from tangent circular arcs, front clamp, tail fitting, harness lines."""
    length = BOOMS[identifier]
    r, front_r, xm, end = .0146, .245 + .02 * (length - 1.5), .19, .052
    rise = front_r - end
    aft = ((length - xm) ** 2 + rise ** 2) / (2 * rise)
    arc = lambda s: intersection(node("torus", major_radius=aft, minor_radius=r, center=[xm, s * (front_r - aft), 0], rotation=[90, 0, 0]),
                                 box([length - xm, .6, .1], [(length + xm) / 2, s * .3, 0]))
    nose = intersection(node("torus", major_radius=front_r, minor_radius=r, center=[xm, 0, 0], rotation=[90, 0, 0]), box([.5, .8, .1], [xm - .25 + .0005, 0, 0]))
    lateral = lambda x: front_r - aft + math.sqrt(aft ** 2 - (x - xm) ** 2)
    tail = blend(.012, intersection(node("torus", major_radius=end, minor_radius=r * 1.15, center=[length, 0, 0], rotation=[90, 0, 0]), half_space([-1, 0, 0], -length)),
                 box([.036, .070, .034], [length + .040, 0, 0], .010), *[limb([length - .10, s * lateral(length - .10), 0], [length, s * end, 0], r * 1.18, r * 1.18) for s in (1, -1)])
    x0 = xm - front_r
    clamp = blend(.014, difference(node("cylinder", radius=.043, height=.105, rotation=[90, 0, 0]), node("cylinder", radius=.0262, height=.2, rotation=[90, 0, 0])),
                  box([.036, .110, .046], [x0 + .004, 0, 0], .016))
    clamp = difference(clamp, node("cylinder", radius=.0262, height=.2, rotation=[90, 0, 0]))
    lever = blend(.006, box([.014, .030, .120], [-.048, .030, .004], .005, rotation=[0, 0, 24]), sphere(.012, [-.046, .030, .058]))
    grip_end = xm + (length - xm) * .74
    tube = union(nose, arc(1), arc(-1))
    painted = union(intersection(ref("tube"), box([.012, 1, .1], [grip_end, 0, 0]), material=2), intersection(ref("tube"), half_space([1, 0, 0], grip_end), material=0), ref("tube", material=1))
    # Lines hang from each arm, centred where the sail balances.
    centre, gap, drop = xm + (length - xm) * .33, .105, .235
    lines, line_facts = [], []
    for s in (1, -1):
        y = lateral(centre)
        slope = math.degrees(math.atan2(lateral(centre + .01) - lateral(centre - .01), .02))
        loop = intersection(node("torus", major_radius=gap, minor_radius=.0042, scale=[1, 1, drop / gap]), half_space([0, 0, 1], 0))
        cuffs = [sphere(.021, [x, 0, 0]) for x in (gap, -gap)]
        lines.append(move(union(move(loop, material=3), *[move(node("cylinder", radius=.0195, height=.034, rotation=[0, 0, 90], center=[x, 0, 0]), material=2) for x in (gap, -gap)]),
                          translate=[centre, s * y, 0], rotation=[0, 0, s * slope]))
        line_facts.append([centre, s * y, -drop])
        del cuffs
    kids = [painted, move(clamp, material=2), move(lever, material=4), move(tail, material=2)] + lines
    parts = [part("tube", .0045, 3000, 600, geometry="tube", tolerance=7e-5), part("clamp", .0040, 900, 160), part("lever", .0030, 260, 60), part("tail", .0040, 700, 120),
             part("line_port", .0022, 1300, 160, tolerance=7e-5), part("line_starboard", .0022, 1300, 160, tolerance=7e-5)]
    xs = [x0 + r * 0] + [round(v, 3) for v in np.linspace(xm, length, 12)]
    axis = [[x0, 0.0]] + [[xm - front_r * math.cos(a), front_r * math.sin(a)] for a in np.radians([30, 60])] + [[x, lateral(x)] for x in xs[1:]]
    return scene(f"Boom {length:.2f} m", [[-.12, -.36, -.27], [length + .1, .36, .09]],
                 [material("Grip", "#25292e", .88), material("Tail tube", "#c9ced2", .3, .85), material("Fitting", "#15171a", .5), material("Harness line", "#e4572e", .6), material("Lever", "#c8412f", .45)],
                 kids, parts, "boom", [[-.9, -1.9, 1.0], [length / 2, 0, -.03]], objects={"tube": tube},
                 facts={"length": length, "tubeRadius": r, "gripEndX": grip_end, "armCentreline": axis, "harnessLine": {"lowest": line_facts, "attachHalfGap": gap},
                        "origin": "mast axis at the clamp, rig frame; armCentreline is [x, y] of the port arm, mirrored to starboard"},
                 assembly=[{"id": "lines_apart", "type": "clearance", "a": "line_port", "b": "line_starboard", "minimum": .2}],
                 features=[{"id": "tube_tail", "part": "tube", "type": "declared", "point": [length, 0, 0]}, {"id": "tail_seat", "part": "tail", "type": "declared", "point": [length, 0, 0]}],
                 constraints=[{"id": "tail_on_tube", "type": "coincident", "a": "tube_tail", "b": "tail_seat", "tolerance": 1e-5}])


# --------------------------------------------------------------------- scenery

def buoy(tools=None):
    """Inflated racing mark, 1.5 m tall, floating with 0.22 m below the surface."""
    can = round_intersection(.24, node("cylinder", radius=.62, height=1.62, rotation=[90, 0, 0], center=[0, 0, .56]), sphere(1.02, [0, 0, .54]))
    seams = [torus(.592, .022, [0, 0, z], rotation=[90, 0, 0]) for z in (.06, 1.04)]
    body = union(can, *seams)
    band = box([2, 2, .30], [0, 0, .55])
    painted = union(intersection(ref("body"), band, material=1), ref("body", material=0))
    handles = [move(move(node("torus", major_radius=.075, minor_radius=.011, scale=[1, 1.8, 1]), translate=[.605, 0, .86], rotation=[0, 90, 0]), rotation=[0, 0, a], material=2) for a in (30, 150, 270)]
    ring = torus(.055, .014, [0, 0, -.50], material=2)
    chain = rod([0, 0, -.44], [0, 0, -.30], .02, material=2)
    return scene("Slalom mark", [[-.8, -.8, -.65], [.8, .8, 1.5]], [material("Mark", "#f2641d", .42), material("Band", "#f4f3ee", .45), material("Webbing", "#1d2024", .85)],
                 [painted, union(*handles), union(ring, chain)], [part("body", .022, 4200, 700, geometry="body", tolerance=3e-4, occlusion=.1), part("handles", .0075, 1200, 200, tolerance=2e-4), part("mooring", .0085, 500, 100, tolerance=2e-4)],
                 "scenery", [[3.4, -3.0, 1.6], [0, 0, .5]], objects={"body": body}, facts={"origin": "centre, still waterline"})


def rib(tools=None):
    """Safety boat, 5.6 m: tubes, vee hull, console, seat, engine, arch."""
    t = .235
    path = lambda s: [([-.10, s * .86, .42], .200), ([.25, s * .86, .42], t), ([3.35, s * .86, .43], t), ([3.90, s * .79, .475], t), ([4.36, s * .64, .535], t * .98), ([4.74, s * .45, .60], t * .96), ([5.00, s * .23, .66], t * .94), ([5.09, 0, .685], t * .93)]
    chain = lambda s: [limb(a, b, ra, rb) for (a, ra), (b, rb) in zip(path(s), path(s)[1:])]
    tubes = blend(.05, union(*chain(1)), union(*chain(-1)), *[taper([-.10, s * .86, .42], [-.42, s * .86, .43], .200, .06) for s in (1, -1)])
    stripes = lambda z, h: box([12, 6, h], [0, 0, z], rotation=[0, 0, 0])
    rub = union(*[limb([x0, s * (y0 + .235), z0], [x1, s * (y1 + .235), z1], .028, .028) for s in (1, -1) for (x0, y0, z0), (x1, y1, z1) in ((([.0, .86, .42]), ([3.35, .86, .43])),)])
    tube = union(intersection(ref("tubes"), union(*[box([.10, 3, 2], [x, 0, .5]) for x in (.7, 2.4)]), material=4), intersection(ref("tubes"), box([.55, 3, 2], [1.55, 0, .5]), material=1), ref("tubes", material=0))
    dead = [half_space([0, s * -math.sin(math.radians(22)), -math.cos(math.radians(22))], .17) for s in (1, -1)]
    hull = intersection(*dead, half_space([0, 0, 1], .42), half_space([-1, 0, 0], .0),
                        ellipsoid([5.1, .92, 1.9], [.35, 0, 1.52]), box([6, 1.7, 1.2], [2.6, 0, .2]), material=2)
    floor = box([4.4, 1.30, .05], [2.25, 0, .355], .01, material=5)
    console = union(blend(.05, box([.62, .66, .80], [2.45, 0, .76], .07, rotation=[0, -8, 0]), box([.30, .60, .30], [2.55, 0, 1.14], .06, rotation=[0, -24, 0])), material=2)
    pane = lambda radius: node("cylinder", radius=radius, height=.80, rotation=[90, 0, 0], center=[0, 0, 0])
    screen = move(intersection(pane(.330), complement(pane(.306)), half_space([-1, 0, 0], -.09), half_space([-.45, 0, .893], .110), half_space([0, 0, -1], .10)),
                  translate=[2.335, 0, 1.25], rotation=[0, -24, 0], material=6)
    wheel = move(union(torus(.17, .014, [0, 0, 0]), rod([-.16, 0, 0], [.16, 0, 0], .010), rod([0, 0, -.16], [0, 0, .16], .010)), translate=[2.10, 0, 1.08], rotation=[0, 0, 90], material=3)
    seat = union(box([.95, .50, .34], [1.45, 0, .56], .05, material=2), box([.95, .48, .12], [1.45, 0, .78], .05, material=3), box([.12, .46, .34], [1.02, 0, .96], .05, rotation=[0, -10, 0], material=3))
    engine = union(blend(.05, box([.46, .38, .46], [-.36, 0, .98], .10), box([.30, .30, .20], [-.34, 0, .72], .06), material=3), box([.20, .10, .95], [-.36, 0, .22], .04, material=3),
                   box([.44, .30, .02], [-.40, 0, -.12], .008, material=3), box([.30, .385, .05], [-.36, 0, 1.02], .01, material=1), box([.16, .50, .34], [-.04, 0, .52], .03, material=2))
    arch = union(*[limb([.30, s * .70, .50], [.18, s * .66, 1.72], .026, .026) for s in (1, -1)], limb([.18, -.66, 1.72], [.18, .66, 1.72], .026, .026),
                 sphere(.055, [.18, 0, 1.80]), rod([.18, .45, 1.72], [.18, .45, 2.35], .008), material=7)
    kids = [tube, rub, hull, floor, console, screen, wheel, seat, engine, arch]
    kids[1] = move(kids[1], material=3)
    parts = [part("tubes", .040, 2200, 500, geometry="tubes", tolerance=6e-4, occlusion=.2), part("rub", .018, 300, 60, tolerance=4e-4), part("hull", .040, 900, 200, tolerance=5e-4, occlusion=.2),
             part("floor", .020, 60, 30, tolerance=3e-4), part("console", .030, 700, 120, tolerance=5e-4, occlusion=.2), part("screen", .011, 500, 80, tolerance=5e-4), part("wheel", .009, 400, 60, tolerance=5e-4),
             part("seat", .026, 600, 120, tolerance=5e-4), part("engine", .018, 900, 160, tolerance=5e-4, occlusion=.15), part("arch", .012, 700, 120, tolerance=5e-4)]
    return scene("Safety boat", [[-.75, -1.3, -.65], [5.6, 1.3, 2.45]],
                 [material("Tube", "#e8632b", .5), material("Panel", "#f3f2ec", .5), material("Hull", "#eef0ef", .3), material("Black", "#1a1d20", .6), material("Patch", "#23272b", .75), material("Floor", "#8d959a", .9),
                  material("Screen", "#22303a", .08), material("Steel", "#c3c8cc", .25, .9)], kids, parts, "scenery", [[8.6, -6.4, 3.4], [2.2, 0, .6]], objects={"tubes": tubes},
                 facts={"origin": "transom, still waterline", "length": 5.6})


def tower(tools=None):
    """Lifeguard tower on legs, facing +x, with a ramp, rail and flag."""
    deck_z = 1.55
    legs = [limb([x * 1.12, y * 1.12, -.25], [x, y, deck_z], .062, .058) for x in (-1.05, 1.05) for y in (-1.05, 1.05)]
    braces = [limb([-1.10, y, .25], [1.06, y * .99, 1.42], .035, .035) for y in (-1.10, 1.10)] + [limb([x, -1.10, .25], [x, 1.06, 1.42], .035, .035) for x in (-1.10, 1.10)]
    platform = union(*[box([.150, 3.1, .045], [-1.42 + i * .158, 0, deck_z + .02], .006) for i in range(19)], *[box([2.95, .09, .12], [0, y, deck_z - .06]) for y in (-1.05, 0, 1.05)])
    size, c = [1.75, 2.05, 1.95], [-.32, 0, deck_z + 1.02]
    walls = difference(box(size, c), box([size[0] - .10, size[1] - .10, size[2] - .06], c), box([.5, 1.45, .92], [c[0] + size[0] / 2, 0, deck_z + 1.36]), box([.80, .4, .72], [c[0], 1.0, deck_z + 1.42]), box([.80, .4, .72], [c[0], -1.0, deck_z + 1.42]))
    boards = union(*[box([3, 3, .026], [c[0], 0, deck_z + .20 + .22 * i]) for i in range(8)])
    skin = difference(ref("walls"), difference(boards, box([size[0] - .024, size[1] - .024, 3], c)))
    wall = union(intersection(skin, half_space([0, 0, 1], deck_z + .86), material=1), move(skin, material=0))
    roof = union(*[move(box([1.62, 2.75, .055], [0, 0, 0], .01), translate=[c[0] + s * .74, 0, deck_z + 2.24], rotation=[0, s * 15, 0]) for s in (1, -1)], material=2)
    rails = union(*[limb([x, y, deck_z], [x, y, deck_z + .95], .030, .030) for x, y in ((1.42, 1.48), (1.42, .60), (1.42, -.60), (1.42, -1.48), (0.3, 1.48), (.3, -1.48), (-1.38, 1.48), (-1.38, -1.48))],
                  *[limb([x0, y0, deck_z + z], [x1, y1, deck_z + z], .026, .026) for z in (.50, .95) for x0, y0, x1, y1 in ((1.42, .60, 1.42, 1.48), (1.42, -1.48, 1.42, -.60), (-1.38, 1.48, 1.42, 1.48), (-1.38, -1.48, 1.42, -1.48))], material=3)
    ramp = union(box([2.75, .95, .05], [2.72, 0, .82], .008, rotation=[0, 33.5, 0]), *[move(box([.03, .90, .035], [0, 0, 0]), translate=[1.55 + i * .29, 0, 1.63 - i * .192], rotation=[0, 33.5, 0]) for i in range(9)], material=3)
    pole = union(limb([-1.0, 1.02, deck_z + 1.9], [-1.0, 1.02, deck_z + 4.1], .024, .018), sphere(.045, [-1.0, 1.02, deck_z + 4.12]), material=3)
    flag = union(*[box([.16, .016, .52], [-1.0 - .10 - i * .145, 1.02 + .030 * math.sin(i * 1.5), deck_z + 3.80 - .012 * i], .006, rotation=[0, 0, 26 * math.cos(i * 1.5)], material=4 if i < 3 else 5) for i in range(6)])
    kids = [move(union(*legs, *braces), material=3), move(platform, material=3), wall, roof, rails, ramp, pole, flag]
    parts = [part("legs", .032, 900, 160, tolerance=6e-4), part("platform", .024, 1200, 250, tolerance=4e-4, occlusion=.2), part("walls", .024, 1900, 350, tolerance=4e-4, occlusion=.3), part("roof", .026, 200, 60, tolerance=4e-4, occlusion=.3),
             part("rails", .018, 1400, 260, tolerance=6e-4), part("ramp", .021, 700, 120, tolerance=4e-4), part("pole", .010, 200, 50, tolerance=5e-4), part("flag", .0065, 500, 90, tolerance=6e-4)]
    return scene("Lifeguard tower", [[-2.3, -2.1, -.4], [4.3, 2.1, 5.9]], [material("Wall upper", "#f2efe4", .7), material("Wall lower", "#2f9fb0", .7), material("Roof", "#d9593a", .65), material("Timber", "#c9b48e", .85), material("Flag red", "#d6322b", .7), material("Flag yellow", "#f3c22c", .7)],
                 kids, parts, "scenery", [[9.5, -7.5, 4.2], [.4, 0, 2.4]], objects={"walls": walls}, facts={"origin": "centre, on the sand; the front faces +x"})


def palm(identifier, tools=None):
    """Coconut palm: leaning trunk, arched fronds with separate leaflets, fruit."""
    tall = identifier == "palm_tall"
    height, lean, fronds = (7.6, 1.5, 13) if tall else (5.0, 1.9, 11)
    n = 9
    spine = [[lean * (i / n) ** 1.7, .16 * math.sin(i * .7), height * (i / n) - .3 * (i == 0)] for i in range(n + 1)]
    radius = [.21, .165, .145, .132, .124, .117, .112, .108, .106, .118]
    trunk = blend(.05, *[limb(a, b, ra, rb) for a, b, ra, rb in zip(spine, spine[1:], radius, radius[1:])])
    rings = []
    for i in range(int(height / .42)):
        f = (i + .8) * .42 / height * n
        j = min(int(f), n - 1)
        a, b = np.array(spine[j]), np.array(spine[j + 1])
        p = a + (b - a) * (f - j)
        r = radius[j] + (radius[j + 1] - radius[j]) * (f - j)
        d = (b - a) / np.linalg.norm(b - a)
        rings.append(node("cylinder", radius=float(r) + .014, height=.055, center=p.tolist(), rotation=[90, math.degrees(math.atan2(d[0], d[2])), 0]))
    # One frond along +x that rises, arches over and droops; leaflets hang along it.
    points, angle, p = [], 34, np.zeros(3)
    steps = 7
    for i in range(steps + 1):
        points.append(p.tolist())
        a = math.radians(angle - 15.5 * i)
        p = p + np.array([math.cos(a), 0, math.sin(a)]) * (2.75 / steps)
    rib_ = union(*[limb(points[i], points[i + 1], .030 * (1 - i / steps) + .008, .030 * (1 - (i + 1) / steps) + .008) for i in range(steps)])
    leaves = []
    count = 11
    for k in range(count):
        f = (.16 + .80 * k / (count - 1)) * steps
        i = min(int(f), steps - 1)
        q = np.array(points[i]) + (np.array(points[i + 1]) - points[i]) * (f - i)
        tilt = -(angle - 15.5 * i)
        size = .62 * math.sin(math.pi * (.22 + .72 * k / (count - 1))) ** .8
        for s in (1, -1):
            # The box adds nothing to the shape; its exact distance keeps meshing fast.
            leaf = intersection(box([size * 1.02, .140, .040], [size * .46, 0, 0]), ellipsoid([size / 2, .068, .019], [size * .46, 0, 0]))
            leaves.append(move(move(leaf, rotation=[0, 24, s * (58 - 18 * k / count)]), translate=q.tolist(), rotation=[0, tilt, 0]))
    crown = []
    top = spine[-1]
    for i in range(fronds):
        level = i % 3
        crown.append(ref("frond", translate=[top[0], top[1], top[2] + .06], rotation=[0, [-22, 6, 34][level] + (i * 7 % 5 - 2) * 2.0, i * 137.508 % 360], scale=[1.0, .92, 1.06][level] * (1 if tall else .88)))
    nuts = union(*[ellipsoid([.115, .115, .14], [top[0] + .19 * math.cos(a), top[1] + .19 * math.sin(a), top[2] - .14 - .05 * (i % 2)]) for i, a in enumerate(np.radians([10, 85, 160, 235, 310]))], material=2)
    reach = 2.9
    return scene("Palm, tall" if tall else "Palm, leaning", [[min(-.4, lean - reach), -reach, -.5], [lean + reach, reach, height + 2.0]],
                 [material("Trunk", "#8a755c", .92), material("Frond", "#5d8f2f", .62), material("Coconut", "#6f7a2c", .6), material("Frond rib", "#a5a84b", .65)],
                 [move(union(trunk, *rings), material=0), union(*crown), nuts],
                 [part("trunk", .045, 1100, 200, tolerance=1.2e-3, occlusion=.3), part("fronds", .015, 470, 110, tolerance=1.2e-3, occlusion=.4, copies_of="frond", local_bounds=[[-.15, -.75, -1.7], [2.8, .75, .9]]), part("nuts", .030, 260, 60, tolerance=1e-3)],
                 "scenery", [[11, -9, 5], [lean / 2, 0, height * .55]], objects={"frond": union(move(rib_, material=3), move(union(*leaves), material=1))}, facts={"origin": "trunk base, on the sand", "height": height})


BUILDERS = {**{k: (lambda tools, k=k: fin(k, tools)) for k in FINS}, **{k: (lambda tools, k=k: boom(k, tools)) for k in BOOMS},
            "helmet": helmet, "mast_base": mast_base, "mast_foot": mast_foot, "buoy": buoy, "rib": rib, "tower": tower,
            "palm_tall": lambda tools: palm("palm_tall", tools), "palm_lean": lambda tools: palm("palm_lean", tools)}
