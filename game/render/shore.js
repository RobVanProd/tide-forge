// Land and sea bed. The beach follows venue.depthAt exactly from below the waterline to
// the end of the profile, so sand leaves the water where the simulated depth is zero;
// everything behind it (dunes, trees, hills) is scenery without any effect.
//
// The bed is not a mesh: the water shader looks it up with bottomAlbedo at the refracted
// point, and the beach uses the same function, so there is no seam at the waterline.
//
// DESIGN CHOICE: every colour, size and pattern here; only the profile of the beach comes from the venue.
//
// Limits: the coast is straight because the bathymetry is; the swash is a film drawn on
// the sand and is not part of the simulated water; scenery casts no shadows.
import { TAU, clamp, smoothstep, rng } from '../sim/math.js';
import { program, vertexArray, texture, bindTexture, anisotropy } from './gl.js';
import { LIGHTING_GLSL, uploadLighting } from './lighting.js';
import { SKY_GLSL } from './sky.js';

const NOISE_N = 256, WORLD = 1024; // WORLD: every noise period divides it

/** Periodic noise, RGBA8: R broad fbm, G fine fbm, B ridges, A white. Same array on CPU and GPU. */
function makeNoise(N = NOISE_N) {
  const r = rng(20260), white = new Float32Array(N * N).map(() => r());
  const value = (x, y, m, o) => {
    const u = x * m, v = y * m, i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j, w = a * a * a * (a * (a * 6 - 15) + 10), z = b * b * b * (b * (b * 6 - 15) + 10);
    const at = (p, q) => white[((((q % m) + m) % m) * 131 + o * 7919 + (((p % m) + m) % m)) % (N * N)];
    return (at(i, j) * (1 - w) + at(i + 1, j) * w) * (1 - z) + (at(i, j + 1) * (1 - w) + at(i + 1, j + 1) * w) * z;
  };
  const layers = [0, 1, 2].map(() => new Float32Array(N * N));
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = i / N, y = j / N, p = j * N + i; let a = 0, b = 0, c = 0, w = 0.5;
    for (let o = 0; o < 5; o++, w *= 0.5) { a += w * value(x, y, 4 << o, o); c += w * (1 - Math.abs(2 * value(x, y, 4 << o, o + 11) - 1)); }
    w = 0.5; for (let o = 0; o < 3; o++, w *= 0.6) b += w * value(x, y, 32 << o, o + 23);
    layers[0][p] = a; layers[1][p] = b; layers[2][p] = c;
  }
  const data = new Uint8Array(N * N * 4);
  layers.forEach((l, c) => { // mean 0.5, standard deviation 0.2
    let m = 0, s = 0; for (const v of l) m += v; m /= l.length; for (const v of l) s += (v - m) ** 2; s = Math.sqrt(s / l.length);
    for (let i = 0; i < l.length; i++) data[4 * i + c] = 255 * clamp(0.5 + (0.2 * (l[i] - m)) / s, 0, 1);
  });
  for (let i = 0; i < white.length; i++) data[4 * i + 3] = 255 * white[i];
  return { N, data, at(x, y, c) { // bilinear with wrap; x, y in periods
    const u = (x - Math.floor(x)) * N - 0.5, v = (y - Math.floor(y)) * N - 0.5, i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j;
    const g = (p, q) => data[4 * (((q + N) % N) * N + ((p + N) % N)) + c] / 255;
    return (g(i, j) * (1 - a) + g(i + 1, j) * a) * (1 - b) + (g(i, j + 1) * (1 - a) + g(i + 1, j + 1) * a) * b;
  } };
}
let sharedNoise = null;
const noise = () => (sharedNoise ??= makeNoise());

export const BOTTOM_GLSL = /* glsl */`
uniform sampler2D uNoise2; uniform vec4 uWorld;  // camera in the world and in wind axes, both modulo 1024 m
uniform vec3 uSand, uGrowth; uniform vec4 uBed;  // cover of growth, least and greatest depth of growth, contrast of the sand
float noiseLod(vec2 w, float period, float blur, int c) { return textureLod(uNoise2, w / period, log2(max(1.0, blur * 256.0 / period)))[c]; }
/** Albedo of the bed at an offset from the camera; blur = pixel size there in metres. */
vec3 bottomAlbedo(vec2 q, float depth, float blur) {
  vec2 w = q + uWorld.xy;
  float a = noiseLod(w, 128.0, blur, 0), b = noiseLod(w.yx, 32.0, blur, 0), c = noiseLod(w, 8.0, blur, 1), f = noiseLod(w, 2.0, blur, 1);
  // Ripples in the sand, bent by the broad noise, only where they can be seen.
  float line = sin((w.x * 0.6 + w.y * 1.0 + 9.0 * b) * 7.0) * exp(-blur * blur * 60.0);
  vec3 sand = uSand * (0.86 + uBed.w * (0.55 * (a - 0.5) + 0.35 * (b - 0.5) + 0.18 * (c - 0.5) + 0.05 * line) + 0.12);
  float where = smoothstep(uBed.y, uBed.y + 0.5, depth) * (1.0 - smoothstep(uBed.z, uBed.z * 1.5, depth));
  float g = 0.42 * a + 0.34 * b + 0.16 * c + 0.08 * f, edge = 1.0 - uBed.x;
  float cover = smoothstep(edge - 0.05, edge + 0.07, g) * where;
  vec3 growth = uGrowth * (0.55 + 0.9 * c) * mix(vec3(1.0), vec3(1.5, 1.15, 0.7), smoothstep(0.5, 0.8, f));
  return mix(sand, growth, cover);
}
`;

// DESIGN CHOICES: invented landscapes for invented places, colours in linear RGB.
const PLACE = {
  lagoon: { sand: [0.68, 0.61, 0.50], growth: [0.045, 0.06, 0.03], bed: [0.36, 1.5, 3.5, 0.5], scrub: [0.13, 0.13, 0.06], dune: 2.2, hills: { height: 260, near: 3500, far: 9500, color: [0.15, 0.12, 0.08], green: 0.25, seed: 3 } },
  bay: { sand: [0.36, 0.30, 0.21], growth: [0.05, 0.055, 0.025], bed: [0.5, 1.2, 9, 0.55], scrub: [0.09, 0.12, 0.045], dune: 4.5, hills: { height: 210, near: 1500, far: 9000, color: [0.11, 0.12, 0.05], green: 0.9, seed: 8 } },
  reef: { sand: [0.60, 0.48, 0.33], growth: [0.10, 0.075, 0.045], bed: [0.60, 1.0, 26, 0.45], scrub: [0.085, 0.105, 0.04], dune: 2.4, hills: { height: 1650, near: 2600, far: 13000, color: [0.13, 0.085, 0.055], green: 0.8, seed: 5 } },
};

const TERRAIN_VS = /* glsl */`
layout(location=0) in vec3 aNode;  // s, r, height of the profile
uniform mat4 uViewProj; uniform vec4 uShore; // cos, sin of shoreDir, s and r of the camera
uniform vec4 uTerrain;             // camera height, r origin of the strip, dune height, s where dunes start
uniform sampler2D uNoise2;
out vec3 vRel, vNor; out vec4 vLand; // s, r, profile height, height with dunes
float land(vec2 p, float base) {
  float k = smoothstep(uTerrain.w, uTerrain.w + 45.0, p.x);
  float n = textureLod(uNoise2, p.yx / 256.0, 0.0).r, m = textureLod(uNoise2, p.yx / 64.0, 1.0).r;
  return base + k * uTerrain.z * (1.6 * n * n + 0.8 * (m - 0.35)) ;
}
void main() {
  vec2 p = vec2(aNode.x, aNode.y + uTerrain.y); float z = land(p, aNode.z);
  float gs = (land(p + vec2(2.0, 0.0), aNode.z) - z) * 0.5, gr = (land(p + vec2(0.0, 2.0), aNode.z) - z) * 0.5;
  vec2 d = vec2(p.x - uShore.z, p.y - uShore.w);
  vRel = vec3(d.x * uShore.x - d.y * uShore.y, d.x * uShore.y + d.y * uShore.x, 0.0);
  vRel.z = z - uTerrain.x - dot(vRel.xy, vRel.xy) / 14.8e6;
  vNor = vec3(-(gs * uShore.x - gr * uShore.y), -(gs * uShore.y + gr * uShore.x), 1.0);
  vLand = vec4(p, aNode.z, z);
  gl_Position = uViewProj * vec4(vRel, 1.0);
}`;

const TERRAIN_FS = LIGHTING_GLSL + SKY_GLSL + BOTTOM_GLSL + /* glsl */`
in vec3 vRel, vNor; in vec4 vLand; out vec4 o;
uniform sampler2D uFoamPattern; uniform vec4 uSwash; // time / period, run-up height, 0, dune start
uniform vec3 uScrub;
float rush(float p) { return p < 0.32 ? sin(p * 4.9087) : pow(cos((p - 0.32) * 2.30999), 1.4); }
void main() {
  float dist = length(vRel), blur = dist * 0.0012 / sqrt(clamp(-vRel.z / dist + 0.04, 0.04, 1.0)); vec3 V = -vRel / dist;
  vec2 w = vRel.xy + uWorld.xy; float z = vLand.z;
  vec3 n = normalize(vNor);
  float fine = noiseLod(w, 4.0, blur, 1), mid = noiseLod(w, 32.0, blur, 0), big = noiseLod(w, 256.0, blur, 0);
  vec3 sand = bottomAlbedo(vRel.xy, 0.0, blur) * (0.9 + 0.25 * (fine - 0.5));
  // Footprints and wind ripples: only the normal knows about them.
  float e = 0.35; vec2 dn = vec2(noiseLod(w + vec2(e, 0.0), 8.0, blur, 1) - noiseLod(w - vec2(e, 0.0), 8.0, blur, 1), noiseLod(w + vec2(0.0, e), 8.0, blur, 1) - noiseLod(w - vec2(0.0, e), 8.0, blur, 1));
  n = normalize(n - vec3(dn * 0.30 * smoothstep(0.25, 1.0, z), 0.0));
  // Grass and creepers behind the berm.
  float green = smoothstep(0.42, 0.62, 0.5 * mid + 0.3 * big + 0.2 * fine + 0.55 * smoothstep(uSwash.w - 10.0, uSwash.w + 70.0, vLand.x) - 0.16) * smoothstep(0.5, 1.0, z);
  vec3 plant = uScrub * (0.35 + 1.0 * fine * mid * 2.0) * mix(vec3(1.7, 1.25, 0.9), vec3(0.8, 0.85, 0.8), smoothstep(0.3, 0.7, 0.6 * big + 0.4 * mid));
  vec3 alb = mix(sand, plant, green);

  // Swash: sheets of water run up and drain back, each with its own reach.
  float up = max(uSwash.y, 1e-3), lag = 1.3 * texture(uNoise2, vec2(vLand.y / 256.0, 0.2)).r + 0.4 * texture(uNoise2, vec2(vLand.y / 64.0, 0.7)).r;
  float ph = uSwash.x + lag, id = floor(ph), p = ph - id;
  float reach = up * (0.45 + 0.75 * textureLod(uNoise2, vec2(vLand.y / 128.0, id * 0.137), 0.0).r), edge = reach * rush(p) + 0.12 * up * (texture(uNoise2, vec2(vLand.y / 16.0, id * 0.31)).r - 0.5);
  float film = smoothstep(0.0, 0.06 * up, edge - z), last = up * 0.95 - z;
  float wet = max(smoothstep(-0.25 * up, 0.35 * up, last), film);
  alb *= mix(vec3(1.0), vec3(0.42, 0.40, 0.40), wet * (1.0 - green));
  float nl = max(dot(n, uSunDir), 0.0), sh = dist < 60.0 ? shadowAt(vRel, n) : 1.0;
  vec3 col = alb * (uSunColor * nl * sh + mix(ambientRadiance(n), uSkyColor, 0.5) + 0.08 * uSunColor * uSunDir.z);
  // Water left on the sand mirrors the sky; drained sand only a little.
  vec3 nw = normalize(mix(n, vec3(0.0, 0.0, 1.0), 0.7)); float f = 0.02 + 0.98 * pow(clamp(1.0 - dot(nw, V), 0.0, 1.0), 5.0);
  float shine = max(film, wet * 0.35 * smoothstep(1.0, 0.2, p));
  vec3 R = reflect(-V, nw); R.z = abs(R.z);
  col = mix(col, envRadiance(R, 0.12), f * shine);
  vec3 H = normalize(V + uSunDir); col += uSunColor * sh * shine * f * 6.0 * pow(max(dot(nw, H), 0.0), 260.0);
  // Foam at the leading edge and torn lace behind it, thinning while the sheet drains.
  vec2 fp = vec2(vLand.y, vLand.x - 0.6 * p); float pat = texture(uFoamPattern, fp / 3.1).r, pat2 = texture(uFoamPattern, fp.yx / 9.7).r;
  float behind = (edge - z) / up, amount = film * (exp(-behind * 14.0) * 0.95 + 0.42 * exp(-behind * 1.6) * (1.0 - 0.75 * p));
  float lace = smoothstep(1.0 - amount - 0.12, 1.0 - amount + 0.12, mix(pat, pat2, 0.4)) * step(0.02, amount);
  col = mix(col, vec3(0.66) * (uSunColor * max(uSunDir.z, 0.0) * sh + uSkyColor), lace * 0.9);
  o = vec4(aerial(col, vRel), 0.0); // alpha 0 tells the water that this is the bed, not an object in it
}`;

const HILL_VS = /* glsl */`
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNor;
uniform mat4 uViewProj; uniform vec3 uOffset; out vec3 vRel, vNor, vPos;
void main() { vPos = aPos; vNor = aNor; vRel = aPos + uOffset; vRel.z -= dot(vRel.xy, vRel.xy) / 14.8e6; gl_Position = uViewProj * vec4(vRel, 1.0); }`;
const HILL_FS = LIGHTING_GLSL + SKY_GLSL + /* glsl */`
in vec3 vRel, vNor, vPos; out vec4 o; uniform sampler2D uNoise2; uniform vec3 uRock, uScrub; uniform vec2 uHill; // height, green share
void main() {
  vec3 n = normalize(vNor); float a = texture(uNoise2, vPos.xy / 2900.0).r, b = texture(uNoise2, vPos.xy / 610.0).b, c = texture(uNoise2, vPos.xy / 170.0).g;
  vec2 e = vec2(0.006, 0.0);
  n = normalize(n + 0.9 * vec3(texture(uNoise2, vPos.xy / 610.0 - e.xy).b - texture(uNoise2, vPos.xy / 610.0 + e.xy).b, texture(uNoise2, vPos.xy / 610.0 - e.yx).b - texture(uNoise2, vPos.xy / 610.0 + e.yx).b, 0.0));
  float steep = 1.0 - n.z, high = vPos.z / uHill.x;
  float green = uHill.y * smoothstep(0.75, 0.25, steep + 0.35 * (a - 0.5)) + 0.35 * uHill.y * smoothstep(0.3, 0.8, high);
  vec3 alb = mix(uRock * (0.7 + 0.6 * b), uScrub * (0.7 + 0.6 * a) * (0.75 + 0.5 * c), clamp(green, 0.0, 1.0));
  vec3 col = alb * (uSunColor * max(dot(n, uSunDir), 0.0) + mix(uHorizonColor, uSkyColor, 0.5 + 0.5 * n.z) * (0.7 + 0.3 * b));
  o = vec4(aerial(col, vRel), 1.0);
}`;

// Palms, and bushes from the same shader: aKind 0 trunk, 1 frond, 2 leaf mass.
const PLANT_VS = /* glsl */`
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNor; layout(location=2) in vec3 aLeaf; // u, v, kind
layout(location=3) in vec4 iPlace; layout(location=4) in vec4 iLook; // position, scale; turn, tint, width, 0
uniform mat4 uViewProj; uniform vec3 uOffset; uniform vec3 uBreeze; // direction, phase
out vec3 vRel, vNor; out vec4 vLeaf;
void main() {
  float c = cos(iLook.x), s = sin(iLook.x); vec3 p = aPos * vec3(iLook.z, iLook.z, 1.0) * iPlace.w; vec3 n = aNor;
  p.xy = vec2(c * p.x - s * p.y, s * p.x + c * p.y); n.xy = vec2(c * n.x - s * n.y, s * n.x + c * n.y);
  float bend = p.z * p.z * 0.006 + (aLeaf.z == 1.0 ? 1.1 * aLeaf.x * aLeaf.x : 0.0);
  float sway = sin(uBreeze.z * 1.7 + iLook.x * 7.0 + aLeaf.x * 1.5) * (aLeaf.z == 1.0 ? 0.35 * aLeaf.x : 0.02 * p.z);
  p.xy += uBreeze.xy * (bend + sway) * (aLeaf.z == 2.0 ? 0.15 : 1.0);
  vRel = iPlace.xyz + uOffset + p; vRel.z -= dot(vRel.xy, vRel.xy) / 14.8e6;
  vNor = n; vLeaf = vec4(aLeaf, iLook.y); gl_Position = uViewProj * vec4(vRel, 1.0);
}`;
const PLANT_FS = LIGHTING_GLSL + SKY_GLSL + /* glsl */`
in vec3 vRel, vNor; in vec4 vLeaf; out vec4 o; uniform sampler2D uNoise2; uniform vec3 uScrub;
void main() {
  vec3 n = normalize(vNor), V = normalize(-vRel), alb; if (dot(n, V) < 0.0) n = -n;
  float dist = length(vRel), through = 0.0;
  if (vLeaf.z < 0.5) alb = vec3(0.17, 0.135, 0.10) * (0.7 + 0.5 * step(0.5, fract(vLeaf.x * 26.0)));
  else if (vLeaf.z < 1.5) {
    float cut = fract(vLeaf.x * 22.0 - abs(vLeaf.y) * 1.2), thin = abs(vLeaf.y) * (0.35 + 0.65 * vLeaf.x);
    if (dist < 160.0 && cut < 0.62 * thin && vLeaf.x > 0.12) discard;
    alb = mix(vec3(0.045, 0.095, 0.022), vec3(0.16, 0.15, 0.04), smoothstep(0.55, 1.0, vLeaf.x) * 0.5 + 0.25 * vLeaf.w); through = 0.45;
  } else {
    vec4 t = texture(uNoise2, vLeaf.xy * 0.7 + vLeaf.w), t2 = texture(uNoise2, vLeaf.yx * 0.29 + vLeaf.w * 3.0);
    // Leaves end raggedly: cut where the crown turns away from the eye.
    if (dist < 900.0 && abs(dot(n, V)) < 0.55 * t.g) discard;
    n = normalize(n + vec3(t.g - 0.5, t2.g - 0.5, t.b - t2.b) * 1.8);
    alb = uScrub * (0.35 + 0.9 * t.g) * (0.55 + 0.8 * vLeaf.w) * mix(vec3(1.0), vec3(1.25, 1.0, 0.7), t2.r); through = 0.2;
  }
  float nl = dot(n, uSunDir), sun = max(nl, 0.0) + through * max(-nl, 0.0);
  vec3 col = alb * (uSunColor * sun + mix(uHorizonColor, uSkyColor, 0.5 + 0.5 * n.z) * (0.55 + 0.3 * n.z));
  o = vec4(aerial(col, vRel), 1.0);
}`;

/** A coconut palm 1 unit = 1 m, about 9 m tall. */
function palmMesh() {
  const pos = [], nor = [], leaf = [], idx = [], RINGS = 7, SIDES = 6, top = [1.3, 0, 8.6];
  const spine = (t) => [1.3 * t * t, 0, 8.6 * t];
  for (let i = 0; i <= RINGS; i++) for (let k = 0; k <= SIDES; k++) {
    const t = i / RINGS, a = (TAU * k) / SIDES, r = 0.19 - 0.09 * t + 0.12 * Math.exp(-t * 14), c = spine(t);
    pos.push(c[0] + r * Math.cos(a), r * Math.sin(a), c[2]); nor.push(Math.cos(a), Math.sin(a), 0); leaf.push(t, k / SIDES, 0);
    if (i < RINGS && k < SIDES) { const q = i * (SIDES + 1) + k; idx.push(q, q + 1, q + SIDES + 1, q + 1, q + SIDES + 2, q + SIDES + 1); }
  }
  const r = rng(77);
  for (let f = 0; f < 17; f++) {
    const a = f * 2.39996, rise = 0.95 - 1.35 * (f / 17) + 0.2 * r(), L = 3.1 + 0.9 * r(), ca = Math.cos(a), sa = Math.sin(a), SEG = 7, base = pos.length / 3;
    for (let i = 0; i <= SEG; i++) {
      const u = i / SEG, d = L * u * (1 - 0.18 * u * u), z = rise * d - 0.24 * d * d * (0.7 + 0.3 * u), w = 0.62 * Math.sin(Math.PI * Math.min(0.96, 0.1 + 0.88 * u)) ** 0.7;
      for (let k = -1; k <= 1; k++) { pos.push(top[0] + ca * d - sa * k * w, top[1] + sa * d + ca * k * w, top[2] + z - 0.34 * w * Math.abs(k)); nor.push(-sa * k * 0.45 - ca * 0.2, ca * k * 0.45 - sa * 0.2, 0.87); leaf.push(u, k, 1); }
      if (i < SEG) for (let k = 0; k < 2; k++) { const q = base + 3 * i + k; idx.push(q, q + 1, q + 3, q + 1, q + 4, q + 3); }
    }
  }
  return { pos, nor, leaf, idx };
}
/** A crown of overlapping leaf masses, about 1 m in radius. */
function bushMesh(masses, R, S) {
  const pos = [], nor = [], leaf = [], idx = [], r = rng(31), full = masses > 4 ? 1 : 1.3;
  for (let m = 0; m < masses; m++) {
    const a0 = m * 2.4, far = m ? 0.62 : 0, c = [far * Math.cos(a0), far * Math.sin(a0), m ? 0.28 + 0.3 * r() : 0.62], w = full * (m ? 0.42 + 0.2 * r() : 0.62), base = pos.length / 3;
    for (let i = 0; i <= R; i++) for (let k = 0; k <= S; k++) {
      const e = (i / R - 0.42) * Math.PI * 0.86, a = (TAU * k) / S, x = Math.cos(e) * Math.cos(a), y = Math.cos(e) * Math.sin(a), z = Math.sin(e);
      pos.push(c[0] + w * x, c[1] + w * y, Math.max(c[2] + 0.85 * w * z, -0.1)); nor.push(x + 0.5 * c[0], y + 0.5 * c[1], z + 0.35); leaf.push(k / S + m * 0.37, i / R * 0.6 + m * 0.21, 2);
      if (i < R && k < S) { const q = base + i * (S + 1) + k; idx.push(q, q + 1, q + S + 1, q + 1, q + S + 2, q + S + 1); }
    }
  }
  return { pos, nor, leaf, idx };
}

// Native scenes baked by Tide Forge: palms near the launch, a lifeguard tower, a safety boat on the sand.
const PROP_VS = /* glsl */`
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNor; layout(location=2) in float aMat; layout(location=3) in float aAo;
layout(location=4) in vec4 iPlace; layout(location=5) in vec2 iTurn; // position, scale; cos, sin
uniform mat4 uViewProj; uniform vec3 uOffset; uniform vec4 uBreeze; // direction, phase, 1 = bends
out vec3 vRel, vNor; out float vAo; flat out int vMat;
void main() {
  vec3 p = aPos * iPlace.w; p.xy = vec2(iTurn.x * p.x - iTurn.y * p.y, iTurn.y * p.x + iTurn.x * p.y);
  p.xy += uBreeze.w * uBreeze.xy * (0.004 * p.z * p.z + 0.012 * p.z * sin(uBreeze.z * 1.7 + iPlace.x + 0.4 * p.y));
  vRel = iPlace.xyz + uOffset + p; vRel.z -= dot(vRel.xy, vRel.xy) / 14.8e6;
  vNor = vec3(iTurn.x * aNor.x - iTurn.y * aNor.y, iTurn.y * aNor.x + iTurn.x * aNor.y, aNor.z); vAo = aAo; vMat = int(aMat + 0.5);
  gl_Position = uViewProj * vec4(vRel, 1.0);
}`;
const PROP_FS = LIGHTING_GLSL + SKY_GLSL + /* glsl */`
in vec3 vRel, vNor; in float vAo; flat in int vMat; out vec4 o; uniform vec4 uMat[8]; uniform int uLeaf;
void main() {
  vec3 n = normalize(vNor), V = normalize(-vRel); vec4 m = uMat[vMat]; if (dot(n, V) < 0.0) n = -n;
  if (vMat == uLeaf) m.rgb *= vec3(0.75, 0.42, 0.8); // older leaves than the asset's, to sit with the rest of the grove
  vec3 col = shadeSurface(m.rgb * mix(0.45, 1.0, clamp(vAo, 0.0, 1.0)), m.a, 0.0, n, V, vRel); // at an edge vAo is read outside its triangle
  if (vMat == uLeaf) col += 0.35 * m.rgb * uSunColor * max(-dot(n, uSunDir), 0.0); // light through the frond
  o = vec4(aerial(col, vRel), 1.0);
}`;
const PROPS = ['palm_tall', 'palm_lean', 'tower', 'rib'];

export class Shore {
  constructor(gl, caps, files) {
    this.gl = gl; this.files = files;
    this.terrain = program(gl, TERRAIN_VS, TERRAIN_FS, 'beach');
    this.hillProg = program(gl, HILL_VS, HILL_FS, 'hills');
    this.plantProg = program(gl, PLANT_VS, PLANT_FS, 'plants');
    const n = noise(); this.noise = n;
    this.noiseTex = texture(gl, n.N, n.N, n.data, { wrap: gl.REPEAT, mips: true }); anisotropy(gl, caps, 4);
    this.white = texture(gl, 1, 1, new Uint8Array([128, 128, 128, 255]));
    this.strips = []; this.plants = []; this.hills = null; this.props = []; this.files ??= {};
    this.propProg = program(gl, PROP_VS, PROP_FS, 'scenery');
  }
  /** Fetch the baked scenery; the beach is complete without it. Keeps the bytes for a lost context. */
  async load(base) {
    await Promise.all(PROPS.map(async (id) => {
      const get = async (n) => { const r = await fetch(`${base}assets/baked/${n}`); if (!r.ok) throw new Error(`${n}: HTTP ${r.status}`); return r; };
      try { const info = await (await get(`${id}.json`)).json(); this.files[id] = { info, bytes: await (await get(info.mesh.file)).arrayBuffer() }; } catch (e) { console.warn('scenery left out:', e.message); }
    }));
  }

  setWorld(sea, wind) {
    const { gl } = this, v = sea.venue, p = this.place = PLACE[v.id] ?? PLACE.bay;
    for (const s of [...this.strips, ...this.plants, ...(this.hills ? [this.hills] : [])]) this._free(s);
    this.sea = sea; this.wind = wind; this.venue = v; this.strips = []; this.plants = []; this.hills = null;
    this.cs = Math.cos(v.shoreDir); this.sn = Math.sin(v.shoreDir);
    if (!v.dry?.length) { this._props(); return; }
    // Run-up after Stockdon, 0.043 sqrt(H L), halved for waves already broken offshore: DESIGN CHOICE.
    const H = sea.Hs.swell || sea.Hs.wind, T = sea.swell ? sea.swell.Tp : TAU / sea.windSea.wp;
    this.swash = { T: sea.swell ? T : Math.max(2 * T, 3), up: clamp(0.0215 * Math.sqrt(H * 1.56 * T * T), 0.03, 0.6) };
    for (const [a, b] of v.dry) this._strip(a, b, p);
    const main = v.dry[v.dry.length - 1];
    if (main[1] === Infinity) { this._hills(p.hills, main[0]); this._plants(p, main[0]); }
    this._props();
  }
  _free(m) { const gl = this.gl; gl.deleteVertexArray(m.vao); for (const b of new Set(Object.values(m.buffers))) gl.deleteBuffer(b); gl.deleteBuffer(m.indexBuffer); }
  /** Where the launch is, seen from the usual start: DESIGN CHOICES, scenery only. */
  _props() {
    for (const m of this.props) this._free(m);
    this.props = [];
    const v = this.venue, main = v?.dry?.[v.dry.length - 1]; if (!main || main[1] !== Infinity) return;
    const gl = this.gl, r = rng(99), shore = main[0], start = shore + 22, dune = this.place.dune, r0 = v.spawn.y * this.cs - v.spawn.x * this.sn, lists = { palm_tall: [], palm_lean: [], tower: [], rib: [] };
    const put = (id, s, q, yaw, scale = 1, up = 0) => lists[id].push(s * this.cs - q * this.sn, s * this.sn + q * this.cs, this._height(s, q, start, dune) + up, scale, Math.cos(yaw), Math.sin(yaw));
    put('tower', shore + 15, r0 + 18, v.shoreDir + Math.PI); put('rib', shore + 7, r0 - 9, v.shoreDir + 2.6, 1, 0.18);
    for (let n = 0; n < ({ reef: 16, lagoon: 7 }[v.id] ?? 0); n++) put(n % 3 ? 'palm_tall' : 'palm_lean', shore + 25 + 22 * r(), r0 + (r() - 0.5) * 130, TAU * r(), 0.9 + 0.35 * r(), -0.05);
    this.launch = [shore * this.cs - r0 * this.sn, shore * this.sn + r0 * this.cs];
    for (const id of PROPS) {
      const file = this.files[id], list = lists[id]; if (!file || !list.length) continue;
      const { info: { mesh: M }, bytes } = file, A = M.attributes, T = { float32: gl.FLOAT, int16: gl.SHORT, uint8: gl.UNSIGNED_BYTE }, buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(bytes, M.vertexOffset, M.vertexCount * M.stride), gl.STATIC_DRAW);
      const at = (a) => ({ buffer, size: a.size, type: T[a.type], normalized: a.normalized, stride: M.stride, offset: a.offset }), data = new Float32Array(list), Index = M.indexType === 'uint32' ? Uint32Array : Uint16Array;
      const m = vertexArray(gl, { 0: at(A.position), 1: at(A.normal), 2: at(A.material), 3: at(A.ao), 4: { data, size: 4, stride: 24, offset: 0, divisor: 1 }, 5: { data, size: 2, stride: 24, offset: 16, divisor: 1 } },
        new Index(bytes.slice(M.indexOffset, M.indexOffset + M.indexCount * Index.BYTES_PER_ELEMENT)));
      const colors = new Float32Array(32); M.materials.slice(0, 8).forEach((q, i) => { colors.set(q.color, 4 * i); colors[4 * i + 3] = q.roughness; });
      this.props.push({ ...m, lods: M.lods, size: Index.BYTES_PER_ELEMENT, colors, instances: list.length / 6, leaf: M.materials.findIndex((q) => q.name === 'Frond'), bends: id.startsWith('palm') ? 1 : 0 });
    }
  }
  /** Height of the land with the dunes of the vertex shader, for placing plants. */
  _height(s, r, start, dune) {
    const v = this.venue, end = v.s0Range[1], base = s <= end ? -v.depthAt(s) : -v.depthAt(end) + 0.022 * (s - end);
    const n = this.noise.at(r / 256, s / 256, 0), m = this.noise.at(r / 64, s / 64, 0), k = smoothstep(start, start + 45, s);
    return base + k * dune * (1.6 * n * n + 0.8 * (m - 0.35));
  }
  _strip(a, b, place) {
    const v = this.venue, end = v.s0Range[1], S = [], R = [], inland = b === Infinity, limit = inland ? end + 1500 : b;
    // Dense where the swash runs, coarse inland.
    const walk = (from, to, dir) => { for (let s = from, d = 0.4; dir * (to - s) > 0; s += dir * d, d = Math.min(d * 1.13, inland ? 90 : 6)) S.push(s); };
    walk(a, limit, 1); S.push(limit);
    for (let s = a - 0.4, d = 0.4; s > a - 16; d *= 1.3, s -= d) S.push(s);
    if (!inland) { for (let s = b - 0.4, d = 0.4; s > b - 14; d *= 1.3, s -= d) S.push(s); for (let s = b + 0.4, d = 0.4; s < b + 12; d *= 1.3, s += d) S.push(s); }
    S.sort((x, y) => x - y);
    for (let i = -64; i <= 64; i++) R.push(i * 4);
    for (let r = 256, d = 6; r < 9000; d *= 1.16) { r += d; R.push(r); R.unshift(-r); }
    const data = new Float32Array(3 * S.length * R.length), idx = []; let q = 0;
    for (const s of S) { const z = s <= end ? -v.depthAt(s) : -v.depthAt(end) + 0.022 * (s - end); for (const r of R) { data[q++] = s; data[q++] = r; data[q++] = z; } }
    for (let j = 0; j + 1 < S.length; j++) for (let i = 0; i + 1 < R.length; i++) { const k = j * R.length + i; idx.push(k, k + 1, k + R.length, k + 1, k + R.length + 1, k + R.length); }
    const m = vertexArray(this.gl, { 0: { data, size: 3 } }, new Uint32Array(idx));
    m.start = inland ? a + 22 : 1e6; m.dune = inland ? place.dune : 0; this.strips.push(m);
  }
  /** Ridges in a fan behind the coast: polar grid, valleys running down to the sea. */
  _hills(h, shore) {
    const A = 560, D = 46, pos = new Float32Array(3 * (A + 1) * (D + 1)), n = this.noise, idx = [], N = A + 1, arc = 2.75;
    // Valleys cut from the crest to the coast: ridged noise, long down the slope and narrow along the shore.
    const height = (a, d) => {
      const x = a * 6 + h.seed * 3.7, k = (d - h.near) / (h.far - h.near), y = d / 1000, bend = 0.5 * n.at(x / 9, y / 9, 0);
      const mass = 0.4 + 1.1 * n.at(x / 19 + 0.13 * h.seed, 0.31, 0), edge = smoothstep(arc / 2, arc / 2 - 0.5, Math.abs(a)), body = smoothstep(-0.02, 0.85, k) ** 1.15;
      const r1 = n.at(x / 6.4 + bend * 0.3, y / 34 + 0.2, 2), r2 = n.at(x / 2.5 + bend * 0.5, y / 11, 2), r3 = n.at(x / 0.9, y / 3.4, 2);
      return h.height * edge * body * mass * (0.18 + 0.78 * r1 + 0.36 * r2 * r1 * 1.4 + 0.10 * r3) - 18;
    };
    for (let j = 0; j <= D; j++) for (let i = 0; i <= A; i++) {
      const a = arc * (i / A - 0.5), d = h.near + (h.far - h.near) * (j / D) ** 1.4, z = height(a, d), s = shore + d * Math.cos(a), r = d * Math.sin(a) * 1.35, q = 3 * (j * N + i);
      pos[q] = s * this.cs - r * this.sn; pos[q + 1] = s * this.sn + r * this.cs; pos[q + 2] = z;
      if (i < A && j < D) { const k = j * N + i; idx.push(k, k + 1, k + N, k + 1, k + N + 1, k + N); }
    }
    const nor = new Float32Array(pos.length), at = (i, j) => 3 * (clamp(j, 0, D) * N + clamp(i, 0, A));
    for (let j = 0; j <= D; j++) for (let i = 0; i <= A; i++) {
      const a = at(i - 1, j), b = at(i + 1, j), c = at(i, j - 1), d = at(i, j + 1), u = [0, 1, 2].map((k) => pos[b + k] - pos[a + k]), w = [0, 1, 2].map((k) => pos[d + k] - pos[c + k]);
      let x = u[1] * w[2] - u[2] * w[1], y = u[2] * w[0] - u[0] * w[2], z = u[0] * w[1] - u[1] * w[0]; const s = Math.sign(z) / (Math.hypot(x, y, z) || 1);
      nor.set([x * s, y * s, z * s], at(i, j));
    }
    this.hills = vertexArray(this.gl, { 0: { data: pos, size: 3 }, 1: { data: nor, size: 3 } }, new Uint32Array(idx));
  }
  _plants(place, shore) {
    const r = rng(4711), id = this.venue.id, start = shore + 22, sets = [];
    const put = (list, s, q, scale, width, sink = 0.15) => { const z = this._height(s, q, start, place.dune) - sink; list.push([s * this.cs - q * this.sn, s * this.sn + q * this.cs, z, scale, TAU * r(), r(), width, 0]); };
    const palms = [], bushes = [], far = [], launch = this.venue.spawn.y * this.cs - this.venue.spawn.x * this.sn, grove = (q) => this.noise.at(q / 700 + 0.3, 0.4, 0);
    const wanted = id === 'reef' ? 330 : id === 'lagoon' ? 90 : 0;
    for (let n = 0; palms.length < wanted && n < 6000; n++) { const q = (r() - 0.5) * 4200; if (grove(q) < 0.42 + 0.25 * r()) continue; put(palms, shore + 24 + 85 * r() ** 1.5, q, 0.75 + 0.5 * r(), 1); }
    // A belt behind the beach, then scattered crowns inland.
    const many = { reef: 3600, bay: 3200, lagoon: 1300 }[id] ?? 1500;
    for (let n = 0; n < many; n++) {
      const belt = n % 5 < 3, q = (r() - 0.5) * (n % 3 ? 5600 : 13000), s = shore + (id === 'bay' ? 48 : 38) + (belt ? 34 * r() : 420 * r() ** 1.2), k = grove(q + 300);
      if (k < (id === 'lagoon' ? 0.45 : 0.30) + (belt ? 0.12 : 0.35) * r()) continue;
      const tall = id !== 'lagoon' && r() < (id === 'bay' ? 0.6 : 0.4); put(Math.abs(q - launch) < 450 ? bushes : far, s, q, tall ? 2.6 + 3.4 * r() : 1.0 + 1.5 * r(), tall ? 0.8 + 0.4 * r() : 1.2 + 0.8 * r(), 0.3);
    }
    for (const [mesh, list] of [[palmMesh(), palms], [bushMesh(7, 4, 7), bushes], [bushMesh(3, 3, 6), far]]) if (list.length) {
      const inst = new Float32Array(list.flat()), gl = this.gl;
      const m = vertexArray(gl, { 0: { data: new Float32Array(mesh.pos), size: 3 }, 1: { data: new Float32Array(mesh.nor), size: 3 }, 2: { data: new Float32Array(mesh.leaf), size: 3 },
        3: { data: inst, size: 4, stride: 32, offset: 0, divisor: 1 }, 4: { data: inst, size: 4, stride: 32, offset: 16, divisor: 1 } }, new Uint16Array(mesh.idx));
      m.instances = list.length; sets.push(m);
    }
    this.plants = sets;
  }

  /** Uniforms of BOTTOM_GLSL; one unit, plus nothing else. */
  upload(prog, unit, cam) {
    const { gl, place: p } = this, { u } = prog, m = (v) => v - WORLD * Math.floor(v / WORLD), c = Math.cos(this.wind.dirTo), s = Math.sin(this.wind.dirTo);
    bindTexture(gl, unit, this.noiseTex, u.uNoise2);
    gl.uniform4f(u.uWorld ?? null, m(cam[0]), m(cam[1]), m(cam[0] * c + cam[1] * s), m(cam[1] * c - cam[0] * s));
    gl.uniform3fv(u.uSand ?? null, p.sand); gl.uniform3fv(u.uGrowth ?? null, p.growth); gl.uniform4fv(u.uBed ?? null, p.bed);
  }

  draw(frame, sky, foam) {
    if (!this.strips.length) return;
    const { gl, place } = this, cam = frame.camPos, s = cam[0] * this.cs + cam[1] * this.sn, r = cam[1] * this.cs - cam[0] * this.sn;
    gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
    const common = (prog) => { gl.useProgram(prog.p); uploadLighting(gl, prog, frame); sky.upload(prog, 2); gl.uniformMatrix4fv(prog.u.uViewProj, false, frame.viewProj); this.upload(prog, 5, cam); gl.uniform3fv(prog.u.uScrub ?? null, place.scrub); };
    let u = this.terrain.u; common(this.terrain);
    bindTexture(gl, 4, foam.pattern, u.uFoamPattern);
    gl.uniform4f(u.uShore, this.cs, this.sn, s, r);
    for (const m of this.strips) {
      gl.uniform4f(u.uTerrain, cam[2], Math.round(r / 64) * 64, m.dune, m.start);
      gl.uniform4f(u.uSwash, (frame.time / this.swash.T) % 4096, this.swash.up, 0, m.start);
      gl.bindVertexArray(m.vao); gl.drawElements(gl.TRIANGLES, m.count, m.indexType, 0);
    }
    if (this.hills) {
      common(this.hillProg); u = this.hillProg.u;
      gl.uniform3f(u.uOffset, -cam[0], -cam[1], -cam[2]); gl.uniform3fv(u.uRock, place.hills.color); gl.uniform2f(u.uHill, place.hills.height, place.hills.green);
      gl.bindVertexArray(this.hills.vao); gl.drawElements(gl.TRIANGLES, this.hills.count, this.hills.indexType, 0);
    }
    if (this.plants.length) {
      common(this.plantProg); u = this.plantProg.u;
      gl.uniform3f(u.uOffset, -cam[0], -cam[1], -cam[2]);
      const k = 0.5 + 0.06 * this.wind.U10; gl.uniform3f(u.uBreeze, k * Math.cos(this.wind.dirTo), k * Math.sin(this.wind.dirTo), frame.time % 1000);
      for (const m of this.plants) { gl.bindVertexArray(m.vao); gl.drawElementsInstanced(gl.TRIANGLES, m.count, m.indexType, 0, m.instances); }
    }
    if (this.props.length) {
      common(this.propProg); u = this.propProg.u; const far = Math.hypot(cam[0] - this.launch[0], cam[1] - this.launch[1]) > 130;
      gl.uniform3f(u.uOffset, -cam[0], -cam[1], -cam[2]);
      const k = 0.5 + 0.06 * this.wind.U10;
      for (const m of this.props) {
        const l = m.lods[far ? m.lods.length - 1 : 0];
        gl.uniform4fv(u.uMat, m.colors); gl.uniform1i(u.uLeaf, m.leaf); gl.uniform4f(u.uBreeze, k * Math.cos(this.wind.dirTo), k * Math.sin(this.wind.dirTo), frame.time % 1000, m.bends);
        gl.bindVertexArray(m.vao); gl.drawElementsInstanced(gl.TRIANGLES, l.count, m.indexType, l.first * m.size, m.instances);
      }
    }
    gl.bindVertexArray(null);
  }
}
