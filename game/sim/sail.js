// The sail as an aerodynamic body: strips up the mast, each in its own apparent wind.
//
// Rig frame: z up the mast, x from mast to clew, y = z × x. A strip sees the true
// wind at its own position minus its own velocity, so gradient, gusts, rig swing and
// pumping enter only through the relative flow. Coefficients come from three parts:
//
//   attached   thin-aerofoil lift 2π(θ − θ_i), θ_i the mean downwash of the span, spread
//              between strips by Schrenk's rule and the next lifting-line mode, θ lagged by the two Jones states
//   separated  a cambered plate: pressure force nearly normal to the chord
//   f          the attached share of the chord, a sigmoid in incidence, itself lagged
//
// The downwash only acts on the attached part, which keeps it a closed-form solution:
// no iteration and no multiple branches. Every drag term is non-negative, so a sail
// cannot take energy out of air at rest once its wake state has settled.
//
// Not included: weight and inertia of the rig (the craft owns them), added mass
// (offered as `sail.added`), flow along the mast, and the water when the rig is down.
import { clamp, DEG, interp } from './math.js';

export const RHO_AIR = 1.21;

// Jones' approximation of the indicial lift, in semi-chords travelled.
const A1 = 0.165, A2 = 0.335, B1 = 0.0455, B2 = 0.3;

/** Constants fitted together to the rigid quarter-scale polar and the full-scale
 *  flexible sail in CALIBRATION.md; the residuals are printed by sail.test.mjs. */
export const AERO = Object.freeze({
  a0: 2 * Math.PI,       // section lift slope, thin aerofoil
  arFactor: 1.84,        // effective / geometric aspect ratio; deck and water act as an end plate
  zeroLift: 1.32 * DEG,  // incidence of zero lift at refCamber, relative to the boom line
  refCamber: 0.08,
  stall: 0.2795,         // sin(incidence) at which half the chord has separated
  stallWidth: 0.0387,
  cd0: 0.0408,           // cloth friction and seams
  cdLift: 0.015,         // growth of profile drag with section lift²
  suctionLoss: 0.59,     // leading-edge suction lost by the attached part once the rest has separated
  mastCdD: 0.055,        // drag area per metre of mast and sleeve. DESIGN CHOICE: its share of the measured total
  plate: 1.418,          // resultant of the fully separated sail, × 1 − (1 − sin α)^2.5
  tilt: 18.0 * DEG,      // forward lean of that resultant caused by camber, × sin² α
  // DESIGN CHOICE (no source in CALIBRATION.md) from here on.
  reversed: 0.7,         // lift slope with the leech as leading edge
  reversedStall: 0.17,
  stallInverted: 0.06,   // earlier stall with the belly on the wrong side
  cmCamber: 0.08,        // aft shift of the pressure from camber, chord moment about the quarter chord
  separationLag: 3,      // semi-chords, the value usual in Beddoes-Leishman models
  flogDrag: 0.08,        // extra drag coefficient of a flogging sail
  flogAngle: 0.019,      // net incidence below which the cloth cannot hold its shape
  boomCdA: 0.035,        // drag area per metre of boom, one exposed arm
});

// Modern sails by area. 4.7, 7.0, 8.5 and 9.5 m² are given; 3.0 m² is a DESIGN CHOICE.
const AREAS = [3.0, 4.7, 7.0, 8.5, 9.5];
const LUFFS = [3.4, 4.0, 4.7, 5.0, 5.2];
const BOOMS = [1.36, 1.6, 1.95, 2.1, 2.25];

/** DESIGN CHOICE: head twist stiffness in Pa of mean pressure on the upper sail per
 *  radian, fitted at 8 m². Sails are cut to carry about the same total force, so the
 *  pressure for a given twist goes as 1/area. */
export const twistStiffnessFor = (area) => 48 * (8 / area);

export function makeSail(opts) {
  const p = { ...AERO, ...(opts.aero || {}) };
  const area = opts.area;
  const luff = opts.luff ?? interp(AREAS, LUFFS, area);
  const boom = opts.boom ?? interp(AREAS, BOOMS, area);
  const mast = opts.mast ?? luff;
  // DESIGN CHOICE: tack 0.12 m above the universal joint, boom 1.40 m.
  const tack = opts.tack ?? 0.12;
  const boomHeight = opts.boomHeight ?? 1.4;
  const camber = opts.camber ?? 0.08;
  const twistStiffness = opts.twistStiffness ?? twistStiffnessFor(area);
  const n = opts.strips ?? 6;
  const rigid = !Number.isFinite(twistStiffness);

  // DESIGN CHOICE planform: chord grows linearly from 0.7 of the boom length at the tack to the full
  // boom length at the clew, then falls to the head as 1 − u^k. k follows from the area.
  const zc = clamp(boomHeight - tack, 0.15 * luff, 0.45 * luff) / luff;
  const FOOT = opts.footChord ?? 0.7, HEAD = opts.headChord ?? 0.1;
  const upper = (area / (luff * boom) - 0.5 * (1 + FOOT) * zc) / (1 - zc);
  const share = clamp((upper - HEAD) / (1 - HEAD), 0.4, 0.88);
  const k = share / (1 - share);
  const shape = (e) => (e < zc ? FOOT + ((1 - FOOT) * e) / zc : HEAD + (1 - HEAD) * (1 - ((e - zc) / (1 - zc)) ** k));

  const z = new Float64Array(n), c = new Float64Array(n), s = new Float64Array(n), A = new Float64Array(n);
  const load = new Float64Array(n);
  const dz = luff / n, SUB = 40;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    let m0 = 0, m1 = 0;
    for (let j = 0; j < SUB; j++) {
      const e = (i + (j + 0.5) / SUB) / n, h = shape(e);
      m0 += h; m1 += h * e;
    }
    c[i] = m0 / SUB;
    z[i] = tack + luff * (m1 / m0); // centroid of the strip, so few strips still give the right centre
    sum += c[i] * dz;
  }
  const fit = area / sum; // the boom length, unless k was clamped
  const top = tack + luff;
  let twistArm = 0, zCentre = 0, loaded = 0;
  for (let i = 0; i < n; i++) {
    c[i] *= fit;
    A[i] = c[i] * dz;
    // DESIGN CHOICE: the leech is held at the clew and opens progressively above it.
    s[i] = Math.pow(clamp((z[i] - boomHeight) / (top - boomHeight), 0, 1), 1.25);
    twistArm += A[i] * 0.36 * c[i] * s[i];
    zCentre += (A[i] * z[i]) / area;
    // Schrenk's rule: the lift is spread halfway between the chord and an ellipse of the same area.
    // The deck closes the lower end, so it is half an ellipse with its widest point at the foot.
    const e = (z[i] - tack) / luff;
    load[i] = 0.5 * (1 + ((4 / Math.PI) * (area / luff) * Math.sqrt(1 - e * e)) / c[i]);
    loaded += A[i] * load[i];
  }
  for (let i = 0; i < n; i++) load[i] *= area / loaded;

  // Air accelerated with the sail when it moves square to itself, ρπc²/4 per metre
  // (0.85: finite span, DESIGN CHOICE), about the foot. Offered to the craft's rig inertia.
  const added = { m: 0, mz: 0, mzz: 0, mx: 0, mxx: 0, mxz: 0 };
  for (let i = 0; i < n; i++) {
    const m = 0.85 * RHO_AIR * Math.PI * 0.25 * c[i] * c[i] * dz, x = 0.5 * c[i];
    added.m += m; added.mz += m * z[i]; added.mzz += m * z[i] * z[i];
    added.mx += m * x; added.mxz += m * x * z[i];
    added.mxx += m * (x * x + (c[i] * c[i]) / 32);
  }

  return {
    area, luff, boom, boomHeight, mast, tack, camber, twistStiffness, strips: n,
    aspect: (luff * luff) / area, zCentre, added, aero: opts.aero,
    footChord: FOOT, headChord: HEAD,
    chordAt: (h) => { const e = (h - tack) / luff; return e < 0 || e > 1 ? 0 : fit * shape(e); },
    twistAt: (h) => Math.pow(clamp((h - boomHeight) / (top - boomHeight), 0, 1), 1.25),
    z, c, s, A, load, dz, p, rigid, twistArm,
    alpha0: (p.zeroLift * camber) / p.refCamber,
  };
}

/** Wake, separation, twist and camber state. `side` presets the belly: +1 = sail to port. */
export function sailState(sail, side = 1) {
  return initState({}, sail, side);
}
function initState(st, sail, side) {
  const n = sail.strips;
  st.n = n;
  st.twist = 0;              // rad at the head, signed like the pressure (positive opens toward rig +y)
  st.m = -side;              // camber −1..1, positive = belly toward rig +y
  st.x1 = new Float64Array(n); st.x2 = new Float64Array(n); st.f = new Float64Array(n).fill(1);
  // Per-call working values, also useful for overlays.
  st.ex = new Float64Array(n); st.ey = new Float64Array(n); st.U = new Float64Array(n);
  st.sa = new Float64Array(n); st.ca = new Float64Array(n); st.th = new Float64Array(n);
  st.cn = new Float64Array(n);
  return st;
}

export const sailOut = () => ({
  F: [0, 0, 0], M: [0, 0, 0], CE: [0, 0, 0], Mz: 0,
  info: { aoa: 0, CL: 0, CD: 0, luffing: 0, aws: 0, awa: 0, twist: 0, side: 1, power: 0, camber: 0,
    pressure: 0, attached: 1, ceHeight: 0, ceChord: 0, aw: [0, 0, 0] },
});

const W = [0, 0, 0];
const LOWEST = 0.3;          // DESIGN CHOICE: m, floor of the sampling height in a wave trough
const TWIST_MAX = 45 * DEG;  // DESIGN CHOICE: cloth and battens stop the leech from opening further
const TWIST_TIME = 0.08;     // DESIGN CHOICE: s, heavily damped leech motion
const CAMBER_TIME = 0.15;    // DESIGN CHOICE: s
const SNAP = 10.4;           // DESIGN CHOICE: Pa; the battens pop through at 0.19 of this, about 2 Pa

/**
 * Aerodynamic force on the rig over [t, t + dt]. States advance by dt; dt = 0 evaluates only.
 * rigPose = { foot, footV, q, w }. Writes out.F (world, N), out.M (world, about the mast foot, N·m),
 * out.Mz (about the mast axis: the sheeting load), out.CE (world) and out.info.
 */
export function sailForces(sail, rigPose, wind, t, state, dt, out) {
  const st = state.n === sail.strips ? state : initState(state, sail, 1);
  const { z, c, s, A, load, p, dz } = sail;
  const n = sail.strips;
  const { foot, footV, q, w: om } = rigPose;
  const { x1, x2, f, ex, ey, U, sa, ca, th, cn } = st;

  // Columns of the rig-to-world rotation.
  const qw = q[0], qx = q[1], qy = q[2], qz = q[3];
  const Xx = 1 - 2 * (qy * qy + qz * qz), Xy = 2 * (qx * qy + qw * qz), Xz = 2 * (qx * qz - qw * qy);
  const Yx = 2 * (qx * qy - qw * qz), Yy = 1 - 2 * (qx * qx + qz * qz), Yz = 2 * (qy * qz + qw * qx);
  const Zx = 2 * (qx * qz + qw * qy), Zy = 2 * (qy * qz - qw * qx), Zz = 1 - 2 * (qx * qx + qy * qy);
  // Foot velocity and rotation in rig axes.
  const Vx = footV[0] * Xx + footV[1] * Xy + footV[2] * Xz;
  const Vy = footV[0] * Yx + footV[1] * Yy + footV[2] * Yz;
  const Vz = footV[0] * Zx + footV[1] * Zy + footV[2] * Zz;
  const ox = om[0] * Xx + om[1] * Xy + om[2] * Xz;
  const oy = om[0] * Yx + om[1] * Yy + om[2] * Yz;
  const oz = om[0] * Zx + om[1] * Zy + om[2] * Zz;

  const m = st.m, alpha0 = sail.alpha0 * m;
  let sumQA = 0, sumK = 0, sumKth = 0;
  // Flow at boom height, interpolated from the strips, for the boom and the readouts.
  let bu = 0, bv = 0, bw = 0;
  const zb = sail.boomHeight;
  let ib = 0;
  while (ib < n - 2 && z[ib + 1] < zb) ib++;
  const fb = clamp((zb - z[ib]) / (z[ib + 1] - z[ib]), 0, 1);

  for (let i = 0; i < n; i++) {
    const tw = s[i] * st.twist, ct = Math.cos(tw), sn = Math.sin(tw), zi = z[i], half = 0.5 * c[i];
    const rx = half * ct, ry = half * sn;
    const px = foot[0] + rx * Xx + ry * Yx + zi * Zx;
    const py = foot[1] + rx * Xy + ry * Yy + zi * Zy;
    const pz = foot[2] + rx * Xz + ry * Yz + zi * Zz;
    wind.at(px, py, pz > LOWEST ? pz : LOWEST, t, W);
    let u = W[0] * Xx + W[1] * Xy + W[2] * Xz - Vx - (oy * zi - oz * ry);
    let v = W[0] * Yx + W[1] * Yy + W[2] * Yz - Vy - (oz * rx - ox * zi);
    const a = W[0] * Zx + W[1] * Zy + W[2] * Zz - Vz - (ox * ry - oy * rx);
    if (i === ib || i === ib + 1) {
      const g = i === ib ? 1 - fb : fb;
      bu += g * u; bv += g * v; bw += g * a;
    }
    // Circulation follows the normal wash three quarters of a chord behind the leading edge,
    // which is the leech when the flow is reversed.
    const mid = Math.hypot(u, v);
    if (mid > 1e-9) {
      const shift = (oz * half * 0.5 * (u * ct + v * sn)) / mid;
      u += shift * sn; v -= shift * ct;
    }
    const speed = Math.hypot(u, v);
    U[i] = speed;
    if (speed < 1e-6) { ex[i] = 1; ey[i] = 0; sa[i] = 0; ca[i] = 1; th[i] = 0; continue; }
    ex[i] = u / speed; ey[i] = v / speed;
    const cosA = ex[i] * ct + ey[i] * sn, sinA = ey[i] * ct - ex[i] * sn;
    ca[i] = cosA; sa[i] = sinA;

    // Attached share. The stall comes later with the belly to leeward than with it inverted.
    const abs = sinA < 0 ? -sinA : sinA, right = sinA < 0 ? -m : m;
    const at = cosA > 0 ? p.stall + 0.5 * p.stallInverted * (right - 1) : p.reversedStall;
    const feq = 1 / (1 + Math.exp((abs - at) / p.stallWidth));
    const y = sinA + alpha0;
    if (dt > 0) {
      const ds = (2 * speed * dt) / c[i];
      x1[i] = A1 * y + (x1[i] - A1 * y) * Math.exp(-B1 * ds);
      x2[i] = A2 * y + (x2[i] - A2 * y) * Math.exp(-B2 * ds);
      f[i] = feq + (f[i] - feq) * Math.exp(-ds / p.separationLag);
    }
    th[i] = (1 - A1 - A2) * y + x1[i] + x2[i];
    // However late the separation, no flow stays attached on a sail held across the wind.
    // DESIGN CHOICE: the bound falls from 1 at 33° to 0 at 72°.
    const cap = clamp((0.95 - abs) / 0.4, 0, 1);
    const qA = speed * speed * A[i], K = qA * load[i] * Math.min(f[i], cap) * (cosA > 0 ? p.a0 : p.a0 * p.reversed);
    sumQA += qA; sumK += K; sumKth += K * th[i];
  }

  const piAR = Math.PI * p.arFactor * sail.aspect;
  // Lifting line, first two symmetric modes: the mean incidence meets the downwash of an ellipse, the
  // departures from it (twist, gradient) three times as much, so they alter the loading less.
  const mean = sumK > 0 ? sumKth / sumK : 0, mu = sumQA > 0 ? sumK / (piAR * sumQA) : 0;
  const down = (mean * mu) / (1 + mu), local = (3 * mu) / (1 + 3 * mu);

  const h = 0.5 * RHO_AIR;
  const md = p.mastCdD * dz;
  let Fx = 0, Fy = 0, Fz = 0, Mx = 0, My = 0, Mz = 0, Q = 0, Qt = 0, Fn = 0, drag = 0, lift = 0, luff = 0, att = 0;
  let wSum = 0, wx = 0, wy = 0;
  for (let i = 0; i < n; i++) {
    const speed = U[i];
    if (speed < 1e-6) { cn[i] = 0; continue; }
    const cosA = ca[i], sinA = sa[i], fwd = cosA > 0;
    const abs = sinA < 0 ? -sinA : sinA, sgn = sinA < 0 ? -1 : 1;
    const share = Math.min(f[i], clamp((0.95 - abs) / 0.4, 0, 1));
    const wash = down + local * (th[i] - mean), net = th[i] - wash;
    const cAtt = load[i] * share * (fwd ? p.a0 : p.a0 * p.reversed) * net;

    // Separated: a resultant of a plate leaning forward of the chord normal by the camber.
    const b = 1 - abs, R = (1 - share) * p.plate * (1 - b * b * Math.sqrt(b));
    const tilt = m * sgn * p.tilt * abs * abs;
    const cd = Math.cos(tilt), sd = Math.sin(tilt);
    const Ls = sgn * R * (cosA * cd + abs * sd), Ds = R * (abs * cd - cosA * sd);

    // Cloth that carries no pressure flogs.
    const e = net / p.flogAngle, e2 = e * e, slack = sail.rigid ? 0 : share / (1 + e2 * e2);

    const CL = (fwd ? cAtt : -cAtt) + Ls;
    // DESIGN CHOICE: 0.3 of the friction is left when the lee side has separated.
    const CD = p.cd0 * (0.3 + 0.7 * share) + p.cdLift * cAtt * cAtt + cAtt * wash + Ds + p.flogDrag * slack
      + p.suctionLoss * (1 - share) * abs * Math.abs(cAtt);
    const qi = h * speed * speed, L = qi * A[i] * CL, D = qi * A[i] * CD, Dm = qi * md;
    const fx = D * ex[i] - L * ey[i], fy = D * ey[i] + L * ex[i];
    const gx = fx + Dm * ex[i], gy = fy + Dm * ey[i];
    Fx += gx; Fy += gy;
    Mx -= z[i] * gy; My += z[i] * gx;

    // Moment about the mast. Pressure acts at a quarter chord when attached and moves to the middle
    // as the sail turns across the wind; camber moves it aft.
    const xp = 0.25 + 0.25 * abs;
    const Cn = cAtt + sgn * R * cd;
    const Cl = cAtt * (fwd ? 0.25 : 0.75) + sgn * R * cd * (fwd ? xp : 1 - xp);
    const Cm = Cl + share * p.cmCamber * (sail.camber / p.refCamber) * m;
    const ci = c[i];
    const turn = -RHO_AIR * (Math.PI / 16) * (speed + 0.25 * ci * Math.abs(oz)) * ci * ci * ci * dz * oz;
    const mz = qi * A[i] * ci * Cm + turn;
    Mz += mz;
    // Downhaul and outhaul are set with the camber load on the leech, so only the rest opens it.
    Q += s[i] * (qi * A[i] * ci * Cl + turn);
    Qt += s[i] * s[i] * qi * A[i] * ci * (0.25 * p.a0 * share + 0.7 * (1 - share));
    Fn += qi * A[i] * Cn;
    cn[i] = Cn;
    lift += L; drag += D + Dm;
    luff += A[i] * slack; att += A[i] * share;
    const wt = Math.abs(gx) + Math.abs(gy) + 1e-12, xc = ci * clamp(Math.abs(Cn) > 0.02 ? Cm / Cn : 0.4, 0.1, 0.9);
    const tw = s[i] * st.twist;
    wSum += wt; wx += wt * xc * Math.cos(tw); wy += wt * xc * Math.sin(tw);
  }

  // Boom: cross flow only.
  {
    const un = Math.hypot(bv, bw), k = h * p.boomCdA * sail.boom * un;
    const by = k * bv, bz = k * bw, xb = 0.5 * sail.boom;
    Fy += by; Fz += bz;
    Mx -= zb * by; My -= xb * bz; Mz += xb * by;
  }

  const F = out.F, M = out.M, CE = out.CE;
  F[0] = Fx * Xx + Fy * Yx + Fz * Zx; F[1] = Fx * Xy + Fy * Yy + Fz * Zy; F[2] = Fx * Xz + Fy * Yz + Fz * Zz;
  M[0] = Mx * Xx + My * Yx + Mz * Zx; M[1] = Mx * Xy + My * Yy + Mz * Zy; M[2] = Mx * Xz + My * Yz + Mz * Zz;
  out.Mz = Mz;
  const cx = wSum > 0 ? wx / wSum : 0.4 * sail.boom, cy = wSum > 0 ? wy / wSum : 0;
  // Height of the point where the resultant has the bending moment found above, kept on the sail.
  const f2 = Fx * Fx + Fy * Fy;
  const cz = f2 > 1e-9 ? clamp((My * Fx - Mx * Fy) / f2, sail.tack, sail.tack + sail.luff) : sail.zCentre;
  CE[0] = foot[0] + cx * Xx + cy * Yx + cz * Zx;
  CE[1] = foot[1] + cx * Xy + cy * Yy + cz * Zy;
  CE[2] = foot[2] + cx * Xz + cy * Yz + cz * Zz;

  const o = out.info, pressure = Fn / sail.area;
  const wx0 = bu * Xx + bv * Yx + bw * Zx, wy0 = bu * Xy + bv * Yy + bw * Zy, wz0 = bu * Xz + bv * Yz + bw * Zz;
  o.aw[0] = wx0; o.aw[1] = wy0; o.aw[2] = wz0;
  o.aws = Math.hypot(wx0, wy0);
  // Angle between the course of the mast foot (or the luff, when not moving) and where the wind comes from.
  const moving = Math.hypot(footV[0], footV[1]) > 0.3;
  const dx = moving ? footV[0] : -Xx, dy = moving ? footV[1] : -Xy;
  o.awa = o.aws > 1e-6 ? Math.abs(Math.atan2(dx * -wy0 + dy * wx0, dx * -wx0 - dy * wy0)) : 0;
  o.aoa = Math.hypot(bu, bv) > 1e-6 ? Math.atan2(bv, bu) : 0; // signed, at the boom
  const ref = h * sumQA;
  o.CL = ref > 0 ? lift / ref : 0;
  o.CD = ref > 0 ? drag / ref : 0;
  o.luffing = luff / sail.area; o.attached = att / sail.area;
  o.twist = st.twist; o.camber = m * sail.camber; o.pressure = pressure;
  o.side = Math.abs(pressure) > 0.5 ? (pressure > 0 ? -1 : 1) : (m > 0 ? -1 : 1);
  o.power = F[0] * footV[0] + F[1] * footV[1] + F[2] * footV[2];
  o.ceHeight = cz; o.ceChord = cx;

  if (dt > 0) {
    // Head twist: a damped spring loaded by the pressure moment about the mast above the boom.
    if (!sail.rigid) {
      // Opening unloads it, so the step is taken with that slope (g) included: stable at any wind and dt.
      const k1 = 1 / (sail.twistArm * sail.twistStiffness), lin = Q * k1, r = lin / TWIST_MAX;
      const g = Qt * k1, soft = 1 / Math.sqrt(1 + r * r);
      st.twist += ((lin * soft - st.twist) * (1 - Math.exp((-dt * (1 + g)) / TWIST_TIME))) / (1 + g);
    }
    // Battens have two stable shapes; enough pressure on the wrong side pops them through.
    const rate = (0.5 * (m - m * m * m) + pressure / SNAP) / CAMBER_TIME;
    st.m = clamp(m + rate * Math.min(dt, 0.03), -1, 1);
  }
  return out;
}

const TMP = sailOut();
/** Bring wake, twist, separation and camber to equilibrium for a fixed pose and wind. Not for the step loop. */
export function settleSail(sail, rigPose, wind, t, state, out = TMP) {
  for (let i = 0; i < 400; i++) sailForces(sail, rigPose, wind, t, state, 0.02, out);
  for (let i = 0; i < 60; i++) sailForces(sail, rigPose, wind, t, state, 5, out);
  return sailForces(sail, rigPose, wind, t, state, 0, out);
}
