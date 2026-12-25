// GLSL twin of game/sim/sea.js and the gust lookup of game/sim/wind.js.
//
// Every formula here has a line-for-line counterpart in the simulation; change
// both or neither. tests/windsurf/parity.cjs compares the two in a browser.
//
// Use: put SEA_GLSL in the shader, call uploadSea(gl, prog, sea, { origin }) with
// the camera's world x, y once per program and frame, and evaluate
//   vec3 seaPosition(vec2 q, out SeaInfo info)
// q is the UNDISPLACED mesh point relative to `origin`; the result is relative to
// `origin` in x, y and absolute in z. All large numbers (tile offsets, phases,
// time) are reduced in float64 before upload.
//
// Cost per call: 36 texel fetches for the wind sea, 4 for the profile, 38 for a swell. For far
// water pass weights below 1 to seaPositionLod to fade a tile whose waves are
// smaller than the mesh or the pixel, and add seaTileSlopeVar to the roughness.
//
// The table texture is the table of sea.js plus a few rows made from it here: where a wave of each
// height begins to break (surfOnsets). They only serve the picture; `run` and `speed` in SeaInfo come from them.
import { MAX_SWELL } from '../sim/sea.js';

export const SEA_GLSL = /* glsl */`
struct SeaInfo {
  vec3 normal;      // unit normal of the drawn surface
  vec3 velocity;    // water velocity at the surface, m/s
  float depth;      // still-water depth, m, negative on land
  float foam;       // 0..1 source of white water: whitecaps and breaking swell
  float breaking;   // 0..1 roller at this point (front of a breaking wave)
  float intensity;  // 0..1 breaking intensity of the whole local wave
  float front;      // 1 steepest part of the face, 0 crest and trough, < 0 back
  float jacobian;   // fold measure of the chop, 1 = undisturbed, small = sharp crest
  float swellHeight;// local crest-to-trough height of the swell, m
  vec2 waveDir;     // travel direction of the swell
  float att;        // wind-sea attenuation by depth and fetch
  float run;        // way the crest this point belongs to has gone since it began to break, m; negative = still to go, below -1000 never
  float speed;      // speed of the crest, m/s
};
uniform highp sampler2D uSeaA;      // tiles stacked in y, frames n and n+1: h, Dx, Dy
uniform highp sampler2D uSeaB;
uniform highp sampler2D uSeaTable;  // cross-shore table, see Sea._table
uniform vec4 uSeaTime;              // mix between frames, frame rate, swell omega, swell ky
uniform vec4 uSeaTileAxes;          // cells per metre along the tile axes
uniform vec4 uSeaTileOrigin;        // tile coordinates of the origin, cells
uniform vec4 uSeaShore;             // cos, sin of shoreDir; integer and fractional table cell of the origin
uniform vec4 uSeaChop;              // mean lift, 1 / chop, foam threshold, foam half width
uniform vec4 uSeaSurf;              // swell count, height levels, levels per metre, table width
uniform vec4 uSeaSwell[${MAX_SWELL}]; // phase in turns at the origin, alongshore k, omega, 0
uniform vec4 uSeaTileSlopeVar;      // slope variance per tile: along, cross (tile 1), along, cross (tile 2)

// sin and cos of 2 pi x: half-angle Taylor polynomials, the same as in sea.js.
vec2 seaTurn(float x) {
  float y = (x - floor(x + 0.5)) * 3.14159265358979, q = y * y;
  float s = y * (1.0 + q * (-1.0 / 6.0 + q * (1.0 / 120.0 + q * (-1.0 / 5040.0 + q * (1.0 / 362880.0 - q / 39916800.0)))));
  float c = 1.0 + q * (-0.5 + q * (1.0 / 24.0 + q * (-1.0 / 720.0 + q * (1.0 / 40320.0 + q * (-1.0 / 3628800.0 + q / 479001600.0)))));
  return vec2(2.0 * s * c, 1.0 - 2.0 * s * s);
}
float seaStep(float a, float b, float x) { float t = clamp((x - a) / (b - a), 0.0, 1.0); return t * t * (3.0 - 2.0 * t); }

// One tile: value, tile-axis derivatives and time difference of (h, Dx, Dy).
void seaTile(int n, vec2 q, out vec3 v, out vec3 dx, out vec3 dy, out vec3 dt) {
  vec2 ax = n == 0 ? uSeaTileAxes.xy : uSeaTileAxes.zw, o = n == 0 ? uSeaTileOrigin.xy : uSeaTileOrigin.zw;
  vec2 u = vec2(q.x * ax.x + q.y * ax.y, q.y * ax.x - q.x * ax.y) + o;
  vec2 i = floor(u + 0.5), a = u - i;
  ivec2 c = ivec2(i);
  vec3 wx = vec3(0.5 * (0.5 - a.x) * (0.5 - a.x), 0.75 - a.x * a.x, 0.5 * (0.5 + a.x) * (0.5 + a.x));
  vec3 gx = vec3(a.x - 0.5, -2.0 * a.x, a.x + 0.5);
  vec3 wy = vec3(0.5 * (0.5 - a.y) * (0.5 - a.y), 0.75 - a.y * a.y, 0.5 * (0.5 + a.y) * (0.5 + a.y));
  vec3 gy = vec3(a.y - 0.5, -2.0 * a.y, a.y + 0.5);
  vec3 du = vec3(0.0), dv = vec3(0.0);
  v = vec3(0.0); dt = vec3(0.0);
  for (int j = 0; j < 3; j++) {
    int row = ((c.y + j - 1) & 127) + 128 * n;
    ivec2 p0 = ivec2((c.x - 1) & 127, row), p1 = ivec2(c.x & 127, row), p2 = ivec2((c.x + 1) & 127, row);
    vec3 l = texelFetch(uSeaA, p0, 0).xyz, m = texelFetch(uSeaA, p1, 0).xyz, r = texelFetch(uSeaA, p2, 0).xyz;
    vec3 dl = texelFetch(uSeaB, p0, 0).xyz - l, dm = texelFetch(uSeaB, p1, 0).xyz - m, dr = texelFetch(uSeaB, p2, 0).xyz - r;
    dt += wy[j] * (wx.x * dl + wx.y * dm + wx.z * dr);
    l += uSeaTime.x * dl; m += uSeaTime.x * dm; r += uSeaTime.x * dr;
    vec3 e = wx.x * l + wx.y * m + wx.z * r;
    v += wy[j] * e; dv += gy[j] * e; du += wy[j] * (gx.x * l + gx.y * m + gx.z * r);
  }
  dx = ax.x * du - ax.y * dv; dy = ax.y * du + ax.x * dv; dt *= uSeaTime.y;
}

// Table cell of an offset from the origin: x = index, y = fraction, z = metres
// seaward of the table (negative) where the profile continues unchanged.
vec3 seaCell(float ds) {
  float l = ds + uSeaShore.w, f = floor(l), j = uSeaShore.z + f, u = l - f;
  if (j < 0.0) return vec3(0.0, 0.0, j + u);
  if (j > uSeaSurf.w - 2.0) return vec3(uSeaSurf.w - 2.0, 1.0, 0.0);
  return vec3(j, u, 0.0);
}

/** Still-water depth at an offset from the origin, without evaluating waves. */
float seaDepth(vec2 q) {
  vec3 c = seaCell(dot(q, uSeaShore.xy)); int j = int(c.x);
  return mix(texelFetch(uSeaTable, ivec2(j, 0), 0).x, texelFetch(uSeaTable, ivec2(j + 1, 0), 0).x, c.y);
}

// Angle of a vector to 0.0003, the same with every driver.
float seaAngle(vec2 v) {
  vec2 a = abs(v); float q = min(a.x, a.y) / max(max(a.x, a.y), 1e-12), z = q * q, r = ((-0.0464964749 * z + 0.15931422) * z - 0.327622764) * z * q + q;
  if (a.y > a.x) r = 1.57079637 - r;
  if (v.x < 0.0) r = 3.14159274 - r;
  return v.y < 0.0 ? -r : r;
}

// Swell height and gradient (x, y, t) at a displaced offset p.
float seaSwell(vec2 p, out vec3 grad, inout SeaInfo info) {
  float r = p.y * uSeaShore.x - p.x * uSeaShore.y;
  vec3 cell = seaCell(dot(p, uSeaShore.xy));
  int j = int(cell.x), M = int(uSeaSurf.x), nH = int(uSeaSurf.y);
  float u = cell.y, slope = (cell.z < 0.0 || (cell.x >= uSeaSurf.w - 2.0 && u >= 1.0)) ? 0.0 : 1.0;
  vec2 Z = vec2(0.0), Zs = vec2(0.0), Zr = vec2(0.0), Zt = vec2(0.0);
  for (int m = 0; m < M; m++) {
    vec4 a = texelFetch(uSeaTable, ivec2(j, 1 + m), 0), d = texelFetch(uSeaTable, ivec2(j + 1, 1 + m), 0) - a, w = uSeaSwell[m];
    vec2 t = seaTurn(w.x + a.x + (w.y * r + a.y * (u + cell.z) + 0.5 * d.y * u * u) * 0.15915494309189535);
    float amp = a.z + d.z * u, k = a.y + d.y * u;
    vec2 e = vec2(t.y, t.x), z = amp * e, turned = vec2(-z.y, z.x);
    Z += z; Zs += slope * d.z * e + k * turned; Zr += w.y * turned; Zt -= w.z * turned;
  }
  float A = max(length(Z), 1e-9), c = Z.x / A, s = Z.y / A;
  vec4 r0 = texelFetch(uSeaTable, ivec2(j, 0), 0), r1 = texelFetch(uSeaTable, ivec2(j + 1, 0), 0);
  float dK = r1.z - r0.z, K = r0.z + dK * u, hs = uSeaSurf.z;
  float g = clamp(2.0 * A * hs / K, 0.0, float(nH - 1)), l = min(floor(g), float(nH - 2)), v = g - l;
  int row = 1 + M + int(l);
  vec4 t00 = texelFetch(uSeaTable, ivec2(j, row), 0), t10 = texelFetch(uSeaTable, ivec2(j + 1, row), 0);
  vec4 t01 = texelFetch(uSeaTable, ivec2(j, row + 1), 0), t11 = texelFetch(uSeaTable, ivec2(j + 1, row + 1), 0);
  vec4 lo = t00 + (t10 - t00) * u, hi = t01 + (t11 - t01) * u, P = lo + (hi - lo) * v;
  vec4 Ds = t10 - t00 + (t11 - t01 - t10 + t00) * v, Dh = (hi - lo) * hs;
  float R = P.x, p1 = P.z, q1 = P.w, f = sqrt(1.0 - p1 * p1 - q1 * q1), e = q1 / (1.0 + f), den = 1.0 / (1.0 - p1 * s + q1 * c);
  float w = f * (c + e) * den, wa = (-f * s + w * (p1 * c + q1 * s)) * den, ff = f * (1.0 + f) * (1.0 + f);
  float wp = ((-p1 / f) * (c + e) + f * p1 * q1 / ff + w * s) * den;
  float wq = ((-q1 / f) * (c + e) + f * (1.0 / (1.0 + f) + q1 * q1 / ff) - w * c) * den;
  float wh = Dh.x * A * w + R * A * (wp * Dh.z + wq * Dh.w);
  float ws = slope * (Ds.x * A * w + R * A * (wp * Ds.z + wq * Ds.w) - wh * 2.0 * A * dK / (K * K));
  float g1 = R * w + 2.0 * wh / K, g2 = R * wa;
  vec2 gz = vec2(g1 * c - g2 * s, g1 * s + g2 * c);
  float es = dot(gz, Zs) + ws, er = dot(gz, Zr);
  grad = vec3(es * uSeaShore.x - er * uSeaShore.y, es * uSeaShore.y + er * uSeaShore.x, dot(gz, Zt));
  float top = 1.0 - e * q1;
  info.front = (top * s - e * p1 * c - p1) / (sqrt(top * top + e * e * p1 * p1) - p1);
  info.intensity = P.y; info.swellHeight = 2.0 * R * A;
  float toe = 0.6 - 1.4 * sqrt(P.y);
  info.breaking = P.y * seaStep(-0.35, 0.05, info.front) * seaStep(toe - 0.25, toe + 0.25, w);
  // Neighbouring heights break a few metres apart: in between lies in between. Farther apart they mean different waves.
  int lv = int(l), at = 1 + M + nH;
  float on0 = texelFetch(uSeaTable, ivec2(j, at + (lv >> 2)), 0)[lv & 3], on1 = texelFetch(uSeaTable, ivec2(j, at + ((lv + 1) >> 2)), 0)[(lv + 1) & 3];
  float kr = mix(r0.w, r1.w, u), lean = p1 / sqrt(top * top + e * e * p1 * p1), hold = sqrt(max(1.0 - lean * lean, 0.0));
  // Phase since the crest, which is where front = 0: the angle of (c, s) less the two of the crest.
  vec2 rise = vec2(top, e * p1), z1 = vec2(c * rise.x + s * rise.y, s * rise.x - c * rise.y);
  float lead = seaAngle(vec2(z1.x * hold + z1.y * lean, z1.y * hold - z1.x * lean));
  if (lead < -1.5) lead += 6.2831853;                     // the water in front of a crest up to and past the trough is its own
  info.run = cell.x + u + cell.z - lead / kr - (abs(on0 - on1) < 40.0 ? mix(on0, on1, v) : v < 0.5 ? on0 : on1);
  float sr = clamp(uSeaTime.w / kr, -1.0, 1.0), cr = sqrt(1.0 - sr * sr);
  info.waveDir = vec2(cr * uSeaShore.x - sr * uSeaShore.y, cr * uSeaShore.y + sr * uSeaShore.x);
  float eta = R * A * w, speed = uSeaTime.z / kr; info.speed = speed;
  float along = eta * 9.81 / speed * (1.0 - info.breaking) + speed * info.breaking;
  info.velocity.xy = info.velocity.xy * (1.0 - info.breaking) + along * info.waveDir;
  return eta;
}

vec3 seaPositionLod(vec2 q, vec2 weight, out SeaInfo info) {
  vec3 v1, x1, y1, t1, v2, x2, y2, t2;
  seaTile(0, q, v1, x1, y1, t1); seaTile(1, q, v2, x2, y2, t2);
  vec3 v = weight.x * v1 + weight.y * v2, dx = weight.x * x1 + weight.y * x2, dy = weight.x * y1 + weight.y * y2, dt = weight.x * t1 + weight.y * t2;
  vec3 cell = seaCell(dot(q, uSeaShore.xy));
  vec4 r0 = texelFetch(uSeaTable, ivec2(int(cell.x), 0), 0), r1 = texelFetch(uSeaTable, ivec2(int(cell.x) + 1, 0), 0);
  float inside = (cell.z < 0.0 || (cell.x >= uSeaSurf.w - 2.0 && cell.y >= 1.0)) ? 0.0 : 1.0;
  float a = r0.y + (r1.y - r0.y) * cell.y;
  vec2 da = inside * (r1.y - r0.y) * uSeaShore.xy;
  vec3 pos = vec3(q + a * v.yz, a * v.x + a * a * uSeaChop.x);
  // Label-space Jacobian of p = q + att D and gradient of z, then to world space.
  float a00 = 1.0 + a * dx.y + v.y * da.x, a01 = a * dy.y + v.y * da.y, a10 = a * dx.z + v.z * da.x, a11 = 1.0 + a * dy.z + v.z * da.y;
  float J = a00 * a11 - a01 * a10;
  vec2 h = a * vec2(dx.x, dy.x) + (v.x + 2.0 * a * uSeaChop.x) * da;
  vec2 g = vec2(a11 * h.x - a10 * h.y, a00 * h.y - a01 * h.x) / J;
  vec2 rate = a * dt.yz;
  float zt = a * dt.x - dot(g, rate);
  info.velocity = vec3(rate * uSeaChop.y, 0.0);
  info.jacobian = J; info.att = a;
  info.breaking = info.intensity = info.front = info.swellHeight = 0.0; info.waveDir = vec2(0.0); info.run = -1e4; info.speed = 1.0;
  info.depth = seaDepth(pos.xy);
  if (uSeaSurf.x > 0.5 && info.depth > 0.0) {
    vec3 s;
    pos.z += seaSwell(pos.xy, s, info);
    g += s.xy; zt += s.z;
  }
  info.velocity.z = zt + dot(info.velocity.xy, g);
  info.normal = normalize(vec3(-g, 1.0));
  info.foam = max(info.breaking, 1.0 - seaStep(uSeaChop.z - uSeaChop.w, uSeaChop.z + uSeaChop.w, J));
  return pos;
}
vec3 seaPosition(vec2 q, out SeaInfo info) { return seaPositionLod(q, vec2(1.0), info); }
`;

/** Gust ratio (1 = mean) at an offset from the origin: the field Wind.gust reads. */
export const WIND_GLSL = /* glsl */`
uniform highp sampler2D uWindField;  // 256 x 256, one channel per frequency band
uniform vec4 uWindAxes[2];           // cells per metre along the tile axes, two bands per vector
uniform vec4 uWindOrigin[2];
uniform vec2 uWindGust;              // gustiness, uniform pulse factor
float windBand(vec2 q, vec2 ax, vec2 o, int ch) {
  vec2 u = vec2(q.x * ax.x + q.y * ax.y, q.y * ax.x - q.x * ax.y) + o, i = floor(u + 0.5), a = u - i;
  ivec2 c = ivec2(i);
  vec3 wx = vec3(0.5 * (0.5 - a.x) * (0.5 - a.x), 0.75 - a.x * a.x, 0.5 * (0.5 + a.x) * (0.5 + a.x));
  vec3 wy = vec3(0.5 * (0.5 - a.y) * (0.5 - a.y), 0.75 - a.y * a.y, 0.5 * (0.5 + a.y) * (0.5 + a.y));
  float s = 0.0;
  for (int j = 0; j < 3; j++) for (int k = 0; k < 3; k++)
    s += wy[j] * wx[k] * texelFetch(uWindField, ivec2((c.x + k - 1) & 255, (c.y + j - 1) & 255), 0)[ch];
  return s;
}
float windGust(vec2 q) {
  float g = windBand(q, uWindAxes[0].xy, uWindOrigin[0].xy, 0) + windBand(q, uWindAxes[0].zw, uWindOrigin[0].zw, 1)
    + windBand(q, uWindAxes[1].xy, uWindOrigin[1].xy, 2) + windBand(q, uWindAxes[1].zw, uWindOrigin[1].zw, 3);
  return max(1.0 + uWindGust.x * g, 0.05) * uWindGust.y;
}
`;

const onsets = new WeakMap(); // sea.gpu -> rows
/** Where a wave begins to break, read off the breaking intensity in the table of the sea: for every node of s and every
 *  height level the table coordinate of the start of the breaking it is in, or of the next one it will meet; 1e4 = none.
 *  Four levels to a texel. */
export function surfOnsets(gpu) {
  if (onsets.has(gpu)) return onsets.get(gpu);
  const { data: T, width: n } = gpu.table, L = gpu.heightLevels, M = gpu.swellCount, rows = Math.ceil(L / 4), out = new Float32Array(4 * n * rows).fill(1e4);
  for (let l = 0; l < L; l++) {
    const Q = (i) => T[4 * ((1 + M + l) * n + i) + 1], put = (i, v) => { out[4 * ((l >> 2) * n + i) + (l & 3)] = v; };
    let next = 1e4;
    for (let i = n - 1; i >= 0; i--) { if (Q(i) > 0 && !(i && Q(i - 1) > 0)) next = i - 0.5; if (!(Q(i) > 0)) put(i, next); }
    for (let i = 0, on = 0; i < n; i++) if (Q(i) > 0) { if (!(i && Q(i - 1) > 0)) on = i - 0.5; put(i, on); }
  }
  const o = { data: out, rows, at: (i, l) => out[4 * ((l >> 2) * n + i) + (l & 3)] };
  onsets.set(gpu, o); return o;
}

const caches = new WeakMap(); // gl -> { sea, wind } textures
const lookups = new WeakMap(); // raw WebGLProgram -> uniform locations

function locations(gl, prog) {
  if (prog.u) return prog.u;
  let u = lookups.get(prog);
  if (!u) lookups.set(prog, u = new Proxy({}, { get: (o, k) => (k in o ? o[k] : (o[k] = gl.getUniformLocation(prog, k)))}));
  return u;
}
function floatTexture(gl, w, h, data) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data);
  for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
  for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE);
  return t;
}
function cacheOf(gl) {
  let c = caches.get(gl);
  if (!c) caches.set(gl, c = { sea: null, frames: new Map(), table: null, wind: null, windTexture: null, state: {}, windState: {} });
  return c;
}

/** Drop cached textures, for a restored WebGL context. */
export function forgetSea(gl) { caches.delete(gl); }

/** Upload the sea at time t for a program that includes SEA_GLSL. `prog` is a
 *  program from gl.js or a raw WebGLProgram. Textures go to units unit..unit+2 and
 *  are refreshed only when a new wind-sea frame exists. Leaves `prog` in use. */
export function uploadSea(gl, prog, sea, { origin = [0, 0], t = sea.t, unit = 8 } = {}) {
  const c = cacheOf(gl), g = sea.gpu, u = locations(gl, prog), N = g.N;
  gl.useProgram(prog.p ?? prog);
  if (c.sea !== sea) {
    for (const f of c.frames.values()) gl.deleteTexture(f.texture);
    if (c.table) gl.deleteTexture(c.table);
    c.sea = sea; c.frames.clear();
    gl.activeTexture(gl.TEXTURE0 + unit + 2);
    const more = surfOnsets(g), all = new Float32Array(g.table.data.length + more.data.length); all.set(g.table.data); all.set(more.data, g.table.data.length);
    c.table = floatTexture(gl, g.table.width, g.table.height + more.rows, all);
  }
  const s = g.state(t, origin[0], origin[1], c.state);
  const bind = (at, frame, name) => {
    gl.activeTexture(gl.TEXTURE0 + at);
    let f = c.frames.get(frame);
    if (!f) c.frames.set(frame, f = { texture: floatTexture(gl, N, 2 * N, null), index: NaN });
    gl.bindTexture(gl.TEXTURE_2D, f.texture);
    if (f.index !== frame.index) {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, N, 2 * N, gl.RGBA, gl.FLOAT, frame.data);
      f.index = frame.index;
    }
    gl.uniform1i(u[name] ?? null, at);
  };
  bind(unit, s.frameA, 'uSeaA'); bind(unit + 1, s.frameB, 'uSeaB');
  gl.activeTexture(gl.TEXTURE0 + unit + 2); gl.bindTexture(gl.TEXTURE_2D, c.table); gl.uniform1i(u.uSeaTable ?? null, unit + 2);
  gl.uniform4f(u.uSeaTime ?? null, s.mix, g.frameRate, ...s.reference);
  gl.uniform4fv(u.uSeaTileAxes ?? null, s.tileAxes); gl.uniform4fv(u.uSeaTileOrigin ?? null, s.tileOrigin);
  gl.uniform4fv(u.uSeaShore ?? null, s.shore); gl.uniform4fv(u.uSeaChop ?? null, s.chop);
  gl.uniform4f(u.uSeaSurf ?? null, g.swellCount, g.heightLevels, s.levels, g.table.width);
  gl.uniform4fv(u.uSeaSwell ?? null, s.phase); gl.uniform4fv(u.uSeaTileSlopeVar ?? null, g.tileSlopeVar);
}

/** Upload the gust field for a program that includes WIND_GLSL; one unit. */
export function uploadWind(gl, prog, wind, { origin = [0, 0], t = 0, unit = 11 } = {}) {
  const c = cacheOf(gl), g = wind.gpu, u = locations(gl, prog);
  gl.useProgram(prog.p ?? prog);
  gl.activeTexture(gl.TEXTURE0 + unit);
  if (c.wind !== wind) {
    if (c.windTexture) gl.deleteTexture(c.windTexture);
    c.wind = wind; c.windTexture = floatTexture(gl, g.N, g.N, g.data);
  }
  gl.bindTexture(gl.TEXTURE_2D, c.windTexture);
  gl.uniform1i(u.uWindField ?? null, unit);
  const s = g.state(t, origin[0], origin[1], c.windState);
  gl.uniform4fv(u.uWindAxes ?? null, s.axes); gl.uniform4fv(u.uWindOrigin ?? null, s.origin);
  gl.uniform2f(u.uWindGust ?? null, s.gustiness, s.pulse);
}
