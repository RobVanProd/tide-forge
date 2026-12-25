#!/usr/bin/env node
// Runs the pre-registered gates of docs/windsurf/PROTOCOL.md against the simulator.
//
//   node scripts/windsurf_gates.mjs                 all gates that run in Node
//   node scripts/windsurf_gates.mjs --only P1,M4    a subset
//   node scripts/windsurf_gates.mjs --out file.json
//   node scripts/windsurf_gates.mjs --blind         only whether a gate could be evaluated, never a value
//
// Written from the protocol and the module contract before any result was seen.
// Every operational choice the protocol leaves open is stated beside its gate.
// Browser gates (W7, N1, N2) are run by scripts/windsurf_browser_gates.cjs.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { cpus } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SIM = join(ROOT, 'game/sim');
const DEG = Math.PI / 180, KN = 1852 / 3600, G = 9.81;
const load = (m) => import(join(SIM, m));
const table = (id) => JSON.parse(readFileSync(join(ROOT, 'game/assets/baked', `${id}.json`), 'utf8'));

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const rms = (a) => Math.sqrt(mean(a.map((x) => x * x)));
const std = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const quantile = (a, q) => { const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(q * b.length))]; };
const median = (a) => quantile(a, 0.5);
const corr = (a, b) => { const ma = mean(a), mb = mean(b); return mean(a.map((x, i) => (x - ma) * (b[i] - mb))) / (std(a) * std(b)); };
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const inBand = (x, lo, hi) => Number.isFinite(x) && x >= lo && x <= hi;
const r3 = (x) => (typeof x === 'number' ? Number(x.toPrecision(4)) : x);

// ---------------------------------------------------------------- sailing rig
const KITS = {
  RSX: { board: 'rsx', fin: { area: 0.063, span: 0.655 }, sail: 9.5, rider: 77.5 },
  FR: { board: 'freeride115', fin: 0.40, sail: 7.0, rider: 80 },
  SL: { board: 'slalom125', fin: 0.42, sail: 7.8, rider: 90 },
};

/** A sailor on flat water in steady wind, wired only through the public contract. */
async function sailor(kitName, U10, opts = {}) {
  const [{ Craft }, { Pilot, makeControls, makeCommand }, { makeKit }, { Wind }, { FlatSea }] = await Promise.all(
    ['craft.js', 'pilot.js', 'kits.js', 'wind.js', 'sea.js'].map(load));
  const k = { ...KITS[kitName], ...opts.kit };
  const kit = makeKit({ board: table(k.board), fin: k.fin, sail: k.sail, rider: k.rider });
  const dirTo = -Math.PI / 2; // wind blows toward -y (a northerly)
  const mkWind = (u) => new Wind({ seed: 7, U10: u, dirTo, gustiness: opts.gustiness ?? 0 });
  const wind = mkWind(U10);
  const sea = opts.sea ?? new FlatSea();
  const side = opts.side ?? 1;
  const twa0 = opts.twa ?? 90 * DEG;
  const craft = new Craft({ kit, sea, wind, x: opts.x ?? 0, y: opts.y ?? 0, side, heading: dirTo + Math.PI + side * twa0, speed: opts.speed ?? 0 });
  const pilot = new Pilot({});
  const controls = makeControls(), command = { ...makeCommand(), twa: twa0 };
  const S = {
    craft, pilot, controls, command, kit, wind, sea, t: 0, dirTo, crashes: 0,
    setWind(u) { craft.wind = S.wind = mkWind(u); },
    /** seconds of sailing; cb(info, t) once per 1/60 s frame */
    run(T, cb) {
      const n = Math.round(T * 60);
      for (let i = 0; i < n; i++) {
        if (sea.advance) sea.advance(S.t);
        pilot.update(craft, craft.wind, command, 1 / 60, controls);
        for (let j = 0; j < 4; j++) craft.step(controls, (opts.dt ?? 1 / 240));
        S.t = craft.info.t ?? S.t + 1 / 60;
        if (cb && cb(craft.info, S.t) === false) return false;
      }
      return true;
    },
    /** settle, then average speed, VMG and course TWA; crash flag kept */
    steady(settle = 60, avg = 60) {
      let crash = null; const v = [], g = [], a = [];
      S.run(settle, (i) => { crash ??= i.crash; });
      S.run(avg, (i) => { crash ??= i.crash; v.push(i.speed); a.push(i.twa); g.push(i.speed * Math.cos(i.twa)); });
      return { v: mean(v), vmg: mean(g), twa: mean(a), sd: std(v), crash, planing: craft.info.planing };
    },
  };
  return S;
}
const steadyAt = async (kitName, U, twa, o = {}) => {
  const s = await sailor(kitName, U, { twa, speed: 7, ...o });
  return s.steady(o.settle ?? 60, o.avg ?? 60);
};
/** First wind (0.5 kn steps) at which speed exceeds 5.5 m/s from rest within 60 s. */
async function onset(kit, { pump = false, from = 8, to = 30 } = {}) {
  for (let w = from; w <= to; w += 0.5) {
    const s = await sailor('FR', w * KN, { kit, twa: 90 * DEG, speed: 0 });
    s.command.pump = pump;
    let ok = false;
    s.run(60, (i) => { if (i.speed > 5.5) { ok = true; return false; } });
    if (ok) return w;
  }
  return NaN;
}

// ------------------------------------------------------------------ tow tank
// Heave and pitch free, everything else locked. Weight acts at the ballast
// position; the tow line pulls horizontally at the mast foot, 0.1 m above the
// bottom. "Static trim" is the trim at rest relative to the flat run.
const towed = { runs: 0, restless: 0, speeds: [] }; // runs still moving in their last quarter: trim by over 0.05 deg or drag by over 2 %
async function tank(boardId, massKg) {
  const [{ makeHull, hullForces, hullOut }, { FlatSea }, M] = await Promise.all(['hull.js', 'sea.js', 'math.js'].map(load));
  const T = table(boardId), hull = makeHull(T), sea = new FlatSea();
  const xt = T.mastX ? (T.mastX[0] + T.mastX[1]) / 2 : 1.3, zt = 0.1, I = massKg * 0.6 ** 2;
  const out = hullOut(), up = [0, 0, 0], bow = [0, 0, 0];
  const eval1 = (V, z, trim, vz, wq, heel = 0, yaw = 0, dt = 1e-6) => {
    const q = M.quat(); M.fromAttitude(q, yaw, trim, heel);
    // pitch rate: bow up positive is a rotation about -y (board y to port)
    const body = { p: [0, 0, z], q, v: [V, 0, vz], w: [0, -wq, 0] };
    hullForces(hull, body, sea, 0, out, dt);
    M.qrotInv(up, q, [0, 0, 1]); M.qrotInv(bow, q, [0, -1, 0]); // heave and bow-up pitch in board axes
    const F = [0, 0, 0], Mo = [0, 0, 0]; M.qrot(F, q, out.F); M.qrot(Mo, q, out.M);
    return { F, Mo };
  };
  const settle = (V, xcg, z0 = -0.02, trim0 = 0) => {
    let z = z0, tr = trim0, vz = 0, wq = 0; const dt = 1 / 960, drag = [], trims = [];
    const N = 960 * 12, S = (a, A, b2) => { let r = 0; for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) r += a[i] * (A[6 * i + j] + dt * out.D[6 * i + j]) * b2[j]; return r; };
    for (let i = 0; i < N; i++) {
      const e = eval1(V, z, tr, vz, wq, 0, 0, dt);
      const Fx = e.F[0];
      // moments about the board origin, bow-up positive = -Mo_y
      const mUp = -e.Mo[1] - massKg * G * (xcg * Math.cos(tr)) - (-Fx) * (xt * Math.sin(tr) + zt * Math.cos(tr));
      // (body + added mass + dt damping) dv = dt F, the convention of hull.js, for heave and pitch about the origin
      const h = [...up, 0, 0, 0], r = [0, 0, 0, ...bow], c = massKg * xcg * Math.cos(tr);
      const a11 = massKg + S(h, out.A, h), a12 = c + S(h, out.A, r), a21 = c + S(r, out.A, h), a22 = I + massKg * xcg * xcg + S(r, out.A, r), f1 = dt * (e.F[2] - massKg * G), f2 = dt * mUp, det = a11 * a22 - a12 * a21;
      vz += (f1 * a22 - f2 * a12) / det; wq += (a11 * f2 - a21 * f1) / det;
      z += vz * dt; tr += wq * dt;
      tr = Math.max(-0.3, Math.min(0.5, tr));
      if (i > N * 0.75) { drag.push(-Fx); trims.push(tr); }
    }
    towed.runs++; if (std(trims) > 0.05 * DEG || (V > 1 && std(drag) > 0.02 * Math.abs(mean(drag)))) { towed.restless++; towed.speeds.push(V); }
    return { drag: mean(drag), trim: mean(trims) / DEG, sd: std(drag), sdTrim: std(trims) / DEG, z, tr };
  };
  const ballastFor = (trimDeg) => {
    let lo = 0.3, hi = T.length * 0.75;
    for (let i = 0; i < 18; i++) { const m = (lo + hi) / 2; if (settle(0.001, m).trim > trimDeg) lo = m; else hi = m; }
    return (lo + hi) / 2;
  };
  return { settle, ballastFor, eval1, T };
}

// -------------------------------------------------------------- sea utilities
function zeroUpcrossingHeights(z) {
  const m = mean(z), H = []; let hi = -1e9, lo = 1e9, started = false;
  for (let i = 1; i < z.length; i++) {
    const a = z[i - 1] - m, b = z[i] - m;
    if (a < 0 && b >= 0) { if (started) H.push(hi - lo); started = true; hi = -1e9; lo = 1e9; }
    hi = Math.max(hi, b); lo = Math.min(lo, b);
  }
  return H;
}
const topMean = (H, frac) => { const s = [...H].sort((a, b) => b - a); return mean(s.slice(0, Math.max(1, Math.round(s.length * frac)))); };
/** Welch cross-spectra of equally sampled series; returns f[], and C(i,j) complex. */
function welch(series, fs, nseg) {
  const L = nseg, hop = L >> 1, w = Float64Array.from({ length: L }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / L));
  const K = L >> 1, n = series.length;
  const S = Array.from({ length: n }, () => Array.from({ length: n }, () => ({ re: new Float64Array(K), im: new Float64Array(K) })));
  const fft = (x) => {
    const N = x.length, re = Float64Array.from(x), im = new Float64Array(N);
    for (let i = 1, j = 0; i < N; i++) { let b = N >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; } }
    for (let len = 2; len <= N; len <<= 1) for (let i = 0; i < N; i += len) for (let k = 0; k < len / 2; k++) {
      const a = (-2 * Math.PI * k) / len, c = Math.cos(a), s = Math.sin(a), p = i + k, q = p + len / 2;
      const xr = re[q] * c - im[q] * s, xi = re[q] * s + im[q] * c;
      re[q] = re[p] - xr; im[q] = im[p] - xi; re[p] += xr; im[p] += xi;
    }
    return [re, im];
  };
  let count = 0;
  for (let o = 0; o + L <= series[0].length; o += hop, count++) {
    const X = series.map((s) => { const seg = s.slice(o, o + L), m = mean(Array.from(seg)); return fft(Array.from(seg, (v, i) => (v - m) * w[i])); });
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (let k = 0; k < K; k++) {
      S[i][j].re[k] += X[i][0][k] * X[j][0][k] + X[i][1][k] * X[j][1][k];
      S[i][j].im[k] += X[i][1][k] * X[j][0][k] - X[i][0][k] * X[j][1][k];
    }
  }
  return { f: Float64Array.from({ length: K }, (_, k) => (k * fs) / L), S, count };
}
const kOf = (w, d) => { let k = Math.max((w * w) / G, w / Math.sqrt(G * d)); for (let i = 0; i < 60; i++) { const th = Math.tanh(k * d); k -= (G * k * th - w * w) / (G * th + G * k * d * (1 - th * th)); } return k; };
const cgOf = (w, d) => { const k = kOf(w, d), x = 2 * k * d; return 0.5 * (w / k) * (1 + (x > 500 ? 0 : x / Math.sinh(x))); };
/** Uniform-depth venue, for tests that must not depend on a venue's shape. */
const flatVenue = (d, fetch) => ({ id: 'test', name: 'test', shoreDir: 0, depth: () => d, slope: () => 0, s0Range: [-2000, 2000], fetch, extent: null, spawn: { x: 0, y: 0, twa: 1.6, side: 1 }, depthAt: () => d, uniform: true });
async function openSea(U10, fetch, seed = 11) {
  const { Sea } = await load('sea.js');
  const { venues } = await load('venue.js');
  // Protocol "open sea": the bay venue's deep outer water with the stated fetch.
  const venue = { ...venues.bay, fetch };
  Object.setPrototypeOf(venue, Object.getPrototypeOf(venues.bay));
  return { sea: new Sea({ seed, venue, wind: { U10, dirTo: 0.3, fetch }, swell: null }), venue };
}
/** Deepest point of a venue's playable range along x cos + y sin = s. */
function deepPoint(v) {
  let best = [0, 0], d = -1;
  const c = Math.cos(v.shoreDir), s = Math.sin(v.shoreDir), [a, b] = v.s0Range ?? [-1500, 500];
  for (let q = a; q <= b; q += 5) { const D = v.depth(q * c, q * s); if (D > d) { d = D; best = [q * c, q * s]; } }
  return { p: best, d };
}
async function pointSeries(sea, pts, T, fs) {
  const out = pts.map(() => new Float64Array(Math.floor(T * fs)));
  for (let i = 0; i < out[0].length; i++) { const t = i / fs; sea.advance(t); pts.forEach((p, j) => { out[j][i] = sea.elevation(p[0], p[1], t); }); }
  return out;
}

// ---------------------------------------------------------------------- gates
const gates = {
  async H1() { const k = await tank('rsx', 90), x0 = k.ballastFor(0), x1 = k.ballastFor(2.34); const a = k.settle(3, x0), b = k.settle(3, x1); const r = b.drag / a.drag - 1; return { pass: inBand(r, 0.25, 0.75), value: r, neutral_N: a.drag, noseUp_N: b.drag, trims: [a.trim, b.trim], measured: 0.53 }; },
  async H2() { const k = await tank('rsx', 90), x0 = k.ballastFor(0), x1 = k.ballastFor(-2.28); const a = k.settle(3, x0), b = k.settle(3, x1); const r = b.drag / a.drag - 1; return { pass: inBand(r, -0.30, 0), value: r, neutral_N: a.drag, noseDown_N: b.drag, trims: [a.trim, b.trim], measured: -0.11 }; },
  async H3() {
    const r = [];
    for (const V of [4, 5]) { const k9 = await tank('rsx', 90), k10 = await tank('rsx', 100); const a = k9.settle(V, k9.ballastFor(0)), b = k10.settle(V, k10.ballastFor(0)); r.push(b.drag / a.drag - 1); }
    return { pass: r.every((x) => inBand(x, 0.05, 0.25)), value: r, measured: [0.16, 0.14] };
  },
  async H4() { const k = await tank('rsx', 90), x = k.ballastFor(0); const a = k.settle(4, x), b = k.settle(6, x), c = k.settle(5, x); const r = b.drag / a.drag - 1; return { pass: Math.abs(r) <= 0.15, value: r, drag_N: { 4: a.drag, 5: c.drag, 6: b.drag }, trims: [a.trim, c.trim, b.trim], measured: 0.01 }; },
  async H5() {
    // Speed from Cv with the RS:X mean beam 0.77 m; draft rebalanced to carry 110 kg at each roll.
    const k = await tank('rsx', 110), W = 110 * G;
    const zFor = (V, trim, heel) => { let lo = -0.35, hi = 0.15; for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (k.eval1(V, m, trim, 0, 0, heel).F[2] > W) lo = m; else hi = m; } return (lo + hi) / 2; };
    const stiff = (Cv) => { const V = Cv * Math.sqrt(G * 0.77), h = 2 * DEG; const m = [h, -h].map((ph) => k.eval1(V, zFor(V, 4 * DEG, ph), 4 * DEG, 0, 0, ph).Mo[0]); return -(m[0] - m[1]) / (2 * h); };
    const v = [1.5, 2.5, 4].map(stiff); return { pass: v[2] > v[0], value: v, unit: 'N m/rad at Cv 1.5, 2.5, 4' };
  },
  async H6() {
    // FR hull, 8 m/s, velocity along +x, bow yawed 20 deg to port. The leading (upstream) rail is then
    // starboard. Transom draft fixed at the value that carries 110 kg with no roll.
    const k = await tank('freeride115', 110), V = 8, tr = 6 * DEG, yaw = 20 * DEG, W = 110 * G;
    let lo = -0.3, hi = 0.2; for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (k.eval1(V, m, tr, 0, 0, 0, yaw).F[2] > W) lo = m; else hi = m; }
    const z = (lo + hi) / 2, lead = k.eval1(V, z, tr, 0, 0, 10 * DEG, yaw).F[2], trail = k.eval1(V, z, tr, 0, 0, -10 * DEG, yaw).F[2];
    return { pass: lead / trail < 0.5, value: lead / trail, lift_N: { leadingRailDown: lead, trailingRailDown: trail, level: W } };
  },
  async P1() {
    let best = { vmg: -9 }; const all = [];
    for (let a = 40; a <= 70; a += 3) { const r = await steadyAt('RSX', 13.5 * KN, a * DEG, { settle: 45, avg: 20 }); all.push([a, r3(r.v / KN), r3(r.vmg / KN), r.crash]); if (!r.crash && r.vmg > best.vmg) best = { ...r, a }; }
    if (best.a) best = { ...(await steadyAt('RSX', 13.5 * KN, best.a * DEG)), a: best.a };
    return { pass: inBand(best.vmg / KN, 5.1, 7.5) && !best.crash, value: best.vmg / KN, at: best.a, scan_twa_kn_vmg_crash: all };
  },
  async P2() { const r = await steadyAt('RSX', 14 * KN, 58 * DEG); return { pass: !r.crash && inBand(r.v / KN, 11, 14), value: r.v / KN, courseTwa: r.twa / DEG, crash: r.crash }; },
  async P3() { const r = await steadyAt('RSX', 13.5 * KN, 90 * DEG); return { pass: !r.crash && inBand(r.v / KN, 15, 21.5), value: r.v / KN, crash: r.crash }; },
  async P4() {
    const v = {}, crash = {};
    for (const a of [50, 65, 80, 95, 105, 115, 125, 140, 155]) { const r = await steadyAt('FR', 20 * KN, a * DEG, { settle: 40, avg: 20 }); v[a] = r.v / KN; if (r.crash) crash[a] = r.crash; }
    const top = Object.entries(v).sort((x, y) => y[1] - x[1])[0]; const rel = v[65] / top[1];
    return { pass: +top[0] >= 95 && +top[0] <= 140 && rel <= 0.8, value: { fastestTwa: +top[0], ratio65: rel }, speeds_kn: v, crash };
  },
  async P5() {
    const s = await sailor('FR', 20 * KN, { twa: 90 * DEG, speed: 8 }); s.run(45); const c = [];
    for (let w = 20; w >= 6; w -= 0.25) { s.setWind(w * KN); s.run(12); const v = []; s.run(4, (i) => { v.push(i.speed); }); c.push([w, mean(v) / KN]); }
    let best = 0, at = null;
    for (const [w1, v1] of c) for (const [w2, v2] of c) if (w2 < w1 && w2 >= 0.7 * w1 && v1 / v2 > best) { best = v1 / v2; at = [w1, w2]; }
    return { pass: best >= 2.5, value: best, at, curve_wind_speed_kn: c };
  },
  async P6() { const w = await onset({}); return { pass: inBand(w, 13, 19), value: w, unit: 'kn' }; },
  async P7() { const [a, b, c] = [await onset({}), await onset({ sail: 8.5 }), await onset({ rider: 95 })]; return { pass: b < a && c > a, value: { base: a, sail85: b, rider95: c } }; },
  async P8() {
    const up = await onset({}); const s = await sailor('FR', 20 * KN, { twa: 90 * DEG, speed: 8 }); s.run(45); let drop = NaN;
    for (let w = 20; w >= 6; w -= 0.25) { s.setWind(w * KN); s.run(12); const v = []; s.run(4, (i) => { v.push(i.speed); }); if (mean(v) < 5.5) { drop = w; break; } }
    return { pass: up - drop >= 1, value: up - drop, onset: up, dropOff: drop };
  },
  async P9() { const s = await sailor('FR', 12 * KN, { twa: 90 * DEG, speed: 0 }); const r = s.steady(); return { pass: inBand(r.v / KN, 3, 5.2) && !r.crash, value: r.v / KN, crash: r.crash }; },
  async P10() {
    // Pilot sails each combination for up to 1500 m from 10 m/s; best 500 m average. Falls do not disqualify.
    let best = 0, at = null; const all = [];
    for (const sail of [4.0, 4.7, 5.5, 6.2]) for (const a of [100, 110, 120, 130, 140]) {
      const s = await sailor('SL', 45 * KN, { twa: a * DEG, speed: 10, kit: { sail } }); const track = [0]; let d = 0, b = 0, crash = null;
      s.run(90, (i) => { d += i.speed / 60; track.push(d); crash ??= i.crash; return d < 1500; });
      for (let i = 0, j = 0; j < track.length; j++) { while (track[j] - track[i + 1] >= 500) i++; if (track[j] - track[i] >= 500) b = Math.max(b, (track[j] - track[i]) / ((j - i) / 60)); }
      all.push([sail, a, r3(b / KN), crash]); if (b > best) { best = b; at = [sail, a]; }
    }
    return { pass: best > 0 && best / KN <= 53.49, value: best / KN, at, all };
  },
  async P11() {
    // The sheet is moved by a plain proportional rule to hold 15 deg angle of attack whatever the pull.
    const run = async (sail) => {
      const s = await sailor('FR', 25.5 * KN, { twa: 90 * DEG, speed: 8, kit: { sail, rider: 82 } }); s.run(20);
      let sh = s.controls.sheet, over = 0, longest = 0, crash = s.craft.info.crash; const hold = [];
      s.run(60, (i) => { sh = Math.max(0, Math.min(1, sh + (15 * DEG - Math.abs(i.aoa)) * 0.05)); s.command.override = { sheet: sh }; crash ??= i.crash; hold.push(i.holdFraction); over = i.holdFraction > 1 ? over + 1 / 60 : 0; longest = Math.max(longest, over); });
      return { overpowered: !!crash || longest > 1, crash, longest, hold: mean(hold), v: s.craft.info.speed / KN };
    };
    const big = await run(5.5), small = await run(4.0);
    return { pass: big.overpowered && !small.overpowered, value: { big: big.overpowered, small: small.overpowered }, big, small };
  },
  async M1() {
    // Settle 40 s, freeze every control, then shift rake by 0.35. Yaw is compared after 1 s with a twin that did not shift.
    const cases = [];
    for (const [name, U, kit, v0] of [['displacement', 9, 'FR', 0], ['planing', 20, 'FR', 8]]) for (const side of [1, -1]) {
      const go = async (dr) => {
        const s = await sailor(kit, U * KN, { twa: 90 * DEG, side, speed: v0 }); s.run(40); const c = { ...s.controls }; const pl = s.craft.info.planing;
        s.command.override = { ...c, rake: Math.max(-1, Math.min(1, c.rake + dr)) }; const h0 = s.craft.info.heading; s.run(1);
        return { dh: wrap(s.craft.info.heading - h0), pl };
      };
      const ref = await go(0);
      for (const dr of [0.35, -0.35]) { const r = await go(dr); const towardWind = -side * wrap(r.dh - ref.dh); cases.push({ name, side, rake: dr > 0 ? 'aft' : 'forward', towardWindDeg: towardWind / DEG, planing: r.pl, ok: Math.sign(towardWind) === Math.sign(dr) && Math.abs(towardWind) > 0.1 * DEG }); }
    }
    return { pass: cases.every((c) => c.ok) && cases.length === 8, value: cases.filter((c) => c.ok).length, cases };
  },
  async M2() {
    // Frozen controls except the edge, pushed fully for up to 1.5 s. Yaw rate is judged against the twin once heel has moved 10 deg.
    const cases = [];
    for (const side of [1, -1]) {
      const go = async (e) => {
        const s = await sailor('FR', 20 * KN, { twa: 120 * DEG, side, speed: 9 }); s.run(30); const c = { ...s.controls }; s.command.override = { ...c, edge: e === 0 ? c.edge : e };
        const tr = []; s.run(1.5, (i) => { tr.push([i.heel, i.heading, i.planing]); }); return tr;
      };
      const ref = await go(0);
      for (const e of [1, -1]) {
        const tr = await go(e); let peak = 0, at = tr.length - 1; tr.forEach((x, i) => { if (Math.abs(x[0]) > Math.abs(peak)) { peak = x[0]; at = i; } });
        const dyaw = wrap(tr.at(-1)[1] - tr[0][1]) - wrap(ref.at(-1)[1] - ref[0][1]); const toPort = peak < 0; // heel > 0 lowers starboard
        cases.push({ side, edge: e, peakHeelDeg: peak / DEG, dyawDeg: dyaw / DEG, ok: Math.abs(peak) >= 10 * DEG && toPort === dyaw > 0 && Math.abs(dyaw) > 0.5 * DEG });
      }
    }
    return { pass: cases.every((c) => c.ok), value: cases.filter((c) => c.ok).length, cases };
  },
  async M3() { const s = await sailor('FR', 20 * KN, { twa: 90 * DEG, speed: 8 }); s.run(40); const a = { ...s.craft.info }; s.command.override = { sheet: 0 }; const tr = []; let crash = null; s.run(3, (i) => { tr.push(i.trim); crash ??= i.crash; }); const b = s.craft.info; return { pass: Math.max(...tr) > a.trim && b.speed < a.speed && !crash && a.planing, value: { trim0: a.trim / DEG, trimMax: Math.max(...tr) / DEG, v0: a.speed / KN, v3: b.speed / KN, crash }, planingBefore: a.planing }; },
  async gybe() {
    // Entry TWA 120; the best of nothing: one gybe each way, averaged. Entry speed is the mean of the last second before the command.
    const res = [];
    for (const side of [1, -1]) {
      const s = await sailor('FR', 20 * KN, { twa: 120 * DEG, side, speed: 9 }); s.run(35); const pre = []; s.run(1, (i) => { pre.push(i.speed); });
      s.command.gybe = true; s.command.twa = null; const c = [], v = [], aw = []; let crash = null, k = 0;
      s.run(14, (i) => { if (k++ === 6) s.command.gybe = false; crash ??= i.crash; c.push(i.course); v.push(i.speed); aw.push(i.aws / i.tws); });
      const u = [0]; for (let i = 1; i < c.length; i++) u.push(u[i - 1] + wrap(c[i] - c[i - 1]));
      let t90 = Infinity; for (let i = 0, j = 0; j < u.length; j++) { while (i < j && Math.abs(u[j] - u[i + 1]) >= 90 * DEG) i++; if (Math.abs(u[j] - u[i]) >= 90 * DEG) t90 = Math.min(t90, (j - i) / 60); }
      res.push({ side, entry_kn: mean(pre) / KN, min_kn: Math.min(...v) / KN, ratio: Math.min(...v) / mean(pre), rate: 90 / t90, turned: u.at(-1) / DEG, minApparent: Math.min(...aw), crash });
    }
    return res;
  },
  async M4() { const r = await gates.gybe(); const x = mean(r.map((a) => a.rate)); return { pass: r.every((a) => !a.crash && inBand(a.entry_kn, 20, 25) && Math.abs(a.turned) >= 90) && inBand(x, 25, 50), value: x, runs: r }; },
  async M5() { const r = await gates.gybe(); const x = mean(r.map((a) => a.ratio)); return { pass: r.every((a) => !a.crash && Math.abs(a.turned) >= 90) && inBand(x, 0.30, 0.65), value: x, runs: r }; },
  async M6() { const r = await gates.gybe(); const x = Math.max(...r.map((a) => a.minApparent)); return { pass: r.every((a) => !a.crash) && x < 0.35, value: x, runs: r }; },
  async M7() {
    // Fin counted as lost when ventilation state exceeds 0.5 or its angle exceeds 15 deg for 0.1 s.
    const go = async (twa, T, v0) => { const s = await sailor('FR', 20 * KN, { twa: twa * DEG, speed: v0 }); let n = 0, lost = null, vmax = 0; s.run(T, (i, t) => { n = i.finVent > 0.5 || Math.abs(i.finAlpha) > 15 * DEG ? n + 1 : 0; if (n >= 6 && lost === null) lost = t; vmax = Math.max(vmax, Math.abs(i.finAlpha)); }); return { lost, maxAlphaDeg: vmax / DEG }; };
    const a = await go(45, 15, 5), b = await go(100, 60, 5); return { pass: a.lost !== null && b.lost === null, value: { pointing: a.lost, reaching: b.lost }, a, b };
  },
  async M8() {
    // 18 kn, TWA 120, gust x1.7 rising over 0.5 s and held 3 s. Lean past vertical is read from the mast direction in the pose.
    const { qrot } = await load('math.js');
    const go = async (ease) => {
      const s = await sailor('FR', 18 * KN, { twa: 120 * DEG, speed: 9 }); s.run(35); const t0 = s.t; s.craft.wind.addPulse({ t0, rise: 0.5, hold: 3, factor: 1.7 }); const c = { ...s.controls }; let crash = null, past = 0;
      s.command.override = { sheet: c.sheet };
      s.run(5, (i, t) => { if (ease && t - t0 > 0.4) s.command.override = { sheet: 0 }; crash ??= i.crash; const m = qrot([0, 0, 0], s.craft.pose.rig.q, [0, 0, 1]); const lee = m[0] * Math.cos(s.dirTo) + m[1] * Math.sin(s.dirTo); past = Math.max(past, Math.asin(Math.max(-1, Math.min(1, lee))) / DEG); });
      return { crash, leewardLeanDeg: past };
    };
    const held = await go(false), eased = await go(true); return { pass: (!!held.crash || held.leewardLeanDeg > 5) && !eased.crash, value: { held, eased } };
  },
  async M9() {
    // 5.8 km of fetch at 20 kn gives Hs 0.40 m and Tp 2.4 s from the fetch law; deep uniform part of the bay.
    const flat = await steadyAt('FR', 20 * KN, 90 * DEG); const { sea, venue } = await openSea(20 * KN, 5800); const d = deepPoint(venue);
    const s = await sailor('FR', 20 * KN, { twa: 90 * DEG, speed: 8, sea, x: d.p[0], y: d.p[1] }); s.run(30); const v = []; let falls = null; s.run(60, (i) => { v.push(i.speed); falls ??= i.crash; });
    const loss = 1 - mean(v) / flat.v; return { pass: inBand(loss, 0.05, 0.35), value: loss, flat_kn: flat.v / KN, chop_kn: mean(v) / KN, crash: falls };
  },
  async M10() { const a = await onset({}), b = await onset({}, { pump: true }); return { pass: a - b >= 1, value: a - b, unpumped: a, pumped: b }; },
  async W1() { const { sea, venue } = await openSea(10, 20000); const z = (await pointSeries(sea, [deepPoint(venue).p], 4200, 10))[0]; const H = zeroUpcrossingHeights(Array.from(z)), s = std(Array.from(z)); const a = topMean(H, 1 / 3) / s, b = topMean(H, 0.1) / topMean(H, 1 / 3); return { pass: H.length >= 1000 && inBand(a, 3.7, 4.0) && inBand(b, 1.24, 1.28), value: { H13_over_sigma: a, H110_over_H13: b }, waves: H.length, Hs: 4 * s }; },
  async W2() {
    // Wind sea: rms wavenumber from slope and height spectra, k^2 = (Sxx+Syy)/Szz, 0.85-1.4 fp, which is unbiased by
    // directional spread. Swell: phase between two points 12 m apart along its direction.
    const { sea, venue } = await openSea(10, 20000); const { p, d } = deepPoint(venue), h = 0.25;
    const q = await pointSeries(sea, [p, [p[0] + h, p[1]], [p[0] - h, p[1]], [p[0], p[1] + h], [p[0], p[1] - h]], 1640, 10);
    const sx = q[1].map((v, i) => (v - q[2][i]) / (2 * h)), sy = q[3].map((v, i) => (v - q[4][i]) / (2 * h)); const w = welch([q[0], sx, sy], 10, 1024);
    let kp = 1; for (let k = 2; k < w.f.length; k++) if (w.S[0][0].re[k] > w.S[0][0].re[kp]) kp = k; const fp = w.f[kp]; let e = [], E = 0;
    for (let k = 1; k < w.f.length; k++) if (w.f[k] > 0.85 * fp && w.f[k] < 1.4 * fp) { const km = Math.sqrt((w.S[1][1].re[k] + w.S[2][2].re[k]) / w.S[0][0].re[k]), kt = kOf(2 * Math.PI * w.f[k], d); e.push([(kt / km - 1) * w.S[0][0].re[k]]); E += w.S[0][0].re[k]; }
    const windErr = e.reduce((s, x) => s + x[0], 0) / E;
    const { Sea } = await load('sea.js'); const { venues } = await load('venue.js'); const v = venues.reef; const D = deepPoint(v), dir = v.shoreDir;
    const sw = new Sea({ seed: 3, venue: v, wind: { U10: 0.5, dirTo: dir, fetch: 100 }, swell: { Hs: 1, Tp: 12, dirTo: dir, spreadDeg: 3 } }); const r = 12;
    const P = [D.p, [D.p[0] + r * Math.cos(dir), D.p[1] + r * Math.sin(dir)]], z = await pointSeries(sw, P, 3300, 5), ws = welch(z, 5, 1024); let num = 0, den = 0; const dm = (v.depth(...P[0]) + v.depth(...P[1])) / 2;
    for (let k = 1; k < ws.f.length; k++) if (Math.abs(ws.f[k] - 1 / 12) < 0.012) { const ph = Math.atan2(ws.S[0][1].im[k], ws.S[0][1].re[k]), km = Math.abs(ph) / r, kt = kOf(2 * Math.PI * ws.f[k], dm), a = ws.S[0][0].re[k]; num += (kt / km - 1) * a; den += a; }
    const swellErr = num / den; return { pass: Math.abs(windErr) < 0.03 && Math.abs(swellErr) < 0.03, value: { windSea: windErr, swell: swellErr }, fp, depth: [d, dm] };
  },
  async W3() {
    // Small swell (0.4 m) at the reef so nothing breaks. Points: deepest water and the shallowest depth with d > 4 Hs.
    const { Sea } = await load('sea.js'); const { venues } = await load('venue.js'); const v = venues.reef, D = deepPoint(v), dir = v.shoreDir + 0.35, Tp = 12, c = Math.cos(v.shoreDir), s = Math.sin(v.shoreDir);
    let shallow = null; const s0 = D.p[0] * c + D.p[1] * s; for (let q = s0; q < s0 + 3000; q += 1) { const d = v.depth(q * c, q * s); if (d < 2.2) { shallow = [q * c, q * s, d]; break; } }
    const sea = new Sea({ seed: 5, venue: v, wind: { U10: 0.5, dirTo: dir, fetch: 100 }, swell: { Hs: 0.4, Tp, dirTo: dir, spreadDeg: 5 } }); const z = await pointSeries(sea, [D.p, shallow], 3600, 4);
    const w = (2 * Math.PI) / Tp, k0 = (w * w) / G, ky = k0 * Math.sin(0.35), at = (d) => { const th = Math.asin(ky / kOf(w, d)); return { cg: cgOf(w, d), cos: Math.cos(th) }; }, a = at(D.d), b = at(shallow[2]);
    const theory = Math.sqrt((a.cg * a.cos) / (b.cg * b.cos)), got = std(Array.from(z[1])) / std(Array.from(z[0])); return { pass: Math.abs(got / theory - 1) < 0.05, value: got / theory - 1, theory, got, depths: [D.d, shallow[2]] };
  },
  async W4() {
    // Reef, default swell, wind sea off. Cross-shore transects every 0.5 s. Crests with breaking 0.02-0.25 count as
    // onset. "Deep" crests have depth over three times their own height. Slope is measured over 0.5 m.
    const { Sea } = await load('sea.js'); const { venues } = await load('venue.js'); const v = venues.reef, c = Math.cos(v.shoreDir), s = Math.sin(v.shoreDir), sw = { spreadDeg: 8, ...v.defaultSwell }; const D = deepPoint(v), s0 = D.p[0] * c + D.p[1] * s;
    const sea = new Sea({ seed: 9, venue: v, wind: { U10: 0.5, dirTo: v.shoreDir, fetch: 100 }, swell: sw }); const on = [], deep = [], o = { n: [0, 0, 0], u: [0, 0, 0] };
    for (let t = 0; t < 600; t += 0.5) {
      sea.advance(t); const z = []; for (let q = s0; v.depth(q * c, q * s) > 0.4 && z.length < 6000; q += 0.5) z.push([q, sea.elevation(q * c, q * s, t)]);
      for (let i = 12; i < z.length - 24; i++) {
        const e = z[i][1]; if (e < 0.15 || e < z[i - 1][1] || e <= z[i + 1][1]) continue; let top = true; for (let j = 2; j <= 10; j++) if (z[i - j][1] > e || z[i + j][1] > e) top = false; if (!top) continue;
        let m = 0, lo = e; for (let j = i; j < Math.min(z.length - 1, i + 120); j++) { m = Math.max(m, (z[j][1] - z[j + 1][1]) / 0.5); lo = Math.min(lo, z[j + 1][1]); if (z[j + 1][1] > z[j][1] + 1e-3 && z[j][1] < 0) break; }
        const H = e - lo, d = v.depth(z[i][0] * c, z[i][0] * s); sea.sample(z[i][0] * c, z[i][0] * s, t, o); let br = o.breaking; for (const k of [2, 4, 8]) { sea.sample(z[i + k][0] * c, z[i + k][0] * s, t, o); br = Math.max(br, o.breaking); }
        if (br >= 0.02 && br <= 0.25) on.push(Math.atan(m) / DEG); if (d > 3 * H && br < 0.02 && H > 0.3) deep.push(Math.atan(m) / DEG);
      }
    }
    const a = on.length ? median(on) : NaN, b = deep.length ? median(deep) : NaN; return { pass: inBand(a, 15, 35) && b < 15, value: { onsetDeg: a, deepDeg: b }, n: [on.length, deep.length], onsetQuartiles: on.length ? [quantile(on, 0.25), quantile(on, 0.75)] : null };
  },
  async W5() {
    // All three venues with default wind and swell, 400 points and 40 times each, water deeper than 0.5 m. Worst venue counts.
    const { Sea } = await load('sea.js'); const { venues } = await load('venue.js'); const res = {}, o = { n: [0, 0, 0], u: [0, 0, 0] };
    for (const v of Object.values(venues)) {
      const W = v.defaultWind, sea = new Sea({ seed: 4, venue: v, wind: { U10: W.U10, dirTo: W.dirTo, fetch: v.fetch }, swell: v.defaultSwell ?? null }), D = deepPoint(v), num = [], den = []; const c = Math.cos(v.shoreDir), s = Math.sin(v.shoreDir), s0 = D.p[0] * c + D.p[1] * s; let R = 7; const rnd = () => (R = (R * 16807) % 2147483647) / 2147483647;
      for (let k = 0; k < 40; k++) { const t = 10 + k * 3.7 + 1 / 60; sea.advance(t); for (let j = 0; j < 400; j++) { const q = s0 + rnd() * 500, y = (rnd() - 0.5) * 300, X = q * c - y * s, Y = q * s + y * c; if (v.depth(X, Y) < 0.5) continue; const e = 0.004; const zt = (sea.elevation(X, Y, t + e) - sea.elevation(X, Y, t - e)) / (2 * e); sea.sample(X, Y, t, o); const gx = -o.n[0] / o.n[2], gy = -o.n[1] / o.n[2]; num.push(zt + o.u[0] * gx + o.u[1] * gy - o.u[2]); den.push(o.u[2]); } }
      res[v.id] = rms(num) / rms(den);
    }
    const x = Math.max(...Object.values(res)); return { pass: x < 0.1, value: x, venues: res };
  },
  async W6() {
    const { sea, venue } = await openSea(12, 5000); const z = (await pointSeries(sea, [deepPoint(venue).p], 1640, 10))[0], Hs = 4 * std(Array.from(z)), w = welch([z], 10, 512), P = w.S[0][0].re; let n = 0, d = 0; const m = Math.max(...P.slice(2)); for (let k = 2; k < P.length; k++) if (P[k] > 0.6 * m) { n += w.f[k] * P[k]; d += P[k]; } const Tp = d / n;
    return { pass: inBand(Hs, 0.35, 0.6) && inBand(Tp, 2.1, 3.1), value: { Hs, Tp } };
  },
  async W8() {
    const { sea, venue } = await openSea(10, 20000); const a = zeroUpcrossingHeights(Array.from((await pointSeries(sea, [deepPoint(venue).p], 3600, 10))[0])); const { Sea } = await load('sea.js'); const { venues } = await load('venue.js'); const v = venues.reef;
    const sw = new Sea({ seed: 21, venue: v, wind: { U10: 0.5, dirTo: v.shoreDir, fetch: 100 }, swell: { spreadDeg: 8, ...v.defaultSwell } }); const b = zeroUpcrossingHeights(Array.from((await pointSeries(sw, [deepPoint(v).p], 14400, 2))[0])); const f = (H) => corr(H.slice(0, -1), H.slice(1)), x = f(a), y = f(b);
    return { pass: y > 0.5 && x < 0.5 && x < y, value: { swell: y, windSea: x }, n: [b.length, a.length] };
  },
  async W9() {
    const { Wind } = await load('wind.js'); const gf = [], o = [0, 0, 0];
    for (let seed = 1; seed <= 12; seed++) { const w = new Wind({ seed, U10: 10, dirTo: 0.4, gustiness: 1 }); for (let k = 0; k < 10; k++) { const u = []; for (let i = 0; i < 480; i++) { w.at(0, 0, 4.1, k * 480 + i, o); u.push(Math.hypot(o[0], o[1])); } let pk = 0; for (let i = 0; i + 5 <= u.length; i++) pk = Math.max(pk, (u[i] + u[i + 1] + u[i + 2] + u[i + 3] + u[i + 4]) / 5); gf.push(pk / mean(u)); } }
    const x = median(gf); return { pass: inBand(x, 1.18, 1.32), value: x, quartiles: [quantile(gf, 0.25), quantile(gf, 0.75)], n: gf.length };
  },
  async N3() {
    // Kinetic plus gravitational energy of board, rig and rider (craft.momenta().energy). Rider told to do nothing: sheet open, no steering.
    const s = await sailor('FR', 0.0001, { twa: 90 * DEG, speed: 8 }); s.command.twa = null; s.command.power = 0;
    let E0 = null, lo = Infinity, rise = 0; s.run(20, () => { const E = s.craft.momenta().energy; E0 ??= E; lo = Math.min(lo, E); rise = Math.max(rise, E - lo); }); const K0 = 0.5 * 110 * 64; return { pass: rise / K0 < 0.005, value: rise / K0, note: 'largest rise above the running minimum over the initial kinetic energy', E0 };
  },
  async N4() {
    const a = await steadyAt('FR', 20 * KN, 90 * DEG), half = async (twa, T) => { const s = await sailor('FR', 20 * KN, { twa, speed: 7, dt: 1 / 480 }); const n = Math.round(T * 60); return { s, n }; };
    const run = async (twa, settle, sub, gybe) => { const s = await sailor('FR', 20 * KN, { twa, speed: twa > 1.7 ? 9 : 7 }); const v = []; const N = Math.round((settle + (gybe ? 14 : 60)) * 60); for (let i = 0; i < N; i++) { if (gybe) { s.command.gybe = i >= settle * 60 && i < settle * 60 + 6; if (i >= settle * 60) s.command.twa = null; } s.pilot.update(s.craft, s.craft.wind, s.command, 1 / 60, s.controls); for (let j = 0; j < 4 * sub; j++) s.craft.step(s.controls, 1 / (240 * sub)); if (i >= settle * 60) v.push(s.craft.info.speed); } return gybe ? Math.min(...v) : mean(v); };
    const v1 = await run(90 * DEG, 60, 1, false), v2 = await run(90 * DEG, 60, 2, false), g1 = await run(120 * DEG, 36, 1, true), g2 = await run(120 * DEG, 36, 2, true); const e = [Math.abs(v2 / v1 - 1), Math.abs(g2 / g1 - 1)];
    return { pass: e[0] < 0.01 && e[1] < 0.08, value: { reach: e[0], gybeMin: e[1] }, reach: [v1, v2], gybe: [g1, g2], check: a.v };
  },
  async N5() {
    const { World } = await load('world.js'); const bad = []; let vmax = 0, wmax = 0;
    for (let seed = 1; seed <= 20; seed++) {
      let R = seed * 7919; const rnd = () => (R = (R * 16807) % 2147483647) / 2147483647; const { makeKit } = await load('kits.js'); const kit = makeKit({ board: table('wave85'), fin: 0.3, sail: 4.7, rider: 78 });
      const w = new World({ seed, venue: 'reef', U10: 25 * KN, gustiness: 1, swell: { Hs: 2, Tp: 11 }, kit }); let c = {};
      for (let i = 0; i < 180 * 60; i++) { if (i % 30 === 0) c = { steer: rnd() * 2 - 1, twa: null, side: null, power: rnd(), weight: rnd() * 2 - 1, gybe: rnd() < 0.1, tack: rnd() < 0.05, pump: rnd() < 0.2, jump: rnd() < 0.2, override: rnd() < 0.3 ? { sheet: rnd(), rake: rnd() * 2 - 1, edge: rnd() * 2 - 1, weight: rnd() * 2 - 1 } : null }; w.step(c); const I = w.craft.info, q = w.craft.pose.board.q; vmax = Math.max(vmax, I.speed); const om = w.craft.w; wmax = Math.max(wmax, Math.hypot(...om)); if (![I.speed, I.trim, I.heel, ...q, ...w.craft.pose.board.p].every(Number.isFinite)) { bad.push([seed, i / 60]); break; } }
    }
    return { pass: !bad.length && vmax < 35 && wmax < 60, value: { nan: bad, vmax, wmax } };
  },
  async N6() {
    const { World } = await load('world.js'); const { makeKit } = await load('kits.js'); const go = () => { const w = new World({ seed: 5, venue: 'reef', U10: 20 * KN, gustiness: 1, swell: { Hs: 2, Tp: 11 }, kit: makeKit({ board: table('wave85'), fin: 0.3, sail: 5.3, rider: 78 }) }); let h = 0; const b = new Float64Array(1), u = new Uint32Array(b.buffer); for (let i = 0; i < 60 * 60; i++) { w.step({ steer: Math.sin(i / 70), twa: null, side: null, power: 1, weight: 0, gybe: i === 1500, tack: false, pump: false, jump: i % 400 < 5, override: null }); for (const x of [...w.craft.pose.board.p, ...w.craft.pose.board.q]) { b[0] = x; h = (Math.imul(h ^ u[0], 16777619) ^ u[1]) >>> 0; } } return h; }; const a = go(), b = go(); return { pass: a === b, value: [a, b] };
  },
  async N7() {
    // Mesh volume by the divergence theorem over the baked triangles; layout read from the JSON.
    const nominal = { wave85: 85, freeride115: 115, slalom125: 125, rsx: table('rsx').nominalVolume ?? 220 }, res = {};
    for (const id of Object.keys(nominal)) { const T = table(id); let V = 0; const st = T.stations; const area = (s) => { let a = 0; for (let i = 1; i < s.y.length; i++) a += 0.5 * ((s.zt[i] - s.zb[i]) + (s.zt[i - 1] - s.zb[i - 1])) * (s.y[i] - s.y[i - 1]); return 2 * a; }; for (let i = 1; i < st.length; i++) V += 0.5 * (area(st[i]) + area(st[i - 1])) * (st[i].x - st[i - 1].x); res[id] = { table: (V * 1000) / nominal[id] - 1, mesh: meshVolume(id) * 1000 / nominal[id] - 1 }; }
    return { pass: Object.values(res).every((r) => Math.abs(r.table) < 0.05 && Math.abs(r.mesh) < 0.05), value: res };
  },
  async N8() {
    // Heaviest default scene: the reef with swell, wind sea and gusts. Measured alone, after 10 s of warm-up.
    const { World } = await load('world.js'); const { makeKit } = await load('kits.js'); const w = new World({ seed: 5, venue: 'reef', U10: 20 * KN, gustiness: 1, swell: { Hs: 2, Tp: 11 }, kit: makeKit({ board: table('wave85'), fin: 0.3, sail: 5.3, rider: 78 }) }); const c = { steer: 0, twa: 1.7, side: null, power: 1, weight: 0, gybe: false, tack: false, pump: false, jump: false, override: null }; const d = []; for (let i = 0; i < 60 * 70; i++) { const a = process.hrtime.bigint(); w.step(c); if (i > 600) d.push(Number(process.hrtime.bigint() - a) / 1e6); } return { pass: quantile(d, 0.95) < 4, value: quantile(d, 0.95), median: median(d), p99: quantile(d, 0.99), unit: 'ms' };
  },
};

function meshVolume(id) {
  const T = table(id), m = T.mesh; if (!m) return NaN; const buf = readFileSync(join(ROOT, 'game/assets/baked', m.file)); const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const { positions, indices } = decodeMesh(m, ab); let v = 0; for (let i = 0; i < indices.length; i += 3) { const [a, b, c] = [indices[i] * 3, indices[i + 1] * 3, indices[i + 2] * 3], p = positions; v += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6; } return Math.abs(v);
}
/** Closed hull solid of the finest drawn level. Pads and straps lie on it: the pads are drawn as open shells, which
 *  enclose no volume, and nominal litres are those of the hull. Layout from the `mesh` record of the bake. */
function decodeMesh(m, ab) {
  const dv = new DataView(ab), g = m.lods[0].groups.find((x) => x.name === 'hull'), wide = m.indexType === 'uint32', at = m.attributes.position, positions = new Float64Array(3 * m.vertexCount), indices = new Uint32Array(g.count);
  if (at.type !== 'float32' || at.size !== 3) throw new Error('unexpected position format');
  for (let i = 0; i < m.vertexCount; i++) for (let k = 0; k < 3; k++) positions[3 * i + k] = dv.getFloat32(m.vertexOffset + i * m.stride + at.offset + 4 * k, true);
  for (let i = 0; i < g.count; i++) indices[i] = wide ? dv.getUint32(m.indexOffset + 4 * (g.first + i), true) : dv.getUint16(m.indexOffset + 2 * (g.first + i), true);
  return { positions, indices };
}
/** Paths of numbers that are not finite. */
const holes = (v, at = '') => (typeof v === 'number' ? (Number.isFinite(v) ? [] : [at]) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => holes(x, `${at}.${k}`)) : []);

const HEAVY_ALONE = ['N8']; // timing must not share the machine
const ORDER = Object.keys(gates).filter((g) => g !== 'gybe');

async function main() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
  const one = arg('--gate');
  if (one) {
    let r; try { r = await gates[one](); } catch (e) { r = { pass: null, error: String(e?.stack ?? e).slice(0, 1200) }; }
    if (towed.runs) r.towed = towed;
    if (process.argv.includes('--blind')) r = r.pass === null ? r : { pass: 'evaluated', notFinite: holes(r).slice(0, 8), towed: r.towed };
    process.stdout.write(JSON.stringify(r)); return;
  }
  const blind = process.argv.includes('--blind');
  const ids = arg('--only') ? arg('--only').split(',') : ORDER, results = {}; const par = Math.max(1, Math.min(4, cpus().length));
  const run1 = (id) => new Promise((res) => {
    const t0 = Date.now(), p = spawn(process.execPath, [fileURLToPath(import.meta.url), '--gate', id, ...(blind ? ['--blind'] : [])], { stdio: ['ignore', 'pipe', 'inherit'] }); let s = '';
    p.stdout.on('data', (d) => { s += d; }); const kill = setTimeout(() => p.kill(), 15 * 60e3);
    p.on('close', () => { clearTimeout(kill); let r; try { r = JSON.parse(s); } catch { r = { pass: null, error: 'no result (crash or timeout)' }; } r.seconds = (Date.now() - t0) / 1000; results[id] = r; console.log(blind ? `${id.padEnd(4)} ${r.pass === null ? `ERROR ${r.error}` : `evaluated ${r.notFinite.join(' ')}${r.towed ? ` restless ${r.towed.restless} of ${r.towed.runs} at ${r.towed.speeds} m/s` : ''}`}  (${r.seconds.toFixed(0)} s)` : `${id.padEnd(4)} ${r.pass === null ? 'ERROR' : r.pass ? 'pass ' : 'FAIL '} ${JSON.stringify(r.value ?? r.error)?.slice(0, 160)}  (${r.seconds.toFixed(0)} s)`); res(); });
  });
  const q = ids.filter((i) => !HEAVY_ALONE.includes(i)); await Promise.all(Array.from({ length: par }, async () => { while (q.length) await run1(q.shift()); }));
  for (const id of ids.filter((i) => HEAVY_ALONE.includes(i))) await run1(id);
  const sorted = Object.fromEntries(ids.map((i) => [i, results[i]])), n = Object.values(sorted); console.log(`${n.filter((r) => r.pass === true).length} pass, ${n.filter((r) => r.pass === false).length} fail, ${n.filter((r) => r.pass === null).length} error of ${n.length}`);
  const out = arg('--out'); if (out && !blind) { if (out.includes('first-run') && existsSync(out)) throw new Error('the first run is never overwritten'); mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify({ schema: 'tide-forge/windsurf-gates/1', results: sorted }, (k, v) => (typeof v === 'number' ? r3(v) : v), 1)); }
}
main();
