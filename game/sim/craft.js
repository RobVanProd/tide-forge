// Board, rig and rider as one mechanical system.
//
// Unknowns: velocity of the board origin and angular velocity of the board, angular
// velocity of the rig about the moment-free mast foot, velocity of the rider's centre of
// mass: 12 numbers, all in world axes. Their mass matrix holds the board, the water that
// moves with it, the rig with its air and the rider, so the force in the mast foot is
// solved and never lagged. Every force between the three bodies is an "element": a
// direction J in the space of the unknowns and a magnitude f. The same J gives the rate of
// the element and spreads f over the bodies, so internal forces cancel in pairs and
// their moments too.
//
// Step: (M + dt D) du = dt (F + sum J f), damping taken at the end of the step, then
// positions with the new velocities. Elements at a limit are held there and the system is
// solved again. Derivation, checks and limits: docs/windsurf/craft.md.
import { attitude, clamp, cross, fromAttitude, qintegrate, qmul, qnorm, qrot, smoothstep, wrapPi, DEG } from './math.js';
import { makeHull, hullForces, hullOut } from './hull.js';
import { makeFin, finForces, finOut, finState } from './fin.js';
import { sailForces, sailOut, sailState, settleSail } from './sail.js';
import { Rider, FRONT, REAR, LINE, ARMS, HAND, SHEET, ELEMENTS, ACT } from './rider.js';

const G = 9.81, RHO_W = 1025, RHO_A = 1.21;
export const SUBSTEP = 1 / 240;
const N = 12, V0 = 0, WB = 3, WR = 6, VH = 9;

// DESIGN CHOICE: game rules of a fall, seconds in the water and of the restart.
const T_FALLEN = 2.2, T_START = 2.6;
// DESIGN CHOICE: lean of a standing start, degrees.
const START_LEAN = 8;

const vec = () => [0, 0, 0];
/** Rotation matrix (row major) of a body-to-world quaternion. */
const rotation = (R, q) => {
  const [w, x, y, z] = q;
  R[0] = 1 - 2 * (y * y + z * z); R[1] = 2 * (x * y - w * z); R[2] = 2 * (x * z + w * y);
  R[3] = 2 * (x * y + w * z); R[4] = 1 - 2 * (x * x + z * z); R[5] = 2 * (y * z - w * x);
  R[6] = 2 * (x * z - w * y); R[7] = 2 * (y * z + w * x); R[8] = 1 - 2 * (x * x + y * y);
};
const apply = (o, R, x, y, z) => {
  o[0] = R[0] * x + R[1] * y + R[2] * z; o[1] = R[3] * x + R[4] * y + R[5] * z; o[2] = R[6] * x + R[7] * y + R[8] * z;
  return o;
};
/** Quaternion of a rotation matrix given by its columns. */
const fromColumns = (o, x, y, z) => {
  const t = x[0] + y[1] + z[2];
  if (t > 0) { const s = Math.sqrt(t + 1) * 2; o[0] = s / 4; o[1] = (y[2] - z[1]) / s; o[2] = (z[0] - x[2]) / s; o[3] = (x[1] - y[0]) / s; }
  else if (x[0] > y[1] && x[0] > z[2]) { const s = Math.sqrt(1 + x[0] - y[1] - z[2]) * 2; o[0] = (y[2] - z[1]) / s; o[1] = s / 4; o[2] = (y[0] + x[1]) / s; o[3] = (z[0] + x[2]) / s; }
  else if (y[1] > z[2]) { const s = Math.sqrt(1 + y[1] - x[0] - z[2]) * 2; o[0] = (z[0] - x[2]) / s; o[1] = (y[0] + x[1]) / s; o[2] = s / 4; o[3] = (z[1] + y[2]) / s; }
  else { const s = Math.sqrt(1 + z[2] - x[0] - y[1]) * 2; o[0] = (x[1] - y[0]) / s; o[1] = (z[0] + x[2]) / s; o[2] = (z[1] + y[2]) / s; o[3] = s / 4; }
  return qnorm(o);
};
/** W = R B R^T for a 3x3 block of a 6x6 matrix, added into the big matrix. */
const T9 = new Float64Array(9);
const addRotated = (M, i, j, R, B, bi, bj, s) => {
  for (let a = 0; a < 3; a++) for (let c = 0; c < 3; c++) {
    T9[3 * a + c] = R[3 * a] * B[6 * bi + bj + c] + R[3 * a + 1] * B[6 * (bi + 1) + bj + c] + R[3 * a + 2] * B[6 * (bi + 2) + bj + c];
  }
  for (let a = 0; a < 3; a++) for (let c = 0; c < 3; c++) {
    M[N * (i + a) + j + c] += s * (T9[3 * a] * R[3 * c] + T9[3 * a + 1] * R[3 * c + 1] + T9[3 * a + 2] * R[3 * c + 2]);
  }
};
/** Inertia tensor {xx, yy, zz, xz} (xz = sum of m x z) in world axes. */
const worldInertia = (o, R, I) => {
  for (let a = 0; a < 3; a++) for (let c = a; c < 3; c++) {
    const A = 3 * a, C = 3 * c;
    o[A + c] = o[C + a] = R[A] * I.xx * R[C] + R[A + 1] * I.yy * R[C + 1] + R[A + 2] * I.zz * R[C + 2]
      - I.xz * (R[A] * R[C + 2] + R[A + 2] * R[C]);
  }
};
/** Solve the symmetric positive definite system in place (LDL^T); L and x are scratch and result. */
const solve = (M, b, x, L) => {
  for (let j = 0; j < N; j++) {
    let d = M[N * j + j];
    for (let k = 0; k < j; k++) d -= L[N * j + k] * L[N * j + k] * L[N * k + k];
    L[N * j + j] = d;
    const inv = 1 / d;
    for (let i = j + 1; i < N; i++) {
      let s = M[N * i + j];
      for (let k = 0; k < j; k++) s -= L[N * i + k] * L[N * j + k] * L[N * k + k];
      L[N * i + j] = s * inv;
    }
  }
  for (let i = 0; i < N; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= L[N * i + k] * x[k]; x[i] = s; }
  for (let i = 0; i < N; i++) x[i] /= L[N * i + i];
  for (let i = N - 1; i >= 0; i--) { let s = x[i]; for (let k = i + 1; k < N; k++) s -= L[N * k + i] * x[k]; x[i] = s; }
};

// Balance help for the player. NOT PHYSICS and a DESIGN CHOICE: forces from nowhere, as if a hand held board, rig and
// hips, that push toward the rider's own plan. Stiffness, damping and the most each may give, at aid = 1.
// With aid = 0 (tests, gates, the switch in the page) none of this runs.
export const AID = { heel: [600, 120, 180], trim: [300, 150, 150], lean: [500, 80, 160], rake: [200, 60, 100], hips: [300, 160, 140] }; // N m/rad, N m s, N m; hips N/m, N s/m, N

const STILL = { sample(x, y, t, o) { o.z = 0; o.n[0] = o.n[1] = 0; o.n[2] = 1; o.u.fill(0); return o; }, elevation: () => 0 };

export class Craft {
  /**
   * `vacuum` removes air (tests). `restart` false leaves a fallen rider in the water. `aid` 0 to 1: see AID.
   */
  constructor({ kit, sea, wind, x = 0, y = 0, heading = 0, side = 1, speed = 0, vacuum = false, restart = true, practice = true, aid = 0 }) {
    this.kit = kit; this.sea = sea; this.wind = wind; this.vacuum = vacuum; this.restart = restart; this.aid = aid;
    this.hull = makeHull(kit.board); this.fin = makeFin(kit.fin); this.sail = kit.sail;
    this.hOut = hullOut(); this.fOut = finOut(); this.sOut = sailOut();
    this.t = 0;
    this.p = vec(); this.q = [1, 0, 0, 0]; this.v = vec(); this.w = vec();
    this.qr = [1, 0, 0, 0]; this.wr = vec();
    this.h = vec(); this.vh = vec();
    this.body = { p: this.p, q: this.q, v: this.v, w: this.w };
    this.rigPose = { foot: vec(), footV: vec(), q: this.qr, w: this.wr };
    this.mastPoint = [kit.mast.x, 0, kit.mast.z];
    this.elements = ELEMENTS.map(() => ({ J: new Float64Array(N), fc: 0, kd: 0, lo: 0, hi: 0, f: 0, on: false }));
    this.M = new Float64Array(N * N); this.K = new Float64Array(N * N); this.L = new Float64Array(N * N);
    this.b = new Float64Array(N); this.rhs = new Float64Array(N); this.du = new Float64Array(N); this.u = new Float64Array(N);
    this.Rb = new Float64Array(9); this.Rr = new Float64Array(9);
    this.Ib = new Float64Array(9); this.Ir = new Float64Array(9);
    this.s = { rf: vec(), cb: vec(), cr: vec(), F: vec(), M: vec(), a: vec(), c: vec(), wind: vec(), sea: { n: [0, 0, 1], u: vec() }, Rfm: new Float64Array(9) };
    this.loads = { hull: vec(), fin: vec(), sail: vec(), boom: vec(), body: vec(), feet: [vec(), vec()], foot: vec(), wind: vec(), hipWater: 0 };
    // Rig in the water. DESIGN CHOICE: it displaces 1.25 times its own mass; the nodes are the mast
    // head, the mast at two heights, the clew and the middle of the cloth.
    const S = kit.sail, top = S.tack + S.luff, vol = (1.25 * kit.rig.mass) / RHO_W;
    this.nodes = [
      { r: [0, 0, top], V: 0.15 * vol, A: 0.05, An: 0.10 * S.area }, { r: [0, 0, 0.7 * top], V: 0.2 * vol, A: 0.05, An: 0.15 * S.area },
      { r: [0, 0, 0.35 * top], V: 0.25 * vol, A: 0.05, An: 0.1 * S.area }, { r: [S.boom, 0, S.boomHeight], V: 0.25 * vol, A: 0.04, An: 0.2 * S.area },
      { r: [0.45 * S.boom, 0, 0.45 * top], V: 0.15 * vol, A: 0.02, An: 0.45 * S.area },
    ];
    this.rider = new Rider(kit, side);
    this.state = 'sailing'; this.crash = null; this.since = 0;
    this.airtime = 0; this.dry = 0; this.nose = 9; this.loose = 9; this.lost = 0; this.fine = 0;
    this.pose = {
      board: { p: this.p, q: this.q }, rig: { q: this.qr, foot: this.rigPose.foot },
      sail: { side, camber: 0, twist: 0, luffing: 0, sheet: 0 },
      rider: { hip: this.h, feet: [vec(), vec()], hands: [vec(), vec()], side: -side, state: 'sailing', lean: 0 },
    };
    this.info = {
      t: 0, state: 'sailing', speed: 0, course: heading, heading, leeway: 0, twa: 0, tws: 0, awa: 0, aws: 0, vmg: 0, trim: 0, heel: 0,
      planing: false, airborne: false, airtime: 0, wettedLength: 0, dynLiftFraction: 0, finAlpha: 0, finVent: 0, finLoad: 0,
      aoa: 0, CL: 0, sheetAngle: 0, boomTension: 0, holdFraction: 0, feetLoad: 0, mastRake: 0, mastLean: 0, crash: null,
      // beyond the contract
      hooked: false, feetForce: [0, 0], strapped: 0, yawRate: 0, awBoat: 0, hullDrag: 0, hullSide: 0, drive: 0, sailSide: 0, noseClear: 0, fatigue: 0,
      grip: 0, handForce: 0, sheetTorque: 0, wettedArea: 0, riderLean: 0, side, aid: 0, // aid: share of the balance help in use
      forces: ['sail', 'boom', 'weight', 'hull', 'fin', 'mastFoot', 'frontFoot', 'rearFoot'].map((name) => ({ name, at: vec(), F: vec() })),
    };
    this.rider.level = this.balancePoint();
    if (practice) { this.rider.gains = practised(kit); this.rider.bends = true; }
    this.place(x, y, heading, side, speed);
  }

  /** Where the rider's weight floats the board level, or the best a sinking board offers. */
  balancePoint() {
    const { kit, hull, hOut } = this, W = kit.totalMass * G, m = kit.mast.x, b = { p: [0, 0, 0], q: [1, 0, 0, 0], v: vec(), w: vec() };
    let lo = -kit.mast.z, hi = 0.02;
    for (let i = 0; i < 24; i++) { b.p[2] = 0.5 * (lo + hi); hullForces(hull, b, STILL, 0, hOut); if (hOut.F[2] > W) lo = b.p[2]; else hi = b.p[2]; }
    this.draft = -b.p[2];
    this.floats = b.p[2] > -kit.mast.z + 0.01; // deck above water with everybody aboard
    const xb = -hOut.M[1] / Math.max(hOut.F[2], 1);
    return clamp((kit.totalMass * xb - kit.rig.mass * (m - 0.2) - kit.board.mass * kit.board.com[0]) / kit.rider.mass, m - 0.6, m + 0.1);
  }

  /** Put the craft on the water, balanced as well as statics by eye allow, moving at `speed`. `again`: one step on from the balance found last. */
  place(x, y, heading, side, speed, again = false) {
    const { kit, sea, rider } = this, planing = speed > 5;
    if (sea.advance && !(sea.t >= this.t)) sea.advance(this.t);
    // Lying on the slope of the water and moving with it.
    const c = Math.cos(heading), n = Math.sin(heading), o = this.s.sea;
    sea.sample(x + c, y + n, this.t, o);
    const up = -(o.n[0] * c + o.n[1] * n) / o.n[2], over = -(o.n[1] * c - o.n[0] * n) / o.n[2];
    this.p[0] = x; this.p[1] = y; this.p[2] = o.z - up - (planing ? 0.03 : this.draft);
    fromAttitude(this.q, heading, (planing ? 3 : 1) * DEG + Math.atan(up), Math.atan(over));
    this.v[0] = speed * c; this.v[1] = speed * n; this.v[2] = o.u[2] + (speed - o.u[0] * c - o.u[1] * n) * up;
    this.w.fill(0); this.wr.fill(0);
    if (!again) { rider.reset(side, planing); this.sState = sailState(this.sail, side); this.aim = 12 * DEG; }
    this.fState = finState();
    // Sheet for a middling angle of attack and lean against the pull, each by halves until they agree.
    // Standing he starts with a half open sail and closes it as his body goes out.
    const top = (planing ? 32 : START_LEAN) * DEG;
    for (let n = again ? 18 : 0; n < 20; n++) {
      rider.placeHip(this, heading);
      for (let i = 0; i < 3; i++) this.vh[i] = this.v[i];
      if (this.vacuum || (again && n === 19)) break;
      settleSail(this.sail, this.rigPose, this.wind, this.t, this.sState, this.sOut);
      if (n === 19) break;
      const i = this.sOut.info, was = rider.lean;
      if (i.aws > 1) rider.sheet = clamp(rider.sheet + 0.6 * (-side * i.aoa - this.aim), 3 * DEG, 95 * DEG);
      rider.leanTo(this);
      this.aim = clamp(this.aim + 0.3 * (top - rider.lean), DEG, 12 * DEG);
      rider.lean = was + 0.5 * (rider.lean - was);
    }
    this.state = 'sailing'; this.crash = null; this.since = 0; this.airtime = 0; this.dry = 0; this.nose = 9; this.loose = 9; this.lost = 0;
    rider.sense(this);
    this.report();
  }

  /** Rig attitude from rake (aft +), lean (windward +) and sheet angle (toward the sail's side +). */
  poseRig(yaw, side, rake, lean, sheet) {
    const c = Math.cos(yaw), s = Math.sin(yaw), ws = -side;
    let mx = -Math.tan(rake), my = ws * Math.tan(lean), mz = 1;
    const l = 1 / Math.hypot(mx, my, mz); mx *= l; my *= l; mz *= l;
    const m = [c * mx - s * my, s * mx + c * my, mz], aft = [-c, -s, 0];
    const d = aft[0] * m[0] + aft[1] * m[1];
    for (let i = 0; i < 3; i++) aft[i] -= d * m[i];
    const n = 1 / Math.hypot(aft[0], aft[1], aft[2]);
    for (let i = 0; i < 3; i++) aft[i] *= n;
    const o = cross(vec(), m, aft), cd = Math.cos(sheet), sd = -side * Math.sin(sheet), X = [0, 0, 0];
    for (let i = 0; i < 3; i++) X[i] = cd * aft[i] + sd * o[i];
    fromColumns(this.qr, X, cross(vec(), m, X), m);
  }

  /** The balance help: see AID. Damping is taken at the end of the step like the other forces. */
  help(M, b, dt) {
    const X = this.rider.dev, k = this.rider.k, side = this.rider.side, { cy, sy } = k, a = this.aid; let most = 0;
    const along = [side * cy, side * sy, 0], over = [-sy, cy, 0], windward = [side * sy, -side * cy, 0];
    // [first unknown, axis, deviation, rate, which]; the rates of the rig are those of the mast in the level frame.
    for (const [at, e, x, r, [K, C, top]] of [[WB, along, X[2], X[6], AID.heel], [WB, over, X[1], -X[7], AID.trim], [VH, windward, X[16], X[19], AID.hips],
      [WR, along, X[10], X[12], AID.lean], [WR, over, X[9], -X[13], AID.rake]]) {
      const f = -a * (K * x + C * r), g = clamp(f, -a * top, a * top), s = e === over ? -1 : 1; // turning about `over` puts bow and mast down forward
      most = Math.max(most, Math.abs(g) / top);
      for (let i = 0; i < 2; i++) { b[at + i] += s * g * e[i]; if (g === f) for (let j = 0; j < 2; j++) M[N * (at + i) + at + j] += dt * a * C * e[i] * e[j]; }
    }
    this.info.aid = most;
  }

  /** Rotation matrices and the world offsets that hang on them. */
  kinematics() {
    const { Rb, Rr, p, v, w, s, rigPose, kit } = this, m = this.mastPoint;
    rotation(Rb, this.q); rotation(Rr, this.qr);
    apply(s.rf, Rb, m[0], m[1], m[2]);
    const cb = kit.board.com, cr = kit.rig.com;
    apply(s.cb, Rb, cb[0], cb[1], cb[2]); apply(s.cr, Rr, cr[0], cr[1], cr[2]);
    const f = rigPose.foot, fv = rigPose.footV, r = s.rf;
    f[0] = p[0] + r[0]; f[1] = p[1] + r[1]; f[2] = p[2] + r[2];
    fv[0] = v[0] + w[1] * r[2] - w[2] * r[1]; fv[1] = v[1] + w[2] * r[0] - w[0] * r[2]; fv[2] = v[2] + w[0] * r[1] - w[1] * r[0];
  }

  /** Advance by dt in substeps of at most 1/240 s; impacts are cut finer. */
  step(controls, dt) {
    const n = Math.max(1, Math.ceil(dt / SUBSTEP - 1e-6)), h = dt / n;
    for (let i = 0; i < n; i++) {
      if (this.state === 'waterstart') { this.waterstart(h); continue; }
      // Water entry is shorter than a substep: cut it in four while the slamming lasts.
      const cut = this.hard > 0 || (this.dry > 0 && this.v[2] < -0.5) ? 4 : 1;
      for (let j = 0; j < cut; j++) this.substep(controls, h / cut);
      this.hard = this.hOut.info.slam > 1500 ? 0.03 : Math.max((this.hard ?? 0) - h, 0);
      this.watch(h);
    }
    this.report();
  }

  substep(controls, dt) {
    const { kit, p, q, v, w, wr, h, vh, s, Rb, Rr, M, b, rider, hOut, fOut, sOut, loads, elements } = this;
    this.kinematics();
    const { rf, cb, cr, F, M: Mo, a } = s, t = this.t;
    M.fill(0); b.fill(0);

    // --- board: water, then weight, windage and gyroscopic terms, moments about its origin
    hullForces(this.hull, this.body, this.sea, t, hOut, dt);
    finForces(this.fin, this.body, this.sea, t, this.fState, dt, fOut);
    const fh = hOut.F, mh = hOut.M, ff = fOut.F, mf = fOut.M;
    apply(F, Rb, fh[0] + ff[0], fh[1] + ff[1], fh[2] + ff[2]); apply(Mo, Rb, mh[0] + mf[0], mh[1] + mf[1], mh[2] + mf[2]);
    b[0] += F[0]; b[1] += F[1]; b[2] += F[2]; b[3] += Mo[0]; b[4] += Mo[1]; b[5] += Mo[2];
    for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) {
      addRotated(M, 3 * i, 3 * j, Rb, hOut.A, 3 * i, 3 * j, 1);
      addRotated(M, 3 * i, 3 * j, Rb, hOut.D, 3 * i, 3 * j, dt);
      addRotated(M, 3 * i, 3 * j, Rb, fOut.D, 3 * i, 3 * j, dt);
    }
    const B = kit.board, mb = B.mass;
    if (!this.vacuum) this.boardWind(b, cb);
    worldInertia(this.Ib, Rb, B.inertia);
    this.rigid(M, b, V0, WB, mb, cb, this.Ib, w, true);

    // --- rig: moments about the mast foot, then carried to the board by the foot's motion
    const R = kit.rig, mr = R.mass, Ir = this.Ir;
    worldInertia(Ir, Rr, R.inertia);
    const Q = this.Qf ?? (this.Qf = vec()), T = this.Qr ?? (this.Qr = vec());
    Q.fill(0); T.fill(0);
    if (!this.vacuum) {
      sailForces(this.sail, this.rigPose, this.wind, t, this.sState, dt, sOut);
      for (let i = 0; i < 3; i++) { Q[i] = sOut.F[i]; T[i] = sOut.M[i]; }
    }
    // Centripetal acceleration of the foot; the rest of its acceleration is in the unknowns.
    const wf = w[0] * rf[0] + w[1] * rf[1] + w[2] * rf[2], w2 = w[0] * w[0] + w[1] * w[1] + w[2] * w[2];
    for (let i = 0; i < 3; i++) a[i] = w[i] * wf - rf[i] * w2;
    const Mff = s.Rfm, Mfr = this.Mfr ?? (this.Mfr = new Float64Array(9)), Mrr = this.Mrr ?? (this.Mrr = new Float64Array(9));
    this.rigEquations(Q, T, a, cr, mr, Mff, Mfr, Mrr);
    this.rigWater(Q, T, Mff, Mfr, Mrr, dt);
    this.carry(M, b, rf, Q, T, Mff, Mfr, Mrr);

    // --- rider: a point mass
    const m = kit.rider.mass;
    for (let i = 0; i < 3; i++) M[N * (VH + i) + VH + i] += m;
    b[VH + 2] -= m * G;
    this.riderAir(b); this.riderWater(M, b, dt);

    // --- forces between the bodies
    rider.control(this, controls, dt);
    if (this.aid > 0 && this.state === 'sailing' && !rider.down) this.help(M, b, dt); else this.info.aid = 0;
    const { K, L, rhs, du, u } = this;
    for (let i = 0; i < 3; i++) { u[i] = v[i]; u[WB + i] = w[i]; u[WR + i] = wr[i]; u[VH + i] = vh[i]; }
    for (const e of elements) e.held = !e.on ? 0 : NaN;
    for (let pass = 0; pass < 6; pass++) {
      K.set(M); for (let i = 0; i < N; i++) rhs[i] = dt * b[i];
      for (const e of elements) {
        const J = e.J, free = e.held !== e.held;
        const f = free ? e.fc : e.held;
        if (f !== 0) for (let i = 0; i < N; i++) rhs[i] += dt * f * J[i];
        if (free && e.kd > 0) {
          const k = dt * e.kd;
          for (let i = 0; i < N; i++) if (J[i] !== 0) { const g = k * J[i], r = N * i; for (let j = 0; j <= i; j++) K[r + j] += g * J[j]; }
        }
      }
      solve(K, rhs, du, L);
      let again = false;
      for (const e of elements) {
        if (e.held === e.held) { e.f = e.held; continue; }
        let r = 0;
        for (let i = 0; i < N; i++) r += e.J[i] * du[i];
        e.f = e.fc - e.kd * r;
        if (e.f < e.lo - 1e-9 || e.f > e.hi + 1e-9) { e.held = clamp(e.f, e.lo, e.hi); e.f = e.held; again = true; }
      }
      if (!again) break;
    }
    this.felt(Q, Mff, Mfr, a, dt);
    for (let i = 0; i < 3; i++) { v[i] += du[i]; w[i] += du[WB + i]; wr[i] += du[WR + i]; vh[i] += du[VH + i]; }
    for (let i = 0; i < 3; i++) { p[i] += dt * v[i]; h[i] += dt * vh[i]; }
    qintegrate(q, w, dt); qintegrate(this.qr, wr, dt);
    this.t += dt;
  }

  /** Mass, weight and gyroscopic terms of a rigid body about a point with offset c to its centre. */
  rigid(M, b, iv, iw, m, c, I, om, central) {
    const [x, y, z] = c, Io = this.Io ?? (this.Io = new Float64Array(9));
    for (let i = 0; i < 9; i++) Io[i] = I[i];
    if (central) { // move the tensor from the centre to the point
      const r2 = x * x + y * y + z * z;
      for (let i = 0; i < 3; i++) { Io[4 * i] += m * r2; for (let j = 0; j < 3; j++) Io[3 * i + j] -= m * c[i] * c[j]; }
    }
    for (let i = 0; i < 3; i++) M[N * (iv + i) + iv + i] += m;
    // dw enters the force as dw x c, dv the moment as c x dv
    const C = this.C9 ?? (this.C9 = new Float64Array(9));
    C[1] = z; C[2] = -y; C[3] = -z; C[5] = x; C[6] = y; C[7] = -x;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      M[N * (iv + i) + iw + j] += m * C[3 * i + j]; M[N * (iw + j) + iv + i] += m * C[3 * i + j];
      M[N * (iw + i) + iw + j] += Io[3 * i + j];
    }
    const wc = om[0] * x + om[1] * y + om[2] * z, w2 = om[0] * om[0] + om[1] * om[1] + om[2] * om[2];
    const H0 = Io[0] * om[0] + Io[1] * om[1] + Io[2] * om[2], H1 = Io[3] * om[0] + Io[4] * om[1] + Io[5] * om[2], H2 = Io[6] * om[0] + Io[7] * om[1] + Io[8] * om[2];
    b[iv] -= m * (om[0] * wc - x * w2); b[iv + 1] -= m * (om[1] * wc - y * w2); b[iv + 2] -= m * (om[2] * wc - z * w2 + G);
    b[iw] -= om[1] * H2 - om[2] * H1 + y * m * G; b[iw + 1] -= om[2] * H0 - om[0] * H2 - x * m * G; b[iw + 2] -= om[0] * H1 - om[1] * H0;
  }

  /**
   * Rig in terms of the foot's velocity and its own rotation: forces Q, T and the blocks
   * Mff, Mfr (foot row, rotation column), Mrr. The air that moves with the cloth counts only
   * square to it; a turning sail also meets its own tangential speed sideways, the term
   * that keeps the energy of that air balanced (same as in hull.js).
   */
  rigEquations(Q, T, a, c, m, Mff, Mfr, Mrr) {
    const { Ir, Rr, wr } = this, [x, y, z] = c;
    Mff.fill(0); Mff[0] = Mff[4] = Mff[8] = m;
    Mfr[0] = 0; Mfr[1] = m * z; Mfr[2] = -m * y; Mfr[3] = -m * z; Mfr[4] = 0; Mfr[5] = m * x; Mfr[6] = m * y; Mfr[7] = -m * x; Mfr[8] = 0;
    Mrr.set(Ir);
    const wc = wr[0] * x + wr[1] * y + wr[2] * z, w2 = wr[0] * wr[0] + wr[1] * wr[1] + wr[2] * wr[2];
    const fx = -m * (a[0] + wr[0] * wc - x * w2), fy = -m * (a[1] + wr[1] * wc - y * w2), fz = -m * (a[2] + wr[2] * wc - z * w2 + G);
    Q[0] += fx; Q[1] += fy; Q[2] += fz;
    const H0 = Ir[0] * wr[0] + Ir[1] * wr[1] + Ir[2] * wr[2], H1 = Ir[3] * wr[0] + Ir[4] * wr[1] + Ir[5] * wr[2], H2 = Ir[6] * wr[0] + Ir[7] * wr[1] + Ir[8] * wr[2];
    const gx = -m * a[0], gy = -m * a[1], gz = -m * (a[2] + G);
    T[0] += y * gz - z * gy - (wr[1] * H2 - wr[2] * H1);
    T[1] += z * gx - x * gz - (wr[2] * H0 - wr[0] * H2);
    T[2] += x * gy - y * gx - (wr[0] * H1 - wr[1] * H0);
    if (this.vacuum) return;
    const A = this.sail.added, n = this.nr ?? (this.nr = vec()), g = this.gr ?? (this.gr = vec());
    for (let i = 0; i < 3; i++) n[i] = Rr[3 * i + 1];
    // Sum over the cloth of dm (r x n), r = x X + z Z.
    for (let i = 0; i < 3; i++) g[i] = A.mx * Rr[3 * i + 2] - A.mz * Rr[3 * i];
    // Air relative to the foot: the boom's apparent wind without the part due to rotation.
    const aw = this.sOut.info.aw, r = this.ra ?? (this.ra = vec());
    apply(r, Rr, 0.5 * this.sail.boom, 0, this.sail.boomHeight);
    const ux = -(aw[0] + wr[1] * r[2] - wr[2] * r[1]), uy = -(aw[1] + wr[2] * r[0] - wr[0] * r[2]), uz = -(aw[2] + wr[0] * r[1] - wr[1] * r[0]);
    const s = n[0] * (a[0] - (wr[1] * uz - wr[2] * uy)) + n[1] * (a[1] - (wr[2] * ux - wr[0] * uz)) + n[2] * (a[2] - (wr[0] * uy - wr[1] * ux));
    for (let i = 0; i < 3; i++) {
      Q[i] -= A.m * s * n[i]; T[i] -= s * g[i];
      for (let j = 0; j < 3; j++) {
        Mff[3 * i + j] += A.m * n[i] * n[j]; Mfr[3 * i + j] += n[i] * g[j];
        const Xi = Rr[3 * i], Xj = Rr[3 * j], Zi = Rr[3 * i + 2], Zj = Rr[3 * j + 2];
        Mrr[3 * i + j] += A.mxx * Zi * Zj + A.mzz * Xi * Xj - A.mxz * (Xi * Zj + Zi * Xj);
      }
    }
  }

  /** Buoyancy and drag of the rig where it touches the water; nothing while it is clear of it. */
  rigWater(Q, T, Mff, Mfr, Mrr, dt) {
    const { Rr, rigPose, wr, s, sea, t } = this, r = this.rn ?? (this.rn = vec()), o = s.sea;
    this.rigWet = 0;
    for (const n of this.nodes) {
      apply(r, Rr, n.r[0], n.r[1], n.r[2]);
      const z = rigPose.foot[2] + r[2];
      if (z > this.p[2] + 1.2) continue;
      sea.sample(rigPose.foot[0] + r[0], rigPose.foot[1] + r[1], t, o);
      const wet = clamp((o.z - z) / 0.12 + 0.5, 0, 1);
      if (wet <= 0) continue;
      this.rigWet = Math.max(this.rigWet, wet);
      const vx = rigPose.footV[0] + wr[1] * r[2] - wr[2] * r[1] - o.u[0], vy = rigPose.footV[1] + wr[2] * r[0] - wr[0] * r[2] - o.u[1], vz = rigPose.footV[2] + wr[0] * r[1] - wr[1] * r[0] - o.u[2];
      const speed = Math.hypot(vx, vy, vz), nx = Rr[1], ny = Rr[4], nz = Rr[7], vn = vx * nx + vy * ny + vz * nz;
      const c = 0.5 * RHO_W * n.A * wet * speed, cn = 0.5 * RHO_W * 1.2 * n.An * wet * Math.abs(vn);
      const fx = -c * vx - cn * vn * nx, fy = -c * vy - cn * vn * ny, fz = -c * vz - cn * vn * nz + RHO_W * G * n.V * wet;
      Q[0] += fx; Q[1] += fy; Q[2] += fz;
      T[0] += r[1] * fz - r[2] * fy; T[1] += r[2] * fx - r[0] * fz; T[2] += r[0] * fy - r[1] * fx;
      for (let k = 0; k < 4; k++) { // damping: three axes, then the cloth normal
        const ex = k < 3 ? +(k === 0) : nx, ey = k < 3 ? +(k === 1) : ny, ez = k < 3 ? +(k === 2) : nz, d = 2 * dt * (k < 3 ? c : cn);
        if (d === 0) continue;
        const e = [ex, ey, ez], g = [r[1] * ez - r[2] * ey, r[2] * ex - r[0] * ez, r[0] * ey - r[1] * ex];
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { Mff[3 * i + j] += d * e[i] * e[j]; Mfr[3 * i + j] += d * e[i] * g[j]; Mrr[3 * i + j] += d * g[i] * g[j]; }
      }
    }
  }

  /** The foot moves with the board, v_foot = v + w x r: spread the rig's blocks over the unknowns. */
  carry(M, b, r, Q, T, Mff, Mfr, Mrr) {
    const X = this.X9 ?? (this.X9 = new Float64Array(9)); // d v_foot / d w
    X[1] = r[2]; X[2] = -r[1]; X[3] = -r[2]; X[5] = r[0]; X[6] = r[1]; X[7] = -r[0];
    const MX = this.MX ?? (this.MX = new Float64Array(9));
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) MX[3 * i + j] = Mff[3 * i] * X[j] + Mff[3 * i + 1] * X[3 + j] + Mff[3 * i + 2] * X[6 + j];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      M[N * i + j] += Mff[3 * i + j];
      M[N * i + WB + j] += MX[3 * i + j]; M[N * (WB + j) + i] += MX[3 * i + j];
      M[N * (WB + i) + WB + j] += X[i] * MX[j] + X[3 + i] * MX[3 + j] + X[6 + i] * MX[6 + j];
      M[N * i + WR + j] += Mfr[3 * i + j]; M[N * (WR + j) + i] += Mfr[3 * i + j];
      const c = X[i] * Mfr[j] + X[3 + i] * Mfr[3 + j] + X[6 + i] * Mfr[6 + j];
      M[N * (WB + i) + WR + j] += c; M[N * (WR + j) + WB + i] += c;
      M[N * (WR + i) + WR + j] += Mrr[3 * i + j];
    }
    b[0] += Q[0]; b[1] += Q[1]; b[2] += Q[2];
    b[3] += r[1] * Q[2] - r[2] * Q[1]; b[4] += r[2] * Q[0] - r[0] * Q[2]; b[5] += r[0] * Q[1] - r[1] * Q[0];
    b[6] += T[0]; b[7] += T[1]; b[8] += T[2];
  }

  /** Windage of the board at its centre, as three flat faces in its own axes. */
  boardWind(b, c) {
    const { Rb, p, v, w, s, t } = this, W = s.wind, A = this.kit.board.dragArea;
    this.wind.at(p[0] + c[0], p[1] + c[1], Math.max(p[2] + c[2], 0.3), t, W);
    const x = W[0] - v[0] - w[1] * c[2] + w[2] * c[1], y = W[1] - v[1] - w[2] * c[0] + w[0] * c[2], z = W[2] - v[2] - w[0] * c[1] + w[1] * c[0];
    const u0 = Rb[0] * x + Rb[3] * y + Rb[6] * z, u1 = Rb[1] * x + Rb[4] * y + Rb[7] * z, u2 = Rb[2] * x + Rb[5] * y + Rb[8] * z;
    // Out of the water the whole bottom meets the air; afloat only what stands clear of it.
    const k = 0.5 * RHO_A * Math.hypot(u0, u1, u2), open = this.dry > 0 ? 1 : 0.5;
    apply(W, Rb, k * A.front * u0, k * A.side * u1 * open, k * A.plan * u2 * (this.dry > 0 ? 1 : 0));
    b[0] += W[0]; b[1] += W[1]; b[2] += W[2];
    b[3] += c[1] * W[2] - c[2] * W[1]; b[4] += c[2] * W[0] - c[0] * W[2]; b[5] += c[0] * W[1] - c[1] * W[0];
  }

  riderAir(b) {
    const { h, vh, s, loads } = this, W = s.wind, L = loads.wind;
    L.fill(0);
    if (this.vacuum) return;
    this.wind.at(h[0], h[1], Math.max(h[2], 0.3), this.t, W);
    const x = W[0] - vh[0], y = W[1] - vh[1], z = W[2] - vh[2], sp = Math.hypot(x, y, z), D = this.kit.rider.dragArea;
    // Chest square to the board's axis: side-on to a flow along it, frontal to a flow across.
    const c = (this.Rb[0] * x + this.Rb[3] * y) / Math.max(sp, 1e-6), k = 0.5 * RHO_A * sp * (D.side * c * c + D.frontal * (1 - c * c));
    L[0] = k * x; L[1] = k * y; L[2] = k * z;
    for (let i = 0; i < 3; i++) b[VH + i] += L[i];
  }

  /** DESIGN CHOICE: a body in a wetsuit displaces 1.08 of its mass over 0.5 m of height; C_D A 0.35 m². */
  riderWater(M, b, dt) {
    const { h, vh, s, sea, t, kit } = this, o = s.sea, m = kit.rider.mass;
    this.loads.hipWater = 0;
    if (h[2] > this.p[2] + 1.6) return;
    sea.sample(h[0], h[1], t, o);
    this.hipClear = h[2] - o.z;
    const wet = clamp((o.z - h[2]) / 0.5 + 0.5, 0, 1);
    if (wet <= 0) return;
    this.loads.hipWater = wet;
    const x = vh[0] - o.u[0], y = vh[1] - o.u[1], z = vh[2] - o.u[2], c = 0.5 * RHO_W * 0.35 * wet * Math.hypot(x, y, z);
    b[VH] -= c * x; b[VH + 1] -= c * y; b[VH + 2] += 1.08 * m * G * wet - c * z;
    for (let i = 0; i < 3; i++) M[N * (VH + i) + VH + i] += 2 * c * dt + 0.4 * m * wet;
  }

  /** Loads as they were during the step, for the rider's senses and the overlay. */
  felt(Q, Mff, Mfr, a, dt) {
    const { loads, hOut, fOut, Rb, du, elements: e, s } = this, k = 1 / dt;
    // Hull: prediction minus the part taken by added mass and implicit damping (board axes).
    const y = this.y6 ?? (this.y6 = new Float64Array(6)), f = this.f3 ?? (this.f3 = vec());
    for (let i = 0; i < 3; i++) {
      y[i] = (Rb[i] * du[0] + Rb[3 + i] * du[1] + Rb[6 + i] * du[2]) * k; y[3 + i] = (Rb[i] * du[3] + Rb[3 + i] * du[4] + Rb[6 + i] * du[5]) * k;
    }
    for (let i = 0; i < 3; i++) { let r = hOut.F[i]; for (let j = 0; j < 6; j++) r -= (hOut.A[6 * i + j] + dt * hOut.D[6 * i + j]) * y[j]; f[i] = r; }
    apply(loads.hull, Rb, f[0], f[1], f[2]);
    for (let i = 0; i < 3; i++) { let r = fOut.F[i]; for (let j = 0; j < 6; j++) r -= dt * fOut.D[6 * i + j] * y[j]; f[i] = r; }
    apply(loads.fin, Rb, f[0], f[1], f[2]);
    const J = e[LINE].J, H = e[HAND].J, U = e[ARMS].J, r = s.rf;
    // Acceleration of the foot without its centripetal part, which Q already carries.
    const dx = du[0] + du[4] * r[2] - du[5] * r[1], dy = du[1] + du[5] * r[0] - du[3] * r[2], dz = du[2] + du[3] * r[1] - du[4] * r[0];
    for (let i = 0; i < 3; i++) {
      loads.sail[i] = this.vacuum ? 0 : this.sOut.F[i];
      loads.boom[i] = J[i] * e[LINE].f + this.rider.k.reach[i] * e[ARMS].f + this.rider.tmp[4][i] * e[HAND].f;
      loads.body[i] = J[VH + i] * e[LINE].f + U[VH + i] * e[ARMS].f + H[VH + i] * e[HAND].f;
      const inertia = (Mff[3 * i] * dx + Mff[3 * i + 1] * dy + Mff[3 * i + 2] * dz + Mfr[3 * i] * du[WR] + Mfr[3 * i + 1] * du[WR + 1] + Mfr[3 * i + 2] * du[WR + 2]) * k;
      loads.foot[i] = Q[i] + loads.boom[i] - inertia;                  // rig on board
      loads.feet[0][i] = -e[FRONT].J[VH + i] * e[FRONT].f; loads.feet[1][i] = -e[REAR].J[VH + i] * e[REAR].f;
    }
  }

  /** Falls are read off the bodies, never off the wind. */
  watch(dt) {
    const { rider, hOut, Rb, Rr } = this;
    this.dry = hOut.info.wettedArea <= 0 ? this.dry + dt : 0;
    if (this.dry > 0) this.airtime = this.dry;
    this.since += dt;
    if (this.state === 'fallen') { if (this.restart && this.since > T_FALLEN) this.beginWaterstart(); return; }
    // Recent history that names the cause of a fall.
    const speed = Math.hypot(this.v[0], this.v[1]);
    this.nose = hOut.info.noseSubmergence > 0.03 && speed > 2.5 ? 0 : this.nose + dt;
    this.loose = this.fState.vent > 0.5 ? 0 : this.loose + dt;
    const k = rider.k, wsLean = k.lean, mastUp = Rr[8], heel = Rb[8];
    // Beyond recovery: rig out of reach or on the water, body in the water, off the feet, or board over.
    const gone = k.a > rider.arm + 0.15 || mastUp < 0.4 || this.loads.hipWater > 0.45 || heel < 0.25
      || k.legs > rider.legMax + 0.12 || k.lean < -35 * DEG;
    this.lost = gone ? this.lost + dt : 0;
    if (this.lost < 0.08) return;
    const forward = k.rake < -28 * DEG || k.x > this.mastPoint[0] - 0.05;
    this.crash = this.nose < 1.2 && forward ? 'nosedive' : this.loose < 1.2 ? 'spinout-fall'
      : k.mastLean > 0 && wsLean > 0 && !forward ? 'windward' : forward ? 'catapult' : 'leeward';
    this.state = 'fallen'; this.since = 0; this.lost = 0;
    rider.fall();
  }

  /**
   * Labelled game rule: a waterstart, played as a movement from where everything lies to a balanced sailing pose.
   * A board that carries its rider leaves at walking pace; one that would sink under him leaves planing.
   */
  beginWaterstart() {
    const { p, h, v, q, qr, rider, sea, t } = this, side = rider.side, W = this.wind.at(p[0], p[1], 2, t, [0, 0, 0]);
    const S = { p: [...p], q: [...q], qr: [...qr], h: [...h], v: [v[0], v[1]] };
    const heading = wrapPi(Math.atan2(-W[1], -W[0]) + side * 100 * DEG), go = this.floats ? 2 : 7;
    this.ws = { ...S, T: this.balanced(heading, side, go), next: 0,
      yaw: attitude(S.q).yaw, heading, turn: 0, go, time: this.floats ? T_START : 1.5 * T_START };
    this.ws.turn = wrapPi(heading - this.ws.yaw);
    for (let i = 0; i < 3; i++) v[i] = 0;
    this.state = 'waterstart'; this.since = 0;
  }
  /** The pose that would balance here and now; the craft itself stays as it is. Kept relative to the slope of the water, for the wave moves on. */
  balanced(heading, side, go, again = false) {
    const { p, h, v, q, qr, vh } = this, was = [p, h, v, q, qr, vh].map((a) => [...a]);
    this.place(p[0], p[1], heading, side, go, again);
    const flat = this.slope(heading), hip = [h[0] - p[0], h[1] - p[1], h[2] - p[2]];
    for (let i = 1; i < 4; i++) flat[i] = -flat[i];
    const T = { z: p[2] - this.sea.elevation(p[0], p[1], this.t), q: qmul([0, 0, 0, 0], flat, q), qr: qmul([0, 0, 0, 0], flat, qr), h: qrot([0, 0, 0], flat, hip) };
    [p, h, v, q, qr, vh].forEach((a, i) => { for (let j = 0; j < a.length; j++) a[j] = was[i][j]; });
    this.state = 'waterstart';
    return T;
  }
  /** The turn that lays a level board on the water one metre ahead of its origin, where place() takes the slope. */
  slope(yaw) {
    const o = this.s.sea; this.sea.sample(this.p[0] + Math.cos(yaw), this.p[1] + Math.sin(yaw), this.t, o);
    return qnorm([1 + o.n[2], -o.n[1], o.n[0], 0]);
  }
  waterstart(dt) {
    const S = this.ws, T = S.T, { p, q, qr, h, v } = this;
    this.since += dt; this.t += dt;
    // The gust he began in is over when he gets up: he keeps feeling for the balance in the wind there is.
    if (this.since > S.next) {
      const { since } = this, N = this.balanced(S.heading, this.rider.side, S.go, true), k = 0.4; this.since = since; S.next = since + 0.05;
      T.z += (N.z - T.z) * k; blend(T.q, T.q, N.q, k); blend(T.qr, T.qr, N.qr, k); for (let i = 0; i < 3; i++) T.h[i] += (N.h[i] - T.h[i]) * k;
    }
    const u = clamp(this.since / S.time, 0, 1), a = smoothstep(0, 0.7, u), r = smoothstep(0.15, 0.85, u), b = smoothstep(0.35, 1, u);
    const yaw = S.yaw + S.turn * a, back = yaw - S.heading, fade = Math.exp(-this.since / 0.5), go = S.go * b;
    v[0] = S.v[0] * fade + go * Math.cos(yaw); v[1] = S.v[1] * fade + go * Math.sin(yaw);
    p[0] += v[0] * dt; p[1] += v[1] * dt;
    const z = p[2], goal = this.sea.elevation(p[0], p[1], this.t) + T.z;
    p[2] = goal + (S.p[2] - goal) * (1 - a) * fade; v[2] = clamp((p[2] - z) / dt, -1, 1);
    // The balanced pose, turned to where the board points now.
    const zq = qmul([0, 0, 0, 0], this.slope(yaw), [Math.cos(back / 2), 0, 0, Math.sin(back / 2)]);
    blend(q, S.q, qmul([0, 0, 0, 0], zq, T.q), a); blend(qr, S.qr, qmul([0, 0, 0, 0], zq, T.qr), r);
    const hip = qrot([0, 0, 0], zq, T.h);
    for (let i = 0; i < 3; i++) { const from = S.h[i] - S.p[i]; h[i] = p[i] + from + (hip[i] - from) * b; this.vh[i] = v[i]; }
    this.w.fill(0); this.wr.fill(0);
    this.kinematics();
    if (!this.vacuum) sailForces(this.sail, this.rigPose, this.wind, this.t, this.sState, dt, this.sOut);
    if (u >= 1) {
      this.state = 'sailing'; this.crash = null; this.since = 0; this.nose = this.loose = 9; this.lost = 0; this.dry = 0;
      this.fState = finState();
      hullForces(this.hull, this.body, this.sea, this.t, this.hOut, dt);
      this.rider.sense(this);
    }
  }

  report() {
    const { info, pose, hOut, fOut, sOut, rider, elements: e, loads, v, wind, t } = this, i = info, k = rider.k;
    const A = attitude(this.q, this.att ?? (this.att = {}));
    i.t = t; i.speed = Math.hypot(v[0], v[1]); i.heading = A.yaw; i.trim = A.trim; i.heel = A.heel; i.yawRate = this.w[2];
    // Below a walking pace the direction of travel says little: blend to the heading.
    const f = smoothstep(0.4, 1.2, i.speed);
    i.leeway = i.speed > 1e-6 ? wrapPi(Math.atan2(v[1], v[0]) - A.yaw) * f : 0;
    i.course = wrapPi(A.yaw + i.leeway);
    const W = this.W2 ?? (this.W2 = vec());
    wind.at(this.p[0], this.p[1], 10, t, W);
    i.tws = Math.hypot(W[0], W[1]);
    const from = i.tws > 1e-6 ? Math.atan2(-W[1], -W[0]) : A.yaw;
    i.twa = Math.abs(wrapPi(i.course - from)); i.vmg = i.speed * Math.cos(i.twa);
    const s = sOut.info, aw = s.aw;
    i.aws = s.aws; i.awBoat = s.aws > 1e-6 ? wrapPi(Math.atan2(-aw[1], -aw[0]) - A.yaw) : 0; i.awa = Math.abs(i.awBoat);
    i.aoa = Math.abs(s.aoa); i.CL = Math.abs(s.CL);
    const h = hOut.info, w = fOut.info;
    i.state = this.state === 'sailing' && this.dry > 0.05 ? 'airborne' : this.state === 'sailing' ? rider.manoeuvre ?? 'sailing' : this.state;
    i.airborne = this.dry > 0.05; i.airtime = this.airtime; i.crash = this.crash;
    i.wettedLength = h.wettedLength; i.wettedArea = h.wettedArea; i.dynLiftFraction = clamp(h.dynLift / Math.max(h.dynLift + h.buoyancy, 1), -1, 1);
    i.planing = !i.airborne && this.state === 'sailing' && h.planing;
    i.finAlpha = w.alpha; i.finVent = w.vent; i.finLoad = w.load; i.noseClear = -h.noseSubmergence;
    i.sheetAngle = k.sheet; i.mastRake = k.rake; i.mastLean = k.mastLean; i.riderLean = k.lean;
    i.boomTension = Math.hypot(loads.boom[0], loads.boom[1], loads.boom[2]); i.holdFraction = rider.hold; i.hooked = rider.hooked;
    i.feetForce[0] = e[FRONT].f; i.feetForce[1] = e[REAR].f; i.feetLoad = Math.max(0, -loads.feet[0][2] - loads.feet[1][2]);
    i.strapped = rider.strapped; i.fatigue = rider.fatigue; i.grip = rider.xg; i.handForce = e[HAND].f; i.sheetTorque = e[SHEET].f;
    const c = Math.cos(A.yaw), n = Math.sin(A.yaw);
    i.hullDrag = -(loads.hull[0] * c + loads.hull[1] * n); i.hullSide = loads.hull[1] * c - loads.hull[0] * n;
    i.drive = loads.sail[0] * c + loads.sail[1] * n; i.sailSide = loads.sail[1] * c - loads.sail[0] * n; i.side = rider.side;
    const p = pose.sail;
    p.side = rider.side; p.camber = s.camber; p.twist = s.twist; p.luffing = s.luffing; p.sheet = k.sheet;
    const R = pose.rider;
    rider.points(this, R.feet, R.hands); R.side = -rider.side; R.state = this.state; R.lean = k.lean;
    this.arrows(i.forces);
  }

  arrows(f) {
    const { loads, sOut, fOut, hOut, Rb, p, h, pose, kit } = this, at = this.ar ?? (this.ar = vec());
    const put = (k, a, F) => { for (let i = 0; i < 3; i++) { f[k].at[i] = a[i]; f[k].F[i] = F[i]; } };
    put(0, sOut.CE, loads.sail);
    const [a, b] = pose.rider.hands;
    for (let i = 0; i < 3; i++) at[i] = 0.5 * (a[i] + b[i]);
    put(1, at, loads.boom);
    f[2].at[0] = h[0]; f[2].at[1] = h[1]; f[2].at[2] = h[2]; f[2].F[0] = 0; f[2].F[1] = 0; f[2].F[2] = -kit.rider.mass * G;
    apply(at, Rb, clamp(hOut.info.xCp, 0, kit.board.length), 0, 0); for (let i = 0; i < 3; i++) at[i] += p[i];
    put(3, at, loads.hull);
    const ce = fOut.info.ce;
    apply(at, Rb, ce[0], ce[1], ce[2]); for (let i = 0; i < 3; i++) at[i] += p[i];
    put(4, at, loads.fin); put(5, pose.rig.foot, loads.foot);
    put(6, pose.rider.feet[0], loads.feet[0]); put(7, pose.rider.feet[1], loads.feet[1]);
  }

  /** Linear momentum, angular momentum about the origin of the world, kinetic and potential energy. */
  momenta() {
    this.kinematics();
    const { kit, p, v, w, wr, h, vh, s, rigPose } = this, P = vec(), H = vec();
    let kin = 0, pot = 0;
    const add = (m, r, u, I, om) => {
      for (let i = 0; i < 3; i++) P[i] += m * u[i];
      const c = cross(vec(), r, u); for (let i = 0; i < 3; i++) H[i] += m * c[i];
      kin += 0.5 * m * (u[0] ** 2 + u[1] ** 2 + u[2] ** 2); pot += m * G * r[2];
      if (I) for (let i = 0; i < 3; i++) { const l = I[3 * i] * om[0] + I[3 * i + 1] * om[1] + I[3 * i + 2] * om[2]; H[i] += l; kin += 0.5 * l * om[i]; }
    };
    const at = (o, c) => [o[0] + c[0], o[1] + c[1], o[2] + c[2]], move = (u, om, c) => { const k = cross(vec(), om, c); return [u[0] + k[0], u[1] + k[1], u[2] + k[2]]; };
    worldInertia(this.Ib, this.Rb, kit.board.inertia);
    add(kit.board.mass, at(p, s.cb), move(v, w, s.cb), this.Ib, w);
    // Rig inertia is given about the foot: bring it to its centre.
    worldInertia(this.Ir, this.Rr, kit.rig.inertia);
    const c = s.cr, m = kit.rig.mass, r2 = c[0] ** 2 + c[1] ** 2 + c[2] ** 2, I = Array.from(this.Ir, (x, i) => x - m * ((i % 4 === 0 ? r2 : 0) - c[(i / 3) | 0] * c[i % 3]));
    add(m, at(rigPose.foot, c), move(rigPose.footV, wr, c), I, wr);
    add(kit.rider.mass, h, vh);
    return { P, H, kinetic: kin, potential: pot, energy: kin + pot, mass: kit.board.mass + m + kit.rider.mass };
  }
}

/** Shortest-path blend of two attitudes. */
const blend = (o, a, b, t) => {
  const s = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -1 : 1;
  for (let i = 0; i < 4; i++) o[i] = a[i] * (1 - t) + s * b[i] * t;
  return qnorm(o);
};

// ---- practice: the reflexes of a sailor who knows his board and sail ----------------------
//
// Linear quadratic regulator: this very model, linearised about steady sailing on flat water with the
// kit at hand, gives the forces that bring every deviation back at the least cost. Weights are
// DESIGN CHOICES: a deviation of W counts as much as a force of EFFORT (N; N m for the sheet).
export const EFFORT = [1800, 1000, 668, 670, 1050, 420]; // front leg, rear leg, ankle, arms, hand, sheet
// rad, m, m/s, rad/s:
//       yaw, trim, heel, v ahead, across, up, w roll, pitch, yaw, rake, mast lean, sheet, rig rates x y z, hips x y z, their speeds x y z
export const WORTH = {
  plane: [0.3, 0.0424, 0.05, 2, 0.871, 6.7, 4.4, 4.38, 0.98, 0.8, 0.208, 0.187, 1.7, 1.5, 1.05, 0.08, 0.123, 0.184, 0.789, 0.762, 0.934],
  stand: [0.276, 0.2, 0.13, 2, 2, 3.59, 1.9, 4, 2.3, 0.2, 0.27, 0.3, 1.4, 2.07, 1.5, 0.137, 0.036, 0.12, 0.8, 0.74, 0.8],
  hang: [0.23, 0.353, 0.141, 2, 2, 5, 1.9, 4.62, 2.47, 0.2, 0.27, 0.3, 1.5, 1.5, 1.5, 0.28, 0.036, 0.147, 0.8, 0.74, 0.8], // standing, on the harness line
  calm: [1.3, 0.23, 0.12, 2.1, 2.2, 5.2, 4.1, 4.1, 1.2, 0.36, 0.12, 0.3, 3.2, 1.5, 3.9, 0.05, 0.13, 0.12, 0.82, 0.82, 0.82],
};
export const DRILL = { plane: [780, 9.5, 3], stand: [450, 2.5, 4], hang: [700, 5.5, 4], calm: [24, 0.8, 2] }; // wind² x area, board speed, trim in degrees
const known = new WeakMap();
const practised = (kit) => {
  let g = known.get(kit);
  if (!g) { g = {}; for (const n in DRILL) g[n] = practise(kit, DRILL[n], WORTH[n], n === 'hang'); known.set(kit, g); }
  return g;
};

const FIRST = 22; // states of the bodies; those of the flow around the sail follow
/** The craft's state in the level frame that turns with the board. */
const readState = (c, x) => {
  c.kinematics();
  const k = c.rider.sense(c, 1e-9), { cy, sy } = k, { p, v, w, wr, h, vh, sState: s } = c, A = attitude(c.q);
  let n = 0;
  const put = (a, b, z) => { x[n++] = cy * a + sy * b; x[n++] = -sy * a + cy * b; x[n++] = z; };
  x[n++] = p[2]; x[n++] = A.yaw; x[n++] = A.trim; x[n++] = A.heel; put(v[0], v[1], v[2]); put(w[0], w[1], w[2]);
  x[n++] = k.rake; x[n++] = k.mastLean; x[n++] = k.sheet; put(wr[0], wr[1], wr[2]); put(h[0] - p[0], h[1] - p[1], h[2] - p[2]); put(vh[0] - v[0], vh[1] - v[1], vh[2] - v[2]);
  for (let i = 0; i < s.n; i++) { x[n++] = s.x1[i]; x[n++] = s.x2[i]; x[n++] = s.f[i]; }
  x[n++] = s.twist; x[n++] = s.m;
  return x;
};
const writeState = (c, x) => {
  const { p, v, w, wr, h, vh, sState: s } = c, cy = Math.cos(x[1]), sy = Math.sin(x[1]);
  let n = 4;
  const get = (o, q) => { const a = x[n++], b = x[n++]; o[0] = cy * a - sy * b; o[1] = sy * a + cy * b; o[2] = x[n++]; if (q) for (let i = 0; i < 3; i++) o[i] += q[i]; };
  p[0] = p[1] = 0; p[2] = x[0]; fromAttitude(c.q, x[1], x[2], x[3]); get(v); get(w);
  c.poseRig(x[1], c.rider.side, x[10], x[11], x[12]); n = 13; get(wr); get(h, p); get(vh, v);
  for (let i = 0; i < s.n; i++) { s.x1[i] = x[n++]; s.x2[i] = x[n++]; s.f[i] = x[n++]; }
  s.twist = x[n++]; s.m = x[n++];
};

/**
 * Steady sailing with the trim given: height, hips fore and aft, heel and leeway for which heave, pitch, roll and
 * side force vanish, by Newton's method. A case without a balance keeps the nearest pose seen; `rest` tells.
 */
function poise(kit, [power, speed, trim], hooked) {
  const U = Math.sqrt(power / kit.sail.area), wind = { at(x, y, z, t, o) { o[0] = 0; o[1] = U; o[2] = 0; return o; } };
  const c = new Craft({ kit, sea: STILL, wind, heading: 15 * DEG, side: 1, speed, restart: false, practice: false });
  const r = c.rider, n = FIRST + 3 * c.sState.n + 2, F = new Float64Array(6), dt = SUBSTEP;
  r.control = () => r.probe(c, F, dt);
  if (hooked) r.hooked = true;
  const next = (x) => { writeState(c, x); c.fState.vent = 0; c.dry = 0; c.substep(null, dt); return readState(c, new Float64Array(n)); };
  const x = readState(c, new Float64Array(n)), start = x.slice(), own = [0, 16, 3, 5], net = [6, 8, 7, 5], span = [0.03, 0.05, 0.02, 0.15];
  const left = (x) => { // forces that hold rig and body, then what is left over for the board
    for (let i = 0; i < 2; i++) { writeState(c, x); c.fState.vent = 0; c.kinematics(); r.sense(c, dt); r.directions(c); if (i === 0) c.substep(null, dt); }
    r.guess(c, F);
    const y = next(x); return net.map((i) => (y[i] - x[i]) / dt);
  };
  let rest = Infinity, near = x.slice();
  for (let it = 0; it < 24 && rest > 1e-3; it++) {
    if (it % 12 === 0) { x.set(start); x[2] = (trim - it / 12) * DEG; } // a second try one degree lower
    const y = left(x), size = Math.hypot(...y);
    if (size < rest) { rest = size; near = x.slice(); }
    const J = net.map((_, i) => Float64Array.from([0, 0, 0, 0, -y[i]]));
    own.forEach((j, a) => { const b = x.slice(); b[j] += 1e-3; left(b).forEach((v, i) => { J[i][a] = (v - y[i]) * 1e3; }); });
    const d = eliminate(J, 4);
    own.forEach((j, a) => { x[j] += clamp(d[a][0], -span[a], span[a]); });
  }
  x.set(near); left(x);
  return { n, F, x, next, rest, power };
}

/**
 * Gains (6 x 21, side +1, across positive to windward) for a wind and speed. Slow, the fin may not carry the
 * side force of the full wind: then he practises in less of it, for gains taken where nothing balances mean nothing.
 */
export function practise(kit, drill, worth, hooked = false) {
  let best = poise(kit, drill, hooked);
  for (let i = 1; i < 5 && best.rest > 0.01; i++) {
    const p = poise(kit, [drill[0] * 0.85 ** i, drill[1], drill[2]], hooked);
    if (p.rest < best.rest) best = p;
  }
  const { n, F, x, next, rest, power } = best;
  const step = (j) => (j < 4 || (j > 9 && j < 13) || (j > 15 && j < 19) || j >= FIRST ? 1e-3 : 3e-3);
  const slope = (x, j) => { const a = x.slice(), b = x.slice(), e = step(j); a[j] += e; b[j] -= e; const fa = next(a), fb = next(b); return fa.map((v, i) => (v - fb[i]) / (2 * e)); };
  const A = matrix(n, n), B = matrix(n, 6);
  for (let j = 0; j < n; j++) { const s = slope(x, j); for (let i = 0; i < n; i++) A[i][j] = s[i]; }
  for (let j = 0; j < 6; j++) { F[j] += 5; const a = next(x); F[j] -= 10; const b = next(x); F[j] += 5; for (let i = 0; i < n; i++) B[i][j] = (a[i] - b[i]) / 10; }
  const Q = matrix(n, n); for (let j = 0; j < n; j++) Q[j][j] = j === 0 ? 11 : j < FIRST ? 1 / worth[j - 1] ** 2 : 1;
  const K = regulator(A, B, Q, EFFORT.map((e) => 1 / (e * e))), out = new Float64Array(126);
  // Height is left out: on a sea it is not known. The flow states settle in tenths of a second.
  for (let i = 0; i < 6; i++) for (let j = 0; j < 21; j++) out[21 * i + j] = K[i][j + 1] * (j === 4 || j === 16 || j === 19 ? -1 : 1);
  out.rest = rest; out.power = power; // m/s² and rad/s² left over; the wind it was found in
  return out;
}

const matrix = (n, m) => Array.from({ length: n }, () => new Float64Array(m));
const times = (A, B) => A.map((a) => { const r = new Float64Array(B[0].length); a.forEach((f, k) => { if (f) for (let j = 0, b = B[k]; j < r.length; j++) r[j] += f * b[j]; }); return r; });
const turned = (A) => Array.from(A[0], (_, j) => Float64Array.from(A, (r) => r[j]));
/** Gauss-Jordan on n rows [A | B]; returns A^-1 B. */
const eliminate = (M, n) => {
  for (let c = 0; c < n; c++) {
    let p = c; for (let i = c + 1; i < n; i++) if (Math.abs(M[i][c]) > Math.abs(M[p][c])) p = i;
    const r = M[p]; M[p] = M[c]; M[c] = r;
    const d = 1 / r[c]; for (let j = c; j < r.length; j++) r[j] *= d;
    for (let i = 0; i < n; i++) if (i !== c) { const f = M[i][c]; if (f) for (let j = c; j < r.length; j++) M[i][j] -= f * r[j]; }
  }
  return M.map((r) => r.slice(n));
};
const divide = (A, B) => eliminate(A.map((r, i) => { const m = new Float64Array(r.length + B[i].length); m.set(r); m.set(B[i], r.length); return m; }), A.length);
/** Gains of the discrete regulator, by structured doubling of the Riccati equation (Chu, Fan, Lin 2004). */
function regulator(A, B, Q, R) {
  const n = A.length, Bt = turned(B), sum = (X, Y) => X.map((r, i) => r.map((v, j) => v + Y[i][j]));
  let G = times(B.map((r) => r.map((v, j) => v / R[j])), Bt), H = Q, E = A;
  for (let it = 0; it < 30; it++) {
    const W = times(G, H); for (let i = 0; i < n; i++) W[i][i] += 1;
    const V = divide(W, E.map((r, i) => Float64Array.from([...r, ...G[i]]))), V1 = V.map((r) => r.slice(0, n)), V2 = V.map((r) => r.slice(n)), Et = turned(E);
    const dH = times(times(Et, H), V1); let big = 0, change = 0;
    G = sum(G, times(times(E, V2), Et)); H = sum(H, dH); E = times(E, V1);
    for (let i = 0; i < n; i++) { big = Math.max(big, Math.abs(H[i][i])); change = Math.max(change, Math.abs(dH[i][i])); }
    if (change < 1e-10 * big) break;
  }
  const BP = times(Bt, H), S = times(BP, B); for (let i = 0; i < R.length; i++) S[i][i] += R[i];
  return divide(S, times(BP, A));
}
// For manoeuvres.js, which practises poses of its own with the same tools.
export { STILL, FIRST, readState, writeState, regulator, eliminate, matrix };
