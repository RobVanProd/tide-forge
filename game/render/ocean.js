// The drawn sea. The mesh is displaced by seaPosition from seaGlsl.js, so where it is
// dense (near the board) it is the surface the hull feels; farther out each wind-sea tile
// fades from the mesh once its waves are smaller than the cells, and lives on as slope only.
//
// Slopes for shading come from `WaveMaps`: the two wind-sea tiles and two tiles of short
// ripples, redrawn every frame into a mipmapped array that also holds second moments
// (LEAN mapping). What the mips average away is recovered as variance and goes into
// the reflection model, so nothing aliases and the horizon has the right roughness.
//
// Light: Gaussian facets give the mean visible tilt, the rough-water Fresnel term of
// CALIBRATION.md, the blur of the reflected sky and the sun glitter from one covariance.
// Body colour is a two-stream model with absorption and backscatter over a sandy bottom.
//
// Constants of the shaders below. Textbook optics of water with index 1.34: 0.02, 0.746, 0.5565, 0.254,
// 0.54 = transmission / n^2, 0.93 of the sky light goes in, reflectance 0.33 b / (a + b).
// DESIGN CHOICE: everything else that only sets a look: how streaks modulate the ripples (0.9), the darkening of
// second bounces (0.55), the width of the reflected cone (1.6 sigma), bubbles (0.85, 0.32, 2.2 m), the light
// through crests (lobes, thickness), the refraction offset (0.35), the contact line, the light on foam.
//
// Limits: waves do not hide the troughs behind them beyond what the mesh resolves, and
// do not shadow each other; only the craft is mirrored, and only what of it is on the screen.
import { TAU, clamp, rng } from '../sim/math.js';
import { coxMunk, G } from '../sim/spectrum.js';
import { program, vertexArray, bindTexture, texture, textureArray, framebuffer, layerFramebuffer, anisotropy, drawArrays, drawFullscreen, FULLSCREEN_VS } from './gl.js';
import { SEA_GLSL, WIND_GLSL, uploadSea, uploadWind } from './seaGlsl.js';
import { LIGHTING_GLSL, uploadLighting } from './lighting.js';
import { SKY_GLSL } from './sky.js';
import { FOAM_GLSL, WAVES_GLSL } from './foam.js';
import { BOTTOM_GLSL } from './shore.js';

// ---- wave maps -------------------------------------------------------------------------------

export const MAP = 256;
const TILE_FS = SEA_GLSL + /* glsl */`
in vec2 vUv; layout(location=0) out vec4 a; layout(location=1) out vec4 b; uniform int uTile;
void main() {
  // Texels at 0 and 1/2 of a cell: the splines have their kinks there, so reading in between hardly flattens a crest.
  vec2 c = vUv * 128.0 - 0.25, x = uTile == 0 ? uSeaTileAxes.xy : uSeaTileAxes.zw;
  vec3 v, dx, dy, dt;
  seaTile(uTile, vec2(c.x * x.x - c.y * x.y, c.x * x.y + c.y * x.x) / dot(x, x), v, dx, dy, dt);
  a = vec4(dx.x, dy.x, dx.y, dy.z); b = vec4(0.5 * (dx.z + dy.y), dx.x * dx.x, dy.x * dy.x, dx.x * dy.x);
}`;

// Caustics of the longer ripples: a grid of light rays carried to a depth, brightness = how much
// surface feeds each texel. Folds add up. Tiles with the ripples, so one small map serves everywhere.
const CAUSTIC_N = 160;
const CAUSTIC_VS = /* glsl */`
uniform highp sampler2DArray uRipples; uniform float uDrop; uniform vec2 uTurn; out vec2 vOld; // cos, sin of the tile against the wind
void main() {
  int q = gl_VertexID / 6, k = gl_VertexID % 6; const int N = ${CAUSTIC_N};
  ivec2 c = ivec2(q % N, q / N) + ivec2(k == 1 || k == 2 || k == 4 ? 1 : 0, k == 2 || k == 4 || k == 5 ? 1 : 0);
  vec2 uv = (vec2(c) / float(N)) * 1.08 - 0.04, g = uDrop * textureLod(uRipples, vec3(uv, 0.0), 0.0).xy;
  vOld = uv; uv += vec2(g.x * uTurn.x + g.y * uTurn.y, g.y * uTurn.x - g.x * uTurn.y);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;
const CAUSTIC_FS = /* glsl */`
in vec2 vOld; out vec4 o; uniform float uSize;
void main() { vec2 a = dFdx(vOld), b = dFdy(vOld); o = vec4(min(abs(a.x * b.y - a.y * b.x) * uSize * uSize, 12.0)); }`;

// Ripples: DESIGN CHOICES. The slope variance the sea leaves out is spread evenly per
// octave (a saturated spectrum) from the shortest resolved wave down to 3 mm. Two tiles
// draw the part above 3 cm; the rest is microfacets.
const RIPPLES = 36, SHORTEST = 0.003;
const rippleSpeed = (k) => Math.sqrt(G * k + 7.3e-5 * k * k * k); // gravity-capillary, deep water
const RIPPLE_FS = /* glsl */`
in vec2 vUv; out vec4 o;
uniform vec3 uWave[${RIPPLES}]; uniform vec4 uAmp[${RIPPLES}]; // lattice vector, phase; slope amplitudes, displacement
void main() {
  vec2 d = vec2(0.0), s = vec2(0.0), u = vUv * 6.28318530718;
  // Read upstream of the horizontal displacement: crests sharpen, troughs widen.
  for (int i = 0; i < ${RIPPLES}; i++) d += uAmp[i].zw * cos(dot(u, uWave[i].xy) + uWave[i].z);
  u += d;
  for (int i = 0; i < ${RIPPLES}; i++) s -= uAmp[i].xy * sin(dot(u, uWave[i].xy) + uWave[i].z);
  o = vec4(s, s * s);
}`;

class Ripples {
  /** Tile of side L turned by `rot` against the wind, waves lo..hi rad/m; slopes are stored along and across the wind. */
  constructor(L, rot, lo, hi, along, cross, uniform) {
    const n = RIPPLES;
    const cr = Math.cos(rot), sr = Math.sin(rot);
    this.cx = cr / L; this.cy = sr / L; this.wave = new Float32Array(3 * n); this.amp = new Float32Array(4 * n); this.w = new Float64Array(n); this.e = new Float64Array(n);
    const dk = TAU / L, list = [];
    for (let i = 0; i < n; i++) {
      const k = lo * Math.pow(hi / lo, (i + uniform()) / n);
      // Broad fan round the wind, golden-ratio order so no octave has a gap.
      const u = ((i * 0.61803398875 + 0.1 * uniform()) % 1) * 2 - 1, th = 1.45 * Math.sign(u) * Math.pow(Math.abs(u), 1.15);
      const a = Math.round((k * Math.cos(th - rot)) / dk), b = Math.round((k * Math.sin(th - rot)) / dk);
      const m = a || b ? [a, b] : [Math.max(1, Math.round(k / dk)), 0], kk = dk * Math.hypot(...m);
      list.push({ m, k: kk, u: (dk * m[0]) / kk, v: (dk * m[1]) / kk, c: (dk * (m[0] * cr - m[1] * sr)) / kk, s: (dk * (m[0] * sr + m[1] * cr)) / kk });
      this.w[i] = rippleSpeed(kk); this.e[i] = TAU * uniform();
    }
    // Energy per wave x cos^2 + y sin^2 so that both variances come out right, then
    // a measured correction for the crest sharpening.
    let c4 = 0, c2s2 = 0, s4 = 0;
    for (const q of list) { c4 += q.c ** 4; c2s2 += (q.c * q.s) ** 2; s4 += q.s ** 4; }
    const det = c4 * s4 - c2s2 * c2s2, x = Math.max(0, 2 * (along * s4 - cross * c2s2) / det), y = Math.max(0, 2 * (cross * c4 - along * c2s2) / det);
    list.forEach((q, i) => {
      const slope = Math.sqrt(x * q.c * q.c + y * q.s * q.s), chop = (0.8 * slope * TAU) / (q.k * L); // displacement in tile radians
      this.wave.set(q.m, 3 * i); this.amp.set([slope * q.c, slope * q.s, chop * q.u, chop * q.v], 4 * i);
    });
    this.phases(0);
    let va = 0, vc = 0; const M = 48;
    for (let j = 0; j < M * M; j++) {
      const u0 = (TAU * (j % M)) / M, v0 = (TAU * Math.floor(j / M)) / M; let dx = 0, dy = 0, sx = 0, sy = 0;
      for (let i = 0; i < n; i++) { const c = Math.cos(u0 * this.wave[3 * i] + v0 * this.wave[3 * i + 1] + this.wave[3 * i + 2]); dx += this.amp[4 * i + 2] * c; dy += this.amp[4 * i + 3] * c; }
      for (let i = 0; i < n; i++) { const s = Math.sin((u0 + dx) * this.wave[3 * i] + (v0 + dy) * this.wave[3 * i + 1] + this.wave[3 * i + 2]); sx += this.amp[4 * i] * s; sy += this.amp[4 * i + 1] * s; }
      va += sx * sx; vc += sy * sy;
    }
    const fa = Math.sqrt(along / Math.max(va / (M * M), 1e-12)), fc = Math.sqrt(cross / Math.max(vc / (M * M), 1e-12));
    for (let i = 0; i < n; i++) { this.amp[4 * i] *= fa; this.amp[4 * i + 1] *= fc; }
  }
  phases(t) { for (let i = 0; i < RIPPLES; i++) this.wave[3 * i + 2] = (this.e[i] - this.w[i] * t) % TAU; }
}

export class WaveMaps {
  constructor(gl, caps) {
    this.gl = gl;
    this.tileProg = program(gl, FULLSCREEN_VS, TILE_FS, 'wave maps');
    this.rippleProg = program(gl, FULLSCREEN_VS, RIPPLE_FS, 'ripples');
    this.waves = textureArray(gl, MAP, 4, { internal: caps.hdr.internal, mips: true }); anisotropy(gl, caps, 8, gl.TEXTURE_2D_ARRAY);
    this.ripples = textureArray(gl, 128, 2, { internal: caps.hdr.internal, mips: true }); anisotropy(gl, caps, 8, gl.TEXTURE_2D_ARRAY);
    this.causticSize = caps.half ? 256 : 0; // needs to add up in half floats
    if (this.causticSize) {
      this.causticProg = program(gl, CAUSTIC_VS, CAUSTIC_FS, 'caustics');
      this.caustics = texture(gl, 256, 256, null, { ...caps.hdr, wrap: gl.REPEAT, mips: true }); anisotropy(gl, caps, 4);
      this.causticFb = framebuffer(gl, this.caustics);
    }
    this.waveFb = [0, 1].map((n) => layerFramebuffer(gl, [[this.waves, 2 * n], [this.waves, 2 * n + 1]]));
    this.rippleFb = [0, 1].map((n) => layerFramebuffer(gl, [[this.ripples, n]]));
  }
  setSea(sea) {
    const r = rng(sea.seed ^ 0x2f6e2b1), v = sea.unresolvedSlopeVar, lo = sea.windSea.top, mid = TAU / 0.16, hi = TAU / 0.03;
    const span = Math.log(TAU / SHORTEST / lo), f1 = Math.log(mid / lo) / span, f2 = Math.log(hi / mid) / span;
    this.sea = sea;
    this.sets = [new Ripples(5.9, 0.44, lo, mid, f1 * v.along, f1 * v.cross, r), new Ripples(1.31, -0.71, mid, hi, f2 * v.along, f2 * v.cross, r)];
    this.micro = [v.along * (1 - f1 - f2), v.cross * (1 - f1 - f2)];
    this.origin = new Float32Array(4); this.axes = new Float32Array(4);
  }
  /** Redraw for time t; must run before anything samples the maps. `drop` > 0 also draws the
   *  caustics for light that has fallen through `drop` = 0.254 x depth. */
  update(t, drop = 0) {
    const { gl, tileProg: T, rippleProg: R } = this;
    gl.disable(gl.BLEND);
    uploadSea(gl, T, this.sea, { origin: [0, 0], t });
    gl.uniform4f(T.u.uSeaTileOrigin, 0, 0, 0, 0);
    gl.viewport(0, 0, MAP, MAP);
    for (let n = 0; n < 2; n++) { gl.bindFramebuffer(gl.FRAMEBUFFER, this.waveFb[n]); gl.uniform1i(T.u.uTile, n); drawFullscreen(gl); }
    gl.useProgram(R.p); gl.viewport(0, 0, 128, 128);
    this.sets.forEach((s, n) => {
      s.phases(t);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.rippleFb[n]);
      gl.uniform3fv(R.u.uWave, s.wave); gl.uniform4fv(R.u.uAmp, s.amp);
      drawFullscreen(gl);
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    for (const a of [this.waves, this.ripples]) { gl.bindTexture(gl.TEXTURE_2D_ARRAY, a); gl.generateMipmap(gl.TEXTURE_2D_ARRAY); }
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    this.lit = drop > 0 && this.causticSize > 0;
    if (!this.lit) return;
    const C = this.causticProg;
    const A = this.sets[0], q = Math.hypot(A.cx, A.cy);
    gl.useProgram(C.p); bindTexture(gl, 0, this.ripples, C.u.uRipples, gl.TEXTURE_2D_ARRAY);
    gl.uniform2f(C.u.uTurn, A.cx / q, A.cy / q); gl.uniform1f(C.u.uDrop, drop * q); gl.uniform1f(C.u.uSize, this.causticSize);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.causticFb); gl.viewport(0, 0, this.causticSize, this.causticSize);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    drawArrays(gl, 6 * CAUSTIC_N * CAUSTIC_N);
    gl.disable(gl.BLEND); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, null); gl.bindTexture(gl.TEXTURE_2D, this.caustics); gl.generateMipmap(gl.TEXTURE_2D);
  }
  /** Uniforms of WAVES_GLSL for label offsets from world point (ox, oy). */
  upload(prog, unit, ox, oy) {
    const gl = this.gl, T = this.sea.gpu.tiles, a = this.axes, o = this.origin, f = (v) => v - Math.floor(v), N = this.sea.gpu.N;
    T.forEach((q, n) => { a[2 * n] = q.c / N; a[2 * n + 1] = q.s / N; o[2 * n] = f((ox * q.c + oy * q.s) / N + 0.5 / MAP); o[2 * n + 1] = f((oy * q.c - ox * q.s) / N + 0.5 / MAP); });
    bindTexture(gl, unit, this.waves, prog.u.uWaves, gl.TEXTURE_2D_ARRAY);
    gl.uniform4fv(prog.u.uWaveAxes ?? null, a); gl.uniform4fv(prog.u.uWaveOrigin ?? null, o);
  }
}

// The gust pattern is frozen and travels with the mean wind, so in a frame moving with the wind it is a
// still picture: two windows of it are drawn once and again only when the camera nears their edge.
const GUST_N = 256, GUST_SIZE = [640, 5120]; // m
const GUST_FS = WIND_GLSL + /* glsl */`
in vec2 vUv; out vec4 o; uniform vec2 uGustSize; // width, 1 = without the band too short for the texels
void main() {
  vec2 q = (vUv - 0.5) * uGustSize.x;
  float g = windBand(q, uWindAxes[0].xy, uWindOrigin[0].xy, 0) + windBand(q, uWindAxes[0].zw, uWindOrigin[0].zw, 1) + windBand(q, uWindAxes[1].xy, uWindOrigin[1].xy, 2);
  if (uGustSize.y < 0.5) g += windBand(q, uWindAxes[1].zw, uWindOrigin[1].zw, 3);
  o = vec4(max(1.0 + uWindGust.x * g, 0.05));
}`;
export const GUST_GLSL = /* glsl */`
uniform highp sampler2DArray uGusts; uniform vec4 uGustAt; uniform float uPulse; // camera in the two windows, fractions from the centre
float gustAt(vec2 q) {
  vec2 a = uGustAt.xy + q / ${GUST_SIZE[0].toFixed(1)}, b = uGustAt.zw + q / ${GUST_SIZE[1].toFixed(1)};
  float ea = smoothstep(0.42, 0.48, max(abs(a.x), abs(a.y))), eb = smoothstep(0.40, 0.48, max(abs(b.x), abs(b.y)));
  return uPulse * mix(textureLod(uGusts, vec3(a + 0.5, 0.0), 0.0).r, mix(textureLod(uGusts, vec3(b + 0.5, 1.0), 0.0).r, 1.0, eb), ea);
}
`;
export class GustMap {
  constructor(gl, caps) {
    this.gl = gl; this.prog = program(gl, FULLSCREEN_VS, GUST_FS, 'gusts');
    this.map = textureArray(gl, GUST_N, 2, { internal: caps.hdr.internal });
    this.fb = [0, 1].map((n) => layerFramebuffer(gl, [[this.map, n]])); this.at = [null, null]; this.off = new Float32Array(4);
  }
  setWind(wind) { this.wind = wind; this.at = [null, null]; }
  update(cam, t) {
    const { gl, wind, prog } = this, x = cam[0] - wind.U10 * t * wind.cx, y = cam[1] - wind.U10 * t * wind.cy;
    for (let n = 0; n < 2; n++) {
      const S = GUST_SIZE[n], a = this.at[n];
      if (!a || Math.max(Math.abs(x - a[0]), Math.abs(y - a[1])) > 0.12 * S) {
        this.at[n] = [x, y];
        uploadWind(gl, prog, wind, { origin: cam, t });
        gl.uniform2f(prog.u.uGustSize, S, n); gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb[n]); gl.viewport(0, 0, GUST_N, GUST_N); drawFullscreen(gl); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      this.off[2 * n] = (x - this.at[n][0]) / S; this.off[2 * n + 1] = (y - this.at[n][1]) / S;
    }
    this.pulse = wind.gpu.state(t, 0, 0, this.state ??= {}).pulse;
  }
  upload(prog, unit) {
    const gl = this.gl; bindTexture(gl, unit, this.map, prog.u.uGusts, gl.TEXTURE_2D_ARRAY);
    gl.uniform4fv(prog.u.uGustAt ?? null, this.off); gl.uniform1f(prog.u.uPulse ?? null, this.pulse);
  }
}

// ---- water ------------------------------------------------------------------------------------

// Absorption added to clear water by dissolved matter and algae, and backscatter, per
// m at 650/550/450 nm. DESIGN CHOICES: a white-sand lagoon, a green coastal bay, open trade-wind water.
const CLEAR = [0.34, 0.0565, 0.00922];
const WATER = {
  lagoon: { add: [0.002, 0.003, 0.009], bb: [0.0065, 0.0075, 0.0085] },
  bay: { add: [0.02, 0.028, 0.065], bb: [0.0062, 0.0075, 0.0085] },
  reef: { add: [0.003, 0.008, 0.022], bb: [0.0032, 0.0038, 0.0048] },
};

const VS = SEA_GLSL + GUST_GLSL + WAVES_GLSL + /* glsl */`
layout(location=0) in vec2 aGrid; layout(location=1) in vec3 aPatch; // cell 0..16; lattice offset of the patch, level
uniform mat4 uViewProj;
uniform vec4 uLattice;  // finest cell, fraction of the camera on the lattice, camera height
uniform sampler2D uFoamPattern; uniform vec4 uFoamFar, uFoamRoll;
uniform float uMorph;   // where a level starts to morph, share of its range
uniform vec4 uReach;    // range of level 0; fade distances of the short tile (y, z) and the long one (z, w)
out vec2 vQ; out vec3 vRel; out vec4 vSlope;   // slope that is not in the maps, attenuation, gust
out vec4 vSurf; out vec4 vDepth;               // breaking, intensity, front, swell height; depth, height, wave direction
void main() {
  float cell = exp2(aPatch.z);
  vec2 g = aPatch.xy + aGrid * cell, q = g * uLattice.x - uLattice.yz;
  float d = length(vec3(q, uLattice.w));
  // Slide odd vertices onto the coarser grid before the level changes: no cracks, no pops.
  float k = clamp((d / (uReach.x * cell) - uMorph) / (0.98 - uMorph), 0.0, 1.0);
  q = (g - mod(aGrid, 2.0) * cell * k) * uLattice.x - uLattice.yz;
  float r = length(q);
  vec2 w = 1.0 - vec2(smoothstep(uReach.z, uReach.w, r), smoothstep(uReach.y, uReach.z, r));
  SeaInfo i; vec3 p; vec2 extra = vec2(0.0);
  if (r > uReach.w) { // no wind sea left in the mesh: only the swell, at a third of the cost
    vec3 c = seaCell(dot(q, uSeaShore.xy)), s = vec3(0.0); int j = int(c.x);
    vec2 row = mix(texelFetch(uSeaTable, ivec2(j, 0), 0).xy, texelFetch(uSeaTable, ivec2(j + 1, 0), 0).xy, c.y);
    i.depth = row.x; i.att = row.y; i.velocity = vec3(0.0); i.breaking = i.intensity = i.front = i.swellHeight = 0.0; i.waveDir = vec2(0.0);
    p = vec3(q, row.y * row.y * uSeaChop.x);
    if (uSeaSurf.x > 0.5 && row.x > 0.0) { p.z += seaSwell(q, s, i); extra = s.xy; }
  } else p = seaPositionLod(q, w, i);
  if (uSeaSurf.x > 0.5 && r <= uReach.w) {
    vec4 uv = waveUv(q);
    vec4 A = w.x * textureLod(uWaves, vec3(uv.xy, 0.0), 0.0) + w.y * textureLod(uWaves, vec3(uv.zw, 2.0), 0.0);
    float Dxy = w.x * textureLod(uWaves, vec3(uv.xy, 1.0), 0.0).x + w.y * textureLod(uWaves, vec3(uv.zw, 3.0), 0.0).x;
    extra = -i.normal.xy / i.normal.z - waveSlope(A, Dxy, i.att).xy;
  }
  vQ = q; vSlope = vec4(extra, i.att, gustAt(q));
  vSurf = vec4(i.breaking, i.intensity, i.front, i.swellHeight); vDepth = vec4(i.depth, p.z, i.waveDir);
  if (i.breaking > 0.0) {
    // White water stands above the wave it rides on, with a steep toe and lumps that move with it.
    // DESIGN CHOICE: up to about a quarter of the wave height.
    vec2 l = vec2(dot(q, uFoamFar.yz), dot(q, vec2(-uFoamFar.z, uFoamFar.y))) * uFoamFar.w;
    float big = textureLod(uFoamPattern, l * vec2(0.5, 0.21) + uFoamRoll.zw, 4.0).g, small = textureLod(uFoamPattern, l * vec2(1.7, 0.8) + uFoamRoll.xy, 3.5).g;
    p.z += smoothstep(0.03, 0.4, i.breaking) * i.swellHeight * (0.03 + 0.36 * max(big - 0.25, 0.0) + 0.16 * max(small - 0.3, 0.0));
  }
  // Curvature of the earth with mean refraction: the horizon is where it should be.
  p.z -= dot(p.xy, p.xy) / 14.8e6;
  vRel = vec3(p.xy, p.z - uLattice.w);
  gl_Position = uViewProj * vec4(vRel, 1.0);
}`;

const FS = WAVES_GLSL + LIGHTING_GLSL + SKY_GLSL + BOTTOM_GLSL + FOAM_GLSL + /* glsl */`
in vec2 vQ; in vec3 vRel; in vec4 vSlope, vSurf, vDepth; out vec4 outColor;
uniform mat4 uViewProj, uInvViewProj;
uniform highp sampler2DArray uRipples; uniform highp sampler2D uOpaque, uOpaqueDepth;
uniform vec4 uRippleOrigin, uRippleAxes; // tile coordinates of the camera; cells per metre along the axes, two ripple tiles
uniform vec2 uWind;             // direction it blows toward
uniform vec4 uMicro;            // unresolved variance: microfacets along, across; ripple tiles together along, across
uniform vec2 uCoxMunk;          // variance the wind maintains in all waves, along and across
uniform vec3 uAbsorb, uBack;    // per metre
uniform vec4 uCrest;            // wind-sea Hs, swell flag, 0, far mean whitecap cover
uniform vec4 uHull[12]; uniform vec4 uBoardQ; uniform vec4 uBoardP; // half beam, bottom, deck, x; attitude; tail relative to the camera, on/off
uniform vec4 uRight, uLattice;  // horizontal parts of the screen's right and up; see the vertex shader
uniform float uHullSpeed;
uniform sampler2D uWakeWaves; uniform vec4 uWakeAt; // slopes (z, w) of the waves the hull makes; camera in it, 1 / width, on
uniform vec2 uProj;              // two entries of the projection, for linear depth

uniform sampler2D uCaustics; uniform float uCausticOn;
/** Brightness of the sun on the bed at an offset q (wind axes); mean 1. Two scales of one map, so its period does not show. */
float caustic(vec2 q, float column, float blur) {
  float k = uCausticOn * smoothstep(0.06, 0.6, column) * 0.8 * exp(-0.3 * column);
  if (k < 0.01) return 1.0;
  float len = length(uRippleAxes.xy), lod = max(1.6 * blur, 0.02 + 0.012 * column) * 256.0 * len; vec2 u = vec2(q.x * uRippleAxes.x + q.y * uRippleAxes.y, q.y * uRippleAxes.x - q.x * uRippleAxes.y) + uRippleOrigin.xy;
  float a = textureLod(uCaustics, u, log2(max(1.0, lod))).r, b = textureLod(uCaustics, vec2(u.x + 2.0 * u.y, u.y - 2.0 * u.x) * 0.25 + 0.37, log2(max(1.0, lod * 0.56))).r;
  return mix(1.0, min(0.5 + 0.5 * a * b, 2.6), k);
}
float normalCdf(float x) { return 1.0 / (1.0 + exp(-1.7 * x - 0.07 * x * x * x)); }
vec3 rotateInv(vec4 q, vec3 v) { vec3 t = 2.0 * cross(-q.yzw, v); return v + q.x * t + cross(-q.yzw, t); }

// Hull seen from the water: signed distance to the outline in metres (negative inside), deck and bottom height there.
vec4 hullAt(vec3 rel) {
  vec3 b = rotateInv(uBoardQ, rel - uBoardP.xyz);
  float n = 0.0; for (int i = 1; i < 11; i++) n += step(uHull[i].w, b.x);
  vec4 l = uHull[int(n)], h = uHull[int(n) + 1], m = mix(l, h, clamp((b.x - l.w) / max(h.w - l.w, 1e-4), 0.0, 1.0));
  float out0 = max(-b.x, b.x - uHull[11].w), side = abs(b.y) - m.x;
  float d = out0 > 0.0 ? length(vec2(out0, max(side, 0.0))) : max(side, out0);
  return vec4(d, b.z - m.y, m.z - m.y, b.x);
}

// Mirror image of the craft: march the copied picture, only for rays that pass near it.
vec4 mirror(vec3 from, vec3 r) {
  vec3 c = uBoardP.xyz + vec3(0.0, 0.0, 2.3) - from; float along = dot(c, r), miss = dot(c, c) - along * along;
  if (uBoardP.w < 0.5 || along < 0.0 || miss > 10.0) return vec4(0.0);
  float reach = sqrt(10.0 - miss), start = max(along - reach, 0.02), run = along + reach - start;
  vec4 a = uViewProj * vec4(from, 1.0), b = uViewProj * vec4(r, 0.0);
  float last = start; bool behind = false;
  for (int i = 1; i <= MIRROR_STEPS; i++) { // short steps first: the hull is next to the water
    float k = float(i) / float(MIRROR_STEPS), t = start + run * k * k, z; vec4 p; vec2 uv;
    p = a + b * t; uv = p.xy / p.w * 0.5 + 0.5;
    if (p.w < 0.1 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return vec4(0.0);
    z = uProj.y / (textureLod(uOpaqueDepth, uv, 0.0).r * 2.0 - 1.0 + uProj.x);
    if (p.w > z && !behind) { // went in: find where, and see whether there is a surface or only an outline
      float lo = last, hi = t;
      for (int n = 0; n < 4; n++) {
        float m = 0.5 * (lo + hi); p = a + b * m; uv = p.xy / p.w * 0.5 + 0.5;
        z = uProj.y / (textureLod(uOpaqueDepth, uv, 0.0).r * 2.0 - 1.0 + uProj.x);
        if (p.w > z) hi = m; else lo = m;
      }
      if (abs(p.w - z) < 0.12 + 0.25 * (t - last)) return textureLod(uOpaque, uv, 0.0);
      behind = true;
    } else if (p.w <= z) behind = false;
    last = t;
  }
  return vec4(0.0);
}

void main() {
  if (vDepth.x < -0.35) discard;
  float dist = length(vRel); vec3 V = -vRel / dist;
  float hull = 9.0;
  if (uBoardP.w > 0.5 && dot(vRel - uBoardP.xyz, vRel - uBoardP.xyz) < 16.0) {
    vec4 h = hullAt(vRel); hull = length(vec2(max(h.x, 0.0), max(-h.y, 0.0)));   // to the bottom or the rail, not to the outline
    // Water cannot be inside the hull, and the moving hull holds a thin sheet off its deck; what stands
    // more than 6 cm over the deck is really over it and is drawn. DESIGN CHOICE: the 6 cm.
    // Only in front of a solid within a metre: without it the cut would be a hole in the sea.
    if (h.x < 0.0 && h.y > -0.01 && h.y < h.z + 0.06 && uProj.y / (texelFetch(uOpaqueDepth, ivec2(gl_FragCoord.xy), 0).r * 2.0 - 1.0 + uProj.x) < 1.0 / gl_FragCoord.w + 1.0) discard;
  }
  // At the edge of a triangle multisampling evaluates varyings outside it, near the horizon far outside: keep them in range.
  float att = clamp(vSlope.z, 0.0, 1.0), column = max(vDepth.x + vDepth.y, 0.0); // still depth + elevation
  vec4 surf = clamp(vSurf, vec4(0.0), vec4(1.0, 1.0, 1.0, 8.0));

  // --- slopes and their unresolved covariance
  vec4 uv = waveUv(vQ);
  vec4 A1 = texture(uWaves, vec3(uv.xy, 0.0)), B1 = texture(uWaves, vec3(uv.xy, 1.0)), A2 = texture(uWaves, vec3(uv.zw, 2.0)), B2 = texture(uWaves, vec3(uv.zw, 3.0));
  vec3 gj = waveSlope(A1 + A2, B1.x + B2.x, att);
  vec2 g = gj.xy + vSlope.xy;
  vec3 S = att * att * max(vec3(B1.yz - A1.xy * A1.xy + B2.yz - A2.xy * A2.xy, B1.w - A1.x * A1.y + B2.w - A2.x * A2.y), vec3(0.0, 0.0, -1.0)); // xx, yy, xy

  // Gusts act on the short waves only, which answer within seconds: they carry the whole
  // change of the Cox-Munk variance. Slow streaks of film and convergence modulate them a little.
  vec2 wq = vec2(dot(vQ, uWind.xy), dot(vQ, vec2(-uWind.y, uWind.x)));
  float gust = clamp(vSlope.w, 0.0, 4.0), streak = texture(uNoise2, (wq + uWorld.zw) / vec2(512.0, 64.0)).r - 0.5;
  vec2 unresolved = uMicro.xy + uMicro.zw;
  vec2 gain = clamp((unresolved + uCoxMunk * (gust - 1.0)) / unresolved * (1.0 + 0.9 * streak), 0.12, 3.5) * smoothstep(0.0, 0.25, column);
  vec4 ra = uRippleAxes, ru = vec4(wq.x * ra.x + wq.y * ra.y, wq.y * ra.x - wq.x * ra.y, wq.x * ra.z + wq.y * ra.w, wq.y * ra.z - wq.x * ra.w) + uRippleOrigin;
  ru.xy += streak * vec2(1.0, -0.7);                                              // bends the rows of the tile, which glitter would show
  vec4 r1 = texture(uRipples, vec3(ru.xy, 0.0)), r2 = texture(uRipples, vec3(ru.zw, 1.0));
  vec2 root = sqrt(gain), rip = (r1.xy + r2.xy) * root;
  vec2 lost = gain * (uMicro.xy + max(r1.zw - r1.xy * r1.xy, 0.0) + max(r2.zw - r2.xy * r2.xy, 0.0));
  g += rip.x * uWind.xy + rip.y * vec2(-uWind.y, uWind.x);
  vec2 c2 = uWind.xy * uWind.xy; float cs = uWind.x * uWind.y;
  S += vec3(lost.x * c2.x + lost.y * c2.y, lost.x * c2.y + lost.y * c2.x, (lost.x - lost.y) * cs);

  // --- foam
  vec4 field = foamField(vQ, dist);
  float roller = surf.x;
  FoamSurface F = foamSurface(vQ, field, roller, dist, vDepth.zw);
  if (hull < 0.35 && uBoardP.w > 0.5) {
    // Contact line: water is torn at the rail in proportion to the speed of the hull.
    float edge = smoothstep(0.16, 0.0, hull + 0.10 * (F.pattern - 0.5)) * uHullSpeed;
    F.cover = max(F.cover, edge * smoothstep(0.75 - 0.6 * uHullSpeed, 1.0, F.pattern + 0.35 * edge));
  }

  g += F.churn;                                                                   // eddies behind the board and the breaker

  vec2 wa = abs(vQ) * uWakeAt.z;
  if (uWakeAt.w > 0.5 && max(wa.x, wa.y) < 0.47) g += textureLod(uWakeWaves, vQ * uWakeAt.z + uWakeAt.xy, 0.0).zw;

  // --- facets seen from here
  float flat2 = max(length(V.xy), 1e-4); vec2 e = V.xy / flat2;
  float up = V.z / flat2, var = max(dot(e * e, S.xy) + 2.0 * e.x * e.y * S.z, 1e-6), sd = sqrt(var);
  float mu = up - dot(g, e), x = clamp(mu / sd, -4.0, 40.0), cdf = normalCdf(x);
  float seen = max(mu * cdf + sd * 0.39894228 * exp(-0.5 * x * x), 1e-4);           // mean projected area
  vec2 gv = g - e * min(var * cdf / seen, 2.0);                                   // mean slope of the visible facets
  // Foam sits on the front of the breaking crest, so far away, where a pixel holds many waves, it takes a larger
  // share of what is seen than of the area, above all looking upwind. DESIGN CHOICE: half of it on
  // fronts of slope 0.35 down the wind, half behind on the mean surface.
  float tilt = dot(e, uWind) * 0.35, gather = clamp((0.5 * max(up + tilt, 0.0) + 0.5 * up) / seen, 0.4, 9.0);
  F.cover = mix(F.cover, 1.0 - pow(1.0 - min(F.cover, 0.999), gather), F.blur);
  vec2 gf = g + F.bump;
  vec3 N = normalize(vec3(-gv, 1.0)), Nm = normalize(vec3(-g, 1.0));
  float cosv = clamp(dot(Nm, V), 0.0, 1.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - cosv, 5.0 * exp(-2.69 * sd)) / (1.0 + 22.7 * sd * sqrt(sd));

  vec3 R = reflect(-V, N);
  float low = smoothstep(0.0, -0.25, R.z); R.z = abs(R.z);                          // second bounce off the next wave
  float spread = 1.6 * sqrt(0.5 * (S.x + S.y)) * mix(0.5, 1.0, clamp(x * 0.5, 0.0, 1.0));
  vec3 sky = envRadiance(R, spread) * (1.0 - 0.55 * low);
  // The copy has no mips, so the mirror image is taken with part of the ripples smoothed away; alpha is the share of solids in a pixel.
  vec2 fine = g - gj.xy - vSlope.xy;
  vec4 image = mirror(vRel, reflect(-V, normalize(vec3(0.85 * fine - gv, 1.0)))); sky = mix(sky, image.rgb, 0.85 * smoothstep(0.5, 1.0, image.a));

  // --- sun
  float shade = shadowAt(vRel, vec3(0.0, 0.0, 1.0));
  vec3 H = normalize(V + uSunDir); vec2 z = -H.xy / H.z - g;
  vec3 Q = S + vec3(1.2e-5, 1.2e-5, 0.0); float det = Q.x * Q.y - Q.z * Q.z;           // the disc is 0.27 degrees in radius
  float pdf = exp(-0.5 * (z.x * z.x * Q.y + z.y * z.y * Q.x - 2.0 * z.x * z.y * Q.z) / det) / (6.2831853 * sqrt(det));
  float fs = 0.02 + 0.98 * pow(1.0 - max(dot(V, H), 0.0), 5.0), h2 = H.z * H.z;
  vec3 glitter = uSunColor * 3.14159265 * shade * min(fs * pdf / (4.0 * h2 * h2 * flat2 * seen), 60.0);

  // --- light from below
  vec3 T = refract(-V, Nm.z > 0.0 && dot(Nm, V) > 0.05 ? Nm : normalize(Nm + V * 0.4), 0.746);
  float sinSun = max(uSunDir.z, 0.02), slant = 1.0 / sqrt(1.0 - 0.5565 * (1.0 - sinSun * sinSun));
  vec3 sunIn = uSunColor * sinSun * (1.0 - 0.02 - 0.98 * pow(1.0 - sinSun, 5.0) * 0.6), skyIn = 0.93 * uSkyColor;
  vec3 K = uAbsorb + uBack, Rinf = 0.33 * uBack / K;
  // Bubbles: white scatterers without absorption, down to about a metre.
  float air = field.a * 0.85; vec3 milky = 0.32 * exp(-uAbsorb * 2.2);
  float path = max(column, 0.02) / max(-T.z, 0.18);
  vec3 bed = vec3(0.0), fade = vec3(0.0);
  if (column < 40.0) {
    vec2 hit = vQ + T.xy * path;
    float blur = (dist + path) * 0.0012 / sqrt(max(-T.z, 0.2));
    vec3 alb = bottomAlbedo(hit, vDepth.x, blur);
    float net = caustic(wq + vec2(dot(T.xy, uWind), dot(T.xy, vec2(-uWind.y, uWind.x))) * path, column, blur);
    bed = alb * (sunIn * mix(shade, 1.0, 0.25) * net * exp(-K * column * slant) + skyIn * exp(-K * column * 1.2));
    fade = exp(-K * path);
  }
  vec3 body = mix(Rinf, milky, air) * (sunIn * mix(shade, 1.0, 0.6) + skyIn) * (1.0 - fade * exp(-K * column * slant) * (1.0 - air));
  vec3 below = 0.54 * (bed * fade * (1.0 - 0.8 * air) + body);

  // Objects under the surface, from the copy made before the sea was drawn.
  vec2 size = vec2(textureSize(uOpaqueDepth, 0)), px = gl_FragCoord.xy / size;
  float bend = 0.35 / max(dist, 1.0); vec2 calm = 0.65 * fine - g; // a pixel sees more than one ripple
  vec2 at = clamp(px + vec2(dot(calm, uRight.xy), dot(calm, uRight.zw)) * bend * vec2(size.y / size.x, 1.0), vec2(0.001), vec2(0.999));
  float od = textureLod(uOpaqueDepth, at, 0.0).r;
  if (od < 1.0) {
    vec4 o = uInvViewProj * vec4(vec3(at, od) * 2.0 - 1.0, 1.0); vec3 op = o.xyz / o.w; float run = length(op) - dist;
    vec4 under = textureLod(uOpaque, at, 0.0);                                  // alpha 0: sky, or the beach, which bottomAlbedo already draws
    float solid = smoothstep(0.5, 1.0, under.a) * step(0.0, run) * smoothstep(0.05, 0.12, op.z + uLattice.w + vDepth.x) * step(run, 6.0);
    if (solid > 0.0) below = mix(below, under.rgb * exp(-K * run) * (1.0 - 0.6 * air) + 0.54 * body * (1.0 - exp(-K * run)), solid);
  }

  // Sunlight that entered the back of a wave and leaves through its face toward the eye. The way through
  // the water is estimated from the height below the crest; absorption then gives the green.
  float crest = 0.55 * uCrest.x * att + 0.62 * surf.w, thick = 0.12 + 2.4 * clamp(crest - vDepth.y, 0.0, 20.0);
  float ahead = max(dot(normalize(vec3(uSunDir.xy, uSunDir.z * 0.6)), T), 0.0);
  float lobe = 0.02 + 0.42 * pow(ahead, 5.0) + 0.55 * pow(ahead, 24.0);
  vec3 b = 12.0 * uBack + 0.5 * air;                                            // total scattering, mostly forward
  vec3 glow = uSunColor * 3.14159265 * shade * lobe * b / (b + uAbsorb) * (1.0 - exp(-(b + uAbsorb) * min(thick, 3.0))) * exp(-uAbsorb * thick);
  below += glow * (1.0 - surf.x) * 0.8;

  vec3 col = fresnel * sky + (1.0 - fresnel) * below + glitter * (1.0 - F.cover);

  // --- white water
  if (F.cover > 0.002) {
    vec3 nf = normalize(vec3(-gf, 1.0));
    float nl = max(dot(nf, uSunDir), 0.0), wrap = max((dot(nf, uSunDir) + 0.35) / 1.35, 0.0);
    vec3 lit = uSunColor * shade * mix(nl, wrap, 0.5) * mix(1.0, 0.45 + 0.75 * F.open, roller) + mix(uHorizonColor, uSkyColor, 0.5 + 0.5 * nf.z) * (0.55 + 0.45 * F.open);
    vec3 white = F.albedo * lit + 0.12 * F.albedo * F.albedo * uSunColor * wrap;
    col = mix(col, white, F.cover);
  }
  outColor = vec4(aerial(col, vRel), 1.0);
}`;

const TIER = {           // DESIGN CHOICES: finest cell m, range of level 0 in cells, instance room
  low: { cell: 0.3, reach: 84 }, medium: { cell: 0.2, reach: 120 }, high: { cell: 0.15, reach: 160 },
};
const P = 16, MAX_PATCHES = 6000;

export class Ocean {
  constructor(gl, caps, quality) {
    this.gl = gl; this.caps = caps;
    const grid = [], idx = [];
    for (let j = 0; j <= P; j++) for (let i = 0; i <= P; i++) grid.push(i, j);
    for (let j = 0; j < P; j++) for (let i = 0; i < P; i++) { const a = j * (P + 1) + i; idx.push(a, a + 1, a + P + 2, a, a + P + 2, a + P + 1); }
    this.patches = new Float32Array(3 * MAX_PATCHES); this.count = 0;
    this.mesh = vertexArray(gl, { 0: { data: new Float32Array(grid), size: 2 }, 1: { data: this.patches, size: 3, divisor: 1, dynamic: true } }, new Uint16Array(idx));
    this.planes = new Float64Array(16); this.boxes = 0;
    this.hull = new Float32Array(48); this.steps = 0; this.setQuality(quality);
  }
  setQuality(q) {
    this.tier = TIER[q] ?? TIER.medium;
    const steps = q === 'low' ? 5 : q === 'high' ? 20 : 11;
    if (this.steps === steps) return;
    if (this.prog) this.gl.deleteProgram(this.prog.p);
    this.steps = steps; this.prog = program(this.gl, VS, `#define MIRROR_STEPS ${steps}\n${FS}`, 'ocean');
  }
  setWorld(sea, wind, maps, gusts, light) {
    this.sea = sea; this.wind = wind; this.maps = maps; this.gusts = gusts;
    const w = WATER[sea.venue.id] ?? WATER.reef;
    this.absorb = CLEAR.map((a, i) => a + w.add[i]); this.back = w.bb;
    this.waterLight(light);
  }
  /** Mean radiance leaving the sea upward, for objects lit from below. */
  waterLight(light) {
    for (let c = 0; c < 3; c++) {
      const r = 0.33 * this.back[c] / (this.back[c] + this.absorb[c]);
      light.waterColor[c] = 0.54 * r * (light.sunColor[c] * light.sunDir[2] + light.skyIrradiance[c]) + 0.05 * light.skyColor[c];
    }
  }

  // Quadtree walk. A node is 2x2 patches of 16 cells; a quarter that no finer level needs is one patch.
  _select(frame) {
    const { cell, reach } = this.tier, cam = frame.camPos, h = Math.abs(cam[2]), far = Math.min(26000, 3850 * (Math.sqrt(Math.max(h, 0.5)) + 2.2) + 500);
    let top = 0; while (reach * cell * 2 ** top < far) top++;
    const root = 2 * P * 2 ** top; // cells
    const bx = Math.floor(cam[0] / cell), by = Math.floor(cam[1] / cell);
    this.base = [bx, by]; this.count = 0; this.boxes = 0; this.far = far; this.h = h;
    const m = frame.viewProj, F = this.planes; // left, right, bottom, top as a x + b y + c z + d >= 0
    for (let i = 0; i < 4; i++) { const r = i >> 1, s = i & 1 ? -1 : 1; for (let c = 0; c < 4; c++) F[4 * i + c] = m[4 * c + 3] + s * m[4 * c + r]; }
    const n = Math.ceil((far / cell) / root), cx = Math.floor(bx / root), cy = Math.floor(by / root);
    for (let j = cy - n; j <= cy + n; j++) for (let i = cx - n; i <= cx + n; i++) this._node(i * root - bx, j * root - by, top, cam);
  }
  _near(x, y, s) { // least distance from the camera to a square, in metres, with the height as the third side
    const c = this.tier.cell, a = Math.max(x, -(x + s), 0) * c, b = Math.max(y, -(y + s), 0) * c;
    return Math.sqrt(a * a + b * b + this.h * this.h);
  }
  _node(x, y, level, cam) {
    const s = P * 2 ** level, { cell, reach } = this.tier;
    if (this._near(x, y, 2 * s) > this.far || !this._visible(x, y, 2 * s, cam)) return;
    const fine = level > 0 ? reach * cell * 2 ** (level - 1) : 0;
    for (let q = 0; q < 4; q++) {
      const px = x + (q & 1) * s, py = y + (q >> 1) * s;
      if (level > 0 && this._near(px, py, s) < fine) this._node(px, py, level - 1, cam);
      else if (this.count < MAX_PATCHES && this._visible(px, py, s, cam)) {
        const o = 3 * this.count++; this.patches[o] = px; this.patches[o + 1] = py; this.patches[o + 2] = level;
      }
    }
  }
  _visible(x, y, s, cam) {
    this.boxes++;
    const c = this.tier.cell, half = 0.5 * s * c, X = (x + 0.5 * s) * c, Y = (y + 0.5 * s) * c, e = half + 4, drop = (X * X + Y * Y) / 14.8e6, F = this.planes;
    for (let i = 0; i < 16; i += 4) {
      const a = F[i], b = F[i + 1], z = F[i + 2];
      if (a * X + b * Y + z * (-cam[2] - drop) + F[i + 3] + (Math.abs(a) + Math.abs(b)) * e + Math.abs(z) * (6 + 0.1 * drop) < 0) return false;
    }
    return true;
  }

  _hull(frame) {
    const craft = frame.world.craft, board = craft?.pose?.board, table = frame.table;
    if (!board || !table) return false;
    if (this.table !== table) {
      this.table = table;
      const S = table.stations, n = S.length;
      for (let i = 0; i < 12; i++) {
        const st = S[Math.min(n - 1, Math.round((i * (n - 1)) / 11))], K = st.y.length;
        this.hull.set([Math.max(st.halfBeam, 0), st.zb[0], st.zt[Math.floor(K / 2)], st.x], 4 * i);
      }
    }
    return true;
  }

  draw(frame, foam, sky, bed) {
    const { gl, prog, maps, sea, wind, tier } = this, { u } = prog, cam = frame.camPos, t = frame.time, L = frame.light;
    this._select(frame);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh.buffers[1]);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.patches, 0, 3 * this.count);
    uploadSea(gl, prog, sea, { origin: cam, t }); this.gusts.upload(prog, 11);
    uploadLighting(gl, prog, frame);
    maps.upload(prog, 0, cam[0], cam[1]);
    bindTexture(gl, 1, maps.ripples, u.uRipples, gl.TEXTURE_2D_ARRAY);
    sky.upload(prog, 2); foam.upload(prog, 3, cam, t); bed.upload(prog, 5, cam); // foam takes 3 and 4
    bindTexture(gl, 6, maps.lit ? maps.caustics : bed.white, u.uCaustics);
    gl.uniform1f(u.uCausticOn, maps.lit ? 1 : 0);
    bindTexture(gl, 7, frame.opaqueColor, u.uOpaque); bindTexture(gl, 12, frame.opaqueDepth, u.uOpaqueDepth);
    gl.uniformMatrix4fv(u.uViewProj, false, frame.viewProj); gl.uniformMatrix4fv(u.uInvViewProj ?? null, false, frame.invViewProj);
    const c = tier.cell; // lattice point under the camera, then the rest in float64
    gl.uniform4f(u.uLattice, c, cam[0] - this.base[0] * c, cam[1] - this.base[1] * c, cam[2]);
    // DESIGN CHOICE: a tile leaves the mesh where a cell reaches a third of its shortest wave; the longest waves stay to a third of the peak.
    const T = sea.gpu.tiles, d = (k, f) => ((f * TAU) / k) * tier.reach;
    const d1 = d(T[1].hi, 0.3), d2 = d(T[0].hi, 0.42), d3 = Math.max(d(sea.windSea.wp ** 2 / G, 0.3), 2 * d2);
    gl.uniform4f(u.uReach, tier.reach * c, d1, d2, d3);
    gl.uniform1f(u.uMorph, (tier.reach + 48) / (2 * tier.reach)); // a finer level overhangs its range by one node: 45 cells
    const cx = Math.cos(wind.dirTo), sx = Math.sin(wind.dirTo), [A, B] = maps.sets, f = (v) => v - Math.floor(v), al = cam[0] * cx + cam[1] * sx, ac = cam[1] * cx - cam[0] * sx;
    gl.uniform2f(u.uWind, cx, sx);
    gl.uniform4f(u.uRippleAxes, A.cx, A.cy, B.cx, B.cy);
    gl.uniform4f(u.uRippleOrigin, f(al * A.cx + ac * A.cy), f(ac * A.cx - al * A.cy), f(al * B.cx + ac * B.cy), f(ac * B.cx - al * B.cy));
    const v = sea.unresolvedSlopeVar, cm = coxMunk(sea.wind.U10), mi = maps.micro;
    gl.uniform4f(u.uMicro, Math.max(mi[0], 2e-5), Math.max(mi[1], 2e-5), v.along - mi[0], v.cross - mi[1]);
    gl.uniform2f(u.uCoxMunk, cm.along, cm.cross);
    gl.uniform3fv(u.uAbsorb, this.absorb); gl.uniform3fv(u.uBack, this.back);
    gl.uniform4f(u.uCrest, sea.Hs.wind, sea.swell ? 1 : 0, 0, 0);
    gl.uniform2f(u.uProj, frame.proj[10], frame.proj[14]);
    const vw = frame.view; // rows of the view matrix: screen right and up in the horizontal plane
    gl.uniform4f(u.uRight ?? null, vw[0], vw[4], vw[1], vw[5]);
    foam.waves.upload(prog, 13, cam, t);
    const on = this._hull(frame);
    if (on) {
      const b = frame.world.craft.pose.board, speed = frame.world.craft.info?.speed ?? 0;
      gl.uniform4fv(u.uHull, this.hull); gl.uniform4f(u.uBoardQ, b.q[0], b.q[1], b.q[2], b.q[3]);
      gl.uniform4f(u.uBoardP, b.p[0] - cam[0], b.p[1] - cam[1], b.p[2] - cam[2], 1);
      gl.uniform1f(u.uHullSpeed ?? null, clamp(speed / 7, 0.05, 1));
    } else gl.uniform4f(u.uBoardP, 0, 0, 0, 0);
    gl.bindVertexArray(this.mesh.vao);
    gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
    gl.drawElementsInstanced(gl.TRIANGLES, this.mesh.count, this.mesh.indexType, 0, this.count);
    gl.bindVertexArray(null);
    return this.count;
  }
}
