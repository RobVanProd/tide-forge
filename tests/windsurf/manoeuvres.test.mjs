// Turns, jumps and pumping: attempts to break manoeuvres.js. The turns are won by balance, so they are
// judged by how many of several succeed, on seeds the habits were not tuned on (those were 1 to 40), without the balance help.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Craft, SUBSTEP } from '../../game/sim/craft.js';
import { World } from '../../game/sim/world.js';
import { FlatSea } from '../../game/sim/sea.js';
import { Wind } from '../../game/sim/wind.js';
import { makeKit } from '../../game/sim/kits.js';
import { makeControls, makeCommand } from '../../game/sim/pilot.js';
import { openWater, venues } from '../../game/sim/venue.js';
import { DEG } from '../../game/sim/math.js';

const table = (id) => JSON.parse(fs.readFileSync(new URL(`../../game/assets/baked/${id}.json`, import.meta.url)));
const kit = makeKit({ board: table('freeride115'), sail: 6, fin: 0.36, rider: 80 });
const command = (o) => ({ ...makeCommand(), ...o });
const flat = (o) => { const w = new World({ venue: openWater(), flat: true, gustiness: 0.6, windDirTo: 0.7, x: 0, y: 0, kit, ...o }); w.craft.restart = false; return w; };

/** Sails, turns once, sails on for `after` s on the new side. */
function turn(kind, o, twa, after = 5) {
  const w = flat({ twa: twa * DEG, ...o }), c = w.craft, moves = w.pilot.moves, from = c.rider.side, states = new Set(); let touched = 0;
  // The pilot decides and the forces act: nothing he does may move or turn anything by itself, at any moment of the turn.
  const all = () => [...c.p, ...c.q, ...c.v, ...c.w, ...c.qr, ...c.wr, ...c.h, ...c.vh], decide = w.pilot.update.bind(w.pilot);
  w.pilot.update = (...a) => { const was = all(), r = decide(...a); if (all().some((x, i) => x !== was[i])) touched++; return r; };
  for (let i = 0; i < 180 && !c.crash; i++) w.step(command({ twa: twa * DEG }));
  w.step(command({ twa: twa * DEG, [kind]: true }));
  for (let i = 0; i < 25 * 60 && moves.now && !c.crash; i++) { w.step(command({ twa: twa * DEG, side: from })); states.add(c.info.state); }
  const last = moves.last, through = last?.ok && c.rider.side === -from;
  let stood = 0; for (; stood < after * 60 && !c.crash; stood++) w.step(command({ twa: twa * DEG, side: c.rider.side }));
  return { through, stands: through && !c.crash, last, states, touched };
}
const count = (kind, o, twa, seeds) => { let n = 0; for (const seed of seeds) for (const side of [1, -1]) if (turn(kind, { ...o, seed, side }, twa).stands) n++; return n; };

test('a gybe below planing speed holds, on both sides', () => {
  const n = count('gybe', { U10: 8 }, 100, [201, 202, 203, 204]);
  assert.ok(n >= 6, `${n} of 8 stood 5 s on the new side`);
});

test('a tack holds, on both sides', () => {
  const n = count('tack', { U10: 8 }, 90, [201, 202, 203, 204]);
  assert.ok(n >= 6, `${n} of 8 stood 5 s on the new side`);
});

test('from the plane he slows down and gybes: nearly always with the balance help, without it about every second time', (t) => {
  // Without help 14 of 20 held on seeds 401 to 410 but 6 of 12 here: "more often than not" is not proven, so it is not claimed.
  const alone = count('gybe', { U10: 10.5 }, 105, [201, 202, 203, 204, 205, 206]), helped = count('gybe', { U10: 10.5, aid: 1 }, 105, [201, 202, 203, 204]);
  t.diagnostic(`${alone} of 12 alone, ${helped} of 8 with help`);
  assert.ok(helped >= 7, `${helped} of 8 with help`);
  assert.ok(alone >= 4, `${alone} of 12 alone`);
});

test('gybes are mirror images on the two sides, and the keys and the change of side move nothing by themselves', () => {
  const run = (side) => {
    const w = flat({ U10: 8, gustiness: 0, windDirTo: 0, side, twa: 100 * DEG }), c = w.craft, out = [];
    for (let i = 0; i < 12 * 60; i++) {
      w.step(command({ twa: 100 * DEG, side, gybe: i === 120 }));
      if (i % 30 === 0) out.push([c.p[0], side * c.p[1], c.p[2], c.info.trim, side * c.info.heel, side * c.rider.side, c.info.speed]);
    }
    return out;
  };
  const a = run(1), b = run(-1);
  // Rounding errors grow in a balancing act, tenfold each second or so: the first seconds are exact, the rest is close.
  a.forEach((r, i) => r.forEach((x, j) => assert.ok(Math.abs(x - b[i][j]) < 1e-6, `row ${i} column ${j}: ${x} ${b[i][j]}`)));
  const t = turn('gybe', { U10: 8, seed: 201, side: 1 }, 100, 0);
  assert.equal(t.touched, 0, 'position, attitude or speed set by hand');
  assert.ok(t.through && t.states.has('gybing'), 'he gybed, and the renderer is told');
  const u = turn('tack', { U10: 8, seed: 201, side: -1 }, 90, 0);
  assert.ok(u.through && u.touched === 0 && u.states.has('tacking'));
});

test('no turn makes speed out of nothing: without wind a gybe only slows', () => {
  const w = flat({ U10: 0, gustiness: 0, speed: 3, twa: 100 * DEG }), c = w.craft; let top = 0;
  const way = () => { const m = c.momenta(); return Math.hypot(m.P[0], m.P[1]) / m.mass; }; // of board, rig and man together: a kick can speed up one of them
  for (let i = 0; i < 10 * 60 && !c.crash; i++) { w.step(command({ steer: 0, gybe: i === 60 })); if (i > 60) top = Math.max(top, way()); }
  assert.ok(top < 3.01, `${top} m/s`);
});

test('in the air only gravity and the wind move the common centre of mass, whatever he does with legs, rig and hands', () => {
  for (const air of [false, true]) {
    const w = flat({ U10: 11, speed: 9, twa: 100 * DEG, gustiness: 0 }), c = w.craft; for (let i = 0; i < 60; i++) w.step(command({ twa: 100 * DEG }));
    c.vacuum = !air; c.p[2] += 5; c.h[2] += 5; c.v[2] += 2; c.vh[2] += 2;
    const P = () => c.momenta(), a = P(), given = [0, 0, 0], dt = SUBSTEP / 4, u = { ...w.controls, crouch: 0.9 }, wind = c.boardWind.bind(c); let steps = 0, board = [0, 0, 0];
    c.boardWind = (f, at) => { const o = [f[0], f[1], f[2]]; wind(f, at); board = o.map((x, k) => f[k] - x); };
    const cloth = () => { const r = c.s.cr, v = c.rigPose.footV, o = c.wr; return [v[0] + o[1] * r[2] - o[2] * r[1], v[1] + o[2] * r[0] - o[0] * r[2], v[2] + o[0] * r[1] - o[1] * r[0]]; }, was = cloth();
    for (; steps < 0.5 / dt; steps++) {
      u.pop = steps >= 80 && steps < 90; c.step(u, dt);
      if (air) for (let k = 0; k < 3; k++) given[k] += (c.sOut.F[k] + c.loads.wind[k] + board[k]) * dt;
    }
    const b = P(), t = steps * dt, miss = [0, 1, 2].map((k) => b.P[k] - a.P[k] - given[k] + (k === 2 ? a.mass * 9.81 * t : 0));
    assert.ok(c.dry > 0.4, 'he left the water');
    // What is left is the momentum of the air that moves with the cloth, some ten kilograms.
    const now = cloth(), most = 2 + (air ? kit.sail.added.m * Math.hypot(...now.map((x, k) => x - was[k])) : 0);
    assert.ok(Math.hypot(...miss) < most, `${miss} N s, at most ${most}, of ${(a.mass * 9.81 * t).toFixed(0)}`);
  }
});

test('pumping in still air gives no more than the muscles put in, and next to no speed', () => {
  const run = (pump) => {
    const w = flat({ U10: 0, gustiness: 0, speed: 0 }), c = w.craft; let work = 0, last = c.momenta().energy, start = last, most = 0;
    const step = c.substep.bind(c);
    c.substep = (u, dt) => {
      step(u, dt);
      for (const e of c.elements) if (e.on) { let q = 0; for (let i = 0; i < 3; i++) q += e.J[i] * c.v[i] + e.J[3 + i] * c.w[i] + e.J[6 + i] * c.wr[i] + e.J[9 + i] * c.vh[i]; work += e.f * q * dt; }
    };
    for (let i = 0; i < 15 * 60 && !c.crash; i++) { w.step(command({ steer: 0, pump })); last = c.momenta().energy; most = Math.max(most, last - start - work); }
    return { speed: Math.hypot(c.v[0], c.v[1]), work, most, fatigue: c.rider.fatigue };
  };
  const a = run(true), b = run(false);
  assert.ok(a.speed < 0.5, `${a.speed} m/s from pumping without wind, ${b.speed} without`);
  assert.ok(a.most < 5, `energy above the work of the muscles: ${a.most} J of ${a.work} J`);
});

test('a long wild session: no NaN, bounded, and the same again', () => {
  const run = (seconds, seed, venue) => {
    let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647, h = crypto.createHash('sha1');
    const w = new World({ venue, U10: 9, seed, kit, aid: 1 }), c = w.craft; let steer = 0, jump = false, pump = false; const kinds = new Set();
    for (let i = 0; i < seconds * 60; i++) {
      if (i % 40 === 0) { steer = rnd() < 0.5 ? 0 : 2 * rnd() - 1; jump = rnd() < 0.2; pump = rnd() < 0.2; }
      w.step(command({ steer, jump, pump, gybe: rnd() < 0.002, tack: rnd() < 0.002 })); kinds.add(c.info.state);
      if (i % 30 === 0) h.update(Float64Array.from([...c.p, ...c.q, ...c.h, ...c.qr]));
      const all = [...c.p, ...c.q, ...c.v, ...c.w, ...c.h, ...c.vh, ...c.qr, ...c.wr, c.rider.fatigue];
      assert.ok(all.every(Number.isFinite), `not finite at ${c.t} s`);
      assert.ok(Math.hypot(...c.v) < 30 && Math.hypot(...c.wr) < 60, `thrown about at ${c.t} s: ${c.v}`);
    }
    return { hash: h.digest('hex'), kinds };
  };
  const a = run(100, 77, venues.bay); assert.ok(a.kinds.has('gybing') || a.kinds.has('tacking'), [...a.kinds].join());
  assert.equal(run(20, 78, venues.reef).hash, run(20, 78, venues.reef).hash);
});

test('without a manoeuvre command nothing of this is there', () => {
  const run = (bare) => {
    const w = new World({ venue: venues.bay, U10: 9, seed: 31, kit }), c = w.craft;
    if (bare) w.pilot.moves = { command: null, update: () => false, jump() {} };
    for (let i = 0; i < 20 * 60; i++) w.step(command({ twa: 100 * DEG }));
    return [...c.p, ...c.q, ...c.h, ...c.qr];
  };
  assert.deepEqual(run(false), run(true));
});
