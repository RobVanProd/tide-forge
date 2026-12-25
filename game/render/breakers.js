// Where waves break, for the pictures of it: crest lines of the swell in and just before the surf.
//
//   Breakers   finds the crests with the swell function of sea.js itself and says how far each has run since it
//              began to break and when a sheet of water thrown from it comes down. Pure math, tested in Node.
//   LIP_GLSL   the same throw for the shaders, and which of the white water of the model shows
//
// Nothing is remembered from frame to frame: the same sea at the same time gives the same lines, however one got there.
//
// The throw. A height field cannot overturn, so the lip is drawn as a sheet of its own. Seen from the crest, which moves at
// the speed c of the model, water leaves it forward and a little upward at fixed shares of c and falls freely:
//   way = THROW c a,  height = LIFT c a - g a^2 / 2,  a = time since it left.
// In shallow water c^2 is about g x depth and a breaking wave is about as high as the water is deep, so throw and
// height of the lip grow with the wave. DESIGN CHOICES: the two shares and how long the crest feeds the lip. On this
// even slope (1 to 3 in 100) the textbook surf similarity number is near 0.2, which means a spilling wave with hardly any
// lip; the venue is meant as a reef that throws one.
import { TAU, clamp } from '../sim/math.js';
import { G } from '../sim/spectrum.js';
import { surfOnsets } from './seaGlsl.js';

export const THROW = 0.88, LIFT = 0.45;
const FEED = [1.5, 9, 19];             // m run since breaking began: lip at full strength, begins to fail, is gone
export const NODE = 8, LINES = 14;     // m of coast between points of a line; most lines at a time (a 3 m swell needed 12)
const SCAN = 6, STEP = 4;              // points between full searches; step of a search, m, under half a wave front
const RATE = 15;                       // searches a second, on a fixed grid of time; in between each point moves evenly from one to the next
const BEFORE = 10;                     // a line is wanted from this far before breaking, m

const f = (v) => v.toFixed(4);
export const LIP_GLSL = /* glsl */`
/** Strength of the lip thrown when the wave had run so far. */
float lipFeed(float run) { return smoothstep(-0.2, ${f(FEED[0])}, run) * (0.4 + 0.6 * smoothstep(0.0, ${f(FEED[0])}, run)) * (1.0 - smoothstep(${f(FEED[1])}, ${f(FEED[2])}, run)); }
/** Way the wave runs while its first lip is in the air: down to two thirds of the wave height below the crest. */
float lipAir(float height, float speed) { float up = ${f(LIFT)} * speed; return speed * (up + sqrt(up * up + ${f(2 * G * 0.66)} * height)) / ${f(G)}; }
/** What shows of the roller: until the lip has come down only a line along the crest is white. The model lets its roller grow from
 *  the first moment, which is right for the energy but not for the eye. */
float whiteWater(SeaInfo i) {
  if (i.breaking <= 0.0) return 0.0;
  float landed = smoothstep(0.60, 1.05, i.run / lipAir(i.swellHeight, i.speed)), brow = smoothstep(0.45, 0.05, abs(i.front)) * smoothstep(0.0, 2.0, i.run);
  return i.breaking * max(landed, 0.55 * brow);
}
`;
export const lipFeed = (x) => { const s = (a, b) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }; return s(-0.2, FEED[0]) * (0.4 + 0.6 * s(0, FEED[0])) * (1 - s(FEED[1], FEED[2])); };

export class Breakers {
  constructor(sea) {
    this.sea = sea; this.on = sea.swell ? surfOnsets(sea.gpu) : null; this.zones = []; this.lines = 0; this.width = 0; this.data = null;
    if (!this.on) return;
    // Stretches of s where a wave of some height breaks or is about to.
    const { nS, nH, sMin } = sea, zone = this.zones;
    for (let i = 0; i < nS; i++) {
      let near = false;
      for (let l = 1; l < nH && !near; l++) { const run = i - this.on.at(i, l); near = run > -BEFORE && (run < 0 || sea.table[4 * ((1 + sea.M + l) * nS + i) + 1] > 0); }
      const z = zone[zone.length - 1];
      if (near) { if (z && z[1] === sMin + i - 1) z[1]++; else zone.push([sMin + i, sMin + i]); }
    }
  }
  /** Swell at coast coordinates (s, r); leaves its state in the sea. */
  _at(s, r, full = true) { const { sea } = this; sea._swell(s * sea.cs - r * sea.sn, s * sea.sn + r * sea.cs, full); return full ? sea._front : sea._eta; }
  /** Crest near s: where the front changes sign; NaN if there is none within `reach`. */
  _refine(s, r, reach) {
    let a = s, fa = this._at(a, r);
    // `front` is positive on the shoreward side, where s is larger.
    let b = a + (fa > 0 ? -0.6 : 0.6), fb = this._at(b, r);
    for (let n = 0; fa > 0 === fb > 0; n++) { if (n > 12 || Math.abs(b - s) > reach) return NaN; a = b; fa = fb; b += fa > 0 ? -0.8 : 0.8; fb = this._at(b, r); }
    if (fa > 0) { [a, b] = [b, a]; [fa, fb] = [fb, fa]; }           // now a is behind the crest and b in front of it
    if (this.sea._w < 0) return NaN;                                // the trough
    for (let n = 0; n < 5 && b - a > 2e-3; n++) {                   // secant, kept inside the bracket
      const m = clamp(a - (fa * (b - a)) / (fb - fa), a + 0.05 * (b - a), b - 0.05 * (b - a)), v = this._at(m, r);
      if (v > 0) { b = m; fb = v; } else { a = m; fa = v; }
    }
    return a - (fa * (b - a)) / (fb - fa);
  }
  _scan(r) {
    const found = [];
    for (const [lo, hi] of this.zones) {
      let before = this._at(lo, r), crest = this.sea._w > 0;
      for (let s = lo + STEP; s <= hi + STEP; s += STEP) {
        const v = this._at(s, r), up = this.sea._w > 0;
        if (before <= 0 && v > 0 && (crest || up)) { const c = this._refine(s, r, 2 * STEP); if (c === c && !found.some((q) => Math.abs(q - c) < 3)) found.push(c); }
        before = v; crest = up;
      }
    }
    return found;
  }
  /** Lines around the camera at time t: `range` metres of coast to each side. Points sit at whole multiples of NODE.
   *  data: per line two rows of RGBA, [s - camera s, height, run, time in the air], [speed, breaking intensity, valid, height of the crest]. */
  update(t, cam, range) {
    if (!this.zones.length) { this.lines = 0; return this; }
    const { sea } = this, rc = cam[1] * sea.cs - cam[0] * sea.sn, sc = cam[0] * sea.cs + cam[1] * sea.sn, half = Math.ceil(range / NODE / SCAN) * SCAN, W = 2 * half + 1;
    const first = Math.round(rc / NODE / SCAN) * SCAN - half, tick = Math.floor(t * RATE + 1e-6);
    if (this.width !== W) {
      this.width = W; this.found = new Float64Array(LINES * 2 * W * 4); this.data = new Float32Array(LINES * 2 * W * 4); this.pace = new Float64Array(LINES * W); this.tick = NaN;
      this.crest = Array.from({ length: LINES }, () => new Float64Array(W));
    }
    if (tick !== this.tick || first !== this.first) { this.tick = tick; this.first = first; this._find(tick / RATE); }
    this.origin = first * NODE - rc;                                // r of the first point from the camera
    const { found: F, data: D } = this, dt = t - tick / RATE, n = 4 * W;
    for (let l = 0; l < this.lines; l++) for (let a = 2 * l * n, e = a + n, i = l * W; a < e; a += 4, i++) {
      const go = (this.pace[i] || F[a + n]) * dt;                   // points past the ends have no pace of their own
      D[a] = F[a] - sc + go; D[a + 1] = F[a + 1]; D[a + 2] = F[a + 2] + go; D[a + 3] = F[a + 3];
      for (let c = 0; c < 4; c++) D[a + n + c] = F[a + n + c];
    }
    return this;
  }
  _find(t) {
    const { sea, first, width: W } = this;
    sea._setSwellTime(t); this.lines = 0;
    const lines = this.crest, near = (s, k) => { for (let l = 0; l < this.lines; l++) if (Math.abs(lines[l][k] - s) < 2.5) return true; return false; };
    for (let k = 0; k < W; k += SCAN) for (const s of this._scan((first + k) * NODE)) {
      if (this.lines >= LINES || near(s, k)) continue;
      const L = lines[this.lines++].fill(NaN); L[k] = s;
      for (const d of [1, -1]) for (let i = k + d, last = s, slope = 0; i >= 0 && i < W; i += d) {
        const c = this._refine(last + slope, (first + i) * NODE, 4);
        if (c !== c || !this.zones.some(([lo, hi]) => c > lo - 4 && c < hi + 4)) break;
        slope = c - last; L[i] = last = c;
      }
    }
    for (let l = 0; l < this.lines; l++) for (let i = 0; i < W; i++) this._describe(l, i, lines[l][i]);
    // Where the same crest stands at the next search: a line that ran on at the speed of the waves would jump by centimetres.
    sea._setSwellTime(t + 1 / RATE); this.pace.fill(0);
    for (let l = 0; l < this.lines; l++) for (let i = 0; i < W; i++) if (lines[l][i] === lines[l][i]) {
      const s = lines[l][i], q = this._refine(s + this.found[4 * ((2 * l + 1) * W + i)] / RATE, (first + i) * NODE, 1.5); if (q === q) this.pace[l * W + i] = (q - s) * RATE;
    }
    for (let l = 0; l < this.lines; l++) this._ends(l);
  }
  _describe(l, i, s) {
    const { sea, found: data, width: W } = this, a = 4 * (2 * l * W + i), b = a + 4 * W;
    if (s !== s) { data.fill(0, a, a + 4); data.fill(0, b, b + 4); return; }
    const r = (this.first + i) * NODE; this._at(s, r);
    const h = sea._H, Q = sea._Q, top = sea._eta, c = sea.swell.w / sea._k, run = this.run(s, r);
    let air = 0;
    if (run > -6 && run < FEED[2]) { // when the sheet meets the wave: walk along the throw, then one secant step
      const v = THROW * c, up = LIFT * c, ds = sea._dx * sea.cs + sea._dy * sea.sn, dr = sea._dy * sea.cs - sea._dx * sea.sn;
      let last = 0;
      for (let n = 3; n <= 14; n++) {
        const q = 0.1 * n, gap = up * q - 0.5 * G * q * q - (this._at(s + ds * v * q, r + dr * v * q, false) - top);
        if (gap <= 0) { air = q - 0.1 * (gap / (gap - last)); break; }
        last = gap; air = q;
      }
    }
    data[a] = s; data[a + 1] = h; data[a + 2] = clamp(run, -60, 300); data[a + 3] = air;
    data[b] = c; data[b + 1] = Q; data[b + 2] = 1; data[b + 3] = top;
  }
  /** Way a wave at (s, r) has run since it began to break; the twin of SeaInfo.run. The onset belongs to the height the wave would
   *  have unbroken, and the sea does not tell that one: it is the length of the sum of the swell's components. */
  run(s, r) {
    const { sea, on } = this, { swell: sw, table: T, nS, nH, M } = sea, x = s - sea.sMin, j = clamp(Math.floor(x), 0, nS - 2), u = clamp(x - j, 0, 1), out = Math.min(x, 0);
    let X = 0, Y = 0;
    for (let m = 0; m < M; m++) {
      const q = 4 * ((1 + m) * nS + j), k = T[q + 1], a = T[q + 2] + (T[q + 6] - T[q + 2]) * u;
      const p = TAU * (sw.phase[m] + T[q]) + sw.ky16[m] * r + k * (u + out) + 0.5 * (T[q + 5] - k) * u * u;
      X += a * Math.cos(p); Y += a * Math.sin(p);
    }
    const K = T[4 * j + 2] + (T[4 * j + 6] - T[4 * j + 2]) * u, g = clamp((2 * Math.hypot(X, Y) * (nH - 1)) / (sw.hMax * K), 0, nH - 1);
    const l = Math.min(Math.floor(g), nH - 2), v = g - l, a = on.at(j, l), b = on.at(j, l + 1);
    return x - (Math.abs(a - b) < 40 ? a + (b - a) * v : v < 0.5 ? a : b);
  }
  /** The curve through the points needs one more at each end. */
  _ends(l) {
    const { found: data, width: W } = this, at = (row, i) => 4 * ((2 * l + row) * W + i), ok = (i) => i >= 0 && i < W && data[at(1, i) + 2] > 0.5;
    for (let i = 0; i < W; i++) if (!ok(i)) for (const d of [1, -1]) if (ok(i + d)) {
      const far = ok(i + 2 * d) ? i + 2 * d : i + d;
      for (const row of [0, 1]) for (let c = 0; c < 4; c++) if (row === 0 || c !== 2) data[at(row, i) + c] = 2 * data[at(row, i + d) + c] - data[at(row, far) + c];
      break;
    }
  }
}
