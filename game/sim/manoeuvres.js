// Turns and jumps: what the sailor does when he is not just sailing along. (Pumping is in rider.js; a wave is ridden with the ordinary steering.)
//
// Everything here is skill: plans for feet, hips, rig and sheet, and the reflexes that hold them.
// The only thing it can do to the craft is to set the forces of the seven elements of rider.js
// (legs, ankles, arms, hands, sheet), within the same limits of strength. Every gain, angle and
// time is a DESIGN CHOICE, tuned on this model; nothing here is evidence about sailors.
//
// A turn needs reflexes of its own: he walks round the mast, so the hands act square to the arms
// wherever he stands, not along the board, and the sail is let go and caught again. Forces are
//     f = what statics ask for with the loads felt now - K (deviation from the plan)
// with K from the same regulator as in craft.js, practised in poses of a turn.
import { clamp, lerp, smoothstep, wrapPi, DEG } from './math.js';
import { Craft, STILL, FIRST, readState, writeState, regulator, eliminate, matrix, SUBSTEP } from './craft.js';
import { ACT, FRONT, REAR, ANKLE, LINE, ARMS, HAND, SHEET, STRENGTH } from './rider.js';

const G = 9.81;
const toward = (x, goal, step) => (x < goal ? Math.min(goal, x + step) : Math.max(goal, x - step));

/** Habits of the turns, where the search for each began; what it found is in SCHOOL and in the plans. Lengths m, times s, angles rad unless named otherwise. */
export const TURN = {
  off: 0.36,            // boom to hips across, arms bent
  reach: 0.45,          // boom ahead of or behind the hips
  aside: 0.3,           // share of the steering that moves the rig across: his arms are short that way
  statics: 0.15,        // lag of the balance he feels
  heelSum: 0.5, heelNow: -0.25, trimSum: 0.5, trimNow: 2, trimFree: [1, 6], // m/s per rad, m per rad: how a lasting heel or trim moves his weight
  step: 1.7, hips: 1.3, // m/s
  across: 3, under: 1.5, // 1/s, feet follow the pressure under them, and a falling body
  leeward: 25, windward: 20, // degrees, the furthest he lets the mast lean
  upright: 7, raked: 14, rakeRate: 1, leanRate: 1.5, // degrees aft when nothing is asked of the rig, slow and planing; rad/s
  drift: 0.6,
  inward: 0.7,          // share of the pull of the turn he meets by leaning in
  ease: 0.3,            // s, how fast he gives in to a new rate of turn
  steer: 0.6,           // m, the most the rig is moved to steer, at the boom
  yaw: 12, steerGain: 15, steerSum: 15, windup: 30, // N m per m/s rad/s, per rad/s, per rad: the moment he wants; over the pull it gives how far
  feel: 0.03,           // s, how fresh the loads are that he answers
  sheetRate: 9,         // 1/s
};

// ---- reflexes ---------------------------------------------------------------------------

/** Directions of the elements when the hands act square to the arms, wherever he stands around the mast. */
function directions(r, c) {
  const { elements: E, s } = c, k = r.k, { cy, sy } = k, side = r.side, D = k.dir, Da = k.reach, rf = s.rf, arms = E[ARMS], hand = E[HAND], sh = E[SHEET];
  const cl = -side * Math.cos(k.lean), t = r.tmp[5]; t[0] = -sy * cl; t[1] = cy * cl; t[2] = -Math.sin(k.lean);
  r.leg(E[FRONT], 0); r.leg(E[REAR], 1); r.post(E[ANKLE], t); r.pull(E[LINE], D, rf, false);
  const up = r.torso / Math.max(k.L, 0.4), ex = r.tmp[2], across = r.Jp, fore = r.Jx, h = r.tmp[4];
  ex[0] = cy; ex[1] = sy; ex[2] = 0;
  const l = Math.max(Math.hypot(D[0], D[1]), 0.15);
  h[0] = (side * D[1]) / l; h[1] = (-side * D[0]) / l; h[2] = 0;
  r.post(across, t); r.post(fore, ex);
  for (const [e, d] of [[arms, Da], [hand, h]]) { // forces at the shoulders, levered to the hips through the deck, as in rider.js
    r.pull(e, d, rf, true);
    const a = -(d[0] * t[0] + d[1] * t[1] + d[2] * t[2]) * up, b = -(d[0] * cy + d[1] * sy) * up;
    for (let i = 0; i < 12; i++) e.J[i] += a * across.J[i] + b * fore.J[i];
  }
  sh.J.fill(0);
  for (let i = 0; i < 3; i++) { const e = side * c.Rr[3 * i + 2]; sh.J[3 + i] = -e; sh.J[6 + i] = e; }
}

/** Least forces F (front, rear, ankle, arms, hand, sheet) that give rig and hips the accelerations wanted (`acc`, 12). */
const A7 = Array.from({ length: 6 }, () => new Float64Array(7)), AT = Array.from({ length: 6 }, () => new Float64Array(7));
function statics(c, acc, free, F) {
  const E = c.elements, { M, b } = c, z = [c.Rr[2], c.Rr[5], c.Rr[8]];
  // Moments in N m and forces in N count alike. With the sail free nothing can be asked about its turning.
  for (let i = 0; i < 6; i++) {
    let rhs = -b[6 + i]; for (let j = 0; j < 12; j++) rhs += M[12 * (6 + i) + j] * acc[j];
    for (let n = 0; n < 6; n++) A7[i][n] = E[ACT[n]].J[6 + i];
    A7[i][6] = rhs;
  }
  if (free) for (let n = 0; n < 7; n++) { const d = z[0] * A7[0][n] + z[1] * A7[1][n] + z[2] * A7[2][n]; for (let i = 0; i < 3; i++) A7[i][n] -= d * z[i]; }
  for (let i = 0; i < 6; i++) for (let j = 0; j < 7; j++) { let s = 0; for (let k = 0; k < 6; k++) s += A7[k][i] * A7[k][j]; AT[i][j] = s + (i === j ? 2e-3 : 0); }
  if (free) { AT[5].fill(0); for (let i = 0; i < 6; i++) AT[i][5] = 0; AT[5][5] = 1; }
  for (let i = 0; i < 6; i++) {
    const d = 1 / AT[i][i];
    for (let r = i + 1; r < 6; r++) { const f = AT[r][i] * d; if (f) for (let j = i; j < 7; j++) AT[r][j] -= f * AT[i][j]; }
  }
  for (let i = 5; i >= 0; i--) { let s = AT[i][6]; for (let j = i + 1; j < 6; j++) s -= AT[i][j] * F[j]; F[i] = s / AT[i][i]; }
}

/** Poses he practises, side +1, in light air: hips from the mast foot (x, y), mast aft and to windward (degrees), speed m/s. */
export const POSES = {
  beside: { x: -0.2, y: -0.12, rake: 8, lean: -14, trim: 1, speed: 0.5 },
  front: { x: -0.05, y: 0, rake: 26, lean: 0, trim: -1, speed: 0.5 },
  aft: { x: -0.4, y: 0, rake: -4, lean: 0, trim: 1.5, speed: 0.5 },
  // on the plane, feet about the straps
  run: { x: -0.35, y: -0.05, rake: 8, lean: -13, trim: 3, z: -0.07, speed: 8.5 },
  runAft: { x: -0.45, y: 0, rake: -3, lean: 0, trim: 3, z: -0.07, speed: 8.5 },
};
// What a deviation is worth, and what a force costs: see WORTH and EFFORT in craft.js. Course and drift are left to the plan.
const WORTH = [1e3, 0.2, 0.12, 1e3, 1e3, 5, 3, 3, 1e3, 0.2, 0.2, 1e3, 1.5, 1.5, 1e3, 0.1, 0.08, 0.12, 0.8, 0.7, 0.8];
const EFFORT = [540, 300, 200, 200, 270, 1e3];
const SPRING = 30, DAMP = 8; // N m/rad, N m s: holds the free sail's angle during practice
/** Each turn is learned by itself: its poses, weights and habits. */
export const SCHOOL = {
  tack: { poses: ['beside', 'front', null, null, null],
    worth: [1e3, 0.233, 0.153, 1e3, 1e3, 4.27, 3.66, 4.39, 597, 0.219, 0.102, 1e3, 1.79, 1.33, 1e3, 0.148, 0.0611, 0.104, 0.723, 0.776, 0.493],
    effort: [354, 277, 232, 182, 200, 1e3],
    habits: { ...TURN, off: 0.222, reach: 0.503, aside: 0.00629, statics: 0.348, heelSum: 0.00511, heelNow: -0.136, trimSum: 0.504, trimNow: 1.77, step: 1.22, hips: 0.882, across: 4.2, under: 0.767, leeward: 3.77, windward: 11.6, upright: 5.73, raked: 6.53, rakeRate: 0.82, leanRate: 2.5, drift: 0.35, inward: 0.973, ease: 0.416, steer: 0.855, yaw: 9.21, steerGain: 20.1, steerSum: 39.2, windup: 56.9, feel: 0.0269, sheetRate: 16.6, trimFree: [1, 10] } },
  brake: { poses: ['beside', null, 'aft', 'run', null], worth: [...WORTH], effort: [...EFFORT],
    habits: { ...TURN, off: 0.278, reach: 0.083, aside: 0.192, statics: 0.189, heelSum: 0.132, heelNow: -0.216, trimSum: 0.228, trimNow: 2.3, step: 0.463, hips: 0.823, across: 3.21, under: 0.904, leeward: 29.9, windward: 14.4, upright: 6.23, raked: 8.88, rakeRate: 1.01, leanRate: 1.39, drift: 0.84, inward: 0.604, ease: 0.36, steer: 0.551, yaw: 6.57, steerGain: 12.6, steerSum: 19.7, windup: 23.6, feel: 0.013, sheetRate: 12.8, trimFree: [1, 6] } },
  pivot: { poses: ['beside', null, 'aft', null, null], worth: [...WORTH], effort: [...EFFORT],
    habits: { ...TURN, off: 0.258, reach: 0.21, aside: 0.244, statics: 0.131, heelSum: 0.383, heelNow: -0.196, trimSum: 0.179, trimNow: 1.88, step: 0.775, hips: 1.51, across: 3.53, under: 1.26, leeward: 18.9, windward: 16.1, upright: 5.74, raked: 12.6, rakeRate: 1.28, leanRate: 1.4, drift: 0.475, inward: 0.796, ease: 0.35, steer: 0.537, yaw: 12.1, steerGain: 12.4, steerSum: 16.5, windup: 23.5, feel: 0.0188, sheetRate: 12.7, trimFree: [1, 6] } },
  carve: { poses: ['beside', null, 'aft', 'run', 'runAft'], worth: [...WORTH], effort: [...EFFORT], habits: { ...TURN } },
};
const WAY = [0, 1, 2, 0, 2]; // of those poses: beside, ahead of, behind the mast

const known = new WeakMap();
export const forget = (kit) => known.delete(kit);
/** Gains for a turn with this kit: worked out once, a tenth of a second for each pose. */
export const practised = (kit, name) => {
  let g = known.get(kit); if (!g) known.set(kit, (g = {}));
  const S = SCHOOL[name]; return (g[name] ??= S.poses.map((p) => (p ? practise(kit, POSES[p], S.worth, S.effort) : null)));
};

/** For the loading screen: without it the first gybe and the first tack with a kit each cost a visible pause. */
export const prepare = (kit) => { for (const name of ['tack', 'pivot', 'brake']) practised(kit, name); };

/** Gains (6 x 21) for a pose with an empty sail, as `practise` in craft.js does it for sailing. */
function practise(kit, pose, worth, effort) {
  const wind = { at(x, y, z, t, o) { o[0] = 0; o[1] = 1.5; o[2] = 0; return o; } };
  const c = new Craft({ kit, sea: STILL, wind, heading: -90 * DEG, side: 1, speed: pose.speed, restart: false, practice: false });
  const r = c.rider, n = FIRST + 3 * c.sState.n + 2, F = new Float64Array(6), dt = SUBSTEP, m = kit.mast.x, half = 0.5 * kit.rider.stance;
  const X = m + pose.x, fx = Math.min(X + 0.02, m + 0.08);
  r.stance = 0; r.strapped = 0; r.xg = 0.05;
  r.feet[0] = [fx + half, pose.y, 0]; r.feet[1] = [fx - half, pose.y, 0]; for (const f of r.feet) f[2] = r.deck(f[0], f[1]);
  let turn0 = null;
  r.control = () => {
    r.sense(c, dt); directions(r, c);
    const E = c.elements; E[LINE].on = false;
    for (let i = 0; i < 6; i++) { const e = E[ACT[i]]; e.on = true; e.fc = F[i]; e.kd = 0; e.lo = -1e9; e.hi = 1e9; }
    turn0 ??= r.k.sheet; E[SHEET].fc = SPRING * (r.k.sheet - turn0) + DAMP * r.k.sheetRate; E[SHEET].kd = DAMP;
  };
  const next = (x) => { writeState(c, x); c.fState.vent = 0; c.dry = 0; c.substep(null, dt); return readState(c, new Float64Array(n)); };
  const x = readState(c, new Float64Array(n)), own = [0, 16, 17, 5], net = [6, 8, 7, 5], span = [0.03, 0.05, 0.05, 0.15];
  x[2] = pose.trim * DEG; if (pose.z) x[0] = pose.z; x[3] = 0; x[10] = pose.rake * DEG; x[11] = pose.lean * DEG; x[12] = 0; x[16] = X; x[17] = pose.y; x[18] = r.feet[0][2] + 0.94 * r.legLong;
  const acc = new Float64Array(12);
  const hold = (x) => { // statics in state x, into F
    writeState(c, x); c.fState.vent = 0; c.kinematics(); r.sense(c, dt); turn0 = r.k.sheet; c.substep(null, dt);
    writeState(c, x); c.kinematics(); r.sense(c, dt); directions(r, c); statics(c, acc, true, F); return F;
  };
  const left = (x) => { hold(x); const y = next(x); return net.map((i) => (y[i] - x[i]) / dt); };
  let y = left(x), rest = Math.hypot(...y);
  for (let it = 0; it < 30 && rest > 1e-3; it++) {
    const J = net.map((_, i) => Float64Array.from([0, 0, 0, 0, -y[i]])), old = x.slice();
    own.forEach((j, a) => { const b = x.slice(); b[j] += 1e-3; left(b).forEach((v, i) => { J[i][a] = (v - y[i]) * 1e3; }); });
    const d = eliminate(J, 4);
    let k = 1; // half the step until it helps: a board near its limits bends the curve
    for (; k > 0.02; k *= 0.5) {
      own.forEach((j, a) => { x[j] = old[j] + k * clamp(d[a][0], -span[a], span[a]); });
      const n = left(x), size = Math.hypot(...n); if (size < rest) { y = n; rest = size; break; }
    }
    if (k <= 0.02) { x.set(old); break; }
  }
  left(x);
  const A = matrix(n, n), B = matrix(n, 6), step = (j) => (j < 4 || (j > 9 && j < 13) || (j > 15 && j < 19) || j >= FIRST ? 1e-3 : 3e-3);
  for (let j = 0; j < n; j++) { const a = x.slice(), b = x.slice(), e = step(j); a[j] += e; b[j] -= e; const fa = next(a), fb = next(b); for (let i = 0; i < n; i++) A[i][j] = (fa[i] - fb[i]) / (2 * e); }
  for (let j = 0; j < 5; j++) { F[j] += 5; const a = next(x); F[j] -= 10; const b = next(x); F[j] += 5; for (let i = 0; i < n; i++) B[i][j] = (a[i] - b[i]) / 10; }
  const Q = matrix(n, n); for (let j = 1; j < FIRST; j++) Q[j][j] = 1 / worth[j - 1] ** 2; Q[0][0] = 11;
  const K = regulator(A, B, Q, effort.map((e) => 1 / (e * e))), out = new Float64Array(126);
  for (let i = 0; i < 6; i++) for (let j = 0; j < 21; j++) out[21 * i + j] = K[i][j + 1] * (j === 4 || j === 16 || j === 19 ? -1 : 1);
  // In use the statics are taken where he is, not where the plan is: take that difference out again.
  for (const j of [1, 2, 9, 10, 15, 16, 17]) {
    const a = x.slice(), b = x.slice(); a[j + 1] += 2e-3; b[j + 1] -= 2e-3;
    const fa = hold(a).slice(), fb = hold(b).slice(); for (let i = 0; i < 5; i++) out[21 * i + j] += ((fa[i] - fb[i]) / 4e-3) * (j === 16 ? -1 : 1);
  }
  out.rest = rest; out.pose = { x: x[16] - m, y: x[17], z: x[0] };
  return out;
}

/** The plan of a turn, in the level frame that turns with the board; lengths from the board's origin. */
const makePlan = () => ({
  free: false,          // the sail is let go: hands on the mast, clew where the wind puts it
  aoa: 10 * DEG, boom: null, // angle of attack wanted, or a boom angle
  turn: 0,              // rad/s, positive to port
  heel: 0, trim: null,  // rad, starboard rail down; bow up
  place: null, placed: 0, // where along the board he walks to, and how much of that counts against the balance of the pull
  rig: null, held: 0,   // [aft, to port] of the mast in rad, and how much of that counts against bent arms
  bow: null,            // degrees, bow this high is too high; null: his habit
  spread: 0,            // m, rear foot to port and front foot to starboard of the middle
  crouch: 0, steer: 1, shift: 0, // m, weight fore and aft of the balance
});

/** The first moments: s, and the share of his usual pace. */
export const BEGIN = { over: 0.8, pace: 0.4 };

/** Reflexes during a turn. */
export class Reflexes {
  constructor(c, name) {
    this.r = c.rider; this.K = practised(c.kit, name); this.T = SCHOOL[name].habits; this.plan = makePlan(); this.dev = c.rider.dev;
    this.F = new Float64Array(6); this.acc = new Float64Array(12); this.a = [0, 0];
    this.start(c);
  }
  start(c) {
    const r = this.r, k = r.sense(c); this.Mx = this.My = this.Fx = this.Fy = 0; this.fresh = true;
    this.level = null; this.age = 0;
    this.ix = this.iy = 0; this.turnI = 0; this.wz = this.turn = c.w[2]; this.hip = [k.hip[0], k.hip[1]]; this.xg = r.xg; this.stepX = r.brace ?? 0; this.footY = 0.5 * (r.feet[0][1] + r.feet[1][1]);
    this.trim = Math.asin(clamp(c.Rb[6], -1, 1)); this.legs = r.k.L; this.v = [c.v[0], c.v[1]]; this.a = [0, 0]; this.rake = k.rake; this.lean = k.mastLean;
  }

  control(c, dt) {
    const r = this.r, k = r.sense(c, dt), P = this.plan, T = this.T, { elements: E, kit, sOut, s } = c, S = r.strength, side = r.side, ws = -side, m = r.m, { cy, sy } = k, lag = (t) => Math.min(1, dt / t);
    const { v, w, wr, vh } = c, R = c.Rb, X = this.dev, L = (x, y) => cy * x + sy * y, N = (x, y) => -sy * x + cy * y, zb = kit.sail.boomHeight;
    const rate = (J) => { let q = 0; for (let i = 0; i < 3; i++) q += J[i] * v[i] + J[3 + i] * w[i] + J[6 + i] * wr[i] + J[9 + i] * vh[i]; return q; };
    const e0 = E[FRONT], e1 = E[REAR], ankle = E[ANKLE], arms = E[ARMS], hand = E[HAND], sh = E[SHEET], aloft = c.dry > 0;
    const load = Math.max(e0.f, 0) + Math.max(e1.f, 0), mg = m * G;

    // --- what he feels: pull and moments of the sail about the mast foot, and how the whole is being accelerated
    const M = sOut.M, cr = s.cr, rg = kit.rig.mass * G, q = this.fresh ? 1 : lag(T.statics);
    const Mx = M[0] - cr[1] * rg, My = M[1] + cr[0] * rg;
    this.Mx += (L(Mx, My) - this.Mx) * q; this.My += (N(Mx, My) - this.My) * q;
    this.Fx += (L(sOut.F[0], sOut.F[1]) - this.Fx) * q; this.Fy += (N(sOut.F[0], sOut.F[1]) - this.Fy) * q;
    // Where his weight belongs on the plane he knows from the moment before the turn.
    if (this.level === null) this.level = clamp(k.hip[0] + this.My / mg, r.strapX[1] + 0.2, r.level);
    const speed = Math.hypot(v[0], v[1]); this.wz += (w[2] - this.wz) * lag(0.1);
    const fwd = L(v[0], v[1]), centre = clamp(this.wz * fwd, -8, 8); // m/s², toward port
    const deck = 0.5 * (k.foot[0][2] + k.foot[1][2]), trim = Math.asin(clamp(R[6], -1, 1)), heel = Math.atan2(R[7], R[8]);

    // --- steering: the rig goes square to its own pull, which turns the board without changing the pull
    this.age += dt; const begun = smoothstep(0, BEGIN.over, this.age);
    this.turn += ((P.free ? this.wz : P.turn * begun) - this.turn) * lag(T.ease); // with the sail let go he has nothing to steer with and lets her swing
    const miss = this.turn - this.wz; this.turnI = P.free ? this.turnI * (1 - lag(0.3)) : clamp(this.turnI + T.steerSum * miss * dt, -T.windup, T.windup);
    const pull = Math.hypot(this.Fx, this.Fy), turn = clamp((T.yaw * speed * this.turn + T.steerGain * miss + this.turnI) / Math.max(pull, 25), -T.steer, T.steer) * smoothstep(5, 30, pull) * P.steer;
    const dx = (turn * this.Fy) / Math.max(pull, 1), dy = (-turn * (P.aside ?? T.aside) * this.Fx) / Math.max(pull, 1);

    // --- hips: where rig, water and the turn are balanced by his weight
    const heelMiss = heel - P.heel; this.iy = clamp(this.iy + T.heelSum * heelMiss * dt, -0.25, 0.25);
    // Under way the board takes the trim it likes; he moves only when bow or tail go under.
    this.trim += (trim - this.trim) * lag(0.6);
    const trimGoal = P.trim ?? this.trim, tilt = trim - clamp(trim, -T.trimFree[0] * DEG, (P.bow ?? T.trimFree[1]) * DEG); this.ix = clamp(this.ix + T.trimSum * tilt * dt, -0.3, 0.3);
    const zh = k.hip[2], finX = c.fOut.M[0];
    const by = (this.Mx + finX) / mg + (T.inward * zh * clamp(this.turn * fwd, -8, 8)) / G + this.iy + T.heelNow * clamp(heelMiss, -0.4, 0.4), bx = lerp(r.level, this.level, smoothstep(3.5, 6.5, fwd)) - this.My / mg + this.ix;
    const w1 = P.place ? P.placed : 0, lift = T.trimNow * clamp(tilt, -0.1, 0.15), gx = clamp((w1 ? lerp(bx, P.place, w1) : bx) + lift + P.shift, r.strapX[1], kit.mast.x + 0.35), gy = clamp(by, -0.95, 0.95);
    const walk = T.hips * lerp(BEGIN.pace, 1, begun) * dt; this.hip[0] = toward(this.hip[0], gx, walk); this.hip[1] = toward(this.hip[1], gy, walk);
    this.legs = toward(this.legs, lerp(0.95 * r.legLong, r.legShort, P.crouch), 1.2 * dt);

    // --- feet: under the pressure, and under a falling body
    const over = k.hip[0] - this.hip[0] + k.hv[0] / 3.1, ovy = k.hip[1] - this.hip[1] + k.hv[1] / 3.1, st = kit.rider.stance;
    const lat = this.fresh ? 0 : ankle.f * k.L / Math.max(load, 200); // offset of the pressure from the feet, windward negative
    this.footY = clamp(this.footY + (-ws * T.across * clamp(lat, -0.1, 0.1) + T.under * ovy) * dt, -0.7 * r.strapY[0] - 0.05, 0.7 * r.strapY[0] + 0.05);
    this.stepX = clamp(this.stepX + (T.across * 0.3 * (r.share - 0.5) * st + T.under * over) * dt, -0.35, 0.35);
    if (load > 50) r.share += (clamp(Math.max(e0.f, 0) / load, 0.05, 0.95) - r.share) * lag(0.15);
    const mid = clamp(this.hip[0] + this.stepX, r.strapX[1] + 0.25, kit.mast.x + 0.1);
    r.strapped = 0; r.stance = 0; r.hooked = false; r.hung = 0;
    for (let i = 0; i < 2; i++) { const f = r.feet[i]; f[0] = toward(f[0], mid + (0.5 - i) * st, T.step * dt); f[1] = toward(f[1], this.footY + (i ? 1 : -1) * P.spread, T.step * dt); f[2] = r.deck(f[0], f[1]); }

    // --- rig: at bent arms beside him, or where the plan wants it
    const hw = P.rig ? P.held : 0, y = ws * k.hip[1], outY = ws * this.hip[1];
    let rake = lerp(T.upright, T.raked, smoothstep(3.5, 6.5, speed)) * DEG - dx / zb;
    const fore = (k.grip[0] * cy + k.grip[1] * sy - k.hip[0]) / zb; rake = clamp(rake, k.rake + fore - T.reach / zb, k.rake + fore + T.reach / zb);
    const lean = k.mastLean - (k.off + y - (outY - T.off) - ws * dy) / zb; // windward
    const rk = hw ? lerp(rake, P.rig[0], hw) : rake, ln = clamp(hw ? lerp(lean, ws * P.rig[1], hw) : lean, -T.leeward * DEG, T.windward * DEG);
    this.rake = toward(this.rake, rk, T.rakeRate * dt); this.lean = toward(this.lean, ln, T.leanRate * dt);

    // --- deviations, as in rider.js
    const hvx = vh[0] - v[0], hvy = vh[1] - v[1], wz = this.wz, xf = 0.5 * (k.foot[0][0] + k.foot[1][0]), yf = 0.5 * (k.foot[0][1] + k.foot[1][1]);
    const hz = deck + Math.sqrt(Math.max(this.legs ** 2 - (this.hip[1] - yf) ** 2 - (this.hip[0] - xf) ** 2, 0.25));
    const vy = ws * N(v[0], v[1]); if (this.fresh) this.drift = vy; this.drift += (vy - this.drift) * lag(T.drift); // sideways drift he takes as normal
    X[0] = 0; X[1] = trim - trimGoal; X[2] = side * heelMiss; X[3] = 0; X[4] = vy - this.drift; X[5] = v[2];
    X[6] = side * L(w[0], w[1]); X[7] = N(w[0], w[1]); X[8] = side * (w[2] - this.turn);
    X[9] = k.rake - this.rake; X[10] = k.mastLean - this.lean; X[11] = 0; X[12] = side * L(wr[0], wr[1]); X[13] = N(wr[0], wr[1]); X[14] = 0;
    X[15] = k.hip[0] - this.hip[0]; X[16] = y - outY; X[17] = k.hip[2] - hz;
    X[18] = L(hvx, hvy) + wz * k.hip[1]; X[19] = ws * (N(hvx, hvy) - wz * k.hip[0]); X[20] = vh[2] - v[2];

    // --- forces: statics for the loads felt now, then the feedback
    directions(r, c); E[LINE].on = false;
    const ax = -sy * centre, ay = cy * centre, acc = this.acc; acc.fill(0); acc[0] = acc[9] = ax; acc[1] = acc[10] = ay;
    const F0 = this.F1 ?? (this.F1 = new Float64Array(6)), F = this.F; statics(c, acc, P.free, F0);
    for (let i = 0; i < 6; i++) F[i] += (clamp(F0[i], -600, 1400) - F[i]) * (this.fresh ? 1 : lag(T.feel));
    // Gains by where he stands: beside, ahead of or behind the mast. What the hands do is blended as a push along
    // and across the board, for arms and hands act in directions that turn with him.
    const D = k.dir, dh = Math.max(Math.hypot(D[0], D[1]), 0.1), ux = L(D[0], D[1]) / dh, uy = N(D[0], D[1]) / dh, wf = ux < 0 ? ux * ux : 0, wa = ux > 0 ? ux * ux : 0;
    const soft = aloft ? 0.5 : 1, K5 = this.K, fast = K5[3] ? smoothstep(3.5, 6, speed) : 0, share5 = this.w5 ?? (this.w5 = new Float64Array(5)), B = this.B ?? (this.B = new Float64Array(5));
    const f1 = K5[1] ? wf : 0, a1 = K5[2] ? wa : 0; share5[0] = (1 - f1 - a1) * (1 - fast); share5[1] = f1 * (1 - fast); share5[2] = a1 * (1 - fast); share5[3] = (K5[4] ? 1 - wa : 1) * fast; share5[4] = K5[4] ? wa * fast : 0; B.fill(0);
    for (let g = 0; g < 5; g++) {
      const K = K5[g], share = share5[g], way = WAY[g]; if (share < 1e-3) continue;
      const y = this.y5 ?? (this.y5 = new Float64Array(5));
      for (let i = 0; i < 5; i++) { let f = 0; for (let j = 1, n = 21 * i; j < 21; j++) if (X[j] !== 0) f -= K[n + j] * X[j]; y[i] = share * soft * f; }
      for (let i = 0; i < 3; i++) B[i] += y[i];
      if (way === 0) { B[3] += y[4]; B[4] += side * y[3]; } else if (way === 1) { B[3] -= y[3]; B[4] += side * y[4]; } else { B[3] += y[3]; B[4] -= side * y[4]; }
    }
    for (let i = 0; i < 5; i++) { const e = E[ACT[i]]; e.on = true; e.kd = 0; e.fc = F[i] + (i < 3 ? B[i] : i === 3 ? B[3] * ux + B[4] * uy : side * (B[3] * uy - B[4] * ux)); }
    this.limits(c, dt, load, rate, aloft);

    // --- sheet: to the angle of attack wanted, or let go
    const boom = kit.sail.boom;
    if (P.free) { sh.on = false; r.xg = toward(r.xg, 0, 1.2 * dt); } else {
      const aoa = -side * sOut.info.aoa, err = P.boom === null ? clamp(P.aoa - aoa, -0.4, 0.4) : clamp(wrapPi(k.sheet - P.boom), -0.6, 0.6), Iz = kit.rig.inertia.zz + kit.sail.added.mxx, o = T.sheetRate;
      const grip = smoothstep(0, 0.18 * boom, r.xg); // near the mast the hands have no lever on the boom
      sh.on = true; sh.fc = F[5] + Iz * (o * o * err + 2 * o * k.sheetRate); sh.kd = 2 * o * Iz; sh.hi = STRENGTH.HAND_COUPLE * S * grip * (aloft ? 0.5 : 1); sh.lo = -sh.hi;
      const mz = c.Rr, Fy = arms.f * (k.reach[0] * mz[1] + k.reach[1] * mz[4] + k.reach[2] * mz[7]);
      if (r.xg < 0.18 * boom) r.xg = toward(r.xg, 0.18 * boom, 1.2 * dt);
      else if (Math.abs(Fy) > 40) r.xg = clamp(r.xg + clamp((side * sh.f) / Fy / 0.2, -1.2, 1.2) * dt, 0.18 * boom, 0.62 * boom);
      else r.xg = toward(r.xg, 0.22 * boom, 0.4 * dt);
    }
    this.fresh = false;
    const effort = Math.hypot(Math.min(arms.f, 0), hand.f) / (STRENGTH.ARM_PULL * S); this.tire(effort, dt);
    r.hold += (Math.max(effort / (1 - 0.6 * r.fatigue), 0) - r.hold) * lag(0.12);
    return E;
  }

  tire(effort, dt) { const r = this.r, T = STRENGTH; r.fatigue = clamp(r.fatigue + dt * (effort > 0.25 ? (T.TIRE * (effort - 0.25)) / 0.75 : -T.RECOVER), 0, 1); }

  /** The limits of rider.js, feet out of the straps. */
  limits(c, dt, load, rate, aloft) {
    const r = this.r, k = r.k, E = c.elements, T = STRENGTH, S = r.strength, tired = 1 - 0.6 * r.fatigue, arms = E[ARMS], hand = E[HAND], ankle = E[ANKLE];
    const room = ((T.ANKLE_ARM + T.STRADDLE) * load) / Math.max(k.L, 0.4); ankle.lo = -room; ankle.hi = room;
    r.setLeg(E[FRONT], k.len[0], 0, T.LEG_PUSH * S, rate, dt); r.setLeg(E[REAR], k.len[1], 0, T.LEG_PUSH * S, rate, dt);
    arms.lo = -T.ARM_PULL * S * tired; arms.hi = T.ARM_PUSH * S;
    const da = rate(arms.J);
    if (k.a > r.arm) { arms.fc -= 6000 * (k.a - r.arm) + 300 * da; arms.kd = 300 + 6000 * dt; arms.lo = -1.8 * T.ARM_PULL * S * tired; }
    else if (k.a < 0.22) { arms.fc += 6000 * (0.22 - k.a) - 300 * da; arms.kd = 300 + 6000 * dt; arms.hi = 900 * S; }
    hand.hi = Math.min(T.HAND_FORCE * S * tired, Math.sqrt(Math.max((T.ARM_PULL * S * tired) ** 2 - Math.min(arms.f, 0) ** 2, 1e4))) * (aloft ? 0.5 : 1); hand.lo = -hand.hi;
  }
}

/** He is on the other side of the rig from now on; nothing moves. */
export function changeSide(c) {
  const r = c.rider, R = r.turn;
  r.side = -r.side; r.mastLean = -r.mastLean; r.sense(c);
  if (R) { R.lean = -R.lean; R.F[ANKLE] = -R.F[ANKLE]; R.F[HAND] = -R.F[HAND]; R.F[SHEET] = -R.F[SHEET]; }
}

// ---- the turns --------------------------------------------------------------------------

/** Head up, walk round the mast, bear away. Angles in degrees, rates in degrees per second, times s, lengths m from the mast foot. */
export const TACK = {
  up: 62.5, aoa: 4.91, edge: 0.176, cross: 19.5, shift: -0.134, // rate of turn, sail, heel (rad) per rad/s, course at which he goes
  x: -0.0374, rake: 19.2, go: 0.199, bow: 11.3,     // where he stands ahead of the raked mast, and how fast he gets there
  over: 0.00462, back: 0.252, fly: -1.99, hold: 1.77, settle: 0.565,                  // m from the middle at which he changes hands; time to the other side
  soft: 3.23, power: 4.91, away: 35.9, done: 60, wait: 16, // sail caught softly, then filled; course at which it is sailing again; given up after
};
/** Bear away, let the clew swing over the bow, change feet, head up on the other side: below planing speed. */
export const PIVOT = {
  down: 22.1, aoa: 13.5, boom: 53.8, edge: 0.143, flip: 170, aside: 0.862, shift: 0.00787,
  x: -0.212, rake: -2.07, go: 0.95, over: 0.0491, past: 189, back: 0.52, fly: -4.68, hold: 1.21, settle: 0.903, // angle of attack at which the sail counts as gone over; s, longest wait for it
  soft: 5.04, power: 11.3, up: 28.6, haul: 58.5, done: 118, wait: 20,
};

/** The same on the plane, carved: the board is laid over and turns on its rail, the sail goes over when the wind on it has
    all but gone. Unfinished and switched off (`carves`): at 12 m/s he fell in 6 of 6, most at 125 to 175 degrees. */
export const CARVE = {
  down: 40, aoa: 11, boom: 78, edge: 0.25, flip: 165, aside: 0.4, shift: 0, spread: 0.08,
  x: -0.75, rake: 6, go: 0.5, over: 0.08, past: 185, back: 0.6, fly: -6, hold: 1.5, settle: 1,
  soft: 5, power: 11, up: 35, haul: 80, done: 115, wait: 12, steer: 0.6, bear: 134, from: 5.5, // he bears away in the straps, unhooked, at this share of the player's fastest turn, to this course; m/s from which he carves
};

/** The pivot gybe in a wind to plane in: first he opens the sail and lets her come off the plane: s, s, degrees, share, m,
    m/s at which she is slow enough; the sail is let go early and swings over while she bears away. */
export const BRAKE = { ...PIVOT, down: 17.4, aoa: 4.34, boom: 39.5, edge: 0.209, flip: 19.6, aside: 0.194, shift: 0.00665, x: -0.257, rake: -1.07, go: 0.58, over: 0.0318, past: 177, back: 0.488, fly: -3.34, hold: 0.78, settle: 0.693, soft: 2.56, power: 9.78, up: 27.4, haul: 35.7, done: 118, wait: 30, first: 0.611, open: 0.336, ease: 3.86, crouch: 0.254, aft: 0.0163, slower: 3.17 };

export const PLAN = { tack: TACK, pivot: PIVOT, brake: BRAKE, carve: CARVE };

/** When a turn is over: degrees, degrees per second, m/s, s. */
export const REST = { heel: 8, yaw: 20, speed: 1.6, least: 0, most: 4 };

/** Jumping: he crouches while the key is held, waits for a face to throw him up, and straightens his legs on it. */
export const JUMP = {
  crouch: 0.9, load: 0.3,      // depth; s, shortest time down
  rise: 0.7, trim: 5, patience: 3, // m/s upward and degrees bow up that he takes for a ramp; s, then he hops off the flat
  rest: 1,                     // s between jumps
};

/** Runs one manoeuvre at a time. `update` is called by the pilot at 60 Hz and says whether it has the helm. */
export class Manoeuvres {
  constructor() { this.carves = false; /* see CARVE */ this.now = null; this.command = null; this.history = []; }

  /** Direction the true wind comes from: what blows on the boom plus his own way, averaged over a second. */
  sense(c, dt) {
    const a = c.sOut.info.aw, x = a[0] + c.v[0], y = a[1] + c.v[1], from = Math.atan2(-y, -x);
    if (this.from === undefined) this.from = from;
    this.from = wrapPi(this.from + wrapPi(from - this.from) * (1 - Math.exp(-dt / 0.8)));
  }

  update(craft, command, dt, pilot) {
    const r = craft.rider;
    if (this.now && craft.state !== 'sailing') this.end(craft, craft.crash ?? 'fall');
    if (!this.now) {
      this.command = null;
      if (craft.state !== 'sailing' || !(command.gybe || command.tack)) return false;
      this.begin(craft, command.gybe ? 'gybe' : 'tack');
    }
    const m = this.now; m.t += dt; m.low = Math.min(m.low, craft.info.speed);
    this.sense(craft, dt);
    if (!m.R) { // hands and feet free first
      const i = craft.info, deep = this.course(craft, m, Math.PI) / DEG, planing = r.stance > 0.2 || i.speed > 4.5, carve = planing && m.kind === 'gybe' && this.carves;
      // On the plane he stays in the straps while he takes the hook out and bears away: only there the pull drops. Unless
      // he means to carve he also opens the sail and waits until the board has come off the plane: a turn that is slow but holds.
      if (m.t > CARVE.wait) { this.end(craft, 'late'); return false; }
      if (r.hooked || (planing && (carve ? deep < CARVE.bear : m.t < BRAKE.first))) {
        this.command = { ...command, twa: null, steer: carve ? r.side * CARVE.steer : 0, override: { ...command.override, hook: false } };
        return false;
      }
      this.command = null; m.name = m.kind === 'tack' ? 'tack' : carve ? 'carve' : planing ? 'brake' : 'pivot'; m.T = PLAN[m.name];
      if (planing && !carve) m.phase = 'slow';
      m.R = r.turn = new Reflexes(craft, m.name); r.manoeuvre = m.kind === 'tack' ? 'tacking' : 'gybing';
    }
    m.at += dt;
    if (m.phase === 'slow') this.slow(craft, m, m.R.plan); else this[m.kind](craft, m, m.R.plan, dt);
    if (this.now && m.t > m.T.wait) this.end(craft, 'late');
    if (!this.now) { pilot.settle(craft.info); pilot.wind = this.from; return false; }
    return true;
  }

  begin(craft, kind) {
    const s = craft.rider.side; this.from = undefined;
    this.now = { kind, side: s, t: 0, at: 0, phase: 'in', entry: craft.info.speed, low: craft.info.speed, R: null, start: craft.t, a: 0, had: 0 };
  }
  phase(m, name) { m.phase = name; m.at = 0; }
  end(craft, how) {
    const m = this.now, r = craft.rider; this.now = null; this.command = null; r.turn = null; r.manoeuvre = null;
    this.last = { kind: m.kind, name: m.name, from: m.side, side: r.side, how, ok: how === 'done', start: m.start, time: m.t, entry: m.entry, low: m.low, exit: craft.info.speed, phase: m.phase };
    this.history.push(this.last); if (this.history.length > 50) this.history.shift();
    if (craft.state === 'sailing') { // back to the reflexes of sailing, from the pose as it is
      const k = r.sense(craft), ws = -r.side; r.fresh = true; r.sheet = k.sheet; r.rake = k.rake; r.mastLean = k.mastLean; r.lean = k.lean; r.legs = Math.min(k.L, 0.96 * r.legLong);
      r.footY = clamp(0.5 * ws * (r.feet[0][1] + r.feet[1][1]), -0.15, 0.7 * r.strapY[0]); r.base = 0.5 * (r.feet[0][0] + r.feet[1][0]); r.out = ws * k.hip[1]; r.x = k.hip[0];
      r.balI = 0; r.runI = r.hold = 0; r.stance = r.strapped = 0; r.hooked = false; r.hookWait = 0; r.lineNow = r.lineLong; r.popping = 0;
    }
  }

  /** Legs for a jump, into the controls. The player holds the key to wait for a ramp, or lets go to jump at once. */
  jump(c, command, u, dt, planing) {
    const J = JUMP, i = c.info, j = this.leap ?? (this.leap = { t: 0, rest: 0 });
    j.rest = Math.max(0, j.rest - dt);
    if (!planing || i.airborne || j.rest > 0) { j.t = 0; return; }
    if (!command.jump && j.t === 0) return;
    j.t += dt; u.crouch = J.crouch;
    const ramp = c.v[2] > J.rise && i.trim > J.trim * DEG;
    if (j.t > J.load && (ramp || !command.jump || (j.t > J.patience && c.v[2] > -0.2))) { u.pop = true; j.t = 0; j.rest = J.rest; }
  }

  /** Course to the wind on the side the turn began, radians: 90 degrees at the start, 0 head to wind, 180 dead downwind, beyond that the other side. */
  course(craft, m, about) { const p = m.side * wrapPi(craft.info.heading - this.from); return about === Math.PI && p < -0.35 ? p + 2 * Math.PI : p; }

  /** On the plane he opens the sail, comes in over the board and lets her settle. */
  slow(craft, m, P) {
    const T = BRAKE, v = craft.info.speed; P.free = false; P.turn = 0; P.heel = 0; P.crouch = T.crouch; P.shift = T.aft * smoothstep(0.5, 1.5, m.at);
    P.aoa = lerp(m.aoa ?? (m.aoa = Math.min(craft.info.aoa / DEG, 14)), T.ease, smoothstep(0, T.open, m.at)) * DEG; P.boom = null;
    if (v < T.slower || m.at > 10) { P.shift = 0; this.phase(m, 'in'); }
  }

  /** On the new side he waits with the mast in his hands until the wind has carried the clew over, then takes the boom and steps back to sail. */
  take(craft, m, P, dt) {
    const over = -craft.rider.side * craft.sOut.info.aoa / DEG;
    if (!m.had && (over > m.T.fly || m.at > m.T.hold)) m.had = 1e-3;
    if (m.had) { m.had += dt; m.a = Math.max(0, m.a - dt / m.T.back); }
    P.free = !m.had; P.placed = P.held = smoothstep(0, 1, m.a);
  }

  /** Turned: he goes on as usual at a quiet moment, with some way on. */
  over(craft, m, dt) {
    m.ends = (m.ends ?? 0) + dt; const i = craft.info;
    if ((Math.abs(i.heel) < REST.heel * DEG && Math.abs(i.yawRate) < REST.yaw * DEG && i.speed > REST.speed && m.ends > REST.least) || m.ends > REST.most) this.end(craft, 'done');
  }

  tack(craft, m, P, dt) {
    const T = m.T, s = m.side, r = craft.rider, k = r.k, psi = this.course(craft, m, 0) / DEG, mx = craft.kit.mast.x;
    P.crouch = 0.05;
    if (m.phase === 'in') {
      P.free = false; P.aoa = T.aoa * DEG; P.shift = T.shift; P.turn = -s * T.up * DEG; P.heel = -P.turn * T.edge;
      if (psi < T.cross) this.phase(m, 'cross');
    } else if (m.phase === 'cross') {
      m.a = Math.min(1, m.a + dt / T.go); P.free = true; P.turn = -s * T.up * DEG; P.heel = 0; P.shift *= 1 - Math.min(1, dt / 0.3); P.bow = T.bow;
      P.place = mx + T.x; P.rig = [T.rake * DEG, 0]; P.placed = P.held = smoothstep(0, 1, m.a);
      if (m.a >= 1 && s * k.hip[1] > -T.over) { changeSide(craft); this.phase(m, 'catch'); }
    } else {
      this.take(craft, m, P, dt); P.aoa = lerp(T.soft, T.power, smoothstep(0.3, 1.2, m.had)) * DEG;
      P.turn = -psi > T.done - 15 ? 0 : -s * T.away * DEG * smoothstep(0, T.settle, m.had); P.heel = -P.turn * T.edge;
      if (-psi > T.done && m.a === 0) this.over(craft, m, dt);
    }
  }

  gybe(craft, m, P, dt) {
    const T = m.T, s = m.side, r = craft.rider, k = r.k, psi = this.course(craft, m, Math.PI) / DEG, mx = craft.kit.mast.x, i = craft.info;
    const flow = Math.abs(i.awBoat) / DEG; // apparent wind off the bow
    P.crouch = 0.05;
    const sail = (aoa) => { P.aoa = aoa * DEG; P.boom = flow - aoa > T.boom ? T.boom * DEG : null; };
    if (m.phase === 'in') {
      P.free = false; sail(T.aoa); P.aside = T.aside; P.shift = T.shift; P.spread = s * (T.spread ?? 0); P.turn = s * T.down * DEG; P.heel = -P.turn * T.edge;
      if (psi > T.flip) this.phase(m, 'flip');
    } else if (m.phase === 'flip') {
      m.a = Math.min(1, m.a + dt / T.go); P.free = true; P.turn = s * T.down * DEG; P.heel = -P.turn * T.edge;
      P.place = mx + T.x; P.rig = [T.rake * DEG, 0]; P.placed = P.held = smoothstep(0, 1, m.a);
      if (m.a >= 1 && s * k.hip[1] > -T.over && psi > T.past) { changeSide(craft); this.phase(m, 'catch'); }
    } else {
      this.take(craft, m, P, dt); const c = 360 - psi; P.aside = null; P.shift = 0;
      if (m.had) { // from where the sail hangs he brings the boom in, no faster than he can follow
        const aoa = lerp(T.soft, T.power, smoothstep(0.3, 1.2, m.had)), want = Math.min(flow - aoa, T.boom);
        m.boom = toward(m.boom ?? (Math.abs(k.sheet) / DEG), want, T.haul * dt); if (m.boom === want) m.in = true;
        P.aoa = aoa * DEG; P.boom = m.in && want < T.boom ? null : m.boom * DEG;
      }
      P.turn = c < T.done ? 0 : s * T.up * DEG * smoothstep(0, T.settle, m.had) * clamp((c - T.done + 4) / 14, 0.3, 1); P.heel = -P.turn * T.edge;
      if (c < T.done && m.a === 0) this.over(craft, m, dt);
    }
  }
}
