// The sail as cloth: a membrane, its luff sleeve, mast, battens and lines, rebuilt every frame
// from the state of the simulated sail (side, camber, twist, luffing), and the shader that draws them.
//
// Rig frame: z up the mast, x from mast to clew, y = z × x. The planform is the simulated one
// (sail.chordAt, sail.twistAt), so what is seen is what carries the load. Everything the simulation does
// not know is a DESIGN CHOICE for the eye: mast bend, where the battens sit, ripples of a luffing
// sail, flutter of the leech, panel layout, colours. None of it feeds back.
import { DEG, TAU, clamp, lerp, smoothstep } from '../sim/math.js';
import { program, vertexArray } from './gl.js';
import { LIGHTING_GLSL, uploadLighting } from './lighting.js';

const NU = 26, RING = 14;                       // across the chord; round the sleeve
const DEEPEST = 0.37;                           // place of the deepest camber on the chord
export const KIND = { cloth: 0, sleeve: 1, mast: 2, batten: 3, line: 4, cap: 5 };

/** Heights of the battens as shares of the luff, by sail size. The boom lies between the first two. */
const battensFor = (area) => (area < 5.6 ? [0.165, 0.40, 0.56, 0.72, 0.87] : area < 7.4 ? [0.15, 0.375, 0.51, 0.64, 0.77, 0.89] : [0.135, 0.36, 0.48, 0.595, 0.705, 0.81, 0.91]);

/** Camber line with its peak of 1 at DEEPEST, zero at both ends, and its slope. */
const profile = (u) => { const p = DEEPEST, e = u < p ? (p - u) / p : (u - p) / (1 - p); return 1 - e * e; };
const slopeOf = (u) => { const p = DEEPEST; return u < p ? (2 * (p - u)) / (p * p) : (-2 * (u - p)) / ((1 - p) * (1 - p)); };

export class SailMesh {
  constructor(sail, { rows = 44 } = {}) {
    this.sail = sail;
    const { area, luff, tack, boomHeight } = sail;
    this.top = tack + luff; this.race = sail.camber > 0.09;
    this.battens = battensFor(area);
    this.clew = clamp((boomHeight - tack) / luff, 0.1, 0.5);
    // Rows pass through every batten and through the clew, evenly in between.
    const fixed = [0, this.clew, 1, ...this.battens].sort((a, b) => a - b), V = [0];
    for (let i = 1; i < fixed.length; i++) { const n = Math.max(1, Math.round((fixed[i] - fixed[i - 1]) * rows)); for (let j = 1; j <= n; j++) V.push(lerp(fixed[i - 1], fixed[i], j / n)); }
    this.V = V; this.nv = V.length;
    this.chord = V.map((v) => this.chordAt(v)); this.rowZ = V.map((v) => tack + luff * v);
    this.sleeveEnd = V.map((v) => (this.race ? 0.19 : 0.115) * lerp(1, 0.62, v)); // m behind the mast
    this.mastR = (z) => lerp(0.0265, 0.0125, clamp(z / this.top, 0, 1));
    this.state = { camber: 1, twist: 0, luffing: 0, load: 0.4, phase: 0, flutter: 0, aws: 8 };
    this._layout();
  }
  /** Drawn chord: the simulated one with rounded corners at foot and head. */
  chordAt(v) {
    const s = this.sail, c = s.chordAt(Math.min(s.tack + s.luff * v, s.tack + s.luff * (1 - 1e-9)));
    const a = clamp(1 - v / 0.05, 0, 1), b = clamp((v - 0.965) / 0.035, 0, 1);
    return c * (1 - 0.2 * a * a) * (1 - 0.45 * b * b);
  }
  /** Centre of the bent mast at height z: aft by the set of the luff, to leeward by the load. */
  mastAt(z, o) {
    const e = clamp(z / this.top, 0, 1.05), S = this.state, bend = 0.062 + 0.03 * S.load;
    o[0] = bend * this.top * Math.pow(e, 2.3); o[1] = 0.05 * S.load * S.lee * this.top * e * e; o[2] = z;
    return o;
  }

  /** Follow the simulated sail; `load` 0..1 by apparent wind pressure. */
  update({ camber, twist, luffing, aws = 8, dt = 0 }) {
    const S = this.state, m = clamp(camber / this.sail.camber, -1.1, 1.1);
    S.camber = m; S.twist = twist; S.aws = aws;
    S.luffing += (clamp(luffing, 0, 1) - S.luffing) * (dt > 0 ? 1 - Math.exp(-dt / 0.08) : 1);
    const lee = Math.abs(twist) > 0.01 ? Math.sign(twist) : Math.sign(m || 1);
    S.lee = S.lee === undefined || dt === 0 ? lee : S.lee + clamp(lee - S.lee, -dt / 0.2, dt / 0.2);
    S.load = clamp(Math.abs(twist) / (20 * DEG), 0, 1.2) * (1 - 0.7 * S.luffing);
    // Ripples run aft with about half the wind; phases are accumulated so a change of wind makes no jump.
    S.phase = (S.phase + dt * (4 + 0.5 * aws) * (TAU / 0.95)) % (TAU * 1000); S.flutter = (S.flutter + dt * TAU * (5 + 0.7 * aws)) % (TAU * 1000);
    return this;
  }

  /** Offset of the cloth square to the chord, and its slope along the chord, at chord share u in row v. */
  belly(u, v, z, c, o) {
    const S = this.state, zc = this.clew, m = S.camber, s = u * c;
    const upper = clamp((v - zc) / (1 - zc), 0, 1), full = v < zc ? lerp(0.7, 1, v / zc) : lerp(1, 0.30, Math.pow(upper, 1.15));
    const depth = this.sail.camber * 1.12 * full * (1 - 0.55 * S.luffing);
    let y = c * depth * m * profile(u), k = depth * m * slopeOf(u);
    // Battens popping through pass an S shape.
    const pop = 0.03 * (1 - Math.min(1, m * m)) * full;
    y += c * pop * Math.sin(TAU * u); k += pop * TAU * Math.cos(TAU * u);
    // Loose leech: the edge falls away under load, more toward the head.
    const e = clamp((u - 0.68) / 0.32, 0, 1), loose = S.lee * (0.02 + 0.055 * S.load) * Math.sin(Math.PI * clamp(upper * 1.05, 0, 1)) * c;
    y += loose * e * e; k += (loose * 2 * e) / 0.32 / Math.max(c, 0.05);
    // Travelling ripples of a luffing sail, held at the mast, largest between the battens.
    if (S.luffing > 0.004) {
      const K = TAU / 0.95, a = 0.085 * S.luffing * Math.min(1, S.aws / 7) * Math.min(1, s / 0.35) * (0.45 + 0.55 * u), p = K * s - S.phase + 1.9 * z;
      y += a * Math.sin(p) + 0.45 * a * Math.sin(2.3 * p + 1.1 + 2 * z); k += a * K * (Math.cos(p) + 1.03 * Math.cos(2.3 * p + 1.1 + 2 * z));
    }
    const w = clamp((u - 0.86) / 0.14, 0, 1) * smoothstep(0.02, 0.2, upper), f = (0.004 + 0.010 * S.luffing) * clamp(S.aws / 12, 0, 1.4) * w;
    y += f * Math.sin(S.flutter + 11 * z);
    o[0] = y; o[1] = k;
    return o;
  }
  /** Point of the cloth in the rig frame; `off` metres square to it, `past` metres beyond the leech. */
  point(u, v, o, off = 0, past = 0) {
    const s = this.sail, z0 = s.tack + s.luff * v, c = this.chordAt(v);
    return this._point(u, v, z0, c, o, off, past);
  }
  _point(u, v, z0, c, o, off, past = 0) {
    const b = this._b ??= [0, 0], m = this._m ??= [0, 0, 0], low = clamp(1 - v / 0.2, 0, 1);
    const z = z0 + 0.10 * low * low * Math.pow(u, 1.7);
    this.belly(u, v, z, c, b); this.mastAt(z, m);
    const a = this.state.twist * this.sail.twistAt(z), C = Math.cos(a), N = Math.sin(a), l = 1 / Math.hypot(1, b[1]);
    const x = u * c - off * b[1] * l + past * l, y = b[0] + off * l + past * b[1] * l;
    o[0] = m[0] + x * C - y * N; o[1] = m[1] + x * N + y * C; o[2] = z;
    return o;
  }

  /** Share of the sleeve's depth behind the mast for a point of its ring: 1 at the rear seam, 0 round the mast. */
  along(i) { const h = (RING - 4) / 2; return i < h ? 1 - i / h : i >= RING - h ? 1 - (RING - 1 - i) / h : 0; }

  // ---- buffers: 6 floats per vertex that move, 4 that do not (u, v, metres along the chord, kind) ----
  _layout() {
    const { nv, V, chord, battens } = this, aux = [], idx = [], range = {};
    const begin = (name) => { range[name] = { first: idx.length, v0: aux.length / 4 }; }, close = (name) => { range[name].count = idx.length - range[name].first; };
    const quads = (base, across, along, ring) => { for (let j = 0; j + 1 < along; j++) for (let i = 0; i + (ring ? 0 : 1) < across; i++) { const a = base + j * across + i, b = base + j * across + ((i + 1) % across); idx.push(a, b, a + across, b, b + across, a + across); } };
    begin('cloth');
    this.U = Array.from({ length: NU }, (_, i) => { const e = i / (NU - 1); return e * (0.8 + 0.2 * e); }); // closer at the luff
    for (let j = 0; j < nv; j++) for (let i = 0; i < NU; i++) aux.push(this.U[i], V[j], this.U[i] * chord[j], KIND.cloth);
    quads(0, NU, nv, false); close('cloth');
    begin('sleeve');
    let b0 = aux.length / 4;
    for (let j = 0; j < nv; j++) for (let i = 0; i < RING; i++) aux.push(i / RING, V[j], this.sleeveEnd[j] * this.along(i), KIND.sleeve);
    quads(b0, RING, nv, true); close('sleeve');
    begin('mast');
    b0 = aux.length / 4; this.mastRows = 26;
    for (let j = 0; j < this.mastRows; j++) for (let i = 0; i < 10; i++) aux.push(i / 10, j / (this.mastRows - 1), 0, KIND.mast);
    quads(b0, 10, this.mastRows, true); close('mast');
    begin('battens');
    this.battenCols = 13;
    for (const v of battens) { b0 = aux.length / 4; for (let j = 0; j < this.battenCols; j++) for (let i = 0; i < 6; i++) aux.push(i / 6, v, j / (this.battenCols - 1), j >= this.battenCols - 2 ? KIND.cap : KIND.batten); quads(b0, 6, this.battenCols, true); }
    close('battens');
    begin('lines');
    this.lineCols = 15; this.lineCount = 3; // two harness lines, uphaul
    for (let n = 0; n < this.lineCount; n++) { b0 = aux.length / 4; for (let j = 0; j < this.lineCols; j++) for (let i = 0; i < 6; i++) aux.push(i / 6, n, j / (this.lineCols - 1), KIND.line); quads(b0, 6, this.lineCols, true); }
    close('lines');
    this.range = range; this.aux = new Float32Array(aux); this.indices = new Uint16Array(idx); this.vertexCount = aux.length / 4;
    this.data = new Float32Array(this.vertexCount * 6);
  }

  /** Write positions and normals. lines: array of polylines [[x,y,z], ...] of `lineCols` points, or null. */
  fill(lines) {
    const { data: D, nv, U, chord, rowZ, V, range, sail, state: S } = this, P = [0, 0, 0], b = [0, 0], m = [0, 0, 0];
    let o = 0;
    for (let j = 0; j < nv; j++) for (let i = 0; i < NU; i++, o += 6) { this._point(U[i], V[j], rowZ[j], chord[j], P, 0); D[o] = P[0]; D[o + 1] = P[1]; D[o + 2] = P[2]; }
    // Normals from neighbours: right for any shape the terms above add up to.
    for (let j = 0; j < nv; j++) for (let i = 0; i < NU; i++) {
      const a = (j * NU + Math.max(i - 1, 0)) * 6, e = (j * NU + Math.min(i + 1, NU - 1)) * 6, c = (Math.max(j - 1, 0) * NU + i) * 6, d = (Math.min(j + 1, nv - 1) * NU + i) * 6;
      const ux = D[e] - D[a], uy = D[e + 1] - D[a + 1], uz = D[e + 2] - D[a + 2], vx = D[d] - D[c], vy = D[d + 1] - D[c + 1], vz = D[d + 2] - D[c + 2];
      const x = vy * uz - vz * uy, y = vz * ux - vx * uz, z = vx * uy - vy * ux, l = 1 / (Math.hypot(x, y, z) || 1), q = (j * NU + i) * 6;
      D[q + 3] = x * l; D[q + 4] = y * l; D[q + 5] = z * l; // toward +y
    }
    // Sleeve: the cloth doubled round the mast, thinning out to nothing at its rear seam.
    o = range.sleeve.v0 * 6;
    const half = (RING - 4) / 2;
    for (let j = 0; j < nv; j++) {
      const v = V[j], c = chord[j], z = rowZ[j], a = S.twist * sail.twistAt(z), C = Math.cos(a), N = Math.sin(a), end = Math.min(this.sleeveEnd[j], 0.7 * c), r = this.mastR(z) * (this.race ? 1.5 : 1.12) + 0.003;
      this.mastAt(z, m); this.belly(0.0001, v, z, c, b);
      const entry = Math.atan(b[1]);
      for (let i = 0; i < RING; i++, o += 6) {
        let x, y, nx, ny;
        if (i < half || i >= RING - half) { // sides, from the rear seam forward and back again
          const e = this.along(i), side = i < half ? 1 : -1, s = end * e, t = r * Math.sqrt(1 - Math.pow(e, 1.6)) + 0.0012, u = s / Math.max(c, 1e-3);
          this.belly(u, v, z, c, b);
          const l = 1 / Math.hypot(1, b[1]); nx = -b[1] * l * side; ny = l * side; x = s + nx * t; y = b[0] + ny * t;
        } else { const h = entry + Math.PI / 2 + ((i - half + 1) / 5) * Math.PI; nx = Math.cos(h); ny = Math.sin(h); x = r * nx; y = r * ny; }
        D[o] = m[0] + x * C - y * N; D[o + 1] = m[1] + x * N + y * C; D[o + 2] = z; D[o + 3] = nx * C - ny * N; D[o + 4] = nx * N + ny * C; D[o + 5] = 0;
      }
    }
    o = range.mast.v0 * 6;
    for (let j = 0; j < this.mastRows; j++) {
      const z = lerp(0.16, this.top + 0.02, j / (this.mastRows - 1)), r = this.mastR(z) * (j === this.mastRows - 1 ? 0.5 : 1); this.mastAt(z, m);
      for (let i = 0; i < 10; i++, o += 6) { const a = (i / 10) * TAU, x = Math.cos(a), y = Math.sin(a); D[o] = m[0] + r * x; D[o + 1] = m[1] + r * y; D[o + 2] = z; D[o + 3] = x; D[o + 4] = y; D[o + 5] = 0; }
    }
    o = range.battens.v0 * 6;
    const A = [0, 0, 0], B = [0, 0, 0], T = [0, 0, 0], n = [0, 0, 0], K = this.battenCols;
    for (const v of this.battens) for (let j = 0; j < K; j++) {
      const cap = j >= K - 2, u = Math.min(1, lerp(0.05, 1, j / (K - 2))), past = j === K - 1 ? 0.028 : cap ? -0.012 : 0;
      this.point(u, v, A, 0, past); this.point(Math.min(u + 0.02, 1.0), v, B, 0, past + (u > 0.98 ? 0.02 : 0));
      for (let i = 0; i < 3; i++) T[i] = B[i] - A[i];
      const l = Math.hypot(T[0], T[1], T[2]) || 1; T[0] /= l; T[1] /= l; T[2] /= l;
      n[0] = -T[1]; n[1] = T[0]; const h = 1 / (Math.hypot(n[0], n[1]) || 1); n[0] *= h; n[1] *= h;
      const w = cap ? 0.013 : 0.0065, t = cap ? 0.006 : 0.0045;
      for (let i = 0; i < 6; i++, o += 6) { const a = (i / 6) * TAU, x = Math.cos(a), y = Math.sin(a); D[o] = A[0] + n[0] * t * x; D[o + 1] = A[1] + n[1] * t * x; D[o + 2] = A[2] + w * y; D[o + 3] = n[0] * x; D[o + 4] = n[1] * x; D[o + 5] = y; }
    }
    o = range.lines.v0 * 6;
    for (let k = 0; k < this.lineCount; k++) {
      const L = lines?.[k], r = k === 2 ? 0.0045 : 0.006;
      for (let j = 0; j < this.lineCols; j++) {
        if (!L) { for (let i = 0; i < 6; i++, o += 6) D.fill(0, o, o + 6); continue; }
        const p = L[j], a = L[Math.max(j - 1, 0)], c = L[Math.min(j + 1, this.lineCols - 1)];
        for (let i = 0; i < 3; i++) T[i] = c[i] - a[i];
        const l = Math.hypot(T[0], T[1], T[2]) || 1; T[0] /= l; T[1] /= l; T[2] /= l;
        // Any stable pair of axes across the line: y is never along it.
        let x0 = -T[2], x2 = T[0]; const h = 1 / (Math.hypot(x0, x2) || 1); x0 *= h; x2 *= h;
        const y0 = T[1] * x2, y1 = T[2] * x0 - T[0] * x2, y2 = -T[1] * x0;
        for (let i = 0; i < 6; i++, o += 6) { const q = (i / 6) * TAU, x = Math.cos(q), y = Math.sin(q); const nx = x * x0 + y * y0, ny = y * y1, nz = x * x2 + y * y2; D[o] = p[0] + r * nx; D[o + 1] = p[1] + r * ny; D[o + 2] = p[2] + r * nz; D[o + 3] = nx; D[o + 4] = ny; D[o + 5] = nz; }
      }
    }
    return D;
  }
}

// ---- drawing ------------------------------------------------------------------------------------

/** Linear colours: a main panel, b second panel, c accent, d foot and sleeve. */
export const DESIGNS = {
  wave: { a: [0.86, 0.10, 0.045], b: [0.93, 0.90, 0.82], c: [0.02, 0.05, 0.09], d: [0.022, 0.028, 0.036] },
  free: { a: [0.96, 0.36, 0.015], b: [0.012, 0.09, 0.19], c: [0.92, 0.91, 0.86], d: [0.018, 0.026, 0.038] },
  race: { a: [0.55, 0.80, 0.03], b: [0.02, 0.024, 0.03], c: [0.92, 0.92, 0.90], d: [0.02, 0.024, 0.03] },
  rsx: { a: [0.90, 0.91, 0.90], b: [0.02, 0.16, 0.50], c: [0.85, 0.05, 0.03], d: [0.03, 0.045, 0.075] },
};
export const designFor = (kit) => DESIGNS[kit.table?.id === 'rsx' ? 'rsx' : kit.sail.camber > 0.09 ? 'race' : kit.sail.area < 5.6 ? 'wave' : 'free'];

const VS = /* glsl */`
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNor; layout(location=2) in vec4 aAux;
uniform mat4 uModel, uViewProj;
out vec3 vRel, vNor, vLocal; out vec3 vAux; flat out int vKind;
void main() { vec4 w = uModel * vec4(aPos, 1.0); vRel = w.xyz; vNor = mat3(uModel) * aNor; vLocal = aPos; vAux = aAux.xyz; vKind = int(aAux.w + 0.5); gl_Position = uViewProj * w; }`;

// What the cloth is made of at a point: shared by the opaque, the window and the shadow pass.
const CLOTH = /* glsl */`
in vec3 vRel, vNor, vLocal; in vec3 vAux; flat in int vKind;
uniform float uBatten[8]; uniform int uBattens; uniform vec4 uDims; // luff, boom height above the tack, sleeve depth, race
uniform vec3 uColA, uColB, uColC, uColD;
struct Cloth { vec3 color, through; float alpha, rough, line; };
float band(float d, float half_) { float f = max(fwidth(d), 1e-5); return 1.0 - smoothstep(half_ - f * 0.5, half_ + f * 0.5, abs(d)); }
float above(float d) { float f = max(fwidth(d), 1e-5); return smoothstep(-0.5 * f, 0.5 * f, d); }
float threads(vec2 p, float pitch, float width) { // scrim of X-ply: a fine grid that fades into its mean
  vec2 q = p / pitch, f = max(fwidth(q), vec2(1e-5)), d = abs(fract(q - 0.5) - 0.5); float w = width / pitch;
  vec2 l = 1.0 - smoothstep(vec2(w * 0.5) - f * 0.5, vec2(w * 0.5) + f * 0.5 + 1e-4, d); l *= min(vec2(1.0), w / f + 0.35);
  l = mix(l, vec2(w), smoothstep(0.35, 1.1, f)); return max(l.x, l.y);
}
bool cutout() { vec2 c = vec2((vAux.y * uDims.x - uDims.y - 0.03) / 0.185, vAux.z / 0.105); return dot(c, c) < 1.0; }
Cloth clothAt() {
  float s = vAux.z, chord = s / max(vAux.x, 0.02), lee = chord - s, z = vAux.y * uDims.x;
  Cloth c; float near = 1e3, panel = 0.0;
  for (int i = 0; i < uBattens; i++) { float d = z - uBatten[i] * uDims.x; if (abs(d) < abs(near)) near = d; panel += step(0.0, d); }
  float zw = uBatten[2] * uDims.x, h = uDims.x - zw, z0 = uBatten[0] * uDims.x;
  float grid = threads(vec2(s + z, s - z) * 0.7071, 0.024, 0.0014), grid2 = threads(vec2(s, z), 0.05, 0.0016);
  // Upper sail: one broad diagonal sweep over two colours.
  float g = (z - zw) / h - 0.62 * (s / uDims.x) * 2.2 + 0.10, up = above(z - zw);
  vec3 film = mix(uColA, uColB, above(g - 0.30));
  film = mix(film, uColC, band(g - 0.30, 0.018)); film = mix(film, uColA, above(g - 0.66)); film = mix(film, uColC, band(g - 0.66, 0.010));
  // Foot: dark grid film with a wedge of the main colour toward the clew.
  float wedge = above(s - 0.30 * uDims.x + 0.9 * (z0 - z));
  vec3 foot = mix(uColD, uColA, wedge); foot = mix(foot, uColC, band(s - 0.30 * uDims.x + 0.9 * (z0 - z), 0.012));
  c.color = mix(foot, film, up); c.alpha = 1.0; c.rough = 0.36; c.line = 0.0;
  c.through = c.color * mix(0.30, 0.52, up);
  // Window: clear film from the foot batten to the second batten above the boom.
  float seam = 0.60 + 0.16 * (z - z0) / max(zw - z0, 0.1), luffStrip = uDims.z + 0.035;
  float win = above(z - z0) * (1.0 - up) * above(s - luffStrip) * above(seam * chord - s);
  // Behind the window a grid laminate in the colours of the sail carries the clew.
  float clewPart = above(z - z0) * (1.0 - up) * above(s - seam * chord), ray = above(s - seam * chord - 0.16);
  vec3 lam = mix(uColC, uColA, ray);
  c.color = mix(c.color, lam, clewPart); c.through = mix(c.through, lam * 0.42, clewPart);
  c.color = mix(c.color, uColD, (1.0 - above(s - luffStrip)) * above(z - 0.03)); c.through = mix(c.through, uColD, 1.0 - above(s - luffStrip));
  float fibre = grid * (1.0 - win) * (0.35 + 0.65 * max(clewPart, 1.0 - up));
  c.color = mix(c.color, c.color * 0.35 + 0.10, fibre * 0.7); c.through *= 1.0 - 0.6 * fibre;
  c.alpha = mix(c.alpha, 0.075 + 0.65 * grid2, win); c.color = mix(c.color, vec3(0.42, 0.50, 0.52), win); c.rough = mix(c.rough, 0.10, win);
  // Seams, batten pockets and tapes are doubled cloth.
  float e = band(s - seam * chord, 0.012) * above(z - z0) * (1.0 - up), pocket = band(near, 0.019) * above(s - uDims.z), tape = max(1.0 - above(lee - 0.022), 1.0 - above(z - 0.03 - 0.0 * s));
  float patch_ = 1.0 - above(length(vec2(lee * 0.8, (z - uDims.y) * 1.4)) - 0.17), tack = 1.0 - above(length(vec2(s * 0.8, z)) - 0.26);
  vec3 pc = mix(uColD, uColC, up * 0.0 + step(dot(film, vec3(0.33)), 0.12) * up * 0.55);
  float solid = max(max(e, pocket), max(tape, max(patch_, tack)));
  c.color = mix(c.color, mix(uColD * 1.2, pc, pocket), solid); c.through = mix(c.through, c.color * 0.10, solid); c.alpha = max(c.alpha, solid); c.rough = mix(c.rough, 0.55, solid);
  c.line = pocket;
  return c;
}`;

const FS = LIGHTING_GLSL + CLOTH + /* glsl */`
uniform float uWindow, uExposure; uniform vec3 uLineColor; out vec4 outColor;
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f); return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
void main() {
  vec3 v = normalize(-vRel), n = normalize(vNor);
  if (vKind > 0) {
    if (uWindow > 0.5) discard;
    if (vKind == 1 && cutout()) discard;
    if (dot(n, v) < 0.0) n = -n;
    vec3 c = uColD; float r = 0.7, m = 0.0;
    if (vKind == 1) { float top = above(vAux.y - 0.62); c = mix(uColD, uColA, top); c = mix(c, uColC, band(vAux.y - 0.62, 0.006)); }
    else if (vKind == 2) { float w = sin(vLocal.z * 900.0) * sin(vAux.x * 120.0); c = vec3(0.018 + 0.004 * w); r = 0.28; }
    else if (vKind == 3) { c = vec3(0.05, 0.055, 0.06); r = 0.45; }
    else if (vKind == 5) { c = vec3(0.02); r = 0.5; }
    else c = uLineColor * (0.8 + 0.2 * sin(vAux.z * 260.0 + vAux.x * 6.28));
    outColor = vec4(shadeSurface(c, r, m, n, v, vRel), 1.0); return;
  }
  if (cutout()) discard;
  Cloth c = clothAt();
  bool window = c.alpha < 0.5;
  if (window != (uWindow > 0.5)) discard;
  // Film never lies quite flat: faint creases, stronger toward clew and tack where the load runs in.
  vec2 q = vec2(vAux.z * 3.0 + 0.7 * vLocal.z, vLocal.z * 7.0 - vAux.z * 2.0);
  vec2 crease = vec2(noise(q + 0.05) - noise(q - 0.05), noise(q.yx * 1.7 + 4.0) - noise(q.yx * 1.7 + 4.1));
  n = normalize(n + (window ? 0.22 : 0.13) * vec3(crease, crease.x));
  if (dot(n, v) < 0.0) n = -n;
  float nl = dot(n, uSunDir);
  vec3 lit = n * sign(nl);                                      // the side the sun is on
  float sh = shadowAt(vRel + uSunDir * 0.015, lit);
  vec3 sun = uSunColor * abs(nl) * sh, front = mix(ambientRadiance(n), 0.5 * (uSkyColor + uWaterColor), 0.4), back = mix(ambientRadiance(-n), 0.5 * (uSkyColor + uWaterColor), 0.4);
  vec3 col = nl > 0.0 ? c.color * sun : c.through * sun * 1.25;
  col += c.color * front * 0.9 + c.through * back * 0.75;
  // Glossy film on both faces.
  vec3 h = normalize(v + uSunDir); float nh = max(dot(n, h), 0.0), nv = clamp(dot(n, v), 0.02, 1.0), a = max(c.rough * c.rough, 0.006), a2 = a * a;
  float d = a2 / pow(nh * nh * (a2 - 1.0) + 1.0, 2.0), f = 0.04 + 0.96 * pow(clamp(1.0 - dot(v, h), 0.0, 1.0), 5.0), fe = 0.045 + (1.0 - c.rough) * 0.75 * pow(1.0 - nv, 5.0);
  vec3 spec = nl > 0.0 ? uSunColor * nl * sh * f * d * 0.25 / max(nv, 0.2) : vec3(0.0);
  spec += fe * ambientRadiance(reflect(-v, n)) * (1.0 - 0.5 * c.rough);
  if (window) { float al = clamp(c.alpha + fe, 0.0, 0.9); outColor = vec4(col * c.alpha + spec, al); }
  else outColor = vec4(col + spec, 1.0);
}`;
const DEPTH_FS = CLOTH + /* glsl */`
void main() {
  if (vKind == 1 && cutout()) discard;
  if (vKind == 0) { // clear film stops a third of the light: a third of the texels, blurred by the shadow filter
    if (cutout()) discard;
    Cloth c = clothAt(); if (c.alpha < 0.5) { ivec2 p = ivec2(gl_FragCoord.xy); if ((p.x + 2 * p.y) % 4 != 0) discard; }
  }
}`;

export function createSailRenderer(gl) {
  const lit = program(gl, VS, FS, 'sail'), depth = program(gl, VS, DEPTH_FS, 'sail shadow');
  let mesh = null, vao = null, vbo = null, colors = DESIGNS.free;
  const setup = (prog, model, viewProj) => {
    const { u } = prog, s = mesh.sail, b = new Float32Array(8); b.set(mesh.battens);
    gl.useProgram(prog.p);
    gl.uniformMatrix4fv(u.uModel, false, model); gl.uniformMatrix4fv(u.uViewProj, false, viewProj);
    gl.uniform1fv(u.uBatten, b); gl.uniform1i(u.uBattens, mesh.battens.length); gl.uniform4f(u.uDims, s.luff, s.boomHeight - s.tack, mesh.sleeveEnd[0], mesh.race ? 1 : 0);
    gl.uniform3fv(u.uColA ?? null, colors.a); gl.uniform3fv(u.uColB ?? null, colors.b); gl.uniform3fv(u.uColC ?? null, colors.c); gl.uniform3fv(u.uColD ?? null, colors.d);
    gl.bindVertexArray(vao);
  };
  const part = (name) => { const r = mesh.range[name]; gl.drawElements(gl.TRIANGLES, r.count, gl.UNSIGNED_SHORT, r.first * 2); };
  return {
    setMesh(m, design) {
      const old = this.objects;
      if (old) { gl.deleteVertexArray(old.vao); for (const b of Object.values(old.buffers)) gl.deleteBuffer(b); gl.deleteBuffer(old.indexBuffer); }
      mesh = m; colors = design; vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferData(gl.ARRAY_BUFFER, m.data.byteLength, gl.DYNAMIC_DRAW);
      const all = vertexArray(gl, { 0: { buffer: vbo, size: 3, stride: 24 }, 1: { buffer: vbo, size: 3, stride: 24, offset: 12 }, 2: { data: m.aux, size: 4 } }, m.indices);
      vao = all.vao; this.objects = all;
    },
    upload() { gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferSubData(gl.ARRAY_BUFFER, 0, mesh.data); },
    drawShadow(model, viewProj) { setup(depth, model, viewProj); for (const n of ['cloth', 'mast', 'sleeve', 'battens']) part(n); gl.bindVertexArray(null); },
    drawOpaque(frame, model) {
      setup(lit, model, frame.viewProj); uploadLighting(gl, lit, frame); gl.uniform1f(lit.u.uWindow, 0); gl.uniform3f(lit.u.uLineColor, 0.75, 0.13, 0.03);
      for (const n of ['cloth', 'sleeve', 'mast', 'battens', 'lines']) part(n);
      gl.bindVertexArray(null);
    },
    drawTransparent(frame, model) {
      setup(lit, model, frame.viewProj); uploadLighting(gl, lit, frame); gl.uniform1f(lit.u.uWindow, 1);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
      part('cloth');
      gl.disable(gl.BLEND); gl.depthMask(true); gl.bindVertexArray(null);
    },
  };
}
