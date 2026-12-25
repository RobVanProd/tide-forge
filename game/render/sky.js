// Sky: one atmosphere for the background, the light on every object, the haze and the
// reflection in the water.
//
// Clear air is computed once per sun position on the CPU, in float64: transmittance table, multiple
// scattering table (Hillaire 2020) and a sky-view table over (azimuth from the sun,
// elevation). frame.light is integrated from the same table, so nothing is read back from the GPU.
//
// Clouds are ray marched into a panorama a few rows per frame. Three slots rotate:
// two are shown and cross-faded, one is being drawn for the time it will be shown.
// Each lookup moves the view ray with the cloud layer, so the two shown agree and
// nothing pulses. A small mipmapped map of the whole sky, `env`, is composed
// every frame from both and is what the water reflects.
//
// Limits: no cloud shadows on the sea, one sun position per world, clouds drift but
// do not grow or decay.
import { DEG, clamp, smoothstep } from '../sim/math.js';
import { program, texture, framebuffer, bindTexture, drawFullscreen, FULLSCREEN_VS } from './gl.js';

// ---- where the sun is ------------------------------------------------------------------------
// DESIGN CHOICES: latitudes and the season (declination 12 degrees, late April or August); hours by
// clock except in the evening, which is defined by the height of the sun.
export const TIMES_OF_DAY = ['morning', 'noon', 'afternoon', 'sunset'];
const LATITUDE = { reef: 21, lagoon: 28, bay: 45 };
const HOUR = { morning: 8.6, noon: 12.4, afternoon: 15.9 };
const DECLINATION = 12 * DEG, EVENING = 7.5 * DEG;

/** Unit vector toward the sun, x east, y north, z up. `time` is a name, an hour, or {elevation, azimuth} in
 *  radians with the azimuth counter-clockwise from east. */
export function sunDirection(time = 'afternoon', venueId = 'reef') {
  if (time && typeof time === 'object') {
    const e = time.elevation, a = time.azimuth;
    return [Math.cos(e) * Math.cos(a), Math.cos(e) * Math.sin(a), Math.sin(e)];
  }
  const lat = (LATITUDE[venueId] ?? 30) * DEG, sl = Math.sin(lat), cl = Math.cos(lat), sd = Math.sin(DECLINATION), cd = Math.cos(DECLINATION);
  const at = (h) => { // hour angle positive in the afternoon
    const c = Math.cos(h), s = Math.sin(h);
    return [-cd * s, sd * cl - cd * sl * c, sd * sl + cd * cl * c];
  };
  if (time === 'sunset') return at(Math.acos(clamp((Math.sin(EVENING) - sd * sl) / (cd * cl), -1, 1)));
  return at(((typeof time === 'number' ? time : HOUR[time] ?? HOUR.afternoon) - 12) * 15 * DEG);
}

// ---- clear atmosphere ------------------------------------------------------------------------
// Kilometres. Rayleigh, ozone and aerosol values after Bruneton 2017 / Hillaire 2020.
const RG = 6360, RT = 6460;
const RAY = [5.802e-3, 13.558e-3, 33.1e-3], OZONE = [0.65e-3, 1.881e-3, 0.085e-3];
// DESIGN CHOICE: sea-salt haze of optical depth about 0.09, a clean trade-wind value; albedo 0.93, g 0.77.
const MIE = 0.075, MIE_ALBEDO = 0.93, G = 0.77, H_MIE = 1.2, H_RAY = 8;
const SEA_ALBEDO = 0.06;
export const SUN_RADIANCE = 1.3; // solar irradiance above the air / pi: puts a sunlit white sheet near 1

const TW = 96, TH = 24, MW = 24, MH = 12;
export const LUT_W = 64, LUT_H = 64;

export class Atmosphere {
  constructor(sunDir, haze = 1) {
    this.sunDir = sunDir; this.mie = MIE * haze;
    this.T = new Float64Array(TW * TH * 3); this.M = new Float64Array(MW * MH * 3);
    this._e = [0, 0, 0]; this._s = [0, 0, 0]; this._m = [0, 0, 0];
    this._transmittance(); this._multiple();
    this.lut = this._skyView();
  }
  _extinction(h, out) {
    const r = Math.exp(-h / H_RAY), m = this.mie * Math.exp(-h / H_MIE), o = Math.max(0, 1 - Math.abs(h - 25) / 15);
    for (let c = 0; c < 3; c++) out[c] = RAY[c] * r + m + OZONE[c] * o;
    out[3] = r; out[4] = m;
  }
  _transmittance() {
    const H = Math.sqrt(RT * RT - RG * RG), e = [];
    for (let j = 0; j < TH; j++) for (let i = 0; i < TW; i++) {
      const rho = (H * j) / (TH - 1), r = Math.sqrt(rho * rho + RG * RG), lo = RT - r, hi = rho + H;
      const d = lo + ((hi - lo) * i) / (TW - 1), mu = d > 0 ? clamp((H * H - rho * rho - d * d) / (2 * r * d), -1, 1) : 1;
      const N = 40, od = [0, 0, 0];
      for (let n = 0; n < N; n++) { // quadratic spacing: the air is dense near the start
        const a = (n / N) ** 2 * d, b = ((n + 1) / N) ** 2 * d, t = 0.5 * (a + b);
        this._extinction(Math.max(0, Math.sqrt(r * r + t * t + 2 * r * mu * t) - RG), e);
        for (let c = 0; c < 3; c++) od[c] += e[c] * (b - a);
      }
      for (let c = 0; c < 3; c++) this.T[3 * (j * TW + i) + c] = Math.exp(-od[c]);
    }
  }
  /** Sunlight left at height h for a sun at cosine mu from the zenith; soft at the horizon over the disc. */
  sunAt(h, mu, out) {
    const r = RG + h, H = Math.sqrt(RT * RT - RG * RG), rho = Math.sqrt(Math.max(0, r * r - RG * RG));
    const horizon = -Math.sqrt(Math.max(0, 1 - (RG / r) ** 2)), up = smoothstep(horizon - 0.005, horizon + 0.005, mu);
    if (up <= 0) { out[0] = out[1] = out[2] = 0; return out; }
    const m = Math.max(mu, horizon), d = -r * m + Math.sqrt(Math.max(0, r * r * (m * m - 1) + RT * RT));
    const x = clamp((d - (RT - r)) / (rho + H - (RT - r)), 0, 1) * (TW - 1), y = clamp(rho / H, 0, 1) * (TH - 1);
    return this._fetch(this.T, TW, TH, x, y, up, out);
  }
  _fetch(A, w, h, x, y, k, out) {
    const i = Math.min(Math.floor(x), w - 2), j = Math.min(Math.floor(y), h - 2), u = x - i, v = y - j, p = 3 * (j * w + i), q = p + 3 * w;
    for (let c = 0; c < 3; c++) out[c] = k * ((A[p + c] * (1 - u) + A[p + 3 + c] * u) * (1 - v) + (A[q + c] * (1 - u) + A[q + 3 + c] * u) * v);
    return out;
  }
  _ms(h, mu, out) { return this._fetch(this.M, MW, MH, clamp(0.5 + 0.5 * mu, 0, 1) * (MW - 1), clamp(Math.sqrt(h / 100), 0, 1) * (MH - 1), 1, out); }

  /** March one ray. `phase` null: isotropic scattering, for the multiple-scattering table. */
  _march(h0, mu, sunMu, nu, N, phase, out, transfer) {
    const r = RG + h0, b = r * mu, disc = RG * RG - r * r + b * b, ground = mu < 0 && disc >= 0;
    const L = ground ? -b - Math.sqrt(disc) : -b + Math.sqrt(b * b + RT * RT - r * r);
    const e = [], s = this._s, m = this._m, T = [1, 1, 1];
    const pr = phase ? (3 / (16 * Math.PI)) * (1 + nu * nu) : 1 / (4 * Math.PI);
    // Cornette-Shanks
    const pm = phase ? (3 / (8 * Math.PI)) * ((1 - G * G) * (1 + nu * nu)) / ((2 + G * G) * Math.pow(1 + G * G - 2 * G * nu, 1.5)) : 1 / (4 * Math.PI);
    out[0] = out[1] = out[2] = 0;
    const sinPart = nu - mu * sunMu; // so that the sun's cosine follows the curved path
    for (let n = 0; n < N; n++) {
      const a = (n / N) ** 2 * L, z = ((n + 1) / N) ** 2 * L, d = z - a, t = 0.5 * (a + z);
      const ri = Math.sqrt(r * r + t * t + 2 * r * mu * t), h = Math.max(0, ri - RG), ms = clamp((r * sunMu + t * (mu * sunMu + sinPart)) / ri, -1, 1);
      this._extinction(h, e); this.sunAt(h, ms, s);
      if (phase) this._ms(h, ms, m); else m[0] = m[1] = m[2] = 0;
      for (let c = 0; c < 3; c++) {
        const br = RAY[c] * e[3], bm = MIE_ALBEDO * e[4], step = Math.exp(-e[c] * d), J = s[c] * (br * pr + bm * pm) + m[c] * (br + bm);
        const w = T[c] * (1 - step) / e[c];
        out[c] += J * w;
        if (transfer) transfer[c] += (br + bm) * w;
        T[c] *= step;
      }
    }
    if (ground) {
      const ms = clamp((r * sunMu + L * (mu * sunMu + sinPart)) / RG, -1, 1);
      this.sunAt(0, ms, s);
      for (let c = 0; c < 3; c++) out[c] += T[c] * s[c] * Math.max(ms, 0) * SEA_ALBEDO / Math.PI;
    }
    return out;
  }
  _multiple() {
    const D = 8, L = [0, 0, 0], sum = [0, 0, 0], f = [0, 0, 0];
    for (let j = 0; j < MH; j++) for (let i = 0; i < MW; i++) {
      const h = (j / (MH - 1)) ** 2 * 100 * 0.999, ms = (2 * i) / (MW - 1) - 1, ss = Math.sqrt(1 - ms * ms);
      sum.fill(0); f.fill(0);
      for (let a = 0; a < D; a++) for (let b = 0; b < D; b++) {
        const mu = 1 - (2 * a + 1) / D, az = ((b + 0.5) / D) * Math.PI;
        this._march(h, mu, ms, mu * ms + Math.sqrt(1 - mu * mu) * ss * Math.cos(az), 16, null, L, f);
        for (let c = 0; c < 3; c++) sum[c] += L[c];
      }
      for (let c = 0; c < 3; c++) this.M[3 * (j * MW + i) + c] = sum[c] / (D * D) / (1 - f[c] / (D * D));
    }
  }
  /** Table over azimuth from the sun (quadratic) and elevation (quadratic). */
  _skyView() {
    const out = new Float32Array(LUT_W * LUT_H * 4), L = [0, 0, 0], sm = this.sunDir[2], ss = Math.sqrt(Math.max(0, 1 - sm * sm));
    for (let j = 0; j < LUT_H; j++) for (let i = 0; i < LUT_W; i++) {
      const el = (Math.PI / 2) * (j / (LUT_H - 1)) ** 2, az = Math.PI * (i / (LUT_W - 1)) ** 2, mu = Math.sin(el + 1e-4);
      this._march(0.01, mu, sm, clamp(mu * sm + Math.cos(el) * ss * Math.cos(az), -1, 1), 28, true, L, null);
      for (let c = 0; c < 3; c++) out[4 * (j * LUT_W + i) + c] = L[c] * Math.PI * SUN_RADIANCE;
      out[4 * (j * LUT_W + i) + 3] = 1;
    }
    return out;
  }
  /** Clear-sky radiance toward a direction given by elevation and azimuth from the sun. */
  radiance(el, az, out = [0, 0, 0]) {
    const x = Math.sqrt(Math.abs(Math.atan2(Math.sin(az), Math.cos(az))) / Math.PI) * (LUT_W - 1), y = Math.sqrt(clamp(el / (Math.PI / 2), 0, 1)) * (LUT_H - 1);
    const i = Math.min(Math.floor(x), LUT_W - 2), j = Math.min(Math.floor(y), LUT_H - 2), u = x - i, v = y - j, A = this.lut, p = 4 * (j * LUT_W + i), q = p + 4 * LUT_W;
    for (let c = 0; c < 3; c++) out[c] = (A[p + c] * (1 - u) + A[p + 4 + c] * u) * (1 - v) + (A[q + c] * (1 - u) + A[q + 4 + c] * u) * v;
    return out;
  }
  /** Direct sunlight / pi at height h km. */
  sun(h = 0, out = [0, 0, 0]) { this.sunAt(h, this.sunDir[2], out); for (let c = 0; c < 3; c++) out[c] *= SUN_RADIANCE; return out; }
}

const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** frame.light from an atmosphere. `cover` is the cloud cover, which whitens and slightly lifts the ambient light. */
export function lightFrom(air, cover = 0.35) {
  const sun = air.sun(0), L = [0, 0, 0], sky = [0, 0, 0], hor = [0, 0, 0], all = [0, 0, 0];
  let ws = 0, wh = 0, wa = 0;
  for (let j = 0; j < 24; j++) for (let i = 0; i < 24; i++) {
    const el = ((j + 0.5) / 24) * (Math.PI / 2), az = ((i + 0.5) / 24) * Math.PI, solid = Math.cos(el), cosine = solid * Math.sin(el);
    air.radiance(el, az, L);
    const up = smoothstep(20 * DEG, 40 * DEG, el), low = el < 12 * DEG ? 1 : 0;
    for (let c = 0; c < 3; c++) { sky[c] += L[c] * solid * up; hor[c] += L[c] * solid * low; all[c] += L[c] * cosine; }
    ws += solid * up; wh += solid * low; wa += cosine;
  }
  const warm = air.sun(1.5);
  for (let c = 0; c < 3; c++) {
    sky[c] /= ws; hor[c] /= wh; all[c] /= wa;
    // DESIGN CHOICE: a cumulus seen from below and from the side averages about a third of a sunlit white surface.
    const cloud = 0.3 * warm[c] * (0.35 + 0.65 * air.sunDir[2]) + 0.35 * sky[c];
    sky[c] += (cloud - sky[c]) * cover * 0.7; hor[c] += (cloud - hor[c]) * cover * 0.4; all[c] += (cloud - all[c]) * cover * 0.6;
  }
  // Exposure for a scene of mid tones in this light, a little darker in low light as a photographer would. DESIGN CHOICE.
  const key = lum(sun) * (0.25 + 0.55 * air.sunDir[2]) + 0.8 * lum(all);
  // White balance as on a camera set to daylight that follows the light part of the way. DESIGN CHOICE: 40%.
  const DAY = [1.13, 1.05, 0.95], now = sun.map((v, c) => 0.75 * v + 0.6 * all[c]), k = lum(DAY) / Math.max(lum(now), 1e-6);
  const white = DAY.map((d, c) => 1 / (d * Math.pow((now[c] * k) / d, 0.4))), wl = lum(white);
  for (let c = 0; c < 3; c++) white[c] /= wl;
  return {
    sunDir: air.sunDir.slice(), sunColor: sun, skyColor: sky, horizonColor: hor, skyIrradiance: all,
    waterColor: [0.02, 0.06, 0.09].map((k, c) => k * (sun[c] * air.sunDir[2] + all[c]) + 0.03 * sky[c]), // the ocean refines this
    exposure: 1.65 / Math.pow(Math.max(key, 1e-4), 0.7),
    white,
  };
}

// ---- shaders ---------------------------------------------------------------------------------

// Panorama coordinates: u azimuth, v = sqrt(elevation), so rows are dense at the horizon.
const PANO = /* glsl */`
vec2 panoUv(vec3 d) { return vec2(atan(d.y, d.x) * 0.15915494, sqrt(clamp(asin(clamp(d.z, 0.0, 1.0)) * 0.63661977, 0.0, 1.0))); }
vec3 panoDir(vec2 uv) { float a = uv.x * 6.2831853, e = uv.y * uv.y * 1.5707963; return vec3(cos(e) * cos(a), cos(e) * sin(a), sin(e)); }
`;

/** Reflection, haze and background lookups for any program. Upload with sky.upload(). */
export const SKY_GLSL = PANO + /* glsl */`
uniform sampler2D uEnv;       // whole sky with clouds, no sun disc, mipmapped
uniform vec4 uAir;            // extinction per km (rgb) near the surface, sin of the horizon dip
/** Sky radiance toward d; spread = half width of the averaged cone, radians. */
vec3 envRadiance(vec3 d, float spread) {
  vec2 uv = panoUv(d);
  float el = uv.y * uv.y * 1.5708, du = spread * 0.159 * float(textureSize(uEnv, 0).x) / max(cos(el), 0.2);
  float dv = spread * float(textureSize(uEnv, 0).y) / (3.1416 * max(uv.y, 0.08));
  return textureLod(uEnv, uv, log2(max(1.0, sqrt(du * dv)))).rgb;
}
/** Haze between the eye and a point at rel (metres, camera-relative). */
vec3 aerial(vec3 col, vec3 rel) {
  float d = length(rel);
  vec3 t = exp(-uAir.rgb * d * 0.001);
  return col * t + textureLod(uEnv, panoUv(vec3(rel.xy / d, 0.012)), 2.0).rgb * (1.0 - t);
}
`;

const NOISE_FS = /* glsl */`
in vec2 vUv; out vec4 o; uniform float uZ;
uint h3(ivec3 p) { uvec3 v = uvec3(p) * uvec3(1597334673u, 3812015801u, 2798796415u); uint n = (v.x ^ v.y ^ v.z) * 1597334673u; n ^= n >> 15; n *= 2246822519u; n ^= n >> 13; return n; }
vec3 r3(ivec3 p) { uint n = h3(p); return vec3(uvec3(n, n * 16807u, n * 48271u) >> 8) / 16777216.0; }
ivec3 wrap(ivec3 p, int m) { return ((p % m) + m) % m; }
float worley(vec3 p, int m) {
  p *= float(m); ivec3 c = ivec3(floor(p)); vec3 f = p - vec3(c); float d = 9.0;
  for (int k = -1; k <= 1; k++) for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) { vec3 q = vec3(i, j, k) + r3(wrap(c + ivec3(i, j, k), m)) - f; d = min(d, dot(q, q)); }
  return 1.0 - clamp(sqrt(d), 0.0, 1.0);
}
float grad(ivec3 c, vec3 f, int m) { vec3 g = r3(wrap(c, m) + 71) * 2.0 - 1.0; return dot(normalize(g + 1e-4), f); }
float perlin(vec3 p, int m) {
  p *= float(m); ivec3 c = ivec3(floor(p)); vec3 f = p - vec3(c), w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float r = 0.0;
  for (int n = 0; n < 8; n++) { ivec3 e = ivec3(n & 1, (n >> 1) & 1, n >> 2); vec3 q = mix(1.0 - w, w, vec3(e)); r += q.x * q.y * q.z * grad(c + e, f - vec3(e), m); }
  return r;
}
void main() {
  vec3 p = vec3(vUv, uZ);
  float pf = 0.5 + 0.9 * (perlin(p, 4) + 0.5 * perlin(p, 8) + 0.25 * perlin(p, 16));
  float w1 = worley(p, 5), w2 = worley(p, 10), w3 = worley(p, 20);
  float w = w1 * 0.625 + w2 * 0.25 + w3 * 0.125;
  o = vec4(clamp(pf, 0.0, 1.0), clamp(w * 0.75 + (pf - 0.5) * 0.7, 0.0, 1.0), w2 * 0.6 + w3 * 0.4, w3);
}`;

// Trade-wind cumulus: flat bases, domed tops, gathered in fields and streets. DESIGN CHOICE: all shapes, the
// extinction of 30 per km (thin for a cumulus, so that few steps see it) and the scattering octaves.
const CLOUD_FS = PANO + /* glsl */`
in vec2 vUv; out vec4 o;
uniform highp sampler3D uNoise; uniform sampler2D uSkyLut;
uniform vec3 uSunDir, uSun, uAmbient, uGround; uniform vec4 uLayer; // base, top (km), cover, haze per km
uniform vec4 uField;    // drift (km), wind direction
uniform int uSteps;
const float RE = 6360.0;
float shell(float z, float h) { float b = RE * z; return -b + sqrt(b * b + 2.0 * RE * h + h * h); }
float cover(vec2 p) {
  // Fields of a few km, stretched along the wind into streets.
  vec2 q = vec2(dot(p, uField.zw), dot(p, vec2(-uField.w, uField.z)));
  float a = texture(uNoise, vec3(q.x / 23.0, q.y / 13.0, 0.31)).r, b = texture(uNoise, vec3(q.x / 9.0, q.y / 6.1, 0.77)).r;
  return a * 0.55 + b * 0.45;
}
float density(vec3 p, float h, bool fine) {
  p.xy += uField.xy;
  float c = smoothstep(0.62 - 0.5 * uLayer.z, 0.95 - 0.42 * uLayer.z, cover(p.xy));
  if (c <= 0.0) return 0.0;
  float t = (h - uLayer.x) / (uLayer.y - uLayer.x), top = 0.18 + 0.82 * c;
  float form = smoothstep(0.0, 0.07, t) * (1.0 - smoothstep(top * 0.45, top, t));
  vec4 n = texture(uNoise, p / vec3(2.3, 2.3, 2.1));
  float d = n.g * 1.25 * form - (1.0 - 0.78 * c * sqrt(form));
  if (d <= 0.0) return 0.0;
  if (fine) { vec4 m = texture(uNoise, p / vec3(0.61, 0.61, 0.53)); d -= (1.0 - m.b) * 0.26 * (1.0 - 0.6 * min(d * 3.0, 1.0)); }
  return clamp(d * 3.2, 0.0, 1.0);
}
float hash(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
float hg(float c, float g) { return (1.0 - g * g) / (12.566 * pow(1.0 + g * g - 2.0 * g * c, 1.5)); }
void main() {
  vec3 d = panoDir(vUv);
  float t0 = shell(d.z, uLayer.x), t1 = shell(d.z, uLayer.y);
  float T = 1.0, seen = 0.0, w = 0.0; vec3 C = vec3(0.0);
  float mu = dot(d, uSunDir), far = 70.0;
  if (t0 < far) {
    t1 = min(t1, t0 + 24.0);
    const float K = 30.0; // extinction, 1/km, inside a cloud
    // Long steps through clear air, short ones inside; both grow with distance as the pixel does.
    float t = t0 + (0.03 + 0.004 * t0) * hash(gl_FragCoord.xy), inside = 0.0;
    for (int i = 0; i < uSteps && t < t1; i++) {
      float dt = 0.024 + 0.0035 * t, big = dt * 2.5;
      vec3 p = d * t; float h = length(p + vec3(0.0, 0.0, RE)) - RE;
      float q = density(p, h, inside > 0.0);
      if (q <= 0.0) { inside -= 1.0; t += inside > 0.0 ? dt : big; continue; }
      if (inside <= 0.0 && i > 0) { inside = 4.0; t -= big - dt; continue; }  // first contact: go back and look closer
      inside = 4.0;
      float od = 0.0, s = 0.035;
      for (int k = 0; k < 6; k++) { vec3 l = p + uSunDir * s; float hl = length(l + vec3(0.0, 0.0, RE)) - RE; if (hl < uLayer.y) od += density(l, hl, k < 2) * s; s *= 1.75; }
      od *= K;
      // Octaves of forward scattering stand in for the many scatterings inside.
      float a = 1.0, b = 1.0, sun = 0.0;
      for (int k = 0; k < 4; k++) { sun += a * mix(hg(mu, 0.75 * b), hg(mu, -0.18 * b), 0.3) * exp(-od * b); a *= 0.70; b *= 0.38; }
      float rise = clamp((h - uLayer.x) / (uLayer.y - uLayer.x), 0.0, 1.0);
      vec3 J = uSun * 3.14159 * sun * 1.45 + uAmbient * (0.5 + 0.8 * rise) + uGround * (1.0 - rise) * 0.6;
      float e = exp(-q * K * dt);
      C += T * (1.0 - e) * J; seen += T * (1.0 - e) * t; w += T * (1.0 - e); T *= e; t += dt;
      if (T < 0.01) { T = 0.0; break; }
    }
  }
  // High thin cirrus, combed along another direction.
  float tc = min(shell(d.z, 9.0), 140.0); vec2 pc = (d.xy * tc + uField.xy * 0.6) * mat2(0.8, 0.6, -0.6, 0.8);
  float ci = texture(uNoise, vec3(pc.x / 61.0, pc.y / 17.0, 0.13)).r * 0.6 + texture(uNoise, vec3(pc.x / 19.0, pc.y / 4.1, 0.57)).r * 0.4;
  ci = smoothstep(0.52, 0.86, ci) * smoothstep(0.02, 0.18, d.z) * 0.34;
  vec3 ice = uSun * 3.14159 * (hg(mu, 0.6) * 0.8 + 0.05) + uAmbient * 0.7;
  float alpha = 1.0 - T;
  // Haze in front of the cloud turns it into sky.
  float haze = exp(-(w > 0.0 ? seen / w : 0.0) * uLayer.w);
  C *= haze; alpha *= haze;
  C += (1.0 - alpha) * ci * ice; alpha += (1.0 - alpha) * ci;
  o = vec4(C, alpha);
}`;

const SKY_COMMON = PANO + /* glsl */`
uniform sampler2D uSkyLut, uCloudA, uCloudB;
uniform vec3 uSunDir, uSunDisc; uniform vec4 uDriftA, uDriftB; // shift of the layer in units of its height; mix in uDriftB.z
vec3 clearSky(vec3 d) {
  float az = abs(atan(d.y * uSunDir.x - d.x * uSunDir.y, dot(d.xy, uSunDir.xy))) * 0.31830989, el = asin(clamp(d.z, 0.0, 1.0)) * 0.63661977;
  vec2 s = vec2(textureSize(uSkyLut, 0));
  return texture(uSkyLut, (sqrt(vec2(az, el)) * (s - 1.0) + 0.5) / s).rgb;
}
vec4 clouds(vec3 d) {
  vec4 a = textureLod(uCloudA, panoUv(normalize(vec3(d.xy - uDriftA.xy * d.z, d.z))), 0.0);
  vec4 b = textureLod(uCloudB, panoUv(normalize(vec3(d.xy - uDriftB.xy * d.z, d.z))), 0.0);
  return mix(a, b, uDriftB.z);
}`;
const ENV_FS = SKY_COMMON + /* glsl */`
in vec2 vUv; out vec4 o;
void main() { vec3 d = panoDir(vUv); vec4 c = clouds(d); o = vec4(clearSky(d) * (1.0 - c.a) + c.rgb, 1.0); }`;
const SKY_VS = /* glsl */`
uniform mat4 uInv; out vec3 vDir;
void main() { vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); vec4 a = uInv * vec4(p, 1.0, 1.0); vDir = a.xyz / a.w; gl_Position = vec4(p, 1.0, 1.0); }`;
const SKY_FS = SKY_COMMON + /* glsl */`
in vec3 vDir; out vec4 o;
void main() {
  vec3 d = normalize(vDir); vec4 c = clouds(vec3(d.xy, max(d.z, 0.0)));
  vec3 col = clearSky(d);
  // Disc of 0.27 degrees with limb darkening, and the bright ring sea salt makes round it.
  float a = acos(clamp(dot(d, uSunDir), -1.0, 1.0)), r = a / 0.0047;
  col += uSunDisc * (r < 1.0 ? 0.4 + 0.6 * sqrt(1.0 - r * r) : 0.0) + uSunDisc * 6e-4 / (1.0 + pow(a / 0.02, 2.0));
  // Below the horizon only through gaps in the mesh: keep the haze colour. Alpha 0: nothing solid here, see ocean.js.
  o = vec4(col * (1.0 - c.a) + c.rgb, 0.0);
}`;

const PANO_SIZE = { low: [1536, 384, 90], medium: [3072, 768, 140], high: [4096, 1024, 170] };
const PERIOD = 6;           // s between panoramas
const LAYER = [0.75, 2.05]; // km, cloud base and highest top: DESIGN CHOICE, trade-wind cumulus

export class Sky {
  constructor(gl, caps, quality) {
    this.gl = gl; this.caps = caps;
    this.noiseProg = program(gl, FULLSCREEN_VS, NOISE_FS, 'cloud noise');
    this.cloudProg = program(gl, FULLSCREEN_VS, CLOUD_FS, 'clouds');
    this.envProg = program(gl, FULLSCREEN_VS, ENV_FS, 'sky map');
    this.skyProg = program(gl, SKY_VS, SKY_FS, 'sky');
    this._noise();
    const hdr = caps.hdr;
    this.env = texture(gl, 512, 256, null, { ...hdr, mips: true, wrap: gl.REPEAT });
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.envFb = framebuffer(gl, this.env);
    this.lut = null; this.slots = []; this.time = 0; this.light = null;
    this.setQuality(quality);
  }
  _noise() {
    const gl = this.gl, N = 64, t = this.noise = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, t);
    gl.texStorage3D(gl.TEXTURE_3D, 5, gl.RGBA8, N, N, N);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.REPEAT);
    const f = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.viewport(0, 0, N, N); gl.useProgram(this.noiseProg.p);
    for (let z = 0; z < N; z++) {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t, 0, z);
      gl.uniform1f(this.noiseProg.u.uZ, (z + 0.5) / N);
      drawFullscreen(gl);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(f);
  }
  setQuality(quality) {
    const gl = this.gl, [w, h, steps] = PANO_SIZE[quality] ?? PANO_SIZE.medium;
    if (this.w === w) return;
    for (const s of this.slots) { gl.deleteTexture(s.tex); gl.deleteFramebuffer(s.fb); }
    this.w = w; this.h = h; this.steps = steps;
    this.slots = [0, 1, 2].map(() => {
      const tex = texture(gl, w, h, null, { ...this.caps.hdr, wrap: gl.REPEAT });
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return { tex, fb: framebuffer(gl, tex), t: 0 };
    });
    if (this.air) this._restart();
  }

  /** New place, time of day or weather. `wind` is {U10, dirTo}. */
  setScene({ sunDir, cover = 0.35, haze = 1, wind, time = 0 }) {
    const gl = this.gl;
    this.air = new Atmosphere(sunDir, haze); this.cover = cover; this.haze = haze;
    this.light = lightFrom(this.air, cover);
    if (this.lut) gl.deleteTexture(this.lut);
    // Half floats would need packing on the CPU; WebGL converts Float32Array only for float types.
    this.lut = texture(gl, LUT_W, LUT_H, toHalf(this.air.lut), { internal: gl.RGBA16F, format: gl.RGBA, type: gl.HALF_FLOAT });
    // DESIGN CHOICE: the cloud layer moves 1.25 times as fast as the 10 m wind.
    this.drift = [1.25e-3 * wind.U10 * Math.cos(wind.dirTo), 1.25e-3 * wind.U10 * Math.sin(wind.dirTo)];
    this.windDir = [Math.cos(wind.dirTo), Math.sin(wind.dirTo)];
    this.time = time;
    // Extinction near the sea surface per km, from the same air.
    const e = []; this.air._extinction(0.02, e);
    this.extinction = e.slice(0, 3);
    this._restart();
  }
  _restart() {
    // One panorama now; the next is drawn while this one is shown alone.
    const s = this.slots[0], n = this.h / 16;
    s.t = this.time; for (let y = 0; y < this.h; y += n) { this._rows(s, y, n); this.gl.flush(); }
    this.ready = 1; this.row = 0; this.from = this.time; this.slots[1].t = this.time + 1.5 * PERIOD;
  }
  _rows(slot, y, n) {
    const { gl, air } = this, { p, u } = this.cloudProg, high = air.sun(1.4), L = this.light;
    gl.bindFramebuffer(gl.FRAMEBUFFER, slot.fb); gl.viewport(0, 0, this.w, this.h);
    gl.enable(gl.SCISSOR_TEST); gl.scissor(0, y, this.w, n);
    gl.useProgram(p);
    bindTexture(gl, 0, this.noise, u.uNoise, gl.TEXTURE_3D);
    gl.uniform3fv(u.uSunDir, L.sunDir); gl.uniform3fv(u.uSun, high); gl.uniform3fv(u.uAmbient, L.skyIrradiance);
    gl.uniform3f(u.uGround, 0.05 * high[0] * L.sunDir[2], 0.08 * high[1] * L.sunDir[2], 0.12 * high[2] * L.sunDir[2]);
    gl.uniform4f(u.uLayer, LAYER[0], LAYER[1], this.cover, 0.028 * this.haze);
    // Clouds move with the wind: the field is read upwind of the ray.
    gl.uniform4f(u.uField, -this.drift[0] * slot.t, -this.drift[1] * slot.t, this.windDir[0], this.windDir[1]);
    gl.uniform1i(u.uSteps, this.steps);
    drawFullscreen(gl);
    gl.disable(gl.SCISSOR_TEST); gl.bindTexture(gl.TEXTURE_3D, null);
  }

  /** Advance the clouds to world time t and refresh the reflection map. */
  update(t) {
    const gl = this.gl, S = this.slots;
    if (t < this.time - 1e-6 || t > this.time + 4 * PERIOD) { this.time = t; this._restart(); }
    this.time = t;
    // `ready` panoramas are finished, S[ready] is being drawn, S[0] fades into S[1] from time `from`.
    const next = S[this.ready], share = clamp((t - this.from) / PERIOD, 0, 1), want = Math.ceil(share * this.h);
    if (want > this.row) { const n = Math.min(want - this.row, Math.ceil(this.h / 24)); this._rows(next, this.row, n); this.row += n; }
    if (this.row >= this.h && share >= 1) {
      if (this.ready === 1) this.ready = 2; else S.push(S.shift());
      this.row = 0; this.from = t; S[2].t = t + 1.5 * PERIOD; // middle of the time it will be seen most
    }
    this.mix = this.ready < 2 ? 0 : clamp((t - this.from) / PERIOD, 0, 1);
    const { p, u } = this.envProg;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.envFb); gl.viewport(0, 0, 512, 256); gl.useProgram(p);
    this._uniforms(u);
    drawFullscreen(gl);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.env); gl.generateMipmap(gl.TEXTURE_2D);
  }
  _uniforms(u) {
    const { gl, time: t } = this, S = this.slots, B = this.ready < 2 ? S[0] : S[1], mean = 1.15; // km, height whose motion the lookup follows
    bindTexture(gl, 1, this.lut, u.uSkyLut); bindTexture(gl, 2, S[0].tex, u.uCloudA); bindTexture(gl, 3, B.tex, u.uCloudB);
    gl.uniform3fv(u.uSunDir, this.light.sunDir);
    const a = (t - S[0].t) / mean, b = (t - B.t) / mean;
    gl.uniform4f(u.uDriftA, this.drift[0] * a, this.drift[1] * a, 0, 0);
    gl.uniform4f(u.uDriftB, this.drift[0] * b, this.drift[1] * b, this.mix, 0);
  }
  draw(frame) {
    const gl = this.gl, { p, u } = this.skyProg, c = this.light.sunColor;
    gl.useProgram(p); this._uniforms(u);
    gl.uniformMatrix4fv(u.uInv, false, frame.invViewProj);
    // Real disc radiance is irradiance / 6.8e-5 sr, beyond half float after exposure: capped at 600 (DESIGN CHOICE), the bloom does the rest.
    gl.uniform3f(u.uSunDisc, c[0] * 600, c[1] * 600, c[2] * 600);
    drawFullscreen(gl);
  }
  /** For programs that include SKY_GLSL. */
  upload(prog, unit) {
    const { gl, extinction: e } = this;
    bindTexture(gl, unit, this.env, prog.u.uEnv);
    gl.uniform4f(prog.u.uAir ?? null, e[0], e[1], e[2], 0);
  }
}

/** Float32 to IEEE half, rounding to nearest; values stay far below 65504 here. */
export function toHalf(a) {
  const f = new Float32Array(1), i = new Uint32Array(f.buffer), out = new Uint16Array(a.length);
  for (let n = 0; n < a.length; n++) {
    f[0] = a[n]; const b = i[0], s = (b >>> 16) & 0x8000, m = b & 0x7fffffff;
    if (m < 0x33000001) out[n] = s;
    else if (m < 0x38800000) out[n] = s | Math.round(Math.abs(f[0]) * 16777216);
    else if (m > 0x477fe000) out[n] = s | 0x7bff;
    else out[n] = s | ((m - 0x38000000 + 0x1000) >>> 13);
  }
  return out;
}
