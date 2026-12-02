#!/usr/bin/env python3
"""Reproduce an inspect → diagnose → edit → recheck → render placement task.

All repair offsets come from the broken scene's inspected world bounds. The
fixed reference is used only after the transaction as an independent oracle.
No model or network service is required to replay the recorded tool policy.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
from io import BytesIO
import json
from pathlib import Path
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from forge_core import Scene
from forge_core.agent import (
    analyze_document,
    apply_transaction,
    inspect_document,
    preview_document,
    scene_revision,
)

EXPECTED_FAILURES = {
    'step_03_step_04_non_overlap',
    'step_03_step_04_contact',
    'step_04_step_05_contact',
    'top_step_landing_contact',
    'landing_post_left_near_contact',
    'landing_post_right_near_contact',
}
EXPECTED_CONSTRAINTS = 34
VIEWS = ('iso', 'right', 'front', 'top')


def fixture(name='agent_stairs_broken.json'):
    return json.loads((ROOT / 'examples' / name).read_text(encoding='utf-8'))


def _require(condition, message):
    if not condition:
        raise AssertionError(message)


def propose_repair(document, inventory=None):
    """Place the displaced step between neighbors, then seat the landing edge.

    This small, explicit policy uses identified neighbors. It does not claim to
    infer arbitrary engineering intent or to plan a general collision repair.
    """
    inventory = inventory or inspect_document(document)
    parts = {part['id']: part for part in inventory['parts']}
    for identifier in ('step_03', 'step_04', 'step_05', 'step_08', 'landing'):
        _require(parts[identifier]['exact_box'], f'{identifier} must be an exact axis-aligned box')
    previous, displaced, following = [np.asarray(parts[key]['bounds'], dtype=float)
                                      for key in ('step_03', 'step_04', 'step_05')]
    step_width = displaced[1, 1] - displaced[0, 1]
    gap_between_neighbors = following[0, 1] - previous[1, 1]
    _require(abs(gap_between_neighbors - step_width) < 1e-9,
             'The neighbors do not leave one tread-width interval; manual planning is required')
    step_delta_y = previous[1, 1] - displaced[0, 1]
    landing = np.asarray(parts['landing']['bounds'], dtype=float)
    top_step = np.asarray(parts['step_08']['bounds'], dtype=float)
    landing_delta_y = top_step[1, 1] - landing[0, 1]
    return {
        'expected_revision': scene_revision(document),
        'operations': [
            {'op': 'translate', 'part': 'step_04', 'delta': [0, float(step_delta_y), 0], 'space': 'world'},
            {'op': 'translate', 'part': 'landing', 'delta': [0, float(landing_delta_y), 0], 'space': 'world'},
        ],
        'require_constraints': True,
    }


def verify_repair(before_document, fixed_document):
    """Check unchanged data and scene values against the separate reference."""
    reference = fixture('agent_stairs.json')
    before_parts = before_document['root']['children']
    repaired_parts = fixed_document['root']['children']
    _require(len(repaired_parts) == len(before_parts), 'Repair changed the assembly topology')
    changed_indices = {4, 9}
    for index, (original, repaired) in enumerate(zip(before_parts, repaired_parts)):
        if index not in changed_indices:
            _require(original == repaired, f'Unexpected edit to node {index}')
    for key in before_document:
        if key != 'root':
            _require(before_document[key] == fixed_document[key], f'Unexpected edit to {key}')
    # Probe on both sides of known faces, plus a deterministic 3D grid. This
    # independent field check catches stale reports and coordinate/alias bugs.
    axes = [np.linspace(-1.12, 1.12, 13), np.linspace(-.3, 3.8, 37), np.linspace(-.24, 2.5, 19)]
    points = np.stack(np.meshgrid(*axes, indexing='ij'), axis=-1).reshape(-1, 3)
    face_probes = np.array([
        [0, .899, .3], [0, .901, .6], [0, 1.199, .6], [0, 1.201, .8],
        [0, 2.399, 1.35], [0, 2.401, 1.35], [0, 3.399, 1.35], [0, 3.401, 1.35],
        [-.68, 2.55, 1.259], [-.68, 2.55, 1.261], [.68, 2.55, 1.261],
    ])
    points = np.vstack((points, face_probes))
    actual = Scene.from_dict(fixed_document).sample(points)
    expected = Scene.from_dict(reference).sample(points)
    error = float(np.max(np.abs(actual - expected)))
    _require(error < 1e-9, f'Repaired geometry differs from reference by {error}')
    return {'unaffected_nodes_preserved': len(before_parts) - len(changed_indices),
            'reference_probe_points': len(points), 'maximum_reference_field_error': error}


def execute_task(document=None):
    """Run the non-rendering portion, suitable for fast regression tests."""
    broken = fixture() if document is None else copy.deepcopy(document)
    untouched = copy.deepcopy(broken)
    inventory = inspect_document(broken)
    before = analyze_document(broken)
    failures = {item['id'] for item in before['results'] if item['status'] == 'fail'}
    _require(failures == EXPECTED_FAILURES,
             f'Expected {sorted(EXPECTED_FAILURES)}; found {sorted(failures)}')
    _require(before['summary']['unknown'] == 0, 'Exact-box fixture produced unknown checks')
    request = propose_repair(broken, inventory)
    result = apply_transaction(broken, request)
    _require(result.get('applied') is True, 'Transaction did not apply')
    repaired = result['scene']
    after = analyze_document(repaired)
    _require(after['summary']['pass'] == EXPECTED_CONSTRAINTS, 'Repaired scene failed a declared constraint')
    _require(after['summary']['fail'] == after['summary']['unknown'] == 0,
             'Repaired scene still has failed or unresolved constraints')
    _require(untouched == broken, 'Transaction mutated the source scene')
    independent = verify_repair(broken, repaired)
    return {'broken': broken, 'repaired': repaired, 'inventory': inventory,
            'before': before, 'after': after, 'request': request, 'transaction': result,
            'independent_checks': independent}


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _json(path, data):
    path.write_text(json.dumps(data, indent=2, allow_nan=False) + '\n', encoding='utf-8')


def _font(size):
    for path in ('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
                 '/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf'):
        if Path(path).is_file():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def render_evidence(task, output, width=360, height=270):
    """Render the same four resolved cameras before and after the two edits."""
    outputs = []
    panels = []
    for view in VIEWS:
        before_png, before_meta = preview_document(task['broken'], view=view, width=width, height=height, refined=True)
        after_png, after_meta = preview_document(task['repaired'], camera=before_meta['camera'], width=width, height=height, refined=True)
        _require(before_meta['camera'] == after_meta['camera'], f'{view}: camera changed between renders')
        images = []
        for state, png, metadata in [('before', before_png, before_meta), ('after', after_png, after_meta)]:
            filename = f'{state}_{view}.png'
            (output / filename).write_bytes(png)
            image = Image.open(BytesIO(png)).convert('RGB')
            _require(image.size == (width, height), f'{filename}: unexpected image dimensions')
            images.append(image)
            outputs.append({'file': filename, 'view': view, 'state': state, 'sha256': _sha256(png),
                            'bytes': len(png), 'camera': metadata['camera'],
                            'revision': metadata['revision']})
        difference = np.any(np.asarray(images[0]) != np.asarray(images[1]), axis=2)
        _require(int(difference.sum()) > 0, f'{view}: rendered repair did not change any pixel')
        panels.append((view, images, int(difference.sum())))
    margin, gutter, title_height, label_height = 24, 20, 80, 35
    canvas = Image.new('RGB', (2 * width + 2 * margin + gutter,
                              title_height + len(VIEWS) * (height + label_height + gutter) + margin), '#0c1b24')
    draw = ImageDraw.Draw(canvas)
    draw.text((margin, 15), 'TIDE FORGE / AGENT PLACEMENT TEST', font=_font(22), fill='#f5f1e4')
    draw.text((margin, 48), 'Before: 6 failed checks', font=_font(16), fill='#ee9679')
    draw.text((margin + width + gutter, 48), 'After: 34 passed / 0 unknown', font=_font(16), fill='#79d5c3')
    for row, (view, images, changed_pixels) in enumerate(panels):
        top = title_height + row * (height + label_height + gutter)
        draw.text((margin, top + 5), f'{view.upper()} - identical camera', font=_font(15), fill='#b9c9ce')
        draw.text((margin + width + gutter, top + 5), f'{changed_pixels:,} changed pixels', font=_font(15), fill='#b9c9ce')
        canvas.paste(images[0], (margin, top + label_height))
        canvas.paste(images[1], (margin + width + gutter, top + label_height))
    canvas.save(output / 'comparison.png')
    return outputs


def run_benchmark(output, width=360, height=270):
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    task = execute_task()
    _json(output / 'repair_request.json', task['request'])
    _json(output / 'repaired_scene.json', task['repaired'])
    _json(output / 'before_analysis.json', task['before'])
    _json(output / 'after_analysis.json', task['after'])
    renders = render_evidence(task, output, width=width, height=height)
    report = {
        'benchmark': 'agent_stairs_v1',
        'description': 'Replayable, task-specific tool policy; not a general autonomous-agent success-rate evaluation.',
        'result': 'pass',
        'source_revision': scene_revision(task['broken']),
        'repaired_revision': scene_revision(task['repaired']),
        'parts': len(task['inventory']['parts']),
        'constraints': EXPECTED_CONSTRAINTS,
        'before': task['before']['summary'],
        'after': task['after']['summary'],
        'detected_failure_ids': sorted(EXPECTED_FAILURES),
        'repair_operations': task['request']['operations'],
        'independent_checks': task['independent_checks'],
        'renders': renders,
        'comparison': 'comparison.png',
        'limits': ['Only the 34 explicitly declared relationships are checked.',
                   'All constrained parts in this fixture are axis-aligned boxes.',
                   'Contact means geometric touch; it does not certify load support or safety.',
                   'The repair policy knows which part should lie between its neighbors.',
                   'These are NumPy CPU previews, not path-traced Cycles renders.'],
    }
    _json(output / 'report.json', report)
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT / 'artifacts' / 'agent-benchmark')
    parser.add_argument('--width', type=int, default=360)
    parser.add_argument('--height', type=int, default=270)
    args = parser.parse_args(argv)
    if not (64 <= args.width <= 960 and 64 <= args.height <= 720 and args.width * args.height <= 480000):
        parser.error('Use dimensions from 64×64 through 960×720, at most 480,000 pixels')
    report = run_benchmark(args.output, args.width, args.height)
    print(json.dumps({'result': report['result'], 'before': report['before'], 'after': report['after'],
                      'report': str(args.output / 'report.json'), 'comparison': str(args.output / 'comparison.png')}, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
