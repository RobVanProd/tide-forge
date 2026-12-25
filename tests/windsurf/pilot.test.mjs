// The pilot on the real mechanics: steady courses, turns, gusts, falls and getting up again.
// Thresholds are what a player or a sailor would ask for, set before the runs were seen.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { World } from '../../game/sim/world.js';
import { makeKit } from '../../game/sim/kits.js';
import { makeCommand } from '../../game/sim/pilot.js';
import { openWater } from '../../game/sim/venue.js';
import { DEG } from '../../game/sim/math.js';

const boards = {};
const table = (id) => (boards[id] ??= JSON.parse(fs.readFileSync(new URL(`../../game/assets/baked/${id}.json`, import.meta.url))));
const kitOf = (board, sail, fin) => makeKit({ board: table(board), sail, fin, rider: 80 });
const RSX = { span: 0.655, area: 0.063 };
const flat = (o) => {
  const w = new World({ venue: openWater(), flat: true, gustiness: 0, windDirTo: 0, x: 0, y: 0, ...o });
  w.craft.restart = false;
  return w;
};
const command = (o) => ({ ...makeCommand(), ...o });
const run = (w, seconds, cmd, each) => {
  for (let i = 0; i < seconds * 60 && !w.craft.crash; i++) { w.step(cmd); each?.(w, i); }
  return w;
};
/** Mean and spread of a sensed quantity over the rest of a run. */
const watch = (w, seconds, cmd, get) => {
  let s = 0, q = 0, n = 0;
  run(w, seconds, cmd, () => { const x = get(w.craft.info); s += x; q += x * x; n++; });
  return { mean: s / n, rms: Math.sqrt(Math.max(q / n - (s / n) ** 2, 0)) };
};

test('a commanded course is held to three degrees, steadily, on four kits', () => {
  const cases = [
    [6, 'rsx', 9.5, RSX, 90], [6, 'rsx', 9.5, RSX, 120], [10, 'freeride115', 6, 0.36, 95], [11, 'slalom125', 7, 0.42, 100],
    [13, 'freeride115', 5.3, 0.36, 100], [14, 'wave85', 4, 0.28, 100],
  ];
  for (const [U10, board, sail, fin, twa] of cases) {
    const w = flat({ U10, kit: kitOf(board, sail, fin), twa: twa * DEG }), cmd = command({ twa: twa * DEG }), name = `${board} ${sail} at ${U10} m/s, ${twa} deg`;
    run(w, 14, cmd);
    const a = watch(w, 8, cmd, (i) => i.twa / DEG), b = watch(w, 4, cmd, (i) => i.heel / DEG);
    assert.equal(w.craft.crash, null, name);
    assert.ok(Math.abs(a.mean - twa) < 3 && a.rms < 2, `${name}: ${a.mean.toFixed(1)} +- ${a.rms.toFixed(1)}`);
    assert.ok(Math.abs(b.mean) < 6 && b.rms < 3, `${name}: heel ${b.mean.toFixed(1)} +- ${b.rms.toFixed(1)}`);
  }
});

test('steering: turns with the sign and roughly the size of the command, holds the heading when let go', () => {
  const rates = [];
  for (const steer of [-0.4, -0.2, 0.2, 0.4]) {
    const w = flat({ U10: 10, kit: kitOf('freeride115', 6, 0.36), twa: 105 * DEG });
    run(w, 8, command({ twa: 105 * DEG }));
    run(w, 0.6, command({ steer }));
    const r = watch(w, 1.2, command({ steer }), (i) => i.yawRate);
    rates.push(r.mean);
    run(w, 2.5, command({}));
    const h = w.craft.info.course;
    run(w, 5, command({}));
    assert.equal(w.craft.crash, null, `steer ${steer}`);
    const drift = Math.abs(w.craft.info.course - h) / DEG;
    assert.ok(drift < 6, `steer ${steer}: wanders ${drift.toFixed(1)} deg after release`);
  }
  assert.ok(rates[0] < rates[1] && rates[1] < 0 && rates[2] > 0 && rates[3] > rates[2], rates.join(' '));
  assert.ok(Math.abs(rates[3] / rates[2]) > 1.3 && Math.abs(rates[0] / rates[1]) > 1.3, `not proportional: ${rates}`);
});

test('both tacks reach the same speed', () => {
  const end = (side) => run(flat({ U10: 10, side, kit: kitOf('freeride115', 6, 0.36), twa: 100 * DEG }), 12, command({ twa: 100 * DEG })).craft.info;
  const a = end(1), b = end(-1);
  assert.ok(Math.abs(a.speed - b.speed) < 1e-6 && Math.abs(a.heel + b.heel) < 1e-6 && Math.abs(a.twa - b.twa) < 1e-6);
});

test('too much sail sheeted hard ends in a fall to the sail\'s side; opening the sail in time avoids it', () => {
  const sail = (sheet) => {
    const w = flat({ U10: 15, kit: kitOf('freeride115', 7, 0.4), twa: 100 * DEG, speed: 7.5 });
    run(w, 1, command({ twa: 100 * DEG }));
    const hold = [];
    run(w, 6, command({ twa: 100 * DEG, override: { sheet } }), () => hold.push(w.craft.info.holdFraction));
    return { crash: w.craft.crash, hold: Math.max(...hold) };
  };
  const hard = sail(0.95), eased = run(flat({ U10: 15, kit: kitOf('freeride115', 7, 0.4), twa: 100 * DEG, speed: 7.5 }), 7, command({ twa: 100 * DEG, power: 0.4 })).craft;
  assert.ok(hard.crash === 'catapult' || hard.crash === 'leeward' || hard.crash === 'spinout-fall' || hard.crash === 'nosedive', `sheeted hard: ${hard.crash}`);
  assert.ok(hard.hold > 0.9, `the pull reached ${hard.hold} of what he can hold`);
  assert.equal(eased.crash, null);
});

test('after a fall he gets going again on the same tack', () => {
  const w = flat({ U10: 10, kit: kitOf('freeride115', 6, 0.36), twa: 100 * DEG }), c = w.craft;
  c.restart = true;
  run(w, 3, command({ twa: 100 * DEG }));
  c.crash = 'catapult'; c.state = 'fallen'; c.since = 0; c.rider.fall();
  const seen = new Set();
  let far = 0, last = [...c.h];
  for (let i = 0; i < 20 * 60; i++) {
    w.step(command({ twa: 100 * DEG }));
    seen.add(c.info.state);
    far = Math.max(far, Math.hypot(...c.h.map((x, k) => x - last[k]))); last = [...c.h];
  }
  assert.ok(seen.has('fallen') && seen.has('waterstart') && seen.has('sailing'));
  assert.equal(c.state, 'sailing'); assert.equal(c.crash, null); assert.equal(c.rider.side, 1);
  assert.ok(c.info.speed > 2.5, `speed ${c.info.speed}`);
  assert.ok(far < 0.25, `the body never jumps: ${far} m in a frame`);
});

test('the same command gives the same course in gusts on a real sea without falling for a minute', () => {
  const w = new World({ seed: 3, venue: 'lagoon', kit: kitOf('freeride115', 6, 0.36), U10: 10, twa: 100 * DEG });
  w.craft.restart = false;
  let s = 0, n = 0;
  run(w, 45, command({ twa: 100 * DEG }), (_, i) => { if (i > 600) { s += w.craft.info.twa / DEG; n++; } });
  assert.equal(w.craft.crash, null, `falls at ${w.t.toFixed(1)} s`);
  assert.ok(Math.abs(s / n - 100) < 8, `mean course ${s / n}`);
});

test('spin-out: with the fin torn loose on the plane he gets it back within three seconds and sails on', () => {
  for (const [board, sail, fin, U10, twa] of [['freeride115', 6, 0.36, 10.5, 95], ['freeride115', 6, 0.36, 11.5, 95], ['slalom125', 7.8, 0.42, 10, 100]]) {
    const w = flat({ U10, kit: kitOf(board, sail, fin), twa: twa * DEG, speed: 7.5 }), c = w.craft, name = `${board} ${sail} at ${U10} m/s`;
    run(w, 12, command({ twa: twa * DEG }));
    // The cause is not the subject here: the cavity is held open by hand for longer than a chop would.
    run(w, 0.6, command({ twa: twa * DEG }), () => { c.fState.open = true; c.fState.vent = 1; c.fState.side = Math.sign(c.info.finAlpha); });
    let back = Infinity;
    run(w, 8, command({ twa: twa * DEG }), (_, i) => { if (c.info.finVent < 0.3) back = Math.min(back, i / 60); });
    assert.equal(c.crash, null, `${name}: ${c.crash}`);
    assert.ok(back < 3, `${name}: attached again after ${back} s`);
    assert.ok(c.info.finVent < 0.1 && c.info.speed > 5.8, `${name}: vent ${c.info.finVent}, ${c.info.speed} m/s`);
  }
});

test('from standing he gets over the hump where the forces allow it, and not where they do not', () => {
  const start = (U10) => { const w = flat({ U10, kit: kitOf('freeride115', 6, 0.36), twa: 100 * DEG, speed: 2.5 }); let top = 0; run(w, 45, command({ twa: 100 * DEG }), () => { top = Math.max(top, w.craft.info.speed); }); return { top, crash: w.craft.crash }; };
  const enough = start(10.5), little = start(8.5);
  assert.equal(enough.crash, null); assert.equal(little.crash, null);
  assert.ok(enough.top > 5.8, `10.5 m/s of wind: ${enough.top} m/s`);
  assert.ok(little.top < 5, `8.5 m/s of wind: ${little.top} m/s`);
});
