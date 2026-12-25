// Water in the air: rail and nose jets, landing splash, rooster tail, spindrift and lip spray.
//
//   SprayPool    particles on the CPU, pure math: emission from what the hull and the sea report,
//                flight with gravity and drag in the wind, death at the surface. Tested in Node.
//   createSpray  the view: one instanced draw of soft, sorted, premultiplied quads
//
// It reads the world and writes nothing back; its random numbers are its own. The amount of water
// follows the energy the hull model leaves behind: a jet with power P that leaves with speed c in
// the world carries 2 P / c^2 kilograms a second. How much of it breaks into visible drops, how it
// spreads and every size and opacity below are DESIGN CHOICES made by eye.
import { clamp, lerp, smoothstep, qrot, qrotInv, rng, TAU } from '../sim/math.js';
import { program, texture, bindTexture } from './gl.js';
import { LIGHTING_GLSL, uploadLighting } from './lighting.js';

const RHO_W = 1025, G = 9.81;
/** Kinds: drop size (m) sets drag and opacity, `grow` is the spread of a puff (m/s), `keep` the kg in one. */
export const KIND = {
  sheet: { id: 0, d: 0.0020, grow: 0.42, life: 0.90, stretch: 0.045 }, // torn sheet and its ligaments
  drops: { id: 1, d: 0.0036, grow: 0.50, life: 1.30, stretch: 0.022 }, // coarse drops flung clear
  mist: { id: 2, d: 0.00035, grow: 0.75, life: 1.50, stretch: 0.030 }, // fine spray that the wind takes
};
const FINE = 0.035; // a puff of mist holds this share of the water of a puff of sheet
const KINDS = Object.values(KIND);
/** Quadratic drag of a drop, 1/m: 3/4 Cd rho_a / (rho_w d), Cd 0.5. A puff drags its own air along: less. */
const DRAG = KINDS.map((k) => (0.75 * 0.5 * 1.225) / (RHO_W * k.d) * (k.id === 2 ? 1 : 0.7));
const VISIBLE = 0.55;      // share of a jet that tears into drops
const JET_ANGLE = 0.42;    // rad, stagnation line to keel; the jet leaves at twice that from aft
const JET_KEEP = 0.72;     // share of the relative speed a jet keeps
const PER_SECOND = 700;    // particles a second at most from one jet at 'medium'
const COUNT = { low: 1100, medium: 2600, high: 4200 };
const SHARE = 8;           // the sea is sampled for one particle in SHARE every frame

export class SprayPool {
  constructor(max = COUNT.medium, seed = 1) {
    this.max = max; this.n = 0; this.random = rng(seed * 7919 + 17); this.turn = 0;
    const F = () => new Float64Array(max);
    this.x = F(); this.y = F(); this.z = F(); this.vx = F(); this.vy = F(); this.vz = F();
    this.age = F(); this.life = F(); this.size = F(); this.mass = F(); this.water = F(); this.kind = new Uint8Array(max); this.seed = F();
    this.debt = {}; this.last = null; this.wind = [0, 0, 0]; this.fall = 0; this.dry = 0; this.surf = 1;
  }
  clear() { this.n = 0; this.last = null; this.fall = 0; this.dry = 0; this.debt = {}; }

  add(kind, x, y, z, vx, vy, vz, mass, size, water) {
    let i = this.n;
    if (i >= this.max) i = Math.floor(this.random() * this.max); else this.n++;
    const r = this.random;
    this.x[i] = x; this.y[i] = y; this.z[i] = z; this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz; this.age[i] = 0;
    this.life[i] = kind.life * (0.65 + 0.7 * r()); this.size[i] = size * (0.7 + 0.6 * r()); this.mass[i] = mass; this.water[i] = water; this.kind[i] = kind.id; this.seed[i] = r(); if (kind.id === 2) this.mass[i] *= FINE;
  }
  /** Particles due from a source this frame; the fraction left over is carried to the next. */
  due(name, rate, dt) { const d = (this.debt[name] ?? 0) + rate * dt, n = Math.floor(d); this.debt[name] = d - n; return n; }

  update(world, dt, camera = null) {
    const { craft, sea, wind } = world, t = craft?.t ?? craft?.info?.t ?? world.t ?? 0;
    if (!(dt > 0)) return;
    dt = Math.min(dt, 0.1);
    const p = craft?.pose?.board?.p;
    if (p) {
      if (this.last && Math.hypot(p[0] - this.last[0], p[1] - this.last[1], p[2] - this.last[2]) > 6) this.clear(); // set down somewhere else
      if (wind?.at) wind.at(p[0], p[1], 1.2, t, this.wind);
    }
    if (p && craft.hOut) this.fromCraft(craft, sea, t, dt);
    if (camera && sea?.sample) this.fromSea(sea, camera, t, dt);
    if (p) { this.last ??= [0, 0, 0]; for (let i = 0; i < 3; i++) this.last[i] = p[i]; }
    this.fly(sea, t, dt);
  }

  fly(sea, t, dt) {
    const { x, y, z, vx, vy, vz, age, life, water, kind, wind } = this;
    this.turn = (this.turn + 1) % SHARE;
    for (let i = this.n - 1; i >= 0; i--) {
      // Implicit in the drag, so mist with a millisecond response is stable at any frame time.
      const k = DRAG[kind[i]], low = clamp(0.55 + 0.35 * (z[i] - water[i]), 0.3, 1.1); // less wind near the surface
      const ax = vx[i] - wind[0] * low, ay = vy[i] - wind[1] * low, az = vz[i] - G * dt, f = 1 / (1 + k * Math.hypot(ax, ay, az) * dt);
      vx[i] = wind[0] * low + ax * f; vy[i] = wind[1] * low + ay * f; vz[i] = az * f;
      x[i] += vx[i] * dt; y[i] += vy[i] * dt; z[i] += vz[i] * dt; age[i] += dt;
      if (sea?.elevation && i % SHARE === this.turn) water[i] = sea.elevation(x[i], y[i], t);
      if (age[i] > life[i] || (z[i] < water[i] - 0.04 && vz[i] < 0)) this.drop(i);
    }
  }
  drop(i) {
    const j = --this.n; if (i === j) return;
    for (const a of [this.x, this.y, this.z, this.vx, this.vy, this.vz, this.age, this.life, this.size, this.mass, this.water, this.kind, this.seed]) a[i] = a[j];
  }

  /** One jet: power (W) into `kinds` ([kind, share of the water]) from a moving line a..b with velocity `shoot(out)`. */
  jet(name, power, speed2, dt, cap, emit) {
    if (!(power > 0.5) || !(speed2 > 0.3)) return;
    const flow = VISIBLE * 2 * power / speed2; // kg/s
    // Few big puffs look like cotton, many thin ones like water: the count grows slower than the flow.
    const rate = Math.min(cap, 260 * Math.sqrt(flow)), n = this.due(name, rate, dt), mass = flow / rate;
    for (let k = 0; k < n; k++) emit(mass, k / Math.max(n, 1));
  }

  fromCraft(craft, sea, t, dt) {
    const { pose, info } = craft, B = pose.board, H = craft.hOut.info, r = this.random, cap = PER_SECOND * this.max / COUNT.medium;
    const V = this._V ??= [0, 0, 0], u = this._u ??= [0, 0, 0], a = this._a ??= [0, 0, 0], o = this._o ??= [0, 0, 0], q = B.q, c = this._c ??= [0, 0, 0];
    if (!this.last) return;
    // Speed from the pose itself: no need to know how the craft stores its state.
    for (let i = 0; i < 3; i++) V[i] = (B.p[i] - this.last[i]) / dt;
    qrotInv(u, q, V);
    const ahead = Math.max(u[0], 0), sink = Math.max(-V[2], 0), P = H.sprayPoints, heave = this.heave ??= 0;
    this.heave = lerp(heave, sink, 1 - Math.exp(-dt / 0.12)); // the fall is over before its splash is
    const fall = Math.max(this.heave, sink), L = craft.kit.table?.length ?? craft.kit.board?.length ?? 2.4, hb = P[0].y || 0.3;
    const level = (x, y) => (sea?.elevation ? sea.elevation(x, y, t) : 0);

    // ---- rails: the water ahead meets the bottom along a slanted line and leaves reflected in it
    for (let i = 0; i < 2; i++) {
      const S = P[i], side = S.side; if (!(S.strength > 0.5)) continue;
      const back = Math.cos(2 * JET_ANGLE), out = Math.sin(2 * JET_ANGLE), jet = JET_KEEP * ahead;
      const c2 = (ahead - jet * back) ** 2 + (jet * out) ** 2 + (1.6 * fall) ** 2;
      qrot(o, q, [S.x, S.y, 0.03]); const zw = level(B.p[0] + o[0], B.p[1] + o[1]);
      this.jet(i ? 'starboard' : 'port', S.strength, c2, dt, cap, (mass, f) => {
        const g = r(), rise = 0.10 + 0.50 * r() * r(), s = 0.55 + 0.6 * r(), x = clamp(S.x + (r() - 0.62) * 0.75, 0.02, L - 0.2);
        const w = 1.6 * fall * (0.4 + 0.8 * r()), kind = g < 0.62 ? KIND.sheet : g < 0.90 ? KIND.drops : KIND.mist;
        // Relative to the board: aft and outward, a little up. In the world that is outward and somewhat forward.
        a[0] = u[0] - jet * back * s; a[1] = side * (jet * out * s * Math.cos(rise) + 0.7 * w); a[2] = (jet * out * s) * Math.sin(rise) + 0.8 * w * r();
        qrot(c, q, a); qrot(o, q, [x, S.y * 1.02, 0.02]);
        const e = f * dt, px = B.p[0] + o[0] - V[0] * e, py = B.p[1] + o[1] - V[1] * e, pz = Math.max(B.p[2] + o[2] - V[2] * e, zw + 0.01);
        this.add(kind, px + c[0] * e, py + c[1] * e, pz, c[0], c[1], c[2], mass, 0.075 + 0.05 * r(), zw);
      });
    }

    // ---- nose: scooped up and thrown to both sides
    const N = P[2];
    if (N && N.strength > 0.5) {
      qrot(o, q, [N.x - 0.1, 0, 0.05]); const zw = level(B.p[0] + o[0], B.p[1] + o[1]), c2 = 0.5 * ahead * ahead + (1.8 * fall) ** 2 + 1;
      this.jet('nose', N.strength, c2, dt, cap, (mass) => {
        const s = r() < 0.5 ? -1 : 1, e = 0.35 + 0.75 * r(), k = 0.75 * Math.hypot(ahead, 1.5 * fall) * (0.5 + 0.6 * r()), g = r();
        a[0] = u[0] * (0.55 + 0.35 * r()); a[1] = s * k * Math.cos(e) * (0.4 + 0.6 * r()); a[2] = k * Math.sin(e);
        qrot(c, q, a); qrot(o, q, [N.x - 0.35 * r(), s * 0.16 * r(), 0.04]);
        this.add(g < 0.6 ? KIND.sheet : g < 0.88 ? KIND.drops : KIND.mist, B.p[0] + o[0], B.p[1] + o[1], Math.max(B.p[2] + o[2], zw + 0.02), c[0], c[1], c[2], mass, 0.10 + 0.06 * r(), zw);
      });
    }

    // ---- landing: the fall ends in the water around the board
    const wet = H.wettedLength > 0.25 && !info.airborne;
    if (!wet) { this.dry += dt; this.fall = Math.max(this.fall * Math.exp(-dt / 0.5), sink); } else {
      if (this.dry > 0.12 && this.fall > 1) {
        // A tenth of the energy of the fall goes into the crown; a harder blow tears more of it. DESIGN CHOICES.
        const E = 0.10 * 0.5 * (craft.kit.totalMass ?? 100) * this.fall ** 2, c1 = 1.5 * this.fall, mass = VISIBLE * 2 * E / (c1 * c1) * clamp(this.fall / 4, 0.15, 1.5), n = Math.min(this.max / 4, Math.round(70 * Math.sqrt(mass)));
        for (let k = 0; k < n; k++) {
          const s = r() < 0.5 ? -1 : 1, x = L * (0.02 + 0.75 * r()), e = 0.5 + 0.7 * r(), w = c1 * (0.35 + 0.75 * r()), g = r();
          a[0] = u[0] * (0.35 + 0.5 * r()) + (x < 0.3 ? -0.5 * w : 0); a[1] = s * w * Math.cos(e); a[2] = w * Math.sin(e); qrot(c, q, a); qrot(o, q, [x, s * hb * 0.95, 0.02]);
          const zw = this.last[2] + o[2];
          this.add(g < 0.55 ? KIND.sheet : g < 0.85 ? KIND.drops : KIND.mist, B.p[0] + o[0], B.p[1] + o[1], Math.max(B.p[2] + o[2], zw), c[0], c[1], c[2], mass / n, 0.12 + 0.10 * r(), zw);
        }
      }
      this.dry = 0; this.fall = 0;
    }

    // ---- fin: once the transom runs dry its root pierces the surface behind the tail. Spray drag of a
    // strut, 0.24 q t^2 (Hoerner), and the same power back out as a thin sheet standing up behind.
    const F = craft.kit.fin, thick = (F?.tc ?? 0.09) * (F?.rootChord ?? 1.3 * (F?.chord ?? 0.1)), dryTail = clamp(H.transomDry ?? 0, 0, 1);
    if (wet && dryTail > 0.2 && ahead > 2) {
      const D = 0.24 * 0.5 * RHO_W * ahead * ahead * thick * thick, up = 0.34 * ahead, c2 = (0.25 * ahead) ** 2 + up * up;
      qrot(o, q, [-0.12, 0, 0]); const zw = level(B.p[0] + o[0], B.p[1] + o[1]), high = smoothstep(4.5, 11, ahead);
      this.jet('fin', D * ahead * dryTail * high * 3, c2, dt, cap * 0.45, (mass) => {
        const s = 0.45 + 0.65 * r(), g = r(); a[0] = u[0] * (0.12 + 0.25 * r()); a[1] = (r() - 0.5) * 0.10 * ahead + 0.6 * u[1]; a[2] = up * s;
        qrot(c, q, a); qrot(o, q, [-0.10 - 0.55 * r(), (r() - 0.5) * 0.12, 0]);
        this.add(g < 0.5 ? KIND.sheet : g < 0.85 ? KIND.drops : KIND.mist, B.p[0] + o[0], B.p[1] + o[1], zw + 0.02, c[0], c[1], Math.max(c[2], 0.2), mass, 0.06 + 0.04 * r(), zw);
      });
    }
  }

  /** Crests near the camera that are breaking give off spindrift in a wind, and a falling lip throws drops.
   *  `surf` = share of the latter that is left to this pool: surf.js draws the spray of the breaker itself, except at low quality. */
  fromSea(sea, camera, t, dt) {
    const r = this.random, s = this._s ??= {}, W = this.wind, U = Math.hypot(W[0], W[1]), look = Math.ceil(24 * this.max / COUNT.medium * Math.min(dt * 60, 3));
    for (let k = 0; k < look; k++) {
      const R = 3 + 50 * Math.sqrt(r()), a = TAU * r(), x = camera[0] + R * Math.cos(a), y = camera[1] + R * Math.sin(a);
      sea.sample(x, y, t, s);
      if (!(s.depth > 0.1)) continue;
      const lip = clamp(s.breaking ?? 0, 0, 1), crest = clamp((s.foam ?? 0) - 0.55, 0, 0.45) / 0.45, u = s.u, n = s.n;
      // Tearing of crests sets in near 9 m/s at ten metres and grows fast. DESIGN CHOICE for the slope.
      const tear = crest * clamp((U - 6.5) / 9, 0, 1) ** 1.5;
      if (lip > 0.45 && r() < lip * 0.8 * this.surf) {
        const d = s.waveDir, c = s.waveSpeed || 4, h = s.waveHeight || 1, m = 2 + Math.floor(3 * r());
        for (let j = 0; j < m; j++) { const g = r(), up = Math.sqrt(2 * G * h * (0.10 + 0.35 * r()));
          this.add(g < 0.45 ? KIND.sheet : g < 0.75 ? KIND.drops : KIND.mist, x + 0.5 * (r() - 0.5), y + 0.5 * (r() - 0.5), s.z + 0.05, d[0] * c * (0.8 + 0.3 * r()), d[1] * c * (0.8 + 0.3 * r()), up, 0.06 + 0.08 * r(), 0.16 + 0.22 * r(), s.z); }
      } else if (r() < tear) {
        for (let j = 0; j < 2; j++) this.add(r() < 0.7 ? KIND.mist : KIND.drops, x + 0.3 * (r() - 0.5), y + 0.3 * (r() - 0.5), s.z + 0.03, u[0] + 0.45 * W[0] - n[0], u[1] + 0.45 * W[1] - n[1], 0.5 + 0.9 * r(), 0.05 + 0.10 * r(), 0.12 + 0.16 * r(), s.z);
      }
    }
  }
}

// ---- drawing --------------------------------------------------------------------------------------

const VS = LIGHTING_GLSL + /* glsl */`
layout(location=0) in vec4 aPos;   // camera-relative centre, half width
layout(location=1) in vec4 aAxis;  // streak (m), optical depth
layout(location=2) in vec4 aMisc;  // kind, seed, share of life gone, water level relative to the camera
uniform mat4 uViewProj;
out vec2 vUv, vCell; out vec3 vRel; out float vTau, vErode, vWater, vShade; flat out float vKind;
void main() {
  vec2 q = vec2((gl_VertexID & 1) == 0 ? -1.0 : 1.0, gl_VertexID < 2 ? -1.0 : 1.0);
  vec3 c = aPos.xyz, v = normalize(-c), a = aAxis.xyz - v * dot(aAxis.xyz, v); float l = length(a);
  // Without a streak any direction will do; the seed keeps the quads from lining up.
  float s = 6.2832 * aMisc.y; vec3 e1 = normalize(abs(v.z) > 0.95 ? cross(v, vec3(1, 0, 0)) : cross(vec3(0, 0, 1), v)), e2 = cross(v, e1);
  vec3 turned = e1 * cos(s) + e2 * sin(s), d = l > 1e-4 ? a / l : turned;
  d = normalize(mix(turned, d, smoothstep(0.1, 0.5, l / aPos.w)));
  vec3 w = cross(v, d); vRel = c + d * q.x * (aPos.w + l) + w * q.y * aPos.w;
  vUv = q * vec2(aMisc.y > 0.5 ? 1.0 : -1.0, fract(aMisc.y * 7.0) > 0.5 ? 1.0 : -1.0) * 0.5 + 0.5; vKind = aMisc.x;
  vCell = aMisc.x > 1.5 ? vec2(0.5, 0.5) : aMisc.x > 0.5 ? vec2(0.0, 0.5) : vec2(fract(aMisc.y * 3.0) > 0.5 ? 0.5 : 0.0, 0.0);
  vTau = aAxis.w; vErode = aMisc.z; vWater = aMisc.w; vShade = shadowAt(c, vec3(0.0)); gl_Position = uViewProj * vec4(vRel, 1.0);
}`;
const FS = LIGHTING_GLSL + /* glsl */`
in vec2 vUv, vCell; in vec3 vRel; in float vTau, vErode, vWater, vShade; flat in float vKind; out vec4 outColor;
uniform sampler2D uAtlas; uniform highp sampler2D uDepth; uniform vec2 uSize; uniform vec2 uNear; uniform float uSoft;
void main() {
  float m = texture(uAtlas, vCell + clamp(vUv, 0.012, 0.988) * 0.5).r;
  // A sheet tears as it goes: thin parts open first.
  float e = vKind < 0.5 ? 0.55 * vErode : vKind < 1.5 ? 0.25 * vErode : 0.0, k = max(m - e, 0.0) / (1.0 - e);
  float tau = vTau * k * 2.4;
  tau *= smoothstep(-0.03, 0.10, vRel.z - vWater);           // soft where it meets the sea
  tau *= smoothstep(0.35, 1.3, length(vRel));                // and in front of the lens
  if (uSoft > 0.5) { float z = texture(uDepth, gl_FragCoord.xy * uSize).r; float far = uNear.x * uNear.y / (uNear.y - z * (uNear.y - uNear.x)), here = uNear.x * uNear.y / (uNear.y - gl_FragCoord.z * (uNear.y - uNear.x)); tau *= smoothstep(0.0, 0.12, far - here); }
  if (tau < 0.004) discard;
  vec3 v = normalize(vRel); float c = dot(v, uSunDir);
  // Drops scatter mostly forward: against the sun spray lights up. Several bounces fill in the rest.
  float g = 0.76, hg = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * c, 1.5) * 0.25, thick = 1.0 - exp(-1.4 * tau);
  vec3 sun = uSunColor * vShade * (0.30 + 0.42 * min(hg, 4.0) * (1.0 - 0.6 * thick)) * (1.0 - 0.18 * thick);
  vec3 sky = 0.42 * uSkyColor + 0.42 * uHorizonColor + 0.16 * uWaterColor;
  float alpha = 1.0 - exp(-tau);
  outColor = vec4((sun + sky) * vec3(0.96, 0.99, 1.0) * alpha, alpha);
}`;

const CELL = 128;
/** Four cells: two torn sheets, coarse drops, soft mist. Built once, the same on every machine. */
export function makeAtlas() {
  const N = 2 * CELL, out = new Uint8Array(N * N), r = rng(4242), M = 64, lattice = Float32Array.from({ length: M * M }, r);
  const noise = (x, y) => { const i = Math.floor(x), j = Math.floor(y), f = x - i, g = y - j, a = f * f * (3 - 2 * f), b = g * g * (3 - 2 * g), at = (p, q) => lattice[((q % M + M) % M) * M + (p % M + M) % M]; return lerp(lerp(at(i, j), at(i + 1, j), a), lerp(at(i, j + 1), at(i + 1, j + 1), a), b); };
  const put = (cx, cy, f) => { for (let j = 0; j < CELL; j++) for (let i = 0; i < CELL; i++) { const x = 2 * (i + 0.5) / CELL - 1, y = 2 * (j + 0.5) / CELL - 1; out[(cy * CELL + j) * N + cx * CELL + i] = Math.round(255 * clamp(f(x, y), 0, 1)); } };
  const edge = (x, y) => smoothstep(1, 0.35, Math.hypot(x, y));
  for (let n = 0; n < 2; n++) put(n, 0, (x, y) => {
    // Ligaments run along x, the way the sheet flies; thin dark holes between.
    let s = 0; for (let o = 0, a = 0.5, f = 3; o < 4; o++, a *= 0.55, f *= 2.1) s += a * (1 - Math.abs(2 * noise(f * 0.6 * x + 11 * n + 5 * o, f * 1.5 * y + 3 * o) - 1));
    return edge(x, y) * smoothstep(0.45, 1.05, s) * 1.15;
  });
  const drops = Array.from({ length: 95 }, () => { const a = TAU * r(), d = 0.88 * Math.sqrt(r()); return [d * Math.cos(a), d * Math.sin(a), 0.014 + 0.045 * r() ** 3]; });
  put(0, 1, (x, y) => { let s = 0; for (const [a, b, c] of drops) { const d = Math.hypot(x - a, (y - b)) / c; if (d < 2) s += Math.exp(-d * d * 1.2); } return s; });
  put(1, 1, (x, y) => edge(x, y) ** 1.6 * (0.55 + 0.45 * (0.6 * noise(3 * x + 40, 3 * y) + 0.4 * noise(7 * x, 7 * y + 9))));
  return { size: N, data: out };
}

export function createSpray(gl) {
  const STRIDE = 12, high = COUNT.high, data = new Float32Array(high * STRIDE), order = new Uint16Array(high), BINS = 96, start = new Uint32Array(BINS + 1), bin = new Uint8Array(high), cam = [0, 0, 0], camV = [0, 0, 0];
  let prog, vao, buffer, atlas, pool = null, world = null, seen = false, time = 0;
  const build = () => {
    prog = program(gl, VS, FS, 'spray'); buffer = gl.createBuffer(); vao = gl.createVertexArray();
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
    for (let i = 0; i < 3; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 4, gl.FLOAT, false, STRIDE * 4, 16 * i); gl.vertexAttribDivisor(i, 1); }
    gl.bindVertexArray(null);
    const A = makeAtlas(); atlas = texture(gl, A.size, A.size, A.data, { internal: gl.R8, format: gl.RED, mips: true });
  };
  build();
  const view = {
    get pool() { return pool; }, get count() { return pool?.n ?? 0; },
    /** Spindrift needs to know where the camera is; the last frame drawn tells. */
    update(w, dt) {
      const t = w.craft?.t ?? w.t ?? 0;
      if (w !== world || t < time - 1e-6) { world = w; pool = null; }
      time = t; if (!pool) { pool = new SprayPool(COUNT[view.quality ?? 'medium'], w.seed ?? 1); pool.surf = view.quality === 'low' ? 1 : 0.15; }
      pool.update(w, dt, seen ? cam : null);
    },
    quality: 'medium',
    drawTransparent(frame) {
      if (COUNT[frame.quality] && frame.quality !== view.quality) { view.quality = frame.quality; pool = null; }
      const c = frame.camPos, shutter = 1 / 60;
      if (seen && frame.dt > 0) for (let i = 0; i < 3; i++) { const v = (c[i] - cam[i]) / frame.dt; camV[i] = Math.abs(v) < 40 ? v : 0; }
      for (let i = 0; i < 3; i++) cam[i] = c[i];
      seen = true;
      const n = pool?.n ?? 0; if (!n) return;
      const P = pool, V = frame.view, fx = -V[2], fy = -V[6], fz = -V[10]; // view direction
      // Far to near in bins that widen with distance: exact order inside a puff's own depth does not show.
      start.fill(0);
      for (let i = 0; i < n; i++) { const d = (P.x[i] - c[0]) * fx + (P.y[i] - c[1]) * fy + (P.z[i] - c[2]) * fz; const b = d < 0.05 ? BINS - 1 : clamp(Math.floor((1 - Math.log(d / 0.05) / 7.5) * (BINS - 1)), 0, BINS - 1); bin[i] = b; start[b + 1]++; }
      for (let b = 0; b < BINS; b++) start[b + 1] += start[b];
      for (let i = 0; i < n; i++) order[start[bin[i]]++] = i;
      for (let k = 0; k < n; k++) {
        const i = order[k], o = k * STRIDE, K = KINDS[P.kind[i]], a = P.age[i], u = a / P.life[i], S = P.size[i] + K.grow * a * (1 - 0.35 * u);
        data[o] = P.x[i] - c[0]; data[o + 1] = P.y[i] - c[1]; data[o + 2] = P.z[i] - c[2]; data[o + 3] = 0.5 * S;
        const vx = P.vx[i], vy = P.vy[i], vz = P.vz[i];
        // Length along its own flight, plus what the shutter smears.
        data[o + 4] = vx * K.stretch * 0.5 + (vx - camV[0]) * shutter * 0.5; data[o + 5] = vy * K.stretch * 0.5 + (vy - camV[1]) * shutter * 0.5; data[o + 6] = vz * K.stretch * 0.5 + (vz - camV[2]) * shutter * 0.5;
        const long = S + Math.hypot(data[o + 4], data[o + 5], data[o + 6]);
        // Optical depth of drops of diameter d: 1.5 x water per area / (density x d).
        data[o + 7] = Math.min(1.5 * P.mass[i] / (RHO_W * K.d * S * long), 4) * Math.min(a / 0.03, 1) * (1 - u * u);
        data[o + 8] = P.kind[i]; data[o + 9] = P.seed[i]; data[o + 10] = u; data[o + 11] = P.water[i] - c[2];
      }
      gl.useProgram(prog.p); uploadLighting(gl, prog, frame); gl.uniformMatrix4fv(prog.u.uViewProj, false, frame.viewProj);
      bindTexture(gl, 0, atlas, prog.u.uAtlas); if (frame.opaqueDepth) bindTexture(gl, 1, frame.opaqueDepth, prog.u.uDepth); else gl.uniform1i(prog.u.uDepth, 0);
      const pr = frame.proj, near = pr[14] / (pr[10] - 1), far = pr[14] / (pr[10] + 1);
      gl.uniform1f(prog.u.uSoft, frame.opaqueDepth ? 1 : 0); gl.uniform2f(prog.u.uNear, near, far); gl.uniform2f(prog.u.uSize, 1 / frame.width, 1 / frame.height);
      gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, n * STRIDE);
      gl.depthMask(false); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
      gl.disable(gl.BLEND); gl.depthMask(true); gl.bindVertexArray(null);
    },
    restore() { build(); },
    dispose() { gl.deleteProgram(prog.p); gl.deleteBuffer(buffer); gl.deleteTexture(atlas); gl.deleteVertexArray(vao); },
  };
  return view;
}
