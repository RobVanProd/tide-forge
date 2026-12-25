// The drawn rider, sail and spray, checked without a browser: bones keep their length, joints stay in
// a human range, contacts are met or missed honestly, nothing jumps in time, nothing flows back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEG, clamp, lerp, rng, cross, dot, norm, qrot, qrotInv, fromAttitude } from '../../game/sim/math.js';
import { makeKit } from '../../game/sim/kits.js';
import { FlatSea } from '../../game/sim/sea.js';
import { makeSkeleton, twoBone, bodyOut, goalOut, solveBody, boneMatrices, deckAt, makeBoomLoop, fromColumns, slerp, RiderMotion, LEFT, RIGHT } from '../../game/render/riderPose.js';
import { SailMesh } from '../../game/render/sailMesh.js';
import { SprayPool, KIND, makeAtlas } from '../../game/render/spray.js';

const baked = (n) => JSON.parse(readFileSync(new URL(`../../game/assets/baked/${n}.json`, import.meta.url)));
const RIDER = baked('rider'), BOOM = baked('boom_190'), TABLES = Object.fromEntries(['wave85', 'freeride115', 'slalom125', 'rsx'].map((n) => [n, baked(n)]));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]), sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const angle = (a, b) => Math.acos(clamp(dot(a, b) / Math.hypot(...a) / Math.hypot(...b), -1, 1)) / DEG;
const sk = makeSkeleton(RIDER.skeleton), I = sk.index;

/** Pose of the contract from a few angles (degrees) and lengths: rider `lean` out, `legs` long, grips at `grip` of the boom. */
class Mock {
  constructor(id = 'freeride115', sail = 7, rider = 80) {
    this.kit = makeKit({ board: TABLES[id], sail, rider });
    this.pose = { board: { p: [0, 0, 0], q: [1, 0, 0, 0] }, rig: { q: [1, 0, 0, 0], foot: [0, 0, 0] }, sail: {}, rider: { hip: [0, 0, 0], feet: [[0, 0, 0], [0, 0, 0]], hands: [[0, 0, 0], [0, 0, 0]] } };
    this.info = {}; this.motion = new RiderMotion(RIDER.skeleton, this.kit); this.mesh = new SailMesh(this.kit.sail);
    this.loop = makeBoomLoop(BOOM.armCentreline, 0.95 * this.kit.sail.boom); this.deck = deckAt(this.kit.table, this.kit.mast.x, 0, {});
  }
  set(a) {
    const { pose, info, kit } = this, B = pose.board, side = a.side ?? 1, ws = -side, yaw = (a.yaw ?? 40) * DEG, at = (v) => { const o = qrot([0, 0, 0], B.q, v); return [o[0] + B.p[0], o[1] + B.p[1], o[2] + B.p[2]]; };
    B.p = a.p ?? [1000, -2000, 0.1]; fromAttitude(B.q, yaw, (a.trim ?? 3) * DEG, (a.heel ?? 0) * DEG);
    const foot = pose.rig.foot = at([kit.mast.x, 0, kit.mast.z]), st = a.stance ?? 1, S = kit.straps, m = kit.mast.x, c = Math.cos(yaw), n = Math.sin(yaw);
    pose.rider.feet = [S.front, S.rear].map((s, i) => at([lerp(m - 0.18 - 0.55 * i, s[0], st), ws * lerp(0.06, s[1], st), 0.12]));
    const [F0, F1] = pose.rider.feet, lean = (a.lean ?? 45) * DEG, mid = F0.map((x, i) => 0.5 * (x + F1[i])), hipAt = (L) => [mid[0] - n * ws * L * Math.sin(lean), mid[1] + c * ws * L * Math.sin(lean), mid[2] + L * Math.cos(lean)];
    // The simulated rider's hips stay within the length of his legs (legMax in rider.js); so do these.
    const R = kit.rider, most = Math.hypot(R.hip, 0.5 * Math.max(R.stance, S.front[0] - S.rear[0])) + 0.03;
    let L = a.legs ?? 0.98, h = a.hip ? at(a.hip) : hipAt(L); while (!a.hip && Math.max(dist(h, F0), dist(h, F1)) > most) h = hipAt(L -= 0.005);
    pose.rider.hip = h;
    const rk = -Math.tan((a.rake ?? 12) * DEG); // simulated: 15 to 24 degrees hooked in, 0 to 5 standing in light wind
    const rig = (ml) => { // mast raked aft and leaned to windward, boom off the centreline
      const M = norm([0, 0, 0], [c * rk - n * ws * Math.tan(ml), n * rk + c * ws * Math.tan(ml), 1]), aft = [-c, -n, 0], d = dot(aft, M);
      for (let i = 0; i < 3; i++) aft[i] -= d * M[i]; norm(aft, aft);
      const o = cross([0, 0, 0], M, aft), s = (a.sheet ?? 14) * DEG, X = [0, 1, 2].map((i) => Math.cos(s) * aft[i] - side * Math.sin(s) * o[i]);
      fromColumns(pose.rig.q, X, cross([0, 0, 0], M, X), M);
      return (i) => { const g = qrot([0, 0, 0], pose.rig.q, [Math.max(0.05, (a.grip ?? 0.3) * kit.sail.boom + [0.28, -0.28, 0][i]), side * 0.2, kit.sail.boomHeight]); return [g[0] + foot[0], g[1] + foot[1], g[2] + foot[2]]; };
    };
    let hand = rig((a.mast ?? -10) * DEG);
    // Without a mast angle: lean the rig over until the grip is `reach` from the hips, or as near as it comes.
    // 0.57 m is the median of the simulated rider in his harness, on all four boards.
    if (a.mast === undefined) for (let ml = -10, d = dist(hand(2), h); ml < 60 && d > (a.reach ?? 0.57); ml += 0.5) { const next = rig(ml * DEG), e = dist(next(2), h); if (e > d) { rig((ml - 0.5) * DEG); break; } hand = next; d = e; }
    pose.rider.hands = [hand(1), hand(0)];
    pose.sail = { side, camber: -side * kit.sail.camber, twist: -side * 10 * DEG, luffing: a.luffing ?? 0, sheet: (a.sheet ?? 14) * DEG };
    pose.rider.state = a.state === 'fallen' || a.state === 'waterstart' ? a.state : 'sailing';
    Object.assign(info, { state: a.state ?? 'sailing', speed: a.speed ?? 9, heading: yaw, course: yaw, boomTension: a.tension ?? 350, hooked: a.hooked ?? true, strapped: st > 0.98 ? 1 : 0, airborne: false, aws: 11, yawRate: 0 });
    return this;
  }
  draw(dt = 1 / 60, water = 0) {
    const { pose, info } = this; this.mesh.update({ ...pose.sail, aws: info.aws, dt });
    this.foot = qrot([0, 0, 0], pose.board.q, [this.kit.mast.x, 0, this.deck.z + 0.06]); this.boom = this.mesh.mastAt(this.kit.sail.boomHeight, [0, 0, 0]);
    return this.motion.update(this, { foot: this.foot, q: pose.rig.q, boom: this.boom, loop: this.loop, sail: this.mesh }, dt, water);
  }
  settle(a, n = 90) { this.set(a); for (let i = 0; i < n; i++) this.draw(); return this.motion.body; }
}
const POSES = {
  // Standing with the feet together the hip point is 1.03 m up; a stance of 0.6 m and bent knees leave 0.94.
  hike: { lean: 50, legs: 0.94 }, power: { lean: 62, legs: 0.96, tension: 520 }, plane: { lean: 32, legs: 0.94, sheet: 18 },
  light: { stance: 0, lean: 5, rake: 4, sheet: 30, hooked: false, tension: 90, speed: 2.5, reach: 0.62 }, crouch: { stance: 0, lean: 15, rake: 4, legs: 0.78, reach: 0.8, sheet: 35, hooked: false, tension: 260 },
};

/** Lengths, directions, finiteness and ranges that hold for every posture whatever the goal. */
function sound(body, where, S = sk) {
  for (const q of body.q) { assert.ok(q.every(Number.isFinite), where); assert.ok(Math.abs(Math.hypot(...q) - 1) < 1e-9, where); }
  for (const p of body.p) assert.ok(p.every(Number.isFinite), where);
  for (const limb of [...S.arms, ...S.legs]) {
    const { up, lo, end, l1, l2 } = limb, a = body.p[up], b = body.p[lo], c = body.p[end];
    assert.ok(Math.abs(dist(a, b) - l1) < 1e-9 && Math.abs(dist(b, c) - l2) < 1e-9, `${where}: a limb changed length by ${dist(a, b) - l1}, ${dist(b, c) - l2}`);
    // The drawn bone points where its child is.
    for (const [k, from, to] of [[up, a, b], [lo, b, c]]) assert.ok(angle(qrot([0, 0, 0], body.q[k], S.bones[k].dir), sub(to, from)) < 0.01, `${where}: bone off its axis`);
    const flex = angle(sub(b, a), sub(c, b)); assert.ok(flex > 0.5 && flex < 153, `${where}: elbow or knee at ${flex.toFixed(1)} degrees`);
  }
  // Knees bend forward, elbows backward, seen from the part they hang on. Hyperextension would flip the sign.
  for (let i = 0; i < 2; i++) for (const [L, sign] of [[S.legs[i], 1], [S.arms[i], -1]]) {
    const hinge = cross([0, 0, 0], sub(body.p[L.lo], body.p[L.up]), sub(body.p[L.end], body.p[L.lo])), bent = qrotInv([0, 0, 0], body.q[L.up], hinge);
    assert.ok(sign * bent[1] > 0, `${where}: joint ${L.lo} bends the wrong way`);
  }
  for (const [name, limit] of [['footL', 1.7], ['lowerArmL', 2.25], ['lowerArmR', 2.25]]) assert.ok(Math.abs(body.twist[2 * I[name] + 1]) <= limit, `${where}: ${name} wrung by ${body.twist[2 * I[name] + 1]}`);
}

test('two bones reach a target, or end straight and short of it', () => {
  const r = rng(1), J = [0, 0, 0], H = [0, 0, 0], T = [0, 0, 0], v = () => [2 * r() - 1, 2 * r() - 1, 2 * r() - 1];
  for (let n = 0; n < 4000; n++) {
    const a = v(), b = v(), pole = v(), l1 = 0.2 + 0.4 * r(), l2 = 0.2 + 0.4 * r(), miss = twoBone(a, b, l1, l2, pole, J, H, T), d = dist(a, b);
    assert.ok(Math.abs(dist(a, J) - l1) < 1e-9 && Math.abs(dist(J, T) - l2) < 1e-9);
    assert.ok(Math.abs(Math.abs(miss) - dist(T, b)) < 1e-9, 'the shortfall is the distance left');
    if (d < 0.999 * (l1 + l2) && d > Math.max(l1, l2)) assert.ok(Math.abs(miss) < 1e-9);
    if (miss > 0) assert.ok(d > 0.999 * (l1 + l2));
    const e = norm([0, 0, 0], sub(b, a)), side = sub(J, a); assert.ok(dot(side, pole) - dot(side, e) * dot(e, pole) > -1e-9, 'the joint bends toward the pole');
  }
  for (const b of [[0, 0, 0], [0, 0, 1e-9], [0, 0, 1e6]]) { twoBone([0, 0, 0], b, 0.4, 0.4, [0, 0, 1], J, H, T); assert.ok([...J, ...H, ...T].every(Number.isFinite)); }
});

test('thrown goals: bones keep their length and joints their range', () => {
  const r = rng(7), u = (s) => (2 * r() - 1) * s;
  let worst = 0;
  for (let n = 0; n < 3000; n++) {
    const g = goalOut(), b = bodyOut(); g.hip = [u(1), u(1), 1 + u(0.6)]; g.trunk = norm([0, 0, 0], [u(0.8), u(0.8), 0.6 + r()]); const a = u(3.14); g.face = [Math.cos(a), Math.sin(a), 0]; g.look = norm([0, 0, 0], [u(1), u(1), u(0.6)]); g.pull = r(); g.turn = u(0.4);
    for (let i = 0; i < 2; i++) { const s = i ? -1 : 1; g.feet[i].p = [u(0.6), u(0.6), 0]; const t = a + u(1); g.feet[i].toe = [Math.cos(t), Math.sin(t), 0]; g.feet[i].on = r() < 0.3 ? r() : 1; g.hands[i].p = [g.hip[0] + Math.cos(a) * (0.2 + r() * 0.5) - Math.sin(a) * s * 0.25, g.hip[1] + Math.sin(a) * (0.2 + r() * 0.5) + Math.cos(a) * s * 0.25, g.hip[2] + r() * 0.8]; g.hands[i].axis = norm([0, 0, 0], [-Math.sin(a) * -1 + u(0.5), -Math.cos(a) + u(0.5), u(0.3)]); }
    solveBody(sk, g, b);
    for (const q of b.q) assert.ok(q.every(Number.isFinite) && Math.abs(Math.hypot(...q) - 1) < 1e-9);
    for (const L of [...sk.arms, ...sk.legs]) worst = Math.max(worst, Math.abs(dist(b.p[L.up], b.p[L.lo]) - L.l1), Math.abs(dist(b.p[L.lo], b.p[L.end]) - L.l2));
    for (let i = 0; i < 2; i++) { const L = sk.legs[i], ankleGap = dist(b.p[L.up], b.p[L.end]); assert.ok(ankleGap <= sk.legReach + 1e-9); }
  }
  assert.ok(worst < 1e-9, `length error ${worst}`);
});

test('mirrored goals give the mirrored posture', () => {
  const r = rng(3), u = (s) => (2 * r() - 1) * s, M = (v) => [v[0], -v[1], v[2]];
  for (let n = 0; n < 300; n++) {
    const g = goalOut(), m = goalOut(), a = bodyOut(), b = bodyOut();
    g.hip = [u(0.2), u(0.5), 0.9 + u(0.1)]; g.trunk = norm([0, 0, 0], [u(0.4), u(0.4), 1]); const f = 1 + u(0.4); g.face = [Math.cos(f), Math.sin(f), 0]; g.look = norm([0, 0, 0], [1, u(0.5), u(0.3)]); g.pull = r(); g.turn = u(0.4);
    for (let i = 0; i < 2; i++) { const s = i ? -1 : 1, t = f + u(0.5); g.feet[i].p = [s * -0.3, u(0.1), 0]; g.feet[i].toe = [Math.cos(t), Math.sin(t), 0]; g.hands[i].p = [g.hip[0] - 0.28 * s, g.hip[1] + 0.5, 1.45]; g.hands[i].axis = [1, u(0.3), u(0.2)]; }
    m.hip = M(g.hip); m.trunk = M(g.trunk); m.face = M(g.face); m.look = M(g.look); m.pull = g.pull; m.turn = -g.turn;
    for (let i = 0; i < 2; i++) { const o = 1 - i; m.feet[i] = { ...g.feet[o], p: M(g.feet[o].p), toe: M(g.feet[o].toe), up: [0, 0, 1] }; const x = g.hands[o].axis; m.hands[i] = { ...g.hands[o], p: M(g.hands[o].p), axis: M(x) }; }
    solveBody(sk, g, a); solveBody(sk, m, b);
    for (const { name } of sk.bones) { const twin = name.endsWith('L') && I[name.slice(0, -1) + 'R'] !== undefined ? name.slice(0, -1) + 'R' : name.endsWith('R') && I[name.slice(0, -1) + 'L'] !== undefined ? name.slice(0, -1) + 'L' : name; assert.ok(dist(M(a.p[I[name]]), b.p[I[twin]]) < 1e-6, `${name}: ${dist(M(a.p[I[name]]), b.p[I[twin]])}`); }
  }
});

test('sailing postures: feet and hands are where they should be, the back is straight, the head is up', () => {
  for (const id of Object.keys(TABLES)) for (const side of [1, -1]) for (const [name, a] of Object.entries(POSES)) {
    const k = new Mock(id, id === 'wave85' ? 4.7 : id === 'rsx' ? 9.5 : 7), b = k.settle({ ...a, side }), where = `${id} ${name} ${side}`, S = k.motion.sk; sound(b, where, S);
    assert.ok(Math.max(...b.missFoot.map(Math.abs)) < 0.01, `${where}: a foot is ${b.missFoot} m short`);
    assert.ok(Math.max(...b.missHand.map(Math.abs)) < (name === 'light' ? 0.05 : 0.015), `${where}: a hand is ${b.missHand} m short`);
    const want = sub(k.pose.rider.hip, k.pose.board.p); assert.ok(dist(want, b.hip) < 0.10, `${where}: hips ${dist(want, b.hip).toFixed(3)} m from the simulated point`);
    // The front hand and foot are the right ones with the sail to port; no crossed arms or legs.
    const fwd = qrot([0, 0, 0], k.pose.board.q, [1, 0, 0]), front = side > 0 ? 'R' : 'L', rear = side > 0 ? 'L' : 'R';
    for (const part of ['foot', 'hand', 'lowerLeg', 'upperArm']) assert.ok(dot(sub(b.p[I[part + front]], b.p[I[part + rear]]), fwd) > 0.05, `${where}: ${part} crossed`);
    // The tube runs through the middle of the fist.
    for (let n = 0; n < 2; n++) {
      const A = S.arms[n], c = qrot([0, 0, 0], b.q[A.end], sub(A.center, S.bones[A.end].head)), grip = b.p[A.end].map((x, i) => x + S.scale * c[i]), v = qrotInv([0, 0, 0], k.pose.rig.q, sub(grip, k.foot)); v[0] -= k.boom[0]; v[1] -= k.boom[1]; v[2] -= k.boom[2];
      let near = 9; for (let s = 0.02; s < k.loop.last; s += 0.01) { const p = k.loop.point(side * s, [0, 0, 0], [0, 0, 0]); near = Math.min(near, Math.hypot(p[0] - v[0], p[1] - v[1], v[2])); }
      assert.ok(near < (name === 'light' ? 0.055 : 0.02), `${where}: fist ${near.toFixed(3)} m off the tube`);
    }
    // Soles on the deck, flat or on the ball of the foot; in the straps when planing.
    for (let n = 0; n < 2; n++) { const L = S.legs[n], s = qrot([0, 0, 0], b.q[L.end], sub(L.ball, S.bones[L.end].head)), p = qrotInv([0, 0, 0], k.pose.board.q, b.p[L.end].map((x, i) => x + S.scale * s[i])), d = deckAt(k.kit.table, p[0], p[1], {}); assert.ok(p[2] - d.z > -0.03 && p[2] - d.z < 0.045, `${where}: ball of the foot ${(p[2] - d.z).toFixed(3)} m off the deck`); }
    const up = qrot([0, 0, 0], b.q[I.head], [0, 0, 1]), back = angle(qrot([0, 0, 0], b.q[I.pelvis], [0, 0, 1]), qrot([0, 0, 0], b.q[I.chest], [0, 0, 1]));
    assert.ok(back < 50, `${where}: back bent ${back.toFixed(0)}`); assert.ok(up[2] > 0.6, `${where}: head lies over`);
    assert.ok(dot(qrot([0, 0, 0], b.q[I.head], [1, 0, 0]), fwd) > 0.5, `${where}: eyes not ahead`);
    const heel = (n) => qrotInv([0, 0, 0], k.pose.board.q, b.p[S.legs[n].end]); if (name === 'hike') assert.ok(heel(LEFT)[1] * side < 0 && heel(RIGHT)[1] * side < 0, `${where}: feet on the wrong side`);
  }
});

test('grips ahead or astern of his hips: he turns to them and holds on', () => {
  for (const side of [1, -1]) for (const [x, y] of [[0.25, 0.28], [0.65, 0.1], [1.05, 0.1], [1.05, 0.28]]) {
    const k = new Mock(), b = k.settle({ ...POSES.light, side, mast: 4, hip: [x, -side * y, 1.0] }), g = k.motion.goal; sound(b, `hips at ${x}`, k.motion.sk);
    assert.ok(g.hands.every((h) => h.on === 1), `hips at ${x}, side ${side}: a hand let go`); assert.ok(Math.max(...b.missHand) < 0.05, `hips at ${x}: hand ${b.missHand} m short`);
  }
});

test('hiked out he hangs: long arms, body in line with the legs, chest up', () => {
  const b = new Mock().settle({ lean: 55, tension: 450 }), arm = (n) => dist(b.p[I['upperArm' + n]], b.p[I['hand' + n]]) / (sk.arms[0].l1 + sk.arms[0].l2) ;
  assert.ok(arm('L') > 0.75 && arm('R') > 0.65, `arms ${arm('L').toFixed(2)} ${arm('R').toFixed(2)}`);
  const legs = b.hip.map((x, i) => x - 0.5 * (b.p[I.footL][i] + b.p[I.footR][i])), a = angle(legs, b.trunk); assert.ok(a < 40, `folded by ${a.toFixed(0)} degrees`);
  assert.ok(angle(b.trunk, [0, 0, 1]) < angle(legs, [0, 0, 1]), 'the chest is higher than the line of the legs');
});

test('out of reach: the limb is straight, the miss is reported, the feet stay', () => {
  const g = goalOut(), b = bodyOut(); g.hip = [0, 0, 0.95]; g.feet[0].p = [0, 0.2, 0]; g.feet[1].p = [0, -0.2, 0]; g.hands[0].p = [2.5, 0.3, 1.4]; g.hands[1].p = [2.5, -0.3, 1.4]; g.hands[0].axis = [0, -1, 0]; g.hands[1].axis = [0, 1, 0]; g.pull = 1;
  solveBody(sk, g, b);
  for (let i = 0; i < 2; i++) { assert.ok(b.missHand[i] > 0.5, `${b.missHand}`); const A = sk.arms[i]; assert.ok(dist(b.p[A.up], b.p[A.end]) > 0.995 * (A.l1 + A.l2)); }
});

/** A gybe: clew forward, flip, new side; feet out of the straps and back in. A tack. A fall, swimming and a water start. */
const s01 = (t, a, b) => { const x = clamp((t - a) / (b - a), 0, 1); return x * x * (3 - 2 * x); };
const SCRIPTS = {
  gybe: (t) => { const flip = 13 + 334 * s01(t, 1.3, 2.5), side = flip < 180 ? 1 : -1, mid = s01(t, 0.3, 1.1) * (1 - s01(t, 2.3, 3.4)); return { side, sheet: side > 0 ? flip : 360 - flip, yaw: 40 + 75 * s01(t, 0.5, 3.2), lean: 32 * (1 - s01(t, 0.2, 1.4)) + 30 * s01(t, 2.4, 3.6), legs: 0.98 - 0.2 * mid, stance: 1 - s01(t, 0.4, 0.8) + s01(t, 2.8, 3.2), mast: 14 - 14 * mid, heel: -8 * mid, hooked: t < 0.2 || t > 3.6, tension: 380 - 320 * mid, state: t > 0.3 && t < 3 ? 'gybing' : 'sailing' }; },
  tack: (t) => { const side = t < 1.5 ? 1 : -1, a = Math.PI * s01(t, 0.9, 2.1); return { side, sheet: 12 * Math.abs(1 - 2 * s01(t, 1.2, 1.8)), yaw: 40 + 90 * s01(t, 0.4, 2.4), hip: [0.45 + 1.15 * Math.sin(a), -0.55 * Math.cos(a), 1.05], stance: 0, mast: 0, hooked: false, tension: 60, speed: 2, state: t > 0.4 && t < 2.6 ? 'tacking' : 'sailing' }; },
  fall: (t) => { const f = s01(t, 0.1, 0.9), up = s01(t, 3.6, 5.2), s = f * (1 - s01(t, 3.2, 5)); return { hip: [0.75 * s + 0.35 * (1 - s), -(0.62 + 0.45 * f * (1 - up)), 0.75 * (1 - f) + f * (up - 0.18)], sheet: 14 + 10 * s, mast: 25 + 45 * f * (1 - s01(t, 3, 4.8)), hooked: t < 0.2, tension: 300 * (1 - s), speed: 9 * (1 - f), stance: 1 - s01(t, 0.05, 0.4), state: t > 0.15 && t < 2.6 ? 'fallen' : t >= 2.6 && t < 5.2 ? 'waterstart' : 'sailing' }; },
};
const play = (script, rate, T = 6.5, see) => { const k = new Mock(); k.settle(SCRIPTS[script](0)); let b; for (let i = 1; i <= T * rate; i++) { k.set(SCRIPTS[script](i / rate)); b = k.draw(1 / rate); see?.(b, i / rate, k); } return b; };

test('a gybe, a tack, a fall and a water start run without a jump or a bad joint', () => {
  // Fastest joint against the hips. A jump would grow with the frame rate; a movement does not.
  const LIMIT = { gybe: 8, tack: 8, fall: 9 };
  for (const name of Object.keys(SCRIPTS)) {
    const top = [60, 240].map((rate) => { let last = null, v = 0, who = ''; play(name, rate, 6.5, (b, t, k) => { if (rate === 60) sound(b, `${name} at ${t.toFixed(2)} s`, k.motion.sk); const now = b.p.map((p) => sub(p, b.hip)); if (last) now.forEach((p, i) => { const s = dist(p, last[i]) * rate; if (s > v) { v = s; who = `${sk.bones[i].name} at ${t.toFixed(2)} s`; } }); last = now; }); return [v, who]; });
    for (const [v, who] of top) assert.ok(v < LIMIT[name], `${name}: ${who} moves at ${v.toFixed(1)} m/s; 60 Hz ${top[0]}, 240 Hz ${top[1]}`);
  }
});

test('after a gybe the other hand and foot are in front, and the end does not depend on the frame rate', () => {
  const a = play('gybe', 60), P = a.p.map((p) => [...p]), b = play('gybe', 25), c = play('gybe', 144);
  for (const o of [b, c]) o.p.forEach((p, i) => assert.ok(dist(p, P[i]) < 0.03, `${sk.bones[i].name} differs by ${dist(p, P[i]).toFixed(3)} m`));
  const yaw = 115 * DEG, x = (n) => P[I[n]][0] * Math.cos(yaw) + P[I[n]][1] * Math.sin(yaw); assert.ok(x('handL') > x('handR') + 0.2 && x('footL') > x('footR') + 0.2);
});

test('lets go in the water, treads it, and takes hold again', () => {
  let free = false, held = false; const k0 = {};
  play('fall', 60, 6.5, (b, t, k) => { k0.k = k; const g = k.motion.goal; if (t > 1.6 && t < 2.5) { free = g.hands.every((h) => h.on === 0) && g.feet.every((f) => f.on === 0); assert.ok(b.p[I.head][2] > b.hip[2] + 0.4, 'head up in the water'); } if (t > 6.2) held = g.hands.every((h) => h.on === 1) && g.feet.every((f) => f.on === 1); });
  assert.ok(free && held);
});

test('dt = 0 holds the pose; a craft set down elsewhere is redrawn at once; far from the origin nothing shakes', () => {
  const k = new Mock(); k.settle(POSES.hike); const a = k.draw(0).p.map((p) => [...p]), b = k.draw(0).p; b.forEach((p, i) => assert.ok(dist(p, a[i]) < 1e-12));
  k.set({ ...POSES.hike, side: -1, p: [-5e5, 3e5, 0] }); sound(k.draw(), 'set down', k.motion.sk); const far = new Mock().settle({ ...POSES.hike, p: [4e6, -4e6, 0] }), near = new Mock().settle({ ...POSES.hike, p: [0, 0, 0] });
  far.p.forEach((p, i) => assert.ok(dist(p, near.p[i]) < 1e-6, `${sk.bones[i].name} ${dist(p, near.p[i])}`));
  const h = [...k.pose.rider.hip]; k.pose.rider.hip = [h[0], h[1] + 3, h[2]]; k.draw(); for (const p of k.motion.body.p) assert.ok(p.every(Number.isFinite));
});

test('the bone matrices put the bind pose where the bones are', () => {
  const b = new Mock().settle(POSES.plane), D = boneMatrices(sk, b, new Float32Array(204), 1, 2, 3);
  for (let i = 0; i < 17; i++) { const h = sk.bones[i].head, o = 12 * i, p = [0, 1, 2].map((r) => D[o + 4 * r] * h[0] + D[o + 4 * r + 1] * h[1] + D[o + 4 * r + 2] * h[2] + D[o + 4 * r + 3]); assert.ok(dist(p, [b.p[i][0] + 1, b.p[i][1] + 2, b.p[i][2] + 3]) < 1e-5); }
  const q = slerp([0, 0, 0, 0], [1, 0, 0, 0], [0, 0, 0, -1], 0.5); assert.ok(Math.abs(Math.abs(q[3]) - Math.SQRT1_2) < 1e-12);
});

test('deck and boom: heights from the table, one loop round the boom head', () => {
  for (const T of Object.values(TABLES)) for (const s of T.stations) { const o = deckAt(T, s.x, 0, {}); assert.ok(Math.abs(o.z - s.zt[0]) < 1e-9); assert.ok(o.n[2] > 0.7); const a = deckAt(T, s.x, 0.1, {}), b = deckAt(T, s.x, -0.1, {}); assert.ok(Math.abs(a.z - b.z) < 1e-12 && Math.abs(a.n[1] + b.n[1]) < 1e-12); }
  const L = makeBoomLoop(BOOM.armCentreline), p = [0, 0, 0], q = [0, 0, 0], d = [0, 0, 0];
  for (let s = -1.5; s < 1.5; s += 0.01) { L.point(s, p, d); L.point(s + 0.01, q, d); assert.ok(dist(p, q) < 0.0101 && Math.abs(Math.hypot(...d) - 1) < 1e-9, `gap of ${dist(p, q)} at ${s}`); }
  for (const x of [0.2, 0.6, 1.2]) assert.ok(Math.abs(L.point(L.sAt(x), p, d)[0] - x) < 1e-9 && p[1] > 0);
});

test('the sail: simulated planform, belly and twist to leeward on both sides, finite unit normals', () => {
  for (const area of [4.7, 7, 9.5]) {
    const sail = makeKit({ board: TABLES.freeride115, sail: area, rider: 80 }).sail, S = new SailMesh(sail), p = [0, 0, 0], q = [0, 0, 0], m = [0, 0, 0]; let A = 0;
    for (let i = 0; i < 400; i++) A += S.chordAt((i + 0.5) / 400) * sail.luff / 400;
    assert.ok(Math.abs(A / sail.area - 1) < 0.05, `${area}: drawn area ${A.toFixed(2)}`);
    for (const lee of [1, -1]) {
      S.update({ camber: lee * sail.camber, twist: lee * 14 * DEG, luffing: 0, aws: 11, dt: 0 });
      S.point(0, 0.35, m); S.point(1, 0.35, q); S.point(0.37, 0.35, p);
      const c = [q[0] - m[0], q[1] - m[1]], l = Math.hypot(...c), depth = lee * ((c[0] * (p[1] - m[1]) - c[1] * (p[0] - m[0])) / l) / l; assert.ok(depth > 0.06 && depth < 0.125, `${area} depth ${depth.toFixed(3)}`);
      S.point(0.37, 0.93, p); S.point(0, 0.93, m); S.point(1, 0.93, q); const c2 = [q[0] - m[0], q[1] - m[1]], l2 = Math.hypot(...c2), head = lee * ((c2[0] * (p[1] - m[1]) - c2[1] * (p[0] - m[0])) / l2) / l2; assert.ok(head < 0.6 * depth, 'flatter at the head');
      assert.ok(lee * Math.atan2(c2[1], c2[0]) > 9 * DEG, 'the head opens to leeward');
      const D = S.fill(null), n = S.range.lines.v0; for (let i = 0; i < n; i++) { const o = 6 * i; for (let j = 0; j < 6; j++) assert.ok(Number.isFinite(D[o + j])); assert.ok(Math.abs(Math.hypot(D[o + 3], D[o + 4], D[o + 5]) - 1) < 1e-4, `normal ${i}`); }
    }
    // Luffing: ripples move with time, stay small, and are gone when the sail fills.
    const at = () => S.point(0.8, 0.5, [0, 0, 0]); S.update({ camber: 0, twist: 0, luffing: 0, aws: 9, dt: 0 }); const still = at(); let lo = 0, hi = 0;
    for (let i = 0; i < 180; i++) { S.update({ camber: 0, twist: 0, luffing: 1, aws: 9, dt: 1 / 60 }); const y = at()[1] - still[1]; lo = Math.min(lo, y); hi = Math.max(hi, y); } assert.ok(hi > 0.03 && lo < -0.03 && hi - lo < 0.45, `${lo} ${hi}`);
    for (let i = 0; i < 90; i++) S.update({ camber: 0, twist: 0, luffing: 0, aws: 9, dt: 1 / 60 }); assert.ok(Math.abs(at()[1] - still[1]) < 0.02);
  }
});

// ---- spray ----------------------------------------------------------------------------------------

const calm = { at: (x, y, z, t, o) => { o[0] = o[1] = o[2] = 0; return o; } };
const hullOf = (port, starboard, nose = 0) => ({ wettedLength: 1, transomDry: 0, slam: 0, sprayPoints: [{ x: 1, y: 0.3, side: 1, strength: port }, { x: 1, y: -0.3, side: -1, strength: starboard }, { x: 2.4, y: 0, side: 0, strength: nose }] });
const boat = (o = {}) => { const k = new Mock(); k.set({ yaw: 0, trim: 0, ...o }); const craft = { t: 0, kit: k.kit, pose: k.pose, info: k.info, hOut: { info: hullOf(300, 300) } }; k.pose.board.p = [0, 0, 0]; return { craft, sea: new FlatSea(), wind: calm, seed: 5 }; };
const run = (w, pool, T, v, see) => { for (let i = 0; i < T * 60; i++) { w.craft.t += 1 / 60; w.craft.pose.board.p[0] += v / 60; pool.update(w, 1 / 60, null); see?.(i); } return pool; };

test('spray flies like water: a parabola for heavy drops, terminal speed for mist, stable at any frame time', () => {
  const P = new SprayPool(10), w = { sea: new FlatSea(), wind: calm };
  P.add({ ...KIND.drops, life: 9 }, 0, 0, 1, 3, 0, 4, 1, 0.1, 0); for (let i = 0; i < 48; i++) P.fly(w.sea, 0, 1 / 60);
  const t = 48 / 60, z = 1 + 4 * t - 4.905 * t * t; assert.ok(Math.abs(P.z[0] - z) < 0.25 && P.x[0] < 3 * t && P.x[0] > 0.85 * 3 * t, `${P.x[0]} ${P.z[0]} against ${3 * t} ${z}`);
  for (const dt of [1 / 240, 1 / 60, 0.1]) { const M = new SprayPool(4); M.wind = [8, 0, 0]; M.add({ ...KIND.mist, life: 99 }, 0, 0, 500, 0, 0, -20, 1, 0.1, 0); for (let s = 0; s < 8; s += dt) M.fly(null, 0, dt); assert.ok(Math.abs(M.vx[0] - 8.8) < 0.1 && M.vz[0] < -0.5 && M.vz[0] > -5, `dt ${dt}: ${M.vx[0]} ${M.vz[0]}`); }
  const D = new SprayPool(4); D.add({ ...KIND.drops, life: 9 }, 0, 0, 0.1, 0, 0, 0, 1, 0.1, 0); for (let i = 0; i < 60; i++) D.fly(w.sea, 0, 1 / 60); assert.equal(D.n, 0, 'gone under the surface');
});

test('spray comes from what the hull reports: outward at each rail, more with more power, none without', () => {
  const w = boat(), P = run(w, new SprayPool(2400, 1), 1, 10); let port = 0, star = 0, out = 0; const X = w.craft.pose.board.p[0];
  for (let i = 0; i < P.n; i++) { if (P.y[i] > 0) port++; else star++; if (P.y[i] * P.vy[i] > 0) out++; assert.ok(P.x[i] < X + 2.6 && P.x[i] > X - 10 && P.z[i] < 2, `${P.x[i] - X} ${P.z[i]}`); }
  assert.ok(P.n > 150 && Math.abs(port - star) < 0.25 * P.n, `${port} ${star}`); assert.ok(out > 0.97 * P.n, 'thrown outward');
  let ahead = 0; for (let i = 0; i < P.n; i++) if (P.vx[i] > 10) ahead++; assert.ok(ahead < 0.02 * P.n, 'nothing outruns the board');
  const one = boat(); one.craft.hOut.info = hullOf(0, 400); const Q = run(one, new SprayPool(2400, 1), 1, 10); for (let i = 0; i < Q.n; i++) assert.ok(Q.y[i] < 0);
  const none = boat(); none.craft.hOut.info = hullOf(0, 0); assert.equal(run(none, new SprayPool(2400, 1), 1, 10).n, 0);
  const mass = (p) => { const b = boat(); b.craft.hOut.info = hullOf(p, p); const S = run(b, new SprayPool(2400, 1), 0.5, 10); let m = 0; for (let i = 0; i < S.n; i++) if (S.kind[i] !== 2) m += S.mass[i]; return m; }; assert.ok(mass(600) > 1.6 * mass(300) && mass(600) < 2.4 * mass(300), `${mass(600)} ${mass(300)}`);
});

test('a landing throws a splash that grows with the fall; the pool never overflows; a jump of the craft clears it', () => {
  const splash = (h) => { const w = boat(), P = new SprayPool(2400, 1), B = w.craft.pose.board.p; w.craft.hOut.info = { ...hullOf(0, 0), wettedLength: 0 }; w.craft.info.airborne = true; let v = 0; B[2] = h; let best = 0; for (let i = 0; i < 120; i++) { w.craft.t += 1 / 60; B[0] += 0.15; if (B[2] > 0) { v += 9.81 / 60; B[2] = Math.max(0, B[2] - v / 60); } else { w.craft.info.airborne = false; w.craft.hOut.info.wettedLength = 1; } P.update(w, 1 / 60, null); best = Math.max(best, P.n); } return best; };
  const a = splash(0.3), b = splash(2); assert.ok(a > 5 && b > a, `${a} ${b}`);
  const w = boat(), P = new SprayPool(300, 1); w.craft.hOut.info = hullOf(1e5, 1e5, 1e5); run(w, P, 1, 10, () => assert.ok(P.n <= 300)); for (let i = 0; i < P.n; i++) assert.ok([P.x[i], P.y[i], P.z[i], P.vx[i], P.vz[i], P.mass[i], P.size[i]].every(Number.isFinite));
  w.craft.pose.board.p[0] += 500; w.craft.hOut.info = hullOf(0, 0); P.update(w, 1 / 60, null); assert.equal(P.n, 0);
});

test('the same run gives the same spray, and the atlas is the same every time', () => {
  const a = run(boat(), new SprayPool(2400, 9), 0.7, 11), b = run(boat(), new SprayPool(2400, 9), 0.7, 11); assert.equal(a.n, b.n); assert.deepEqual(a.x.subarray(0, a.n), b.x.subarray(0, b.n));
  const A = makeAtlas(), B = makeAtlas(); assert.deepEqual(A.data, B.data); let edge = 0; for (let i = 0; i < 128; i++) edge = Math.max(edge, A.data[i], A.data[256 * i]); assert.ok(edge < 40, 'cells fade out before their edge');
});

// ---- with the real simulation ------------------------------------------------------------------------

test('drawing a real craft leaves the simulation bit for bit unchanged', async (t) => {
  let W; try { W = await import('../../game/sim/world.js'); } catch (e) { return t.skip(`no world: ${e.message}`); }
  const { makeCommand } = await import('../../game/sim/pilot.js');
  const make = () => new W.World({ venue: 'bay', U10: 9, seed: 4, twa: 1.7, kit: W.kitFor({ board: 'freeride115', sail: 7, rider: 80 }, TABLES) }), a = make(), b = make(), c = makeCommand(); c.twa = 1.7;
  const k = new Mock(), pool = new SprayPool(2400, 4); k.kit = a.craft.kit; k.motion = new RiderMotion(RIDER.skeleton, k.kit); k.info = a.craft.info; let ms = 0, n = 0, miss = 0, last = null, v = 0;
  for (let i = 0; i < 60 * 9; i++) {
    a.step(c); b.step(c); k.pose = a.craft.pose; k.info = a.craft.info; const t0 = performance.now(), body = k.draw(); pool.update(a, 1 / 60, [a.craft.pose.board.p[0] - 6, a.craft.pose.board.p[1], 2]); ms += performance.now() - t0; n++;
    sound(body, `real craft at ${(i / 60).toFixed(2)} s, ${a.craft.info.state}`, k.motion.sk); if (a.craft.info.state === 'sailing') miss = Math.max(miss, ...body.missFoot);
    const now = body.p.map((p) => sub(p, body.hip)); if (last) now.forEach((p, j) => { v = Math.max(v, 60 * dist(p, last[j])); }); last = now;
  }
  assert.deepEqual(a.craft.pose, b.craft.pose); assert.deepEqual(a.craft.info, b.craft.info);
  assert.ok(miss < 0.06, `a foot ${miss} m off the board`); assert.ok(v < 30, `a joint moved at ${v.toFixed(1)} m/s against the hips`);
  t.diagnostic(`rider, sail pose and spray: ${(ms / n).toFixed(3)} ms a frame; fastest joint ${v.toFixed(1)} m/s; largest miss of a foot while sailing ${miss.toFixed(3)} m`);
});

test('a fallen rider swims beside his sail with his head out of the water, and never holds still', async (t) => {
  let W; try { W = await import('../../game/sim/world.js'); } catch (e) { return t.skip(`no world: ${e.message}`); }
  const { makeCommand } = await import('../../game/sim/pilot.js');
  // Four provoked falls. Counted from 0.75 s after the fall, when the splash is over, until he takes the rig to start.
  const FALLS = [['bay', 24, 'freeride115', 6, 1, 12, { sheet: 0, rake: 1, edge: 1, weight: -1 }], ['bay', 24, 'slalom125', 7, -1, 13, { sheet: 1, rake: -1, edge: -1, weight: 1 }], ['reef', 26, 'wave85', 4.7, -1, 19, { sheet: 1, rake: -1, edge: 0, weight: 1 }], ['bay', 14, 'rsx', 8.5, 1, 26, { sheet: 0, rake: 0, edge: 1, weight: 0 }]];
  let n = 0, under = 0, inSail = 0; const P = [0, 0, 0], Q = [0, 0, 0];
  for (const [venue, kn, board, sail, side, seed, override] of FALLS) {
    const w = new W.World({ venue, U10: kn * 0.5144, seed, side, twa: 1.75, kit: W.kitFor({ board, sail, rider: 80 }, TABLES) }), c = makeCommand(), k = new Mock(board, sail); c.twa = 1.75; c.side = side;
    k.kit = w.craft.kit; k.motion = new RiderMotion(RIDER.skeleton, k.kit); k.info = w.craft.info; let since = 0; const lean = [];
    for (let i = 0; i < 60 * 20 && !(since > 0 && w.craft.info.state !== 'fallen'); i++) {
      c.override = i > 180 && !since ? override : null; w.step(c); k.pose = w.craft.pose; const o = w.craft.pose.board.p, h = w.craft.pose.rider.hip;
      const body = k.draw(1 / 60, w.sea.elevation(h[0], h[1], w.craft.t) - o[2]); if (w.craft.info.state !== 'fallen') continue;
      sound(body, `${board} fallen`, k.motion.sk); if (++since < 45) continue;
      n++; lean.push(Math.acos(clamp(body.trunk[2], -1, 1)) / DEG); if (body.eye[2] + o[2] < w.sea.elevation(body.eye[0] + o[0], body.eye[1] + o[1], w.craft.t)) under++;
      let near = 9; for (let v = 0; v <= 24; v++) for (let u = 0; u <= 12; u++) { k.mesh.point(u / 12, v / 24, P); qrot(Q, k.pose.rig.q, P); for (let j = 0; j < 3; j++) Q[j] += k.foot[j]; for (const b of ['pelvis', 'chest', 'head']) near = Math.min(near, dist(Q, body.p[I[b]])); }
      if (near < 0.12) inSail++;
    }
    assert.ok(lean.length > 30, `${board}: no fall to look at`); const m = lean.reduce((a, b) => a + b) / lean.length; assert.ok(m < 35, `${board}: leans ${m.toFixed(0)} degrees`); assert.ok(Math.max(...lean) - Math.min(...lean) > 4, `${board}: holds still`);
  }
  t.diagnostic(`${n} frames of four falls: eyes under water in ${under}, trunk or head within 0.12 m of the cloth in ${inSail}`);
  assert.ok(under < 0.1 * n, `eyes under water in ${under} of ${n} frames`); assert.ok(inSail < 0.1 * n, `in the sail in ${inSail} of ${n} frames`);
});
