"""Small constructors for native scene nodes.

The kernel has unions, intersections, differences and a smooth union. A smooth
*intersection* follows by De Morgan: the complement of the smooth union of the
complements. ``BIG`` stands for "everywhere" in those complements.
"""
import math

BIG = {"type": "sphere", "radius": 60}


def r6(value):
    if isinstance(value, float):
        return round(value, 6) + 0.0
    if isinstance(value, (list, tuple)):
        return [r6(v) for v in value]
    if isinstance(value, dict):
        return {k: r6(v) for k, v in value.items()}
    return value


def node(kind, **fields):
    return {"type": kind, **fields}


def union(*children, **fields):
    return node("union", children=list(children), **fields)


def intersection(*children, **fields):
    if len(children) == 1 and not fields:
        return children[0]
    return node("intersection", children=list(children), **fields)


def difference(*children, **fields):
    return node("difference", children=list(children), **fields)


def blend(radius, *children, **fields):
    return node("smooth_union", radius=radius, children=list(children), **fields)


def complement(child):
    return difference(BIG, child)


def round_intersection(radius, *children):
    """Intersection whose convex edges are rounded over about ``radius``."""
    return complement(blend(radius, *[complement(c) for c in children]))


def ref(name, **fields):
    return node("ref", ref=name, **fields)


def move(child, translate=(0, 0, 0), rotation=(0, 0, 0), **fields):
    out = node("transform", child=child, **fields)
    if any(translate):
        out["translate"] = list(translate)
    if any(rotation):
        out["rotation"] = list(rotation)
    return out


def half_space(normal, offset=0.0):
    """Solid where normal . p < offset."""
    return node("plane", normal=list(normal), offset=offset)


def box(size, center=(0, 0, 0), radius=0.0, rotation=None, **fields):
    out = node("rounded_box" if radius else "box", size=list(size), center=list(center), **fields)
    if radius:
        out["radius"] = radius
    if rotation:
        out["rotation"] = list(rotation)
    return out


def ellipsoid(radii, center, rotation=None, **fields):
    out = node("ellipsoid", radii=list(radii), center=list(center), **fields)
    if rotation:
        out["rotation"] = list(rotation)
    return out


def sphere(radius, center, **fields):
    return node("sphere", radius=radius, center=list(center), **fields)


def _along(a, b):
    """Euler angles (XYZ order, degrees) that take local +Y onto b - a."""
    d = [q - p for p, q in zip(a, b)]
    length = math.sqrt(sum(v * v for v in d))
    d = [v / length for v in d]
    # Rz(c) @ Rx(a) maps +Y to (-sin c cos a, cos c cos a, sin a).
    pitch = math.asin(max(-1.0, min(1.0, d[2])))
    yaw = math.atan2(-d[0], d[1]) if math.hypot(d[0], d[1]) > 1e-9 else 0.0
    return length, [math.degrees(pitch), 0.0, math.degrees(yaw)]


def rod(a, b, radius, **fields):
    length, rotation = _along(a, b)
    return node("cylinder", radius=radius, height=length, center=[(p + q) / 2 for p, q in zip(a, b)], rotation=rotation, **fields)


def taper(a, b, ra, rb, **fields):
    length, rotation = _along(a, b)
    return node("cone", radius_bottom=ra, radius_top=rb, height=length,
                center=[(p + q) / 2 for p, q in zip(a, b)], rotation=rotation, **fields)


def limb(a, b, ra, rb, **fields):
    """Tapered rod with ball ends, from existing primitives."""
    return union(taper(a, b, ra, rb), sphere(ra, a), sphere(rb, b), **fields)


def mirrored(point):
    return [point[0], -point[1], point[2]]


def material(name, color, roughness=.5, metallic=0.0):
    """Colours are sRGB, as everywhere in this repository's scene format."""
    if isinstance(color, str):
        color = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    return {"name": name, "color": [round(c, 4) for c in color], "roughness": roughness, "metallic": metallic}
