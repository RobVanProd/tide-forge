// Shared double-precision math for the simulation. No DOM, no allocation in hot
// paths: every vector routine writes into a caller-supplied `out` array.
//
// World frame: right-handed, x east, y north, z up, metres (same up axis as the
// native Tide Forge scene format). Board frame: x forward, y to port, z up,
// which is also the frame used by Gourlay & Martellotta (2011).
// Quaternions are [w, x, y, z] and rotate board vectors into the world.

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;
export const KNOT = 1852 / 3600; // m/s

export const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
/** Wrap an angle to (-pi, pi]. */
export const wrapPi = (a) => {
  let r = a % TAU;
  if (r <= -Math.PI) r += TAU;
  else if (r > Math.PI) r -= TAU;
  return r;
};

export const v3 = (x = 0, y = 0, z = 0) => [x, y, z];
export const set = (o, x, y, z) => { o[0] = x; o[1] = y; o[2] = z; return o; };
export const copy = (o, a) => { o[0] = a[0]; o[1] = a[1]; o[2] = a[2]; return o; };
export const add = (o, a, b) => { o[0] = a[0] + b[0]; o[1] = a[1] + b[1]; o[2] = a[2] + b[2]; return o; };
export const sub = (o, a, b) => { o[0] = a[0] - b[0]; o[1] = a[1] - b[1]; o[2] = a[2] - b[2]; return o; };
export const scale = (o, a, s) => { o[0] = a[0] * s; o[1] = a[1] * s; o[2] = a[2] * s; return o; };
/** out += a * s */
export const addScaled = (o, a, s) => { o[0] += a[0] * s; o[1] += a[1] * s; o[2] += a[2] * s; return o; };
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const len = (a) => Math.hypot(a[0], a[1], a[2]);
export const cross = (o, a, b) => {
  const x = a[1] * b[2] - a[2] * b[1];
  const y = a[2] * b[0] - a[0] * b[2];
  const z = a[0] * b[1] - a[1] * b[0];
  o[0] = x; o[1] = y; o[2] = z;
  return o;
};
/** Normalise in place semantics; a zero vector is returned unchanged. */
export const norm = (o, a) => {
  const l = Math.hypot(a[0], a[1], a[2]);
  const s = l > 1e-12 ? 1 / l : 1;
  o[0] = a[0] * s; o[1] = a[1] * s; o[2] = a[2] * s;
  return o;
};

export const quat = () => [1, 0, 0, 0];
export const qset = (o, w, x, y, z) => { o[0] = w; o[1] = x; o[2] = y; o[3] = z; return o; };
export const qnorm = (q) => {
  const s = 1 / Math.hypot(q[0], q[1], q[2], q[3]);
  q[0] *= s; q[1] *= s; q[2] *= s; q[3] *= s;
  return q;
};
export const qmul = (o, a, b) => {
  const w = a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3];
  const x = a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2];
  const y = a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1];
  const z = a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0];
  o[0] = w; o[1] = x; o[2] = y; o[3] = z;
  return o;
};
export const qaxis = (o, ax, ay, az, angle) => {
  const h = angle / 2, s = Math.sin(h);
  o[0] = Math.cos(h); o[1] = ax * s; o[2] = ay * s; o[3] = az * s;
  return o;
};
/** Rotate board vector v into the world. */
export const qrot = (o, q, v) => {
  const [w, x, y, z] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  const vx = v[0], vy = v[1], vz = v[2];
  o[0] = vx + w * tx + y * tz - z * ty;
  o[1] = vy + w * ty + z * tx - x * tz;
  o[2] = vz + w * tz + x * ty - y * tx;
  return o;
};
/** Rotate world vector v into the board frame. */
export const qrotInv = (o, q, v) => {
  const w = q[0], x = -q[1], y = -q[2], z = -q[3];
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  const vx = v[0], vy = v[1], vz = v[2];
  o[0] = vx + w * tx + y * tz - z * ty;
  o[1] = vy + w * ty + z * tx - x * tz;
  o[2] = vz + w * tz + x * ty - y * tx;
  return o;
};
/** Integrate q by a world-frame angular velocity over dt (exponential map). */
export const qintegrate = (q, w, dt) => {
  const a = Math.hypot(w[0], w[1], w[2]);
  const half = 0.5 * a * dt;
  const s = a > 1e-9 ? Math.sin(half) / a : 0.5 * dt;
  const d = [Math.cos(half), w[0] * s, w[1] * s, w[2] * s];
  qmul(q, d, q);
  return qnorm(q);
};
/** Euler angles of a board attitude in radians.
 *  yaw: heading of the bow, counter-clockwise from world +x.
 *  trim: bow-up positive. heel: starboard rail down positive (roll about +x). */
export const attitude = (q, out = {}) => {
  const [w, x, y, z] = q;
  const fx = 1 - 2 * (y * y + z * z), fy = 2 * (x * y + w * z), fz = 2 * (x * z - w * y);
  const lz = 2 * (y * z + w * x), uz = 1 - 2 * (x * x + y * y);
  out.yaw = Math.atan2(fy, fx);
  out.trim = Math.asin(clamp(fz, -1, 1));
  out.heel = Math.atan2(lz, uz);
  return out;
};
/** Inverse of `attitude`. */
export const fromAttitude = (o, yaw, trim, heel) => {
  const a = qaxis([0, 0, 0, 0], 0, 0, 1, yaw);
  const b = qaxis([0, 0, 0, 0], 0, 1, 0, -trim);
  const c = qaxis([0, 0, 0, 0], 1, 0, 0, heel);
  qmul(o, a, b);
  return qmul(o, o, c);
};

/** Solve the symmetric positive-definite 3x3 system A x = b. A is row-major [9]. */
export const solve3 = (o, A, b) => {
  const [a, c, d, , e, f, , , g] = A;
  const m00 = e * g - f * f, m01 = d * f - c * g, m02 = c * f - d * e;
  const det = a * m00 + c * m01 + d * m02;
  const s = 1 / det;
  const m11 = a * g - d * d, m12 = c * d - a * f, m22 = a * e - c * c;
  const x = (m00 * b[0] + m01 * b[1] + m02 * b[2]) * s;
  const y = (m01 * b[0] + m11 * b[1] + m12 * b[2]) * s;
  const z = (m02 * b[0] + m12 * b[1] + m22 * b[2]) * s;
  o[0] = x; o[1] = y; o[2] = z;
  return o;
};

/** Deterministic generator (mulberry32). The simulation never uses Math.random. */
export const rng = (seed) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
/** Standard normal deviates from a uniform generator. */
export const gaussian = (uniform) => {
  let spare = null;
  return () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    const r = Math.sqrt(-2 * Math.log(1 - uniform())), a = TAU * uniform();
    spare = r * Math.sin(a);
    return r * Math.cos(a);
  };
};

/** Piecewise-linear table lookup; xs ascending; clamps outside the table. */
export const interp = (xs, ys, x) => {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] <= x) lo = m; else hi = m; }
  return ys[lo] + ((ys[hi] - ys[lo]) * (x - xs[lo])) / (xs[hi] - xs[lo]);
};
