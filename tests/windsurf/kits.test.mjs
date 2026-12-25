import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { analyticBoard, flatPlate } from '../../game/sim/testHull.js';
import { makeSail, sailForces, sailOut, sailState } from '../../game/sim/sail.js';
import { BOARDS, SAILS, RIDER_MASS, boardInertia, defaultsFor, finSpec, finsFor, makeKit, makeRider, rigBody } from '../../game/sim/kits.js';

const TABLES = { wave85: 'wave', freeride115: 'freeride', slalom125: 'slalom', rsx: 'rsx' };
const near = (a, b, rel, what) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${what}: ${a} against ${b}`);
const finite = (o, path = 'kit', seen = new Set()) => {
  if (typeof o === 'number') assert.ok(Number.isFinite(o), `${path} = ${o}`);
  else if (o && typeof o === 'object' && !seen.has(o)) { seen.add(o); for (const k in o) finite(o[k], `${path}.${k}`, seen); }
};
/** A real body has no principal moment larger than the sum of the other two. */
const realisable = (I, what) => {
  const mid = (I.xx + I.zz) / 2, r = Math.hypot((I.xx - I.zz) / 2, I.xz), p = [mid + r, mid - r, I.yy].sort((a, b) => a - b);
  assert.ok(p[0] > 0 && p[2] <= p[0] + p[1] + 1e-9, `${what}: ${p}`);
};

test('every board, sail and rider makes a finite, realisable kit', () => {
  for (const id in BOARDS) {
    const table = analyticBoard(TABLES[id]), before = JSON.stringify(table);
    for (const s of SAILS) for (const rider of [45, 62, 80, 110]) {
      const kit = makeKit({ board: table, sail: s.area, rider });
      finite(kit);
      realisable(kit.board.inertia, `${id} board`); realisable(kit.rig.inertia, `${s.id} rig`);
      assert.ok(kit.board.com[0] > 0.4 * table.length && kit.board.com[0] < 0.55 * table.length);
      assert.ok(kit.mast.x >= table.mastX[0] && kit.mast.x <= table.mastX[1]);
      near(kit.totalMass, kit.board.mass + kit.rig.mass + kit.rider.mass, 1e-12, 'total');
      const o = sailOut();
      const pose = { foot: [0, 0, 0.2], footV: [0, 0, 0], q: [1, 0, 0, 0], w: [0, 0, 0] };
      sailForces(kit.sail, pose, { at: (x, y, z, t, w) => { w[0] = 8; w[1] = 1.5; w[2] = 0; } }, 0, sailState(kit.sail, -1), 0.01, o);
      finite(o.F);
    }
    assert.equal(JSON.stringify(table), before, 'the station table is not modified');
  }
});

test('board inertia against the closed form of a box', () => {
  const L = 3, B = 0.6, T = 0.4, m = 10;
  const { mass, com, inertia: I } = boardInertia(flatPlate({ length: L, beam: B, thickness: T, stations: 121 }), m);
  near(mass, m, 1e-12, 'mass'); near(com[0], L / 2, 1e-9, 'x'); near(com[2], T / 2, 1e-9, 'z');
  // Half solid box, half two sheets at the top and the bottom.
  near(I.xx, (m / 12) * B * B + (m / 2) * (T * T / 12 + T * T / 4), 1e-9, 'xx');
  near(I.zz, (m / 12) * (L * L + B * B), 1e-3, 'zz');
  assert.ok(Math.abs(I.xz) < 1e-9);
});

test('rig: measured RS:X mass and centre, component sums, planar body', (t) => {
  const kit = makeKit({ board: analyticBoard('rsx'), sail: 9.5, rider: 77.5 });
  near(kit.rig.mass, 12.5, 1e-9, 'RS:X rig'); near(kit.rig.com[2], 2.3, 1e-9, 'its centre'); near(kit.boomHeight, 1.44, 1e-9, 'its boom');
  assert.equal(kit.mast.x, 1.4);
  const raw = rigBody(kit.sail);
  t.diagnostic(`RS:X rig from components: ${raw.mass.toFixed(2)} kg, centre ${raw.com[2].toFixed(2)} m up; measured 12.5 kg and 2.3 m`);
  for (const s of SAILS) {
    const r = rigBody(makeSail({ area: s.area, camber: s.camber }), s);
    t.diagnostic(`${s.name.padEnd(13)} ${r.mass.toFixed(2)} kg, centre ${r.com[2].toFixed(2)} m, I about the foot ${r.inertia.xx.toFixed(1)}, air carried ${r.added.m.toFixed(1)} kg, ${r.added.mzz.toFixed(1)} kg·m²`);
    near(r.inertia.yy, r.inertia.xx + r.inertia.zz, 1e-9, 'plane body');
    near(r.parts.mast + r.parts.boom + r.parts.sail + r.parts.base, r.mass, 1e-9, 'parts');
    assert.ok(r.inertia.xx > r.mass * r.com[2] ** 2, 'at least the point mass');
  }
});

test('sail geometry keeps the given sizes', () => {
  for (const [area, luff, boom] of [[4.7, 4.0, 1.6], [7.0, 4.7, 1.95], [8.5, 5.0, 2.1]]) {
    const s = makeSail({ area });
    assert.deepEqual([s.luff, s.boom], [luff, boom]);
    near(s.A.reduce((x, y) => x + y), area, 1e-12, 'area');
    assert.ok(Math.max(...s.c) <= boom * 1.001);
    const again = makeSail(s); // a kit's sail may be passed back in
    assert.deepEqual([...again.c], [...s.c]); assert.equal(again.twistStiffness, s.twistStiffness);
  }
  for (let a = 3; a <= 9.5; a += 0.25) { const s = makeSail({ area: a }); near(s.chordAt(s.boomHeight), s.boom, 0.01, `chord at the clew of ${a}`); }
});

test('fins and riders', () => {
  near(finSpec(BOARDS.slalom125, 0.37).area, 0.030, 0.01, 'slalom fin'); // 0.37 m, 0.030 m²
  const kit = makeKit({ board: analyticBoard('rsx'), fin: { area: 0.063, span: 0.655 }, sail: 9.5, rider: 80 });
  assert.deepEqual([kit.fin.area, kit.fin.span], [0.063, 0.655]);
  assert.equal(makeKit({ board: analyticBoard('freeride'), fin: 0.40, sail: 7, rider: 80 }).fin.span, 0.40);
  for (const id in BOARDS) assert.ok(finsFor(id).every((f) => f.area > 0 && f.span <= BOARDS[id].finRange[1] + 1e-9));
  near(makeRider(77.5).hip, 1.03, 1e-12, 'hips'); near(makeRider(77.5).dragArea.frontal, 0.6, 1e-12, 'windage');
  let last = null;
  for (let m = RIDER_MASS[0]; m <= RIDER_MASS[1]; m += 5) {
    const r = makeRider(m);
    if (last) assert.ok(r.hip > last.hip && r.dragArea.side > last.dragArea.side);
    last = r;
  }
  assert.equal(makeRider({ mass: 70, height: 1.9 }).height, 1.9);
});

test('suggestions stay in the catalogue and move the right way', (t) => {
  for (const mass of [45, 60, 80, 95, 110]) {
    let last = Infinity; const row = [];
    for (let U = 3; U <= 20; U += 0.5) {
      const d = defaultsFor(U, mass), b = BOARDS[d.board], span = d.fin.span ?? d.fin;
      assert.ok(b && SAILS.some((s) => s.area === d.sail) && d.sail <= last);
      assert.ok(span >= b.finRange[0] - 1e-9 && span <= b.finRange[1] + 1e-9, `${d.board} ${span}`);
      last = d.sail;
      if (U % 3 === 0) row.push(`${U}: ${d.sail} ${d.board}`);
    }
    t.diagnostic(`${mass} kg  ${row.join('  ')}`);
  }
  assert.ok(defaultsFor(8, 100).wanted > defaultsFor(8, 60).wanted);
  // The page offers only sails in the range of the board: over its whole range of wind and weight
  // the suggestion must be one of them, or the player gets another sail than the rule says.
  for (let mass = 45; mass <= 110; mass++) for (let kn = 8; kn <= 35; kn++) {
    const d = defaultsFor((kn * 1852) / 3600, mass), [lo, hi] = BOARDS[d.board].sails;
    assert.ok(d.sail >= lo && d.sail <= hi, `${mass} kg, ${kn} kn: ${d.sail} m² on ${d.board} (${lo}-${hi})`);
  }
});

test('which riders the suggested boards float', (t) => {
  // The figures in the comment of defaultsFor.
  const spare = (id, mass, sail) => 1.025 * BOARDS[id].volume - makeKit({ board: analyticBoard(TABLES[id]), sail, rider: mass }).totalMass;
  assert.ok(spare('wave85', 72, 5.3) > 0 && spare('wave85', 76, 3.4) < 0, 'the wave board sinks from about 73 kg');
  assert.ok(spare('wave85', 95, 5.3) < -20 && spare('freeride115', 96, 4) > 0);
  t.diagnostic(`left to carry: wave85 ${[70, 80, 95].map((m) => spare('wave85', m, 4.7).toFixed(1))} kg at 70, 80, 95 kg; freeride115 ${[96, 110].map((m) => spare('freeride115', m, 4.7).toFixed(1))} kg at 96, 110 kg`);
});

test('baked boards, if built', (t) => {
  let n = 0;
  for (const id in BOARDS) {
    const url = new URL(`../../game/assets/baked/${id}.json`, import.meta.url);
    if (!existsSync(url)) { t.diagnostic(`${id}: not built, not checked`); continue; }
    const table = JSON.parse(readFileSync(url, 'utf8'));
    const kit = makeKit({ board: table, rider: 80, sail: BOARDS[id].sails[1] });
    finite(kit); realisable(kit.board.inertia, id); n++;
    near(table.length, BOARDS[id].length, 0.005, `${id} length`); near(table.beam, BOARDS[id].width, 0.005, `${id} width`);
    t.diagnostic(`${id}: ${kit.board.mass.toFixed(2)} kg, centre ${kit.board.com.map((x) => x.toFixed(3))}, I ${Object.values(kit.board.inertia).map((x) => x.toFixed(2))}`);
  }
  if (!n) t.skip('no baked boards yet');
});
