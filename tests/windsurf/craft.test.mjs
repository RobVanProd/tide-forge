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
import { SHEET } from '../../game/sim/rider.js';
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
  // The board, pressed down by 80 kg until now, floats up: the water gives back what it had stored.
  // Rider and rig start above the water, they can only store some and return it.
  const e0 = c.momenta().energy, h = c.hOut.info;
  let given = 0, most = 0, top = -1e9;
  for (let i = 0; i < 12 * 240; i++) {
    c.step(controls(), SUBSTEP);
    given += h.buoyancy * (c.v[2] - c.w[1] * h.xCp) * SUBSTEP;
    most = Math.max(most, given); top = Math.max(top, c.momenta().energy - given);
  }
  assert.ok(most < 45, `the hull gives back ${most} J, more than weight times draft over two`);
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

test('a steady reach is steady, and the outer forces add up to nothing', () => {
  const w = flat({ U10: 10, kit: kitOf('freeride115', 6, 0.36), twa: 100 * DEG, speed: 7.5 }), c = w.craft, cmd = command({ twa: 100 * DEG });
  for (let i = 0; i < 25 * 60; i++) w.step(cmd);
  const v0 = [...c.v], F = [0, 0, 0], n = 60;
  let slow = 99, fast = 0;
  for (let i = 0; i < n; i++) {
    w.step(cmd);
    const L = c.loads; // everything that acts from outside: water, wind, weight
    for (let j = 0; j < 3; j++) F[j] += (L.hull[j] + L.fin[j] + L.sail[j] + L.wind[j]) / n;
    slow = Math.min(slow, c.info.speed); fast = Math.max(fast, c.info.speed);
  }
  F[2] -= c.kit.totalMass * 9.81;
  assert.equal(c.crash, null);
  assert.ok(fast - slow < 0.05 && fast > 6, `speed ${slow}..${fast}`);
  // What is left over is the windage of the board and the slow change of speed.
  const rest = F.map((f, j) => f - (c.kit.totalMass * (c.v[j] - v0[j])));
  assert.ok(Math.hypot(...rest) < 12, `left over ${rest.map((x) => x.toFixed(1))} N`);
});

test('a nudge dies out: the reflexes are stable on the plane and at a walk', () => {
  for (const [U10, speed, seconds] of [[10, 7.5, 6], [5, 2.5, 8], [1, 0, 8]]) {
    const run = (kick) => {
      const w = flat({ U10, speed, twa: 100 * DEG }), c = w.craft, cmd = command({ twa: 100 * DEG });
      for (let i = 0; i < 6 * 60; i++) w.step(cmd);
      c.w[0] += kick; c.w[1] += kick / 2; c.wr[1] -= kick;
      let worst = 0;
      const out = () => [c.info.heel, c.info.trim, c.rider.k.mastLean, c.rider.k.rake];
      const trace = [];
      for (let i = 0; i < seconds * 60; i++) { w.step(cmd); trace.push(out()); worst = Math.max(worst, c.crash ? 1 : 0); }
      return { trace, worst };
    };
    const a = run(0), b = run(0.15), d = a.trace.map((x, i) => gap(x, b.trace[i]));
    assert.equal(b.worst, 0, `falls at ${U10} m/s`);
    const early = Math.max(...d.slice(0, 60)), late = Math.max(...d.slice(-60));
    assert.ok(late < 0.35 * early, `at ${U10} m/s ${early} -> ${late} rad`);
  }
});

test('random hands: whatever is commanded, on any board and a real sea, the numbers stay finite and bounded', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }, span = () => 2 * rnd() - 1;
  const causes = new Set([null, 'catapult', 'leeward', 'windward', 'spinout-fall', 'nosedive']);
  for (const [board, sail, fin, venue] of [['freeride115', 7, 0.4, 'bay'], ['wave85', 4.7, 0.29, 'reef'], ['slalom125', 7.8, 0.44, 'lagoon']]) {
    const w = new World({ seed: 3, venue, kit: kitOf(board, sail, fin), U10: 12 }), c = w.craft, cmd = command();
    for (let i = 0; i < 16 * 60; i++) {
      if (i % 20 === 0) {
        cmd.steer = span(); cmd.twa = rnd() < 0.3 ? rnd() * Math.PI : null; cmd.power = rnd(); cmd.weight = span();
        cmd.pump = rnd() < 0.2; cmd.jump = rnd() < 0.3;
        cmd.override = rnd() < 0.5 ? { sheet: rnd(), rake: span(), edge: span(), weight: span(), crouch: rnd(), hook: rnd() < 0.5, stance: rnd() < 0.5 ? 1 : 0 } : null;
      }
      w.step(cmd);
      const all = [...c.p, ...c.q, ...c.v, ...c.w, ...c.qr, ...c.wr, ...c.h, ...c.vh, ...c.info.forces.flatMap((f) => [...f.at, ...f.F])];
      assert.ok(all.every(Number.isFinite), `${board}: not a number at ${w.t}`);
      const sea = w.sea.elevation(c.p[0], c.p[1], w.t);
      assert.ok(Math.hypot(...c.v) < 30 && Math.hypot(...c.vh) < 30 && Math.abs(c.p[2] - sea) < 12 && Math.hypot(...c.w) < 60, `${board}: runs away at ${w.t}`);
      assert.ok(Math.hypot(c.h[0] - c.p[0], c.h[1] - c.p[1], c.h[2] - c.p[2]) < 6, `${board}: rider lost at ${w.t}`);
      assert.ok(causes.has(c.crash), c.crash);
    }
  }
});

test('hooks for the turns: the free sail swings out, and he can change sides without a jump', () => {
  let c, u;
  for (const U10 of [9, 6]) {
    const w = flat({ U10, speed: 2.5, twa: 110 * DEG }), cmd = command({ twa: 110 * DEG });
    c = w.craft;
    for (let i = 0; i < 180; i++) w.step(cmd);
    u = controls({ ...w.controls, flip: true });
    // A free sail turns out until it lies along the wind: in a second it is empty, in two it has swung out with him still standing.
    const before = c.rider.k.sheet, aoa = () => -c.rider.side * c.sOut.info.aoa, full = aoa();
    for (let i = 0; i < 60; i++) c.step(u, 1 / 60);
    assert.ok(full > 6 * DEG && Math.abs(aoa()) < 0.2 * full, `${U10} m/s: angle of attack ${full} -> ${aoa()}`);
    assert.equal(c.elements[SHEET].f, 0);
    for (let i = 0; i < 60; i++) c.step(u, 1 / 60);
    assert.ok(c.rider.k.sheet > before + 0.2, `${U10} m/s: the clew is let go: ${before} -> ${c.rider.k.sheet}`);
    assert.equal(c.crash, null, `${U10} m/s`);
  }
  const h = [...c.h], p = [...c.p], vh = [...c.vh], side = c.rider.side;
  c.rider.changeSide(c);
  assert.equal(c.rider.side, -side);
  assert.deepEqual([...c.h, ...c.p, ...c.vh], [...h, ...p, ...vh]);
  c.step(u, 1 / 60);
  assert.ok(gap(c.h, h) < 0.1 && c.h.every(Number.isFinite));
});

test('a frame takes less than two milliseconds without the sea, 95 times out of 100', () => {
  const w = flat({ U10: 10, speed: 7.5, twa: 100 * DEG }), cmd = command({ twa: 100 * DEG }), took = [];
  for (let i = 0; i < 1200; i++) { const t = performance.now(); w.step(cmd); if (i > 300) took.push(performance.now() - t); }
  took.sort((a, b) => a - b);
  assert.ok(took[Math.floor(0.95 * took.length)] < 2, `${took[Math.floor(0.95 * took.length)]} ms`);
});
