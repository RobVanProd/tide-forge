// Water forces on the board: a 2D+t strip model on the station table.
//
// Every slice of water is fixed in the earth and sees the wetted section grow as
// the board passes over it. The force on the board is the growth of the slice's
// momentum, summed from the first contact to the transom. Buoyancy comes from the
// submerged volume. Rest, the drag hump and planing are the same equations: the
// only speed-dependent factors are smooth functions of local Froude numbers.
// Derivation, calibration tables and limits: docs/windsurf/hydro.md.
//
// Energy: each dissipative pressure acts along the bottom normal in proportion to
// the normal velocity into the water, so its power is never positive. The two
// terms that can hand energy to the board (reduced static support, suction on
// convex rocker) are limited together to what the others dissipate. The added mass A
// stores y A y / 2 in the water, so every change of A must be paid for by a force:
// growth acts whichever way the face moves, and nothing clips it.
import { clamp, qrot } from './math.js';

const G = 9.81, RHO = 1025, NU = 1.1e-6;

// --- Calibrated against the prismatic flat plate (CALIBRATION.md, planing lift).
// Slice momentum m_a U with m_a = (pi/2) rho c^2 develops over the wetted track s
// (wetted area ahead / beam^2) as s^P. The amplitude is 1: slender-body theory as is.
export const P_TRACK = 0.343;
// Pressure falls to atmospheric at a dry transom: the dynamic part over
// beam / K_DYN, the static part over beam / K_STATIC.
export const K_DYN = 7.5;
export const K_STATIC = 1.5;
// --- Calibrated against the RS:X tank points at 2, 3 and 4 m/s on the baked RS:X table
// (residuary resistance only; it stands for the centreboard of the tank board as well).
export const C_WAVE = 0.11, FN_WAVE = 0.83, S_WAVE = 0.49;

const C_CROSS = 1;                 // C_Dc = cos(beta), flat bottom
const C_SIDE = 1.15;               // chine side pressure coefficient, sheet value 1.0-1.3
// DESIGN CHOICE: beam Froude number at which planing corrections are half developed.
// The plate grid needs them complete at 1.5; at rest they must vanish.
const CV_HALF = 0.7, CV_HALF4 = CV_HALF ** 4;
// DESIGN CHOICE: depth over which a flat bottom goes from dry to fully wetted. It
// removes the flat-bottom singularity (acts as a small effective deadrise). The
// plate grid prefers 2-3 mm. D_ENTRY widens it with the angle at which the surface
// meets the bottom (closing speed over speed, zero in steady planing).
// This is the slamming cap: a bottom of beam b entering flat sees a mean pressure of at
// most (pi/2) b / D_ENTRY times rho V^2 / 2 (26 for b = 0.69 m), standing for trapped air
// and compliance, instead of infinity. It stretches force and added mass alike.
// Clipping the force alone, or a layer growing with speed squared, leaves water moving
// that nothing has pushed: thrown boards then gained up to 3 times their energy.
const D_WET = 0.003, D_ENTRY = 0.04, V_ENTRY2 = 0.1;
// DESIGN CHOICE: water reaches the deck from its edges, not from below: thicker layer.
const D_DECK = 0.02;
// DESIGN CHOICE: wave radiation damping per length of a wide shallow section,
// C rho sqrt(g) c^1.5; strip theory for beam/draft 6-10 gives 0.5-1 near resonance.
const C_RADIATION = 0.7;
// DESIGN CHOICE: drag coefficient of the blunt transom moving backwards.
const C_STERN = 1;
// The tail edge of the baked boards is rounded from the deck down to a sharp lower lip. The
// water leaves at the lip, so the whole rounding above it runs dry together: the area that
// loses its pressure is the section where the rounding ends. On all four boards the deck has
// nearly levelled off 4 to 5 cm from the tail. A square tail has the same section there.
const TAIL_EDGE = 0.045;

const smooth01 = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
/** Integral of smooth01 from 0. */
const smooth01Int = (t) => (t <= 0 ? 0 : t >= 1 ? t - 0.5 : t * t * t * (1 - 0.5 * t));
/** Mean of max(0, d + e) over e in [-w/2, w/2], and of half its square. */
const ramp1 = (d, w) => (d >= w / 2 ? d : d <= -w / 2 ? 0 : (d + w / 2) ** 2 / (2 * w));
const ramp2 = (d, w) => (d >= w / 2 ? 0.5 * d * d + (w * w) / 24 : d <= -w / 2 ? 0 : (d + w / 2) ** 3 / (6 * w));

/** Scratch of one face (bottom or deck): per column wetness and normal velocity; per
 *  slice wetted width (mean, start and end of the step), added mass, growth, and
 *  the width-weighted means of y, y^2, normal x, y and height. t0, t1 are depths in
 *  units of the wetting layer; c0, c1 the wetted area of the cell ahead of a slice at
 *  the start and end of the step; off the arm of the growth ahead of its slice. */
const face = (N, C) => {
  const F = () => new Float64Array(N);
  return { chi: new Float64Array(N * C), U: new Float64Array(N * C), up: new Float64Array(N * C), gain: F(), w0: F(), w1: F(),
    t0: new Float64Array(N * C), t1: new Float64Array(N * C), c0: F(), c1: F(), off: F(),
    width: F(), mass: F(), rate: F(), g: F(), slam: F(), p0: F(), p1: F(), start: F(), sy: F(), syy: F(), snx: F(), sny: F(), sz: F() };
};

const lookup = (xs, ys, x) => {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let i = 1;
  while (xs[i] < x) i++;
  return ys[i - 1] + ((ys[i] - ys[i - 1]) * (x - xs[i - 1])) / (xs[i] - xs[i - 1]);
};

export const hullOut = () => ({
  F: [0, 0, 0], M: [0, 0, 0], A: new Float64Array(36), D: new Float64Array(36),
  info: { wettedLength: 0, wettedArea: 0, draftTail: 0, dynLift: 0, buoyancy: 0, drag: 0, sideForce: 0,
    xCp: 0, railDown: 0, noseSubmergence: 0, slam: 0, planing: false,
    transomDry: 0, frictionDrag: 0, residuaryDrag: 0, lendLimit: 1, storedPower: 0, volume: 0,
    sprayPoints: [{ x: 0, y: 0, side: 1, strength: 0 }, { x: 0, y: 0, side: -1, strength: 0 },
      { x: 0, y: 0, side: 0, strength: 0 }] },
});

/**
 * Resample a station table onto slices x columns: `opts.nodes` slices, `opts.columns` per half section,
 * `opts.stations` sea samples along the board.
 */
export const makeHull = (table, opts = {}) => {
  const N = opts.nodes ?? 44, H = opts.columns ?? 5, S = opts.stations ?? 20, C = 2 * H;
  const L = table.length, st = table.stations;
  const xs = st.map((s) => s.x);
  const bmax = 2 * Math.max(...st.map((s) => s.halfBeam));
  const x = new Float64Array(N), wx = new Float64Array(N);
  // Spacing doubles smoothly from tail to nose: planing happens aft.
  for (let k = 0; k < N; k++) { const e = k / (N - 1); x[k] = L * e * (0.67 + 0.33 * e); }
  for (let k = 0; k < N; k++) wx[k] = 0.5 * ((k < N - 1 ? x[k + 1] : x[k]) - (k > 0 ? x[k - 1] : x[k]));

  const hb = new Float64Array(N), beam = new Float64Array(N);
  const y = new Float64Array(N * C), dy = new Float64Array(N * C);
  const zb = new Float64Array(N * C), zt = new Float64Array(N * C);
  const zMid = new Float64Array(N);          // centreline bottom, for the sea sample
  // Generalised unit forces (force, moment) of bottom and deck pressure per unit
  // projected area: velocities project onto them, so power is consistent exactly.
  const gb = new Float64Array(N * C * 6), gt = new Float64Array(N * C * 6);
  // Column edges as fractions of the half beam, finer at the rail.
  const edge = [];
  for (let j = 0; j <= H; j++) edge.push(1 - (1 - j / H) ** 1.35);

  /** Section heights averaged over [e0, e1] of the half beam at x. */
  const Q = 6;
  const zAt = (key, X, e) => {
    let i = 1;
    while (i < st.length - 1 && st[i].x < X) i++;
    const a = st[i - 1], b = st[i], t = clamp((X - a.x) / (b.x - a.x || 1), 0, 1);
    return (1 - t) * lookup(a.y, a[key], e * a.halfBeam) + t * lookup(b.y, b[key], e * b.halfBeam);
  };
  const mean = (key, X, e0, e1) => {
    let s = 0;
    for (let q = 0; q < Q; q++) s += zAt(key, X, e0 + ((q + 0.5) * (e1 - e0)) / Q);
    return s / Q;
  };
  const hbs = st.map((s) => s.halfBeam);
  const halfZb = new Float64Array(N * H), halfZt = new Float64Array(N * H), level = new Float64Array(N * H);
  for (let k = 0; k < N; k++) {
    hb[k] = lookup(xs, hbs, x[k]);
    beam[k] = Math.max(2 * hb[k], 0.5 * bmax);
    zMid[k] = zAt('zb', x[k], 0);
    for (let j = 0; j < H; j++) {
      halfZb[k * H + j] = mean('zb', x[k], edge[j], edge[j + 1]);
      halfZt[k * H + j] = mean('zt', x[k], edge[j], edge[j + 1]);
      // Lengthwise slope of the deck without the rounded tail edge: that is part of the blunt
      // stern (see transom). Counted there it braked a board going backwards up to four times too hard.
      level[k * H + j] = mean('zt', Math.max(x[k], TAIL_EDGE), edge[j], edge[j + 1]);
    }
  }
  const slope = (f, k, j) => {           // d/dx at fixed lateral fraction
    const a = Math.max(k - 1, 0), b = Math.min(k + 1, N - 1);
    return (f[b * H + j] - f[a * H + j]) / (x[b] - x[a]);
  };
  const slopeY = (f, k, j) => {          // d/dy
    const a = Math.max(j - 1, 0), b = Math.min(j + 1, H - 1);
    const ea = 0.5 * (edge[a] + edge[a + 1]), eb = 0.5 * (edge[b] + edge[b + 1]);
    return hb[k] > 1e-6 ? clamp((f[k * H + b] - f[k * H + a]) / ((eb - ea) * hb[k]), -1, 1) : 0;
  };
  const unit = (o, i, nx, ny, nz, X, Y, Z) => {
    o[i] = nx; o[i + 1] = ny; o[i + 2] = nz;
    o[i + 3] = Y * nz - Z * ny; o[i + 4] = Z * nx - X * nz; o[i + 5] = X * ny - Y * nx;
  };
  for (let k = 0; k < N; k++) for (let j = 0; j < H; j++) for (let s = 0; s < 2; s++) {
    const c = k * C + 2 * j + s, sg = s ? 1 : -1;
    const e = 0.5 * (edge[j] + edge[j + 1]);
    y[c] = sg * e * hb[k];
    dy[c] = (edge[j + 1] - edge[j]) * hb[k];
    zb[c] = halfZb[k * H + j];
    zt[c] = Math.max(halfZt[k * H + j], zb[c]);
    const zbx = clamp(slope(halfZb, k, j), -1, 1), zby = sg * slopeY(halfZb, k, j);
    const ztx = clamp(slope(level, k, j), -1, 1), zty = sg * slopeY(halfZt, k, j);
    unit(gb, 6 * c, -zbx, -zby, 1, x[k], y[c], zb[c]);
    unit(gt, 6 * c, ztx, zty, -1, x[k], y[c], zt[c]);
  }
  // Interpolation of sea samples to slices.
  const sx = new Float64Array(S), sz = new Float64Array(S);
  for (let i = 0; i < S; i++) { sx[i] = (L * i) / (S - 1); sz[i] = zAt('zb', sx[i], 0); }
  const si = new Int32Array(N), sw = new Float64Array(N);
  for (let k = 0; k < N; k++) {
    si[k] = Math.min(Math.floor((x[k] / L) * (S - 1)), S - 2);
    sw[k] = (x[k] - sx[si[k]]) / (sx[si[k] + 1] - sx[si[k]]);
  }
  // Tail section, and the rise of the deck ahead of it: per slice, over the slice's own length,
  // so that the rounding counts once and the rises add up to the deck.
  const tail = { hb: lookup(xs, hbs, TAIL_EDGE), y: new Float64Array(C), dy: new Float64Array(C), zb: new Float64Array(C), zt: new Float64Array(C) };
  const rise = new Float64Array(N * C);
  for (let c = 0; c < C; c++) {
    const j = c >> 1, a = edge[j], b = edge[j + 1];
    tail.y[c] = (c & 1 ? 0.5 : -0.5) * (a + b) * tail.hb;
    tail.dy[c] = (b - a) * tail.hb;
    tail.zb[c] = mean('zb', TAIL_EDGE, a, b);
    tail.zt[c] = Math.max(mean('zt', TAIL_EDGE, a, b), tail.zb[c]);
    for (let k = 0, z0 = tail.zt[c]; k < N; k++) {
      const X = k < N - 1 ? 0.5 * (x[k] + x[k + 1]) : L, z1 = X > TAIL_EDGE ? mean('zt', X, a, b) : z0;
      rise[k * C + c] = (z1 - z0) / wx[k]; z0 = z1;
    }
  }
  let volume = 0;
  for (let k = 0; k < N; k++) for (let c = k * C; c < (k + 1) * C; c++) volume += (zt[c] - zb[c]) * dy[c] * wx[k];
  const zLow = new Float64Array(N), zHigh = new Float64Array(N), ztLow = new Float64Array(N);
  for (let k = 0; k < N; k++) {
    const b = zb.subarray(k * C, (k + 1) * C), t = zt.subarray(k * C, (k + 1) * C);
    zLow[k] = Math.min(...b); zHigh[k] = Math.max(...t); ztLow[k] = Math.min(...t);
  }
  // Largest half beam, length and step of the bottom among a slice and its neighbours.
  const hbNear = new Float64Array(N), wxNear = new Float64Array(N), zStep = new Float64Array(N);
  for (let k = 0; k < N; k++) for (let i = Math.max(k - 1, 0); i <= Math.min(k + 1, N - 1); i++) {
    hbNear[k] = Math.max(hbNear[k], hb[i]); wxNear[k] = Math.max(wxNear[k], wx[i]);
    for (let j = 0; j < H; j++) zStep[k] = Math.max(zStep[k], Math.abs(halfZb[i * H + j] - halfZb[k * H + j]));
  }
  const F = () => new Float64Array(N), FC = () => new Float64Array(N * C);
  return {
    table, N, C, H, S, L, bmax, x, wx, hb, beam, y, dy, zb, zt, gb, gt, tail, rise, hbNear, wxNear, zStep, zLow, zHigh, ztLow, sx, sz, si, sw,
    volume, tune: { P: P_TRACK, KD: K_DYN, KS: K_STATIC, CW: C_WAVE, FW: FN_WAVE, SW: S_WAVE, ...opts.tune },
    // scratch
    sample: { z: 0, n: [0, 0, 1], u: [0, 0, 0], depth: 0, foam: 0, breaking: 0 },
    sDepth: new Float64Array(S), sA: new Float64Array(3 * S), sV: new Float64Array(3 * S),
    om: new Float64Array(3),                                    // angular velocity, board frame
    dc: F(), ax: F(), ay: F(), az: F(), u: F(), v: F(), w: F(), // depth plane and relative velocity
    sig: F(), full: F(), mf: F(), mb: F(), rf: F(), rb: F(), rel: F(), hs: F(),
    bot: face(N, C), deck: face(N, C), ps: FC(), pt: FC(), wash: F(), head: F(),
    dt: 1e-6, vmax: 0, tot: new Float64Array(8), pow: new Float64Array(9),
    W: new Float64Array(6), Pd: new Float64Array(6), Le: new Float64Array(6), Tu: new Float64Array(6),
    A21: new Float64Array(21), D21: new Float64Array(21),
  };
};

const v6 = new Float64Array(6), mD = new Float64Array(6);
/** T += q g g^T on the packed upper triangle. */
const rank1 = (T, g, q) => {
  const g0 = g[0], g1 = g[1], g2 = g[2], g3 = g[3], g4 = g[4], g5 = g[5];
  let s = q * g0;
  T[0] += s * g0; T[1] += s * g1; T[2] += s * g2; T[3] += s * g3; T[4] += s * g4; T[5] += s * g5;
  s = q * g1;
  T[6] += s * g1; T[7] += s * g2; T[8] += s * g3; T[9] += s * g4; T[10] += s * g5;
  s = q * g2;
  T[11] += s * g2; T[12] += s * g3; T[13] += s * g4; T[14] += s * g5;
  s = q * g3;
  T[15] += s * g3; T[16] += s * g4; T[17] += s * g5;
  s = q * g4;
  T[18] += s * g4; T[19] += s * g5;
  T[20] += q * g5 * g5;
};
const unpack = (O, T) => {
  let n = 0;
  for (let i = 0; i < 6; i++) for (let j = i; j < 6; j++) { O[6 * i + j] = T[n]; O[6 * j + i] = T[n]; n++; }
};
/** Unit generalised force of direction e at r, into v6. */
const arm = (ex, ey, ez, X, Y, Z) => {
  v6[0] = ex; v6[1] = ey; v6[2] = ez;
  v6[3] = Y * ez - Z * ey; v6[4] = Z * ex - X * ez; v6[5] = X * ey - Y * ex;
};
const push = (W, g, f) => {
  W[0] += f * g[0]; W[1] += f * g[1]; W[2] += f * g[2]; W[3] += f * g[3]; W[4] += f * g[4]; W[5] += f * g[5];
};
/** Rank-1 updates at two points that keep the total, mean and spread in y of a slice,
 *  with an optional force f along the same normal at the mean. */
const pair = (T, q, sy, syy, nx, ny, nz, X, Z, W, f) => {
  const sd = Math.sqrt(Math.max(syy - sy * sy, 0));
  arm(nx, ny, nz, X, sy - sd, Z); rank1(T, v6, 0.5 * q);
  if (f) push(W, v6, 0.5 * f);
  arm(nx, ny, nz, X, sy + sd, Z); rank1(T, v6, 0.5 * q);
  if (f) push(W, v6, 0.5 * f);
};
/** The normal of a turning board changes the normal velocity without any acceleration;
 *  the added mass q along n reacts to that too: q n (n . (omega x v)). Without it the
 *  kinetic energy of the water, y A y / 2, is not conserved. Returns that force. */
const turning = (hull, k, q, nx, ny, nz) => {
  const { om, u, v, w } = hull, a = u[k], b = v[k], c = w[k];
  return q * (nx * (om[1] * c - om[2] * b) + ny * (om[2] * a - om[0] * c) + nz * (om[0] * b - om[1] * a));
};

/** Water plane and velocity of the board relative to the water at each station. */
const sampleSea = (hull, body, sea, t) => {
  const { S, sx, sz, sDepth, sA, sV, sample, om } = hull, q = body.q, p = body.p, bv = body.v, bw = body.w;
  const qw = q[0], qx = q[1], qy = q[2], qz = q[3];
  const r00 = 1 - 2 * (qy * qy + qz * qz), r01 = 2 * (qx * qy - qw * qz), r02 = 2 * (qx * qz + qw * qy);
  const r10 = 2 * (qx * qy + qw * qz), r11 = 1 - 2 * (qx * qx + qz * qz), r12 = 2 * (qy * qz - qw * qx);
  const r20 = 2 * (qx * qz - qw * qy), r21 = 2 * (qy * qz + qw * qx), r22 = 1 - 2 * (qx * qx + qy * qy);
  om[0] = r00 * bw[0] + r10 * bw[1] + r20 * bw[2];
  om[1] = r01 * bw[0] + r11 * bw[1] + r21 * bw[2];
  om[2] = r02 * bw[0] + r12 * bw[1] + r22 * bw[2];
  for (let i = 0, j = 0; i < S; i++, j += 3) {
    const X = sx[i], Z = sz[i], pz = p[2] + r20 * X + r22 * Z;
    sea.sample(p[0] + r00 * X + r02 * Z, p[1] + r10 * X + r12 * Z, t, sample);
    const n = sample.n, uw = sample.u, inv = 1 / Math.max(n[2], 0.2), gx = -n[0] * inv, gy = -n[1] * inv;
    // Gradient of depth with respect to position on the board.
    const bz = r02 * gx + r12 * gy - r22;
    sA[j] = r00 * gx + r10 * gy - r20; sA[j + 1] = r01 * gx + r11 * gy - r21; sA[j + 2] = bz;
    sDepth[i] = sample.z - pz - bz * Z;
    const dx = bv[0] - uw[0], dy = bv[1] - uw[1], dz = bv[2] - uw[2];
    sV[j] = r00 * dx + r10 * dy + r20 * dz;
    sV[j + 1] = r01 * dx + r11 * dy + r21 * dz;
    sV[j + 2] = r02 * dx + r12 * dy + r22 * dz;
  }
};

/** Wetted width, added mass and normal velocities of one face of slice k. Immersion is
 *  followed over the step hull.dt, so a fast entry keeps its whole impulse even when a
 *  step jumps across the wetting layer. The local depth is raised by `up` times the
 *  deepest point of the section, the water piled up beside an entering body. */
const wetFace = (hull, f, gen, z, k, up, dmax, top) => {
  const { C, y, dy, om } = hull;
  const d0 = hull.dc[k], a0 = hull.ax[k], a1 = hull.ay[k], a2 = hull.az[k], X = hull.x[k];
  const u0 = hull.u[k], v0 = hull.v[k], w0 = hull.w[k], wX = om[0], wY = om[1], wZ = om[2];
  const side = Math.abs(a1), endOn = a0 * a0 * 2 * hull.wx[k], layer = top ? D_DECK : D_WET;
  // Rate at which the surface closes on a fixed point of the face, linear in y and z.
  const r0 = a0 * u0 + a1 * (v0 + wZ * X) + a2 * (w0 - wY * X);
  const entry = D_ENTRY / Math.sqrt(u0 * u0 + v0 * v0 + (w0 - wY * X) * (w0 - wY * X) + V_ENTRY2);
  const rY = a2 * wX - a0 * wZ, rZ = a0 * wY - a1 * wX;
  const dt = hull.dt;
  let w0s = 0, w1s = 0, gain = 0, sy = 0, syy = 0, snx = 0, sny = 0, sz = 0;
  for (let c = k * C, e = c + C, i = 6 * c; c < e; c++, i += 6) {
    const Y = y[c], Z = z[c], DY = dy[c], smear = side * DY + endOn;
    const d = d0 + a1 * Y + a2 * Z + up * dmax + 0.5 * smear;
    f.U[c] = normal(gen, i, u0, v0, w0, wX, wY, wZ);
    const r = r0 + rY * Y + rZ * Z;
    const span = layer + smear + (r > 0 ? entry * r : 0), t = d / span, te = t + ((1 + up) * r * dt) / span;
    f.t0[c] = t; f.t1[c] = te;
    if ((t <= 0 && te <= 0) || DY <= 0) { f.chi[c] = 0; f.up[c] = 0; continue; }
    const a = smooth01(t), b = smooth01(te), ch = 0.5 * (a + b);
    f.chi[c] = ch;
    w0s += a * DY; w1s += b * DY;
    const more = b > a ? (b - a) * DY : 0;
    f.up[c] = more; gain += more;
    const q = ch * DY;
    sy += q * Y; syy += q * Y * Y; snx += q * gen[i]; sny += q * gen[i + 1]; sz += q * Z;
    if (a > f.p0[k]) f.p0[k] = a;
    if (b > f.p1[k]) f.p1[k] = b;
  }
  const w = 0.5 * (w0s + w1s);
  if (w > 0) {
    const iw = 1 / w;
    f.width[k] = w; f.gain[k] = gain; f.w0[k] = w0s; f.w1[k] = w1s; f.mass[k] = (Math.PI / 8) * RHO * w * w;
    f.rate[k] = (0.125 * Math.PI * RHO * (w1s * w1s - w0s * w0s)) / dt;
    f.start[k] = (w0s * w0s) / (w * w);
    f.sy[k] = sy * iw; f.syy[k] = syy * iw; f.snx[k] = snx * iw; f.sny[k] = sny * iw; f.sz[k] = sz * iw;
  }
  return w;
};
const normal = (g, i, u, v, w, p, q, r) =>
  -(g[i] * u + g[i + 1] * v + g[i + 2] * w + g[i + 3] * p + g[i + 4] * q + g[i + 5] * r);

/** Interpolate the water plane to the slices; wetting, added mass and buoyancy. */
const wetSlices = (hull) => {
  const { N, C, x, wx, y, dy, zb, zt, si, sw, sDepth, sA, sV, bot, deck, ps, pt, wash, head, W, tot } = hull;
  let any = false;
  tot.fill(0);
  for (let k = 0; k < N; k++) {
    const i = si[k], f = sw[k], e = 1 - f, j = 3 * i, X = x[k];
    const d0 = e * sDepth[i] + f * sDepth[i + 1];
    const a0 = e * sA[j] + f * sA[j + 3], a1 = e * sA[j + 1] + f * sA[j + 4], a2 = e * sA[j + 2] + f * sA[j + 5];
    const u0 = e * sV[j] + f * sV[j + 3];
    hull.dc[k] = d0; hull.ax[k] = a0; hull.ay[k] = a1; hull.az[k] = a2;
    hull.u[k] = u0; hull.v[k] = e * sV[j + 1] + f * sV[j + 4]; hull.w[k] = e * sV[j + 2] + f * sV[j + 5];
    bot.width[k] = 0; bot.w0[k] = 0; bot.w1[k] = 0; bot.mass[k] = 0; bot.rate[k] = 0; bot.g[k] = 0; bot.off[k] = 0; bot.slam[k] = 0; bot.p0[k] = 0; bot.p1[k] = 0;
    deck.width[k] = 0; deck.mass[k] = 0; deck.rate[k] = 0; deck.g[k] = 0; deck.slam[k] = 0;
    const cv2 = (u0 * u0) / (G * hull.beam[k]), cv4 = cv2 * cv2;
    hull.sig[k] = cv4 / (cv4 + CV_HALF4);
    // Tilt smears first contact over a column; lengthwise only as the board stands
    // on end, because otherwise the slices resolve it.
    const lx = 2 * wx[k], side = Math.abs(a1), endLoss = Math.abs(a0) * lx;
    // One slice beyond the waterline is kept so that the cell between knows its contact: the
    // reach covers the way to the neighbours along trim, rocker and outline, half their smear,
    // and the way of the surface in a step with the pile-up. Too long a reach costs only time.
    const reach = side * hull.hbNear[k] + Math.abs(a0) * (2 + Math.abs(a0)) * hull.wxNear[k] + Math.abs(a2) * hull.zStep[k] + 1.6 * hull.dt * hull.vmax;
    const topB = d0 + reach + Math.max(a2 * hull.zLow[k], a2 * hull.zHigh[k]);
    hull.full[k] = topB > 0 ? 1 : 0;
    if (topB <= 0) continue;
    any = true;
    const c0 = k * C, c1 = c0 + C;
    let dmax = 0;
    for (let c = c0; c < c1; c++) { const d = d0 + a1 * y[c] + a2 * zb[c]; if (d > dmax) dmax = d; }
    // Water piles up ahead of an entering section: Wagner's pi/2 at speed, none at rest
    // (DESIGN CHOICE: blended in with the same factor as the planing corrections).
    wetFace(hull, bot, hull.gb, zb, k, (Math.PI / 2 - 1) * hull.sig[k], dmax, false);
    const deckWet = d0 + reach + Math.max(a2 * hull.ztLow[k], a2 * hull.zHigh[k]) > 0;
    if (deckWet) wetFace(hull, deck, hull.gt, zt, k, 0, 0, true);
    // Wetted length and area count the lower face: the deck of a board on its back.
    const wet = Math.max(bot.width[k], deck.width[k]);
    if (wet > 0) {
      const A = wet * wx[k];
      tot[0] += A; tot[1] += A / Math.max(2 * hull.hb[k], 1e-6); tot[2] += u0 * A;
    }
    // Buoyancy as the exact gradient of the potential of each displaced column.
    let v = 0, vy = 0, vz = 0, h1 = 0, h2 = 0;
    wash[k] = 0;
    for (let c = c0; c < c1; c++) {
      const Zb = zb[c], Zt = zt[c], h = Zt - Zb, base = d0 + a1 * y[c], db = base + a2 * Zb, dt = base + a2 * Zt;
      const sm = Math.max(side * dy[c] + endLoss, 1e-6), Pb = ramp1(db, sm);
      const Pt = deckWet ? ramp1(dt, sm) : 0;
      ps[c] = Pb; pt[c] = Pt;
      if (Pt > 0) wash[k] = 1;
      if (Pb <= 0 && Pt <= 0) continue;
      const P = (Pb > Pt ? Pb : Pt) * dy[c];
      h1 += P; h2 += P * (Pb > Pt ? Pb : Pt);
      const dd = db - dt, q = h * dy[c];
      let fb, ft;
      if (dd > 1e-5 || dd < -1e-5) {
        const phi = (ramp2(db, sm) - (deckWet ? ramp2(dt, sm) : 0)) / dd;
        fb = (q * (Pb - phi)) / dd; ft = (q * (phi - Pt)) / dd;
      } else fb = ft = 0.5 * q * clamp(db / sm + 0.5, 0, 1);
      v += fb + ft; vy += (fb + ft) * y[c]; vz += fb * Zb + ft * Zt;
    }
    head[k] = h1 > 0 ? h2 / h1 : 0;                 // draft of the slice, weighted with the draft
    if (v > 0) {
      const l = wx[k], q = RHO * G * l;
      W[0] -= q * v * a0; W[1] -= q * v * a1; W[2] -= q * v * a2;
      W[3] -= q * (vy * a2 - vz * a1); W[4] -= q * (vz * a0 - X * v * a2); W[5] -= q * (X * v * a1 - vy * a0);
      tot[3] += l * v; tot[4] += l * v * X; tot[5] += l * vz;
    }
  }
  return any;
};

/**
 * Track development, from the end of the board that meets the water first. The step
 * changes the track as well: when the board sinks, its waterline runs forward and the
 * slices behind it develop as if the board were that much faster.
 */
const track = (hull) => {
  const { N, u, dt } = hull, { rate } = hull.bot;
  cells(hull, hull.bot);
  let ahead = false, astern = false;
  for (let k = 0; k < N; k++) if (u[k] >= 0) ahead = true; else astern = true;
  if (ahead) develop(hull, hull.mf, hull.rf, N - 1, -1, dt);
  if (astern) develop(hull, hull.mb, hull.rb, 0, 1, dt);
  for (let k = 0; k < N; k++) rate[k] = u[k] >= 0 ? hull.rf[k] : hull.rb[k];
};
/** Mean of smooth01 along a cell with depth varying linearly from a to b. */
const meanWet = (a, b) => {
  if (a >= 1 && b >= 1) return 1;
  if (a <= 0 && b <= 0) return 0;
  const d = b - a;
  return Math.abs(d) > 1e-4 ? (smooth01Int(b) - smooth01Int(a)) / d : smooth01(0.5 * (a + b));
};
/** Wetted area of every cell ahead of a slice, with the waterline inside the cell. */
const cells = (hull, f) => {
  const { N, C, x, dy, full } = hull, { t0, t1, c0, c1, width } = f;
  for (let k = 0; k < N - 1; k++) {
    if (width[k] + width[k + 1] <= 0) { c0[k] = 0; c1[k] = 0; continue; }
    const dx = x[k + 1] - x[k];
    let a0 = 0, a1 = 0;
    if (full[k] && full[k + 1]) for (let c = k * C, e = c + C; c < e; c++) {
      const w = 0.5 * (dy[c] + dy[c + C]);
      a0 += w * meanWet(t0[c], t0[c + C]); a1 += w * meanWet(t1[c], t1[c + C]);
    } else { a0 = 0.5 * (f.w0[k] + f.w0[k + 1]); a1 = 0.5 * (f.w1[k] + f.w1[k + 1]); }
    c0[k] = a0 * dx; c1[k] = a1 * dx;
  }
};
const develop = (hull, m, r, k0, step, dt) => {
  const { N, beam, sig } = hull, { width, w0, w1, c0, c1, mass, p0, p1 } = hull.bot, P = hull.tune.P;
  let s0 = 0, s1 = 0;                               // track at the start and end of the step
  for (let k = k0, n = 0; n < N; n++, k += step) {
    if (n > 0) {
      const j = k - step, c = Math.min(j, k), q = 1 / (beam[k] * beam[k]);
      s0 = s0 * p0[j] + q * c0[c];
      s1 = s1 * p1[j] + q * c1[c];
    }
    if (width[k] <= 0) { m[k] = 0; r[k] = 0; continue; }
    const e = 1 - sig[k], c = 0.125 * Math.PI * RHO;
    const E0 = s0 > 0 ? e + sig[k] * s0 ** P : e, E1 = s1 > 0 ? e + sig[k] * s1 ** P : e;
    m[k] = mass[k] * 0.5 * (E0 + E1);
    r[k] = (c * (w1[k] * w1[k] * E1 - w0[k] * w0[k] * E0)) / dt;
  }
};

/**
 * Rate at which slices gain added mass between neighbouring nodes (kg/s): passage of
 * the section plus immersion. Shrinking sections shed their momentum at the rails and
 * return nothing. The growth goes to the two nodes in proportion to their width.
 */
const growth = (hull, f, mf, mb) => {
  const { N, x, u } = hull, { width, rate, g, slam, off, c0, c1 } = f, sub = f === hull.bot;
  for (let a = -1; a < N; a++) {
    const b = a + 1, hasA = a >= 0, hasB = b < N;
    const wa = hasA ? width[a] : 0, wb = hasB ? width[b] : 0;
    if (wa + wb <= 0) continue;
    const uc = hasA && hasB ? 0.5 * (u[a] + u[b]) : hasA ? u[a] : u[b], m = uc >= 0 ? mf : mb;
    // Water leaves past the last station of the motion; nothing grows there.
    let conv = 0, still = 0;
    if (!(!hasA && uc >= 0) && !(!hasB && uc < 0)) conv = uc * ((hasA ? m[a] : 0) - (hasB ? m[b] : 0));
    if (hasA && hasB) {
      still = 0.5 * (x[b] - x[a]) * (rate[a] + rate[b]);
    }
    const gr = conv + still;
    if (gr <= 0) continue;
    const sl = still > 0 ? Math.min(still, gr) : 0, iw = 1 / (wa + wb);
    if (hasA) { g[a] += gr * wa * iw; slam[a] += sl * wa * iw; }
    if (hasB) { g[b] += gr * wb * iw; slam[b] += sl * wb * iw; }
    if (sub && hasA && hasB) {
      // Growth sits at the centre of the wetted part of the cell: with the waterline
      // inside, that is short of the midpoint, on the side of the wetter slice.
      const dx = x[b] - x[a], W = Math.max(wa, wb), part = Math.min((0.5 * (c0[a] + c1[a])) / (W * dx), 1);
      if (wa >= wb) off[a] += gr * wa * iw * Math.max(0.5 * part - wb * iw, 0) * dx * (1 + wb / wa);
      else off[b] -= gr * wb * iw * Math.max(0.5 * part - wa * iw, 0) * dx * (1 + wa / wb);
    }
  }
};

/** Hollow behind a hard edge: it opens when the velocity head beats the draft there.
 *  DESIGN CHOICE: half open at u / sqrt(g d) = 1.6, over 95% at 2.5. */
const hollow = (u, depth) => {
  const h = (u * u) / (2 * G * 1.3), h2 = h * h, d2 = depth * depth, q = h2 * h2;
  return q > 0 ? q / (q + d2 * d2) : 0;
};

/** Dry fraction and forces of the transom: the section at the end of the rounded edge, under
 *  the water plane at the lip, where the flow leaves. The draft that keeps the hollow shut is
 *  the mean over the wet part, weighted with the draft: zero at first contact, no jump. It is
 *  counted from the lower face, which is the deck of a board on its back. */
const transom = (hull) => {
  const { C, dc, ay, az, u, om, Pd, D21, tot } = hull, { hb, y, dy, zb, zt } = hull.tail;
  let dA = 0, dd = 0;
  for (let c = 0; c < C; c++) {
    const P = ramp1(dc[0] + ay[0] * y[c] + Math.max(az[0] * zb[c], az[0] * zt[c]), Math.max(Math.abs(ay[0]) * dy[c], 1e-6));
    dA += P * dy[c]; dd += P * P * dy[c];
  }
  tot[6] = dA / (2 * hb); tot[7] = dA > 0 ? dd / dA : 0;
  const dry = hollow(Math.max(u[0], 0), tot[7]);
  for (let c = 0; c < C; c++) {
    const Y = y[c], base = dc[0] + ay[0] * Y, db = base + az[0] * zb[c], dt = base + az[0] * zt[c], dd = db - dt;
    const sm = Math.max(Math.abs(ay[0]) * dy[c], 1e-6), Pb = ramp1(db, sm), Pt = ramp1(dt, sm), h = zt[c] - zb[c];
    if (Pb <= 0 && Pt <= 0) continue;
    const thin = Math.abs(dd) <= 1e-5;
    const wetH = h * (thin ? clamp(db / sm + 0.5, 0, 1) : (Pb - Pt) / dd);
    // DESIGN CHOICE: 0.4 of the wet height, between the centroids of a uniform pressure
    // (0.5) and of a triangle (1/3); 0.5 for a board on its edge.
    const part = (0.5 - 0.1 * Math.min(5 * Math.abs(az[0]), 1)) * wetH;
    const Z = az[0] < 0 ? zb[c] + part : zt[c] - part, vx = u[0] + om[1] * Z - om[2] * Y;
    let q = 0;                                                    // force per unit velocity
    if (vx > 0) q = (dry * RHO * G * dy[c] * h * (thin ? 0.5 * (Pb + Pt) : (ramp2(db, sm) - ramp2(dt, sm)) / dd)) / vx;
    else if (vx < 0) q = -0.5 * RHO * C_STERN * vx * dy[c] * wetH; // blunt face going backwards
    if (q > 0) { arm(1, 0, 0, 0, Y, Z); push(Pd, v6, -q * vx); rank1(D21, v6, q); }
  }
  return dry;
};

/** Growth by immersion, per width that gets wet, that acts on the columns getting wet instead of on
 *  the whole wetted width. A column of width s holds the share (pi/8) rho w s of the added mass
 *  (pi/8) rho w^2, so half of the growth is the new column and half the old ones. The new column
 *  must be paid for at its own speed: a board rolling flat meets the water ever faster. */
const share = (hull, f, k, m) =>
  (f.gain[k] > 0 && f.slam[k] > 0 ? Math.min((0.5 * f.slam[k]) / f.gain[k], (m * hull.wx[k]) / (f.width[k] * hull.dt)) : 0);

/** Pressure, damping and added mass of the bottom of slice k. */
const bottomLoads = (hull, k, Cf) => {
  const { N, C, x, wx, y, dy, gb, u, v, w, om, sig, mf, mb, ps, Pd, Le, D21, A21, pow, bot } = hull;
  const { chi, U, width } = bot, wk = width[k], WX = wx[k], iw = 1 / wk, X = x[k];
  const R = hull.rel[k], hR = hull.hs[k], M = u[k] >= 0 ? mf : mb, m = M[k], g = bot.g[k];
  // Convective change of normal velocity between slices: suction on convex rocker.
  const cA = k > 0 && width[k - 1] > 0 ? 0.25 * (u[k] + u[k - 1]) * Math.min(m, M[k - 1]) * R * iw : 0;
  const cF = k < N - 1 && width[k + 1] > 0 ? 0.25 * (u[k] + u[k + 1]) * Math.min(m, M[k + 1]) * R * iw : 0;
  const gk = g * iw * R, gs = bot.slam[k] * iw * R, kC = 0.5 * RHO * C_CROSS * WX * R;
  const off = g > 0 ? bot.off[k] / g : 0, gn = share(hull, bot, k, m) * R, gm = bot.gain[k] * iw;
  let pSum = 0, hold = 0, q0 = 0, qy = 0, qyy = 0;
  for (let c = k * C, e = c + C, i = 6 * c; c < e; c++, i += 6) {
    const s = chi[c] * dy[c];
    if (s <= 0 && ps[c] <= 0) continue;
    const Un = U[c], Up = Un > 0 ? Un : 0;
    // Growth acts `off` ahead of the slice, with the normal velocity found there. A face
    // flooded while it moves away drags the new water along: immersion counts both ways.
    const Ug = off !== 0 ? Un + off * (om[1] - gb[i + 1] * om[2]) : Un, gu = Ug > 0 ? gk : gs;
    const gc = gu * s + gn * (bot.up[c] - gm * s), fg = gc * Ug, f = fg + kC * s * Up * Up;
    if (f !== 0) {
      Pd[4] -= off * fg; Pd[5] += off * fg * gb[i + 1];
      const dN = gc + 2 * kC * Up * s;
      q0 += dN; qy += dN * y[c]; qyy += dN * y[c] * y[c];
      if (Up > 0) {
        const P = 0.5 * Math.max(f, 0) * Up;
        pow[0] += gs * s * Up;
        if (y[c] > 0) { pow[1] += P; pow[2] += P * X; } else { pow[3] += P; pow[4] += P * X; }
        if (k > 0.88 * N) pow[5] += P;
      }
      Pd[0] += f * gb[i]; Pd[1] += f * gb[i + 1]; Pd[2] += f * gb[i + 2];
      Pd[3] += f * gb[i + 3]; Pd[4] += f * gb[i + 4]; Pd[5] += f * gb[i + 5];
    }
    // Static support lost near a dry transom and the convective term may lend energy.
    // Gauge pressure cannot fall below atmospheric: the sheet separates.
    const st = RHO * G * ps[c] * dy[c] * WX;
    let l = -st * (1 - hR);
    if (cA !== 0) l += cA * s * (U[c - C] - Un);
    if (cF !== 0) l += cF * s * (Un - U[c + C]);
    const fp = f > 0 ? f : 0;
    if (l < -st - fp) l = -st - fp;
    Le[0] += l * gb[i]; Le[1] += l * gb[i + 1]; Le[2] += l * gb[i + 2];
    Le[3] += l * gb[i + 3]; Le[4] += l * gb[i + 4]; Le[5] += l * gb[i + 5];
    pSum += fp; hold += st + f + l;
    pow[6] += f + l;
  }
  const nx = bot.snx[k], ny = bot.sny[k], Y = bot.sy[k], Z = bot.sz[k];
  if (q0 > 0) pair(D21, q0, qy / q0, qyy / q0, nx, ny, 1, X, Z);
  const mA = m * WX * bot.start[k] * R;
  pair(A21, mA, Y, bot.syy[k], nx, ny, 1, X, Z, hull.Tu, turning(hull, k, mA, nx, ny, 1));
  // Waves radiated by unsteady heave and roll: acts on the closing rate of the surface,
  // which vanishes in steady motion. Two points carry the roll inertia of the wetted
  // width. It cannot pull harder than the pressure that is there.
  const bR = 0.5 * C_RADIATION * (1 - sig[k]) * RHO * Math.sqrt(G) * (0.5 * wk) * Math.sqrt(0.5 * wk) * WX;
  for (let e = -1; e <= 1; e += 2) {
    arm(-hull.ax[k], -hull.ay[k], -hull.az[k], X, Y + e * 0.2887 * wk, Z);
    const rate = normal(v6, 0, u[k], v[k], w[k], om[0], om[1], om[2]);
    push(Pd, v6, Math.max(bR * rate, -0.5 * Math.max(hold, 0))); rank1(D21, v6, bR);
  }
  // Friction with the mean bottom velocity left by Bernoulli.
  const vx = u[k] + om[1] * Z - om[2] * Y, vy = v[k] + om[2] * X - om[0] * Z;
  skin(hull, X, Y, Z, vx, vy, 0.5 * RHO * Cf * Math.sqrt(Math.max(vx * vx + vy * vy - (2 * pSum) / (RHO * wk * WX), 0)) * wk * WX);
};

/** Buoyancy starts a few millimetres before a slice counts as wet: near a dry tail it is lost there too. */
const firstTouch = (hull, k) => {
  const { C, wx, dy, gb, ps, hs, Le, pow } = hull, q = RHO * G * wx[k] * (1 - hs[k]);
  for (let c = k * C, e = c + C; c < e; c++) {
    if (ps[c] <= 0) continue;
    const l = -q * ps[c] * dy[c];
    for (let i = 0; i < 6; i++) Le[i] += l * gb[6 * c + i];
    pow[6] += l;
  }
};

/** Friction -cd (vx, vy) at a point; its damping written out, as most entries are zero. */
const skin = (hull, X, Y, Z, vx, vy, cd) => {
  const { Pd, D21: T, pow } = hull, fx = -cd * vx, fy = -cd * vy, cx = cd * X, cy = cd * Y, cz = cd * Z;
  Pd[0] += fx; Pd[1] += fy; Pd[3] -= Z * fy; Pd[4] += Z * fx; Pd[5] += X * fy - Y * fx;
  T[0] += cd; T[4] += cz; T[5] -= cy; T[6] += cd; T[8] -= cz; T[10] += cx;
  T[15] += cz * Z; T[17] -= cz * X; T[18] += cz * Z; T[19] -= cz * Y; T[20] += cx * X + cy * Y;
  pow[7] += cd * vx;
};

/** Deck awash: the same growth law pushing down. */
const deckLoads = (hull, k, Cf) => {
  const { N, C, x, wx, y, dy, gt, u, v, om, Pd, D21, A21, pow, deck } = hull;
  const wk = deck.width[k], WX = wx[k], iw = 1 / wk, X = x[k], gk = deck.g[k] * iw, gs = deck.slam[k] * iw, kC = 0.5 * RHO * C_CROSS * WX;
  const gn = share(hull, deck, k, deck.mass[k]), gm = deck.gain[k] * iw;
  let q0 = 0, qy = 0, qyy = 0;
  for (let c = k * C, e = c + C, i = 6 * c; c < e; c++, i += 6) {
    const s = deck.chi[c] * dy[c], Un = deck.U[c], Up = Un > 0 ? Un : 0, gu = Un > 0 ? gk : gs;
    if (s <= 0) continue;
    const gc = gu * s + gn * (deck.up[c] - gm * s), f = gc * Un + kC * Up * Up * s, dN = gc + 2 * kC * Up * s;
    if (f === 0) continue;
    q0 += dN; qy += dN * y[c]; qyy += dN * y[c] * y[c];
    pow[0] += gs * s * Up;
    if (k > 0.88 * N) pow[5] += 0.5 * f * Up;
    Pd[0] += f * gt[i]; Pd[1] += f * gt[i + 1]; Pd[2] += f * gt[i + 2];
    Pd[3] += f * gt[i + 3]; Pd[4] += f * gt[i + 4]; Pd[5] += f * gt[i + 5];
  }
  const nx = deck.snx[k], ny = deck.sny[k], Y = deck.sy[k], Z = deck.sz[k];
  if (q0 > 0) pair(D21, q0, qy / q0, qyy / q0, nx, ny, -1, X, Z);
  const mA = deck.mass[k] * WX * deck.start[k];
  pair(A21, mA, Y, deck.syy[k], nx, ny, -1, X, Z, hull.Tu, turning(hull, k, mA, nx, ny, -1));
  const vx = u[k] + om[1] * Z - om[2] * Y, vy = v[k] + om[2] * X - om[0] * Z;
  skin(hull, X, Y, Z, vx, vy, 0.5 * RHO * Cf * Math.sqrt(vx * vx + vy * vy) * wk * WX);
};

/** Water standing on the deck near a dry tail loses its static pressure with the bottom: both
 *  end at the same edge. A sunk tail is then supported less, but never pulled down. */
const deckStatic = (hull, k) => {
  const { C, x, wx, y, dy, zt, gt, rise, pt, hs, Le, pow } = hull, q = RHO * G * wx[k] * (1 - hs[k]);
  let fx = 0, fy = 0, fz = 0, mx = 0, my = 0, mz = 0;
  for (let c = k * C, e = c + C; c < e; c++) {
    if (pt[c] <= 0) continue;
    const l = q * pt[c] * dy[c], lx = -rise[c] * l, ly = -gt[6 * c + 1] * l;
    fx += lx; fy += ly; fz += l; mx += y[c] * l - zt[c] * ly; my += zt[c] * lx; mz -= y[c] * lx;
  }
  Le[0] += fx; Le[1] += fy; Le[2] += fz; Le[3] += mx; Le[4] += my - x[k] * fz; Le[5] += mz + x[k] * fy;
  pow[6] += fz;
};

/** Immersed rail walls of slice k: pressure on the side that moves into the water. The wall counts as
 *  parallel to the centreline: that a narrowing side looks aft is left out (hydro.md, Limits). */
const railLoads = (hull, k, Cf) => {
  const { C, x, wx, hb, zb, zt, u, v, w, om, Pd, Le, D21, A21, pow } = hull;
  const a0 = hull.ax[k], a1 = hull.ay[k], a2 = hull.az[k], X = x[k], WX = wx[k];
  let down = 0;
  for (let e = 0; e < 2; e++) {
    const c = (k + 1) * C - 2 + e, sg = e ? 1 : -1, Y = sg * hb[k], h = zt[c] - zb[c];
    const base = hull.dc[k] + a1 * Y, db = base + a2 * zb[c], dt = base + a2 * zt[c], dd = db - dt;
    if (h <= 0 || (db <= 0 && dt <= 0)) continue;
    const thin = Math.abs(dd) < 1e-6;
    const T = h * (thin ? smooth01(db / D_WET) : (D_WET * (smooth01Int(db / D_WET) - smooth01Int(dt / D_WET))) / dd);
    if (T <= 0) continue;
    down -= sg * T * WX;
    const Z = db > dt ? zb[c] + 0.5 * T : zt[c] - 0.5 * T;
    const vx = u[k] + om[1] * Z - om[2] * Y, vy = v[k] + om[2] * X - om[0] * Z, Us = sg * vy;
    // Immersion of the wall gathers added mass; the steady part is the measured C_SIDE.
    const rate = a0 * vx + a1 * vy + a2 * (w[k] + om[0] * Y - om[1] * X);
    const dT = thin ? 0 : (h * (smooth01(db / D_WET) - smooth01(dt / D_WET))) / dd;
    const gS = Math.max((Math.PI / 2) * RHO * T * dT * rate * WX, 0), cs = Us > 0 ? 0.5 * RHO * C_SIDE * Us * T * WX : 0;
    arm(0, -sg, 0, X, Y, Z);
    push(Pd, v6, (gS + cs) * Us);
    if (gS + cs > 0) rank1(D21, v6, gS + 2 * cs);
    // One face of a vertical wall of depth T under a free surface: half of (pi/2) rho T^2.
    const mA = (Math.PI / 4) * RHO * T * T * WX;
    rank1(A21, v6, mA); push(hull.Tu, v6, turning(hull, k, mA, 0, -sg, 0));
    // A hard chine runs dry at speed like the transom and loses its static pressure.
    const dry = hollow(u[k], Math.max(db, dt));
    if (dry > 0) push(Le, v6, -dry * RHO * G * WX * h * (thin ? Math.max(db, 0) : (ramp2(db, 1e-6) - ramp2(dt, 1e-6)) / dd));
    const cd = 0.5 * RHO * Cf * Math.abs(vx) * T * WX;
    arm(1, 0, 0, X, Y, Z); push(Pd, v6, -cd * vx); rank1(D21, v6, cd);
    pow[7] += cd * vx;
  }
  return down;
};

/**
 * Water force and moment about the board origin, board frame. `out` from hullOut().
 * out.F, out.M exclude added-mass inertia: the caller solves
 *   (M_body + A + dt D) dv = dt (F + other loads),  dv = change of the world velocity
 * expressed in board axes. Forces of water entry are means over the step `dt`: pass the
 * integrator's step, and an impact delivers the same impulse at any step size. The
 * default is short enough to be the instantaneous force.
 */
export const hullForces = (hull, body, sea, t, out, dt = 1e-6) => {
  const { N, L, x, u, v, w, om, beam, bot, deck, W, Pd, Le, Tu, A21, D21, tot, pow, tune, rel, hs } = hull;
  W.fill(0); Pd.fill(0); Tu.fill(0); Le.fill(0); A21.fill(0); D21.fill(0); pow.fill(0);
  hull.dt = dt;
  hull.vmax = Math.hypot(body.v[0], body.v[1], body.v[2]) + L * Math.hypot(body.w[0], body.w[1], body.w[2]) + 2;
  sampleSea(hull, body, sea, t);
  const any = wetSlices(hull);
  const area = tot[0], len = tot[1], vol = tot[3];
  let dry = 0, railT = 0, lend = 1, resid = 0;
  if (any) {
    track(hull);
    growth(hull, bot, hull.mf, hull.mb);
    growth(hull, deck, deck.mass, deck.mass);
    dry = transom(hull);
    const uM = area > 0 ? tot[2] / area : u[N >> 1];
    const Re = Math.max((Math.sqrt(uM * uM + v[N >> 1] * v[N >> 1]) * Math.max(len, 0.05)) / NU, 1e4);
    const lg = Math.log10(Re) - 2, Cf = 0.075 / (lg * lg);
    for (let k = 0; k < N; k++) {
      if (!hull.full[k]) continue;
      if (dry > 0) {
        // A slice deeper than the tail needs a hollow that deep. Without this a board floating
        // on its nose lost support near its lifted tail at the slightest headway.
        const part = hull.head[k] > tot[7] ? hollow(u[0], hull.head[k]) : dry;
        rel[k] = 1 - part * Math.exp((-tune.KD * x[k]) / beam[k]);
        hs[k] = 1 - part * Math.exp((-tune.KS * x[k]) / beam[k]);
      } else { rel[k] = 1; hs[k] = 1; }
      if (bot.width[k] > 0) bottomLoads(hull, k, Cf); else if (dry > 0 && hull.head[k] > 0) firstTouch(hull, k);
      if (deck.width[k] > 0) deckLoads(hull, k, Cf);
      if (dry > 0 && hull.wash[k] > 0) deckStatic(hull, k);
      railT += railLoads(hull, k, Cf);
    }
    // Residuary (wave) resistance of the displaced volume: a hump in the length
    // Froude number, fading by itself when the wetted length and volume shrink.
    if (vol > 1e-9 && len > 1e-6) {
      const Z = tot[5] / vol, vx = uM + om[1] * Z, fn = Math.abs(vx) / Math.sqrt(G * len);
      if (fn > 1e-3) {
        const a = Math.log(fn / tune.FW) / tune.SW, q = tune.CW * RHO * (vol / len) * Math.exp(-a * a) * Math.abs(vx);
        arm(1, 0, 0, tot[4] / vol, 0, Z); push(Pd, v6, -q * vx); rank1(D21, v6, 2 * q);
        resid = q * vx;
      }
    }
    // Still water has no energy to give: what the lending terms put into the board may
    // not exceed what the others take out, in the frame of the water amidships.
    const i = N >> 1;
    const pl = -normal(Le, 0, u[i], v[i], w[i], om[0], om[1], om[2]);
    const pd = normal(Pd, 0, u[i], v[i], w[i], om[0], om[1], om[2]);
    if (pl > 0 && pl > pd) lend = pd > 0 ? pd / pl : 0;
    pow[8] = -normal(Tu, 0, u[i], v[i], w[i], om[0], om[1], om[2]);
    for (let q = 0; q < 6; q++) W[q] += Pd[q] + Tu[q] + lend * Le[q];
  }

  const F = out.F, M = out.M, info = out.info;
  F[0] = W[0]; F[1] = W[1]; F[2] = W[2]; M[0] = W[3]; M[1] = W[4]; M[2] = W[5];
  unpack(out.A, A21); unpack(out.D, D21);
  report(hull, body, info, dry, railT, lend, resid);
  return out;
};

const world = [0, 0, 0];
const report = (hull, body, info, dry, railT, lend, resid) => {
  const { N, L, W, tot, pow, bot } = hull;
  info.wettedLength = tot[1]; info.wettedArea = tot[0]; info.draftTail = tot[6]; info.transomDry = dry;
  info.dynLift = pow[6]; info.buoyancy = RHO * G * tot[3]; info.volume = tot[3]; info.slam = pow[0];
  info.frictionDrag = pow[7]; info.residuaryDrag = resid; info.lendLimit = lend;
  info.storedPower = pow[8];
  info.xCp = Math.abs(W[2]) > 1 ? clamp(-W[4] / W[2], -L, 2 * L) : 0;
  info.railDown = railT / L;
  info.noseSubmergence = hull.dc[N - 1] + hull.az[N - 1] * hull.zHigh[N - 1];
  // Horizontal force split along the course; at rest along the heading.
  qrot(world, body.q, X_AXIS);
  let ex = world[0], ey = world[1];
  const v = body.v, vh = Math.hypot(v[0], v[1]);
  if (vh > 0.05) { ex = v[0]; ey = v[1]; }
  const n = 1 / (Math.hypot(ex, ey) || 1);
  qrot(world, body.q, W);
  info.drag = -(world[0] * ex + world[1] * ey) * n;
  info.sideForce = (world[1] * ex - world[0] * ey) * n;
  // Planing is a label, not a switch: more than half of the support is dynamic.
  info.planing = hull.u[0] > 0 && pow[6] > 0.5 * Math.max(pow[6] + info.buoyancy, 1);
  spray(info.sprayPoints[0], hull, pow[1], pow[2]);
  spray(info.sprayPoints[1], hull, pow[3], pow[4]);
  info.sprayPoints[2].x = L; info.sprayPoints[2].y = 0; info.sprayPoints[2].strength = pow[5];
};
const X_AXIS = [1, 0, 0];
/** Jet at the rail: strength is the power left in the water (W), at its centre along x. */
const spray = (o, hull, power, px) => {
  o.strength = power;
  if (power <= 0) return;
  o.x = px / power;
  let k = 0;
  while (k < hull.N - 1 && hull.x[k] < o.x) k++;
  o.y = o.side * hull.hb[k];
};
