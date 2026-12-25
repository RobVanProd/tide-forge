// White water that stays: a world-space field around the camera in three nested windows.
//
// The field lives in the undisplaced coordinates of the sea (labels), so foam rides
// the chop without being resampled, minus one uniform wind drift that only moves the
// origin. Texels are fixed to the world and wrap around: nothing blurs or swims when the
// camera moves. Sources: the fold measure J of the drawn sea below its positive threshold, the
// roller of a breaking swell, and the wake of the board. Decay is exponential.
//
// Channels: R whitecaps, G surf, B wake, A bubbles under the surface.
//
// What is drawn: a tiling pattern with a flat histogram is cut at the local amount, so the drawn
// area fraction equals the amount, whatever the pattern looks like; for the wake it is 0.85 of the
// amount. Where the pattern gets smaller than a few pixels its histogram is no longer flat and thin
// foam is drawn too small: the wake makes up for that, thin whitecaps far away do not.
//
// DESIGN CHOICE: patterns, their scales, softness, albedos (0.5-0.9) and bumps, chosen by eye.
import { clamp, smoothstep } from '../sim/math.js';
import { G } from '../sim/spectrum.js';
import { program, texture, textureArray, bindTexture, framebuffer, layerFramebuffer, anisotropy, drawFullscreen, FULLSCREEN_VS } from './gl.js';
import { SEA_GLSL, uploadSea } from './seaGlsl.js';
import { LIP_GLSL } from './breakers.js';

/** Reads the slope maps that ocean.js draws (WaveMaps). */
export const WAVES_GLSL = /* glsl */`
uniform highp sampler2DArray uWaves;   // per tile: (hx, hy, Dxx, Dyy), (Dxy, hx^2, hy^2, hx hy)
uniform vec4 uWaveAxes, uWaveOrigin;   // label offset -> tile coordinates 0..1
vec4 waveUv(vec2 q) { vec4 a = uWaveAxes; return vec4(q.x * a.x + q.y * a.y, q.y * a.x - q.x * a.y, q.x * a.z + q.y * a.w, q.y * a.z - q.x * a.w) + uWaveOrigin; }
/** World slope and fold measure from the summed maps at attenuation a. */
vec3 waveSlope(vec4 A, float Dxy, float a) {
  float m0 = 1.0 + a * A.z, m1 = 1.0 + a * A.w, m2 = a * Dxy, J = m0 * m1 - m2 * m2;
  return vec3(vec2(m1 * A.x - m2 * A.y, m0 * A.y - m2 * A.x) * a / max(J, 0.12), J);
}
`;

// CALIBRATION.md: whitecap foam decays in 1.4-4.8 s; the threshold in sea.js is made for 3 s. DESIGN CHOICES:
// surf and wake times, drift of 2% of the wind.
const DECAY = { cap: 3, surf: 9, wake: 3.5, air: 6 }, DRIFT = 0.02;
const GRID = { low: [256, [0.25, 1.5, 8]], medium: [512, [0.125, 0.75, 4]], high: [512, [0.125, 0.75, 4]] };
const PERIOD = 4.4; // m, one repeat of the pattern
export const LEVELS = 3;

// Waves made by the hull: a damped wave equation on a small window that moves with the camera. One wave
// speed for all lengths, so a fast board draws the narrow V of a planing wake but no Kelvin
// pattern. Only the look of the water: the hull does not feel it. DESIGN CHOICES throughout.
const WN = 256, WCELL = 0.2, WSPEED = 1.7, WDAMP = 0.9;
const WAVE_FS = /* glsl */`
in vec2 vUv; out vec4 o;
uniform highp sampler2D uPrev; uniform vec4 uWin, uMove, uPush[2]; // window centre uv, width; previous centre; segment, half width, push
uniform vec3 uStep;                                              // (c dt / dx)^2, damping, inverse cell
vec2 at(ivec2 p) { return texelFetch(uPrev, p & ${WN - 1}, 0).xy; }
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy); vec2 off = vUv - uWin.xy; off -= floor(off + 0.5);
  vec2 q = off * uWin.z, old = abs(off - uMove.xy); float rim = max(abs(off.x), abs(off.y));
  if (max(old.x, old.y) > 0.49) { o = vec4(0.0); return; }
  vec2 m = at(c); float e = at(c + ivec2(1, 0)).x, w = at(c - ivec2(1, 0)).x, n = at(c + ivec2(0, 1)).x, s = at(c - ivec2(0, 1)).x;
  float h = m.x + (m.x - m.y) * uStep.y + uStep.x * (e + w + n + s - 4.0 * m.x);
  if (uPush[1].y != 0.0) {
    vec2 a = uPush[0].xy, ab = uPush[0].zw - a; float t = clamp(dot(q - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0), d = length(q - a - ab * t);
    h = mix(h, uPush[1].y, 0.6 * smoothstep(uPush[1].x + 0.15, uPush[1].x - 0.1, d));
  }
  h *= 1.0 - 0.25 * smoothstep(0.40, 0.49, rim);   // leaves quietly instead of coming back on the other side
  o = vec4(h, m.x, vec2(e - w, n - s) * 0.5 * uStep.z);
}`;
class WakeWaves {
  constructor(gl, caps) {
    this.gl = gl; this.prog = program(gl, FULLSCREEN_VS, WAVE_FS, 'wake waves');
    this.tex = [0, 1].map(() => texture(gl, WN, WN, null, { ...caps.hdr, wrap: gl.REPEAT })); this.fb = this.tex.map((t) => framebuffer(gl, t));
    this.on = caps.half; this.reset();
  }
  reset() { this.c = null; this.t = 0; this.live = false; }
  /** `seg` = {a, b, w, push} in labels, or null. Fixed step 1/60 s, so the pattern does not depend on the frame rate. */
  update(cam, t, seg) {
    if (!this.on) return;
    const { gl, prog: { p, u } } = this, H = 1 / 60;
    if (!this.c || t < this.t || t - this.t > 0.5) {
      this.t = t; this.c = null;
      for (const f of this.fb) { gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
    }
    const c = [Math.round(cam[0] / WCELL), Math.round(cam[1] / WCELL)], W = WN * WCELL, f = (v) => v - Math.floor(v);
    if (!this.c) this.c = c;
    const n = Math.min(6, Math.floor((t - this.t) / H + 1e-6));
    if (!n) return;
    gl.useProgram(p); gl.viewport(0, 0, WN, WN); gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    gl.uniform3f(u.uStep, (WSPEED * H / WCELL) ** 2, Math.exp(-WDAMP * H), 1 / WCELL);
    for (let i = 0; i < n; i++) {
      gl.uniform4f(u.uWin, f(c[0] / WN), f(c[1] / WN), W, 0);
      gl.uniform4f(u.uMove, (this.c[0] - c[0]) / WN, (this.c[1] - c[1]) / WN, 0, 0);
      const ox = c[0] * WCELL, oy = c[1] * WCELL, k0 = i / n, k1 = (i + 1) / n, at = (a, b, k) => a + (b - a) * k;
      if (seg) gl.uniform4fv(u.uPush, [at(seg.a[0], seg.b[0], k0) - ox, at(seg.a[1], seg.b[1], k0) - oy, at(seg.a[0], seg.b[0], k1) - ox, at(seg.a[1], seg.b[1], k1) - oy, seg.w, seg.push, 0, 0]);
      else gl.uniform4fv(u.uPush, [0, 0, 0, 0, 0, 0, 0, 0]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb[1]); bindTexture(gl, 0, this.tex[0], u.uPrev); drawFullscreen(gl);
      this.tex.reverse(); this.fb.reverse(); this.c = c;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.t += n * H; if (t - this.t > H) this.t = t; this.live = this.live || !!seg;
  }
  upload(prog, unit, cam) {
    const gl = this.gl, W = WN * WCELL, f = (v) => v - Math.floor(v);
    bindTexture(gl, unit, this.tex[0], prog.u.uWakeWaves);
    gl.uniform4f(prog.u.uWakeAt ?? null, f(cam[0] / W), f(cam[1] / W), 1 / W, this.live ? 1 : 0);
  }
}

export const FOAM_GLSL = /* glsl */`
uniform highp sampler2DArray uFoam; uniform sampler2D uFoamPattern;
uniform vec4 uFoamLevel[${LEVELS}];  // camera in texture coordinates, 1 / width, half width
uniform vec4 uFoamAxes;    // wind direction, 1 / period along and across
uniform vec4 uFoamShift;   // pattern origin of the fine and the coarse lookup
uniform vec4 uFoamWide;    // the same for the streaks and for foam seen from far away
uniform float uFoamStreak; // how strongly foam gathers in lines down the wind
uniform vec4 uFoamFar;     // mean cover beyond the field, travel direction of the roller, its 1 / period
uniform vec4 uFoamRoll;    // the same pattern carried by the roller, two scales
uniform vec4 uFoamLace;    // pattern of the foam a breaker leaves, drawn out along its way: 1 / period along and across, origin
struct FoamSurface { float cover; vec3 albedo; float pattern; vec2 bump; float open; float blur; vec2 churn; };
vec4 foamField(vec2 q, float dist) {
  float m = max(abs(q.x), abs(q.y)); vec2 dx = dFdx(q), dy = dFdy(q);
  vec3 w = smoothstep(vec3(0.8), vec3(0.97), m / vec3(uFoamLevel[0].w, uFoamLevel[1].w, uFoamLevel[2].w));
  vec4 f = vec4(0.0);
  if (w.x < 1.0) f += (1.0 - w.x) * textureGrad(uFoam, vec3(q * uFoamLevel[0].z + uFoamLevel[0].xy, 0.0), dx * uFoamLevel[0].z, dy * uFoamLevel[0].z);
  if (w.x > 0.0 && w.y < 1.0) f += w.x * (1.0 - w.y) * textureGrad(uFoam, vec3(q * uFoamLevel[1].z + uFoamLevel[1].xy, 1.0), dx * uFoamLevel[1].z, dy * uFoamLevel[1].z);
  if (w.y > 0.0 && w.z < 1.0) f += w.y * (1.0 - w.z) * textureGrad(uFoam, vec3(q * uFoamLevel[2].z + uFoamLevel[2].xy, 2.0), dx * uFoamLevel[2].z, dy * uFoamLevel[2].z);
  if (w.z > 0.0) { // beyond the field: the mean cover with a texture that averages out by itself
    vec2 a = vec2(dot(q, uFoamAxes.xy), dot(q, vec2(-uFoamAxes.y, uFoamAxes.x))) * uFoamAxes.zw;
    f.r += w.z * uFoamFar.x * 2.0 * texture(uFoamPattern, vec2(a.x + 2.0 * a.y, a.y - 2.0 * a.x) * 0.125 + uFoamShift.zw).r;
  }
  return f;
}
/** Share of a flat-histogram pattern v covered at amount a: its mean over v is a. Bytes stand for the middle
 *  of their 1/256, or the top one would show without any foam. */
float foamCut(float a, float v, float soft) { v = v * 0.99609375 + 0.001953; float w = min(soft, min(a, 1.0 - a)) + 1e-4; return smoothstep(1.0 - a - w, 1.0 - a + w, v); }
/** A mixture of two independent flat patterns, made flat again: its distribution function. t = share of the second. */
float foamMix(float u, float v, float t) {
  float x = mix(u, v, t), a = min(t, 1.0 - t) + 1e-3, b = 1.0 - a, y = 1.0 - x;
  return x < a ? x * x / (2.0 * a * b) : x > b ? 1.0 - y * y / (2.0 * a * b) : (2.0 * x - a) / (2.0 * b);
}
/** Foam gathers in lines a metre wide and tens of metres long where the wind blows hard. Mean 1. */
float foamLines(float s) { return 1.0 + uFoamStreak * (2.0 * s - 1.0); }
FoamSurface foamSurface(vec2 q, vec4 f, float roller, float dist, vec2 dir) {
  FoamSurface o;
  vec2 w = vec2(dot(q, uFoamAxes.xy), dot(q, vec2(-uFoamAxes.y, uFoamAxes.x))) * uFoamAxes.zw;
  vec4 p = texture(uFoamPattern, 2.0 * (w + uFoamShift.xy)), b = texture(uFoamPattern, vec2(w.x + 2.0 * w.y, w.y - 2.0 * w.x) * 0.125 + uFoamShift.zw);
  // Where the pattern is smaller than a pixel only its mean is left.
  vec2 foot = max(abs(dFdx(w)), abs(dFdy(w))); float blur = smoothstep(0.07, 0.3, max(foot.x, foot.y));
  float lines = foamLines(texture(uFoamPattern, w * vec2(0.0625, 0.5) + uFoamWide.xy).r), vary = mix(lines, 1.0, smoothstep(0.3, 1.0, max(foot.x * 0.12, foot.y)));
  float caps = clamp(f.r * vary, 0.0, 1.0), wake = clamp(f.b * mix(vary, 1.0, 0.85), 0.0, 1.0), surf = clamp(f.g, 0.0, 1.0);
  // Near by one sees that the edges are ragged and the patches full of holes. Mixing a finer copy in keeps the area.
  vec4 k = vec4(0.5); float near = smoothstep(30.0, 6.0, dist);
  if (wake > 0.004 || (near > 0.0 && caps + surf > 0.004)) k = textureGrad(uFoamPattern, (w + uFoamShift.xy) * 5.0, 5.0 * dFdx(w), 5.0 * dFdy(w));
  float cr = foamCut(caps, foamMix(p.r, k.r, 0.30 * near), 0.10), cb = 0.0;
  if (blur > 0.0) { // eight times larger patches while those still fill a pixel
    float far = smoothstep(0.5, 2.0, max(foot.x, foot.y));
    cr = mix(cr, mix(foamCut(caps, texture(uFoamPattern, 0.25 * w + uFoamWide.zw).r, 0.2), caps, far), blur);
  }
  o.churn = (p.ba - 0.5) * 0.5 * (0.8 * min(f.b * 2.0, 1.0) + 0.5 * f.a) * (1.0 - blur);
  if (wake > 0.004) { // finer than a breaking wave: the eddies are as small as the board
    // A pattern smaller than a few pixels is no longer flat and small amounts would vanish: larger patches take
    // over, then the bare amount. The footprint counts as the anisotropic filter sees it.
    float lx = length(dFdx(w)), ly = length(dFdy(w)), px = max(min(lx, ly), 0.125 * max(lx, ly));
    cb = 0.85 * mix(mix(foamCut(wake, k.r, 0.42), foamCut(wake, p.r, 0.42), smoothstep(0.001, 0.0025, px)), wake, smoothstep(0.0018, 0.008, px));
  }
  float lace = b.r;
  if (surf > 0.004) lace = texture(uFoamPattern, vec2(dot(q, uFoamFar.yz), dot(q, vec2(-uFoamFar.z, uFoamFar.y))) * uFoamLace.xy + uFoamLace.zw + 0.3 * (b.ba - 0.5)).r; // bent by the large pattern, or the streaks would stand in rows
  float cg = mix(foamCut(surf, foamMix(foamMix(lace, p.r, 0.35 + 0.15 * surf), k.r, 0.22 * near), 0.14), surf, blur);
  o.cover = 1.0 - (1.0 - cr) * (1.0 - cb) * (1.0 - cg);
  o.blur = blur; o.pattern = p.r; o.open = p.g; o.bump = (p.ba - 0.5) * 1.6 * (1.0 - blur);
  o.albedo = vec3(0.70, 0.71, 0.72) * (0.70 + 0.45 * p.g);
  if (roller > 0.01) {
    // The roller is a tumbling bank of foam that travels with the wave: its texture moves with it.
    vec2 r = vec2(dot(q, uFoamFar.yz), dot(q, vec2(-uFoamFar.z, uFoamFar.y))) * uFoamFar.w;
    vec4 t = texture(uFoamPattern, r * vec2(1.7, 0.8) + uFoamRoll.xy), t2 = texture(uFoamPattern, r * vec2(0.5, 0.21) + uFoamRoll.zw);
    float lump = 0.55 * t2.g + 0.45 * t.g;
    float c = smoothstep(0.08, 0.42, roller + 0.35 * (mix(t.r, t2.r, 0.5) - 0.5));
    o.cover = max(o.cover, c);
    vec2 bump = ((t.ba - 0.5) * 3.0 + (t2.ba - 0.5) * 4.2) * (1.0 - 0.5 * blur);
    o.bump = mix(o.bump, bump.x * uFoamFar.yz + bump.y * vec2(-uFoamFar.z, uFoamFar.y), c);
    o.open = mix(o.open, lump, c);
    o.albedo = mix(o.albedo, vec3(0.80, 0.81, 0.82) * (0.45 + 0.75 * lump), c);
  }
  return o;
}
`;

const UPDATE_FS = SEA_GLSL + WAVES_GLSL + LIP_GLSL + /* glsl */`
in vec2 vUv; out vec4 o;
uniform highp sampler2DArray uPrev; uniform int uLevel;
uniform vec4 uWindow;     // window centre in texture coordinates, width, 0
uniform vec4 uCentre;     // window centre relative to the camera; previous centre relative to it
uniform vec4 uKeep;       // decay factors over this step
uniform vec4 uTrack[2];   // wake: segment ends (labels, camera-relative); half width, strength, centre strength, 0
uniform vec4 uSeed;       // depth beyond which no swell breaks; spreading per step
uniform vec3 uRun;        // travel of a crest between samples, number of samples
float hash(vec2 p) { uvec2 v = uvec2(ivec2(p)) * uvec2(1597334673u, 3812015801u); uint n = (v.x ^ v.y) * 1597334673u; n ^= n >> 15; n *= 2246822519u; n ^= n >> 13; return float(n >> 8) / 16777216.0; }
void main() {
  vec2 off = vUv - uWindow.xy; off = (off - floor(off + 0.5)) * uWindow.z;  // from the window centre, m
  vec2 q = off + uCentre.xy, old = abs(off - uCentre.zw);
  ivec2 c = ivec2(gl_FragCoord.xy); int M = textureSize(uPrev, 0).x - 1;
  vec4 f = texelFetch(uPrev, ivec3(c, uLevel), 0);
  if (uSeed.y > 0.0) f += uSeed.y * vec4(1.0, 1.0, 2.0, 1.0) * (texelFetch(uPrev, ivec3((c.x + 1) & M, c.y, uLevel), 0) + texelFetch(uPrev, ivec3((c.x - 1) & M, c.y, uLevel), 0)
    + texelFetch(uPrev, ivec3(c.x, (c.y + 1) & M, uLevel), 0) + texelFetch(uPrev, ivec3(c.x, (c.y - 1) & M, uLevel), 0) - 4.0 * f);
  f *= uKeep;
  if (max(old.x, old.y) >= 0.5 * uWindow.z) f = vec4(0.0);                 // new to the window
  float depth = seaDepth(q);
  if (depth <= 0.0) { o = vec4(0.0); return; }
  vec3 cell = seaCell(dot(q, uSeaShore.xy)); int j = int(cell.x);
  float att = mix(texelFetch(uSeaTable, ivec2(j, 0), 0).y, texelFetch(uSeaTable, ivec2(j + 1, 0), 0).y, cell.y);
  // A crest crosses several texels between two steps. Looking downwind now shows roughly what stood here a
  // moment ago, so the track is laid without gaps.
  float cap = 0.0, roll = 0.0;
  for (int k = 0; k < int(uRun.z); k++) {
    vec4 uv = waveUv(q + uRun.xy * float(k));
    vec4 A = textureLod(uWaves, vec3(uv.xy, 0.0), 0.0) + textureLod(uWaves, vec3(uv.zw, 2.0), 0.0);
    float Dxy = textureLod(uWaves, vec3(uv.xy, 1.0), 0.0).x + textureLod(uWaves, vec3(uv.zw, 3.0), 0.0).x;
    cap = max(cap, 1.0 - seaStep(uSeaChop.z - uSeaChop.w, uSeaChop.z + uSeaChop.w, waveSlope(A, Dxy, att).z));
  }
  if (uSeaSurf.x > 0.5 && depth < uSeed.x) { SeaInfo i; i.velocity = vec3(0.0); vec3 s; seaSwell(q, s, i); roll = whiteWater(i); }
  float wake = 0.0, torn = 0.0;
  if (uTrack[1].y > 0.0) {
    vec2 a = uTrack[0].xy, ab = uTrack[0].zw - a; float l2 = max(dot(ab, ab), 1e-6), h = clamp(dot(q - a, ab) / l2, 0.0, 1.0);
    vec2 r = q - a - ab * h; float d = length(r), px = uWindow.z / float(textureSize(uPrev, 0).x);
    float n = hash(gl_FragCoord.xy + float(uLevel) * 71.0), soft = max(0.08, px * 0.6), w = uTrack[1].x + 0.05 * (n - 0.5);
    float share = min(1.0, 2.0 * uTrack[1].x / px);                          // coarse levels see a thinner share of the texel
    float e = (d - w) / soft, rail = exp(-e * e), mid = smoothstep(w + soft, 0.0, d);
    wake = share * uTrack[1].y * max(rail * (0.55 + 0.45 * n), mid * uTrack[1].z * (0.45 + 0.7 * n));
    torn = share * uTrack[1].y * smoothstep(w + 0.2, w - 0.1, d);
  }
  o = max(f, vec4(cap, roll, wake, max(max(0.75 * cap, roll), 0.7 * torn)));
}`;

const COVER_FS = SEA_GLSL + FOAM_GLSL + /* glsl */`
in vec2 vUv; out vec4 o; uniform vec4 uCentre;
void main() {
  // Every pixel looks at its own point of the middle window; derivatives here mean nothing, so the
  // pattern is cut at full resolution.
  vec2 q = uCentre.xy + (vUv - 0.5) * uCentre.z;
  vec4 f = textureLod(uFoam, vec3(q * uFoamLevel[1].z + uFoamLevel[1].xy, 1.0), 0.0);
  vec2 w = vec2(dot(q, uFoamAxes.xy), dot(q, vec2(-uFoamAxes.y, uFoamAxes.x))) * uFoamAxes.zw;
  float v = textureLod(uFoamPattern, 2.0 * (w + uFoamShift.xy), 0.0).r, b = textureLod(uFoamPattern, w * vec2(0.0625, 0.5) + uFoamWide.xy, 0.0).r;
  bool open = seaDepth(q) > uCentre.w && f.g < 0.01;
  o = vec4(foamCut(clamp(f.r * foamLines(b), 0.0, 1.0), v, 0.1), f.r, open ? 1.0 : 0.0, 1.0);
}`;

/** Tiling foam pattern, 512 x 512: R lace with a flat histogram (large where foam survives longest), G height, BA slope. */
export function foamPattern(N = 512) {
  const hash = (x, y, s) => { let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(s, 2147483647); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
  const value = (x, y, m, s) => { // periodic value noise with m cells
    const u = x * m, v = y * m, i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j, w = a * a * (3 - 2 * a), z = b * b * (3 - 2 * b);
    const at = (p, q) => hash(((p % m) + m) % m, ((q % m) + m) % m, s);
    return (at(i, j) * (1 - w) + at(i + 1, j) * w) * (1 - z) + (at(i, j + 1) * (1 - w) + at(i + 1, j + 1) * w) * z;
  };
  const F = [0, 0];
  const cells = (x, y, m, s) => { // two nearest feature points
    const u = x * m, v = y * m, i = Math.floor(u), j = Math.floor(v);
    let d1 = 9, d2 = 9;
    for (let q = -1; q <= 1; q++) for (let p = -1; p <= 1; p++) {
      const a = (((i + p) % m) + m) % m, b = (((j + q) % m) + m) % m, dx = i + p + hash(a, b, s) - u, dy = j + q + hash(a, b, s + 1) - v, d = dx * dx + dy * dy;
      if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
    }
    F[0] = Math.sqrt(d1); F[1] = Math.sqrt(d2);
  };
  const lace = new Float32Array(N * N), high = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x0 = i / N, y0 = j / N;
    const x = x0 + 0.045 * (value(x0, y0, 6, 11) - 0.5) + 0.02 * (value(x0, y0, 17, 12) - 0.5), y = y0 + 0.045 * (value(x0, y0, 6, 13) - 0.5) + 0.02 * (value(x0, y0, 17, 14) - 0.5);
    cells(x, y, 9, 1); const e1 = 1 - Math.min(1, (F[1] - F[0]) * 1.5);
    cells(x, y, 21, 3); const e2 = 1 - Math.min(1, (F[1] - F[0]) * 1.4);
    cells(x, y, 47, 5); const e3 = 1 - Math.min(1, (F[1] - F[0]) * 1.2), dome = 1 - Math.min(1, F[0]);
    const big = value(x, y, 4, 21) * 0.6 + value(x, y, 9, 22) * 0.4;
    lace[j * N + i] = e1 * 0.42 + e2 * 0.3 + e3 * 0.12 + big * 0.62;
    high[j * N + i] = 0.35 * dome + 0.3 * e2 + 0.25 * big + 0.2 * e1;
  }
  const flat = (a) => { // histogram equalisation by rank
    const s = Float32Array.from(a).sort(), out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) { let lo = 0, hi = s.length; while (lo < hi) { const m = (lo + hi) >> 1; if (s[m] < a[i]) lo = m + 1; else hi = m; } out[i] = (lo + 0.5) / s.length; }
    return out;
  };
  const L = flat(lace), data = new Uint8Array(N * N * 4), at = (i, j) => high[((j + N) % N) * N + ((i + N) % N)];
  let lo = Infinity, hi = -Infinity; for (const h of high) { lo = Math.min(lo, h); hi = Math.max(hi, h); }
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const p = j * N + i, q = 4 * p;
    data[q] = Math.min(255, Math.floor(L[p] * 256)); data[q + 1] = 255 * (high[p] - lo) / (hi - lo);
    data[q + 2] = clamp(127.5 + 900 * (at(i - 1, j) - at(i + 1, j)) * 0.5, 0, 255); data[q + 3] = clamp(127.5 + 900 * (at(i, j - 1) - at(i, j + 1)) * 0.5, 0, 255);
  }
  return { N, data };
}
let shared = null;

export class Foam {
  constructor(gl, caps, quality) {
    this.gl = gl; this.caps = caps;
    this.prog = program(gl, FULLSCREEN_VS, UPDATE_FS, 'foam');
    this.coverProg = null; this.waves = new WakeWaves(gl, caps);
    const p = shared ??= foamPattern();
    this.pattern = texture(gl, p.N, p.N, p.data, { wrap: gl.REPEAT, mips: true }); anisotropy(gl, caps, 8);
    this.level = Array.from({ length: LEVELS }, () => ({ c: null, was: [0, 0], t: 0, uniforms: new Float32Array(4) }));
    this.levels = new Float32Array(4 * LEVELS); this.turn = 0; this.track = []; this.setQuality(quality);
  }
  setQuality(q) {
    const gl = this.gl, [N, cells] = GRID[q] ?? GRID.medium;
    if (this.N === N) return;
    if (this.array) { gl.deleteTexture(this.array); gl.deleteTexture(this.work); gl.deleteFramebuffer(this.fb); }
    this.N = N; this.cells = cells;
    this.array = textureArray(gl, N, LEVELS, { internal: this.caps.hdr.internal, mips: true }); anisotropy(gl, this.caps, 8, gl.TEXTURE_2D_ARRAY);
    this.work = texture(gl, N, N, null, { ...this.caps.hdr, filter: gl.NEAREST, wrap: gl.REPEAT });
    this.fb = framebuffer(gl, this.work);
    this.reset();
  }
  setWorld(sea, wind, maps) {
    this.sea = sea; this.wind = wind; this.maps = maps;
    const d = DRIFT * wind.U10;
    this.drift = [d * Math.cos(wind.dirTo), d * Math.sin(wind.dirTo)];
    // Foam is drawn out along the wind as it blows harder. DESIGN CHOICE: up to 2.2 times at 16 m/s.
    this.stretch = 1 + 1.2 * clamp((wind.U10 - 6) / 10, 0, 1);
    this.reset();
  }
  reset() { for (const l of this.level) l.c = null; this.wake = null; this.track = []; this.primed = false; this.waves.reset(); }

  /** Advance the field to time t. The first call after a reset runs the sea backwards in time for
   *  a few seconds of history, so a new world does not start without whitecaps. */
  update(frame) {
    const t = frame.time;
    if (!this.primed) {
      this.primed = true;
      for (let a = 5.6; a > 0.01; a -= 0.4) { this.prime?.(t - a); for (let n = 0; n < LEVELS; n++) this._step(frame, n, t - a, null); }
      this.prime?.(t);
    }
    this._wake(frame, t);
    // One window per frame: the near one every other frame, the wide ones every fourth. After a gap in the drawing
    // all of them at once, or each would catch up in a frame of its own and be seen to jump.
    const n = this.turn++ & 3, due = n & 1 ? 0 : n >> 1 ? 2 : 1;
    for (let l = 0; l < LEVELS; l++) if (l === due || t - this.level[l].t > 0.5) this._step(frame, l, t, this.track);
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.array); gl.generateMipmap(gl.TEXTURE_2D_ARRAY); gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    if (this.track.length > 6) this.track.splice(0, this.track.length - 6);
  }
  _wake(frame, t) {
    const craft = frame.world.craft, b = craft?.pose?.board, info = craft?.info;
    if (!b || !info) return;
    const [w, x, y, z] = b.q, up = 1 - 2 * (x * x + y * y), wet = info.wettedLength ?? 1;
    // Water leaves the hull at the tail; the label under it is where the foam is laid.
    this.sea.elevation(b.p[0], b.p[1], t);
    const p = [this.sea.p0x ?? b.p[0], this.sea.p0y ?? b.p[1]], v = info.speed ?? 0, on = !info.airborne && wet > 0.03 && up > 0.3;
    const last = this.wake, jump = last && Math.hypot(p[0] - last.p[0], p[1] - last.p[1]) > 8;
    // DESIGN CHOICE: next to nothing at walking pace, a white trail from planing speed on, full at 7 m/s.
    if (last && !jump && on && last.on && t > last.t) this.track.push({ a: last.p, b: p, t0: last.t, t1: t, w: 0.4 * (frame.table?.tail ?? 0.42), s: 0.95 * smoothstep(1.5, 7, v), mid: 0.9 });
    // The hull presses the water down along its wetted length; the centre of that is ahead of the tail.
    const moved = last && !jump && t > last.t, l = 0.5 * wet, hx = 1 - 2 * (y * y + z * z), hy = 2 * (x * y + w * z), push = on ? -0.015 - 0.015 * clamp(v / 8, 0, 1) : 0;
    this.waves.update(frame.camPos, t, moved && on && last.on ? { a: [last.p[0] + hx * l, last.p[1] + hy * l], b: [p[0] + hx * l, p[1] + hy * l], w: 0.24, push } : null);
    if (!last || t !== last.t) this.wake = { p, on, t };
  }
  _step(frame, n, t, track) {
    const { gl, prog, N } = this, { u } = prog, L = this.level[n], cell = this.cells[n], cam = frame.camPos, W = N * cell;
    const fx = cam[0] - this.drift[0] * t, fy = cam[1] - this.drift[1] * t; // camera in the drifting frame
    const c = [Math.round(fx / cell), Math.round(fy / cell)], fresh = !L.c, dt = fresh ? 0 : t - L.t;
    if (dt < 0) { this.reset(); return; }
    if (!fresh && dt === 0 && c[0] === L.c[0] && c[1] === L.c[1]) return;
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    uploadSea(gl, prog, this.sea, { origin: cam, t });
    this.maps.upload(prog, 0, cam[0], cam[1]);
    bindTexture(gl, 1, this.array, u.uPrev, gl.TEXTURE_2D_ARRAY);
    gl.uniform1i(u.uLevel, n);
    const wrap = (v) => v - Math.floor(v);
    gl.uniform4f(u.uWindow, wrap(c[0] / N), wrap(c[1] / N), W, 0);
    const o = fresh ? [1e7, 0] : [(L.c[0] - c[0]) * cell, (L.c[1] - c[1]) * cell];
    gl.uniform4f(u.uCentre, c[0] * cell - fx, c[1] * cell - fy, o[0], o[1]);
    // Foam spreads by turbulence, 0.03 m2/s, the trail of the board twice as fast; breaking needs a depth below about twice the largest wave. DESIGN CHOICES.
    gl.uniform4f(u.uSeed, 2.6 * (this.sea.Hs.swell || 0) + 1, n === 0 ? Math.min(0.12, 0.03 * dt / (cell * cell)) : 0, 0, 0);
    // DESIGN CHOICE: breaking crests run at 0.7 of the speed of the spectral peak, sampled every 0.4 m.
    const run = (0.7 * G / this.sea.windSea.wp) * dt, many = clamp(Math.ceil(run / 0.4), 1, 6), w = this.wind.dirTo;
    gl.uniform3f(u.uRun, (run / many) * Math.cos(w), (run / many) * Math.sin(w), many);
    gl.uniform4f(u.uKeep, Math.exp(-dt / DECAY.cap), Math.exp(-dt / DECAY.surf), Math.exp(-dt / DECAY.wake), Math.exp(-dt / DECAY.air));
    // One segment from the oldest unseen point to the newest: at most four frames of travel.
    const T = track?.filter((s) => s.t1 > L.t + 1e-9), seg = T?.length ? { ...T[T.length - 1], a: T[0].a } : null;
    if (seg) gl.uniform4fv(u.uTrack, [seg.a[0] - cam[0], seg.a[1] - cam[1], seg.b[0] - cam[0], seg.b[1] - cam[1], seg.w, seg.s, seg.mid, 0]);
    else gl.uniform4fv(u.uTrack, [0, 0, 0, 0, 0, 0, 0, 0]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb); gl.viewport(0, 0, N, N);
    drawFullscreen(gl);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.array);
    gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, n, 0, 0, N, N);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    L.c = c; L.t = t;
  }
  /** Uniforms of FOAM_GLSL; two units from `unit`. */
  upload(prog, unit, cam, t) {
    const { gl, wind } = this, { u } = prog, f = (v) => v - Math.floor(v), cx = Math.cos(wind.dirTo), sx = Math.sin(wind.dirTo), s = this.stretch;
    for (let n = 0; n < LEVELS; n++) {
      const W = this.N * this.cells[n];
      this.levels.set([f((cam[0] - this.drift[0] * t) / W), f((cam[1] - this.drift[1] * t) / W), 1 / W, W / 2], 4 * n);
    }
    bindTexture(gl, unit, this.array, u.uFoam, gl.TEXTURE_2D_ARRAY); bindTexture(gl, unit + 1, this.pattern, u.uFoamPattern);
    gl.uniform4fv(u.uFoamLevel, this.levels);
    const x = cam[0] - this.drift[0] * t, y = cam[1] - this.drift[1] * t, a = (x * cx + y * sx) / (PERIOD * s), b = (y * cx - x * sx) / PERIOD;
    gl.uniform4f(u.uFoamAxes, cx, sx, 1 / (PERIOD * s), 1 / PERIOD);
    gl.uniform4f(u.uFoamShift, f(a), f(b), f((a + 2 * b) * 0.125), f((b - 2 * a) * 0.125));
    gl.uniform4f(u.uFoamWide, f(a * 0.0625), f(b * 0.5), f(a * 0.25), f(b * 0.25));
    // DESIGN CHOICE: windrows appear above about 6 m/s and are clear at 15 m/s.
    gl.uniform1f(u.uFoamStreak, 0.3 + 0.65 * clamp((wind.U10 - 6) / 9, 0, 1));
    const sw = this.sea.swell, dir = sw ? this.sea.venue.shoreDir + sw.rel * 0.35 : 0, dx = Math.cos(dir), dy = Math.sin(dir), k = 1 / 5.2;
    // Rollers travel near sqrt(g d) with d about 2.5 m; one speed for all of them, DESIGN CHOICE.
    gl.uniform4f(u.uFoamFar, this.sea.whitecap?.cover ?? 0, dx, dy, k);
    const l = (cam[0] * dx + cam[1] * dy - 5 * t) * k, m = (cam[1] * dx - cam[0] * dy) * k;
    // DESIGN CHOICE: the foam a breaker leaves lies in streaks 1.8 times as long as they are wide, along its way.
    const along = x * dx + y * dy, across = y * dx - x * dy;
    gl.uniform4f(u.uFoamLace ?? null, 1 / 11.5, 1 / 6.4, f(along / 11.5), f(across / 6.4));
    gl.uniform4f(u.uFoamRoll ?? null, f(l * 1.7), f(m * 0.8), f(l * 0.5), f(m * 0.21));
  }

  /** Drawn area fraction of whitecaps in open water (deeper than `depth`, outside the surf), measured by
   *  drawing the cut pattern over the middle window and reading it back. For tests: it stalls the GPU. */
  foamCoverage(frame, depth = 4) {
    const gl = this.gl, S = 512;
    if (!this.coverProg) { this.coverProg = program(gl, FULLSCREEN_VS, COVER_FS, 'foam cover'); this.coverTex = texture(gl, S, S, null); this.coverFb = framebuffer(gl, this.coverTex); }
    const p = this.coverProg, cam = frame.camPos;
    uploadSea(gl, p, this.sea, { origin: cam, t: frame.time }); this.upload(p, 3, cam, frame.time);
    gl.uniform4f(p.u.uCentre, 0, 0, this.N * this.cells[1] * 0.95, depth);
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.coverFb); gl.viewport(0, 0, S, S); drawFullscreen(gl);
    const d = new Uint8Array(S * S * 4); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, d); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    let a = 0, m = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i + 2] > 127) { a += d[i]; m += d[i + 1]; n++; }
    return { drawn: n ? a / n / 255 : 0, amount: n ? m / n / 255 : 0, openShare: n / (S * S), law: this.sea.whitecap?.cover ?? 0 };
  }
}
