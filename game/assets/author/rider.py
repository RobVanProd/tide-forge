"""Author the rider: 1.80 m, bind pose with arms and legs held away from the body.

Frame: x forward (the way he faces), y to his left, z up, origin on the ground
midway between the feet. Skin, wetsuit, impact vest, harness, hair and feet are
separate closed solids that overlap under cuffs and collars.

DESIGN CHOICE: all body dimensions. Segment lengths follow common adult
proportions for this height (hip joint 0.93 m, knee 0.51 m, shoulder 1.43 m).
"""
import math

import numpy as np

from nodes import (BIG, blend, box, complement, difference, ellipsoid, half_space, intersection, limb, material, move, node, r6,  # noqa: F401
                   ref, rod, round_intersection, sphere, taper, union)

SKIN, SUIT, PANEL, ACCENT, VEST, VEST_TRIM, HARNESS, METAL, HAIR, EYE, IRIS, LIPS, NAIL, SOLE = range(14)
MATERIALS = [
    material("Skin", "#c98f6b", .55), material("Wetsuit", "#1b1f25", .72), material("Wetsuit panel", "#1f6f8b", .7),
    material("Accent", "#f28c28", .6), material("Vest", "#e2462f", .78), material("Vest trim", "#22262c", .8),
    material("Harness", "#2a2e35", .8), material("Hook", "#c3c8cc", .25, .95), material("Hair", "#4a2f1d", .62),
    material("Eye white", "#e9e4dc", .25), material("Iris", "#2a1d14", .2), material("Lips", "#b0705a", .55),
    material("Nail", "#d9a78a", .35), material("Sole", "#b97f5e", .6)]

HIP, KNEE, ANKLE, TOE = [0., .092, .930], [.014, .137, .510], [-.006, .176, .088], [.165, .205, .020]
SHOULDER, ELBOW, WRIST = [-.012, .180, 1.432], [-.004, .383, 1.227], [.040, .556, 1.046]


def side_point(p, s):
    return [p[0], s * p[1], p[2]]


def euler(matrix):
    """XYZ Euler angles in degrees for Rz @ Ry @ Rx."""
    m = np.asarray(matrix)
    return [math.degrees(math.atan2(m[2, 1], m[2, 2])), math.degrees(-math.asin(np.clip(m[2, 0], -1, 1))),
            math.degrees(math.atan2(m[1, 0], m[0, 0]))]


def hand_frame(s):
    """Local axes: +Y toward the knuckles, +Z back of the hand, thumb on +X (left) or -X (right)."""
    distal = np.subtract(WRIST, ELBOW) * [1, s, 1]
    distal = distal / np.linalg.norm(distal)
    distal = distal + np.array([.10, 0, -.10])  # hands hang slightly in from the forearm
    distal /= np.linalg.norm(distal)
    thumb = np.array([1., 0, 0]) - distal * distal[0]
    thumb = thumb / np.linalg.norm(thumb) * s
    back = np.cross(thumb, distal)
    return np.column_stack([thumb, distal, back])


GRIP = [0., .086, -.032]  # centre of the held tube in the hand frame


def hand(s):
    """Half-closed grip around a tube of 31 mm along local x."""
    X = lambda x, y, z: [s * x, y, z]
    fingers = []
    for x, r, length in ((.031, .0090, 1.0), (.0105, .0093, 1.05), (-.0100, .0089, 1.0), (-.0292, .0079, .88)):
        def around(angle, reach):
            a = math.radians(angle)
            return X(x, GRIP[1] + reach * math.sin(a), GRIP[2] + reach * math.cos(a))
        points = [around(4, .034), around(88 * length, .0315), around(155 * length, .0275), around(212 * length, .0255)]
        radii = [r * 1.12, r * 1.04, r * .97, r * .86]
        fingers.append(blend(.003, *[limb(p, q, a, b) for p, q, a, b in zip(points, points[1:], radii, radii[1:])]))
    palm = blend(.016,
                 box([.082, .078, .026], X(0, .050, -.003), .0125),
                 ellipsoid([.017, .036, .015], X(.027, .034, -.013), rotation=[0, 0, -s * 18]),
                 ellipsoid([.015, .036, .013], X(-.028, .038, -.012)),
                 ellipsoid([.043, .013, .0115], X(.0015, .088, .000)),
                 ellipsoid([.030, .030, .021], X(0, -.002, 0)))
    thumb = blend(.006, limb(X(.030, .024, -.012), X(.049, .058, -.026), .0135, .0118),
                  limb(X(.049, .058, -.026), X(.043, .083, -.050), .0112, .0102),
                  limb(X(.043, .083, -.050), X(.026, .094, -.066), .0100, .0082))
    return blend(.007, palm, union(*fingers), thumb)


def arm(s):
    """Bare arm from above the elbow to the fingertips."""
    P = lambda x, y, z: [x, s * y, z]
    frame = hand_frame(s)
    e, w = side_point(ELBOW, s), side_point(WRIST, s)
    up = [e[i] + (side_point(SHOULDER, s)[i] - e[i]) * .42 for i in range(3)]
    along = np.subtract(w, e) / np.linalg.norm(np.subtract(w, e))
    turn = euler(_axis_frame(along))
    lower = blend(.030, taper(up, e, .0425, .0385), sphere(.0385, e), taper(e, w, .0385, .0265),
                  ellipsoid([.040, .082, .037], [e[i] + along[i] * .072 + [.006, 0, 0][i] for i in range(3)], rotation=turn),
                  sphere(.0265, w))
    return blend(.022, lower, move(hand(s), translate=w, rotation=euler(frame)), material=SKIN)


def _axis_frame(axis):
    """Rotation whose local +Y is ``axis`` and local +X stays near world +X."""
    y = np.asarray(axis, float) / np.linalg.norm(axis)
    x = np.array([1., 0, 0]) - y * y[0]
    x /= np.linalg.norm(x)
    return np.column_stack([x, y, np.cross(x, y)])


def leg(s, grow=0.0):
    P = lambda x, y, z: [x, s * y, z]
    h, k, a = P(HIP[0], HIP[1] - .004, HIP[2] - .02), side_point(KNEE, s), side_point(ANKLE, s)
    shin = _axis_frame(np.subtract(k, a))
    thigh = _axis_frame(np.subtract(h, k))
    return blend(.045,
                 taper(h, k, .086, .051), sphere(.051, k), taper(k, a, .0485, .036),
                 ellipsoid([.064, .150, .064], P(.024, .114, .725), rotation=euler(thigh)),
                 ellipsoid([.056, .150, .060], P(-.022, .112, .735), rotation=euler(thigh)),
                 ellipsoid([.028, .036, .034], P(.040, .138, .520)),
                 ellipsoid([.047, .118, .050], P(-.022, .152, .385), rotation=euler(shin)),
                 sphere(.036, a))


def foot(s):
    P = lambda x, y, z: [x, s * y, z]
    a = side_point(ANKLE, s)
    calf = [a[i] + (side_point(KNEE, s)[i] - a[i]) * .24 for i in range(3)]
    base = blend(.028, taper(calf, a, .038, .0335), sphere(.0335, a),
                 ellipsoid([.040, .031, .036], P(-.034, .176, .034)),
                 limb(P(.012, .180, .064), P(.115, .194, .030), .034, .023),
                 ellipsoid([.052, .043, .020], P(.122, .200, .020)),
                 ellipsoid([.070, .026, .020], P(.045, .200, .018)),
                 sphere(.014, P(-.008, .143, .088)), sphere(.013, P(-.012, .208, .082)))
    toes = [(.158, .172, .194, .170, .0145), (.160, .193, .196, .194, .0110), (.156, .209, .186, .212, .0102),
            (.149, .2235, .174, .2275, .0096), (.139, .236, .160, .2415, .0092)]
    return intersection(blend(.010, base, *[limb(P(x0, y0, .017), P(x1, y1, .013), r * 1.05, r) for x0, y0, x1, y1, r in toes]),
                        half_space([0, 0, -1], 0), material=SKIN)


def trunk():
    """Torso without limbs; vest and harness are grown from it."""
    pair = lambda r, x, y, z, **k: [ellipsoid(r, [x, s * y, z], **k) for s in (1, -1)]
    return blend(.055,
                 ellipsoid([.112, .150, .200], [.002, 0, 1.290]),
                 ellipsoid([.095, .132, .150], [.010, 0, 1.105]),
                 ellipsoid([.106, .158, .112], [-.004, 0, .975]),
                 *pair([.050, .080, .060], .062, .072, 1.345),
                 *pair([.050, .058, .130], -.052, .098, 1.290),
                 ellipsoid([.070, .165, .050], [-.018, 0, 1.425]),
                 taper([-.020, 0, 1.40], [-.010, 0, 1.52], .088, .058),
                 *pair([.074, .078, .084], -.060, .072, .925))


def sleeve(s):
    P = lambda p: side_point(p, s)
    a, e = P(SHOULDER), P(ELBOW)
    cut = [a[i] + (e[i] - a[i]) * .80 for i in range(3)]
    along = _axis_frame(np.subtract(e, a))
    middle = [a[i] + (e[i] - a[i]) * .48 for i in range(3)]
    return blend(.035, ellipsoid([.064, .078, .064], [a[0], a[1] + s * .006, a[2] - .008], rotation=euler(along)),
                 taper(a, cut, .054, .0475),
                 ellipsoid([.052, .092, .049], middle, rotation=euler(along)))


def head():
    pair = lambda f: [f(1), f(-1)]
    skull = blend(.040,
                  ellipsoid([.096, .076, .092], [-.006, 0, 1.706]),
                  ellipsoid([.066, .058, .080], [.030, 0, 1.640]),
                  *pair(lambda s: ellipsoid([.034, .020, .036], [.006, s * .046, 1.612], rotation=[0, 20, 0])))
    front = blend(.014, skull,
                  ellipsoid([.021, .049, .011], [.081, 0, 1.6985]),
                  *pair(lambda s: ellipsoid([.022, .020, .015], [.062, s * .042, 1.655])),
                  ellipsoid([.021, .027, .019], [.067, 0, 1.580]),
                  ellipsoid([.022, .031, .027], [.074, 0, 1.612]))
    sockets = [ellipsoid([.020, .0175, .0125], [.098, s * .0315, 1.6815]) for s in (1, -1)]
    carved = complement(blend(.012, complement(front), *sockets))
    nose = blend(.010, carved, limb([.087, 0, 1.690], [.109, 0, 1.652], .0065, .0105),
                 *pair(lambda s: sphere(.0085, [.098, s * .0115, 1.6475])))
    ears = pair(lambda s: difference(
        ellipsoid([.018, .0085, .031], [-.006, s * .080, 1.668], rotation=[s * 10, -12, 0]),
        ellipsoid([.011, .006, .021], [-.003, s * .088, 1.670], rotation=[s * 10, -12, 0])))
    lips = [ellipsoid([.010, .023, .0052], [.0945, 0, 1.6155]), ellipsoid([.010, .020, .0062], [.0930, 0, 1.6060])]
    neck = blend(.030, taper([-.022, 0, 1.42], [-.004, 0, 1.665], .061, .047),
                 *pair(lambda s: limb([.022, s * .022, 1.475], [-.020, s * .058, 1.625], .015, .017)),
                 ellipsoid([.018, .014, .020], [.040, 0, 1.530]))
    lids = pair(lambda s: sphere(.0148, [.0765, s * .0315, 1.6812]))
    eyes = pair(lambda s: sphere(.0140, [.0785, s * .0315, 1.6808]))
    skin = union(blend(.018, blend(.006, blend(.0035, nose, *lids), *ears), neck), *eyes)
    paint = []
    for s in (1, -1):  # eyes: iris and white show only between the lids
        opening = ellipsoid([.03, .0122, .0042], [.090, s * .0315, 1.6798])
        ball = sphere(.0160, [.0785, s * .0315, 1.6808])
        paint.append((intersection(sphere(.0056, [.0925, s * .0310, 1.6806]), opening), IRIS))
        paint.append((intersection(ball, opening), EYE))
        paint.append((intersection(sphere(.0175, [.0785, s * .0315, 1.6808]), ellipsoid([.03, .0138, .0046], [.090, s * .0315, 1.6812])), HAIR))
    paint.append((box([.03, .044, .0012], [.100, 0, 1.6107]), IRIS))
    paint += [(ellipsoid([.02, .0215, .0046], [.0985, 0, 1.6153]), LIPS), (ellipsoid([.02, .019, .0052], [.0975, 0, 1.6058]), LIPS)]
    for s in (1, -1):
        paint.append((ellipsoid([.03, .018, .0042], [.088, s * .0335, 1.6975], rotation=[s * 7, 0, 0]), HAIR))
    return skin, paint


def hair():
    cap = blend(.022,
                ellipsoid([.103, .083, .096], [-.010, 0, 1.712]),
                ellipsoid([.060, .066, .034], [.030, 0, 1.782], rotation=[0, 14, 0]),
                ellipsoid([.030, .054, .018], [.070, -.008, 1.770], rotation=[0, 32, 10]),
                ellipsoid([.045, .070, .060], [-.066, 0, 1.690]),
                ellipsoid([.040, .030, .030], [.020, .048, 1.770]),
                ellipsoid([.040, .030, .030], [.012, -.050, 1.772]))
    # Locks: thin slices of a slightly larger skull, so only their rims show.
    strands = []
    for i in range(-3, 4):
        y = i * .021
        slim = math.sqrt(1 - (y / .083) ** 2)
        strands.append(ellipsoid([.103 * slim + .0045, .0105, .096 * slim + .0045 + .0015 * (i % 2)], [-.010, y, 1.712], rotation=[0, 0, 5 * ((i % 3) - 1)]))
    cap = blend(.008, cap, *strands)
    face = union(ellipsoid([.10, .070, .098], [.118, 0, 1.662]),
                 box([.20, .30, .30], [.030, 0, 1.520], rotation=[0, -14, 0]),
                 ellipsoid([.030, .05, .042], [.000, .092, 1.664]), ellipsoid([.030, .05, .042], [.000, -.092, 1.664]))
    return round_intersection(.012, cap, complement(face))


def outset(child, distance):
    return blend(4 * distance, child, child)


def build(tools=None):
    objects = {"trunk": trunk()}
    for s, n in ((1, "left"), (-1, "right")):
        objects[f"leg_{n}"] = leg(s)
        objects[f"sleeve_{n}"] = sleeve(s)
    limbs = blend(.012, ref("leg_left"), ref("leg_right"))
    body = blend(.045, ref("trunk"), ref("sleeve_left"), ref("sleeve_right"), limbs)
    # Cuffs and collar: cut the suit where bare skin starts.
    cuts = []
    for s in (1, -1):
        a, e = np.array(side_point(SHOULDER, s)), np.array(side_point(ELBOW, s))
        d = (e - a) / np.linalg.norm(e - a)
        at = a + (e - a) * .74
        # Only the outer arm region may be cut, never the trunk.
        cuts.append(intersection(half_space((-d).tolist(), float(-d @ at)), half_space([0, -s, 0], -.20), half_space([0, 0, -1], -1.10)))
        cuts.append(intersection(half_space([0, 0, 1], .128), half_space([0, -s, 0], 0)))
    collar = intersection(half_space([.30, 0, -1], -1.488), box([.5, .5, .4], [0, 0, 1.66]))
    objects["suit"] = difference(body, *cuts, collar)
    skin, face_paint = head()
    objects["head"] = skin
    objects["arm_left"], objects["arm_right"] = arm(1), arm(-1)

    lines = []
    for s in (1, -1):  # side panels down the flank and outer leg, bright seam at the cuff
        lines.append((box([.052, .12, .80], [.004, s * (.128 + .068), .595], rotation=[s * 5.7, 0, 0]), PANEL))
        a, e = np.array(side_point(SHOULDER, s)), np.array(side_point(ELBOW, s))
        d = (e - a) / np.linalg.norm(e - a)
        c = float(d @ (a + (e - a) * .74))
        lines.append((intersection(half_space(d.tolist(), c + .01), half_space((-d).tolist(), -(c - .012)), half_space([0, -s, 0], -.25)), ACCENT))
        lines.append((box([.2, .2, .010], [0, s * .17, .136]), ACCENT))
        lines.append((intersection(box([.09, .10, .13], [.055, s * .138, .515]), half_space([-1, 0, 0], -.02)), VEST_TRIM))
    suit = union(*[intersection(ref("suit"), region, material=m) for region, m in lines], ref("suit", material=SUIT))
    skull = union(*[intersection(ref("head"), region, material=m) for region, m in face_paint], ref("head", material=SKIN))

    # Impact vest: the trunk grown by foam thickness, with neck and arm openings.
    neck_hole = ellipsoid([.105, .092, .110], [.020, 0, 1.500], rotation=[0, 20, 0])
    arm_holes = [ellipsoid([.088, .080, .125], [-.010, s * .215, 1.400], rotation=[s * -14, 0, 0]) for s in (1, -1)]
    foam = round_intersection(.012, outset(ref("trunk"), .017), box([.6, .6, .345], [0, 0, 1.302]),
                              *[complement(h) for h in (neck_hole, *arm_holes)])
    groove = lambda z: box([.6, .6, .006], [0, 0, z])
    channels = intersection(union(groove(1.200), groove(1.262), groove(1.324), box([.4, .006, .6], [.22, 0, 1.3])),
                            complement(outset(ref("trunk"), .011)))
    objects["vest"] = complement(blend(.009, complement(foam), channels))
    vest = union(intersection(ref("vest"), box([.3, .40, .063], [.20, 0, 1.293]), material=ACCENT),
                 intersection(ref("vest"), union(*[box([.5, .16, .6], [0, s * .190, 1.28], rotation=[s * -4, 0, 0]) for s in (1, -1)]), material=VEST_TRIM),
                 ref("vest", material=VEST))

    # Waist harness: higher at the back, spreader bar and hook in front.
    belt = round_intersection(.012, outset(ref("trunk"), .017), box([.6, .6, .138], [0, 0, 1.062], rotation=[0, 9, 0]))
    bar = union(box([.016, .185, .052], [.134, 0, 1.040], .007, material=METAL),
                *[box([.022, .040, .060], [.120, s * .108, 1.040], .008, rotation=[0, 0, s * 32], material=VEST_TRIM) for s in (1, -1)],
                intersection(move(node("torus", major_radius=.024, minor_radius=.0062), translate=[.166, 0, 1.040]),
                             complement(box([.03, .06, .05], [.158, 0, 1.066], rotation=[0, 30, 0])), material=METAL),
                rod([.136, 0, 1.016], [.166, 0, 1.016], .0062, material=METAL))
    objects["belt"] = belt
    harness = union(bar, *[intersection(ref("belt"), box([.6, .6, .012], [0, 0, z], rotation=[0, 9, 0]), material=ACCENT) for z in (1.106,)],
                    ref("belt", material=HARNESS))

    names = ["wetsuit", "head", "hair", "arm_left", "arm_right", "foot_left", "foot_right", "vest", "harness"]
    children = [suit, skull, move(hair(), material=HAIR), ref("arm_left"), ref("arm_right"), foot(1), foot(-1), vest, harness]

    bones = [("pelvis", None, [0, 0, .960], [0, 0, 1.080]), ("spine", "pelvis", [0, 0, 1.080], [0, 0, 1.250]),
             ("chest", "spine", [0, 0, 1.250], [-.012, 0, 1.470]), ("neck", "chest", [-.012, 0, 1.470], [0, 0, 1.590]),
             ("head", "neck", [0, 0, 1.590], [0, 0, 1.800])]
    for s, n in ((1, "L"), (-1, "R")):
        P = lambda p: side_point(p, s)
        tip = (np.array(P(WRIST)) + hand_frame(s) @ [0, .100, 0]).tolist()
        bones += [(f"upperArm{n}", "chest", P(SHOULDER), P(ELBOW)), (f"lowerArm{n}", f"upperArm{n}", P(ELBOW), P(WRIST)),
                  (f"hand{n}", f"lowerArm{n}", P(WRIST), tip), (f"upperLeg{n}", "pelvis", P(HIP), P(KNEE)),
                  (f"lowerLeg{n}", f"upperLeg{n}", P(KNEE), P(ANKLE)), (f"foot{n}", f"lowerLeg{n}", P(ANKLE), P(TOE))]
    grip = {}
    for s, n in ((1, "L"), (-1, "R")):
        f = hand_frame(s)
        grip[n] = {"bone": f"hand{n}", "center": (np.array(side_point(WRIST, s)) + f @ (np.array(GRIP) * [s, 1, 1])).tolist(),
                   "axis": (f[:, 0] * s).tolist(), "palm": (-f[:, 2]).tolist(), "tubeRadius": .0155}
    radius = {}
    for n in "LR":
        radius.update({f"upperArm{n}": .052, f"lowerArm{n}": .044, f"hand{n}": .090, f"upperLeg{n}": .085, f"lowerLeg{n}": .058, f"foot{n}": .050})
    blends = {"spine": .075, "chest": .085, "neck": .045, "head": .035, "arm": .060, "leg": .075}
    for n in "LR":
        blends.update({f"lowerArm{n}": .040, f"hand{n}": .020, f"lowerLeg{n}": .055, f"foot{n}": .030})
    skeleton = {"height": 1.80, "bindRotation": "identity: every bone frame is parallel to the model axes in the bind pose",
                "bones": [{"name": n, "parent": p, "head": h, "tail": t} for n, p, h, t in bones],
                "grip": grip, "hook": [.186, 0, 1.040], "soleZ": 0.0,
                "skin": {"radius": radius, "blend": blends}}

    anchors = [("collar", "wetsuit", "head", [-.012, 0, 1.480]), ("belt_seat", "wetsuit", "harness", [0, 0, 1.055]), ("vest_seat", "wetsuit", "vest", [0, 0, 1.302])]
    for s, n, m in ((1, "left", "L"), (-1, "right", "R")):
        cuff = (np.array(side_point(SHOULDER, s)) * .26 + np.array(side_point(ELBOW, s)) * .74).tolist()
        anchors += [(f"cuff_{n}", "wetsuit", f"arm_{n}", cuff), (f"ankle_{n}", "wetsuit", f"foot_{n}", side_point(ANKLE, s))]
    features, constraints = [], []
    for name, a, b, p in anchors:
        features += [{"id": f"{name}_a", "part": a, "type": "declared", "point": p}, {"id": f"{name}_b", "part": b, "type": "declared", "point": p}]
        constraints.append({"id": name, "type": "coincident", "a": f"{name}_a", "b": f"{name}_b", "tolerance": 1e-5})
    spatial = [{"id": "hands_apart", "type": "clearance", "a": "arm_left", "b": "arm_right", "minimum": .3},
               {"id": "feet_apart", "type": "clearance", "a": "foot_left", "b": "foot_right", "minimum": .15},
               {"id": "arm_left_clear_of_foot", "type": "clearance", "a": "arm_left", "b": "foot_left", "minimum": .3}]
    face = [{"center": [.085, 0, 1.655], "radius": .055, "weight": 3}]
    parts = [{"name": "wetsuit", "geometry": "suit", "cell": .0075, "triangles": [9000, 2400], "occlusion": .06, "tolerance": 6e-5},
             {"name": "head", "geometry": "head", "cell": .0024, "triangles": [7000, 800], "occlusion": .025, "detail": face, "tolerance": 4e-5},
             {"name": "hair", "cell": .0050, "triangles": [1500, 300], "occlusion": .03, "tolerance": 6e-5}]
    for n in ("left", "right"):
        parts.append({"name": f"arm_{n}", "cell": .0030, "triangles": [3800, 500], "occlusion": .025, "tolerance": 6e-5})
    for n in ("left", "right"):
        parts.append({"name": f"foot_{n}", "cell": .0035, "triangles": [1500, 260], "occlusion": .025, "tolerance": 6e-5})
    parts += [{"name": "vest", "geometry": "vest", "cell": .0045, "triangles": [3400, 600], "occlusion": .04, "tolerance": 6e-5,
               "hidden_by": {"child": 0, "geometry": "suit", "depth": .004}},
              {"name": "harness", "cell": .0040, "triangles": [3000, 500], "occlusion": .04, "tolerance": 6e-5,
               "hidden_by": {"child": 0, "geometry": "suit", "depth": .004}}]
    return r6({
        "version": 1, "name": "Rider", "bounds": [[-.30, -.85, -.05], [.35, .85, 1.86]], "materials": MATERIALS,
        "camera": {"position": [3.6, -2.2, 1.6], "target": [0, 0, .95], "up": [0, 0, 1], "projection": "perspective", "fov_y_degrees": 32},
        "objects": objects, "root": {"type": "union", "children": children},
        "assembly": {"parts": [{"id": n, "path": f"/root/children/{i}", "role": "rider"} for i, n in enumerate(names)], "constraints": spatial},
        "modeling": {"features": features, "constraints": constraints},
        "windsurf": {"kind": "rider", "skeleton": skeleton},
        "bake": {"parts": parts}})
