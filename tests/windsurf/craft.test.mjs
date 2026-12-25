// The coupled mechanics of board, rig and rider: conservation, rest, symmetry, convergence,
// and falls that come out of the forces. Attempts to break craft.js, not demonstrations.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Craft, SUBSTEP } from '../../game/sim/craft.js';
import { World } from '../../game/sim/world.js';
import { FlatSea } from '../../game/sim/sea.js';
import { Wind } from '../../game/sim/wind.js';
import { makeKit } from '../../game/sim/kits.js';
import { makeControls, makeCommand } from '../../game/sim/pilot.js';
import { openWater } from '../../game/sim/venue.js';
import { cross, DEG } from '../../game/sim/math.js';

const table = (id) => JSON.parse(fs.readFileSync(new URL(`../../game/assets/baked/${id}.json`, import.meta.url)));
const boards = {};
const kitOf = (board = 'freeride115', sail = 7, fin = 0.4) => makeKit({ board: (boards[board] ??= table(board)), sail, fin, rider: 80 });
const flat = (o) => new World({ venue: openWater(), flat: true, gustiness: 0, windDirTo: 0, x: 0, y: 0, kit: kitOf(), ...o });
const command = (o) => ({ ...makeCommand(), ...o });
const controls = (o) => ({ ...makeControls(), ...o });
const calm = () => new Wind({ U10: 0 });

/** A craft 100 m up, without air, tumbling. */
const thrown = () => {
  const c = new Craft({ kit: kitOf(), sea: new FlatSea(), wind: calm(), vacuum: true, speed: 6, restart: false });
  c.p[2] += 100; c.h[2] += 100; c.dry = 1;
  c.w[0] = 1; c.w[1] = 0.5; c.wr[0] = 0.7; c.wr[2] = 1; c.vh[2] = 1;
  return c;
};
/** Momentum, and angular momentum about the common centre of mass. */
const state = (c) => {
  const a = c.momenta(), { kit, p, s, rigPose, h } = c, r = [0, 1, 2].map((i) =>
    (kit.board.mass * (p[i] + s.cb[i]) + kit.rig.mass * (rigPose.foot[i] + s.cr[i]) + kit.rider.mass * h[i]) / a.mass);
  const o = cross([0, 0, 0], r, a.P);
  return { ...a, spin: a.H.map((x, i) => x - o[i]) };
};
const gap = (a, b) => Math.hypot(...a.map((x, i) => x - b[i]));

test('every force between the bodies is blind to a rigid motion of the whole', () => {
  // A pair of equal and opposite forces on one line does no work when everything moves as one body.
  const w = flat({ U10: 10, speed: 7, twa: 110 * DEG }), c = w.craft;
  for (let i = 0; i < 40; i++) w.step(command({ twa: 110 * DEG }));
  c.kinematics(); c.rider.control(c, w.controls, SUBSTEP);
  const r = [0, 1, 2].map((i) => c.h[i] - c.p[i]);
  c.elements.forEach((e, n) => {
    for (let k = 0; k < 3; k++) {
      const t = [0, 0, 0]; t[k] = 1;
      const move = [...t, 0, 0, 0, 0, 0, 0, ...t], turn = [0, 0, 0, ...t, ...t, ...cross([0, 0, 0], t, r)];
      const rate = (u) => u.reduce((s, x, i) => s + x * e.J[i], 0);
      assert.ok(Math.abs(rate(move)) < 1e-9, `element ${n} pushes the whole along axis ${k}`);
      assert.ok(Math.abs(rate(turn)) < 1e-9, `element ${n} turns the whole about axis ${k}: ${rate(turn)}`);
    }
  });
});

test('free fall: momentum and angular momentum are kept whatever the rider does, better with smaller steps', () => {
  const u = controls({ sheet: 0.7, rake: 0.5, edge: 0.6, weight: 0.5, hook: true, stance: 1 }), err = [];
  for (const n of [240, 960]) {
    const c = thrown(), a = state(c);
    for (let i = 0; i < n; i++) c.step(u, 1 / n);
    const b = state(c), fallen = [a.P[0], a.P[1], a.P[2] - a.mass * 9.81];
    err.push([gap(b.P, fallen), gap(b.spin, a.spin), Math.hypot(...a.spin)]);
  }
  const [[p1, h1, h0], [p2, h2]] = err;
  assert.ok(p1 < 1.5 && p2 < 0.4, `linear ${p1} ${p2} N s of ${(6 * 96.4).toFixed(0)}`);
  assert.ok(h1 < 0.03 * h0 && h2 < 0.008 * h0, `angular ${h1} ${h2} of ${h0}`);
  assert.ok(p2 < 0.4 * p1 && h2 < 0.4 * h1, 'the error is one of the time step');
});

test('free fall with limp limbs: energy only falls', () => {
  const c = thrown();
  c.rider.fall(); c.state = 'fallen';
  // Arms and harness line are elastic ropes now: what they store counts too.
  const energy = () => {
    const e = state(c).energy, r = c.rider, d = r.sense(c, 1e-9).d;
    return e + 0.5 * 1500 * Math.max(0, d - r.armMax) ** 2 + (r.hooked ? 0.5 * 9000 * Math.max(0, d - r.lineLong) ** 2 : 0);
  };
  const first = energy();
  let last = first;
  for (let i = 0; i < 480; i++) {
    c.step(controls(), SUBSTEP);
    const e = energy();
    assert.ok(e < last + 0.05, `step ${i} gains ${e - last} J`);
    last = e;
  }
  assert.ok(last <= first + 0.2, `${first} -> ${last}`);
});

test('no wind, flat water: the rider stands, the board floats level and stays where it is', () => {
  const w = flat({ U10: 0, speed: 0 }), c = w.craft;
  let far = 0;
  for (let i = 0; i < 20 * 60; i++) { w.step(); far = Math.max(far, Math.hypot(c.p[0], c.p[1])); }
  assert.equal(c.state, 'sailing');
  assert.ok(Math.abs(c.info.heel) < 1.5 * DEG && Math.abs(c.info.trim) < 3 * DEG, `heel ${c.info.heel / DEG}, trim ${c.info.trim / DEG}`);
  assert.ok(c.info.speed < 0.1 && far < 1.5, `speed ${c.info.speed}, drift ${far}`);
  const [front, rear] = c.info.feetForce, W = c.kit.totalMass * 9.81;
  assert.ok(front > 0 && rear > 0);
  assert.ok(Math.abs(c.loads.hull[2] - W) < 0.03 * W, `the water carries ${c.loads.hull[2]} of ${W}`);
});

test('no wind, flat water, limp rider: energy never exceeds what it started with, and motion dies out', () => {
  const c = new Craft({ kit: kitOf(), sea: new FlatSea(), wind: calm(), speed: 0, restart: false });
  c.rider.fall(); c.state = 'fallen';
  const e0 = c.momenta().energy;
  let top = -1e9;
  for (let i = 0; i < 12 * 60; i++) { c.step(controls(), 1 / 60); top = Math.max(top, c.momenta().energy); }
  assert.ok(top <= e0 + 0.5, `${e0} -> ${top}`);
  assert.ok(c.momenta().kinetic < 2, `still ${c.momenta().kinetic} J`);
});

test('port and starboard are mirror images', () => {
  const run = (side) => {
    const w = flat({ U10: 9, side, twa: 100 * DEG, speed: 3 }), c = w.craft, out = [];
    for (let i = 0; i < 8 * 60; i++) {
      w.step(i < 240 ? command({ twa: 100 * DEG }) : command({ steer: 0.4 * side }));
      if (i % 30 === 0) out.push([c.p[0], side * c.p[1], c.p[2], c.info.trim, side * c.info.heel, c.h[2], c.info.boomTension / 100, c.info.speed]);
    }
    return out;
  };
  const a = run(1), b = run(-1);
  a.forEach((r, i) => r.forEach((x, j) => assert.ok(Math.abs(x - b[i][j]) < 1e-6, `row ${i} column ${j}: ${x} ${b[i][j]}`)));
});

test('the same seed gives the same run, bit for bit', () => {
  const run = () => {
    const w = new World({ seed: 5, kit: kitOf(), U10: 9 });
    for (let i = 0; i < 180; i++) w.step(command({ twa: 100 * DEG }));
    return [...w.craft.p, ...w.craft.q, ...w.craft.h, ...w.craft.qr];
  };
  assert.deepEqual(run(), run());
});

test('smaller steps lead to one answer', () => {
  // Fixed controls, no pilot: the mechanics alone.
  const run = (n) => {
    const w = flat({ U10: 9, speed: 3, twa: 100 * DEG }), c = w.craft, u = controls({ sheet: 0.55 });
    for (let i = 0; i < 1.0 * n; i++) c.step(u, 1 / n);
    return [...c.p, ...c.h, ...c.qr];
  };
  const fine = run(3840), e1 = gap(run(240), fine), e2 = gap(run(960), fine);
  assert.ok(e1 < 0.03, `one substep of 1/240 s is ${e1} m off after a second`);
  assert.ok(e2 < 0.5 * e1, `${e1} -> ${e2}`);
});
