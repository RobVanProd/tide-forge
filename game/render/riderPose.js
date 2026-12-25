// The drawn rider: from the few points the simulation knows (hips, feet, boom) to 17 bones.
// Pure math, no DOM and no WebGL, so tests/windsurf/riderpose.test.mjs can check it in Node.
//
//   RiderMotion   what a sailor does with those points over time: which hand is in front, stepping
//                 from strap to strap, handing over in a gybe, swimming, the look ahead
//   solveBody     one posture: contacts first, then hips, trunk, limbs by two-bone inverse kinematics
//
// Everything is drawn from the simulation and nothing flows back. Where a target is out of reach the
// limb ends straight and short of it; bones never stretch. All comfort angles, times and offsets in
// this file are DESIGN CHOICES made by eye; only the skeleton comes from the baked rider.
import { DEG, TAU, clamp, lerp, smoothstep, wrapPi, dot, cross, norm, qmul, qrot, qrotInv, qnorm, qaxis } from '../sim/math.js';

const V = () => [0, 0, 0];
const mix3 = (o, a, b, t) => { o[0] = a[0] + (b[0] - a[0]) * t; o[1] = a[1] + (b[1] - a[1]) * t; o[2] = a[2] + (b[2] - a[2]) * t; return o; };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** Part of a at right angles to the unit vector n, normalised; `spare` where nothing is left. */
const across = (o, a, n, spare) => {
  let d = dot(a, n), x = a[0] - d * n[0], y = a[1] - d * n[1], z = a[2] - d * n[2], l = Math.hypot(x, y, z);
  if (l < 1e-6 && spare) { d = dot(spare, n); x = spare[0] - d * n[0]; y = spare[1] - d * n[1]; z = spare[2] - d * n[2]; l = Math.hypot(x, y, z); }
  const s = l > 1e-9 ? 1 / l : 0; o[0] = x * s; o[1] = y * s; o[2] = z * s;
  return o;
};
/** Fraction of the way to a goal after dt. */
const ease = (dt, tau) => 1 - Math.exp(-dt / tau);
/** Great circle from unit vector a to b. */
const arc = (o, a, b, t) => {
  const h = Math.acos(clamp(dot(a, b), -1, 1)), k = Math.sin(h), u = k > 1e-4 ? Math.sin((1 - t) * h) / k : 1 - t, v = k > 1e-4 ? Math.sin(t * h) / k : t;
  o[0] = u * a[0] + v * b[0]; o[1] = u * a[1] + v * b[1]; o[2] = u * a[2] + v * b[2];
  return norm(o, o);
};
/** From a to b round the joint at c, never through it: the direction swings, by way of `via` when the two lie
 *  opposite (a Bezier curve on the sphere), and the distance goes along. */
const swingTo = (o, a, b, c, via, t) => {
  const u = [a[0] - c[0], a[1] - c[1], a[2] - c[2]], v = [b[0] - c[0], b[1] - c[1], b[2] - c[2]], ru = Math.hypot(u[0], u[1], u[2]), rv = Math.hypot(v[0], v[1], v[2]), r = lerp(ru, rv, t);
  norm(u, u); norm(v, v);
  const k = 0.5 * (1 - dot(u, v)), m = norm(V(), [u[0] + v[0] + k * via[0], u[1] + v[1] + k * via[1], u[2] + v[2] + k * via[2]]);
  arc(u, u, m, t); arc(v, m, v, t); arc(u, u, v, t);
  o[0] = c[0] + u[0] * r; o[1] = c[1] + u[1] * r; o[2] = c[2] + u[2] * r;
  return o;
};
/** Moves x toward a goal, at most 3 a second. */
const chase = (x, goal, dt) => x + clamp((goal - x) * ease(dt, 0.1), -3 * dt, 3 * dt);

/** Quaternion of the rotation whose columns are x, y, z. */
export const fromColumns = (o, x, y, z) => {
  const t = x[0] + y[1] + z[2];
  if (t > 0) { const s = Math.sqrt(t + 1) * 2; o[0] = s / 4; o[1] = (y[2] - z[1]) / s; o[2] = (z[0] - x[2]) / s; o[3] = (x[1] - y[0]) / s; }
  else if (x[0] > y[1] && x[0] > z[2]) { const s = Math.sqrt(1 + x[0] - y[1] - z[2]) * 2; o[0] = (y[2] - z[1]) / s; o[1] = s / 4; o[2] = (y[0] + x[1]) / s; o[3] = (z[0] + x[2]) / s; }
  else if (y[1] > z[2]) { const s = Math.sqrt(1 + y[1] - x[0] - z[2]) * 2; o[0] = (z[0] - x[2]) / s; o[1] = (y[0] + x[1]) / s; o[2] = s / 4; o[3] = (z[1] + y[2]) / s; }
  else { const s = Math.sqrt(1 + z[2] - x[0] - y[1]) * 2; o[0] = (x[1] - y[0]) / s; o[1] = (z[0] + x[2]) / s; o[2] = (z[1] + y[2]) / s; o[3] = s / 4; }
  return qnorm(o);
};
/** Rotation with body x (forward) and z (up): z is kept exactly, x as nearly as possible. */
const upright = (o, up, left) => {
  const x = V(), y = V();
  norm(x, cross(x, left, up)); cross(y, up, x);
  return fromColumns(o, x, y, up);
};
export const slerp = (o, a, b, t) => {
  let c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], s = 1;
  if (c < 0) { c = -c; s = -1; }
  let u = 1 - t, v = t;
  if (c < 0.9995) { const h = Math.acos(c), k = 1 / Math.sin(h); u = Math.sin(u * h) * k; v = Math.sin(v * h) * k; }
  for (let i = 0; i < 4; i++) o[i] = u * a[i] + s * v * b[i];
  return qnorm(o);
};
const conj = (o, q) => { o[0] = q[0]; o[1] = -q[1]; o[2] = -q[2]; o[3] = -q[3]; return o; };
/** Angle of the part of q that turns about the unit axis n. */
const twistAbout = (q, n) => wrapPi(2 * Math.atan2(q[1] * n[0] + q[2] * n[1] + q[3] * n[2], q[0]));

// ---- skeleton -------------------------------------------------------------------------------

export const LEFT = 0, RIGHT = 1;
const SIDES = ['L', 'R'];
/** Centre of mass of a standing rider, bind pose; the simulation's hip point. */
const HIPS = [0, 0, 1.03];

/** Bone table, bind frames and limb lengths for a rider of `height` metres. Bind data stay in model size. */
export function makeSkeleton(json, height = json.height) {
  const k = height / json.height, bones = json.bones.map((b) => ({ ...b, dir: norm(V(), [b.tail[0] - b.head[0], b.tail[1] - b.head[1], b.tail[2] - b.head[2]]), length: dist(b.head, b.tail) }));
  const index = Object.fromEntries(bones.map((b, i) => [b.name, i]));
  for (const b of bones) b.parentIndex = b.parent === null ? -1 : index[b.parent];
  const frameOf = (a, hinge) => { const h = across(V(), hinge, a), c = cross(V(), a, h); return conj([0, 0, 0, 0], fromColumns([0, 0, 0, 0], a, h, c)); };
  const limb = (up, lo, end, pole) => {
    const U = bones[index[up]], L = bones[index[lo]], d = norm(V(), [L.tail[0] - U.head[0], L.tail[1] - U.head[1], L.tail[2] - U.head[2]]);
    const hinge = norm(V(), cross(V(), d, [-pole[0], -pole[1], -pole[2]]));
    return { up: index[up], lo: index[lo], end: index[end], l1: U.length * k, l2: L.length * k, inv1: frameOf(U.dir, hinge), inv2: frameOf(L.dir, hinge) };
  };
  const arms = SIDES.map((n) => {
    const a = limb(`upperArm${n}`, `lowerArm${n}`, `hand${n}`, [-1, 0, 0]), g = json.grip[n], w = bones[a.end].head;
    const c = [g.center[0] - w[0], g.center[1] - w[1], g.center[2] - w[2]], axis = norm(V(), g.axis), out = across(V(), c, axis);
    a.grip = k * dot(c, out); a.inv3 = conj([0, 0, 0, 0], fromColumns([0, 0, 0, 0], axis, out, cross(V(), axis, out))); a.center = g.center;
    return a;
  });
  const legs = SIDES.map((n, i) => {
    const l = limb(`upperLeg${n}`, `lowerLeg${n}`, `foot${n}`, [1, 0, 0]), f = bones[l.end], s = i ? -1 : 1;
    // Point of the sole below the instep, where a strap presses.
    l.sole = [0.075, 0.190 * s, json.soleZ]; l.ball = [0.135, 0.203 * s, json.soleZ];
    const toe = norm(V(), [f.dir[0], f.dir[1], 0]);
    l.inv3 = conj([0, 0, 0, 0], fromColumns([0, 0, 0, 0], toe, cross(V(), [0, 0, 1], toe), [0, 0, 1]));
    l.knee = bones[l.lo].head;
    return l;
  });
  const S = [(bones[index.upperArmL].head[0]), 0, bones[index.upperArmL].head[2]];
  return { bones, index, scale: k, height, arms, legs, hook: json.hook, trunk: k * dist(HIPS, S), armReach: arms[0].l1 + arms[0].l2 + arms[0].grip, legReach: legs[0].l1 + legs[0].l2 };
}

// ---- one posture ------------------------------------------------------------------------------

/**
 * Two bones from `root` to `end`; the joint bends toward `pole`. Writes joint and hinge axis and returns
 * the shortfall: 0 when the target is met, else metres missing (limb straight) or too close. A joint snaps
 * straight ever faster near full reach; `soft` is the last part of the reach that is given up gradually instead.
 */
export function twoBone(root, end, l1, l2, pole, joint, hinge, tip, soft = 0) {
  const d = [end[0] - root[0], end[1] - root[1], end[2] - root[2]], D = Math.hypot(d[0], d[1], d[2]);
  const max = (l1 + l2) * 0.9995, min = Math.sqrt(l1 * l1 + l2 * l2 - 2 * l1 * l2 * Math.cos(28 * DEG)), w = max * soft;
  const r = soft > 0 && D > max - w ? max - w * Math.exp((max - w - D) / w) : clamp(D, min, max);
  if (D < 1e-6) { d[0] = -pole[0]; d[1] = -pole[1]; d[2] = -pole[2]; } norm(d, d);
  const p = across(V(), pole, d, [d[2], d[0], d[1]]);
  const c = clamp((l1 * l1 + r * r - l2 * l2) / (2 * l1 * r), -1, 1), s = Math.sqrt(1 - c * c);
  for (let i = 0; i < 3; i++) { joint[i] = root[i] + l1 * (c * d[i] + s * p[i]); tip[i] = root[i] + r * d[i]; }
  cross(hinge, d, [-p[0], -p[1], -p[2]]); norm(hinge, hinge);
  return D - r;
}

const FOREARM = 84 * DEG, SOFT = (on) => 0.02 + 0.06 * (1 - on); // SOFT: 4 mm short at full stretch, more for a limb that holds nothing. DESIGN CHOICES
export const bodyOut = () => ({
  q: Array.from({ length: 17 }, () => [1, 0, 0, 0]), p: Array.from({ length: 17 }, V), twist: new Float64Array(34),
  hip: V(), hook: V(), trunk: V(), missHand: [0, 0], missFoot: [0, 0], eye: V(),
  // How the joints were bent a frame ago: elbows and knees swing round at a limited rate instead of flipping.
  mem: { fresh: true, trunk: V(), back: [0, 0], pole: [0, 1, 2, 3].map(() => [0, 0, 0, 0, 0, 0]), fist: [0, 1].map(() => [0, 0, 0, 0, 0, 0]), phi: [0, 0], psi: [0, 0], turn: [0, 0], heel: [0, 0], look: [0, 0] },
});
/** Turns the direction kept in `m` about the unit axis n toward `want`; both end up at right angles to n. */
const steer = (m, want, n, dt, fresh) => {
  const g = across(V(), want, n, [n[2], n[0], n[1]]);
  if (fresh) { m[0] = g[0]; m[1] = g[1]; m[2] = g[2]; m[3] = n[0]; m[4] = n[1]; m[5] = n[2]; return m; }
  // First carried along with the limb by the shortest turn, so that it never passes through zero.
  const o = [m[3], m[4], m[5]], r = cross(V(), o, n), k = dot(r, m) / Math.max(1 + dot(o, n), 1e-3), f = cross(V(), r, m), q = dot(o, n);
  for (let i = 0; i < 3; i++) { m[i] = m[i] * q + f[i] + r[i] * k; m[3 + i] = n[i]; }
  across(m, m, n, g);
  const x = cross(V(), m, g), a = Math.atan2(dot(x, n), dot(m, g)), b = clamp(a * ease(dt, 0.07), -9 * dt, 9 * dt), c = Math.cos(b), s = Math.sin(b), y = cross(V(), n, m);
  for (let i = 0; i < 3; i++) m[i] = m[i] * c + y[i] * s;
  return m;
};
/** One contact or free limb target. `on` 1 = holding, 0 = free in the air or water. */
export const goalOut = () => ({
  hip: V(), trunk: [0, 0, 1], face: [1, 0, 0], look: [1, 0, 0], pull: 0, turn: 0, dt: null, // dt: null for a pose without a past
  feet: [0, 1].map(() => ({ p: V(), toe: [1, 0, 0], up: [0, 0, 1], on: 1 })),
  hands: [0, 1].map(() => ({ p: V(), axis: [0, 1, 0], on: 1, pole: 0 })),
});

/**
 * Posture for a goal, in any frame with z up. goal.hip is the centre of mass wanted; goal.trunk the
 * direction hips -> shoulders the rider would choose, given up as far as straight arms require.
 */
export function solveBody(sk, goal, out) {
  const { index: I, bones: B, scale: k } = sk, { q, p } = out;
  const H = out.hip, up = [0, 0, 1], face = norm(V(), goal.face), leftWant = norm(V(), cross(V(), up, face));
  H[0] = goal.hip[0]; H[1] = goal.hip[1]; H[2] = goal.hip[2];
  const { mem } = out, dt = goal.dt ?? 0, fresh = mem.fresh || goal.dt === null, near = (list, i, x, tau = 0.08) => (list[i] = fresh ? x : list[i] + (x - list[i]) * ease(dt, tau));

  // Feet: orientation from toe direction and ground normal, then the ankle above it.
  const ankle = [V(), V()], qf = [q[sk.legs[0].end], q[sk.legs[1].end]], tmp = V(), tmp2 = V();
  const sole = (i, q3, pitch) => {
    const L = sk.legs[i], f = goal.feet[i], z = norm(V(), f.up), x = across(V(), f.toe, z, face), y = cross(V(), z, x);
    qmul(q3, fromColumns([0, 0, 0, 0], x, y, z), L.inv3);
    let ref = L.sole;
    if (pitch > 0) { qmul(q3, qaxis([0, 0, 0, 0], y[0], y[1], y[2], pitch), q3); ref = L.ball; }
    // Rolling onto the ball keeps the ball where the flat foot had it.
    const a = B[L.end].head, o = ankle[i];
    if (pitch > 0) { mix3(o, f.p, f.p, 0); const s = [L.ball[0] - L.sole[0], L.ball[1] - L.sole[1], 0]; qrot(tmp, qmul([0, 0, 0, 0], fromColumns([0, 0, 0, 0], x, y, z), L.inv3), s); for (let j = 0; j < 3; j++) o[j] += k * tmp[j]; }
    else { o[0] = f.p[0]; o[1] = f.p[1]; o[2] = f.p[2]; }
    qrot(tmp, q3, [a[0] - ref[0], a[1] - ref[1], a[2] - ref[2]]);
    for (let j = 0; j < 3; j++) o[j] += k * tmp[j];
  };
  sole(0, qf[0], 0); sole(1, qf[1], 0);

  const [hl, hr] = goal.hands, both = hl.on * hr.on, held = clamp(hl.on + hr.on, 0, 1);
  const G = V(), wL = hl.on + 1e-3, wR = hr.on + 1e-3;
  for (let i = 0; i < 3; i++) G[i] = (hl.p[i] * wL + hr.p[i] * wR) / (wL + wR);
  const t = out.trunk, legUp = V(), pel = V(), left = V(), leftP = V(), qp = q[I.pelvis], qc = q[I.chest], qs = q[I.spine];
  const shoulder = [V(), V()], hipJoint = [V(), V()], reach = sk.armReach, legMax = sk.legReach * 0.997, span = [reach, reach];
  const past = [...mem.trunk], turned = V(), open = smoothstep(0, 0.6, (leftWant[0] * (hl.p[0] - hr.p[0]) + leftWant[1] * (hl.p[1] - hr.p[1])) / (dist(hl.p, hr.p) + 1e-6));
  const trunkOf = () => {
    norm(t, goal.trunk);
    for (let i = 0; i < 3; i++) legUp[i] = H[i] - 0.5 * (ankle[0][i] + ankle[1][i]);
    norm(legUp, legUp);
    // Arms: as long as the pull asks for. The trunk turns by the least angle that allows it.
    const D0 = Math.hypot(H[0] + sk.trunk * t[0] - G[0], H[1] + sk.trunk * t[1] - G[1], H[2] + sk.trunk * t[2] - G[2]);
    const half = 0.5 * dist(hl.p, hr.p), gap = Math.max(0, half - 0.17 * k) * both, full = Math.sqrt(Math.max(Math.min(span[0], span[1]) ** 2 * 0.972 - gap * gap, 0.04));
    const D = clamp(D0, full * lerp(0.62, 0.90, goal.pull), full);
    if (Math.abs(D - D0) > 1e-5 && held > 0) {
      const g = [G[0] - H[0], G[1] - H[1], G[2] - H[2]], dg = Math.hypot(g[0], g[1], g[2]); norm(g, g);
      const c = clamp((sk.trunk ** 2 + dg * dg - D * D) / (2 * sk.trunk * dg), -1, 1), s = Math.sqrt(1 - c * c);
      const b = across(V(), t, g, [-face[0], -face[1], 0.3]);
      for (let i = 0; i < 3; i++) tmp[i] = c * g[i] + s * b[i];
      mix3(t, t, tmp, held); norm(t, t);
    }
    // Bend at the hips: backward a little, forward a lot.
    const f = across(V(), face, legUp, [0, 0, -1]), l = cross(V(), legUp, f), a = Math.atan2(dot(t, f), dot(t, legUp)), b = clamp(a, -0.32, 1.75);
    if (a !== b) { const s = dot(t, l), r = Math.sqrt(Math.max(0, 1 - s * s)); for (let i = 0; i < 3; i++) t[i] = s * l[i] + r * (Math.cos(b) * legUp[i] + Math.sin(b) * f[i]); norm(t, t); }
    // A back does not whip round between two frames, however the grips move.
    if (!fresh) { cross(turned, past, t); const s = Math.hypot(turned[0], turned[1], turned[2]), w = Math.atan2(s, dot(past, t)), m = Math.min(w * ease(dt, 0.04), 5 * dt); if (s > 1e-7) { for (let i = 0; i < 3; i++) turned[i] /= s; const y = cross(V(), turned, past), c = Math.cos(m), n = Math.sin(m); for (let i = 0; i < 3; i++) t[i] = past[i] * c + y[i] * n; norm(t, t); } }
  };
  /** Reach of arm i for the tube as it lies: the hand closes across it, so it adds little where the tube runs along the arm. */
  const spanOf = (i) => {
    const h = goal.hands[i], d = dist(shoulder[i], h.p) || 1, n = norm(V(), h.axis); let c = 0, g = sk.arms[i].grip;
    for (let j = 0; j < 3; j++) c += (n[j] * (h.p[j] - shoulder[i][j])) / d;
    c = (0.6 * c) / Math.sqrt(1 - 0.64 * c * c); // the hand turned on the tube as below, 0.4 of the way
    return g * Math.sqrt(1 - c * c) + Math.sqrt((reach - g) ** 2 - g * g * c * c);
  };
  const place = () => {
    trunkOf();
    // Left axis: where he wants to face, turned toward the line of the hands unless they are crossed.
    for (let i = 0; i < 3; i++) left[i] = leftWant[i] + 1.6 * both * open * (hl.p[i] - hr.p[i]);
    across(left, left, t, leftWant);
    const askew = clamp((0.6 - dot(left, leftWant)) / 0.5, 0, 1) * 0.9;
    if (askew > 0) { for (let i = 0; i < 3; i++) left[i] += leftWant[i] * askew; across(left, left, t, leftWant); }
    // The pelvis sits between legs and trunk and turns toward the bow with the feet.
    mix3(pel, t, legUp, 0.38); norm(pel, pel);
    const c = Math.cos(goal.turn), s = Math.sin(goal.turn), x = cross(V(), left, pel);
    for (let i = 0; i < 3; i++) leftP[i] = left[i] * c - x[i] * s;
    upright(qp, pel, leftP);
    // The upper back takes up the difference, so the shoulders stay on the line H + t.
    for (let i = 0; i < 3; i++) tmp2[i] = t[i] * 1.28 - pel[i] * 0.28;
    norm(tmp2, tmp2); upright(qc, tmp2, left); slerp(qs, qp, qc, 0.5);
    joint(p[I.pelvis], H, qp, HIPS, B[I.pelvis].head); joint(p[I.spine], p[I.pelvis], qp, B[I.pelvis].head, B[I.spine].head);
    joint(p[I.chest], p[I.spine], qs, B[I.spine].head, B[I.chest].head);
    for (let i = 0; i < 2; i++) {
      joint(hipJoint[i], H, qp, HIPS, B[sk.legs[i].up].head);
      joint(shoulder[i], p[I.chest], qc, B[I.chest].head, B[sk.arms[i].up].head); span[i] = spanOf(i);
    }
  };
  /** World position of model point b on the bone that has model point a at A. */
  const joint = (o, A, r, a, b) => { qrot(o, r, [b[0] - a[0], b[1] - a[1], b[2] - a[2]]); o[0] = A[0] + k * o[0]; o[1] = A[1] + k * o[1]; o[2] = A[2] + k * o[2]; return o; };

  // Right under the boom there is no room for the arms: he stands back from it a little.
  place();
  const back = [0, 0];
  for (let i = 0; i < 2; i++) {
    const h = goal.hands[i], x = shoulder[i][0] - h.p[0] - 0.12 * face[0], y = shoulder[i][1] - h.p[1] - 0.12 * face[1], l = Math.hypot(x, y) + 0.02, tight = clamp(0.36 * k - dist(shoulder[i], h.p), 0, 0.2) * h.on;
    back[0] += (x / l) * tight; back[1] += (y / l) * tight;
  }
  H[0] += near(mem.back, 0, back[0], 0.12); H[1] += near(mem.back, 1, back[1], 0.12);

  // Contacts win over the wanted hip point: pull it back until the legs, then the arms, can reach.
  for (let pass = 0; pass < 8; pass++) {
    place();
    let moved = 0;
    for (let i = 0; i < 2; i++) {
      const d = dist(hipJoint[i], ankle[i]), e = (d - legMax) * goal.feet[i].on;
      if (e > 1e-5) { for (let j = 0; j < 3; j++) H[j] += (ankle[i][j] - hipJoint[i][j]) / d * e * 0.8; moved += e; }
      // Hips that sink onto a foot come to rest above it: a leg folds only so far.
      const low = (0.36 * k - d) * goal.feet[i].on; if (low > 1e-4) { H[2] += low * 0.8; moved += low; }
    }
    for (let i = 0; i < 2; i++) {
      const h = goal.hands[i], d = dist(shoulder[i], h.p), e = (d - span[i] * 0.997 - 0.015) * h.on * 0.5;
      if (e > 1e-4) { for (let j = 0; j < 3; j++) H[j] += (h.p[j] - shoulder[i][j]) / d * e * 0.8; moved += e; }
    }
    if (moved < 1e-4) break;
  }
  place();

  const hinge = V(), mid = V(), tip = V(), dir = V(), pole = V(), Q = [0, 0, 0, 0], R = [0, 0, 0, 0], fwdP = qrot(V(), qp, [1, 0, 0]), fwdC = qrot(V(), qc, [1, 0, 0]), upC = qrot(V(), qc, [0, 0, 1]), leftC = qrot(V(), qc, [0, 1, 0]);
  const segment = (o, a, b, h, inv) => { for (let j = 0; j < 3; j++) dir[j] = b[j] - a[j]; norm(dir, dir); const y = across(V(), h, dir, h); return qmul(o, fromColumns(R, dir, y, cross(V(), dir, y)), inv); };
  /** Turn of bone b about itself that its neighbour at `parent` does not share: spread by the skinning. */
  const twistFrom = (b, parent) => {
    // Neutral = carried by the parent and swung to the bone's direction by the shortest arc.
    qmul(Q, conj(R, parent), q[b]);
    return twistAbout(Q, B[b].dir);
  };

  for (let i = 0; i < 2; i++) {
    const L = sk.legs[i], f = goal.feet[i], s = i ? -1 : 1, root = hipJoint[i];
    const toe = across(V(), f.toe, norm(V(), f.up), face);
    for (let j = 0; j < 3; j++) pole[j] = 0.55 * toe[j] + 0.6 * fwdP[j] + 0.10 * s * leftP[j];
    for (let j = 0; j < 3; j++) dir[j] = ankle[i][j] - root[j];
    const bend = steer(mem.pole[i], pole, norm(dir, dir), dt, fresh);
    let miss = twoBone(root, ankle[i], L.l1, L.l2, bend, mid, hinge, tip, SOFT(f.on));
    // Shin too far over the toes: the heel comes up.
    for (let j = 0; j < 3; j++) dir[j] = mid[j] - ankle[i][j]; norm(dir, dir);
    const over = Math.asin(clamp(dot(dir, toe), -1, 1)) - 32 * DEG;
    const heel = near(mem.heel, i, clamp(over * 1.3, 0, 55 * DEG) * f.on);
    if (heel > 1e-4) { sole(i, qf[i], heel); miss = twoBone(root, ankle[i], L.l1, L.l2, bend, mid, hinge, tip, SOFT(f.on)); }
    p[L.up] = [...root]; p[L.lo] = [...mid]; p[L.end] = [...tip]; out.missFoot[i] = miss * f.on; // m short of a contact that should hold
    segment(q[L.up], root, mid, hinge, L.inv1); segment(q[L.lo], mid, tip, hinge, L.inv2);
    if (f.on < 1) { // a free foot hangs from the shin, toes pointed
      qmul(Q, q[L.lo], qaxis([0, 0, 0, 0], 0, 1, 0, 32 * DEG)); slerp(q[L.end], Q, [...q[L.end]], f.on);
    }
    out.twist[2 * L.up] = -twistFrom(L.up, qp); out.twist[2 * L.up + 1] = 0;
    out.twist[2 * L.lo] = 0; out.twist[2 * L.lo + 1] = twistFrom(L.end, q[L.lo]) * 0.9;
  }

  for (let i = 0; i < 2; i++) {
    const A = sk.arms[i], h = goal.hands[i], s = i ? -1 : 1, root = [...shoulder[i]];
    // The shoulder itself gives a few centimetres toward a far grip.
    const d = dist(root, h.p), far = clamp(d - reach * 0.955, 0, 0.045 * k);
    for (let j = 0; j < 3; j++) root[j] += (h.p[j] - root[j]) / Math.max(d, 1e-6) * far;
    // Elbows hang; more to the side when the arm is bent.
    const bent = clamp((reach - d) / (0.35 * reach), 0, 1);
    for (let j = 0; j < 3; j++) pole[j] = -0.9 * upC[j] - (0.25 + h.pole) * fwdC[j] + s * lerp(0.25, 0.75, bent) * leftC[j] - (j === 2 ? 0.45 : 0);
    const axis = norm(V(), h.axis), reachDir = V(), wrist = V(), a = V();
    for (let j = 0; j < 3; j++) reachDir[j] = h.p[j] - root[j];
    norm(reachDir, reachDir);
    let miss = 0;
    const swivelled = V(), start = [...reachDir], fist = V(), bend = steer(mem.pole[2 + i], pole, start, dt, fresh);
    /** Arm for a fist that points along y, square to the tube a. */
    const close = (y) => {
      for (let j = 0; j < 3; j++) { wrist[j] = h.p[j] - y[j] * A.grip; fist[j] = y[j]; }
      miss = twoBone(root, wrist, A.l1, A.l2, swivelled, mid, hinge, tip, SOFT(h.on));
      qmul(q[A.end], fromColumns(R, a, y, cross(V(), a, y)), A.inv3);
    };
    const settle = () => { segment(q[A.up], root, mid, hinge, A.inv1); segment(q[A.lo], mid, tip, hinge, A.inv2); return 1.14 + wrapPi(s * twistFrom(A.end, q[A.lo]) - 1.14); };
    /** Arm with the elbow swung by phi about the line shoulder to grip and the hand rolled by psi round the tube.
     *  Returns the turn left to the forearm, positive toward palm down for the left arm. */
    const swing = (phi, psi) => {
      const c = Math.cos(s * phi), n = Math.sin(s * phi), x = cross(V(), start, bend);
      for (let j = 0; j < 3; j++) { swivelled[j] = bend[j] * c + x[j] * n; reachDir[j] = start[j]; }
      for (let pass = 0; pass < 3; pass++) {
        // The hand lies in line with the forearm as far as the tube lets it; the rest is bend at the wrist.
        const e = dot(axis, reachDir) * 0.4;
        for (let j = 0; j < 3; j++) a[j] = axis[j] - reachDir[j] * e;
        norm(a, a); across(dir, reachDir, a, [-upC[0], -upC[1], -upC[2]]);
        const z = cross(V(), a, dir), y = [0, 1, 2].map((j) => dir[j] * Math.cos(psi) + s * z[j] * Math.sin(psi));
        close(y);
        for (let j = 0; j < 3; j++) reachDir[j] = 0.65 * (tip[j] - mid[j]) / A.l2 + 0.35 * y[j];
        norm(reachDir, reachDir);
      }
      return settle();
    };
    // A forearm turns about 85 degrees either way. What an overhand grip asks beyond that lifts the elbow
    // outward; what is still left rolls the hand round the tube, freely where forearm and tube run alike.
    let phi = 0, psi = 0, turn = swing(0, 0);
    const over = () => (turn > FOREARM ? turn - FOREARM : turn < -FOREARM ? turn + FOREARM : 0);
    for (let n = 0; n < 2 && over() > 0.02; n++) { const g = (swing(phi + 0.15, 0) - turn) / 0.15; phi = clamp(phi - over() / Math.min(g, -0.35), 0, 0.7); turn = swing(phi, 0); }
    const free = 0.5 + 1.6 * dot(axis, start) ** 2;
    for (let n = 0; n < 2 && Math.abs(over()) > 0.02; n++) { const g = (swing(phi, psi + 0.1) - turn) / 0.1; if (Math.abs(g) < 0.1) break; psi = clamp(psi - over() / g, -free, free); turn = swing(phi, psi); }
    phi = near(mem.phi, i, phi); psi = near(mem.psi, i, psi); swing(phi, psi);
    // A tube that comes to lie along the arm leaves the fist no preferred way round: turn there, do not flip.
    close(steer(mem.fist[i], fist, a, dt, fresh).slice(0, 3)); turn = near(mem.turn, i, clamp(settle(), -1.6, 2.2), 0.05) * s;
    p[A.up] = root; p[A.lo] = [...mid]; p[A.end] = [...tip]; out.missHand[i] = miss * h.on;
    out.twist[2 * A.up] = -twistFrom(A.up, qc); out.twist[2 * A.up + 1] = 0;
    out.twist[2 * A.lo] = 0; out.twist[2 * A.lo + 1] = turn;
  }

  // Head: looks where the board goes, within what a neck allows, and stays closer to level than the back.
  // When the way ahead passes behind his back the head turns over to the other shoulder in its own time.
  const lk = qrotInv(V(), qc, norm(V(), goal.look)), yaw = near(mem.look, 0, clamp(Math.atan2(lk[1], lk[0]), -78 * DEG, 78 * DEG), 0.12), pitch = near(mem.look, 1, clamp(Math.asin(clamp(lk[2], -1, 1)), -50 * DEG, 58 * DEG), 0.12);
  const cp = Math.cos(pitch), fwd = qrot(V(), qc, [cp * Math.cos(yaw), cp * Math.sin(yaw), Math.sin(pitch)]);
  const lvl = V(); mix3(lvl, upC, up, 0.55); norm(lvl, lvl); across(lvl, lvl, fwd, upC);
  const qh = fromColumns(q[I.head], fwd, cross(V(), lvl, fwd), lvl);
  slerp(q[I.neck], qc, qh, 0.45);
  joint(p[I.neck], p[I.chest], qc, B[I.chest].head, B[I.neck].head); joint(p[I.head], p[I.neck], q[I.neck], B[I.neck].head, B[I.head].head);
  mem.fresh = false; mem.trunk[0] = t[0]; mem.trunk[1] = t[1]; mem.trunk[2] = t[2];
  joint(out.hook, H, qp, HIPS, sk.hook); joint(out.eye, p[I.head], qh, B[I.head].head, [0.1, 0, 1.70]);
  return out;
}

/** Skinning data: 17 x 3 rows of [R k | t] for the shader, relative to `origin` offset (dx, dy, dz). */
export function boneMatrices(sk, body, data, dx = 0, dy = 0, dz = 0) {
  const k = sk.scale;
  for (let b = 0; b < sk.bones.length; b++) {
    const [w, x, y, z] = body.q[b], h = sk.bones[b].head, P = body.p[b], o = 12 * b;
    data[o] = k * (1 - 2 * (y * y + z * z)); data[o + 1] = k * 2 * (x * y - w * z); data[o + 2] = k * 2 * (x * z + w * y);
    data[o + 4] = k * 2 * (x * y + w * z); data[o + 5] = k * (1 - 2 * (x * x + z * z)); data[o + 6] = k * 2 * (y * z - w * x);
    data[o + 8] = k * 2 * (x * z - w * y); data[o + 9] = k * 2 * (y * z + w * x); data[o + 10] = k * (1 - 2 * (x * x + y * y));
    data[o + 3] = P[0] + dx - (data[o] * h[0] + data[o + 1] * h[1] + data[o + 2] * h[2]);
    data[o + 7] = P[1] + dy - (data[o + 4] * h[0] + data[o + 5] * h[1] + data[o + 6] * h[2]);
    data[o + 11] = P[2] + dz - (data[o + 8] * h[0] + data[o + 9] * h[1] + data[o + 10] * h[2]);
  }
  return data;
}

// ---- the board and the boom as places to stand on and hold ------------------------------------

/** Deck height and normal (board frame) from the station table. */
export function deckAt(table, x, y, out) {
  const s = table.stations, a = Math.abs(y);
  let i = 1; while (i < s.length - 1 && s[i].x < x) i++;
  const A = s[i - 1], B = s[i], f = clamp((x - A.x) / (B.x - A.x), 0, 1), dx = B.x - A.x;
  const row = (st, c, o) => { const Y = st.y; let j = 1; while (j < Y.length - 1 && Y[j] < c) j++; const w = Y[j] - Y[j - 1] || 1e-6, g = clamp((c - Y[j - 1]) / w, 0, 1); o[0] = st.zt[j - 1] + (st.zt[j] - st.zt[j - 1]) * g; o[1] = clamp((st.zt[j] - st.zt[j - 1]) / w, -0.6, 0.6); };
  const p = [0, 0], q = [0, 0]; row(A, a, p); row(B, a, q);
  out.z = p[0] + (q[0] - p[0]) * f;
  const gx = clamp((q[0] - p[0]) / dx, -0.4, 0.4), gy = (p[1] + (q[1] - p[1]) * f) * (y < 0 ? -1 : 1);
  norm(out.n ??= V(), [-gx, -gy, 1]);
  return out;
}

/**
 * The boom as one loop: `s` is the way along the tube from the boom head, positive on the arm at
 * rig y > 0. `arm` = [[x, y], ...] is the centreline of one arm; `end` the longest reach along it.
 */
export function makeBoomLoop(arm, end = Infinity) {
  const at = [0];
  for (let i = 1; i < arm.length; i++) at.push(at[i - 1] + Math.hypot(arm[i][0] - arm[i - 1][0], arm[i][1] - arm[i - 1][1]));
  const last = Math.min(end, at[at.length - 1]);
  const place = (o, s) => {
    const a = Math.abs(s);
    let i = 1; while (i < at.length - 1 && at[i] < a) i++;
    const u = (a - at[i - 1]) / (at[i] - at[i - 1]), A = arm[i - 1], B = arm[i];
    o[0] = A[0] + (B[0] - A[0]) * u; o[1] = (s < 0 ? -1 : 1) * (A[1] + (B[1] - A[1]) * u); o[2] = 0;
    return o;
  };
  return {
    last,
    /** Way along the tube to the place at distance x behind the mast. */
    sAt(x) { let i = 1; while (i < arm.length - 1 && arm[i][0] < x) i++; const u = clamp((x - arm[i - 1][0]) / (arm[i][0] - arm[i - 1][0]), 0, 1); return Math.min(last, at[i - 1] + (at[i] - at[i - 1]) * u); },
    /** Point and direction of growing s, in the plane of the boom. */
    point(s, pos, dir) {
      // The table is a polygon; the tube is not. The direction turns over a hand's width, or a hand would jump at each corner.
      const a = place(V(), s - 0.05), b = place(V(), s + 0.05), l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      dir[0] = (b[0] - a[0]) / l; dir[1] = (b[1] - a[1]) / l; dir[2] = 0;
      return place(pos, clamp(s, -last, last));
    },
  };
}

// ---- motion -----------------------------------------------------------------------------------

const STEP_TIME = 0.4, SWAP_TIME = 0.55, REACH_TIME = 0.4, CLIMB_TIME = 0.6; // s; letting go takes a limb as long as reaching. DESIGN CHOICES
const STROKE = 4.4, AFLOAT = 0.42; // rad/s of a swimmer's arms; m from his hips up to the water. DESIGN CHOICES

export class RiderMotion {
  /** kit: from makeKit (rider.height, table, straps are read). */
  constructor(skeletonJson, kit) {
    this.sk = makeSkeleton(skeletonJson, kit.rider?.height ?? skeletonJson.height);
    this.kit = kit; this.table = kit.table ?? kit.board;
    this.goal = goalOut(); this.body = bodyOut();
    this.reset();
  }
  reset() { this.fresh = true; this.time = 0; this.off = [0, 0]; this.dive = 0; this.slick = []; }

  /** The drawn strap for a foot; the load point of the simulation lies further out on some boards. */
  strap(which, y) {
    const S = this.table.straps ?? this.kit.straps, d = S.drawn;
    if (!d) return [S[which][0], S[which][1] * Math.sign(y || 1), S[which][2]];
    return d[`strap_${which}_${y > 0 ? 'port' : 'starboard'}`] ?? d[`strap_${which}`];
  }

  /**
   * craft: { pose, info }. rig: { foot:[3] relative to the board origin, world axes; q; boom:[x, y, z] of the
   * boom head in the rig frame; loop; sail: the SailMesh a fallen rider keeps out of, may be left out }. water:
   * height of the sea at the hips relative to the board origin, or null. Everything written to this.body is relative to the board origin, world axes.
   */
  update(craft, rig, dt, water = null) {
    const { pose, info } = craft, B = pose.board, P = pose.rider, { sk, goal } = this;
    const h = [P.hip[0] - B.p[0], P.hip[1] - B.p[1], P.hip[2] - B.p[2]];
    this.aside(h, craft, rig, clamp(dt, 0, 0.1), water);
    if (this.fresh || Math.hypot(h[0] - this.hip[0], h[1] - this.hip[1], h[2] - this.hip[2]) > 1.2) { h[0] -= this.off[0]; h[1] -= this.off[1]; this.off = [0, 0]; this.dive = 0; this.begin(craft, h); }
    dt = clamp(dt, 0, 0.1); this.time += dt;
    const side = pose.sail.side < 0 ? -1 : 1, state = P.state === 'fallen' || P.state === 'waterstart' ? P.state : info.state ?? P.state;
    if (state !== this.state) { this.state = state; this.since = 0; } else this.since += dt;
    const down = state === 'fallen', start = state === 'waterstart', q = B.q;
    const yawOf = Math.atan2(2 * (q[1] * q[2] + q[0] * q[3]), 1 - 2 * (q[2] * q[2] + q[3] * q[3]));
    const heading = info.heading ?? yawOf;
    for (let i = 0; i < 3; i++) this.hip[i] += (h[i] - this.hip[i]) * ease(dt, 0.03);

    // Feet front and rear by place, hands likewise: with the sail to port the right side leads.
    const lead = side > 0 ? RIGHT : LEFT;
    if (side !== this.side) { this.side = side; this.tacking = state === 'tacking'; this.turned = 0; }
    this.turned += dt;

    // ---- facing: square to the boom and a little toward the bow; through the bow in a gybe
    const gx = P.hands[1][0] - P.hands[0][0], gy = P.hands[1][1] - P.hands[0][1], cy = Math.cos(yawOf), sy = Math.sin(yawOf);
    const sheet = Math.max(0, Math.atan2(side * (cy * gy - sy * gx), -(cy * gx + sy * gy))); // boom to centreline, as he sees it from above
    let want = side * clamp(90 * DEG - sheet - 14 * DEG, 25 * DEG, 88 * DEG);
    // With the grips well ahead or astern of him he turns toward them, except while he changes sides.
    const ox = 0.5 * (P.hands[0][0] + P.hands[1][0]) - P.hip[0], oy = 0.5 * (P.hands[0][1] + P.hands[1][1]) - P.hip[1];
    this.toward += ((state === 'gybing' || state === 'tacking' || this.turned < 1.2 ? 0 : 0.7) - this.toward) * ease(dt, 0.25);
    want += clamp(this.toward * smoothstep(0.1, 0.4, Math.hypot(ox, oy)) * wrapPi(Math.atan2(oy, ox) - yawOf - want), -65 * DEG, 65 * DEG);
    let d = wrapPi(want - this.face);
    if (this.tacking && this.turned < 1.5 && d * side > 0) d -= side * TAU; // a tack turns past the stern side, facing the mast
    if (down) { // toward the board and rig
      d = wrapPi(Math.atan2(-this.hip[1], -this.hip[0]) - yawOf - this.face);
    }
    const step = clamp(d * ease(dt, 0.22), -5 * dt, 5 * dt);
    this.face = wrapPi(this.face + step);
    const fa = yawOf + this.face, F = goal.face; F[0] = Math.cos(fa); F[1] = Math.sin(fa); F[2] = 0;
    goal.turn = -0.42 * Math.sin(this.face) * (1 - this.swim);

    // Height of the water above the hips. He follows it a little late, in world height: the board heaves in its own time.
    if (water === null) this.water = this.sea = null;
    else { const z = water + B.p[2]; this.sea = this.sea === null ? z : this.sea + (z - this.sea) * ease(dt, 0.06); this.water = this.sea - B.p[2] - this.hip[2]; }

    // ---- how hard he hangs
    const mass = this.kit.rider?.mass ?? 80, tension = (info.boomTension ?? 300) / (mass * 9.81);
    const hooked = info.hooked ?? tension > 0.25;
    this.pull += (clamp(tension / 0.45, 0, 1) * (hooked ? 0.8 : 1) - this.pull) * ease(dt, 0.25);
    this.hook += ((hooked && !down ? 1 : 0) - this.hook) * ease(dt, 0.12);
    this.swim += ((down ? 1 : 0) - this.swim) * ease(dt, down ? 0.28 : 0.35);
    goal.pull = this.pull * (1 - this.swim);

    this.feet(craft, yawOf, side, lead, state, dt);
    this.hands(craft, rig, side, lead, state, dt);

    // ---- trunk
    const H = this.hip, G = goal.hip, w = this.swim, A = goal.feet, legUp = V();
    for (let i = 0; i < 3; i++) legUp[i] = H[i] - 0.5 * (A[0].p[i] + A[1].p[i]);
    const len = norm(legUp, legUp) && Math.hypot(H[0] - 0.5 * (A[0].p[0] + A[1].p[0]), H[1] - 0.5 * (A[0].p[1] + A[1].p[1]), H[2] - 0.5 * (A[0].p[2] + A[1].p[2]));
    const crouch = clamp((1.0 * sk.scale - len) / 0.4, 0, 1), t = goal.trunk, T = this.time;
    const out = Math.hypot(legUp[0], legUp[1]);
    // Hanging out he keeps the chest up: about halfway between the legs' line and the vertical.
    for (let i = 0; i < 3; i++) t[i] = 0.32 * legUp[i] + (i === 2 ? 0.72 : 0) + F[i] * (0.42 * crouch * (1 - this.pull) + 0.05 - 0.16 * this.pull * (1 - out));
    t[0] += 0.012 * Math.sin(1.7 * T); t[1] += 0.012 * Math.sin(1.31 * T + 1);
    norm(t, t);
    // In the water: nearly upright, chest toward the gear, rolling and nodding with the strokes.
    const st = STROKE * T, roll = 0.20 * Math.sin(st), nod = 0.24 + 0.10 * Math.sin(2 * st + 0.6), float = [nod * F[0] - roll * F[1], nod * F[1] + roll * F[0], 1]; norm(float, float);
    mix3(t, t, float, Math.max(w, start ? this.wet * 0.6 : 0)); norm(t, t);
    G[0] = H[0]; G[1] = H[1]; G[2] = H[2];
    // Treading water he floats with the chin just clear and goes up and down with the waves; the simulated point may lie deeper or higher.
    if (this.water !== null && w > 0) G[2] += w * (this.water - AFLOAT * sk.scale + 0.03 * Math.sin(2 * st));
    G[2] -= this.dive;

    // ---- eyes on the way ahead, into the turn, at the rig while it is being raised
    const course = info.speed > 2 ? wrapPi((info.course ?? heading) - yawOf) : 0;
    let look = clamp(course + clamp((info.yawRate ?? 0) * 0.7, -0.9, 0.9) + side * 0.05, -1.4, 1.4), dip = -0.06 - 0.12 * (state === 'gybing' ? 1 : 0);
    if (down) { look = this.face; dip = 0.1; } else if (start) { look = this.face * 0.8; dip = 0.35; } else if (info.airborne) dip = -0.42;
    this.look += wrapPi(look - this.look) * ease(dt, 0.28); this.dip += (dip - this.dip) * ease(dt, 0.25);
    const la = yawOf + this.look, L = goal.look; L[0] = Math.cos(la) * Math.cos(this.dip); L[1] = Math.sin(la) * Math.cos(this.dip); L[2] = Math.sin(this.dip);

    goal.dt = dt;
    solveBody(sk, goal, this.body);
    return this.body;
  }

  /**
   * The simulated rider is a point without a body and lies under or in the fallen sail as often as not. The drawn
   * one moves sideways out of it (changes `h`): to the nearest water free of sail and board, rather ahead of the mast, and
   * dives under the cloth on his way. While the rig is lifted he keeps off the cloth, on the side he will sail on.
   * Distances, speeds and costs are DESIGN CHOICES.
   */
  aside(h, craft, rig, dt, water) {
    const { pose } = craft, state = pose.rider.state, down = state === 'fallen', start = state === 'waterstart';
    const k = this.sk.scale, R = 0.36 * k, off = this.off, want = [0, 0], near = this.slick; // near: the cloth at the height of his body
    let deep = 0; near.length = 0;
    if ((down || start) && rig.sail && water !== null) {
      const z = Math.max(h[2], water - AFLOAT * k), lo = z - 0.95 * k, hi = z + 0.72 * k, P = V(), v = V();
      const cloth = this.cloth ??= Array.from({ length: 77 }, V);
      for (let n = 0; n < 77; n++) {
        const o = cloth[n]; rig.sail.point((n % 7) / 6, Math.floor(n / 7) / 10, P); qrot(o, rig.q, P);
        for (let i = 0; i < 3; i++) o[i] += rig.foot[i];
        if (o[2] > lo && o[2] < hi) near.push(o);
      }
      const L = this.table.length ?? 2.5, W = 0.5 * (this.table.beam ?? 0.7) + 0.2, q = rig.q, side = pose.sail.side < 0 ? -1 : 1;
      const tilt = side * 2 * (q[2] * q[3] + q[0] * q[1]), under = tilt < -0.5; // tilt: 0 with the sail upright, -1 when it lies flat on his side of it
      /** What a place costs beside the way there; Infinity where the sail or the board is. */
      const cost = (x, y) => {
        for (const o of near) if ((o[0] - x) ** 2 + (o[1] - y) ** 2 < R * R) return Infinity;
        v[0] = x - rig.foot[0]; v[1] = y - rig.foot[1]; v[2] = z - rig.foot[2]; qrotInv(P, q, v);
        const ahead = P[0] < -0.8 * R;
        if (start) return ahead ? 0 : under || side * P[1] > 0.8 * R ? 0.4 : Infinity;
        v[0] = x; v[1] = y; v[2] = 0; qrotInv(P, pose.board.q, v);
        return P[0] > -0.3 && P[0] < L + 0.2 && Math.abs(P[1]) < W ? Infinity : ahead ? 0 : 0.4;
      };
      let best = cost(h[0], h[1]) === Infinity ? Infinity : 0;
      for (let r = 0.1; r < Math.min(best, 3); r += 0.1) for (let i = 0; i < 24; i++) {
        const x = r * Math.cos((i * TAU) / 24), y = r * Math.sin((i * TAU) / 24), c = r + (start ? 0.5 : 1) * Math.hypot(x - off[0], y - off[1]); // under the cloth he does not turn round halfway
        if (c >= best) continue;
        const all = c + cost(h[0] + x, h[1] + y);
        if (all < best) { best = all; want[0] = x; want[1] = y; }
      }
      const up = start ? 1 - smoothstep(0, 0.45, h[2] - water) : 1; want[0] *= up; want[1] *= up;
      for (const o of near) if (o[2] > z && (o[0] - h[0] - off[0]) ** 2 + (o[1] - h[1] - off[1]) ** 2 < 0.6 * R * R) deep = Math.max(deep, (hi + 0.12 - o[2]) * smoothstep(0.4, 0.7, Math.abs(tilt)));
    }
    const x = want[0] - off[0], y = want[1] - off[1], far = Math.hypot(x, y), step = Math.min(far * ease(dt, 0.12), 2.6 * dt) / Math.max(far, 1e-9);
    off[0] += x * step; off[1] += y * step; h[0] += off[0]; h[1] += off[1];
    this.dive += clamp((deep - this.dive) * ease(dt, 0.08), -3 * dt, 3 * dt);
  }

  begin(craft, h) {
    const { pose, info } = craft, side = pose.sail.side < 0 ? -1 : 1;
    this.fresh = false; this.body.mem.fresh = true; this.hip = [...h]; this.side = side; this.state = null; this.since = 9; this.turned = 9; this.tacking = false;
    this.face = side * 62 * DEG; this.pull = 0.5; this.hook = info.hooked ? 1 : 0; this.swim = pose.rider.state === 'fallen' ? 1 : 0; this.wet = 0;
    this.toward = 0.7; this.look = 0; this.dip = -0.12; this.near = {}; this.water = this.sea = null; this.at = [0, 1, 2, 3].map(() => [NaN, 0, 0]);
    this.foot = [0, 1].map(() => ({ p: null, toe: 0, from: V(), toe0: 0, u: 1, lift: 0, on: this.swim ? 0 : 1, up: !this.swim }));
    this.hand = [0, 1].map(() => ({ s: null, from: 0, u: 1, on: this.swim ? 0 : 1, lift: 0 }));
  }

  /** Board-frame place and toe angle wanted for the front (0) or rear (1) foot. */
  footPlace(i, craft, side) {
    const { pose, info } = craft, B = pose.board, o = this.want ??= V(), f = pose.rider.feet[i];
    qrotInv(o, B.q, [f[0] - B.p[0], f[1] - B.p[1], f[2] - B.p[2]]);
    const S = this.table.straps ?? this.kit.straps, name = i ? 'rear' : 'front', load = S[name], ws = -side;
    // On the way to the strap the drawn foot heads for the strap as drawn.
    const near = info.strapped ? 1 : 1 - smoothstep(0.05, 0.28, Math.hypot(o[0] - load[0], Math.abs(o[1]) - load[1]));
    const st = this.strap(name, ws), y = o[1] || 0.02 * ws;
    const x = lerp(o[0], st[0], near), yy = lerp(clamp(y, -0.36, 0.36), st[1], near);
    const free = i ? 80 : 34, strap = i ? S.rearToeDeg ?? 76 : S.frontToeDeg ?? 50;
    return { x, y: yy, toe: side * lerp(free, strap, near) * DEG, near };
  }

  feet(craft, yaw, side, lead, state, dt) {
    const { goal, sk, table } = this, B = craft.pose.board, D = this.deckOut ??= { z: 0, n: V() }, down = state === 'fallen';
    const other = (n) => this.foot[1 - n], k = sk.scale, rel = V();
    for (let n = 0; n < 2; n++) {
      const i = n === lead ? 0 : 1, W = this.footPlace(i, craft, side), f = this.foot[n];
      if (!f.p) { f.p = [W.x, W.y]; f.toe = W.toe; }
      if (f.u >= 1) {
        const far = Math.hypot(W.x - f.p[0], W.y - f.p[1]);
        // Small changes are a slide of the foot, larger ones a step, one foot at a time.
        if (far > 0.07 && (other(n).u >= 0.6 || far > 0.5 && other(n).u > 0.35)) { f.from[0] = f.p[0]; f.from[1] = f.p[1]; f.toe0 = f.toe; f.to = [W.x, W.y, W.toe]; f.u = 0; f.high = clamp(0.05 + 0.16 * far, 0.05, 0.14); }
        else if (far <= 0.07) { const a = ease(dt, 0.12); f.p[0] += (W.x - f.p[0]) * a; f.p[1] += (W.y - f.p[1]) * a; f.toe += (W.toe - f.toe) * a; }
      }
      f.lift = 0;
      if (f.u < 1) {
        f.u = Math.min(1, f.u + dt / STEP_TIME);
        const e = f.u * f.u * (3 - 2 * f.u);
        // The landing place may move while the foot is in the air, but not faster than the foot could follow.
        f.to[0] = chase(f.to[0], W.x, dt); f.to[1] = chase(f.to[1], W.y, dt); f.to[2] = chase(f.to[2], W.toe, dt);
        f.p[0] = lerp(f.from[0], f.to[0], e); f.p[1] = lerp(f.from[1], f.to[1], e); f.toe = lerp(f.toe0, f.to[2], e); f.lift = f.high * Math.sin(Math.PI * f.u);
      }
      const g = goal.feet[n]; deckAt(table, f.p[0], f.p[1], D);
      qrot(g.p, B.q, [f.p[0], f.p[1], D.z + f.lift]); qrot(g.up, B.q, D.n); qrot(g.toe, B.q, [Math.cos(f.toe), Math.sin(f.toe), 0]);
      // Water start: the rear foot goes up first, the front one when the hips are over the board.
      for (let j = 0; j < 3; j++) rel[j] = g.p[j] - this.hip[j];
      const reach = Math.hypot(rel[0], rel[1], rel[2]) / (sk.legReach + 0.10 * k), wet = state === 'waterstart';
      // Once on its way up a foot goes all the way, unless the board drifts off.
      if (down) f.up = false; else if (!f.up) f.up = !wet || (reach < (i ? 1.12 : 0.97) && rel[2] < 0.35 * k); else if (reach > (wet ? 1.4 : 1.6)) f.up = false;
      f.on += clamp((f.up ? 1 : 0) - f.on, -dt / REACH_TIME, dt / (wet ? CLIMB_TIME : REACH_TIME));
      const e = f.on * f.on * (3 - 2 * f.on);
      if (e < 1) { const F = goal.face; this.freeFoot(n, this.hang ??= V()); swingTo(g.p, this.hang, g.p, this.joint(this.sk.legs[n].up, n, -0.1), [0.45 * F[0], 0.45 * F[1], -0.9], e); }
      this.limit(this.at[2 + n], g.p, e, dt);
      g.on = e;
    }
    this.wet = 1 - 0.5 * (goal.feet[0].on + goal.feet[1].on);
  }
  /** Where a shoulder or hip joint is about now: its place against the hips, followed slowly, since the arm it guides moves it in turn. */
  joint(bone, n, up) {
    const p = this.body.p[bone], H = this.body.hip, h = this.hip, k = this.sk.scale, F = this.goal.face, s = n ? -0.17 * k : 0.17 * k, o = this.near[bone] ??= [-F[1] * s, F[0] * s, up * k], e = this.body.mem.fresh ? 0 : ease(this.goal.dt ?? 0, 0.15);
    for (let i = 0; i < 3; i++) o[i] += (p[i] - H[i] - o[i]) * e;
    return [h[0] + o[0], h[1] + o[1], h[2] + o[2]];
  }
  /** A limb without a hold moves no faster against the body than limbs do; the closer to the hold, the more it follows that. */
  limit(m, p, hold, dt) {
    const h = this.hip, d = [p[0] - h[0] - m[0], p[1] - h[1] - m[1], p[2] - h[2] - m[2]], far = Math.hypot(d[0], d[1], d[2]), f = Math.min(1, ((6 + 30 * hold ** 4) * dt) / Math.max(far, 1e-9));
    for (let i = 0; i < 3; i++) { if (hold < 1 && far === far) p[i] = h[i] + m[i] + d[i] * f; m[i] = p[i] - h[i]; }
  }
  /** Where a leg hangs without a board under it: below and behind, treading water. */
  freeFoot(n, o) {
    const F = this.goal.face, s = n ? -1 : 1, k = this.sk.scale, a = 7.2 * this.time + n * Math.PI, w = this.swim;
    const back = -0.16 - 0.30 * w + 0.17 * Math.sin(a) * (0.4 + 0.6 * w), low = -0.90 + 0.12 * w + 0.05 * Math.cos(a), out = s * (0.15 + 0.05 * w);
    o[0] = this.hip[0] + k * (F[0] * back - F[1] * out); o[1] = this.hip[1] + k * (F[1] * back + F[0] * out); o[2] = this.hip[2] + k * low;
    return o;
  }

  hands(craft, rig, side, lead, state, dt) {
    const { goal, sk } = this, { pose } = craft, B = pose.board, down = state === 'fallen', k = sk.scale;
    const pos = this.bp ??= V(), dir = this.bd ??= V(), x = this.hx ??= [0, 0], v = V(), o = V();
    for (let i = 0; i < 2; i++) { const h = pose.rider.hands[i]; qrotInv(v, rig.q, [h[0] - B.p[0] - rig.foot[0], h[1] - B.p[1] - rig.foot[1], h[2] - B.p[2] - rig.foot[2]]); x[i] = v[0]; }
    // Hands a forearm to a shoulder and a half apart, the pair where the simulation pulls.
    let mid = 0.5 * (x[0] + x[1]), half = clamp(0.5 * Math.abs(x[1] - x[0]), 0.19, 0.26) * k;
    mid = Math.max(mid, 0.12 + half);
    for (let n = 0; n < 2; n++) {
      const i = n === lead ? 0 : 1, H = this.hand[n], want = side * rig.loop.sAt(mid + (i ? half : -half));
      if (H.s === null) H.s = want;
      if (H.u >= 1) {
        const change = want * H.s < 0, far = Math.abs(want - H.s);
        // Handing over: the old rear hand goes round the boom head first.
        if ((change && (i === 0 || this.hand[1 - n].u >= 0.75 && this.hand[1 - n].s * want > 0)) || (!change && far > 0.24 && this.hand[1 - n].u >= 1)) { H.from = H.s; H.to = want; H.u = 0; H.round = change; }
        else if (!change) H.s += (want - H.s) * ease(dt, 0.18);
      }
      H.lift = 0;
      if (H.u < 1) {
        H.u = Math.min(1, H.u + dt / (H.round ? SWAP_TIME : 0.3));
        const e = H.u * H.u * (3 - 2 * H.u); H.to = chase(H.to, want, dt); H.s = lerp(H.from, H.to, e); H.lift = Math.sin(Math.PI * H.u);
      }
      rig.loop.point(H.s, pos, dir);
      // Off the tube while it moves: outward and up.
      const l = H.lift * (H.round ? 0.10 : 0.04);
      v[0] = rig.boom[0] + pos[0] - dir[1] * l; v[1] = rig.boom[1] + pos[1] + dir[0] * l; v[2] = rig.boom[2] + 0.3 * l;
      const g = goal.hands[n], s = n ? 1 : -1; // left thumb toward the boom head seen from the side he stands on
      qrot(o, rig.q, v); for (let j = 0; j < 3; j++) g.p[j] = rig.foot[j] + o[j];
      qrot(g.axis, rig.q, [s * dir[0], s * dir[1], 0]);
      // Holding as long as an arm can reach it; the front hand lets go last.
      const S = [this.hip[0], this.hip[1], this.hip[2] + 0.40 * k], far = dist(S, g.p), limit = sk.armReach + (this.state === 'fallen' ? 0.05 : 0.30);
      // Nobody grips a boom behind his back.
      const ahead = ((g.p[0] - S[0]) * goal.face[0] + (g.p[1] - S[1]) * goal.face[1]) / Math.max(far, 0.2);
      const wantOn = down && this.since > (i ? 0.25 : 0.6) ? 0 : far < limit && ahead > (H.on > 0.9 ? -0.6 : -0.1) ? 1 : 0;
      H.on += clamp(wantOn - H.on, -dt / REACH_TIME, dt / REACH_TIME);
      const e = H.on * H.on * (3 - 2 * H.on);
      if (e < 1) this.freeHand(n, g, 1 - e);
      this.limit(this.at[n], g.p, e, dt);
      g.on = e * (1 - 0.6 * H.lift); g.pole = 0;
    }
  }
  /** Sculling in the water, or arms out for balance. */
  freeHand(n, g, w) {
    const F = this.goal.face, s = n ? -1 : 1, k = this.sk.scale, a = STROKE * this.time + n * 1.9;
    const fwd = 0.40 + 0.10 * Math.cos(a), out = s * (0.34 + 0.13 * Math.sin(a)), up = lerp(0.42, 0.20, this.swim) + 0.04 * Math.sin(2 * a);
    const p = [this.hip[0] + k * (F[0] * fwd - F[1] * out), this.hip[1] + k * (F[1] * fwd + F[0] * out), this.hip[2] + k * up];
    if (this.water !== null && this.swim > 0) { // swimming: round and round, forward above the water and back below it
      const q = this.swim, r = 0.5 + 0.5 * Math.sin(a), reach = q * k * 0.16 * Math.cos(a);
      p[0] += reach * F[0]; p[1] += reach * F[1]; p[2] = lerp(p[2], this.hip[2] + this.water - this.dive - 0.10 + 0.26 * r, q);
      let near = 0; for (const o of this.slick) near = Math.max(near, 0.30 - Math.hypot(o[0] - p[0], o[1] - p[1]));
      const x = this.hip[0] - p[0], y = this.hip[1] - p[1], l = Math.hypot(x, y), back = (q * clamp(1.3 * near, 0, Math.max(l - 0.36 * k, 0))) / Math.max(l, 0.1); p[0] += x * back; p[1] += y * back; // short strokes beside the sail
    }
    // Palms down, thumbs inward.
    const axis = [F[1] * s, -F[0] * s, 0];
    swingTo(g.p, p, g.p, this.joint(this.sk.arms[n].up, n, 0.42), [0.7 * F[0] - s * F[1], 0.7 * F[1] + s * F[0], -0.2], 1 - w); mix3(g.axis, g.axis, axis, w); norm(g.axis, g.axis);
  }
}
