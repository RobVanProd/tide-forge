"""Measured feedback for a general construction -> inspect -> repair loop.

This is a view over existing evidence, not a new geometry oracle. In particular,
matching design datums does not certify a joint, support, material, or full scene.
"""
from __future__ import annotations

import copy
import numpy as np


def feedback_document(document, resolution=24):
    from .agent import _scene, _envelope, analyze_document, inspect_document

    scene = _scene(document)
    inspection = inspect_document(scene)
    analysis = analyze_document(scene, resolution=resolution)
    revision = analysis["revision"]
    features = {f["id"]: f for f in scene.document.get("modeling", {}).get("features", [])}
    parts = {part["id"]: part for part in inspection["parts"]}
    related = set()
    findings, candidates = [], []

    for result in analysis["results"]:
        domain = result.get("domain", "spatial")
        involved = []
        if domain == "modeling":
            involved = list(dict.fromkeys(features[f]["part"] for f in
                                          (result.get("a"), result.get("b")) if f in features))
        elif domain == "spatial":
            involved = [p for p in (result.get("a"), result.get("b")) if p in parts]
        related.update(involved)
        if result["status"] == "pass":
            continue
        finding = {
            "id": f"{domain}/{result['id']}", "domain": domain,
            "status": result["status"], "severity": "error" if result["status"] == "fail" else "review",
            "constraint": copy.deepcopy(result), "parts": involved,
            "message": result.get("message", "Inspect the recorded measurement and declared target"),
        }
        findings.append(finding)
        evidence = result.get("evidence", {})
        target, delta = None, None
        if result["status"] == "fail" and domain == "modeling" and result["type"] == "coincident":
            delta = evidence.get("translation_b_to_a")
            target = features.get(result.get("b"), {}).get("part")
        elif result["status"] == "fail" and domain == "spatial" and (
            result["type"] in ("non_overlap", "contact") or
            (result["type"] == "clearance" and result.get("minimum") == 0)
        ):
            delta = evidence.get("translation_b_to_touch")
            target = result.get("b")
        if delta is not None and target in parts:
            values = np.asarray(delta, dtype=float)
            if values.shape == (3,) and np.isfinite(values).all() and np.any(values != 0):
                candidates.append({
                    "finding": finding["id"], "kind": "translation_candidate",
                    "scope": "Addresses this measured point/gap only; all constraints must be rechecked",
                    "request": {"expected_revision": revision, "operations": [
                        {"op": "translate", "part": target, "delta": values.tolist(), "space": "world"}],
                        "require_constraints": True, "resolution": resolution},
                    "accepted": False,
                })

    for route in scene.document.get("access", {}).get("routes", []):
        related.update(station["part"] for station in route.get("stations", []))
    unrelated = sorted(set(parts) - related)
    warnings = copy.deepcopy(inspection.get("warnings", []))
    if "modeling" in inspection:
        warnings.extend(copy.deepcopy(inspection["modeling"].get("warnings", [])))
    if analysis["status"] == "unconstrained":
        warnings.append({"code": "no_declared_relationships",
                         "message": "Declare the intended connections, spacing or clearances before judging placement"})
    if unrelated:
        warnings.append({"code": "parts_without_direct_relationships", "parts": unrelated,
                         "message": "These parts are not endpoints of declared relationships; access obstacle checks may still include them"})
    limitations = list(dict.fromkeys(analysis.get("limitations", []) + [
        "Only declared relationships are evaluated; this feedback does not infer what an artist intended",
        "Feature alignment does not establish surface contact, an open bore, physical fit or structural support",
        "Translation candidates are unaccepted proposals; they may conflict with other constraints",
        "An angle or point match can leave twist, insertion depth or shape choices undetermined",
        "Beauty renders, materials and arbitrary undeclared collisions need separate review",
    ]))
    return _envelope(scene, {
        "status": analysis["status"], "scope": "declared_relationships_only",
        "complete_design_proof": False, "summary": analysis["summary"],
        "findings": findings, "candidates": candidates, "warnings": warnings,
        "coverage": {"named_parts": len(parts), "declared_checks": analysis["summary"]["total"],
                     "parts_without_direct_relationships": unrelated,
                     "all_scene_geometry_audited": False},
        "modeling_features": copy.deepcopy(inspection.get("modeling", {}).get("features", [])),
        "limitations": limitations,
    })
