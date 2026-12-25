// The breaking wave as one sees it, on top of the height field the board feels: the thrown lip, the tumbling
// white front, and the water in the air above both.
//
//   strip   one mesh along every line of breakers.js, drawn in one call: a thin sheet that leaves the crest and falls on the
//           face (its flight is LIP_GLSL's), and a lumpy shell of white water over the part the model calls broken
//   puffs   billboards of spray in a second call, not at low quality: mist the wind takes off the crest, the splash
//           where the lip lands, and what the white front throws up
//
// Both are pure functions of the time. A puff has no memory: its birth follows from the clock, the place of its birth
// from running the wave back at its own speed, its flight from the closed form of motion with linear drag.
// The sea itself is never moved: the sheet starts on it, the shell sits on it.
//
// DESIGN CHOICES, by eye: all colours, thicknesses, lump sizes, puff sizes, numbers and lifetimes.
//
// Limits: the sheet casts no shadow and shows no mirror image in the water; one cannot look through it at what is behind;
// puffs are sorted by stretches of coast, not one by one; the wind that carries them is the mean wind, not the gusts.
import { clamp } from '../sim/math.js';
import { G } from '../sim/spectrum.js';
import { program, vertexArray, texture, bindTexture } from './gl.js';
import { SEA_GLSL, uploadSea } from './seaGlsl.js';
import { LIGHTING_GLSL, uploadLighting } from './lighting.js';
import { SKY_GLSL } from './sky.js';
import { Breakers, LIP_GLSL, NODE, LINES, THROW, LIFT } from './breakers.js';
import { makeAtlas } from './spray.js';

// m of coast to each side; columns of a stretch, rows of the sheet and of the shell; distance to which a stretch is one point of the
// line long, then two, then four; puffs per point of a line near by: mist, splash, white front.
const TIER = {
  low: { range: 144, columns: 10, lip: 12, shell: 9, near: [24, 72], puffs: null },
  medium: { range: 240, columns: 16, lip: 20, shell: 16, near: [36, 90], puffs: [60, 32, 32] },
  high: { range: 288, columns: 20, lip: 28, shell: 22, near: [48, 120], puffs: [90, 48, 48] },
};
const STRETCHES = 260, PUFFS = 6144;
const LUMP = [12, 4.7, 1.7], SHEET = [3.1, 9]; // m, one repeat of the foam pattern on the shell, whose heads are a ninth of that, and on the sheet
const PERIOD = 1.25;                       // s between two births of the same puff; mist lives longer and takes two
const CYCLES = 4096;                       // after so many the numbers of a puff repeat

const LINE_GLSL = /* glsl */`
uniform highp sampler2D uLines; // two rows a line: s from the camera, height, run, time in the air; speed, intensity, 1, height of the crest
struct Crest { vec2 at; vec2 along; vec2 dir; float height, run, air, speed, top; }; // place from the camera, tangent, direction of travel
vec4 curve(vec4 a, vec4 b, vec4 c, vec4 d, float t) { return b + 0.5 * t * (c - a + t * (2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a))); }
/** The line at a place between point n and the next one; r = place along the coast from the camera. */
Crest crestAt(int line, int n, float t, float r) {
  vec4 a[4], b[4];
  for (int i = 0; i < 4; i++) { a[i] = texelFetch(uLines, ivec2(n - 1 + i, 2 * line), 0); b[i] = texelFetch(uLines, ivec2(n - 1 + i, 2 * line + 1), 0); }
  vec4 A = curve(a[0], a[1], a[2], a[3], t), B = curve(b[0], b[1], b[2], b[3], t);
  float slope = mix(a[2].x - a[0].x, a[3].x - a[1].x, t) / ${(2 * NODE).toFixed(1)};
  Crest c; vec2 e = uSeaShore.xy, side = vec2(-e.y, e.x);
  c.at = e * A.x + side * r; c.along = normalize(side + e * slope);
  float turn = clamp(uSeaTime.w * B.x / uSeaTime.z, -1.0, 1.0); c.dir = sqrt(1.0 - turn * turn) * e + turn * side;
  c.height = max(A.y, 0.0); c.run = A.z; c.air = max(A.w, 0.0); c.speed = max(B.x, 0.5); c.top = B.w;
  return c;
}
`;

// White water is a heap of round heads with clefts between them: the foam pattern upside down, its lines are the clefts.
const HEAP_GLSL = /* glsl */`
uniform sampler2D uFoamPattern; uniform vec4 uRoll; // where the two larger sizes stand; they move against each other
float dome(float line) { return 1.0 - line * line; }
`;

const VS = SEA_GLSL + LIP_GLSL + HEAP_GLSL + LINE_GLSL + /* glsl */`
layout(location=0) in vec2 aGrid;   // share of the stretch along the coast; row: 0..1 sheet, 2..3 shell
layout(location=1) in vec4 aStretch; // line, first point, points it spans, r of the first point from the camera
uniform mat4 uViewProj; uniform float uEye, uFront; // height of the camera; length of a wave's front, seconds of travel
uniform vec2 uAnchor; // pattern origin along the coast, two scales
out vec3 vRel, vNormal; out vec4 vFlow, vState; // sheet: pattern place, share of the flight, thickness; kind, white, feed, height
float heap(vec2 k) { return 0.62 * dome(textureLod(uFoamPattern, k / ${LUMP[0].toFixed(1)} + uRoll.xy, 3.5).r) + 0.38 * dome(textureLod(uFoamPattern, k.yx / ${LUMP[1].toFixed(1)} + uRoll.zw, 3.0).r); }
void main() {
  float x = aGrid.x * aStretch.z, i = min(floor(x), aStretch.z - 1.0), r = aStretch.w + ${NODE.toFixed(1)} * x;
  Crest c = crestAt(int(aStretch.x), int(aStretch.y + i), x - i, r);
  SeaInfo info; vec3 P;
  if (aGrid.y < 1.5) {
    // Find the point of the drawn sea that stands over the crest: the chop carries it sideways.
    P = seaPosition(c.at, info); P = seaPosition(c.at - (P.xy - c.at), info);
    vec4 n = textureLod(uFoamPattern, vec2(r / 23.0 + uAnchor.x, 0.37), 3.0), m = textureLod(uFoamPattern, vec2(r / 6.1 + uAnchor.y, 0.71), 3.0);
    float ragged = 0.75 + 0.6 * n.g + 0.35 * (m.g - 0.5);
    float air = c.air * 1.12, most = clamp(c.run / c.speed * ragged, 0.0, air), a = most * aGrid.y, from = c.run - c.speed * a;
    // The first water is thin, not slow: slower than what follows it would fold the sheet back under itself.
    float feed = lipFeed(from), push = lipFeed(max(from, 1.0)), v = ${THROW.toFixed(3)} * c.speed * push * (0.94 + 0.12 * m.g), up = ${LIFT.toFixed(3)} * c.speed * push;
    vRel = P + vec3(c.dir * v * a, up * a - ${(0.5 * G).toFixed(4)} * a * a);
    vec3 fall = vec3(c.dir * max(v, 0.2), up - ${G.toFixed(3)} * a);
    vNormal = normalize(cross(fall, vec3(-c.along, 0.0)));
    if (vNormal.z < 0.0 && a < 0.02) vNormal = -vNormal;
    // The pattern sticks to the water: it is numbered by the place where the crest let it go.
    vFlow = vec4(r, dot(c.at, uSeaShore.xy) - c.speed * a, a / max(air, 0.05), most / max(air, 0.05));
    vState = vec4(0.0, c.run - c.speed * c.air, feed, c.height);
    if (most <= 0.0) vRel = P;
  } else {
    float s = aGrid.y - 2.0, ahead = mix(-0.02, uFront, s) * c.speed; vec2 q = c.at + c.dir * ahead;
    P = seaPosition(q, info);
    // Under a sheet that is still falling there is room; the white water stands in front of it and fills the room later.
    float land = ${THROW.toFixed(3)} * c.speed * c.air, room = lipFeed(c.run) * (1.0 - smoothstep(0.7 * land, land + 0.2, ahead));
    float white = whiteWater(info), body = smoothstep(0.02, 0.22, white) * info.swellHeight * (1.0 - 0.85 * room);
    vec2 k = vec2(r, ahead); // seen from the wave: the heads tumble but come along
    float h = heap(k), rise = body * (0.04 + 0.38 * h) - 0.15 * (1.0 - smoothstep(0.02, 0.15, white)); // where nothing is broken it hides under the sea
    vRel = P + vec3(c.dir * rise * 0.35, rise);
    vNormal = normalize(vec3(info.normal.xy + c.dir * 0.25 * body * smoothstep(0.35, 0.8, s), info.normal.z)); // it leans over its foot
    vFlow = vec4(k, h, body); vState = vec4(1.0, white, s, c.height);
  }
  vRel.z -= uEye;
  gl_Position = uViewProj * vec4(vRel, 1.0);
}`;

const FS = LIGHTING_GLSL + SKY_GLSL + HEAP_GLSL + /* glsl */`
in vec3 vRel, vNormal; in vec4 vFlow, vState; out vec4 outColor;
uniform vec4 uSheet; uniform vec3 uAbsorb, uBack; uniform vec2 uCoast; // direction of the coast coordinate s
// The same heads as in the vertex shader and, except at low quality, a finer size.
float heads(vec2 k) {
  float h = 0.55 * dome(texture(uFoamPattern, k / ${LUMP[0].toFixed(1)} + uRoll.xy).r) + 0.30 * dome(texture(uFoamPattern, k.yx / ${LUMP[1].toFixed(1)} + uRoll.zw).r);
#ifdef FINE
  h += 0.15 * dome(texture(uFoamPattern, k / ${LUMP[2].toFixed(1)} + uRoll.xy * 3.0).r);
#else
  h += 0.10;
#endif
  return h;
}
vec3 foamLight(vec3 n, float open, float shade) {
  float nl = max(dot(n, uSunDir), 0.0), wrap = max((dot(n, uSunDir) + 0.35) / 1.35, 0.0);
  return uSunColor * shade * mix(nl, wrap, 0.65) * (0.45 + 0.75 * open) + mix(uHorizonColor, uSkyColor, 0.5 + 0.5 * n.z) * (0.5 + 0.5 * open);
}
void main() {
  float dist = length(vRel); vec3 V = -vRel / dist, N = normalize(vNormal);
  float shade = shadowAt(vRel, vec3(0.0));
  if (vState.x > 0.5) { // ---- white front
    vec2 k = vFlow.xy;
    float t = texture(uFoamPattern, k / 5.3 + uRoll.zw).r, h = heads(k), e = max(0.05, 0.0015 * dist);
    float cover = smoothstep(0.10, 0.34, vState.y + 0.34 * (t - 0.5) + 0.25 * (h - 0.6)) * smoothstep(0.02, 0.10, vState.y);
    if (cover < 0.02) discard;
    vec2 g = vec2(heads(k + vec2(e, 0.0)) - h, heads(k + vec2(0.0, e)) - h) / e * clamp(0.12 * vFlow.w, 0.04, 0.2);
    N = normalize(N - vec3(g.x * vec2(-uCoast.y, uCoast.x) + g.y * uCoast, 0.0));
    float open = smoothstep(0.15, 0.95, h);                          // light on the heads, dim in the clefts
    vec3 col = vec3(0.86, 0.88, 0.90) * mix(0.66, 1.0, open) * foamLight(N, 0.35 + 0.65 * open, shade);
    outColor = vec4(aerial(col, vRel) * cover, cover);
    return;
  }
  // ---- the sheet
  if (vFlow.w <= 0.0) discard;
  if (dot(N, V) < 0.0) N = -N;
  float u = vFlow.z, tip = vFlow.w, edge = tip - u; // share of the flight; how far the first water has come; way to it
  vec2 q = vFlow.xy;
  // Long streaks down the flight and small lace, both carried by the water.
  vec4 s1 = texture(uFoamPattern, vec2(q.x / ${SHEET[0].toFixed(1)}, q.y / ${(SHEET[0] * 3.2).toFixed(1)}) + uSheet.xy), s2 = texture(uFoamPattern, q / ${SHEET[1].toFixed(1)} + uSheet.zw);
  float t = 0.6 * s1.r + 0.4 * s2.r, landed = max(vState.y, 0.0);
  float white = smoothstep(0.35, 0.95, 0.70 * u + 0.75 * (t - 0.5) + 0.55 * smoothstep(0.22, 0.0, edge) + 0.035 * landed);
  float alpha = smoothstep(0.0, 0.10, u) * smoothstep(-0.02, 0.10, edge + 0.30 * (t - 0.45) * smoothstep(0.35, 0.05, edge)) * smoothstep(0.05, 0.3, vState.z);
  alpha *= 1.0 - smoothstep(0.62, 1.1, u + 0.6 * (0.5 - t)) * 0.6;
  if (alpha < 0.02) discard;
  float thick = vState.w * mix(0.20, 0.03, u);
  N = normalize(N + vec3((s1.ba - 0.5) * 0.22, 0.0));
  float cosv = clamp(abs(dot(N, V)), 0.0, 1.0), fresnel = 0.02 + 0.45 * pow(1.0 - cosv, 5.0); // torn water mirrors less than smooth
  vec3 R = reflect(-V, N); float skyward = smoothstep(-0.1, 0.5, R.z); R.z = abs(R.z); // from below it mirrors the face, not the sky
  float path = thick / max(cosv, 0.25);
  // Sun and sky from the other side, coloured by the water on the way; forward scattering by the bubbles in it.
  float ahead = max(-dot(V, uSunDir), 0.0), lobe = 0.05 + 0.20 * pow(ahead, 3.0) + 0.22 * pow(ahead, 16.0);
  vec3 through = exp(-(uAbsorb * 3.0 + 6.0 * uBack) * path * 2.0);
  // Behind a hanging sheet is the sky, under its top is the wave: there it is as dark as the water around it, or it looks like a ribbon.
  float behind = mix(0.35, 1.0, clamp(1.0 - N.z, 0.0, 1.0));
  vec3 body = through * (uSunColor * shade * lobe * 1.1 + 0.38 * mix(uHorizonColor, uSkyColor, 0.5)) * vec3(0.42, 0.90, 0.74) * behind;
  vec3 H = normalize(V + uSunDir + vec3(0.0, 0.0, 1e-4)); float nh = max(dot(N, H), 0.0);
  vec3 col = fresnel * mix(1.5 * uWaterColor, envRadiance(R, 0.12), skyward) + (1.0 - fresnel) * body + uSunColor * shade * 0.25 * pow(nh, 220.0) * 9.0;
  float open = 0.35 + 0.65 * s1.g;
  vec3 foam = vec3(0.84, 0.85, 0.86) * (foamLight(N, open, shade) + uSunColor * shade * 0.35 * lobe);
  col = mix(col, foam, white);
  outColor = vec4(aerial(col, vRel) * alpha, alpha);
}`;

// ---- spray ---------------------------------------------------------------------------------------

const PUFF_VS = SEA_GLSL + LIP_GLSL + LINE_GLSL + LIGHTING_GLSL + /* glsl */`
layout(location=0) in vec4 aPuff; // line, point, kind + 4 x number, r of the point from the camera
uniform mat4 uViewProj; uniform float uEye; uniform vec4 uClock; // time in periods, seconds a period, strength of the wind on crests, first point
uniform vec2 uBlow;                // mean wind at 3 m
out vec2 vUv, vCell; out vec3 vRel; out float vTau, vShade, vThin; // vThin: what is torn away of the picture
uint mixed(uint n) { n ^= n >> 15; n *= 2246822519u; n ^= n >> 13; n *= 3266489917u; return n ^ (n >> 16); }
void main() {
  int k = int(aPuff.z); uint id = uint(int(uClock.w) + int(aPuff.y)) * 1597334673u ^ uint(k) * 3812015801u;
  int kind = k & 3; float pace = kind == 0 ? 0.5 : 1.0;
  float phase = float(mixed(id) >> 8) / 16777216.0, beat = uClock.x * pace + phase, cycle = floor(beat), age = (beat - cycle) * uClock.y / pace;
  uint h = mixed(id ^ uint(int(cycle) & ${CYCLES - 1}) * 2654435761u), h2 = mixed(h + 1u), h3 = mixed(h + 2u);
  vec4 e = vec4(h & 1023u, (h >> 10) & 1023u, (h >> 20) & 1023u, h2 & 1023u) / 1023.0, f = vec4((h2 >> 10) & 1023u, (h2 >> 20) & 1023u, h3 & 1023u, (h3 >> 10) & 1023u) / 1023.0;
  Crest c = crestAt(int(aPuff.x), int(aPuff.y), e.x, aPuff.w + ${NODE.toFixed(1)} * e.x);
  float run = c.run - c.speed * age, life, chance, size, grow, heavy, fall, tau, smear, late = c.speed * c.air; vec3 at = vec3(c.at - c.dir * c.speed * age, c.top), v = vec3(c.dir * c.speed, 0.0);
  float big = clamp(c.height / 2.5, 0.25, 1.2), root = sqrt(${(2 * G).toFixed(2)} * c.height);
  if (kind == 0) {         // mist off the crest; heavy = time in which the air takes a drop along, fall = its speed down in still air
    chance = uClock.z * smoothstep(-1.0, 3.0, run) * (1.0 - 0.7 * smoothstep(18.0, 45.0, run)) * smoothstep(0.5, 1.2, c.height); life = 1.2 + 1.2 * f.x; size = 0.30 + 0.35 * f.y; grow = 1.3; heavy = 0.30; fall = 0.35; tau = 0.45; smear = 0.22;
    at.z += 0.30 * big; v.xy *= 0.9 + 0.5 * e.w; v.z = root * (0.12 + 0.50 * e.y * e.y); vCell = vec2(0.5);
  } else if (kind == 1) {   // splash where the lip comes down
    chance = smoothstep(late - 0.5, late + 1.0, run) * (1.0 - smoothstep(late + 5.0, 26.0, run)); life = 0.6 + 0.6 * f.x; size = 0.45 + 0.45 * f.y; grow = 1.1; heavy = 0.45; fall = 4.0; tau = 0.8; smear = 0.09;
    float a = c.air; at.xy += c.dir * (${THROW.toFixed(3)} * c.speed * a + 0.8 * (f.w - 0.3)); at.z += ${LIFT.toFixed(3)} * c.speed * a - ${(0.5 * G).toFixed(4)} * a * a + 0.30 * c.height;
    v.xy = c.dir * c.speed * (0.85 + 0.65 * e.w) + (f.y - 0.5) * 1.6 * c.along; v.z = root * (0.28 + 0.62 * e.y * e.y); vCell = e.z < 0.35 ? vec2(0.0) : e.z < 0.7 ? vec2(0.5, 0.0) : vec2(0.5);
  } else {                 // thrown up by the white front
    chance = smoothstep(late, late + 4.0, run) * smoothstep(0.35, 1.1, c.height) * 0.9; life = 0.5 + 0.6 * f.x; size = 0.35 + 0.40 * f.y; grow = 0.8; heavy = 0.40; fall = 3.5; tau = 0.7; smear = 0.09;
    float x = 6.0 * f.w * f.w * (c.speed / 5.5), low = smoothstep(0.0, 1.0, x / (6.5 * c.speed / 5.5));
    at.xy += c.dir * x; at.z += c.height * (0.30 - 0.92 * low); v.xy = c.dir * c.speed * (0.8 + 0.45 * e.w); v.z = root * (0.22 + 0.62 * e.y * e.y); vCell = e.z < 0.3 ? vec2(0.0, 0.5) : e.z < 0.65 ? vec2(0.5, 0.0) : vec2(0.5);
  }
  float u = age / life;
  gl_Position = vec4(0.0, 0.0, 2.0, 1.0); vTau = 0.0;
  if (u >= 1.0 || f.z * 0.999 > chance || c.height < 0.3) return;
  size *= mix(0.55, 1.0, big);
  float far = smoothstep(10.0, 60.0, length(at - vec3(0.0, 0.0, uEye))); size *= 1.0 + 0.6 * far; // far away there are fewer: larger and thinner, or one sees single balls
  // Motion with drag in proportion to the speed through the air: v goes to that of the wind, falling, within 'heavy'.
  vec3 end = vec3(uBlow.xy, -fall); float eased = heavy * (1.0 - exp(-age / heavy));
  vec3 p = at + end * age + (v - end) * eased, now = end + (v - end) * exp(-age / heavy); p.z -= uEye;
  vec2 q = vec2((gl_VertexID & 1) == 0 ? -1.0 : 1.0, gl_VertexID < 2 ? -1.0 : 1.0);
  float d = max(length(p), 0.1), wide = size + grow * age * big, half1 = 0.5 * wide; vec3 w = -p / d, a = (now - 0.35 * v) * smear; a -= w * dot(a, w); float l = length(a);
  float s = 6.2832 * e.w; vec3 e1 = normalize(cross(vec3(0.0, 0.0, 1.0), abs(w.z) > 0.98 ? vec3(1.0, 0.0, 0.0) : w)), e2 = cross(w, e1), turned = e1 * cos(s) + e2 * sin(s);
  vec3 dir = l > 0.02 ? normalize(mix(turned, a / l, smoothstep(0.1, 0.4, l / half1)) + 1e-4 * e2) : turned, side = cross(w, dir); float sl = max(length(side), 1e-3);
  vRel = p + dir * q.x * (half1 + l) + side / sl * q.y * half1;
  vUv = q * vec2(e.z > 0.5 ? 1.0 : -1.0, f.w > 0.5 ? 1.0 : -1.0) * 0.5 + 0.5;
  vTau = tau * mix(1.0, 0.3, far) * pow(size / wide, 1.3) * smoothstep(0.0, 0.08, age) * (1.0 - u) * (1.0 - u) * smoothstep(0.6, 2.5, d); vThin = kind == 0 ? 0.0 : 0.35 * u; // sheets tear, mist only thins
  vShade = shadowAt(p, vec3(0.0));
  gl_Position = uViewProj * vec4(vRel, 1.0);
}`;
const PUFF_FS = LIGHTING_GLSL + SKY_GLSL + /* glsl */`
in vec2 vUv, vCell; in vec3 vRel; in float vTau, vShade, vThin; out vec4 outColor; uniform sampler2D uAtlas;
void main() {
  vec2 at = clamp(vUv, 0.012, 0.988) * 0.5; float m = texture(uAtlas, vCell + at).r;
  if (vCell.x + vCell.y > 0.9) m *= 0.25 + 1.4 * texture(uAtlas, at).r; // mist hangs in wisps, not in balls
  float tau = vTau * max(m - vThin, 0.0) * 2.6;
  if (tau < 0.004) discard;
  // The light of spray.js: drops scatter forward, many of them in every direction.
  float c = dot(normalize(vRel), uSunDir), g = 0.76, hg = (1.0 - g * g) / pow(max(1.0 + g * g - 2.0 * g * c, 1e-3), 1.5) * 0.25, thick = 1.0 - exp(-1.4 * tau), alpha = 1.0 - exp(-tau);
  vec3 col = uSunColor * vShade * (0.42 + 0.42 * min(hg, 4.0) * (1.0 - 0.6 * thick)) + 0.50 * (uSkyColor + uHorizonColor) + 0.10 * uWaterColor;
  outColor = vec4(aerial(col, vRel) * alpha, alpha);
}`;

export class Surf {
  constructor(gl, caps, quality) {
    this.gl = gl; this.puffProg = program(gl, PUFF_VS, PUFF_FS, 'surf spray');
    const A = makeAtlas(); this.atlas = texture(gl, A.size, A.size, A.data, { internal: gl.R8, format: gl.RED, mips: true });
    this.puffs = new Float32Array(4 * PUFFS); this.puffMesh = vertexArray(gl, { 0: { data: this.puffs, size: 4, divisor: 1, dynamic: true } });
    this.stretches = new Float32Array(4 * STRETCHES); this.count = 0; this.stats = { triangles: 0, puffs: 0 };
    this.setQuality(quality);
  }
  setQuality(q) {
    const gl = this.gl, T = this.tier = TIER[q] ?? TIER.medium, { columns: C, lip, shell } = T, grid = [], idx = [];
    if (this.prog) gl.deleteProgram(this.prog.p);
    this.prog = program(gl, VS, (T.puffs ? '#define FINE\n' : '') + FS, 'surf');
    if (this.mesh) { gl.deleteVertexArray(this.mesh.vao); for (const b of Object.values(this.mesh.buffers)) gl.deleteBuffer(b); gl.deleteBuffer(this.mesh.indexBuffer); }
    // The shell first, the sheet over it.
    for (const [rows, base] of [[shell, 2], [lip, 0]]) {
      const at = grid.length / 2;
      for (let j = 0; j <= rows; j++) for (let i = 0; i <= C; i++) grid.push(i / C, base + j / rows);
      for (let j = 0; j < rows; j++) for (let i = 0; i < C; i++) { const a = at + j * (C + 1) + i, b = a + C + 1; idx.push(a, a + 1, b + 1, a, b + 1, b); }
    }
    this.mesh = vertexArray(gl, { 0: { data: new Float32Array(grid), size: 2 }, 1: { data: this.stretches, size: 4, divisor: 1, dynamic: true } }, new Uint16Array(idx));
  }
  setWorld(sea, wind, ocean) {
    this.sea = sea; this.wind = wind; this.absorb = ocean.absorb; this.back = ocean.back;
    this.lines = new Breakers(sea);
    if (this.map) { this.gl.deleteTexture(this.map); this.map = null; }
  }

  /** Lines and stretches for this frame, far ones first. */
  _select(frame) {
    const { lines: B, tier: T, stretches: S } = this, cam = frame.camPos; this.count = 0;
    B.update(frame.time, cam, T.range);
    if (!B.lines) return;
    const W = B.width, D = B.data, list = this.list ??= []; list.length = 0;
    const live = (l, i) => { const a = 4 * (2 * l * W + i), b = a + 4 * W; return D[b + 2] > 0.5 && D[a + 1] > 0.2 && D[a + 2] > -6 && (D[a + 2] < 8 || D[b + 1] > 0.02); };
    const ok = (l, i) => i > 0 && i < W - 1 && D[4 * ((2 * l + 1) * W + i) + 2] > 0.5;
    for (let l = 0; l < B.lines; l++) for (let i = 1; i < W - 2;) {
      if (!ok(l, i) || !ok(l, i + 1)) { i++; continue; }
      const r = B.origin + NODE * i, s = D[4 * (2 * l * W + i)], far = (n) => Math.hypot(clamp(0, r, r + n * NODE), s);
      let n = 1;
      for (const [k, d] of [[4, T.near[1]], [2, T.near[0]]]) {
        if (((B.first + i) % k + k) % k || i + k > W - 2 || far(k) < d) continue;
        let all = true; for (let m = 1; m <= k && all; m++) all = ok(l, i + m);
        if (all) { n = k; break; }
      }
      let any = false; for (let m = 0; m <= n && !any; m++) any = live(l, i + m);
      if (any) list.push([far(n), l, i, n, r]);
      i += n;
    }
    list.sort((a, b) => b[0] - a[0]);
    for (const [, l, i, n, r] of list.slice(-STRETCHES)) { S.set([l, i, n, r], 4 * this.count++); }
  }
  _upload() {
    const { gl, lines: B } = this;
    gl.activeTexture(gl.TEXTURE0);
    if (!this.map || this.mapWidth !== B.width) {
      if (this.map) gl.deleteTexture(this.map);
      this.map = texture(gl, B.width, 2 * LINES, B.data, { internal: gl.RGBA32F, type: gl.FLOAT, filter: gl.NEAREST }); this.mapWidth = B.width;
    } else {
      gl.bindTexture(gl.TEXTURE_2D, this.map); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, B.width, 2 * LINES, gl.RGBA, gl.FLOAT, B.data);
    }
  }

  draw(frame, foam, sky) {
    this.stats.triangles = this.stats.puffs = 0;
    if (!this.sea.swell) return;
    this._select(frame);
    if (!this.count) return;
    this._upload();
    const { gl, prog, sea, lines: B } = this, { u } = prog, cam = frame.camPos, t = frame.time, f = (v) => v - Math.floor(v);
    uploadSea(gl, prog, sea, { origin: cam, t }); uploadLighting(gl, prog, frame); sky.upload(prog, 2);
    bindTexture(gl, 0, this.map, u.uLines); bindTexture(gl, 1, foam.pattern, u.uFoamPattern);
    gl.uniformMatrix4fv(u.uViewProj, false, frame.viewProj); gl.uniform1f(u.uEye, cam[2]); gl.uniform1f(u.uFront, 0.15 * sea.swell.Tp);
    const r = cam[1] * sea.cs - cam[0] * sea.sn, s = cam[0] * sea.cs + cam[1] * sea.sn;
    // Seen from the wave the small heads fall forward and the large ones stay behind.
    gl.uniform4f(u.uRoll, f(r / LUMP[0]), f((1.1 * t) / LUMP[0]), f((-0.9 * t) / LUMP[1]), f(r / LUMP[1]));
    gl.uniform2f(u.uAnchor, f(r / 23), f(r / 6.1));
    gl.uniform4f(u.uSheet, f(r / SHEET[0]), f(s / (3.2 * SHEET[0])), f(r / SHEET[1]), f(s / SHEET[1]));
    gl.uniform2f(u.uCoast, sea.cs, sea.sn); gl.uniform3fv(u.uAbsorb, this.absorb); gl.uniform3fv(u.uBack, this.back);
    gl.bindVertexArray(this.mesh.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh.buffers[1]); gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.stretches, 0, 4 * this.count);
    gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawElementsInstanced(gl.TRIANGLES, this.mesh.count, this.mesh.indexType, 0, this.count);
    gl.disable(gl.BLEND); gl.bindVertexArray(null);
    this.stats.triangles = (this.mesh.count / 3) * this.count;
    if (this.tier.puffs) this._spray(frame, sky);
  }

  /** Puffs belong to points of a line, not to stretches, so nothing jumps when the mesh changes; far points get fewer. */
  _spray(frame, sky) {
    const { gl, puffProg: prog, lines: B, sea, wind, tier: T, stretches: S, puffs: P } = this, { u } = prog, cam = frame.camPos, W = B.width, D = B.data;
    // From the near end, filling the list from the back: far ones are drawn first, and are the ones left out when it is full.
    let o = PUFFS;
    for (let k = this.count - 1; k >= 0; k--) for (let m = S[4 * k + 2] - 1; m >= 0; m--) {
      const l = S[4 * k], i = S[4 * k + 1] + m, r = B.origin + NODE * i, a = 4 * (2 * l * W + i), d = Math.hypot(Math.max(Math.abs(r + 0.5 * NODE) - 0.5 * NODE, 0), D[a]);
      if (D[a + 2] < -8 && D[a + 6] < -8) continue;
      const share = clamp(1.15 - d / 160, 0.2, 1) * clamp(Math.max(D[a + 1], D[a + 5]) / 1.6, 0.25, 1), c = D[a + 4 * W], run = Math.max(D[a + 2], D[a + 6]), least = Math.min(D[a + 2], D[a + 6]), late = c * D[a + 3];
      // Only kinds that can have been born here within their lifetimes; the shader decides one by one.
      for (let kind = 2; kind >= 0; kind--) {
        if (kind && (run < late - 0.5 || (kind === 1 && least - 1.2 * c > 26))) continue;
        for (let j = Math.min(Math.round(T.puffs[kind] * share), o) - 1; j >= 0; j--) { o--; P[4 * o] = l; P[4 * o + 1] = i; P[4 * o + 2] = kind + 4 * j; P[4 * o + 3] = r; }
      }
    }
    const n = PUFFS - o;
    if (!n) return;
    uploadSea(gl, prog, sea, { origin: cam, t: frame.time }); uploadLighting(gl, prog, frame); sky.upload(prog, 2);
    bindTexture(gl, 0, this.map, u.uLines); bindTexture(gl, 1, this.atlas, u.uAtlas);
    gl.uniformMatrix4fv(u.uViewProj, false, frame.viewProj); gl.uniform1f(u.uEye, cam[2]);
    const U = wind.U10 * (3 / 10) ** (1 / 7), beat = frame.time / PERIOD;
    // DESIGN CHOICE: crests begin to smoke at 6 m/s of wind and do so along their whole length from 15.
    gl.uniform4f(u.uClock, beat - CYCLES * Math.floor(beat / CYCLES), PERIOD, clamp((wind.U10 - 6) / 9, 0.05, 1), B.first);
    gl.uniform2f(u.uBlow, U * Math.cos(wind.dirTo), U * Math.sin(wind.dirTo));
    gl.bindVertexArray(this.puffMesh.vao); gl.bindBuffer(gl.ARRAY_BUFFER, this.puffMesh.buffers[0]); gl.bufferSubData(gl.ARRAY_BUFFER, 0, P, 4 * o, 4 * n);
    gl.depthMask(false); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    gl.disable(gl.BLEND); gl.depthMask(true); gl.bindVertexArray(null);
    this.stats.puffs = n;
  }
}
