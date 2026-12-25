// The one water surface. Everything that floats, flies or is drawn uses it.
//
//   p = p0 + att(p0) D(p0, t)                       p0 = undisplaced label
//   z = att h(p0, t) + att^2 z0 + eta_swell(p, t)
//
// h, D: two periodic tiles made by inverse FFT on a 1/30 s grid, linear in time
// between frames and a uniform quadratic B-spline in space. The B-spline (3x3
// taps, contract said bilinear) makes the slope continuous, so the hull does not
// feel facets; its smoothing is divided out in the spectrum.
// eta_swell: a sum of refracted components gives a local envelope and phase; a
// table over (s, height) turns them into a shoaled, steepened, broken wave.
//
// Velocity: the horizontal part is the linear orbital velocity at the surface
// (finite-depth factor included) plus the roller of a broken wave; the vertical
// part is w = dz/dt + u.grad z, both terms differentiated from the formula above.
// A point carried by u therefore stays on the drawn surface by construction.
//
// Limits: a height field cannot overturn, so a plunging lip is a steep front
// with white water on it. The wind sea has one dispersion depth per venue; only
// its amplitude follows local depth and fetch. Wind sea and swell do not modulate
// each other, and there is no set-up, run-up, diffraction or current.
import { TAU, clamp, rng, wrapPi } from './math.js';
import { plan, fftLine, fftColumns } from './fft.js';
import {
  G, wavenumber, frequency, groupVelocity, fetchLimited, jonswap, bandIntegral, tmaFactor, spreading,
  coxMunk, whitecapCover, breakerHeight, waveShape, normalQuantileUpper,
} from './spectrum.js';
import { venues, openWater } from './venue.js';

export const N = 128;               // tile resolution
export const FRAME_RATE = 30;       // wind-sea frames per second
export const MAX_SWELL = 16;
const KMAX = N / 3;                 // highest mode: three samples per wavelength
const SLOTS = 4;                    // frame ring: previous, current, next, in work
const DEPTH_FLOOR = 0.1;            // m; keeps k finite at the waterline
const GRAZING = 0.01;               // least cos^2 of incidence, for basins deeper than the offshore boundary

// DESIGN CHOICES, no source in CALIBRATION.md.
export const SWELL_BANDWIDTH = 0.06;  // std of frequency / peak: sets of 5-8 waves
const FOLD_MARGIN = 6.5;              // chop is limited so that J > 0 out to this many standard deviations
const FOAM_ACTIVE = 0.13;             // share of whitecap cover drawn as active crest; foam left behind with a 3 s
                                      // decay then covers 1.0-1.3 times the published W% (measured, 9-20 m/s)
const FOAM_SOFT = 0.06;               // half width in J of the foam ramp
const FRONT_R = 0.92, FRONT_PHI = -0.3; // Abreu shape of a wave at the point of breaking
const FRONT_START = 0.75;             // share of the breaker height where a wave starts to pitch forward
const ONSET_LENGTH = 1.5;             // breaking grows over this many depths after onset

// ---------------------------------------------------------------- wind sea

class WindSea {
  constructor({ U10, dirTo, fetch }, depth, uniform) {
    const { wp, Hs } = fetchLimited(Math.max(U10, 0.5), fetch);
    this.Hs = Hs; this.wp = wp; this.depth = depth; this.dirTo = dirTo;
    const m0 = bandIntegral((w) => jonswap(w, wp, Hs), wp), norm = (Hs * Hs) / 16 / m0;
    const kp = wavenumber(wp, depth), lp = TAU / kp;
    // DESIGN CHOICE: the long tile holds 30 peak wavelengths, so its band ends at
    // 1.4 kp and both tiles carry visible waves: the sum repeats only where both do.
    const L1 = clamp(30.3 * lp, 83, 331), L2 = clamp(L1 / 7.31, 29.7, 45.3);
    const split = (TAU * KMAX) / L1, top = (TAU * KMAX) / L2;
    this.split = split; this.top = top;
    this.tiles = [this._tile(L1, dirTo + 0.31, 0, split), this._tile(L2, dirTo - 0.83, split, top)];
    let slopeA = 0, slopeC = 0, div = 0, lift = 0, m0r = 0;
    for (const T of this.tiles) {
      this._modes(T, uniform, (k, th) => {
        const w = frequency(k, depth);
        return norm * jonswap(w, wp, Hs) * groupVelocity(w, k, depth) * spreading(wrapPi(th - dirTo), w / wp) / k;
      });
      slopeA += T.slopeA; slopeC += T.slopeC; div += T.div; lift += T.lift; m0r += T.m0;
    }
    this.resolvedHs = 4 * Math.sqrt(m0r);
    this.resolvedSlopeVar = { along: slopeA, cross: slopeC };
    this.chop = Math.min(1, 0.95 / (FOLD_MARGIN * Math.sqrt(div)));
    this.sigmaJ = this.chop * Math.sqrt(div);
    this.lift = this.chop * lift;
    for (const T of this.tiles) for (let i = 0; i < T.count; i++) { T.kx[i] *= this.chop; T.ky[i] *= this.chop; }
    this.order = plan(N).order;
    this.work = Array.from({ length: 3 }, () => [new Float64Array(N * N), new Float64Array(N * N)]);
    this.frames = Array.from({ length: SLOTS }, () => ({ index: NaN, data: new Float32Array(2 * N * N * 4) }));
    this.pending = { index: NaN, step: 0 };
  }

  /** Band lo..hi of the plane on a tile of size L whose x axis points along `rot`. */
  _tile(L, rot, lo, hi) {
    return { L, dx: L / N, c: Math.cos(rot) * N / L, s: Math.sin(rot) * N / L, rot, lo, hi };
  }

  /** Draw amplitudes. Magnitudes are deterministic and phases random, so the
   *  tile variance equals the target instead of scattering around it. */
  _modes(T, uniform, density) {
    const dk = TAU / T.L, R = Math.ceil(KMAX) + 1, SUB = 4, list = [], waves = new Map();
    const energy = (i, j) => {
      let e = 0;
      for (let b = 0; b < SUB; b++) for (let a = 0; a < SUB; a++) {
        const x = (i + (a + 0.5) / SUB - 0.5) * dk, y = (j + (b + 0.5) / SUB - 0.5) * dk, k = Math.hypot(x, y);
        if (k >= T.lo && k < T.hi && k > 0.25 * dk) e += density(k, Math.atan2(y, x) + T.rot);
      }
      return (e * dk * dk) / (SUB * SUB);
    };
    // Undo the B-spline's sinc^3 along each tile axis.
    const gain = (m) => { const p = (Math.PI * m) / N; return m ? Math.pow(p / Math.sin(p), 3) : 1; };
    const c = Math.cos(T.rot), s = Math.sin(T.rot), cd = Math.cos(this.dirTo), sd = Math.sin(this.dirTo);
    T.m0 = T.slopeA = T.slopeC = T.div = T.lift = 0;
    for (let j = 0; j <= R; j++) for (let i = -R; i <= R; i++) {
      if (j === 0 && i <= 0) continue;
      const e1 = energy(i, j), e2 = energy(-i, -j);
      if (e1 + e2 <= 0) continue;
      const m = i * i + j * j, k = dk * Math.sqrt(m), g = gain(i) * gain(j);
      const coth = 1 / Math.tanh(k * this.depth);
      const x = (i * c - j * s) * dk / k, y = (i * s + j * c) * dk / k, along = x * cd + y * sd;
      const a1 = g * Math.sqrt(2 * e1), a2 = g * Math.sqrt(2 * e2), p1 = TAU * uniform(), p2 = TAU * uniform();
      if (!waves.has(m)) waves.set(m, { at: waves.size, w: frequency(k, this.depth) });
      list.push({
        pos: ((j + N) % N) * N + ((i + N) % N), neg: ((N - j) % N) * N + ((N - i) % N), w: waves.get(m).at,
        r1: a1 * Math.cos(p1), i1: a1 * Math.sin(p1), r2: a2 * Math.cos(p2), i2: a2 * Math.sin(p2), x: x * coth, y: y * coth,
      });
      const e = e1 + e2;
      T.m0 += e; T.div += e * k * k * coth * coth; T.lift += e * k * coth;
      T.slopeA += e * k * k * along * along; T.slopeC += e * k * k * (1 - along * along);
    }
    T.count = list.length;
    T.pos = Int32Array.from(list, (q) => q.pos); T.neg = Int32Array.from(list, (q) => q.neg);
    T.wave = Int32Array.from(list, (q) => q.w);
    T.amp = new Float64Array(4 * list.length);
    list.forEach((q, i) => T.amp.set([q.r1, q.i1, q.r2, q.i2], 4 * i));
    T.kx = Float64Array.from(list, (q) => q.x); T.ky = Float64Array.from(list, (q) => q.y);
    T.omega = Float64Array.from([...waves.values()], (q) => q.w);
    T.cos = new Float64Array(T.omega.length); T.sin = new Float64Array(T.omega.length);
  }

  // One frame is six slices of similar cost, so it can be spread over the
  // display frames before it is needed. Two real fields share each transform:
  // (h1, h2), (Dx1, Dy1), (Dx2, Dy2).
  _slice(index, step, data) {
    const W = this.work;
    if (step < 2) {
      const T = this.tiles[step], t = index / FRAME_RATE, { cos, sin, omega, amp, pos, neg, wave, kx, ky, count } = T;
      const [hr, hi] = W[0], [dr, di] = W[1 + step];
      if (step === 0) { hr.fill(0); hi.fill(0); }
      dr.fill(0); di.fill(0);
      for (let i = 0; i < omega.length; i++) { const a = (omega[i] * t) % TAU; cos[i] = Math.cos(a); sin[i] = Math.sin(a); }
      for (let n = 0, q = 0; n < count; n++, q += 4) {
        const c = cos[wave[n]], s = sin[wave[n]], a = amp[q], b = amp[q + 1], e = amp[q + 2], f = amp[q + 3];
        // H(k) = (c1 e^-iwt + conj(c2 e^-iwt)) / 2, H(-k) = conj H(k)
        const x = 0.5 * (a * c + b * s + e * c + f * s), y = 0.5 * (b * c - a * s - f * c + e * s);
        const p = pos[n], m = neg[n], u = kx[n], v = ky[n];
        if (step === 0) { hr[p] += x; hi[p] += y; hr[m] += x; hi[m] -= y; }
        else { hr[p] -= y; hi[p] += x; hr[m] += y; hi[m] += x; }
        // D = i (kx, ky) H packed as Dx + i Dy = (i kx - ky) H; odd in k
        dr[p] = -v * x - u * y; di[p] = u * x - v * y;
        dr[m] = v * x - u * y; di[m] = -u * x - v * y;
      }
    } else if (step < 5) {
      const [re, im] = W[step - 2], P = plan(N), edge = Math.ceil(KMAX) + 2;
      fftColumns(P, re, im, 0, edge); fftColumns(P, re, im, N - edge + 1, N);
      for (let r = 0; r < N; r++) fftLine(P, re, im, r * N);
    } else {
      const o = this.order, h1 = W[0][0], h2 = W[0][1], x1 = W[1][0], y1 = W[1][1], x2 = W[2][0], y2 = W[2][1];
      for (let r = 0, q = 0, q2 = N * N * 4; r < N; r++) {
        const row = o[r] * N;
        for (let c = 0; c < N; c++, q += 4, q2 += 4) {
          const f = row + o[c];
          data[q] = h1[f]; data[q + 1] = x1[f]; data[q + 2] = y1[f];
          data[q2] = h2[f]; data[q2 + 1] = x2[f]; data[q2 + 2] = y2[f];
        }
      }
    }
  }

  /** Bring frame `index` to at least `upto` of its six slices. */
  _build(index, upto) {
    const P = this.pending, F = this.frames[index & (SLOTS - 1)];
    if (F.index === index) return F;
    if (P.index !== index) { P.index = index; P.step = 0; F.index = NaN; }
    while (P.step < upto) this._slice(index, P.step++, F.data);
    if (P.step === 6) { F.index = index; P.index = NaN; }
    return F;
  }
  frame(index) { return this._build(index, 6); }
}

// ------------------------------------------------------------------- swell

class Swell {
  constructor({ Hs, Tp, dirTo, spreadDeg = 8 }, venue, uniform) {
    const M = MAX_SWELL, d0 = venue.depthAt(venue.s0Range[0]);
    this.Hs = Hs; this.Tp = Tp; this.M = M; this.w = TAU / Tp;
    const amp = (Hs / 4) * Math.sqrt(2 / M);
    // Stratified normal deviates: every draw has the intended bandwidth and spread.
    const strat = () => {
      const q = Array.from({ length: M }, (_, i) => normalOf((i + 0.15 + 0.7 * uniform()) / M));
      const mean = q.reduce((a, b) => a + b) / M, sd = Math.sqrt(q.reduce((a, b) => a + (b - mean) ** 2, 0) / M);
      return q.map((v) => (v - mean) / sd);
    };
    const f = strat(), g = strat();
    for (let i = M - 1; i > 0; i--) { const j = Math.floor(uniform() * (i + 1)); [g[i], g[j]] = [g[j], g[i]]; }
    // The angle is taken at the venue's offshore depth. It must point shoreward:
    // 75 degrees is as oblique as one-way refraction can represent.
    const lim = (75 * Math.PI) / 180, rel = (a) => clamp(Math.atan2(Math.sin(a), Math.cos(a)), -lim, lim);
    this.rel = rel(dirTo - venue.shoreDir);
    this.parts = f.map((v, i) => {
      const w = this.w * (1 + SWELL_BANDWIDTH * v), k0 = wavenumber(w, d0);
      const th = rel(this.rel + (g[i] * spreadDeg * Math.PI) / 180);
      return { w, k0, ky: k0 * Math.sin(th), a: amp, e: uniform() };
    });
    this.ky = wavenumber(this.w, d0) * Math.sin(this.rel);
    this.hMax = 2 * amp * M;
    this.phase = new Float64Array(M); // turns, at the time last asked for
    this.ky16 = Float64Array.from(this.parts, (p) => p.ky);
    this.w16 = Float64Array.from(this.parts, (p) => p.w);
  }
}
const normalOf = (p) => (p < 0.5 ? -normalQuantileUpper(p) : normalQuantileUpper(1 - p));

/** Surf zone for one unbroken height history: calls put(i, ratio, intensity, p, q)
 *  at every table node. Weggel onset, then Dally decay of the energy flux toward
 *  the stable height 0.4 d; the wave reforms when the flux drops below it. */
function surfLine(h, nodes, sw, put) {
  const SUBSTEPS = 4, T = sw.Tp, shape = [0, 0];
  let flux = 0, broken = false, run = 0, on = 1;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i], P = i ? nodes[i - 1] : n;
    if (i === 0) flux = h * h * n.cgx;
    for (let j = 1; j <= SUBSTEPS; j++) {
      const f = i ? j / SUBSTEPS : 1, d = P.d + (n.d - P.d) * f, cgx = P.cgx + (n.cgx - P.cgx) * f;
      if (d <= 0.01) { flux = 0; broken = false; continue; }
      const stable = 0.16 * d * d * cgx, H = Math.sqrt(flux / cgx);
      if (!broken && H > breakerHeight(d, T, P.m + (n.m - P.m) * f)) { broken = true; run = 0; on = 1 - stable / flux; }
      if (broken) {
        if (flux <= stable) broken = false;
        else {
          const ds = i ? 1 / SUBSTEPS : 0;
          flux = stable + (flux - stable) * Math.exp((-0.15 * ds) / d);
          run += ds / d;
        }
      }
    }
    if (n.d <= 0.01 || h === 0) { put(i, n.d <= 0.01 ? 0 : 1, 0, 0, 0); continue; }
    const H = Math.sqrt(flux / n.cgx), power = broken ? Math.max(0, 1 - (0.16 * n.d * n.d * n.cgx) / flux) : 0;
    // The Ruessink fit describes the average wave and stops at mild asymmetry. A
    // wave about to break is steeper: blend to a sawtooth on the way to breaking,
    // and back as the roller spends itself.
    const x = clamp((H / breakerHeight(n.d, T, n.m) - FRONT_START) / (1 - FRONT_START), 0, 1);
    const steep = broken ? Math.sqrt(clamp(power / on, 0, 1)) : x * x * (3 - 2 * x);
    waveShape(H, n.k, n.d, shape);
    put(i, H / (h * n.K), power * (1 - Math.exp(-run / ONSET_LENGTH)),
      shape[0] + (FRONT_R * Math.cos(FRONT_PHI) - shape[0]) * steep,
      shape[1] + (FRONT_R * Math.sin(FRONT_PHI) - shape[1]) * steep);
  }
}

// --------------------------------------------------------------------- sea

const W = new Float64Array(12); // h Dx Dy | hx hy | Dxx Dxy Dyx Dyy | ht Dxt Dyt

export class Sea {
  constructor({ seed = 1, venue = 'bay', wind, swell } = {}) {
    const v = typeof venue === 'string' ? venues[venue] : venue, uniform = rng(seed);
    this.venue = v; this.seed = seed; this.t = 0;
    const merge = (base, over) => { const o = { ...base }; for (const k in over) if (over[k] !== undefined) o[k] = over[k]; return o; };
    this.wind = merge({ fetch: v.fetch, ...v.defaultWind }, wind);
    // undefined takes the venue's swell, null means none; missing fields are filled in.
    const sw = swell === undefined ? v.defaultSwell : swell && merge(v.defaultSwell ?? { Tp: 9, dirTo: v.shoreDir }, swell);
    const [s0, s1] = v.s0Range;
    this.windSea = new WindSea(this.wind, v.waveDepth ?? v.depthAt(s0), uniform);
    this.swell = sw && sw.Hs > 0 ? new Swell(sw, v, uniform) : null;
    this.Hs = { wind: this.windSea.Hs, swell: this.swell ? this.swell.Hs : 0 };
    const cm = coxMunk(this.wind.U10), rs = this.windSea.resolvedSlopeVar;
    // DESIGN CHOICE: at least a tenth of Cox-Munk stays unresolved; ripples exist
    // even where the resolved chop already accounts for the whole measured value.
    this.unresolvedSlopeVar = {
      along: Math.max(0.1 * cm.along, cm.along - rs.along), cross: Math.max(0.1 * cm.cross, cm.cross - rs.cross),
    };
    this.whitecap = { cover: whitecapCover(this.wind.U10) };
    // J is close to normal with mean 1; put the threshold at the wanted tail.
    this.whitecap.J = this.whitecap.cover > 0
      ? Math.max(0.05, 1 - this.windSea.sigmaJ * normalQuantileUpper(FOAM_ACTIVE * this.whitecap.cover)) : -9;
    this.cs = Math.cos(v.shoreDir); this.sn = Math.sin(v.shoreDir);
    this.sMin = s0;
    this.nS = Math.round(s1 - s0) + 1;
    this.nH = this.swell ? 48 : 0;
    this._table();
    this._t = NaN;
    this.gpu = {
      N, frameRate: FRAME_RATE, slots: this.windSea.frames, tiles: this.windSea.tiles,
      table: { data: this.table, width: this.nS, height: this.rows }, swellCount: this.M, heightLevels: this.nH,
      tileSlopeVar: this.windSea.tiles.flatMap((T) => [T.slopeA, T.slopeC]),
      state: (t, ox, oy, out) => this._gpuState(t, ox, oy, out),
    };
    this.advance(0);
  }

  /** Cross-shore table, RGBA float32, one texel per metre of s, in rows:
   *  row 0          depth, wind-sea attenuation, reference K, reference k
   *  rows 1..M      phase in turns, cross-shore k, amplitude, 0
   *  rows M+1..     by offshore height: height ratio, breaking intensity, p, q */
  _table() {
    const { venue: v, nS, nH, swell: sw } = this, M = sw ? sw.M : 0, ws = this.windSea;
    this.M = M; this.rows = 1 + M + nH;
    const T = this.table = new Float32Array(nS * this.rows * 4);
    const m0 = bandIntegral((w) => jonswap(w, ws.wp, 1), ws.wp, 0.4, 12, 160);
    const lim = new Map(); // depth attenuation is smooth: evaluate on a 5% depth grid
    const tma = (d) => {
      const x = Math.log(Math.max(d, 0.02)) / 0.05, i = Math.floor(x);
      const at = (n) => {
        if (!lim.has(n)) {
          const q = Math.exp(n * 0.05);
          lim.set(n, Math.sqrt(bandIntegral((w) => jonswap(w, ws.wp, 1) * tmaFactor(w, q), ws.wp, 0.4, 12, 160) / m0));
        }
        return lim.get(n);
      };
      return at(i) + (at(i + 1) - at(i)) * (x - i);
    };
    const nodes = [];
    const c0 = sw ? groupVelocity(sw.w, wavenumber(sw.w, v.depthAt(this.sMin)), v.depthAt(this.sMin)) * Math.cos(sw.rel) : 1;
    for (let i = 0; i < nS; i++) {
      const s = this.sMin + i, d = v.depthAt(s), q = i * 4;
      T[q] = d;
      // Fetch law: Hs grows as the square root of fetch, so water in the lee of
      // land is flatter. Depth-limited height as for the swell: 0.4 d.
      T[q + 1] = d <= 0 ? 0
        : Math.min(tma(d) * Math.sqrt(clamp(v.fetchAt(s, this.wind.dirTo, this.wind.fetch) / this.wind.fetch, 0.01, 1)), (0.4 * d) / ws.Hs);
      if (!sw) { T[q + 2] = 1; continue; }
      const dw = Math.max(d, DEPTH_FLOOR), k = wavenumber(sw.w, dw), cgx = groupVelocity(sw.w, k, dw) * Math.sqrt(Math.max(1 - (sw.ky / k) ** 2, GRAZING));
      const K = Math.sqrt(c0 / cgx);
      T[q + 2] = K; T[q + 3] = k;
      nodes.push({ d, k, K, cgx, m: v.slope(s) });
    }
    if (!sw) return;
    sw.parts.forEach((p, m) => {
      let turns = 0, before = 0, cg0 = 0;
      for (let i = 0; i < nS; i++) {
        const k = wavenumber(p.w, Math.max(nodes[i].d, DEPTH_FLOOR)), ks = Math.fround(Math.sqrt(Math.max(k * k - p.ky * p.ky, GRAZING * k * k)));
        const cgx = groupVelocity(p.w, k, Math.max(nodes[i].d, DEPTH_FLOOR)) * (ks / k), q = ((1 + m) * nS + i) * 4;
        // Trapezoid rule, matching the linear k used between nodes, so phase and
        // its derivative are both continuous across cells.
        if (i === 0) cg0 = cgx; else turns += (0.5 * (ks + before)) / TAU;
        turns -= Math.floor(turns + 0.5);
        before = ks;
        T[q] = turns; T[q + 1] = ks; T[q + 2] = p.a * Math.sqrt(cg0 / cgx);
      }
    });
    for (let j = 0; j < nH; j++) {
      surfLine((sw.hMax * j) / (nH - 1), nodes, sw, (i, a, b, c, d) => {
        const q = ((1 + M + j) * nS + i) * 4;
        T[q] = a; T[q + 1] = b; T[q + 2] = c; T[q + 3] = d;
      });
    }
    // Level zero has no height history of its own; it is the limit of level one.
    const a = (1 + M) * nS * 4;
    T.copyWithin(a, a + nS * 4, a + 2 * nS * 4);
  }

  /** Make the frames around t and do a share of the next one. */
  advance(t) {
    const x = t * FRAME_RATE, n = Math.floor(x), step = clamp((t - this.t) * FRAME_RATE, 0, 1), ws = this.windSea;
    this.t = t;
    ws.frame(n); ws.frame(n + 1);
    ws._build(n + 2, Math.min(6, Math.ceil(6 * (x - n + step) - 1e-9)));
  }

  _setTime(t) {
    if (t === this._t) return;
    this._t = t;
    const x = t * FRAME_RATE, n = Math.floor(x);
    this._f = x - n;
    this._A = this.windSea.frame(n).data; this._B = this.windSea.frame(n + 1).data;
    if (this.swell) phases(this.swell, t);
  }

  /** Swell phases only, for long records that do not need wind-sea frames. */
  _setSwellTime(t) { this._t = NaN; phases(this.swell, t); }

  /** Wind sea at label (x, y): values and label-space derivatives into W. */
  _wind(x, y, rates) {
    const A = this._A, B = this._B, f = this._f, tiles = this.windSea.tiles, mask = N - 1;
    W.fill(0);
    for (let n = 0; n < 2; n++) {
      const T = tiles[n], c = T.c, s = T.s, u = x * c + y * s, v = y * c - x * s;
      const iu = Math.floor(u + 0.5), iv = Math.floor(v + 0.5), a = u - iu, b = v - iv, at = n * N * N;
      const x0 = 0.5 * (0.5 - a) * (0.5 - a), x1 = 0.75 - a * a, x2 = 0.5 * (0.5 + a) * (0.5 + a);
      const g0 = a - 0.5, g1 = -2 * a, g2 = a + 0.5;
      const c0 = (iu - 1) & mask, c1 = iu & mask, c2 = (iu + 1) & mask;
      let h = 0, p = 0, q = 0, hu = 0, pu = 0, qu = 0, hv = 0, pv = 0, qv = 0;
      for (let j = -1; j <= 1; j++) {
        const row = at + ((iv + j) & mask) * N, o0 = (row + c0) * 4, o1 = (row + c1) * 4, o2 = (row + c2) * 4;
        const w = j === 0 ? 0.75 - b * b : 0.5 * (0.5 + j * b) * (0.5 + j * b), g = j === 0 ? -2 * b : b + 0.5 * j;
        let l = A[o0], m = A[o1], r = A[o2], dl = B[o0] - l, dm = B[o1] - m, dr = B[o2] - r;
        if (rates) W[9] += w * (x0 * dl + x1 * dm + x2 * dr);
        l += f * dl; m += f * dm; r += f * dr;
        let e = x0 * l + x1 * m + x2 * r;
        h += w * e; hv += g * e; hu += w * (g0 * l + g1 * m + g2 * r);
        l = A[o0 + 1]; m = A[o1 + 1]; r = A[o2 + 1]; dl = B[o0 + 1] - l; dm = B[o1 + 1] - m; dr = B[o2 + 1] - r;
        if (rates) W[10] += w * (x0 * dl + x1 * dm + x2 * dr);
        l += f * dl; m += f * dm; r += f * dr;
        e = x0 * l + x1 * m + x2 * r;
        p += w * e; pv += g * e; pu += w * (g0 * l + g1 * m + g2 * r);
        l = A[o0 + 2]; m = A[o1 + 2]; r = A[o2 + 2]; dl = B[o0 + 2] - l; dm = B[o1 + 2] - m; dr = B[o2 + 2] - r;
        if (rates) W[11] += w * (x0 * dl + x1 * dm + x2 * dr);
        l += f * dl; m += f * dm; r += f * dr;
        e = x0 * l + x1 * m + x2 * r;
        q += w * e; qv += g * e; qu += w * (g0 * l + g1 * m + g2 * r);
      }
      W[0] += h; W[1] += p; W[2] += q;
      W[3] += c * hu - s * hv; W[4] += s * hu + c * hv;
      W[5] += c * pu - s * pv; W[6] += s * pu + c * pv; // dDx/dx, dDx/dy
      W[7] += c * qu - s * qv; W[8] += s * qu + c * qv; // dDy/dx, dDy/dy
    }
    if (rates) { W[9] *= FRAME_RATE; W[10] *= FRAME_RATE; W[11] *= FRAME_RATE; }
  }

  /** Attenuation and its s-derivative at label s. */
  _att(s) {
    const T = this.table, c = clamp(s - this.sMin, 0, this.nS - 1), j = Math.min(Math.floor(c), this.nS - 2), q = j * 4;
    const a = T[q + 1], d = T[q + 5] - a;
    this._as = c > 0 && c < this.nS - 1 ? d : 0;
    this._a = a + d * (c - j);
  }

  /** Invert p = p0 + att D for the label under (x, y), then evaluate there.
   *  Leaves att, W, the Jacobian and the wind part of height and slope. */
  _solve(x, y, rates) {
    const cs = this.cs, sn = this.sn, z0 = this.windSea.lift;
    let px = x, py = y, rx = 0, ry = 0, a = 0, a00 = 1, a01 = 0, a10 = 0, a11 = 1, J = 1;
    for (let i = 0; ; i++) {
      this._att(px * cs + py * sn);
      a = this._a;
      if (a === 0) { this._z = this._gx = this._gy = this._zt = this._ux = this._uy = 0; this._J = 1; this.p0x = x; this.p0y = y; return; }
      this._wind(px, py, rates && i === 2);
      const ax = this._as * cs, ay = this._as * sn;
      a00 = 1 + a * W[5] + W[1] * ax; a01 = a * W[6] + W[1] * ay;
      a10 = a * W[7] + W[2] * ax; a11 = 1 + a * W[8] + W[2] * ay;
      J = a00 * a11 - a01 * a10;
      rx = x - px - a * W[1]; ry = y - py - a * W[2];
      if (i === 2) break; // Newton: residual after two steps is below a millimetre, removed to first order below
      const q = 1 / Math.max(J, 0.1);
      px += q * (a11 * rx - a01 * ry); py += q * (a00 * ry - a10 * rx);
    }
    const h = W[0], k = this._as * (h + 2 * a * z0), hx = a * W[3] + k * cs, hy = a * W[4] + k * sn;
    const gx = (a11 * hx - a10 * hy) / J, gy = (a00 * hy - a01 * hx) / J;
    this.p0x = px; this.p0y = py; this._J = J; this._gx = gx; this._gy = gy;
    this._z = a * h + a * a * z0 + gx * rx + gy * ry;
    if (!rates) return;
    const u = a * W[10], v = a * W[11], inv = 1 / this.windSea.chop;
    this._zt = a * W[9] - gx * u - gy * v;
    this._ux = u * inv; this._uy = v * inv; // full orbital velocity even where the drawn chop is limited
  }

  /** Swell height at (x, y); with `full`, its derivatives and breaking state. */
  _swell(x, y, full) {
    const sw = this.swell, T = this.table, nS = this.nS, M = this.M, { phase, ky16, w16 } = sw;
    const s = x * this.cs + y * this.sn, r = y * this.cs - x * this.sn, c = s - this.sMin;
    const cc = clamp(c, 0, nS - 1), j = Math.min(Math.floor(cc), nS - 2), u = cc - j, out = c < 0 ? c : 0, slope = c > 0 && c < nS - 1 ? 1 : 0;
    let X = 0, Y = 0, Xs = 0, Ys = 0, Xr = 0, Yr = 0, Xt = 0, Yt = 0;
    for (let m = 0, q = (nS + j) * 4; m < M; m++, q += nS * 4) {
      const k0 = T[q + 1], dk = T[q + 5] - k0, a0 = T[q + 2], da = T[q + 6] - a0;
      // sin and cos by half-angle Taylor polynomials, the ones the shader uses:
      // no driver-dependent trigonometry on either side.
      let y = phase[m] + T[q] + (ky16[m] * r + k0 * (u + out) + 0.5 * dk * u * u) / TAU;
      y = (y - Math.floor(y + 0.5)) * Math.PI;
      const z = y * y;
      const hs = y * (1 + z * (-1 / 6 + z * (1 / 120 + z * (-1 / 5040 + z * (1 / 362880 - z / 39916800)))));
      const hc = 1 + z * (-0.5 + z * (1 / 24 + z * (-1 / 720 + z * (1 / 40320 + z * (-1 / 3628800 + z / 479001600)))));
      const S = 2 * hs * hc, C = 1 - 2 * hs * hs;
      const a = a0 + da * u, X1 = a * C, Y1 = a * S;
      X += X1; Y += Y1;
      if (!full) continue;
      const k = k0 + dk * u, g = da * slope;
      Xs += g * C - k * Y1; Ys += g * S + k * X1;
      Xr -= ky16[m] * Y1; Yr += ky16[m] * X1;
      Xt += w16[m] * Y1; Yt -= w16[m] * X1;
    }
    const A = Math.max(Math.sqrt(X * X + Y * Y), 1e-9), cx = X / A, sx = Y / A, p0 = j * 4;
    const K0 = T[p0 + 2], dK = T[p0 + 6] - K0, K = K0 + dK * u, hs = (this.nH - 1) / sw.hMax;
    const g = clamp((2 * A * hs) / K, 0, this.nH - 1), l = Math.min(Math.floor(g), this.nH - 2), v = g - l;
    const a = ((1 + M + l) * nS + j) * 4, b = a + nS * 4;
    const P = SURF, D1 = SURF_S, D2 = SURF_H;
    for (let i = 0; i < 4; i++) {
      const t00 = T[a + i], t10 = T[a + 4 + i], t01 = T[b + i], t11 = T[b + 4 + i];
      const lo = t00 + (t10 - t00) * u, hi = t01 + (t11 - t01) * u;
      P[i] = lo + (hi - lo) * v;
      D1[i] = (t10 - t00 + (t11 - t01 - t10 + t00) * v); D2[i] = (hi - lo) * hs;
    }
    const R = P[0], p = P[2], q = P[3], f = Math.sqrt(1 - p * p - q * q), e = q / (1 + f), den = 1 / (1 - p * sx + q * cx);
    const w = f * (cx + e) * den;
    this._eta = R * A * w;
    if (!full) return;
    const wa = (-f * sx + w * (p * cx + q * sx)) * den, ff = f * (1 + f) * (1 + f);
    const wp = ((-p / f) * (cx + e) + (f * p * q) / ff + w * sx) * den;
    const wq = ((-q / f) * (cx + e) + f * (1 / (1 + f) + (q * q) / ff) - w * cx) * den;
    const wh = D2[0] * A * w + R * A * (wp * D2[2] + wq * D2[3]);    // d eta / d(offshore height)
    const ws = slope * (D1[0] * A * w + R * A * (wp * D1[2] + wq * D1[3]) - (wh * 2 * A * dK) / (K * K)); // through the tables
    // d eta = g1 dA + g2 A dpsi, with A and psi the envelope and phase of X + iY
    const g1 = R * w + (2 * wh) / K, g2 = R * wa, gX = g1 * cx - g2 * sx, gY = g1 * sx + g2 * cx;
    const es = gX * Xs + gY * Ys + ws, er = gX * Xr + gY * Yr;
    this._ex = es * this.cs - er * this.sn; this._ey = es * this.sn + er * this.cs; this._et = gX * Xt + gY * Yt;
    // White water: from just behind the crest down the front. `front` is 1 on the
    // steepest part of the face, 0 at crest and trough, negative on the back.
    const top = 1 - e * q, front = (top * sx - e * p * cx - p) / (Math.sqrt(top * top + e * e * p * p) - p);
    this._Q = P[1]; this._front = front; this._w = w; this._H = 2 * R * A;
    // It starts at the crest and reaches further down the face as breaking grows.
    const toe = 0.6 - 1.4 * Math.sqrt(P[1]);
    this._breaking = P[1] * step3(-0.35, 0.05, front) * step3(toe - 0.25, toe + 0.25, w);
    const k3 = T[p0 + 3] + (T[p0 + 7] - T[p0 + 3]) * u, sr = clamp(sw.ky / k3, -1, 1), cr = Math.sqrt(1 - sr * sr);
    this._k = k3; this._dx = cr * this.cs - sr * this.sn; this._dy = cr * this.sn + sr * this.cs;
  }

  /** Height, unit normal, water velocity and state of the surface above (x, y).
   *  Extra fields: breakIntensity (whole wave), front (-..1, position on the
   *  face), waveDir, waveSpeed, waveHeight, jacobian. */
  sample(x, y, t, out) {
    this._setTime(t);
    this._solve(x, y, true);
    let z = this._z, gx = this._gx, gy = this._gy, zt = this._zt, ux = this._ux, uy = this._uy, breaking = 0;
    const T = this.table, c = clamp(x * this.cs + y * this.sn - this.sMin, 0, this.nS - 1), j = Math.min(Math.floor(c), this.nS - 2);
    out.depth = T[4 * j] + (T[4 * j + 4] - T[4 * j]) * (c - j);
    const dir = out.waveDir ?? (out.waveDir = [0, 0]);
    if (this.swell && out.depth > 0) {
      this._swell(x, y, true);
      z += this._eta; gx += this._ex; gy += this._ey; zt += this._et;
      breaking = this._breaking;
      // Linear surface orbital velocity a w coth(kd) = a g k / w. Inside the roller the
      // surface water travels with the wave (DESIGN CHOICE after the usual roller model).
      const speed = this.swell.w / this._k, orbit = (this._eta * G) / speed;
      const along = orbit * (1 - breaking) + speed * breaking;
      ux = ux * (1 - breaking) + along * this._dx; uy = uy * (1 - breaking) + along * this._dy;
      out.breakIntensity = this._Q; out.front = this._front; out.waveHeight = this._H; out.waveSpeed = speed;
      dir[0] = this._dx; dir[1] = this._dy;
    } else { out.breakIntensity = 0; out.front = 0; out.waveHeight = 0; out.waveSpeed = 0; dir[0] = 0; dir[1] = 0; }
    out.z = z;
    const l = 1 / Math.sqrt(1 + gx * gx + gy * gy), n = out.n ?? (out.n = [0, 0, 1]), v = out.u ?? (out.u = [0, 0, 0]);
    n[0] = -gx * l; n[1] = -gy * l; n[2] = l;
    v[0] = ux; v[1] = uy; v[2] = zt + ux * gx + uy * gy;
    out.breaking = breaking; out.jacobian = this._J;
    out.foam = Math.max(breaking, 1 - step3(this.whitecap.J - FOAM_SOFT, this.whitecap.J + FOAM_SOFT, this._J));
    return out;
  }

  elevation(x, y, t) {
    this._setTime(t);
    this._solve(x, y, false);
    if (!this.swell) return this._z;
    this._swell(x, y, false);
    return this._z + this._eta;
  }

  /** Local significant heights: wind sea after depth and fetch, unbroken swell. */
  localHs(x, y) {
    this._att(x * this.cs + y * this.sn);
    const c = clamp(x * this.cs + y * this.sn - this.sMin, 0, this.nS - 1);
    return { wind: this._a * this.windSea.Hs, swell: this.Hs.swell * this.table[4 * Math.round(c) + 2] };
  }

  /** Per-draw scalars for origin (ox, oy): everything large is reduced here in
   *  float64 so the shader only sees small numbers. */
  _gpuState(t, ox, oy, out = {}) {
    const x = t * FRAME_RATE, n = Math.floor(x), ws = this.windSea;
    out.frameA = ws.frame(n); out.frameB = ws.frame(n + 1); out.mix = x - n;
    const wrap = (v) => v - N * Math.floor(v / N);
    out.tileAxes = ws.tiles.flatMap((T) => [T.c, T.s]);
    out.tileOrigin = ws.tiles.flatMap((T) => [wrap(ox * T.c + oy * T.s), wrap(oy * T.c - ox * T.s)]);
    const s = ox * this.cs + oy * this.sn - this.sMin, si = Math.floor(s);
    out.shore = [this.cs, this.sn, si, s - si];
    out.chop = [ws.lift, 1 / ws.chop, this.whitecap.J, FOAM_SOFT];
    out.reference = this.swell ? [this.swell.w, this.swell.ky] : [0, 0];
    out.levels = this.swell ? (this.nH - 1) / this.swell.hMax : 0;
    out.phase ??= new Float32Array(4 * MAX_SWELL);
    if (this.swell) {
      const sw = this.swell, r = oy * this.cs - ox * this.sn;
      this._setTime(t);
      for (let m = 0; m < this.M; m++) {
        const q = sw.phase[m] + (sw.ky16[m] * r) / TAU;
        out.phase[4 * m] = q - Math.floor(q); out.phase[4 * m + 1] = sw.ky16[m]; out.phase[4 * m + 2] = sw.w16[m];
      }
    }
    return out;
  }
}

const SURF = new Float64Array(4), SURF_S = new Float64Array(4), SURF_H = new Float64Array(4);
const step3 = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function phases(sw, t) {
  for (let m = 0; m < sw.M; m++) { const q = sw.parts[m].e - (sw.parts[m].w * t) / TAU; sw.phase[m] = q - Math.floor(q); }
}
/** Still water with the interface of Sea, for tank tests. */
export class FlatSea {
  constructor({ depth = 50 } = {}) {
    this.depth = depth; this.t = 0; this.Hs = { wind: 0, swell: 0 }; this.gpu = null;
    this.unresolvedSlopeVar = { along: 0, cross: 0 };
    this.venue = openWater(depth);
  }
  advance(t) { this.t = t; }
  elevation() { return 0; }
  sample(x, y, t, out) {
    const n = out.n ?? (out.n = [0, 0, 1]), u = out.u ?? (out.u = [0, 0, 0]);
    out.z = 0; n[0] = 0; n[1] = 0; n[2] = 1; u[0] = 0; u[1] = 0; u[2] = 0;
    out.depth = this.depth; out.foam = 0; out.breaking = 0; out.breakIntensity = 0; out.front = 0;
    out.waveHeight = 0; out.waveSpeed = 0; out.jacobian = 1; out.waveDir ??= [0, 0];
    return out;
  }
}
