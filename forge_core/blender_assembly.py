"""Exact box assembly adapter for the Blender showcase.

Native JSON owns the geometry. This adapter never remeshes, bevels, rescales,
or decorates an audited part. The saved scene can therefore be independently
checked against the same eight corners and six faces used by access analysis.
Importing this module does not require Blender; only construction does.
"""

from __future__ import annotations

from .core import Scene, SceneError


def assembly_plan(document):
    """Validate complete root coverage before creating any Blender objects.

The first showcase adapter deliberately accepts a flat union of named parts.
Each part may contain transformed box components, but every root child must
have exactly one declaration. Unnamed or multiply rendered solids are errors.
"""
    from .access import part_box_geometry
    from .agent import scene_revision
    from .spatial import inspect_scene

    scene = Scene.from_dict(document.document if isinstance(document, Scene) else document)
    inventory = inspect_scene(scene)
    root = scene.document["root"]
    if root["type"] != "union":
        raise SceneError("The exact Blender assembly adapter requires a root union")
    expected = {f"/root/children/{i}" for i in range(len(root["children"]))}
    actual = {part["path"] for part in inventory["parts"]}
    if actual != expected:
        raise SceneError("Every root child must be declared exactly once for the Blender assembly adapter")
    parts = []
    for part in inventory["parts"]:
        geometry = part_box_geometry(scene, part["id"])
        if not geometry["exact"] or not geometry["boxes"]:
            raise SceneError(f"Blender assembly part {part['id']!r} is not an exact box assembly")
        parts.append({**part, "boxes": geometry["boxes"]})
    return {"revision": scene_revision(scene), "parts": parts, "materials": scene.materials,
            "component_count": sum(len(part["boxes"]) for part in parts)}


def build_blender_assembly(document, materials, collection, *, prefix="Tide access | "):
    """Create exact, tagged world-space meshes using an existing material map.

``materials`` maps each native material's ``showcase_key`` to a bpy Material.
Geometry tags identify intended correspondence; the separate evaluated-mesh
audit verifies the correspondence instead of treating these tags as evidence.
"""
    import bpy

    plan = assembly_plan(document)
    palette = []
    for material in plan["materials"]:
        key = material.get("showcase_key")
        if key not in materials or materials[key] is None:
            raise SceneError(f"Missing showcase material for key {key!r}")
        palette.append(materials[key])
    if any(obj.get("tide_part_id") is not None for obj in bpy.context.scene.objects):
        raise SceneError("Remove the existing tagged assembly before creating a replacement")
    created = []
    for part in plan["parts"]:
        for box in part["boxes"]:
            component = box["component_index"]
            name = prefix + part["id"] + (f" [{component}]" if len(part["boxes"]) > 1 else "")
            mesh = bpy.data.meshes.new(name + " mesh")
            mesh.from_pydata(box["vertices"], [], box["faces"])
            mesh.update()
            mesh.materials.append(palette[box["material_index"]])
            obj = bpy.data.objects.new(name, mesh)
            collection.objects.link(obj)
            obj["tide_part_id"] = part["id"]
            obj["tide_component_index"] = component
            obj["tide_access_revision"] = plan["revision"]
            obj["tide_node_path"] = part["path"]
            obj["tide_role"] = part.get("role") or "part"
            created.append(obj)
    bpy.context.scene["tide_access_revision"] = plan["revision"]
    bpy.context.view_layer.update()
    return {"revision": plan["revision"], "parts": len(plan["parts"]),
            "objects": len(created), "object_names": [obj.name for obj in created],
            "geometry": "Exact native box boundaries; no geometric modifiers"}
