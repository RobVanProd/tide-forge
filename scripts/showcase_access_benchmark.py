#!/usr/bin/env python3
"""Reproduce native access repair, exact Blender parity and matched CPU views.

Use --native-only for the ordinary CI gate. The full gate needs Blender and the
tracked historical Tide_Engine.blend. Large intermediate scenes live in a
temporary directory and are deleted; only small reports and PNGs are retained.
"""
from __future__ import annotations

import argparse
import copy
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

from forge_core.agent import analyze_document, apply_transaction, scene_revision
from forge_core.showcase_access import build_access_scene

SOURCES = ("forge_core/core.py", "forge_core/spatial.py", "forge_core/access.py", "forge_core/agent.py",
           "forge_core/showcase_access.py", "forge_core/blender_assembly.py", "build_scene.py",
           "scripts/showcase_access_blender.py", "scripts/audit_access_context.py",
           "scripts/showcase_access_benchmark.py")


def source_hashes():
    return {name: hashlib.sha256((REPO / name).read_bytes()).hexdigest() for name in SOURCES}


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def native_gate(output):
    legacy, repaired = build_access_scene('legacy'), build_access_scene('repaired')
    before, after = analyze_document(legacy), analyze_document(repaired)
    if before['status'] != 'fail' or after['status'] != 'pass':
        raise AssertionError('Expected a failed legacy route and a fully passing repaired route')
    # A distinct intervention proves that the tool can diagnose and fix a
    # restored rail across the new entry. It cannot edit route targets/intent.
    broken = copy.deepcopy(repaired)
    part_id = 'upper_deck_rail_front_0_high'
    part = next(p for p in broken['assembly']['parts'] if p['id'] == part_id)
    index = int(part['path'].rsplit('/', 1)[1])
    original = repaired['root']['children'][index]
    node = broken['root']['children'][index]
    node['center'][0] = 3.15
    node['size'][0] = .70
    blocked = analyze_document(broken)
    blockers = [r for r in blocked['access']['results'] if r['type'] == 'route_clearance' and r['status'] == 'fail']
    if not blockers:
        raise AssertionError('A rail restored across the entry must block the actual native route')
    transaction = {'expected_revision': scene_revision(broken), 'require_constraints': True,
                   'operations': [{'op': 'set', 'part': part_id,
                                   'values': {'center': original['center'], 'size': original['size']}}]}
    result = apply_transaction(broken, transaction)
    if result['scene'] != repaired or result['analysis']['status'] != 'pass':
        raise AssertionError('The guarded transaction did not restore the exact passing geometry')
    unchanged = sum(a == b for a, b in zip(broken['root']['children'], result['scene']['root']['children']))
    write(output / 'native-before.json', before)
    write(output / 'native-after.json', after)
    write(output / 'blocked-entry.json', broken)
    write(output / 'entry-repair-transaction.json', transaction)
    write(output / 'entry-repair-result.json', result)
    write(output / 'native-repaired.json', repaired)
    write(output / 'native-legacy.json', legacy)
    return {'status': 'pass', 'legacy': {'status': before['status'], 'summary': before['summary']},
            'repaired': {'status': after['status'], 'summary': after['summary'],
                         'spatial_summary': after['spatial_summary'], 'access_summary': after['access']['summary'],
                         'revision': after['revision']},
            'rail_intervention': {'blocked_summary': blocked['summary'], 'blocking_segments': [r['id'] for r in blockers],
                'transaction_operations': len(transaction['operations']), 'changed_parts': 1,
                'unchanged_parts': unchanged, 'constraints_and_routes_preserved': broken['access'] == repaired['access'] and
                    broken['assembly']['constraints'] == repaired['assembly']['constraints'],
                'repaired_revision': result['revision']},
            'parts': len(repaired['assembly']['parts']), 'stations': len(repaired['access']['routes'][0]['stations'])}


def run_blender(executable, blend, script, arguments, log, *, expected_report=None, allow_failure=False):
    command = [executable, '-b', str(blend), '--python-exit-code', '1', '--python', str(REPO / script), '--', *map(str, arguments)]
    with log.open('w', encoding='utf-8') as stream:
        result = subprocess.run(command, cwd=REPO, stdout=stream, stderr=subprocess.STDOUT, timeout=900)
    if (result.returncode and not allow_failure) or (expected_report and not expected_report.is_file()):
        raise RuntimeError(f"Blender {script} failed ({result.returncode}): {log.read_text()[-4000:]}")
    return json.loads(expected_report.read_text()) if expected_report else None


def comparison(output, view):
    from PIL import Image, ImageDraw, ImageFont
    images = [Image.open(output / f'{view}-{stage}.png').convert('RGB') for stage in ('before', 'after')]
    width, height = images[0].size
    canvas = Image.new('RGB', (width * 2, height + 64), '#111b1d')
    draw = ImageDraw.Draw(canvas)
    try:
        font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 24)
    except OSError:
        font = ImageFont.load_default()
    for i, (image, label) in enumerate(zip(images, ('ORIGINAL  /  blocked bridge entry', 'REPAIRED  /  open entry and two flights'))):
        draw.text((i * width + 20, 20), label, font=font, fill='#ddebe6')
        canvas.paste(image, (i * width, 64))
    canvas.save(output / f'{view}-comparison.png')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=REPO / 'artifacts/showcase-access')
    parser.add_argument('--blender', default='blender')
    parser.add_argument('--baseline', type=Path, default=REPO / 'Tide_Engine.blend')
    parser.add_argument('--native-only', action='store_true')
    parser.add_argument('--width', type=int, default=960)
    parser.add_argument('--samples', type=int, default=64)
    parser.add_argument('--threads', type=int, default=8)
    args = parser.parse_args(argv)
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    initial = source_hashes()
    report = {'schema_version': 1, 'passed': False, 'tested_at_utc': datetime.now(timezone.utc).isoformat(),
              'source_sha256': initial, 'python_version': sys.version.split()[0],
              'scope': 'Declared service route geometry, exact Blender box parity, surrounding evaluated mesh clearance and matched CPU renders',
              'mode': 'native_only' if args.native_only else 'full_blender',
              'limitations': ['Geometric design targets are not building-code or structural certification',
                  'The corridor is an upright width/headroom sweep, not an articulated human model',
                  'Legacy native round-member enclosures are diagnostic approximations; actual baseline meshes are audited separately',
                  'The chosen route covers the stair connection, not every possible route across the scene']}
    try:
        report['native'] = native_gate(output)
        print('Native access gate passed', flush=True)
        if not args.native_only:
            executable = shutil.which(args.blender)
            if executable is None or not args.baseline.is_file():
                raise ValueError('Full verification requires Blender and the historical baseline .blend')
            baseline = args.baseline.resolve()
            report['baseline_sha256'] = hashlib.sha256(baseline.read_bytes()).hexdigest()
            with tempfile.TemporaryDirectory(prefix='tide-showcase-access-') as directory:
                repaired_blend = Path(directory) / 'repaired.blend'
                replacement = run_blender(executable, baseline, 'scripts/showcase_access_blender.py',
                    ['replace', '--scene', output / 'native-repaired.json', '--output-blend', repaired_blend,
                     '--report', output / 'replacement.json'], output / 'replace.log', expected_report=output / 'replacement.json')
                report['replacement'] = {'status': replacement['status'], 'removed_legacy_objects': len(replacement['removed_legacy_objects']),
                    'native_objects': replacement['assembly']['objects'],
                    'context_preservation': {key: value for key, value in replacement['context_preservation'].items() if key != 'objects'},
                    'baseline_unchanged': replacement['baseline_unchanged']}
                for stage, blend, scene in [('before', baseline, output / 'native-legacy.json'),
                                             ('after', repaired_blend, output / 'native-repaired.json')]:
                    audit_path = output / f'context-{stage}.json'
                    arguments = ['--scene', scene, '--output', audit_path]
                    if stage == 'before':
                        arguments.append('--allow-untagged-baseline')
                    audit = run_blender(executable, blend, 'scripts/audit_access_context.py', arguments,
                        output / f'audit-{stage}.log', expected_report=audit_path, allow_failure=stage == 'before')
                    report[f'context_{stage}'] = {'status': audit['status'], 'parity': audit['parity']['status'],
                        'clearance': audit['clearance']['status'], 'counts': audit['clearance']['counts'],
                        'coverage': {key: value for key, value in audit['coverage'].items() if key != 'excluded'}}
                    if stage == 'after' and audit['status'] != 'pass':
                        raise AssertionError('The actual repaired Blender scene did not pass its strict context/parity audit')
                    if stage == 'before' and audit['clearance']['status'] != 'fail':
                        raise AssertionError('The actual legacy Blender scene did not reproduce the blocked route')
                    print(f'Actual Blender {stage} audit: {audit["status"]}', flush=True)
                report['renders'] = {}
                for view in ('access', 'front'):
                    records = []
                    for stage, blend in [('before', baseline), ('after', repaired_blend)]:
                        image_path = output / f'{view}-{stage}.png'
                        record = run_blender(executable, blend, 'scripts/showcase_access_blender.py',
                            ['render', '--camera', view, '--output', image_path, '--width', args.width,
                             '--samples', args.samples, '--threads', args.threads], output / f'{view}-{stage}.log',
                            expected_report=image_path.with_suffix('.json'))
                        records.append(record)
                        print(f'Rendered {image_path.name}: {record["render_seconds"]} seconds', flush=True)
                    for key in ('camera', 'resolution', 'samples', 'seed', 'adaptive_sampling', 'view_transform', 'look', 'exposure', 'device', 'denoiser'):
                        if records[0][key] != records[1][key]:
                            raise AssertionError(f'Matched renders differ in {key}')
                    report['renders'][view] = {'matched': True, 'before': records[0], 'after': records[1]}
                    comparison(output, view)
            if hashlib.sha256(baseline.read_bytes()).hexdigest() != report['baseline_sha256']:
                raise AssertionError('The historical baseline changed during verification')
        if initial != source_hashes():
            raise AssertionError('Implementation sources changed during verification; rerun on a stable checkout')
        report['passed'] = True
    except (OSError, ValueError, RuntimeError, AssertionError, subprocess.TimeoutExpired) as error:
        report['error'] = str(error)
    write(output / 'report.json', report)
    print(json.dumps({'passed': report['passed'], 'mode': report['mode'], 'report': str(output / 'report.json'),
                      **({'error': report['error']} if 'error' in report else {})}))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
