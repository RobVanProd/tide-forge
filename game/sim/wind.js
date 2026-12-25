// Wind: a frozen random gust field carried downwind at the mean speed.
//
// Longitudinal gusts follow the Froya spectrum as published, split into four
// frequency bands, each on its own periodic tile (inverse FFT, quadratic
// B-spline lookup as in sea.js). A fixed point sees S(f); a sailor who moves
// sees the same field Doppler shifted; the renderer draws the same arrays.
// The tiles are rotated against the wind by a golden-section slope, so the line
// a fixed point traces through a tile takes many passes to come near itself.
//
// Limits: frequencies above F_TOP are not represented; the pattern does not
// evolve while it travels; the whole sail height sees one coherent gust; there
// is no wind shadow and no interaction with waves.
import { TAU, clamp, rng } from './math.js';
import { synth2 } from './fft.js';

const N = 256, BANDS = 4, MODES = N / 3; // three samples per shortest wavelength
const F_LOW = 1 / 2400;                  // Hz, lower limit of the published spectrum

// DESIGN CHOICES, no source in CALIBRATION.md.
const F_TOP = 1;                         // Hz, highest gust frequency represented
const LATERAL_DECAY = 8;                 // coherence across the wind exp(-C f dy / U), before the lattice cut
const BAND_TOP = 0.45;                   // band edge as a share of the lattice disc: leaves room for crosswind detail
const LATERAL_RATIO = 0.75;              // std of crosswind over downwind gusts
const FLOOR = 0.05;                      // the wind never drops below this share of the mean
const Z_LOW = 0.2;                       // m; the power law is held constant below

const Z_STEPS = 26, LN_STEP = Math.log(10 / Z_LOW) / 20, Z_HIGH = Z_LOW * Math.exp(Z_STEPS * LN_STEP);

/** Froya density at height z for a 1 h mean U at 10 m, m^2/s^2/Hz. */
export function froya(f, U, z = 10) {
  const n = 0.468, x = 172 * f * Math.pow(z / 10, 2 / 3) * Math.pow(U / 10, -0.75);
  return (320 * (U / 10) ** 2 * Math.pow(z / 10, 0.45)) / Math.pow(1 + Math.pow(x, n), 5 / (3 * n));
}
export function froyaVariance(U, z, f0, f1, n = 200) {
  const h = Math.log(f1 / f0) / n;
  let s = 0;
  for (let i = 0; i < n; i++) { const f = f0 * Math.exp((i + 0.5) * h); s += froya(f, U, z) * f * h; }
  return s;
}

const V = new Float64Array(2);

export class Wind {
  constructor({ seed = 1, U10 = 9, dirTo = 0, gustiness = 1 } = {}) {
    this.U10 = U10; this.dirTo = dirTo; this.gustiness = gustiness; this.seed = seed;
    this.cx = Math.cos(dirTo); this.cy = Math.sin(dirTo);
    this.pulses = [];
    const step = Math.pow(F_TOP / F_LOW, 1 / BANDS), uniform = rng(seed ^ 0x5bd1e995), U = Math.max(U10, 0.5);
    this.data = new Float32Array(N * N * 4);    // downwind gust / U10 per band, for CPU and GPU
    this.cross = new Float32Array(N * N * 4);   // crosswind gust / U10 per band
    this.bands = [];
    for (let b = 0; b < BANDS; b++) {
      const f0 = F_LOW * Math.pow(step, b), f1 = f0 * step;
      const dx = (BAND_TOP * U) / (3 * f1);
      const slope = Math.atan(0.381966) * (b & 1 ? -1 : 1), rot = dirTo + slope;
      const B = { f0, f1, dx, slope, c: Math.cos(rot) / dx, s: Math.sin(rot) / dx };
      this.bands.push(B);
      this._fill(B, b, U, uniform);
    }
    // Height gain per band from the published dependence on z.
    this.gains = [];
    for (let i = 0; i <= Z_STEPS; i++) { // 10 m falls on a node
      const z = Z_LOW * Math.exp(i * LN_STEP);
      this.gains.push(this.bands.map((B) => Math.sqrt(froyaVariance(U, z, B.f0, B.f1, 40) / froyaVariance(U, 10, B.f0, B.f1, 40))));
    }
    this.sigma = Math.sqrt(froyaVariance(U, 10, F_LOW, F_TOP)) / U; // turbulence intensity at 10 m
    this.gpu = { N, data: this.data, bands: this.bands, sigma: this.sigma, state: (t, ox, oy, out) => this._gpuState(t, ox, oy, out) };
  }

  _fill(B, b, U, uniform) {
    const dk = TAU / (N * B.dx), R = Math.ceil(MODES) + 1, SUB = 4, disc = MODES * dk;
    const re = new Float64Array(N * N), im = new Float64Array(N * N), cr = Math.cos(B.slope), sr = Math.sin(B.slope);
    const F = 400, lnF = Math.log(B.f1 / B.f0) / F, S = Float64Array.from({ length: F + 1 }, (_, i) => froya(B.f0 * Math.exp(i * lnF), U));
    const energy = (i, j) => {
      let e = 0;
      for (let q = 0; q < SUB; q++) for (let p = 0; p < SUB; p++) {
        const x = (i + (p + 0.5) / SUB - 0.5) * dk, y = (j + (q + 0.5) / SUB - 0.5) * dk;
        const k1 = Math.abs(x * cr - y * sr), k2 = x * sr + y * cr, f = (k1 * U) / TAU;
        if (f < B.f0 || f >= B.f1) continue;
        // Exponential coherence in dy is a Lorentzian in k2; cut at the lattice
        // disc and rescaled there, so S(f) is exact at every frequency.
        const w = (LATERAL_DECAY * k1) / TAU, edge = Math.sqrt(disc * disc - k1 * k1);
        if (Math.abs(k2) > edge) continue;
        e += (0.5 * S[Math.round(Math.log(f / B.f0) / lnF)]) / (TAU * U) * w / (w * w + k2 * k2) / (2 * Math.atan(edge / w));
      }
      return (e * dk * dk) / (SUB * SUB);
    };
    const gain = (m) => { const p = (Math.PI * m) / N; return m ? Math.pow(p / Math.sin(p), 3) : 1; };
    for (let j = 0; j <= R; j++) for (let i = -R; i <= R; i++) {
      if (j === 0 && i <= 0) continue;
      const e = 2 * energy(i, j); // k and -k are the same real wave
      if (e <= 0) continue;
      const a = 0.5 * Math.sqrt(2 * e) * gain(i) * gain(j), p = TAU * uniform(), q = TAU * uniform();
      const ur = a * Math.cos(p), ui = a * Math.sin(p), vr = LATERAL_RATIO * a * Math.cos(q), vi = LATERAL_RATIO * a * Math.sin(q);
      const at = j * N + ((i + N) % N), neg = ((N - j) % N) * N + ((N - i) % N);
      re[at] = ur - vi; im[at] = ui + vr;       // U + i V, both real in space
      re[neg] = ur + vi; im[neg] = -ui + vr;
    }
    synth2(N, re, im);
    for (let i = 0; i < N * N; i++) { this.data[4 * i + b] = re[i]; this.cross[4 * i + b] = im[i]; }
  }

  /** Uniform gust: the mean is multiplied by `factor` after a raised-cosine rise,
   *  held, and released over the same time. */
  addPulse({ t0, rise = 1, hold = 2, factor = 1.5 }) { this.pulses.push({ t0, rise: Math.max(rise, 1e-3), hold, factor }); }
  _pulse(t) {
    let m = 1;
    for (let i = 0; i < this.pulses.length; i++) {
      const p = this.pulses[i], a = t - p.t0, b = p.t0 + 2 * p.rise + p.hold - t;
      const u = clamp(Math.min(a, b) / p.rise, 0, 1);
      m *= 1 + (p.factor - 1) * 0.5 * (1 - Math.cos(Math.PI * u));
    }
    return m;
  }

  /** Band sums at a point: V = downwind and crosswind gust over U10. */
  _field(x, y, t, g, cross) {
    const X = x - this.U10 * t * this.cx, Y = y - this.U10 * t * this.cy, D = this.data, E = this.cross, mask = N - 1;
    let a = 0, c = 0;
    for (let b = 0; b < BANDS; b++) {
      const B = this.bands[b], u = X * B.c + Y * B.s, v = Y * B.c - X * B.s;
      const iu = Math.floor(u + 0.5), iv = Math.floor(v + 0.5), p = u - iu, q = v - iv;
      const x0 = 0.5 * (0.5 - p) * (0.5 - p), x1 = 0.75 - p * p, x2 = 0.5 * (0.5 + p) * (0.5 + p);
      const mu = ((iu % N) + N) % N, mv = ((iv % N) + N) % N;
      const c0 = ((mu - 1) & mask) * 4 + b, c1 = mu * 4 + b, c2 = ((mu + 1) & mask) * 4 + b;
      let s = 0, r = 0;
      for (let j = -1; j <= 1; j++) {
        const o = ((mv + j) & mask) * N * 4, w = j === 0 ? 0.75 - q * q : 0.5 * (0.5 + j * q) * (0.5 + j * q);
        s += w * (x0 * D[o + c0] + x1 * D[o + c1] + x2 * D[o + c2]);
        if (cross) r += w * (x0 * E[o + c0] + x1 * E[o + c1] + x2 * E[o + c2]);
      }
      const k = g ? g[b] : 1;
      a += k * s; c += k * r;
    }
    V[0] = this.gustiness * a; V[1] = this.gustiness * c;
  }

  /** Air velocity at (x, y, z), z above still water. */
  at(x, y, z, t, out) {
    const h = clamp(z, Z_LOW, Z_HIGH), l = Math.log(h / Z_LOW) / LN_STEP, i = Math.min(Math.floor(l), Z_STEPS - 1), f = l - i;
    const lo = this.gains[i], hi = this.gains[i + 1];
    for (let b = 0; b < BANDS; b++) G[b] = lo[b] + (hi[b] - lo[b]) * f;
    this._field(x, y, t, G, true);
    const mean = Math.pow(h / 10, 1 / 7), m = this.U10 * (this.pulses.length ? this._pulse(t) : 1);
    const u = m * Math.max(mean + V[0], FLOOR * mean), v = m * V[1];
    out[0] = u * this.cx - v * this.cy; out[1] = u * this.cy + v * this.cx; out[2] = 0;
    return out;
  }

  /** Local over mean wind speed at 10 m, downwind component. */
  gust(x, y, t) {
    this._field(x, y, t, null, false);
    return Math.max(1 + V[0], FLOOR) * (this.pulses.length ? this._pulse(t) : 1);
  }

  _gpuState(t, ox, oy, out = {}) {
    const X = ox - this.U10 * t * this.cx, Y = oy - this.U10 * t * this.cy, wrap = (v) => v - N * Math.floor(v / N);
    out.axes = this.bands.flatMap((B) => [B.c, B.s]);
    out.origin = this.bands.flatMap((B) => [wrap(X * B.c + Y * B.s), wrap(Y * B.c - X * B.s)]);
    out.gustiness = this.gustiness; out.pulse = this._pulse(t);
    return out;
  }
}
const G = new Float64Array(BANDS);
