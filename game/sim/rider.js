// The sailor's body: geometry, strength limits, and the reflexes that turn intentions
// (controls) into forces of legs, ankles, arms, harness and hands.
//
// The body is a point mass at the hips. Everything he does is one of seven forces between
// the bodies (see craft.js), each with its counterpart:
//   FRONT, REAR  legs, along the line foot to hip: push, or a limited pull on the strap
//   ANKLE        heel and toe: a moment between body and deck, limited by foot length
//   LINE         harness line: a rope from hip to boom, tension only
//   ARMS         along the line shoulder to boom, limited by strength, tiring
//   HAND         hands fore and aft along the boom: mast rake
//   SHEET        the couple of front and back hand about the mast
// What can be held follows from weight, lean and these limits; there is no table of it.
//
// Reflexes work in the frame a sailor feels: level, turning with the board's heading.
// All stiffnesses, speeds and strengths are DESIGN CHOICES unless marked "sheet".
import { clamp, cross, interp, lerp, DEG } from './math.js';

const G = 9.81;
export const FRONT = 0, REAR = 1, ANKLE = 2, LINE = 3, ARMS = 4, HAND = 5, SHEET = 6;
export const ELEMENTS = ['front', 'rear', 'ankle', 'line', 'arms', 'hand', 'sheet'];

// Intentions to targets.
export const RAKE_MID = 8 * DEG, RAKE_RANGE = 22 * DEG;             // mast from the vertical, aft positive
export const RAKE_PLANE = 18 * DEG, RAKE_PLANE_RANGE = 16 * DEG;      // the same with the feet in the straps
export const SHEET_IN = 3 * DEG, SHEET_OUT = 95 * DEG;              // boom from the centreline
const RAKE_RATE = 1.0, SHEET_RATE = 2.6, HIP_RATE = 1.2, LEG_RATE = 1.2, POP_RATE = 3.2; // rad/s, m/s
// Strength of an 80 kg sailor, scaled with mass^(2/3).
const LEG_PUSH = 1900, STRAP_PULL = 260, ANKLE_ARM = 0.10; // N, N, m
const STRADDLE = 0.08; // m, added reach of the pressure point when the feet stand either side of the centreline
const ARM_PULL = 420, ARM_PUSH = 160, HAND_FORCE = 300, HAND_COUPLE = 130;    // N, N, N, N m
// Grip: at more than a quarter of full strength the arms tire, at full pull in about 40 s.
const TIRE = 1 / 40, RECOVER = 1 / 90;
// Friction holds a foot outside the straps up to this angle of the leg from the deck's normal.
const HEEL_RANGE = 14 * DEG;               // heel at full edge
const LEAN_FRICTION = Math.atan(0.8);
const GRIP_SIDE = 0.2;                   // m, the boom arm stands off the sail toward the rider
const BELLY = 0.2;                       // m, from the centre of mass to the harness hook

/** Habits of the reflexes: times s, lengths m, speeds m/s, unless noted. Tuned on this model for the longest runs without a fall. */
export const REFLEX = {
  learn: 4.9, relearn: 1, // the forces held so far become the forces expected; while the feet move
  trimFollow: 0.282, slipFollow: 0.98, // trim and sideways drift he accepts as the new normal
  // sail and body to windward
  outSlow: 3.3, outFast: 8.55, comeIn: 1, // time to go out by what an angle of attack is worth, standing and in the straps; coming in is this much faster
  outOpen: 0.36, outClose: 0.25, outBehind: 0.16, outAhead: 0.45, // speed limits and lead of the plan over the body
  outSpare: 0.06, outLift: 1.53, // never further out than a sail with this lift coefficient would carry him
  slipIn: 0.06,      // m/s, how fast he comes in over the board when he opens the sail for a fin that has let go
  outFollow: 1.3, sheetFollow: 1.18, leanLimit: 45, // degrees
  slackSheet: 4, slackFrom: 1.84, stallSheet: 2, stallFrom: 3.13, // how far he closes a slack and opens a stalled sail by hand; from so many degrees off the wanted angle of attack
  turnLean: 0.54,    // share of the centripetal force he meets by leaning in
  boomOff: 0.36,     // boom to hips, sideways, with bent arms
  rakeReach: 0.35,   // the boom goes this far fore and aft of the body when nothing but arms hold it
  // feet and hips
  intoStraps: 0.8, outOfStraps: 3, strapSpeed: 0.8,
  stepShare: 0.329, stepAcross: 0.82, stepUp: 1, // 1/s, toward the loaded foot; toward the pressure under the feet; m/s per rad, up a heeling deck
  stepCatch: 3.52, stepIdle: 0.054, stepSpeed: 1.7, // 1/s, m, m/s: a step under a falling body
  hipsFast: 0.0794, hipsSlow: 0.0297, tailGap: 0.078, // m/s for full hand force, for full `weight`
  levelling: 0.4,    // m/s per rad of heel
  hookReach: 0.5, hookRate: 0.4,
  letGo: 0.5,        // m/s, hands along the boom to the mast
  aloft: 0.5,        // share of the reflexes left in the air: without the water that moves with it the board is ten times lighter to turn
  rawHands: 14,      // rad/s, holding a sheet angle without feeling the sail
  unhook: 1.2,       // of the strength of the arms: with more pull on the line he stays hooked
  fullPull: 175,     // N per unit of lift coefficient: from here on the sail is something to hold on to
};
export const ACT = [FRONT, REAR, ANKLE, ARMS, HAND, SHEET];
const LINE_K = 9000, LINE_C = 500, STRAP_MOMENT = 80, POP_PUSH = 680; // the last N a leg, a DESIGN CHOICE: together 1.7 times his weight for 0.2 s: more threw him higher and off the board

const vec = () => [0, 0, 0];
const toward = (x, goal, step) => (x < goal ? Math.min(goal, x + step) : Math.max(goal, x - step));

export class Rider {
  constructor(kit, side) {
    const r = kit.rider, B = kit.board, k = (r.mass / 80) ** (2 / 3);
    this.kit = kit; this.m = r.mass; this.strength = k;
    this.legLong = r.hip; this.legShort = r.hipMin;       // sheet: 1.03 m, straight legs
    this.leanMax = Math.PI / 2 - r.minElevation;          // sheet: 20 degrees above horizontal
    this.lineLong = r.harness.reach + BELLY;
    this.torso = r.shoulder - r.hip; this.arm = r.arm;    // sheet
    this.armMax = Math.hypot(this.torso, this.arm);       // from the hips, arm square to the body
    const F = kit.straps.front, R = kit.straps.rear, m = kit.mast.x;
    const deck = (x, y) => {
      const s = B.stations; let i = 1;
      while (i < s.length - 1 && s[i].x < x) i++;
      const f = clamp((x - s[i - 1].x) / (s[i].x - s[i - 1].x), 0, 1), a = Math.abs(y);
      return lerp(interp(s[i - 1].y, s[i - 1].zt, a), interp(s[i].y, s[i].zt, a), f);
    };
    this.deck = deck;
    // Feet at rest: straddling the balance point behind the mast foot; in the straps when planing.
    // Standing on a board at rest he puts his weight where it floats level (`level`, set by the craft).
    this.level = m - 0.2;
    this.strapX = [F[0], R[0]]; this.strapY = [F[1], R[1]];
    this.legMax = Math.hypot(this.legLong, 0.5 * Math.max(r.stance, F[0] - R[0])) + 0.03;
    this.feet = [vec(), vec()]; this.show = [vec(), vec()];
    this.dev = new Float64Array(21); this.learned = new Float64Array(6); this.Jp = { J: new Float64Array(12) }; this.Jx = { J: new Float64Array(12) };
    this.k = { cy: 1, sy: 0, wz: 0, hip: vec(), hipW: vec(), hv: vec(), foot: [vec(), vec()], footW: [vec(), vec()], Q: vec(), Qv: vec(),
      vx: 0, vy: 0, lean: 0, leanRate: 0, L: 1, Lv: 0, x: 0, grip: vec(), gripR: vec(), d: 0.5, dir: vec(), a: 0.5, reach: vec(), rake: 0, rakeRate: 0,
      mastLean: 0, mastLeanRate: 0, sheet: 0, sheetRate: 0, mast: vec(), legs: 1, len: [1, 1] };
    this.tmp = [vec(), vec(), vec(), vec(), vec(), vec()];
    this.gains = null; // set by the craft, see `practise`
    this.bends = false;
    this.reset(side, false);
  }

  reset(side, strapped) {
    this.side = side; this.manoeuvre = null; this.turn = null; this.down = false;
    this.rake = strapped ? RAKE_PLANE : RAKE_MID; this.sheet = strapped ? 14 * DEG : 25 * DEG;
    this.lean = strapped ? 28 * DEG : 6 * DEG; this.legs = 0.96 * this.legLong;
    this.stance = strapped ? 1 : 0; this.strapped = strapped ? 1 : 0; this.hooked = strapped; this.hookWait = 0;
    this.footY = 0.06; this.x = undefined; this.brace = 0; this.bal = strapped ? 0.5 * (this.strapX[0] + this.strapX[1]) : this.level; this.base = this.bal; this.share = 0.5; this.fatigue = 0;
    this.xg = 0.3 * this.kit.sail.boom; this.hold = 0; this.pumpPhase = 0; this.popping = 0; this.lineNow = this.lineLong;
    this.out = this.mid = 0.06; this.balI = this.runI = 0; this.pitch = 0; this.off = -REFLEX.boomOff; this.runX = this.bal;
    this.hung = strapped ? 1 : 0; this.fresh = true; // the next step guesses the holding forces from statics
    this.placeFeet(1e9);
    this.x = this.hipX(0);
    this.mastLean = strapped ? 14 * DEG : 5 * DEG;
  }

  /**
   * For manoeuvres: he is on the other side of the rig from now on. Nothing moves; feet and grip walk over
   * from the next step on, and the reflexes start afresh from the pose as it is.
   */
  changeSide(c) {
    this.side = -this.side; this.stance = this.strapped = 0; this.hooked = false; this.hookWait = 0;
    this.lean = -this.lean; this.footY = -this.footY; this.mastLean = -this.mastLean; this.balI = this.runI = this.hold = 0; this.lineNow = this.lineLong;
    this.sense(c); const k = this.k; this.sheet = k.sheet; this.rake = k.rake; this.out = -this.side * k.hip[1]; this.fresh = true;
  }

  /** Upright rig when standing at the mast foot; in the straps the foot of the sail comes down to the deck. */
  rakeFor(x) { const s = this.stance; return lerp(RAKE_MID, RAKE_PLANE, s) + lerp(RAKE_RANGE, RAKE_PLANE_RANGE, s) * clamp(x, -1, 1); }

  /** Feet walk between the standing positions and the straps, or across the deck to level the board. */
  placeFeet(step) {
    const ws = -this.side, s = this.stance;
    for (let i = 0; i < 2; i++) {
      const f = this.feet[i], x = lerp(Math.min(this.base + (0.5 - i) * this.kit.rider.stance, this.kit.mast.x + 0.08), this.strapX[i], s), y = ws * lerp(this.footY, this.strapY[i], s);
      f[0] = toward(f[0], x, step); f[1] = toward(f[1], y, step); f[2] = this.deck(f[0], f[1]);
    }
    const off = Math.abs(this.feet[0][0] - this.strapX[0]) + Math.abs(this.feet[1][0] - this.strapX[1]);
    this.strapped = s > 0.99 && off < 0.02 ? 1 : 0;
  }

  /** Fore and aft place of the hips: `bal`, where the pull balances the rig, moved by `weight`; within reach of the feet. */
  hipX(weight) {
    const f = this.feet, mid = 0.5 * (f[0][0] + f[1][0]), half = 0.5 * (f[0][0] - f[1][0]);
    return clamp(this.bal + 0.2 * weight, mid - half - lerp(0.5, 0.12, this.stance), mid + half + 0.1);
  }

  /** Hip position (world) of the present targets. */
  hipAt(c, yaw) {
    const cy = Math.cos(yaw), sy = Math.sin(yaw), ws = -this.side, Q = [0, 0, 0], { Rb, p } = c;
    for (const f of this.feet) for (let i = 0; i < 3; i++) Q[i] += 0.5 * (Rb[3 * i] * f[0] + Rb[3 * i + 1] * f[1] + Rb[3 * i + 2] * f[2]);
    const y = -sy * Q[0] + cy * Q[1] + ws * this.legs * Math.sin(this.lean), x = this.x;
    return [p[0] + cy * x - sy * y, p[1] + sy * x + cy * y, p[2] + Q[2] + this.legs * Math.cos(this.lean)];
  }
  placeHip(c, yaw) {
    c.kinematics();
    const h = this.hipAt(c, yaw);
    for (let i = 0; i < 3; i++) c.h[i] = h[i];
    // Bring the rig up from leeward until the boom is where the arms or the line can hold it.
    for (let a = -45; a <= 60; a += 0.5) {
      this.mastLean = a * DEG;
      c.poseRig(yaw, this.side, this.rake, this.mastLean, this.sheet); c.kinematics(); this.sense(c);
      if (this.hooked ? this.k.d <= this.lineLong : this.k.off >= -REFLEX.boomOff) break;
    }
  }

  /** Lean and stance that statics ask for with the present sail force: moments about the mast foot give the pull. */
  leanTo(c) {
    const k = this.k, ws = -this.side, M = c.sOut.M, cr = c.s.cr, mg = this.kit.rig.mass * G, zb = this.kit.sail.boomHeight;
    const roll = -ws * (k.cy * (M[0] - cr[1] * mg) + k.sy * (M[1] + cr[0] * mg)), pull = Math.max(0, -roll / zb);
    const top = Math.min(this.stance ? this.leanMax : LEAN_FRICTION, this.leanMax);
    if (this.hooked) { // the line pulls up as well as in
      const D = k.dir, g = k.grip, f = c.s.rf, Dy = ws * (-k.sy * D[0] + k.cy * D[1]), gy = ws * (-k.sy * (g[0] - f[0]) + k.cy * (g[1] - f[1])), sl = Math.sin(k.lean), cl = Math.cos(k.lean);
      const T = Math.max(0, -roll) / Math.max((g[2] - f[2]) * -Dy + gy * D[2], 0.5);
      this.lean = Math.min(Math.asin(clamp((T * (-Dy * cl + D[2] * sl)) / (this.m * G), 0, 0.99)), top);
    } else this.lean = Math.min(Math.asin(clamp(pull / (this.m * G), 0, 0.99)), top);
    // Hands where front and back share the pull: its moment about the mast against the sail's.
    const X = c.Rr, Fn = Math.abs(M[0] * X[0] + M[1] * X[3] + M[2] * X[6]) / zb;
    if (Fn > 40) this.xg += 0.5 * (clamp(Math.abs(c.sOut.Mz) / Fn, 0.18 * this.kit.sail.boom, 0.62 * this.kit.sail.boom) - this.xg);
    else if (!this.stance) { // nothing pulls: hands near the mast, rig upright enough to stay within reach
      this.xg = 0.2 * this.kit.sail.boom;
      this.rake = Math.min(RAKE_MID, Math.atan((this.kit.mast.x - this.xg - this.x + 0.5) / zb));
    }
    // Fore and aft. In the straps: hips where the pull holds the rig against its drive. Standing: hips
    // where the board floats level under the drive, the hands do the rest.
    const pitch = k.cy * (M[1] + cr[0] * mg) - k.sy * (M[0] - cr[1] * mg);
    if (!this.stance) { // the hands hold the drive and pull him forward, so his feet stand ahead of his hips
      this.bal = this.inReach(this.level - pitch / (this.m * G)); this.x = this.bal;
      this.brace = (pitch * (this.legs * Math.cos(this.lean) + this.torso)) / (zb * this.m * G); this.base = this.foothold();
    }
    else if (pull > 20) this.bal = this.inReach(k.cy * k.grip[0] + k.sy * k.grip[1] + (pitch / roll) * Math.abs(k.off));
    // Feet out of the straps: hips to windward by what balances the sail over the board.
    if (!this.stance) this.footY = clamp((zb * pull) / (this.m * G) - this.legs * Math.sin(this.lean), -0.15, 0.7 * this.strapY[0]);
    this.placeFeet(1e9); this.x = this.hipX(0);
    // Feet braced ahead of him bring the hips down, as in `control`: else he starts on legs longer than he has. Not while he
    // practises (`practise` in craft.js): there the hips stand at the height the gains were tuned for.
    if (!this.stance && this.bends) { const ahead = Math.max(this.feet[0][0] - this.x, this.x - this.feet[1][0]); this.legs = Math.min(0.96 * this.legLong, Math.sqrt(Math.max(this.legLong ** 2 - ahead ** 2, 0.3))); }
    this.out = (this.stance ? 0.5 * (this.strapY[0] + this.strapY[1]) : this.footY) + this.legs * Math.sin(this.lean); this.pitch = pitch / (this.m * G); this.runX = this.bal;
  }

  /** Middle of the feet when out of the straps: ahead of the hips by what the drive pulls him forward. */
  foothold() { return clamp((this.x ?? this.bal) + this.brace, this.strapX[1] + 0.25, this.kit.mast.x); }
  inReach(x) { return clamp(x, this.strapX[1] + REFLEX.tailGap, this.level + 0.15); }

  /** What the body feels: attitudes and rates of rig and body in the level, heading-fixed frame. */
  sense(c, dt = 1) {
    const k = this.k, { p, v, w, h, vh, Rb, Rr, wr, s } = c, side = this.side, ws = -side;
    const l = Math.hypot(Rb[0], Rb[3]);
    if (l > 0.2) { k.cy = Rb[0] / l; k.sy = Rb[3] / l; }
    const { cy, sy } = k, wz = (k.wz = w[2]);
    const level = (o, x, y, z) => { o[0] = cy * x + sy * y; o[1] = -sy * x + cy * y; o[2] = z; return o; };
    const r = k.hipW; r[0] = h[0] - p[0]; r[1] = h[1] - p[1]; r[2] = h[2] - p[2];
    level(k.hip, r[0], r[1], r[2]);
    level(k.hv, vh[0] - v[0] + wz * r[1], vh[1] - v[1] - wz * r[0], vh[2] - v[2]);
    k.legs = 0;
    for (let i = 0; i < 2; i++) {
      const f = this.feet[i], W = k.footW[i];
      for (let j = 0; j < 3; j++) W[j] = Rb[3 * j] * f[0] + Rb[3 * j + 1] * f[1] + Rb[3 * j + 2] * f[2];
      level(k.foot[i], W[0], W[1], W[2]);
      k.len[i] = Math.hypot(r[0] - W[0], r[1] - W[1], r[2] - W[2]);
      k.legs = Math.max(k.legs, k.len[i]);
    }
    const a = this.share, A = k.footW[0], B = k.footW[1];
    for (let j = 0; j < 3; j++) k.Q[j] = a * k.foot[0][j] + (1 - a) * k.foot[1][j];
    const qx = a * A[0] + (1 - a) * B[0], qy = a * A[1] + (1 - a) * B[1], qz = a * A[2] + (1 - a) * B[2];
    level(k.Qv, w[1] * qz, -w[0] * qz, w[0] * qy - w[1] * qx);
    const dy = ws * (k.hip[1] - k.Q[1]), dz = k.hip[2] - k.Q[2], vy = ws * (k.hv[1] - k.Qv[1]), vz = k.hv[2] - k.Qv[2], L2 = Math.max(dy * dy + dz * dz, 0.04);
    k.L = Math.sqrt(L2); k.lean = Math.atan2(dy, dz); k.leanRate = (vy * dz - dy * vz) / L2; k.Lv = (dy * vy + dz * vz) / k.L;
    k.x = k.hip[0];

    const m = level(k.mast, Rr[2], Rr[5], Rr[8]), o = level(this.tmp[0], wr[0], wr[1], wr[2]); o[2] -= wz;
    const md = cross(this.tmp[1], o, m);
    k.rake = Math.atan2(-m[0], m[2]); k.rakeRate = (-md[0] * m[2] + m[0] * md[2]) / Math.max(m[0] * m[0] + m[2] * m[2], 0.05);
    k.mastLean = Math.atan2(ws * m[1], m[2]); k.mastLeanRate = (ws * md[1] * m[2] - ws * m[1] * md[2]) / Math.max(m[1] * m[1] + m[2] * m[2], 0.05);
    // Sheet angle: turn about the mast from the direction that points aft.
    const X = level(this.tmp[2], Rr[0], Rr[3], Rr[6]), aft = this.tmp[3], n = 1 / Math.max(Math.hypot(1 - m[0] * m[0], m[0] * m[1], m[0] * m[2]), 1e-3);
    aft[0] = (-1 + m[0] * m[0]) * n; aft[1] = m[0] * m[1] * n; aft[2] = m[0] * m[2] * n;
    const q = cross(this.tmp[4], m, aft);
    k.sheet = -side * Math.atan2(X[0] * q[0] + X[1] * q[1] + X[2] * q[2], X[0] * aft[0] + X[1] * aft[1] + X[2] * aft[2]);
    k.sheetRate = -side * (o[0] * m[0] + o[1] * m[1] + o[2] * m[2]);

    const g = k.gripR, gy = side * GRIP_SIDE * Math.min(1, this.xg / (0.18 * this.kit.sail.boom)), zb = this.kit.sail.boomHeight;
    for (let j = 0; j < 3; j++) { g[j] = Rr[3 * j] * this.xg + Rr[3 * j + 1] * gy + Rr[3 * j + 2] * zb; k.grip[j] = s.rf[j] + g[j]; }
    const D = k.dir;
    for (let j = 0; j < 3; j++) D[j] = k.grip[j] - r[j];
    k.off = ws * (-sy * D[0] + cy * D[1]);              // boom from the hips, positive to windward
    k.d = Math.max(Math.hypot(D[0], D[1], D[2]), 1e-3);
    for (let j = 0; j < 3; j++) D[j] /= k.d;
    // Shoulder: on along the line from the feet through the hips.
    const A2 = k.reach, u = this.torso, sy2 = ws * Math.sin(k.lean) * u, sx2 = clamp((k.hip[0] - k.Q[0]) / k.L, -0.5, 0.5) * u;
    A2[0] = k.grip[0] - r[0] + sy * sy2 - cy * sx2; A2[1] = k.grip[1] - r[1] - cy * sy2 - sy * sx2; A2[2] = k.grip[2] - r[2] - Math.cos(k.lean) * u;
    k.a = Math.max(Math.hypot(A2[0], A2[1], A2[2]), 1e-3);
    for (let j = 0; j < 3; j++) A2[j] /= k.a;
    return k;
  }

  // ---- directions of the elements in the space of the unknowns ---------------------------
  leg(e, i) {
    const k = this.k, F = k.footW[i], r = k.hipW, l = k.len[i], J = e.J, a = (r[0] - F[0]) / l, b = (r[1] - F[1]) / l, c = (r[2] - F[2]) / l;
    J.fill(0); J[0] = -a; J[1] = -b; J[2] = -c; J[9] = a; J[10] = b; J[11] = c;
    J[3] = -(F[1] * c - F[2] * b); J[4] = -(F[2] * a - F[0] * c); J[5] = -(F[0] * b - F[1] * a);
  }
  /** Force on the hips along t; its moment is taken by the deck, as if t acted at the end of a rigid post. */
  post(e, t) {
    const r = this.k.hipW, J = e.J;
    J.fill(0); for (let i = 0; i < 3; i++) { J[i] = -t[i]; J[9 + i] = t[i]; }
    J[3] = -(r[1] * t[2] - r[2] * t[1]); J[4] = -(r[2] * t[0] - r[0] * t[2]); J[5] = -(r[0] * t[1] - r[1] * t[0]);
  }
  /** Force on the boom along t, reaction on the hips; `couple` hands their moment to the feet. */
  pull(e, t, rf, couple) {
    const k = this.k, J = e.J, b = k.gripR, r = k.hipW, g = k.grip;
    for (let i = 0; i < 3; i++) { J[i] = t[i]; J[9 + i] = -t[i]; }
    J[3] = rf[1] * t[2] - rf[2] * t[1]; J[4] = rf[2] * t[0] - rf[0] * t[2]; J[5] = rf[0] * t[1] - rf[1] * t[0];
    J[6] = b[1] * t[2] - b[2] * t[1]; J[7] = b[2] * t[0] - b[0] * t[2]; J[8] = b[0] * t[1] - b[1] * t[0];
    if (!couple) return;
    const x = g[0] - r[0], y = g[1] - r[1], z = g[2] - r[2];
    J[3] -= y * t[2] - z * t[1]; J[4] -= z * t[0] - x * t[2]; J[5] -= x * t[1] - y * t[0];
  }

  /** All elements for the pose just sensed. */
  directions(c) {
    const { elements: E, s } = c, k = this.k, { cy, sy } = k, side = this.side, world = (o, x, y, z) => { o[0] = cy * x - sy * y; o[1] = sy * x + cy * y; o[2] = z; return o; };
    const t = world(this.tmp[5], 0, -side * Math.cos(k.lean), -Math.sin(k.lean)), D = k.dir, Da = k.reach, rf = s.rf, arms = E[ARMS], hand = E[HAND], sh = E[SHEET];
    this.leg(E[FRONT], 0); this.leg(E[REAR], 1); this.post(E[ANKLE], t); this.pull(E[LINE], D, rf, false);
    // Arms pull at the shoulders: a lever on the body turning about its feet. The share that this
    // lever adds at the hips comes from the deck, so the ankles stay free.
    const up = this.torso / Math.max(k.L, 0.4), ex = world(this.tmp[2], 1, 0, 0), side1 = this.Jp, fore = this.Jx, x = this.tmp[4];
    this.pull(arms, Da, rf, true); this.post(side1, t); this.post(fore, ex);
    const lam = -(Da[0] * t[0] + Da[1] * t[1] + Da[2] * t[2]) * up, lamx = -(Da[0] * cy + Da[1] * sy) * up;
    for (let i = 0; i < 12; i++) arms.J[i] += lam * side1.J[i] + lamx * fore.J[i];
    const dx = D[0] * cy + D[1] * sy;
    x[0] = cy - dx * D[0]; x[1] = sy - dx * D[1]; x[2] = -dx * D[2];
    const xl = Math.max(Math.hypot(x[0], x[1], x[2]), 0.3); for (let i = 0; i < 3; i++) x[i] /= xl;
    this.pull(hand, x, rf, true);
    const lamh = -(x[0] * cy + x[1] * sy) * up;
    for (let i = 0; i < 12; i++) hand.J[i] += lamh * fore.J[i];
    const mz = c.Rr; sh.J.fill(0);
    for (let i = 0; i < 3; i++) { const e = side * mz[3 * i + 2]; sh.J[3 + i] = -e; sh.J[6 + i] = e; }
  }

  /** Harness line at its present length: an elastic rope. */
  rope(c, e, dt) {
    const J = e.J, { v, w, wr, vh } = c; let r = 0;
    for (let i = 0; i < 3; i++) r += J[i] * v[i] + J[3 + i] * w[i] + J[6 + i] * wr[i] + J[9 + i] * vh[i];
    const ext = this.k.d - this.lineNow + dt * r;
    e.on = this.hooked && ext > 0;
    if (e.on) { e.fc = -(LINE_K * ext + LINE_C * r); e.kd = LINE_C + LINE_K * dt; e.lo = -5000; e.hi = 0; }
  }

  /** Given forces F instead of reflexes: how the model is explored in `practise`. */
  probe(c, F, dt) {
    const E = c.elements;
    this.sense(c, dt); this.directions(c); this.rope(c, E[LINE], dt);
    for (let i = 0; i < 6; i++) { const e = E[ACT[i]]; e.on = true; e.fc = F[i]; e.kd = 0; e.lo = -1e9; e.hi = 1e9; }
  }

  /**
   * One substep of reflexes. A plan (where hips, feet, rig and rail should be) moves slowly; the forces that hold
   * it are the forces learned so far plus a linear feedback on every deviation (`practise` in craft.js), limited by strength.
   */
  control(c, u, dt) {
    if (this.turn && !this.down) return this.turn.control(c, dt); // manoeuvres.js: a turn has a plan of its own for feet, hips and rig
    const k = this.sense(c, dt), { elements: E, s, loads, kit, sOut } = c, side = this.side, ws = -side, m = this.m, S = this.strength, P = REFLEX;
    if (this.down) return this.limp(c, dt);
    const { cy, sy } = k, world = (o, x, y, z) => { o[0] = cy * x - sy * y; o[1] = sy * x + cy * y; o[2] = z; return o; };
    const rate = (J) => { let r = 0; const { v, w, wr, vh } = c; for (let i = 0; i < 3; i++) r += J[i] * v[i] + J[3 + i] * w[i] + J[6 + i] * wr[i] + J[9 + i] * vh[i]; return r; };
    const lag = (T) => Math.min(1, dt / T), aloft = c.dry > 0, e0 = E[FRONT], e1 = E[REAR], ankle = E[ANKLE], line = E[LINE], arms = E[ARMS], hand = E[HAND], sh = E[SHEET];
    const aoa = -side * sOut.info.aoa, load = Math.max(e0.f, 0) + Math.max(e1.f, 0), y = ws * k.hip[1], mg = kit.rig.mass * G;
    const q = 0.5 * 1.21 * sOut.info.aws ** 2, unit = q * kit.sail.area * 1.3, grip = clamp((unit - 20) / 60, 0, 1); // N per unit of lift coefficient; is there anything to hold on to
    if (load > 50) this.share += (clamp(Math.max(e0.f, 0) / load, 0.05, 0.95) - this.share) * lag(0.15);

    // --- stance: first the harness, then the straps, with short steps
    const into = u.stance && (this.hooked || !u.hook) ? 1 : 0, st = kit.rider.stance;
    this.stance = toward(this.stance, into, dt / (into ? P.intoStraps : P.outOfStraps));
    const free = 1 - this.stance;
    if (free === 1) {
      // Both feet carry: he steps to where the pressure is, fore and aft and across.
      // Falling over them he steps under his weight, to where it would come to rest on straight legs: sqrt(g/L) = 3.1 1/s.
      const over = k.hip[0] - this.x + k.hv[0] / 3.1, step = Math.sign(over) * Math.max(Math.abs(over) - P.stepIdle, 0);
      this.base = clamp(this.base + clamp(P.stepShare * (this.share - 0.5) * st + P.stepCatch * step, -P.stepSpeed, P.stepSpeed) * dt, this.strapX[1] + 0.25, kit.mast.x);
      this.footY = clamp(this.footY - (P.stepAcross * clamp((ankle.f * k.L) / Math.max(load, 200), -0.1, 0.1) + P.stepUp * clamp(this.dev[2], -0.3, 0.3)) * dt, -0.15, 0.7 * this.strapY[0] + 0.02);
    } else // out of the straps he steps to where he can stand against the drive
      this.base = clamp(this.level - this.pitch + (this.pitch * (0.9 * this.legLong + this.torso)) / kit.sail.boomHeight, this.strapX[1] + 0.25, kit.mast.x);
    this.placeFeet((this.stance && !this.strapped ? P.strapSpeed : P.stepSpeed) * dt);

    // --- plan of the body
    const crouch = clamp(u.crouch ?? 0, 0, 1), edge = clamp(u.edge ?? 0, -1, 1), weight = clamp(u.weight ?? 0, -1, 1), turn = clamp(u.turn ?? 0, -1, 1);
    if (u.pop && !this.popping && this.strapped) this.popping = 0.2;
    this.popping = Math.max(0, this.popping - dt);
    const ahead = Math.max(k.foot[0][0] - k.hip[0], k.hip[0] - k.foot[1][0]), low = Math.sqrt(Math.max(this.legLong ** 2 - ahead ** 2, 0.3)); // a foot reaching ahead brings the hips down
    this.legs = toward(this.legs, this.popping > 0 ? this.legLong : aloft ? 0.8 * this.legLong : Math.min(lerp(0.96 * this.legLong, this.legShort, crouch), this.strapped ? 9 : low), (this.popping > 0 ? POP_RATE : LEG_RATE) * dt);
    // Fore and aft. Standing: where the board floats level under the drive. In the straps: where the pull balances
    // the rig and the hands are free, but always between the feet.
    const M = sOut.M, cr = s.cr, Mx = (c.vacuum ? 0 : M[0]) - cr[1] * mg, My = (c.vacuum ? 0 : M[1]) + cr[0] * mg;
    this.pitch += ((cy * My - sy * Mx) / (m * G) - this.pitch) * lag(0.5);
    // Each stance learns its own correction: what helped him standing would put him on his front foot in the straps.
    if (!this.strapped) { // on the way into the straps: where the pull will balance the rig, as in `leanTo`
      const roll = -ws * (cy * Mx + sy * My), goal = roll < -20 ? cy * k.grip[0] + sy * k.grip[1] + ((cy * My - sy * Mx) / roll) * Math.abs(k.off) : this.strapX[0];
      this.runX += (clamp(goal, this.strapX[1] + P.tailGap, this.strapX[0] - 0.1) - this.runX) * lag(0.3);
    }
    if (this.stance) { this.runI = clamp(this.runI + ((P.hipsFast * hand.f) / ARM_PULL) * dt, -0.4, 0.4); this.balI -= this.balI * lag(P.intoStraps); }
    else { this.balI = clamp(this.balI + P.hipsSlow * weight * dt, -0.4, 0.4); this.runI = 0; }
    const stand = clamp(this.level - this.pitch + this.balI, this.strapX[1] - 0.05, this.level + 0.15), run = clamp(this.runX + this.runI, this.strapX[1] + P.tailGap, this.strapX[0] - 0.1);
    this.bal = lerp(stand, run, this.stance);
    this.x = toward(this.x, this.hipX(weight), HIP_RATE * dt);

    // --- plan of the rig and of the power
    let rakeGoal = this.rakeFor(u.rake ?? 0), reachOut = 0, sheetGoal = lerp(SHEET_OUT, SHEET_IN, clamp(u.sheet ?? 0.8, 0, 1));
    if (!this.strapped) { // standing, the rig cannot be raked further than arms reach
      const fore = (cy * k.grip[0] + sy * k.grip[1] - k.x) / kit.sail.boomHeight, reach = lerp(0.3, P.rakeReach, grip) / kit.sail.boomHeight;
      rakeGoal = clamp(rakeGoal, k.rake + fore - reach, k.rake + fore + reach);
    }
    this.rake = toward(this.rake, rakeGoal, RAKE_RATE * dt);
    let pumped = 0;
    if (u.pump > 0) { // about 1 Hz and 0.5 m of boom travel, arms and back hand together
      this.pumpPhase += 2 * Math.PI * 1.05 * dt;
      reachOut = 0.2 * u.pump * Math.sin(this.pumpPhase); pumped = 9 * DEG * u.pump * Math.cos(this.pumpPhase);
    } else this.pumpPhase = 0;
    // With `trim`, an angle of attack to aim for, he shifts his weight out until the sail stands at that angle and still
    // holds him: slowly, for to go out he first has to open it. Without it the hands just follow `sheet`.
    const auto = u.trim !== null && u.trim !== undefined, leanTop = Math.min(this.strapped ? this.leanMax : LEAN_FRICTION, this.leanMax);
    const footY = lerp(this.footY, 0.5 * (this.strapY[0] + this.strapY[1]), this.stance), far = footY + this.legs * Math.sin(Math.min(leanTop, P.leanLimit * DEG));
    const most = Math.min(far, footY + P.outSpare + (P.outLift * unit) / (m * G));
    if (auto) {
      const gain = (4 * unit * k.L) / (m * G * lerp(P.outSlow, P.outFast, this.stance));
      if (u.slip > 0) this.out -= P.slipIn * u.slip * dt; // over the board, before the open sail lets him down
      if (!aloft) this.out += clamp(gain * (u.trim - aoa) * (aoa > u.trim ? P.comeIn : 1), -P.outOpen, P.outClose) * dt * grip;
      this.out = clamp(clamp(this.out, y - P.outBehind, y + P.outAhead), -0.1, Math.max(most, lerp(this.mid, most, grip)));
      // Standing, he closes a sail that has gone slack by hand; in the straps he opens one that has stalled.
      const slack = P.slackSheet * clamp(u.trim - aoa - P.slackFrom * DEG, 0, 0.4) * (1 - this.stance), stall = P.stallSheet * clamp(aoa - u.trim - P.stallFrom * DEG, 0, 0.4) * this.stance;
      this.sheet += (k.sheet - slack + stall - this.sheet) * lag(P.sheetFollow) * grip + (sheetGoal - this.sheet) * lag(0.5) * (1 - grip);
    } else {
      this.sheet = toward(this.sheet, sheetGoal, SHEET_RATE * dt); // the pull comes as it comes, he leans against it
      this.out = clamp(this.out + clamp(y - this.out, -0.5, 0.5) * lag(P.outFollow), -0.1, far);
    }

    // --- deviations from the plan, in the level frame that turns with the board; across: positive to windward
    const { v, w, wr, vh } = c, R = c.Rb, X = this.dev, L = (x, z) => cy * x + sy * z, T = (x, z) => ws * (-sy * x + cy * z);
    const trim = Math.asin(clamp(R[6], -1, 1)), heel = side * Math.atan2(R[7], R[8]), vy = T(v[0], v[1]), hvx = vh[0] - v[0], hvy = vh[1] - v[1], wz = side * w[2], tz = side * turn;
    // With nothing to hold on to he stands where the board lies level.
    this.mid = grip === 1 ? 0.06 : clamp(this.mid - P.levelling * heel * dt, -0.15, 0.25);
    this.out += (this.mid - this.out) * (1 - grip) * lag(1);
    const zf = 0.5 * (k.foot[0][2] + k.foot[1][2]), yf = 0.5 * ws * (k.foot[0][1] + k.foot[1][1]), xf = 0.5 * (k.foot[0][0] + k.foot[1][0]);
    if (this.fresh) { this.trimAt = trim; this.vyAt = vy; this.off = k.off; this.sheet = auto ? k.sheet : this.sheet; }
    this.trimAt += (trim - this.trimAt) * lag(P.trimFollow); this.vyAt += (vy - this.vyAt) * lag(P.slipFollow);
    const offGoal = -P.boomOff - reachOut; this.off += ((this.hooked && line.f < -30 ? k.off : offGoal) - this.off) * lag(this.hooked ? P.outFollow : 0.3);
    // In a turn he leans toward its centre.
    const inward = clamp((-P.turnLean * Math.hypot(v[0], v[1]) * tz) / G, -0.4, 0.4) * this.legs, out = this.out + inward;
    const hz = zf + Math.sqrt(Math.max(this.legs ** 2 - (out - yf) ** 2 - (this.x - xf) ** 2, 0.25));
    X[0] = clamp(side * (u.off ?? 0), -0.3, 0.3); X[1] = trim - this.trimAt; X[2] = heel + side * edge * HEEL_RANGE; X[4] = vy - this.vyAt; X[5] = v[2];
    X[6] = side * L(w[0], w[1]); X[7] = -sy * w[0] + cy * w[1]; X[8] = wz - tz;
    X[9] = k.rake - this.rake; X[10] = (k.off - this.off + y - out) / kit.sail.boomHeight; X[11] = k.sheet - this.sheet - pumped;
    if (u.flip) { this.sheet = k.sheet; X[11] = 0; } // he lets the sail go where it wants
    X[12] = side * L(wr[0], wr[1]); X[13] = -sy * wr[0] + cy * wr[1]; X[14] = u.flip ? 0 : side * wr[2] - tz;
    X[15] = k.hip[0] - this.x; X[16] = y - out; X[17] = k.hip[2] - hz;
    X[18] = L(hvx, hvy) - turn * ws * -y; X[19] = T(hvx, hvy) - turn * ws * k.hip[0]; X[20] = vh[2] - v[2];

    this.directions(c);
    // --- harness: the line takes the pull over from the arms, and they from the line, so what holds him is judged anew
    this.hookWait = u.hook && !this.hooked ? this.hookWait + dt : 0;
    if (this.hooked ? !u.hook && -line.f < P.unhook * ARM_PULL * S : this.hookWait > 0.6 && k.d < this.lineLong + P.hookReach) { this.hooked = !this.hooked; this.hookWait = 0; this.guess(c, this.learned); }
    const F = this.learned;
    this.hung = toward(this.hung, this.hooked ? 1 : 0, dt / 0.4);
    if (this.fresh) { this.fresh = false; this.guess(c, F); }
    // Hooking in takes the slack up over a moment instead of with a jerk.
    this.lineNow = this.hooked ? toward(this.lineNow, this.lineLong, P.hookRate * this.stance * dt) : Math.max(k.d, this.lineLong);
    this.rope(c, line, dt);

    // --- forces: learned part and feedback
    const tired = 1 - 0.6 * this.fatigue, strap = this.strapped ? STRAP_PULL * S : 0, push = LEG_PUSH * S;
    const { calm, stand: slow, hang, plane: fast } = this.gains, o = this.hung, b = this.stance, soft = aloft ? P.aloft : 1, a = clamp(Math.log(Math.max(unit, 1) / 20) / Math.log(P.fullPull / 20), 0, 1);
    for (let i = 0; i < 6; i++) {
      const e = E[ACT[i]]; let f = F[i];
      for (let j = 0, n = 21 * i; j < 21; j++) f -= soft * lerp(lerp(calm[n + j], lerp(slow[n + j], hang[n + j], o), a), fast[n + j], b) * X[j];
      e.on = true; e.fc = f; e.kd = 0;
    }
    const reach = ANKLE_ARM + STRADDLE * (1 - this.strapped), room = (reach * load + this.strapped * STRAP_MOMENT) / Math.max(k.L, 0.4);
    ankle.lo = -room; ankle.hi = room;
    if (this.popping > 0) { const d = 0.5 * (e0.fc - e1.fc); e0.fc = POP_PUSH * S + d; e1.fc = POP_PUSH * S - d; } // manoeuvres.js: he pushes, and keeps only the trim
    this.setLeg(e0, k.len[0], strap, push, rate, dt); this.setLeg(e1, k.len[1], strap, push, rate, dt);
    arms.lo = -ARM_PULL * S * tired; arms.hi = ARM_PUSH * S;
    const da = rate(arms.J);
    if (k.a > this.arm) { // straight arms hang on the grip, stronger than bent ones
      arms.fc -= 6000 * (k.a - this.arm) + 300 * da; arms.kd = 300 + 6000 * dt; arms.lo = -1.8 * ARM_PULL * S * tired;
    } else if (k.a < 0.22) { arms.fc += 6000 * (0.22 - k.a) - 300 * da; arms.kd = 300 + 6000 * dt; arms.hi = 900 * S; }
    // One pair of arms for pulling and for raking.
    hand.hi = Math.min(HAND_FORCE * S * tired, Math.sqrt(Math.max((ARM_PULL * S * tired) ** 2 - Math.min(arms.f, 0) ** 2, 1e4))) * (aloft ? 0.5 : 1); hand.lo = -hand.hi;
    sh.hi = HAND_COUPLE * S * (aloft ? 0.5 : 1); sh.lo = -sh.hi; if (u.flip) sh.on = false;
    if (!auto) { // raw hands hold the sheet angle, whatever comes
      const Iz = kit.rig.inertia.zz + (c.vacuum ? 0 : kit.sail.added.mxx);
      sh.fc = F[5] + Iz * (P.rawHands * P.rawHands * X[11] + 2 * P.rawHands * k.sheetRate); sh.kd = 2 * P.rawHands * Iz;
    }
    for (let i = 0; i < 6; i++) F[i] += (clamp(E[ACT[i]].f, -600, push) - F[i]) * lag(aloft ? 9 : this.stance && !this.strapped ? P.relearn : P.learn);
    const effort = Math.hypot(Math.min(arms.f, 0), hand.f) / (ARM_PULL * S);
    this.fatigue = clamp(this.fatigue + dt * (effort > 0.25 ? TIRE * (effort - 0.25) / 0.75 : -RECOVER), 0, 1);

    // --- the place along the boom where the pull acts: the hands walk until front and back hand share it
    const J = line.J, mz = c.Rr, lineT = line.on ? Math.max(0, -line.f) : 0, Fy = (arms.f * k.reach[0] - lineT * J[0]) * mz[1] + (arms.f * k.reach[1] - lineT * J[1]) * mz[4] + (arms.f * k.reach[2] - lineT * J[2]) * mz[7];
    if (u.flip) this.xg = toward(this.xg, 0, P.letGo * dt); // hands to the mast, the clew is free
    else if (Math.abs(Fy) > 40) this.xg = clamp(this.xg + clamp((side * sh.f) / Fy / 0.2, -1.2, 1.2) * dt, 0.18 * kit.sail.boom, 0.62 * kit.sail.boom);
    else { // nothing to hold up: the hands go where the body is
      const beside = (s.rf[0] - k.hipW[0]) * cy + (s.rf[1] - k.hipW[1]) * sy - Math.sin(k.rake) * kit.sail.boomHeight;
      this.xg = toward(this.xg, clamp(beside, 0.18 * kit.sail.boom, 0.25 * kit.sail.boom), 0.4 * dt);
    }

    // --- pull demanded over pull available, both as moments about the feet
    const B = loads.body, demand = -((-sy * B[0] + cy * B[1]) * ws * Math.cos(k.lean) - B[2] * Math.sin(k.lean)) * k.L;
    const byWeight = Math.max(0, demand / (m * G * this.legLong * Math.sin(leanTop)));
    this.hold += (Math.max(byWeight, effort / tired) - this.hold) * lag(0.12); // or by the arms
    return E;
  }

  /** The forces that hold rig and body still as they are now: three moments and three forces, six unknowns. */
  guess(c, F) {
    const E = c.elements, ids = ACT.slice(), A = [];
    if (this.hooked) ids[3] = LINE; // the line carries, the arms rest
    for (let i = 0; i < 6; i++) { A.push(ids.map((n) => E[n].J[6 + i])); A[i].push(-c.b[6 + i]); }
    for (let i = 0; i < 6; i++) {
      let p = i; for (let j = i + 1; j < 6; j++) if (Math.abs(A[j][i]) > Math.abs(A[p][i])) p = j;
      const r = A[p]; A[p] = A[i]; A[i] = r;
      if (Math.abs(r[i]) < 1e-6) return;
      for (let j = 0; j < 6; j++) if (j !== i) { const f = A[j][i] / r[i]; for (let n = i; n < 7; n++) A[j][n] -= f * r[n]; }
    }
    for (let i = 0; i < 6; i++) F[i] = clamp(A[i][6] / A[i][i], -400, 1200);
    if (this.hooked) { this.lineNow = this.k.d + Math.min(F[3], 0) / LINE_K; F[3] = 0; }
  }

  setLeg(e, len, strap, push, rate, dt) {
    const r = rate(e.J);
    e.lo = -strap; e.hi = push;
    if (len > this.legMax) { // straight: it cannot push, only hang in the strap
      e.fc = -8000 * (len - this.legMax) - 300 * Math.max(r, 0); e.kd = 300 + 8000 * dt; e.hi = 0; e.lo = -1.5 * strap;
    } else if (len < this.legShort - 0.05) { e.fc += 15000 * (this.legShort - 0.05 - len); e.hi = 1.6 * push; }
  }

  /** The fall: feet are free, the harness lets go in the water, the hands keep hold of the boom. */
  fall() { this.down = true; this.strapped = 0; this.manoeuvre = null; this.turn = null; for (let i = 0; i < 2; i++) this.show[i][0] = NaN; }
  limp(c, dt) {
    const { elements: E, s, loads } = c, k = this.k, line = E[LINE], arms = E[ARMS];
    for (const e of E) { e.on = false; e.f = 0; e.fc = 0; }
    if (loads.hipWater > 0.3) this.hooked = false;
    this.pull(line, k.dir, s.rf, false); arms.J.set(line.J);
    let dv = 0; const { v, w, wr, vh } = c;
    for (let i = 0; i < 3; i++) dv += line.J[i] * v[i] + line.J[3 + i] * w[i] + line.J[6 + i] * wr[i] + line.J[9 + i] * vh[i];
    const rope = (e, long, K, C, top) => {
      const x = k.d - long + dt * dv;
      if (x <= 0) return;
      e.on = true; e.fc = -(K * x + C * dv); e.kd = C + K * dt; e.lo = -top; e.hi = 0;
    };
    if (this.hooked) rope(line, this.lineLong, 9000, 500, 5000);
    rope(arms, this.armMax, 1500, 200, 220 * this.strength);
    this.hold = 0;
    return E;
  }

  /** Feet and hands for drawing, world coordinates. */
  points(c, feet, hands) {
    const k = this.k, { p, Rb, Rr, s, h } = c;
    for (let i = 0; i < 2; i++) {
      const f = this.feet[i], o = feet[i], S = this.show[i];
      for (let j = 0; j < 3; j++) o[j] = p[j] + Rb[3 * j] * f[0] + Rb[3 * j + 1] * f[1] + Rb[3 * j + 2] * f[2];
      if (this.down) { // legs trail below the hips
        const g = [h[0] + (i ? -0.25 : 0.25) * k.cy, h[1] + (i ? -0.25 : 0.25) * k.sy, h[2] - 0.75];
        for (let j = 0; j < 3; j++) { S[j] = S[0] !== S[0] || S[j] !== S[j] ? o[j] : S[j] + (g[j] - S[j]) * 0.06; }
        if (S[1] !== S[1]) S[1] = o[1]; if (S[2] !== S[2]) S[2] = o[2];
        const l = Math.hypot(S[0] - h[0], S[1] - h[1], S[2] - h[2]), q = Math.min(1, this.legMax / Math.max(l, 1e-6));
        for (let j = 0; j < 3; j++) o[j] = S[j] = h[j] + (S[j] - h[j]) * q;
      }
      const x = Math.max(0.05, this.xg + (i ? 0.28 : -0.28)), y = this.side * GRIP_SIDE * Math.min(1, x / 0.35), z = this.kit.sail.boomHeight, H = hands[i];
      for (let j = 0; j < 3; j++) H[j] = p[j] + s.rf[j] + Rr[3 * j] * x + Rr[3 * j + 1] * y + Rr[3 * j + 2] * z;
      if (this.down && k.d > 1.3) for (let j = 0; j < 3; j++) H[j] = h[j] + (H[j] - h[j]) * (0.6 / k.d);
    }
  }
}
/** For manoeuvres.js: the strength of an 80 kg sailor, one source for both. */
export const STRENGTH = { LEG_PUSH, ANKLE_ARM, STRADDLE, ARM_PULL, ARM_PUSH, HAND_FORCE, HAND_COUPLE, TIRE, RECOVER, HEEL_RANGE, LEAN_FRICTION };
