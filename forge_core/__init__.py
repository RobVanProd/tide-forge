"""Tide Forge: original CPU constructive implicit geometry.

The kernel samples signed implicit fields. Primitives with exact distances retain
that property under rigid/uniform transforms. Ellipsoids, nonuniform transforms,
and combined fields can be conservative distance bounds rather than exact SDFs.
"""

from .core import Scene, SceneError, export_mesh, validate_scene

__all__ = ["Scene", "SceneError", "export_mesh", "validate_scene"]
__version__ = "0.5.0"
