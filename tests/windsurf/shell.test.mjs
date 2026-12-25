// Page logic without a page: modes, input mapping, HUD figures, camera, loop pacing, storage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEG, KNOT, TAU, rng, wrapPi } from '../../game/sim/math.js';
import { SpeedMeter, Rounding, planSlalom, ghostAt, JumpTimer, RideMeter, createMode, swellSlope, HEAT, LESSON, MODE_LIST } from '../../game/app/modes.js';
import { InputMapper, KEY_ACTIONS, bindInput, deadzone, thumb } from '../../game/app/input.js';
import * as H from '../../game/app/hud.js';
import { CameraRig, CAMERAS, project } from '../../game/app/camera.js';
import { createStore, cleanSettings, DEFAULTS, QUALITIES } from '../../game/app/store.js';
import { App, FrameClock, QualityGovernor, LEVELS, STEP, easeWords, wrapAudio } from '../../game/app/main.js';
import { venues } from '../../game/sim/venue.js';
import { BOARDS, SAILS } from '../../game/sim/kits.js';
import { mat4 } from '../../game/render/gl.js';

const near = (a, b, tol, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} is not within ${tol} of ${b}`);

// ---- speed windows --------------------------------------------------------------------------
/** Drive a meter with a speed profile; returns the meter and a dense distance record. */
function run(meter, v, T, { turn = () => 0, dt = 1 / 60, wobble = 0 } = {}) {
  let x = 0, y = 0, h = 0.3, s = 0;
  const S = [];
  for (let i = 0; i <= Math.round(T / dt); i++) {
    const t = i * dt, j = wobble * Math.sin(TAU * 2 * t);
    S.push(s); meter.push(t, x - Math.sin(h) * j, y + Math.cos(h) * j);
    const u = v(t + dt / 2); h += turn(t) * dt; x += Math.cos(h) * u * dt; y += Math.sin(h) * u * dt; s += u * dt;
  }
  return { S, dt };
}
/** Reference: every window start, no shortcuts. */
function brute({ S, dt }) {
  let two = 0, five = 0;
  const n2 = Math.round(2 / dt);
  for (let i = n2; i < S.length; i++) two = Math.max(two, (S[i] - S[i - n2]) / 2);
  for (let i = 0, j = 0; i < S.length; i++) {
    if (S[i] < 500) continue;
    while (S[j + 1] <= S[i] - 500) j++;
    const f = (S[i] - 500 - S[j]) / (S[j + 1] - S[j] || 1);
    five = Math.max(five, 500 / ((i - j - f) * dt));
  }
  return { two, five };
}

test('500 m and 2 s windows match hand figures and a brute-force reference', () => {
  const a = new SpeedMeter();
  run(a, (t) => (t >= 100 && t < 112.5 ? 20 : 10), 200); // 250 m at 20 m/s inside a 10 m/s run
  near(a.best500, 500 / 37.5, 0.02, 'half fast 500'); near(a.best2, 20, 1e-6, '2 s');
  const b = new SpeedMeter(); run(b, (t) => (t >= 5 && t < 6 ? 20 : 10), 20);
  near(b.best2, 15, 0.06, 'one second burst'); assert.equal(b.best500, 0, '200 m is not a 500 m run');
  const c = new SpeedMeter(); run(c, () => 10, 49.8); assert.equal(c.best500, 0, '498 m');
  const d = new SpeedMeter(); run(d, () => 10, 50.3); near(d.best500, 10, 1e-6, '503 m');
  for (let seed = 1; seed <= 6; seed++) {
    const r = rng(seed), k = Array.from({ length: 6 }, () => [r() * 4, 0.02 + r() * 0.5, r() * TAU]);
    const v = (t) => Math.max(0, 9 + k.reduce((s, [A, w, p]) => s + A * Math.sin(w * t + p) / 2, 0));
    const m = new SpeedMeter(), ref = brute(run(m, v, 180, { turn: (t) => 0.2 * Math.sin(t / 7) }));
    near(m.best2, ref.two, 0.01, `2 s seed ${seed}`); near(m.best500, ref.five, 0.01, `500 m seed ${seed}`);
    assert.ok(m.best2 <= ref.two + 1e-9 && m.best500 <= ref.five + 1e-3, 'a chord never overstates the speed');
  }
});
test('yaw wobble, a stop, a restart and the ring buffer do not create speed', () => {
  const m = new SpeedMeter(); run(m, () => 10, 120, { wobble: 0.03 });
  near(m.best500, 10, 0.02, '3 cm wobble at 2 Hz');
  const n = new SpeedMeter(); run(n, () => 8, 30); const before = n.best2;
  n.push(31, 5000, 5000); n.push(31.2, 5001.6, 5000);           // teleport
  assert.equal(n.best2, before); assert.equal(n.now2, 0); near(n.total, 1.6, 1e-9, 'track restarts');
  const o = new SpeedMeter({ minutes: 2 }); run(o, (t) => (t < 100 ? 3 : 7), 400); // wraps three times
  near(o.now2, 7, 1e-6, 'after wrap'); near(o.now500, 7, 1e-6, 'after wrap'); near(o.best500, 7, 1e-6);
  const p = new SpeedMeter({ minutes: 1 }); run(p, () => 2, 300); assert.equal(p.now500, 0, '500 m needs 250 s, the buffer holds 60 s');
});

// ---- slalom ---------------------------------------------------------------------------------
const mark = { x: 100, y: 50, ox: 1, oy: 0, dx: 0, dy: -1 };   // outward east, downwind south
const walk = (r, pts) => { const out = []; for (let i = 1; i < pts.length; i++) for (let k = 1; k <= 50; k++) { const e = r.update(pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k / 50, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k / 50); if (e) out.push(e); } return out; };
test('a mark is rounded only from the correct side, and a wrong loop has to be unwound', () => {
  const go = (pts) => walk(new Rounding(mark, ...pts[0]), pts);
  assert.deepEqual(go([[60, 60], [105, 55], [105, 45], [60, 30]]), ['rounded']);
  assert.deepEqual(go([[60, 60], [95, 55], [95, 45], [60, 30]]), ['wrong'], 'inside');
  assert.deepEqual(go([[60, 60], [95, 55], [95, 45], [95, 55], [105, 55], [105, 45]]), ['wrong', 'rounded'], 'went back the same way');
  assert.deepEqual(go([[60, 60], [95, 55], [95, 45], [105, 45], [105, 55], [95, 55], [95, 45]]), ['wrong', 'wrong'], 'looped the wrong way');
  assert.deepEqual(go([[60, 60], [95, 55], [95, 45], [105, 45], [105, 55], [105, 45]]), ['wrong'], 'the outer pass only undoes the wrong loop');
  assert.deepEqual(go([[60, 60], [105, 55], [105, 51]]), [], 'not past it yet');
});

/** Point boat that sails to waypoints at a fixed speed and turn rate. */
function sailCourse(mode, plan, points, { speed = 10, id = 0, dt = STEP } = {}) {
  let x = points[0][0], y = points[0][1], h = Math.atan2(points[1][1] - y, points[1][0] - x), t = 0, i = 1;
  const said = [];
  while (i < points.length && t < 400) {
    const [px, py] = points[i];
    if (Math.hypot(px - x, py - y) < 4) { i++; continue; }
    h = wrapPi(h + Math.max(-2 * dt, Math.min(2 * dt, wrapPi(Math.atan2(py - y, px - x) - h))));
    x += Math.cos(h) * speed * dt; y += Math.sin(h) * speed * dt; t += dt;
    mode.update({ t, x, y, speed, course: h, heading: h, side: 1, power: 1, info: { state: 'sailing' } }, dt);
    said.push(...mode.drain());
  }
  return { t, said };
}
const roundAll = (plan, off = 8, wrongAt = -1) => plan.marks.flatMap((m, i) => {
  const o = i === wrongAt ? -off : off, d = [m.dx, m.dy];
  return [[m.x + m.ox * o - d[0] * 6, m.y + m.oy * o - d[1] * 6], [m.x + m.ox * o + d[0] * 6, m.y + m.oy * o + d[1] * 6]];
});
test('slalom layout is a set of broad reaches for every wind and tack, and can be finished only by rounding', () => {
  for (let k = 0; k < 12; k++) for (const side of [1, -1]) {
    const dirTo = k * 30 * DEG + 0.1, plan = planSlalom({ x: 40, y: -70, dirTo, side });
    assert.equal(plan.side, side); assert.equal(plan.marks.length + plan.start.length, 6);
    let p = { x: (plan.start[0].x + plan.start[1].x) / 2, y: (plan.start[0].y + plan.start[1].y) / 2 };
    plan.marks.forEach((m, i) => {
      const course = Math.atan2(m.y - p.y, m.x - p.x), twa = Math.PI - Math.abs(wrapPi(course - dirTo));
      if (i) near(twa / DEG, 110, 1, `leg ${i} true wind angle`);
      // Turning downwind at the mark: a turn to starboard keeps it to starboard.
      const turn = wrapPi(dirTo - course);
      assert.equal(m.leave, turn < 0 ? 'starboard' : 'port', `mark ${i} at wind ${k}, side ${side}`);
      p = m;
    });
    const saved = {}, ctx = { venue: 'bay', windKn: 18, dirTo, side, x: 40, y: -70, plan, best: (q) => saved[q] ?? null, save: (q, v) => { saved[q] = v; } };
    const mode = createMode('slalom', ctx), pts = [[40, -70], ...roundAll(plan)];
    const { t } = sailCourse(mode, plan, pts);
    assert.ok(mode.done, `finished, wind ${k} side ${side}`); assert.equal(mode.splits.length, 4);
    near(mode.time, t - 2.5, 1.2, 'clock starts at the line'); near(mode.time, plan.length / 10, 8, 'time against course length');
    const bad = createMode('slalom', { ...ctx, best: () => null, save: () => assert.fail('no record') });
    const { said } = sailCourse(bad, plan, [[40, -70], ...roundAll(plan, 8, 1)]);
    assert.ok(!bad.done); assert.equal(bad.next, 1); assert.ok(said.some((e) => e.key === 'wrong' && e.text.includes(plan.marks[1].leave)));
  }
});
test('after a pass on the wrong side the messages lead to a way that counts', () => {
  const m = createMode('slalom', { venue: 'bay', dirTo: 0, side: 1, x: 0, y: 0 }), b = m.plan.marks[0];
  let t = 0, x = 0, y = 0;
  const go = (out, down) => { // a straight line to a place given outward and downwind of buoy 1
    const X = b.x + b.ox * out + b.dx * down, Y = b.y + b.oy * out + b.dy * down;
    for (let i = 1; i <= 60; i++) m.update({ t: (t += STEP), x: x + (X - x) * i / 60, y: y + (Y - y) * i / 60, speed: 5, course: 0, heading: 0, side: 1, power: 1, info: { state: 'sailing' } }, STEP);
    x = X; y = Y; return m.drain().map((e) => e.text).join(' ');
  };
  go(-60, -40); go(-8, -8);
  assert.match(go(-8, 8), new RegExp(`Wrong side of buoy 1\\. Go back up the way you came, then leave it to ${b.leave}`));
  go(8, 8); assert.equal(go(8, -8), '', 'up on the outside');
  for (let i = 0; i < 2; i++) { assert.match(go(8, 8), new RegExp(`^Not counted: .*between buoy 1 and the course, then leave it to ${b.leave}`)); assert.equal(m.next, 0); go(8, -8); }
  go(8, 8); go(-8, 8); go(-8, -8); go(8, -8);           // what the message says
  assert.match(go(8, 8), /Buoy 1 rounded/); assert.equal(m.next, 1);
});
test('slalom stores its best, races the ghost on the same course only, and keeps a slower run out', () => {
  const saved = new Map(), ctx = { venue: 'bay', windKn: 18, dirTo: 0.2, side: 1, x: 0, y: 0, best: (k) => saved.get(k) ?? null, save: (k, v) => saved.set(k, JSON.parse(JSON.stringify(v))) };
  const go = (speed, extra = {}) => { const m = createMode('slalom', { ...ctx, ...extra }), ghost = m.view.ghost; sailCourse(m, m.plan, [[0, 0], ...roundAll(m.plan)], { speed }); return { m, ghost }; };
  const a = go(8); assert.equal(a.ghost, null); assert.equal(a.m.view.result.title, 'New best run'); assert.equal(a.m.view.result.delta, null);
  const slow = go(7); assert.ok(slow.ghost.length > 100); assert.ok(slow.m.view.result.delta > 0); assert.equal([...saved.values()][0].time, a.m.time);
  const fast = go(10); assert.ok(fast.m.view.result.delta < 0); assert.equal([...saved.values()][0].time, fast.m.time);
  assert.equal(go(8, { x: 30 }).ghost, null, 'another course has no ghost');
  assert.ok(JSON.stringify(saved.get('slalom.bay.18')).length < 60000, 'fits in storage');
  const track = [...saved.values()][0].track, end = track[track.length - 1];
  assert.equal(ghostAt(track, end.t + 1), null); assert.equal(ghostAt(track, -1), null); assert.equal(ghostAt([], 0), null);
  const g = ghostAt([{ t: 0, x: 0, y: 0, h: 3.1 }, { t: 1, x: 4, y: 2, h: -3.1 }], 0.25);
  near(g.x, 1, 1e-12); near(g.y, 0.5, 1e-12); near(Math.abs(g.heading), 3.1 + 0.25 * (TAU - 6.2), 1e-9, 'heading takes the short way');
});
test('every venue gives a slalom in deep enough water inside its limits', () => {
  for (const v of Object.values(venues)) {
    const p = planSlalom({ ...v.spawn, dirTo: v.defaultWind.dirTo, depth: v.depth, contains: v.contains });
    assert.ok(p.ok, `${v.id}: ${p.minDepth.toFixed(2)} m`); assert.ok(p.width >= 85, `${v.id} width ${p.width}`);
    for (const m of [...p.marks, ...p.start]) assert.ok(v.depth(m.x, m.y) >= 1.2 && v.contains(m.x, m.y));
  }
  const land = planSlalom({ x: 0, y: 0, dirTo: 0, depth: () => 0.5 }); assert.equal(land.ok, false); assert.equal(land.marks.length, 4);
});
test('the clock restarts on a second start and ignores a crossing beside the line or backwards', () => {
  const ctx = { venue: 'bay', dirTo: 0, side: 1, x: 0, y: 0 }, m = createMode('slalom', ctx); // first leg heads south
  const s = (t, x, y) => m.update({ t, x, y, speed: 5, course: 0, heading: 0, side: 1, power: 1, info: {} }, STEP);
  s(0, 40, -10); s(1, 40, -30); assert.equal(m.next, -1, 'outside the pins');
  s(2, 0, -30); s(3, 0, -10); assert.equal(m.next, -1, 'backwards');
  s(4, 0, -20); s(5, 0, -30); assert.equal(m.next, 0); near(m.t0, 4.5, 1e-9);
  s(6, 0, -10); s(7, 0, -30); near(m.t0, 6.75, 1e-9, 'restarted'); 
});

// ---- jumps and waves ------------------------------------------------------------------------
test('airtime merges short water contacts and wave scoring needs a landing', () => {
  const j = new JumpTimer(), got = [];
  const air = (t) => (t > 1 && t < 1.5) || (t > 1.55 && t < 2.2) || (t > 3 && t < 3.1);
  for (let i = 0; i < 300; i++) { const a = j.update(air(i * STEP), i * STEP); if (a) got.push(a); }
  assert.equal(got.length, 2); near(got[0], 1.2, 2 * STEP); near(got[1], 0.1, 2 * STEP);
  const play = (fall) => {
    const m = createMode('wave', { venue: 'reef', best: () => null, save: () => {} });
    for (let i = 0; i < 400; i++) { const t = i * STEP, up = t > 1 && t < 2.5; m.update({ t, x: 8 * t, y: 0, speed: 8, course: 0, heading: 0, slope: 0, info: { airborne: up, state: up ? 'airborne' : fall && t > 2.8 ? 'fallen' : 'sailing' } }, STEP); }
    return m;
  };
  near(play(false).score, 150, 3); assert.equal(play(true).score, 0); assert.ok(play(true).events.some((e) => /not landed/.test(e.text)));
});
test('a wave ride counts distance on the front face and its turns, and flat water counts nothing', () => {
  const ride = (slope, course, T = 12, along = 6) => { const r = new RideMeter(), out = []; for (let i = 0; i < T * 60 + 200; i++) { const t = i * STEP, x = r.update({ speed: 8, along, course: course(t), slope: t < T ? slope : 0, info: { state: 'sailing' } }, STEP); if (x) out.push(x); } return out; };
  const [a] = ride(-0.12, () => 0); near(a.dist, 96, 1.5); assert.equal(a.turns, 0);
  const [b] = ride(-0.12, (t) => 0.7 * Math.sin(t * TAU / 4)); assert.equal(b.turns, 6, 'three periods of 80 degrees');
  const [c] = ride(-0.12, (t) => 0.3 * Math.sin(t * TAU / 4)); assert.equal(c.turns, 0, '34 degree swings');
  assert.equal(ride(0.12, () => 0).length, 0, 'the back of the wave'); assert.equal(ride(-0.03, () => 0).length, 0);
  assert.equal(ride(-0.12, () => 0, 12, -7).length, 0, 'sailing out over the wave');
  // Slope sign: swell moving east, height falling to the east = front face.
  const sea = { elevation: (x) => Math.sin(0.06 * x) };
  assert.ok(swellSlope(sea, 0.75 * TAU / 0.06, 0, 0, 0) ** 2 < 1e-6); assert.ok(swellSlope(sea, 0.5 * TAU / 0.06, 0, 0, 0) < -0.05); assert.ok(swellSlope(sea, 0.5 * TAU / 0.06, 0, 0, Math.PI) > 0.05);
});
test('a wave session ends after its heat and saves only a better score', () => {
  const saves = [], m = createMode('wave', { venue: 'reef', best: () => ({ score: 5 }), save: (k, v) => saves.push([k, v.score]) });
  for (let i = 0; i <= (HEAT + 1) * 20; i++) { const t = 7 + i / 20; m.update({ t, x: 0, y: 0, speed: 0, course: 0, slope: 0, info: { state: 'sailing' } }, 0.05); }
  assert.ok(m.done); assert.equal(m.view.result.points, 0); assert.equal(m.view.result.record, 5); assert.equal(saves.length, 0);
});

test('the ride or landing still open when the wave session ends counts, a fall does not', () => {
  const go = (what) => {
    const saves = [], m = createMode('wave', { venue: 'reef', best: () => null, save: (k, v) => saves.push(v.score) });
    for (let i = 0; i < (HEAT + 1) * 60 && !m.done; i++) {
      const t = i * STEP, ride = what === 'ride' && t > HEAT - 30, up = what !== 'ride' && t > HEAT - 2.5 && t < HEAT - 0.5, fell = what === 'fall' && t > HEAT - 0.2;
      m.update({ t, x: 8 * t, y: 0, speed: 8, along: 6, course: ride ? 0.7 * Math.sin(t * TAU / 4) : 0, heading: 0, slope: ride ? -0.12 : 0, info: { airborne: up, state: fell ? 'fallen' : up ? 'airborne' : 'sailing' } }, STEP);
    }
    const rows = Object.fromEntries(m.view.result.rows); return { m, saves, rows, points: m.view.result.points };
  };
  const r = go('ride'); near(r.points, 240 + 20 * r.rows.Turns, 2, 'metres and turns'); assert.ok(r.rows.Turns >= 14); assert.equal(r.rows['Waves ridden'], '1'); assert.deepEqual(r.saves, [r.points]);
  assert.equal(r.m.view.main, `${r.points} points`); assert.equal(r.m.view.sub, '0:00 left');
  const j = go('jump'); near(j.points, 200, 3); assert.equal(j.rows['Jumps landed'], '1');
  const f = go('fall'); assert.equal(f.points, 0); assert.equal(f.rows['Jumps landed'], '0'); assert.deepEqual(f.saves, []);
});

// ---- lesson ---------------------------------------------------------------------------------
test('the lesson advances only on the condition of each step', () => {
  const saved = [], m = createMode('lesson', { save: (k) => saved.push(k) });
  const base = { x: 0, y: 0, course: 0, heading: 0, power: 1, side: 1, speed: 0, info: { state: 'sailing', twa: 90 * DEG, planing: false } };
  let t = 0;
  const hold = (T, o = {}, info = {}) => { for (let i = 0; i < T * 60; i++) m.update({ ...base, ...o, t: (t += STEP), info: { ...base.info, ...info } }, STEP); return m.i; };
  assert.equal(hold(20), 0); assert.match(m.view.sub, /pump/i, 'a stuck player gets a hint');
  assert.equal(hold(3, { speed: 4 }, { state: 'fallen' }), 0); assert.equal(hold(2.2, { speed: 4 }), 1);
  assert.equal(hold(5, { speed: 4 }), 1, 'the sail was never opened'); hold(1, { speed: 4, power: 0.1 }); assert.equal(m.i, 1); assert.equal(hold(0.8, { speed: 4 }), 2);
  assert.equal(hold(2, { speed: 7 }, { planing: true }), 2); assert.equal(hold(1.2, { speed: 7 }, { planing: true }), 3);
  assert.equal(hold(3, { speed: 5 }), 3); assert.equal(hold(3, { speed: 0.5 }, { twa: 50 * DEG }), 3, 'stopped head to wind'); assert.equal(hold(2.2, { speed: 5 }, { twa: 55 * DEG }), 4);
  assert.equal(hold(2.2, { speed: 6 }, { twa: 125 * DEG }), 5);
  assert.equal(hold(2, { speed: 6 }, { twa: 150 * DEG }), 5); hold(2, { speed: 5, side: -1 }, { twa: 120 * DEG });
  assert.ok(m.done); assert.deepEqual(saved, ['lesson']); assert.equal(LESSON.length, 6);
  for (const st of LESSON) for (const k of [{ ease: 'a', left: 'l', right: 'r', gybe: 'g', pump: 'p', steer: 's' }]) { assert.ok(st.text(k, {}).length < 130); assert.ok(st.hint(k, base).length > 10); }
});
test('with expert controls the words name what opens the sail there, and doing it passes the step', () => {
  const S = { x: 0, y: 0, course: 0, heading: 0, side: 1, speed: 4, info: { state: 'sailing', twa: 90 * DEG, planing: false } };
  for (const [device, expert, open] of [['keys', false, /down arrow/], ['pad', false, /right trigger/], ['touch', false, /slide/], ['keys', true, /^S$/], ['pad', true, /let the right trigger go/], ['touch', true, /slide down/]]) {
    assert.match(easeWords(device, expert), open);
    const m = createMode('lesson', {}); m.device = device; m.expert = expert; m.i = 1;
    let t = 0; const hold = (T, power) => { for (let i = 0; i < T * 60; i++) m.update({ ...S, power, t: (t += STEP) }, STEP); };
    hold(0.1, 0.85); const text = m.view.sub; hold(15, 0.85); const hint = m.view.sub; m.since = 0;
    if (expert) for (const line of [text, hint]) { assert.match(line, { keys: /Hold S .*hold W/, pad: /Let the right trigger go, then pull/, touch: /Slide down, then slide up/ }[device]); assert.doesNotMatch(line, /arrow|let go\b/); }
    else assert.match(text, /^Hold the /);
    hold(1, 0.1); if (expert) assert.doesNotMatch(m.view.sub, /let go\./, 'the sheet stays where it is left'); else assert.match(m.view.sub, /Now let go/);
    hold(0.8, 1); assert.equal(m.i, 2);
    m.i = 4; m.entered = false; m.since = 0; hold(15, 1); assert.match(m.view.sub, expert ? { keys: /hold S\.$/, pad: /let the right trigger go\.$/, touch: /slide down\.$/ }[device] : /use the /);
  }
  // The words are true: these keys do open the sail in expert mode.
  const keys = new InputMapper({ expert: true }); keys.key('ArrowDown', true); keys.poll(1); keys.key('ArrowDown', false); assert.equal(keys.command.override.sheet, 0.85);
  keys.key('KeyS', true); keys.poll(1); keys.key('KeyS', false); assert.equal(keys.command.override.sheet, 0); keys.key('KeyW', true); keys.poll(1); assert.equal(keys.command.override.sheet, 1);
  const p = new InputMapper({ expert: true }); p.pad = pad(); p.pad.buttons[7] = { value: 1, pressed: true }; p.poll(1); assert.equal(p.command.override.sheet, 1); p.pad.buttons[7] = { value: 0, pressed: false }; p.poll(1); assert.equal(p.command.override.sheet, 0);
});
test('every listed mode can be created and survives a step', () => {
  for (const { id } of MODE_LIST) { const m = createMode(id, { venue: 'bay', dirTo: 0, side: 1, x: 0, y: 0 }); assert.equal(m.id, id); m.update({ t: 0, x: 0, y: 0, speed: 0, course: 0, heading: 0, side: 1, power: 1, slope: 0, info: { state: 'sailing', twa: 1 } }, STEP); assert.ok(Array.isArray(m.view.buoys)); }
});

// ---- input ----------------------------------------------------------------------------------
const pad = (o = {}) => ({ axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ value: 0, pressed: false })), ...o });
test('keyboard: left is a turn to port, keys ramp, opposite keys cancel, the sail springs back', () => {
  const m = new InputMapper(), c = m.command;
  m.key('ArrowLeft', true); m.poll(0.1); assert.ok(c.steer > 0.2 && c.steer < 0.4); m.poll(1); assert.equal(c.steer, 1);
  m.key('KeyD', true); m.poll(1); assert.equal(c.steer, 0); m.key('ArrowLeft', false); m.poll(1); assert.equal(c.steer, -1);
  m.key('KeyD', false); m.poll(0.09); near(c.steer, -0.5, 1e-9); m.poll(1); assert.equal(c.steer, 0);
  assert.equal(c.power, 1); m.key('ArrowDown', true); m.poll(0.225); near(c.power, 0.5, 1e-9); m.poll(1); assert.equal(c.power, 0);
  m.key('ArrowDown', false); m.poll(5); assert.equal(c.power, 1);
  m.key('KeyQ', true); m.poll(1); assert.equal(c.weight, -1); m.key('KeyE', true); m.key('KeyQ', false); m.poll(1); assert.equal(c.weight, 1);
  m.key('Space', true); m.poll(0.01); assert.ok(c.pump && c.jump); m.releaseAll(); m.poll(1); assert.ok(!c.pump && c.weight === 0);
  assert.equal(c.override, null); assert.equal(m.key('KeyZ', true), false);
});
test('gybe and tack stay set until a step has run, and key repeat does not press again', () => {
  const m = new InputMapper();
  m.key('KeyG', true); m.poll(0.004); m.poll(0.004); assert.equal(m.command.gybe, true); m.stepped(); assert.equal(m.command.gybe, false);
  m.key('KeyG', true, true); assert.equal(m.command.gybe, false); m.key('KeyT', true); assert.equal(m.command.tack, true);
  m.key('KeyC', true); m.key('KeyC', true, true); m.key('Escape', true); assert.deepEqual(m.take(), ['camera', 'pause']); assert.deepEqual(m.take(), []);
  m.neutral(); assert.equal(m.command.tack, false);
});
test('gamepad and touch are analogue, inside the ranges of the command, and buttons fire once', () => {
  const m = new InputMapper(), c = m.command, p = pad({ axes: [-0.56, -1, 0, 0] }); m.pad = p;
  m.poll(STEP); near(c.steer, 0.5, 1e-9, 'stick left turns to port'); assert.equal(c.weight, 1, 'stick up is weight forward'); assert.equal(m.device, 'pad');
  p.axes[0] = 0.05; p.axes[1] = 0; p.buttons[7] = { value: 1, pressed: true }; p.buttons[1] = { value: 1, pressed: true }; m.poll(1);
  assert.equal(c.steer, 0); assert.equal(c.power, 0); assert.equal(c.gybe, true); m.stepped(); m.poll(STEP); assert.equal(c.gybe, false, 'held button');
  p.buttons[7] = { value: 0, pressed: false }; m.poll(2); assert.equal(c.power, 1);
  m.pad = null; Object.assign(m.touch, thumb(28, 0)); m.poll(STEP); near(c.steer, -0.5, 1e-9, 'thumb right turns to starboard');
  assert.equal(thumb(500, 0).steer, 1); assert.equal(thumb(0, 20).weight, 0); assert.ok(thumb(0, 60).weight < 0, 'thumb down is weight aft');
  m.touch.power = 0.3; m.poll(STEP); assert.equal(c.power, 0.3);
  assert.equal(deadzone(1), 1); assert.equal(deadzone(-1), -1); assert.equal(deadzone(0.1), 0);
});
test('expert mode drives raw controls and leaves sheet and rake where they are', () => {
  const m = new InputMapper({ expert: true }), c = m.command;
  m.key('KeyA', true); m.poll(1); assert.equal(c.steer, 0); assert.equal(c.override.edge, 1, 'left loads the port rail');
  m.key('KeyA', false); m.key('KeyS', true); m.poll(0.3); m.key('KeyS', false); m.poll(3); near(c.override.sheet, 0.35, 1e-9); assert.equal(c.override.edge, 0);
  m.key('ArrowDown', true); m.poll(0.4); m.key('ArrowDown', false); m.poll(3); near(c.override.rake, 0.5, 1e-9, 'arrow down rakes the rig aft');
  m.expert = false; m.poll(STEP); assert.equal(c.override, null);
  for (const [k, lo, hi] of [['rake', -1, 1], ['edge', -1, 1], ['sheet', 0, 1], ['weight', -1, 1]]) assert.ok(m.override[k] >= lo && m.override[k] <= hi);
});
test('random key mashing never leaves the command ranges', () => {
  const r = rng(5), codes = Object.keys(KEY_ACTIONS);
  for (const expert of [false, true]) {
    const m = new InputMapper({ expert });
    for (let i = 0; i < 4000; i++) {
      m.key(codes[Math.floor(r() * codes.length)], r() < 0.5); if (r() < 0.01) m.pad = m.pad ? null : pad({ axes: [r() * 2 - 1, r() * 2 - 1, 0, r() * 2 - 1] });
      const c = m.poll(r() * 0.1), all = [c.steer, c.weight, c.override?.rake ?? 0, c.override?.edge ?? 0, c.override?.weight ?? 0];
      assert.ok(all.every((v) => v >= -1 && v <= 1) && c.power >= 0 && c.power <= 1 && (c.override?.sheet ?? 0) >= 0 && (c.override?.sheet ?? 0) <= 1);
    }
  }
});

// ---- HUD ------------------------------------------------------------------------------------
test('figures: units, rounding and missing values', () => {
  assert.equal(H.fmtSpeed(10 * KNOT), '10.0'); assert.equal(H.fmtSpeed(10, 'kmh'), '36.0'); assert.equal(H.fmtSpeed(NaN), '–'); assert.equal(H.fmtSpeed(-0.01), '0.0');
  assert.equal(H.fmtBest(0), '–'); assert.equal(H.fmtTime(7.424), '7.42'); assert.equal(H.fmtTime(59.996), '1:00.00'); assert.equal(H.fmtTime(67.4), '1:07.40'); assert.equal(H.fmtTime(-3), '−3.00'); assert.equal(H.fmtTime(65, 0), '1:05');
  assert.equal(H.fmtDelta(-1.234), '−1.23'); assert.equal(H.fmtDelta(0.5), '+0.50'); assert.equal(H.fmtDist(143), '145 m'); assert.equal(H.fmtDist(1240), '1.2 km'); assert.equal(H.fmtDeg(91.6 * DEG), '92°');
});
test('dial: starboard is clockwise, and apparent wind moves forward with speed', () => {
  near(H.dialAngle(-90 * DEG, 0), 90, 1e-9, 'wind from starboard'); near(H.dialAngle(90 * DEG, 0), -90, 1e-9); near(H.dialAngle(170 * DEG, -170 * DEG), 20, 1e-9);
  const still = H.apparent(8, 0, 0, 0); near(still.aws, 8, 1e-12); near(Math.abs(wrapPi(still.from - Math.PI)), 0, 1e-12);
  const reach = H.apparent(8, 0, 8, 90 * DEG); near(reach.aws, 8 * Math.SQRT2, 1e-9); near(Math.abs(wrapPi(reach.from - 90 * DEG)) / DEG, 45, 1e-9, 'beam wind at wind speed comes from 45 degrees');
});
test('gauges change word at their limits and never leave the bar', () => {
  const s = (d, l) => H.sailState(d * DEG, l).word;
  assert.equal(s(2), 'Luffing'); assert.equal(s(12), 'Pulling'); assert.equal(s(-12), 'Pulling'); assert.equal(s(25), 'Stalled'); assert.equal(s(12, 0.9), 'Luffing'); assert.equal(H.sailState(3).pos, 1);
  assert.equal(H.holdState(0.5).tone, 'good'); assert.equal(H.holdState(0.9).tone, 'warn'); assert.equal(H.holdState(1).tone, 'bad'); assert.equal(H.holdState(9).pos, 1); assert.equal(H.holdState(undefined).word, '0%');
  assert.equal(H.finState(3 * DEG, 0).word, 'Grips'); assert.equal(H.finState(-11 * DEG, 0).word, 'Near limit'); assert.equal(H.finState(5 * DEG, 0.3).word, 'Air on it'); assert.equal(H.finState(5 * DEG, 1).word, 'Let go'); assert.equal(H.finState(0, true).word, 'Let go');
});
test('coach speaks once per event and rests', () => {
  const c = new H.Coach(), base = { state: 'sailing', twa: 90 * DEG, speed: 8, planing: true, finVent: 0, holdFraction: 0.6, crash: null, airborne: false };
  let t = 0; const all = [];
  const go = (T, o = {}) => { const n = all.length; for (let i = 0; i < T * 60; i++) all.push(...c.update({ ...base, ...o, t: (t += STEP) }, STEP, {})); return all.slice(n); };
  assert.equal(go(5).length, 0);
  assert.deepEqual(go(1, { finVent: 1 }).map((e) => e.key), ['fin']); go(0.5); assert.equal(go(1, { finVent: 1 }).length, 0, 'rests');
  assert.deepEqual(go(0.3, { holdFraction: 1.2 }), []); go(1); const o = go(30, { holdFraction: 1.2 }); assert.ok(o.length >= 2 && o.length <= 4 && o.every((e) => e.key === 'over'));
  assert.deepEqual(go(1, { airborne: true }), []); assert.match(go(0.2)[0].text, /^1\.0 s in the air/);
  for (const k of ['catapult', 'windward', 'leeward', 'nosedive', 'spinout-fall', 'other']) { go(2); assert.equal(go(1, { crash: k, state: 'fallen' }).filter((e) => e.key === 'crash').length, 1, k); }
});

// ---- camera ---------------------------------------------------------------------------------
const craftAt = (t, o = {}) => {
  const v = o.v ?? 10, h = o.h ?? 0.4, x = Math.cos(h) * v * t, y = Math.sin(h) * v * t, z = o.z?.(t) ?? 0, s = o.side ?? 1;
  return { t, info: { t, heading: h, course: h - 0.05, speed: v, airborne: false }, pose: { board: { p: [x, y, z], q: [1, 0, 0, 0] }, sail: { side: s }, rider: { hip: [x + Math.cos(h) + s * Math.sin(h) * 0.9, y + Math.sin(h) - s * Math.cos(h) * 0.9, z + 0.8], feet: [[x + Math.cos(h) * 0.5, y + Math.sin(h) * 0.5, z + 0.1], [x + Math.cos(h), y + Math.sin(h), z + 0.1]] } } };
};
test('no camera goes under the water, shows a tilted horizon or loses the craft in steep waves', () => {
  const sea = { venue: { depth: () => 10 }, elevation: (x, y, t) => 1.6 * Math.sin(0.12 * x + 0.05 * y - 1.1 * t) + 0.3 * Math.sin(1.1 * x - 3 * t) };
  for (const { id } of CAMERAS) for (const aspect of [16 / 9, 0.5]) {
    const rig = new CameraRig({ mode: id }); rig.aspect = aspect; rig.swellDir = 0.4;
    for (let i = 0; i < 1800; i++) {
      const craft = craftAt(i * STEP, { z: (t) => sea.elevation(Math.cos(0.4) * 10 * t, Math.sin(0.4) * 10 * t, t), side: i > 900 ? -1 : 1 });
      rig.update({ craft, sea }, STEP);
      const p = rig.pos, clear = p[2] - sea.elevation(p[0], p[1], craft.t);
      assert.ok(p.every(Number.isFinite) && clear > 0.1, `${id} ${i}: ${clear.toFixed(2)} m above the water`);
      assert.deepEqual(rig.up, [0, 0, 1]);
      if (id !== 'board') { const o = project(rig, craft.pose.rider.hip, 100 * aspect, 100); assert.ok(o && o.x > 5 * aspect && o.x < 95 * aspect && o.y > 5 && o.y < 95, `${id} aspect ${aspect}: rider at ${JSON.stringify(o)}`); }
    }
  }
});
test('camera motion does not depend on the frame rate and drops most of the heave', () => {
  const sea = { venue: null, elevation: () => -5 }, z = (t) => 0.3 * Math.sin(TAU * 1.2 * t); // 1.2 Hz chop
  const go = (dt) => { const r = new CameraRig(); const Z = []; for (let t = 0; t < 10; t += dt) { r.update({ craft: craftAt(t, { z }), sea }, dt); if (t > 5) Z.push(r.pos[2]); } return Z; };
  const a = go(1 / 60), b = go(1 / 30), amp = (Z) => (Math.max(...Z) - Math.min(...Z)) / 0.6;
  assert.ok(amp(a) < 0.27, `heave passed through ${amp(a).toFixed(2)}`); near(amp(a), amp(b), 0.03);
  const calm = new CameraRig({ calm: true }), wild = new CameraRig();
  for (let i = 0; i < 200; i++) for (const r of [calm, wild]) { const c = craftAt(i * STEP, { v: 16 }); c.info.airborne = i > 100 && i < 150; r.update({ craft: c, sea }, STEP); }
  near(calm.fov / DEG, 54, 1e-9, 'no speed zoom when calm'); assert.ok(wild.fov > calm.fov); assert.equal(calm.kick, 0);
});
test('HUD projection agrees with the renderer matrices', () => {
  const cam = { pos: [3, -2, 4], target: [10, 5, 1], up: [0, 0, 1], fov: 0.9 }, w = 800, h = 450;
  const vp = mat4.mul(mat4.perspective(cam.fov, w / h, 0.1, 1000), mat4.look([7, 7, -3]));
  for (const p of [[10, 5, 1], [12, 3, 2], [8, 9, 0]]) {
    const r = p.map((c, i) => c - cam.pos[i]), q = [0, 1, 3].map((k) => vp[k] * r[0] + vp[4 + k] * r[1] + vp[8 + k] * r[2] + vp[12 + k]), o = project(cam, p, w, h);
    near(o.x, (q[0] / q[2] + 1) * w / 2, 0.01); near(o.y, (1 - q[1] / q[2]) * h / 2, 0.01);
  }
  assert.equal(project(cam, [-5, -10, 5], w, h), null);
});

// ---- loop, quality, storage -----------------------------------------------------------------
test('frame clock: steady at 60 Hz with jitter, exact on average, bounded after a stall', () => {
  const r = rng(3);
  // Frame times are tied to the display, so jitter sits on the time stamp and does not add up.
  const go = (hz, jitter, T = 60) => { const c = new FrameClock(), n = []; let last = 0; for (let k = 1; k <= T * hz; k++) { const t = k / hz + (r() - 0.5) * jitter; n.push(c.tick(t - last)); last = t; } return n; };
  const sixty = go(60, 0.006); assert.ok(sixty.filter((n) => n !== 1).length <= 4, `${sixty.filter((n) => n !== 1).length} uneven frames of ${sixty.length}`);
  for (const hz of [30, 59.94, 72, 90, 120, 144, 240]) { const n = go(hz, 0.001), sum = n.reduce((a, b) => a + b, 0); near(sum, 3600, 8, `${hz} Hz`); }
  assert.ok(go(144, 0).every((n) => n <= 1)); assert.ok(go(30, 0.002).filter((n) => n !== 2).length <= 2);
  const c = new FrameClock(); assert.equal(c.tick(3), 4); assert.ok(c.tick(STEP) <= 2); assert.ok(c.dropped > 170); assert.equal(c.tick(0.25), 4, 'a quarter second is the longest frame the page passes on');
});
test('quality steps down only for sustained slow frames, and stays where lowering helped', () => {
  const g = new QualityGovernor(LEVELS), feed = (ms, n) => { let k = 0; for (let i = 0; i < n; i++) k += g.frame(ms) ? 1 : 0; return k; };
  assert.equal(feed(16.7, 5000), 0); assert.equal(feed(40, 90) + feed(16.7, 90) + feed(40, 90), 0, 'one slow window');
  for (let i = 0; i < 1000; i++) assert.equal(g.frame(i % 20 ? 16 : 300), false, 'hitches are not a slow picture');
  assert.equal(feed(40, 269), 1, 'two full windows, whatever the phase'); assert.equal(g.level.quality, 'medium');
  const slow = new QualityGovernor(LEVELS), steps = []; // a machine that gains a little with every level and never gets fast
  for (let i = 0; i < 5000; i++) if (slow.frame(90 - 12 * slow.i)) steps.push(slow.i);
  assert.deepEqual(steps, [1, 2, 3, 4, 5]);
});
test('quality comes back when the lowest level draws no faster: the display is slow, not the drawing', () => {
  for (const start of [0, 1, 2]) {
    const g = new QualityGovernor(LEVELS, start), seen = []; let t = 0;
    for (let i = 0; i < 20000; i++) { t += 1 / 30; if (g.frame(1000 / 30)) seen.push([g.i, t]); }
    assert.deepEqual(seen.map((s) => s[0]), [...LEVELS.keys()].slice(start + 1).concat(start)); assert.ok(seen.at(-1)[1] < 40, `back after ${seen.at(-1)[1]} s`);
  }
  // Lowering helped first; a cap that comes later goes back to the level that was fast enough.
  const g = new QualityGovernor(LEVELS); for (let i = 0; i < 2000 && g.i < 2; i++) g.frame(40);
  for (let i = 0; i < 500; i++) g.frame(16.7);
  for (let i = 0; i < 5000; i++) g.frame(1000 / 30);
  assert.equal(g.i, 2); g.reset(); let n = 0; for (let i = 0; i < 200; i++) n += g.frame(40); assert.equal(n, 1, 'choosing Automatic again measures again');
});
test('one very long frame is a sleeping tab, a row of them is a slow picture', () => {
  const g = new QualityGovernor(LEVELS); let n = 0;
  for (let i = 0; i < 600; i++) assert.equal(g.frame(i % 60 ? 16.7 : 30000), false);
  while (n < 100 && !g.frame(1100)) n++;
  assert.ok(n < 12, `${n} frames of 1.1 s before the first step`);
});
test('storage survives refusal, garbage and hostile values', () => {
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  const s = createStore(broken); assert.deepEqual(s.settings(), { ...DEFAULTS }); assert.equal(s.saveBest('a', { time: 3 }), false); assert.deepEqual(s.best('a'), { time: 3 }, 'kept for this visit');
  const map = new Map([['windsurf.v1.settings', '{oops']]), ok = createStore({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) });
  assert.deepEqual(ok.settings(), { ...DEFAULTS }); ok.saveSettings({ ...DEFAULTS, windKn: 25, unit: 'kmh' }); assert.equal(ok.settings().windKn, 25); assert.equal(ok.settings().unit, 'kmh');
  const c = cleanSettings({ windKn: 900, sail: 'big', board: '../../etc', unit: 'furlong', expert: 'yes', rider: NaN, extra: 1, calm: null });
  assert.equal(c.windKn, 35); assert.equal(c.sail, null); assert.equal(c.board, DEFAULTS.board); assert.equal(c.unit, 'kn'); assert.equal(c.expert, false); assert.equal(c.rider, 80); assert.ok(!('extra' in c));
  assert.equal(createStore(null).best('x'), null);
});
test('stored names that this version does not have fall back, whatever they are', () => {
  const known = { mode: MODE_LIST.map((m) => m.id), venue: Object.keys(venues), board: Object.keys(BOARDS), quality: QUALITIES };
  for (const bad of ['lake', 'toString', 'constructor', 'hasOwnProperty']) {
    const c = cleanSettings({ mode: bad, venue: bad, board: bad, quality: bad, windKn: 22 }, known);
    assert.deepEqual([c.mode, c.venue, c.board, c.quality, c.windKn], [DEFAULTS.mode, DEFAULTS.venue, null, 'auto', 22], bad);
  }
  assert.equal(cleanSettings({ mode: 'wave', venue: 'lake' }, known).venue, 'reef', 'a wave session needs waves');
  known.time = ['noon', 'sunset']; known.sail = SAILS.map((o) => o.area); // or the setup screen shows an empty field
  assert.equal(cleanSettings({ time: 'night' }, known).time, DEFAULTS.time); for (const sail of [3, 4.23, 12]) assert.equal(cleanSettings({ sail }, { sail: [4, 5] }).sail, null);
  const good = { mode: 'slalom', venue: 'reef', board: Object.keys(BOARDS)[0], quality: 'low', time: 'sunset', sail: SAILS[1].area }, c = cleanSettings(good, known);
  for (const k of Object.keys(good)) assert.equal(c[k], good[k]);
  assert.ok(known.venue.includes(DEFAULTS.venue) && known.mode.includes(DEFAULTS.mode));
});

// ---- the page's own rules, on stand-in elements ---------------------------------------------
const HTML = readFileSync(new URL('../../game/index.html', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../../game/style.css', import.meta.url), 'utf8');
class El extends EventTarget {
  constructor(id, page) { super(); this.id = id; this.page = page; this.hidden = false; this.dataset = {}; this.on = new Set(); this.style = { setProperty() {} }; this.classList = { add: (c) => this.on.add(c), remove: (c) => this.on.delete(c), toggle() {} }; }
  focus() { this.page.active = this.id; } blur() {} append() {} setPointerCapture() {} setAttribute() {}
  querySelector(q) { return new El(`${this.id} ${q}`, this.page); }
  contains(o) { return o === this; } closest(q) { return q === '[data-act]' && this.dataset.act ? this : null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 }; }
}
/** Runs fn with a stand-in document and window, and puts the old globals back. */
function withPage(fn) {
  const page = { els: {}, active: null }, doc = new EventTarget(), win = new EventTarget(), old = {};
  Object.assign(doc, { getElementById: (id) => page.els[id] ??= new El(id, page), body: new El('body', page), elementFromPoint: () => page.under, hidden: false });
  const put = { document: doc, window: win, addEventListener: win.addEventListener.bind(win) };
  for (const k of Object.keys(put)) { old[k] = globalThis[k]; globalThis[k] = put[k]; }
  try { return fn(page, doc); } finally { for (const k of Object.keys(put)) if (old[k] === undefined) delete globalThis[k]; else globalThis[k] = old[k]; }
}
const event = (type, o = {}) => { const e = new Event(type, { cancelable: true }); for (const [k, value] of Object.entries(o)) Object.defineProperty(e, k, { value }); return e; };
/** An App without its loading: only what show() and bind() touch. */
const bareApp = (o = {}) => Object.assign(Object.create(App.prototype), { screen: 'play', views: {}, settings: { ...DEFAULTS, touch: true }, mapper: new InputMapper(), clock: new FrameClock(), hud: { say() {} }, motion: new EventTarget(), fillResult() {}, form() {} }, o);

test('gybe and tack answer the press itself, so a second finger can give them', () => withPage((page, doc) => {
  const m = new InputMapper(), el = Object.fromEntries(['stick', 'sheet', 'pump', 'gybe', 'tack'].map((k) => [k, doc.getElementById(k)]));
  bindInput(m, el, { isPlaying: () => true });
  const send = (k, type, id, o = {}) => el[k].dispatchEvent(event(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 1, clientX: 50, clientY: 50, ...o }));
  send('stick', 'pointerdown', 1); send('stick', 'pointermove', 1, { clientX: 90 }); m.poll(STEP);
  for (const a of ['gybe', 'tack']) {
    send(a, 'pointerdown', 2); assert.equal(m.command[a], true, a); assert.ok(el[a].on.has('on'), 'shows that it is pressed');
    m.stepped(); send(a, 'pointerup', 2); el[a].dispatchEvent(event('click')); assert.equal(m.command[a], false, 'once per press'); assert.ok(!el[a].on.has('on'));
  }
  m.poll(STEP); near(m.command.steer, -40 / 56, 1e-9, 'the thumb still steers');
  // Enter on the button, or a screen reader, sends a click that no press came before.
  for (const a of ['gybe', 'tack']) { el[a].dispatchEvent(event('click', { detail: 1 })); assert.equal(m.command[a], false); el[a].dispatchEvent(event('click', { detail: 0 })); assert.equal(m.command[a], true, `${a} by Enter`); m.stepped(); }
  for (const a of ['gybe', 'tack']) assert.doesNotMatch(HTML.match(new RegExp(`<button[^>]*id="t-${a}"[^>]*>`))[0], /data-act/, 'a click would press it a second time');
}));
test('the bar answers a second finger too, and never twice', () => withPage((page, doc) => {
  const app = bareApp(), done = [], b = new El('b', page); b.dataset.act = 'pause'; app.act = (a) => done.push(a); app.bind();
  const send = (type, o) => doc.dispatchEvent(event(type, { target: b, pointerType: 'touch', clientX: 1, clientY: 1, timeStamp: 1000, ...o }));
  page.under = b; send('pointerup', { isPrimary: true }); assert.deepEqual(done, [], 'the first finger makes a click of its own');
  send('click', {}); assert.deepEqual(done, ['pause']);
  send('pointerup', { isPrimary: false, timeStamp: 2000 }); assert.equal(done.length, 2); send('click', { timeStamp: 2020 }); assert.equal(done.length, 2, 'both sent for one tap');
  const other = new El('o', page); other.dataset.act = 'resume'; send('click', { target: other, timeStamp: 2100 }); assert.equal(done.pop(), 'resume', 'another button right after it');
  send('click', { timeStamp: 2600 }); assert.equal(done.length, 3);
  page.under = new El('sea', page); send('pointerup', { isPrimary: false, timeStamp: 4000 }); assert.equal(done.length, 3, 'slid off the button');
}));
test('Start works on its click, because a sandboxed frame may drop the submit', () => withPage((page) => {
  let runs = 0; const app = bareApp({ screen: 'setup', begin() { runs++; } }); app.bind();
  const e = event('click'); page.els.start.dispatchEvent(e); assert.equal(runs, 1); assert.ok(e.defaultPrevented, 'and no submit follows');
}));
test('the result takes the focus itself, so a held space bar cannot skip it', () => withPage((page) => {
  const app = bareApp(); app.show('result'); page.els.result.scrollTop = 70; app.show('play'); app.show('result');
  assert.equal(page.els.result.scrollTop, 0, 'and opens at its top'); assert.equal(page.active, 'result'); assert.match(HTML, /<section id="result"[^>]*tabindex="-1"/, 'or focus() does nothing'); assert.match(CSS, /#result:focus \{ outline: none \}/);
  app.show('pause'); assert.equal(page.active, 'pause .primary'); app.show('play'); assert.equal(page.active, 'view');
}));
test('buttons pressed on a gamepad in a dialog are not a gybe or tack after it', () => withPage(() => {
  const app = bareApp(), { mapper } = app, p = mapper.pad = pad();
  app.show('pause');
  for (const i of [1, 2]) { p.buttons[i] = { value: 1, pressed: true }; mapper.poll(STEP); p.buttons[i] = { value: 0, pressed: false }; mapper.poll(STEP); }
  app.show('play'); mapper.poll(STEP); assert.equal(mapper.command.gybe, false); assert.equal(mapper.command.tack, false);
  p.buttons[1] = { value: 1, pressed: true }; mapper.poll(STEP); assert.equal(mapper.command.gybe, true, 'and still works in play');
}));

/** What style.css gives an element that matches the listed selectors, in a view of w by h pixels. */
function styles(w, h, names) {
  const out = {}, css = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  let order = 0;
  const holds = (q) => q.split(' and ').every((c) => { const [, k, v] = c.match(/\(([\w-]+): ([\w-]+)\)/); const n = parseFloat(v); return { 'max-width': w <= n, 'min-width': w >= n, 'max-height': h <= n, 'min-height': h >= n, orientation: v === (h >= w ? 'portrait' : 'landscape') }[k] ?? false; });
  const read = (text) => {
    for (let i = 0; ;) {
      const a = text.indexOf('{', i); if (a < 0) return;
      let b = a + 1; for (let deep = 1; deep; b++) deep += text[b] === '{' ? 1 : text[b] === '}' ? -1 : 0;
      const head = text.slice(i, a).trim(), body = text.slice(a + 1, b - 1); i = b; order++;
      if (head.startsWith('@media')) { if (holds(head.slice(7))) read(body); continue; }
      for (const s of head.split(/,\s*/)) if (names.includes(s)) {
        const weight = (s.match(/#/g) ?? []).length * 1e6 + (s.match(/[.[:]/g) ?? []).length * 1e4 + order;
        for (const d of body.split(';')) { const [k, v] = d.split(/:\s*/); if (v && !(out[k.trim()]?.weight > weight)) out[k.trim()] = { v: v.trim(), weight }; }
      }
    }
  };
  read(css);
  return Object.fromEntries(Object.entries(out).map(([k, o]) => [k, o.v]));
}
const px = (v, w) => Function('min', `return ${v.replace(/calc/g, '').replace(/([\d.]+)vw/g, (_, n) => n * w / 100).replace(/px/g, '')}`)(Math.min);
test('in the style sheet the bar lies above the touch zones, and clear of the slider knob', () => {
  assert.equal(styles(844, 390, ['#bar', '.touch #bar'])['flex-direction'], 'row'); // the reader understands the file
  assert.equal(styles(390, 844, ['#bar', '.touch #bar']).top, '236px');
  for (const [w, h] of [[844, 390], [667, 375], [740, 360], [568, 320], [932, 430], [390, 844], [390, 640], [375, 553], [360, 560], [375, 500], [768, 1024], [1024, 600], [1024, 520], [1280, 600], [700, 500]]) {
    const bar = styles(w, h, ['#bar', '.touch #bar']), sheet = styles(w, h, ['#t-sheet', '#touch > *']);
    assert.ok(Number(bar['z-index']) > 0, `${w}x${h}`);
    for (const z of ['#touch', '.touch #touch', '#touch > *', '#t-stick', '#t-sheet', '#t-keys']) assert.equal(styles(w, h, [z])['z-index'], undefined, z);
    if (bar['flex-direction'] === 'row') continue; // along the bottom edge, not over the slider
    const button = parseFloat(styles(w, h, ['#bar button']).height), end = parseFloat(bar.top) + 3 * button + 2 * parseFloat(bar.gap);
    assert.ok(end <= h - parseFloat(sheet.bottom) - parseFloat(sheet.height) + 9, `${w}x${h}: bar ends at ${end}`);
  }
});
test('in the style sheet a message is never a narrow column', () => {
  // Every width at which a rule can change, and the pixel on either side.
  const at = [...CSS.matchAll(/(?:max|min)-width: (\d+)px\)/g)].flatMap((m) => [m[1] - 1, +m[1], +m[1] + 1]), widths = [...new Set([320, 390, 700, 820, 900, 1024, 1280, 1600, ...at])];
  assert.ok(widths.length > 12);
  for (const touch of [false, true]) for (const w of widths) for (const h of [500, 600, 760, 1024]) {
    const m = styles(w, h, touch ? ['#msg', '.touch #msg'] : ['#msg']);
    const wide = m['max-width'] === '100%' ? w - 74 : px(m['max-width'], w); // 100 % is of #col, 8 px from the left and 66 from the right
    assert.ok(wide >= 246, `${w}x${h}${touch ? ' touch' : ''}: ${wide} px`);
  }
});
test('in the style sheet the task is never a strip on a phone held sideways, nor under Tack on a small tablet', () => {
  for (const w of [561, 568, 600, 640, 667, 700, 701, 740, 844]) for (const h of [320, 375, 480]) {
    const c = styles(w, h, ['#col', '.touch #col']), all = w - parseFloat(c.left) - parseFloat(c.right), beside = c['grid-template-columns'].startsWith('226px');
    assert.ok(beside ? all - 232 >= 150 : all >= 190, `${w}x${h}: ${all} px${beside ? ' with the gauges beside it' : ''}`);
    if (beside) continue; // one place for the task and the message, so only one of them shows
    assert.equal(styles(w, h, ['#task'])['grid-area'], styles(w, h, ['#msg', '.touch #msg'])['grid-area']);
    assert.equal(styles(w, h, ['#task:has(+ #msg:not([hidden]))']).display, 'none');
  }
  for (const [w, h] of [[561, 481], [720, 540], [760, 650]]) assert.ok(parseFloat(styles(w, h, ['#col', '.touch #col']).right) >= 92 + 84, `${w}x${h}`);
  assert.equal(styles(375, 553, ['.touch #task:has(+ #msg:not([hidden]))']).display, 'none'); assert.equal(styles(390, 844, ['.touch #task:has(+ #msg:not([hidden]))']).display, undefined);
});
test('a sound module that fails or refuses to play never reaches the game', () => {
  assert.equal(wrapAudio(undefined), null);
  const a = wrapAudio({ createAudio: () => ({ start: () => Promise.reject(new Error('NotAllowed')), update() { throw new Error('x'); } }) });
  const w = console.warn; console.warn = () => {}; a.start(); a.update({}, null, 0); a.mute(true); a.pause(false); a.shot('horn'); a.volume(0.5); console.warn = w;
});

test('the balance help is on unless switched off, and its switch says that it is not physics', () => {
  assert.equal(DEFAULTS.balance, true); assert.equal(cleanSettings({ balance: false }).balance, false); assert.equal(cleanSettings({ balance: 'no' }).balance, true);
  const page = readFileSync(new URL('../../game/index.html', import.meta.url), 'utf8'), main = readFileSync(new URL('../../game/app/main.js', import.meta.url), 'utf8');
  assert.match(page, /id="f-balance"[^\n]*not real physics/); assert.match(main, /aid: s\.balance \? 1 : 0/); assert.match(main, /own = s\.balance \? '' : '\.unaided'/);
});
