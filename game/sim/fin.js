// Fin: finite-span lift with stall, drag, partial immersion and ventilation.
//
// Strips along the span see the local water velocity (board motion, rotation and
// orbital velocity), so roll and yaw damping come out of the same formula. Sweep is
// handled by the independence principle: only the flow normal to the span line
// loads the section. Lift is perpendicular to that flow, drag along it, so the fin
// can only take energy from still water.
// Calibration and limits: docs/windsurf/hydro.md.
import { clamp, smoothstep } from './math.js';

const RHO = 1025, G = 9.81;
const STRIPS = 6;

// Calibrated: C_L = C_SAT tanh(a alpha / C_SAT) with a = 2 pi / (1 + 2 / AR_e) follows
// the 2/4/6 degree loads of a slalom fin. The hull is a reflection plane, AR_e = 2 AR,
// while it closes the root. C_SAT and STALL0 give the RS:X planform its maximum of 0.72.
const C_SAT = 0.79, STALL0 = 0.21;
// DESIGN CHOICE: fully separated at STALL1; beyond, a plate with normal force C_N sin(a).
const STALL1 = 0.42, CN_PLATE = 1.3;
// Calibrated to C_D 0.006-0.008 / 0.012-0.016 / 0.021-0.029 at 2/4/6 degrees:
// C_D = CD0 + K_DRAG (a sin alpha) C_L / (pi AR), so drag keeps rising towards stall.
const CD0 = 0.0044, K_DRAG = 1.17;
// Ventilation, DESIGN CHOICES except the 15 degree limit from the calibration sheet:
// above A_FREE a cavity forms by itself; between A_LOW and A_FREE it needs a path for
// air, which is a root that has left the water. It washes out below A_CLOSE.
const A_FREE = 15 * Math.PI / 180, A_LOW = 7 * Math.PI / 180, A_CLOSE = 4.5 * Math.PI / 180;
const T_OPEN = 0.06, T_CLOSE = 0.35;           // s, growth and wash-out of the cavity
// Suction (fraction of dynamic pressure per unit lift) that must exceed the static
// head at mid span for a cavity to stay open.
const K_SUCTION = 1.2;

/** `finState()` holds the cavity: vent 0..1 and which side is open (+1 port). */
export const finState = () => ({ vent: 0, side: 0, open: false });

export const finOut = () => ({
  F: [0, 0, 0], M: [0, 0, 0], D: new Float64Array(36),
  info: { alpha: 0, CL: 0, CD: 0, load: 0, vent: 0, submerged: 0, speed: 0, ce: [0, 0, 0], drag: 0 },
});

/** area m^2, span m (root to tip, along the vertical), rakeDeg sweep of the span line
 *  aft, x and z of the root quarter chord on the board, chord optional mean chord. */
export const makeFin = ({ area, span, rakeDeg = 12, x = 0.12, z = 0, chord } = {}) => {
  const rake = (rakeDeg * Math.PI) / 180, c = chord ?? area / span, AR = (span * span) / area;
  const pos = [], dA = [];
  let sum = 0;
  for (let i = 0; i < STRIPS; i++) {
    const e = (i + 0.5) / STRIPS;
    const w = Math.sqrt(1 - e * e);                       // elliptic planform about the root
    dA.push(w); sum += w;
    pos.push([x - e * span * Math.tan(rake), 0, z - e * span]);
  }
  for (let i = 0; i < STRIPS; i++) dA[i] *= area / sum;
  return { area, span, rake, x, z, chord: c, AR, pos, dA, slope: finSlope(AR, 1),
    // span direction (root to tip) and chord direction in the board frame
    s: [-Math.sin(rake), 0, -Math.cos(rake)], c: [Math.cos(rake), 0, -Math.sin(rake)],
    sample: { z: 0, n: [0, 0, 1], u: [0, 0, 0], depth: 0, foam: 0, breaking: 0 },
    fr: new Float64Array(STRIPS) };
};

/** Lift slope per radian. `sealed` 1 = root closed by the hull (mirror image), 0 = free. */
export const finSlope = (AR, sealed) => (2 * Math.PI) / (1 + 2 / (AR * (1 + sealed)));

/** Attached lift coefficient, odd in alpha. */
export const attachedCL = (a, slope) => C_SAT * Math.tanh((slope * a) / C_SAT);

const cOut = [0, 0];
/** Section coefficients over the full circle: [C_L, C_D] into cOut. */
const coefficients = (alpha, slope, AR, vent) => {
  // Backwards flow meets the trailing edge: same law about pi, no camber.
  const s = Math.sin(alpha), c = Math.cos(alpha), a = Math.atan2(Math.abs(s), Math.abs(c));
  const sg = s * c >= 0 ? 1 : -1;
  const sep = smoothstep(STALL0, STALL1, a);
  const sa = Math.sin(a), ca = Math.cos(a);
  const att = attachedCL(a, slope), plate = CN_PLATE * sa;
  let L = att + (plate * ca - att) * sep;
  let D = CD0 + ((K_DRAG * slope * sa * att) / (Math.PI * AR)) * (1 - sep) + plate * sa * sep;
  if (vent > 0) {
    // One side open to air: Kirchhoff-Rayleigh plate, reduced by the span like the slope.
    const cn = ((2 * Math.PI * sa) / (4 + Math.PI * sa)) * (slope / (2 * Math.PI));
    L += (cn * ca - L) * vent;
    D += (CD0 + cn * sa - D) * vent;
  }
  cOut[0] = sg * L; cOut[1] = D;
};

/** Steady coefficients of an isolated fin, for tables and tests. */
export const finCoefficients = (fin, alpha, { sealed = 1, vent = 0 } = {}) => {
  coefficients(alpha, finSlope(fin.AR, sealed), fin.AR, vent);
  return { CL: cOut[0], CD: cOut[1] };
};

export const finForces = (fin, body, sea, t, state, dt, out) => {
  const { pos, dA, c, sample, fr } = fin, q = body.q, p = body.p, bv = body.v, bw = body.w;
  const F = out.F, M = out.M, D = out.D, info = out.info;
  F[0] = F[1] = F[2] = M[0] = M[1] = M[2] = 0;
  D.fill(0);
  const qw = q[0], qx = q[1], qy = q[2], qz = q[3];
  const r00 = 1 - 2 * (qy * qy + qz * qz), r01 = 2 * (qx * qy - qw * qz), r02 = 2 * (qx * qz + qw * qy);
  const r10 = 2 * (qx * qy + qw * qz), r11 = 1 - 2 * (qx * qx + qz * qz), r12 = 2 * (qy * qz - qw * qx);
  const r20 = 2 * (qx * qz - qw * qy), r21 = 2 * (qy * qz + qw * qx), r22 = 1 - 2 * (qx * qx + qy * qy);
  const px = p[0] + r00 * fin.x + r02 * fin.z, py = p[1] + r10 * fin.x + r12 * fin.z, pz = p[2] + r20 * fin.x + r22 * fin.z;
  sea.sample(px, py, t, sample);
  const n = sample.n, inv = 1 / Math.max(n[2], 0.2), gx = -n[0] * inv, gy = -n[1] * inv;
  // Depth on the span line, from the local water plane.
  const ax = r00 * gx + r10 * gy - r20, az = r02 * gx + r12 * gy - r22;
  const rootDepth = sample.z - pz;
  const h = fin.span / STRIPS;
  let wet = 0, Aw = 0;
  for (let i = 0; i < STRIPS; i++) {
    const d = rootDepth + ax * (pos[i][0] - fin.x) + az * (pos[i][2] - fin.z);
    const half = 0.5 * h * Math.max(Math.abs(az), 0.1);
    fr[i] = clamp(0.5 + d / (2 * half), 0, 1);
    wet += fr[i] / STRIPS; Aw += fr[i] * dA[i];
  }
  // Velocity of the board relative to the water, board frame.
  const dx = bv[0] - sample.u[0], dy = bv[1] - sample.u[1], dz = bv[2] - sample.u[2];
  const u0 = r00 * dx + r10 * dy + r20 * dz, v0 = r01 * dx + r11 * dy + r21 * dz, w0 = r02 * dx + r12 * dy + r22 * dz;
  const wX = r00 * bw[0] + r10 * bw[1] + r20 * bw[2];
  const wY = r01 * bw[0] + r11 * bw[1] + r21 * bw[2];
  const wZ = r02 * bw[0] + r12 * bw[1] + r22 * bw[2];

  // The hull closes the root while the first strips are wet.
  const sealed = smoothstep(-0.08 * fin.span, 0, rootDepth);
  const ARw = Math.max((wet * fin.span) ** 2 / Math.max(Aw, 1e-9), 0.2);
  const slope = finSlope(ARw, sealed);
  let alpha = 0, qA = 0, L = 0, Dr = 0, cx = 0, cz = 0, cw = 0;
  if (Aw > 0) for (let i = 0; i < STRIPS; i++) {
    const A = fr[i] * dA[i];
    if (A <= 0) continue;
    const X = pos[i][0], Z = pos[i][2];
    const vx = u0 + wY * Z, vy = v0 + wZ * X - wX * Z, vz = w0 - wY * X;
    const vc = vx * c[0] + vz * c[2];                     // along the chord, forward positive
    const V2 = vc * vc + vy * vy, V = Math.sqrt(V2);
    if (V < 1e-6) continue;
    // Angle from the chord line, whichever way the fin travels, for the damping and the mean over
    // the strips: the full angle wraps at 180 degrees.
    const a = Math.atan2(vy, vc), chord = Math.atan2(vy, Math.abs(vc));
    coefficients(a, slope, ARw, state.vent);
    const k = 0.5 * RHO * A * V;
    // Drag against the relative motion (vc, vy), lift perpendicular to it.
    const fl = k * cOut[0], fd = k * cOut[1];             // per unit velocity
    const fc = -fd * vc + fl * vy, fy = -fd * vy - fl * vc;
    const fx = fc * c[0], fz = fc * c[2];
    F[0] += fx; F[1] += fy; F[2] += fz;
    M[0] += -Z * fy; M[1] += Z * fx - X * fz; M[2] += X * fy;
    // Damping: slope of the side force with side velocity, drag along the chord.
    const kl = k * Math.max((slope * (1 - 0.75 * state.vent)) / Math.max(1, (chord / STALL0) ** 2) , 0) * (vc * vc) / V2 + 2 * fd;
    damp(D, 0, 1, 0, X, Z, kl); damp(D, c[0], 0, c[2], X, Z, 2 * fd);
    alpha += chord * A * V2; qA += A * V2;
    L += fl * V; Dr += fd * V;
    const f2 = Math.abs(fy); cx += f2 * X; cz += f2 * Z; cw += f2;
  }
  const mean = qA > 0 ? alpha / qA : 0, qd = Aw > 0 ? (0.5 * RHO * qA) / Aw : 0;
  ventilate(state, mean, qd, wet, sealed, slope, rootDepth + 0.5 * fin.span, dt);

  info.alpha = mean; info.vent = state.vent; info.submerged = wet;
  info.CL = qA > 0 ? L / (0.5 * RHO * qA) : 0; info.CD = qA > 0 ? Dr / (0.5 * RHO * qA) : 0;
  info.load = F[1]; info.drag = Dr; info.speed = Aw > 0 ? Math.sqrt(qA / Aw) : 0;
  const ce = info.ce;
  ce[0] = cw > 0 ? cx / cw : fin.x; ce[1] = 0; ce[2] = cw > 0 ? cz / cw : fin.z - 0.45 * fin.span;
  return out;
};

/**
 * Cavity state. It opens towards 1 when the angle exceeds the limit for the present
 * air path and the suction beats the static head; it closes only below A_CLOSE or when
 * the suction can no longer hold it. Between the two it keeps its state: hysteresis.
 */
const ventilate = (state, alpha, q, wet, sealed, slope, depth, dt) => {
  const a = Math.abs(alpha);                              // from the chord line, at most 90 degrees
  const air = 1 - sealed;                                 // 1 when the root is out of the water
  const limit = A_FREE + (A_LOW - A_FREE) * air;
  const cl = attachedCL(a, slope), head = RHO * G * Math.max(depth, 0);
  const holds = K_SUCTION * cl * q > head * 0.5, starts = K_SUCTION * cl * q > head;
  if (wet <= 0) state.open = false;
  else if (!state.open && a > limit && starts) { state.open = true; state.side = alpha > 0 ? 1 : -1; }
  else if (state.open && (a < A_CLOSE || !holds || alpha * state.side < 0)) state.open = false;
  const target = state.open ? 1 : 0, T = state.open ? T_OPEN : T_CLOSE;
  state.vent += (target - state.vent) * (1 - Math.exp(-dt / T));
  if (state.vent < 1e-6) state.vent = 0;
};

const g6 = new Float64Array(6);
const damp = (D, ex, ey, ez, X, Z, k) => {
  g6[0] = ex; g6[1] = ey; g6[2] = ez; g6[3] = -Z * ey; g6[4] = Z * ex - X * ez; g6[5] = X * ey;
  for (let i = 0; i < 6; i++) if (g6[i] !== 0) { const s = k * g6[i]; for (let j = 0; j < 6; j++) D[6 * i + j] += s * g6[j]; }
};
