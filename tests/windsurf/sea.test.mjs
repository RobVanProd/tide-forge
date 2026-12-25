import test from 'node:test';
import assert from 'node:assert/strict';
import { rng, TAU, DEG } from '../../game/sim/math.js';
import { plan, fftLine, fftColumns, synth2 } from '../../game/sim/fft.js';
import {
  G, wavenumber, frequency, groupVelocity, jonswap, fetchLimited, bandIntegral, spreading, breakerHeight, normalQuantileUpper,
} from '../../game/sim/spectrum.js';
import { venues, openWater, makeVenue } from '../../game/sim/venue.js';
import { Sea, FlatSea, N } from '../../game/sim/sea.js';
import { SEA_GLSL, WIND_GLSL } from '../../game/render/seaGlsl.js';

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}, tolerance ${tol}`);
const wet = (sea, uniform, margin = 0) => {
  const e = sea.venue.extent;
  for (;;) {
    const x = e.x0 + (e.x1 - e.x0) * uniform(), y = e.y0 + (e.y1 - e.y0) * uniform();
    if (sea.venue.depth(x, y) > margin) return [x, y];
  }
};
/** Dispersion by bisection, independent of the module under test. */
const bisectK = (w, d) => {
  let lo = 1e-6, hi = 100;
  for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (G * m * Math.tanh(m * d) < w * w) lo = m; else hi = m; }
  return lo;
};

test('fft equals a direct DFT, line, column and 2D', () => {
  const uniform = rng(1);
  for (const n of [4, 8, 32, 128]) {
    const re = Float64Array.from({ length: n }, () => uniform() - 0.5), im = Float64Array.from({ length: n }, () => uniform() - 0.5);
    const a = re.slice(), b = im.slice(), p = plan(n);
    fftLine(p, a, b, 0);
    let worst = 0;
    for (let m = 0; m < n; m++) {
      let x = 0, y = 0;
      for (let k = 0; k < n; k++) { const t = (TAU * ((k * m) % n)) / n; x += re[k] * Math.cos(t) - im[k] * Math.sin(t); y += re[k] * Math.sin(t) + im[k] * Math.cos(t); }
      worst = Math.max(worst, Math.abs(x - a[p.order[m]]), Math.abs(y - b[p.order[m]]));
    }
    assert.ok(worst < 1e-12 * n, `n ${n} error ${worst}`);
  }
  // Columns against lines of the transpose, with an untouched column outside the range.
  const n = 32, p = plan(n), re = Float64Array.from({ length: n * n }, () => uniform()), im = Float64Array.from({ length: n * n }, () => uniform());
  const tr = new Float64Array(n * n), ti = new Float64Array(n * n), keep = re[5 * n + 20];
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) { tr[c * n + r] = re[r * n + c]; ti[c * n + r] = im[r * n + c]; }
  fftColumns(p, re, im, 0, 20);
  for (let c = 0; c < 20; c++) { fftLine(p, tr, ti, c * n); for (let r = 0; r < n; r++) near(re[r * n + c], tr[c * n + r], 1e-12, 'column pass'); }
  assert.equal(re[5 * n + 20], keep);
  // One plane wave lands with the right sign in natural order.
  const a = new Float64Array(n * n), b = new Float64Array(n * n); a[2 * n + 3] = 1;
  synth2(n, a, b);
  near(a[4 * n + 7], Math.cos((TAU * (2 * 4 + 3 * 7)) / n), 1e-12, 'cos'); near(b[4 * n + 7], Math.sin((TAU * (2 * 4 + 3 * 7)) / n), 1e-12, 'sin');
});

test('spectrum building blocks obey their definitions', () => {
  for (const d of [0.2, 1, 5, 30, 500]) for (const w of [0.4, 0.55, 1, 3, 9]) {
    const k = wavenumber(w, d);
    assert.ok(Math.abs(k / bisectK(w, d) - 1) < 1e-6, `k(${w}, ${d})`);
    const h = 1e-4 * k, cg = (frequency(k + h, d) - frequency(k - h, d)) / (2 * h);
    assert.ok(Math.abs(groupVelocity(w, k, d) / cg - 1) < 1e-5, 'group velocity is d omega / d k');
  }
  for (const r of [0.6, 0.94, 0.96, 1.5, 1.7, 5]) {
    let s = 0; const n = 4000;
    for (let i = 0; i < n; i++) s += (spreading(-Math.PI + ((i + 0.5) * TAU) / n, r) * TAU) / n;
    near(s, 1, 1e-6, `spreading integral at ${r}`);
  }
  // The published normalisation of JONSWAP is approximate; it must stay close.
  near(16 * bandIntegral((w) => jonswap(w, 2, 1), 2, 0.3, 40, 4000), 1, 0.03, 'JONSWAP variance');
  near(normalQuantileUpper(0.00134990), 3, 1e-3, 'normal quantile');
});

test('wind sea: variance, mean level and frequency spectrum of point records', (t) => {
  const venue = openWater(200), wind = { U10: 9, dirTo: 0.4, fetch: 5000 }, sea = new Sea({ seed: 21, venue, wind, swell: null });
  const { Hs, wp } = fetchLimited(9, 5000), dt = 1 / 8, n = 2048, P = 48, uniform = rng(8);
  const at = Array.from({ length: P }, () => [uniform() * 6000 - 3000, uniform() * 6000 - 3000]);
  const z = at.map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) at.forEach(([x, y], j) => { z[j][i] = sea.elevation(x, y, i * dt); });
  let mean = 0, m2 = 0;
  for (const r of z) for (const v of r) { mean += v / (n * P); m2 += (v * v) / (n * P); }
  const H = 4 * Math.sqrt(m2 - mean * mean);
  t.diagnostic(`Hs ${H.toFixed(4)} m, target ${Hs.toFixed(4)} m, mean level ${mean.toExponential(1)} m`);
  assert.ok(Math.abs(H / Hs - 1) < 0.03, `Hs ${H} vs ${Hs}`);
  assert.ok(Math.abs(mean) < 0.01 * Hs, `mean level ${mean}`);
  const S = new Float64Array(n / 2), p = plan(n), re = new Float64Array(n), im = new Float64Array(n);
  for (const r of z) {
    for (let i = 0; i < n; i++) { const w = Math.sin((Math.PI * i) / n) ** 2 * Math.sqrt(8 / 3); re[i] = r[i] * w; im[i] = 0; }
    fftLine(p, re, im, 0);
    for (let f = 0; f < n / 2; f++) { const o = p.order[f]; S[f] += (2 * (re[o] ** 2 + im[o] ** 2)) / (n * n * P); }
  }
  const dw = TAU / (n * dt), unit = (Hs * Hs) / 16 / bandIntegral((w) => jonswap(w, wp, Hs), wp);
  for (const [a, b, tol] of [[0.8, 0.95, 0.15], [0.95, 1.1, 0.1], [1.1, 1.35, 0.1], [1.35, 1.8, 0.12], [1.8, 2.4, 0.15]]) {
    let got = 0, want = 0;
    for (let f = Math.ceil((a * wp) / dw); f * dw < b * wp; f++) { got += S[f]; want += unit * jonswap(f * dw, wp, Hs) * dw; }
    t.diagnostic(`band ${a}-${b} wp: measured / target ${(got / want).toFixed(3)}`);
    assert.ok(Math.abs(got / want - 1) < tol, `band ${a}-${b}: ${got / want}`);
  }
});

test('wind sea: no wavenumber is carried by both tiles and none is lost', () => {
  for (const id of ['lagoon', 'bay', 'reef']) {
    const s = new Sea({ seed: 1, venue: id, swell: null }).windSea;
    assert.equal(s.tiles[0].hi, s.tiles[1].lo);
    assert.ok(Math.abs(s.resolvedHs / s.Hs - 1) < 0.03, `${id}: resolved ${s.resolvedHs} of ${s.Hs}`);
    const ratio = s.tiles[0].L / s.tiles[1].L;
    for (let q = 1; q <= 3; q++) assert.ok(Math.abs(ratio * q - Math.round(ratio * q)) > 0.02, `${id}: tile ratio ${ratio}`);
  }
});

test('wind sea: as much runs to the left of the wind as to the right, up to straight upwind', (t) => {
  for (const [U10, dirTo] of [[9, 0.4], [11, -2.9]]) {
    const wind = new Sea({ seed: 5, venue: openWater(60), wind: { U10, dirTo, fetch: 4000 }, swell: null }).windSea;
    wind.tiles.forEach((T, n) => {
      // Energy of every drawn mode, the B-spline gain divided out again, by its angle from the wind.
      const e = new Float64Array(12), gain = (m) => { const p = (Math.PI * m) / N; return m ? (p / Math.sin(p)) ** 3 : 1; };
      for (let q = 0; q < T.count; q++) {
        const j = Math.floor(T.pos[q] / N), c = T.pos[q] % N, i = c > N / 2 ? c - N : c, g = gain(i) * gain(j);
        [0, 1].forEach((b) => {
          const a = Math.atan2(j, i) + T.rot + b * Math.PI - dirTo, d = Math.atan2(Math.sin(a), Math.cos(a)) / DEG;
          e[Math.floor((d + 180) / 30) % 12] += (T.amp[4 * q + 2 * b] ** 2 + T.amp[4 * q + 2 * b + 1] ** 2) / (g * g);
        });
      }
      // Sectors of 30 degrees: 0 and 11 lie on either side of straight upwind.
      const row = [0, 1, 2, 3, 4, 5].map((k) => e[k] / e[11 - k]);
      t.diagnostic(`${U10} m/s, tile ${n + 1}: left over right from upwind to downwind ${row.map((x) => x.toFixed(2)).join(' ')}`);
      row.forEach((x, k) => near(x, 1, 0.1, `tile ${n + 1}, sector ${k}`));
    });
  }
});

test('waves move at the speed of linear theory', (t) => {
  // Project the drawn surface on the strongest modes of the long tile through a
  // window, and time the phase. Uses only elevation(), not the frames.
  const d = 6, sea = new Sea({ seed: 4, venue: openWater(d), wind: { U10: 9, dirTo: 0.7, fetch: 5000 }, swell: null });
  const T = sea.windSea.tiles[0], modes = [];
  for (let n = 0; n < T.count; n++) for (const sign of [1, -1]) {
    const q = 4 * n + (sign > 0 ? 0 : 2), a = Math.hypot(T.amp[q], T.amp[q + 1]);
    const i = ((T.pos[n] % N) + N / 2) % N - N / 2, j = (Math.floor(T.pos[n] / N) + N / 2) % N - N / 2;
    const u = (sign * i * TAU) / T.L, v = (sign * j * TAU) / T.L, c = Math.cos(T.rot), s = Math.sin(T.rot);
    modes.push({ a, kx: u * c - v * s, ky: u * s + v * c });
  }
  modes.sort((a, b) => b.a - a.a);
  const n = 176, span = 2 * T.L, tau = 0.25, pick = modes.slice(0, 8), sums = [0, tau].map((time) => {
    const acc = pick.map(() => [0, 0]);
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      const x = ((c + 0.5) / n) * span, y = ((r + 0.5) / n) * span, w = Math.sin((Math.PI * x) / span) ** 2 * Math.sin((Math.PI * y) / span) ** 2;
      const z = w * sea.elevation(x, y, 3 + time);
      pick.forEach((m, i) => { const p = m.kx * x + m.ky * y; acc[i][0] += z * Math.cos(p); acc[i][1] -= z * Math.sin(p); });
    }
    return acc;
  });
  let ratio = 0;
  pick.forEach((m, i) => {
    const [a, b] = sums[0][i], [c, e] = sums[1][i], turn = -Math.atan2(a * e - b * c, a * c + b * e);
    ratio += turn / tau / Math.sqrt(G * Math.hypot(m.kx, m.ky) * Math.tanh(Math.hypot(m.kx, m.ky) * d)) / pick.length;
  });
  t.diagnostic(`measured / linear frequency ${ratio.toFixed(4)}`);
  assert.ok(Math.abs(ratio - 1) < 0.03, `frequency ratio ${ratio}`);
});

test('swell arrives in groups that travel at the group velocity', (t) => {
  const sea = new Sea({ seed: 2, venue: openWater(60), swell: { Hs: 2, Tp: 11.5, dirTo: 0, spreadDeg: 0 } }), o = {}, far = 900, dt = 0.5, n = 5000;
  const env = (x) => Float64Array.from({ length: n }, (_, i) => { sea._setSwellTime(i * dt); sea._swell(x, 0, true); return sea._H; });
  const a = env(-2000), b = env(-2000 + far), m = a.reduce((p, q) => p + q) / n;
  let best = -1, lag = 0;
  for (let l = 0; l < 400; l++) { let c = 0; for (let i = 0; i + l < n; i++) c += (a[i] - m) * (b[i + l] - m); c /= n - l; if (c > best) { best = c; lag = l; } }
  const w = TAU / 11.5, k = bisectK(w, 60), cg = groupVelocity(w, k, 60);
  t.diagnostic(`envelope ${(far / (lag * dt)).toFixed(2)} m/s, cg ${cg.toFixed(2)}, phase ${(w / k).toFixed(2)}`);
  assert.ok(Math.abs(far / (lag * dt) / cg - 1) < 0.03);
  // Sets: the envelope swings between lulls and waves well above Hs.
  assert.ok(Math.max(...a) > 1.4 * 2 && Math.min(...a) < 0.25 * 2, 'no sets');
  sea.sample(0, 0, 10, o);
  near(4 * Math.sqrt(sea.swell.parts.reduce((s, p) => s + (p.a * p.a) / 2, 0)), 2, 1e-9, 'swell Hs');
});

test('low swell shoals and refracts as linear theory says', (t) => {
  const Tp = 11.5, w = TAU / Tp, angle = 35 * DEG, sea = new Sea({ seed: 6, venue: 'reef', swell: { Hs: 0.05, Tp, dirTo: -90 * DEG + angle, spreadDeg: 0 } });
  const v = sea.venue, d0 = v.depthAt(-820), k0 = bisectK(w, d0), cgx = (k, d) => 0.5 * (w / k) * (1 + (2 * k * d) / Math.sinh(2 * k * d));
  const power = (s) => { let e = 0; const n = 6000; for (let i = 0; i < n; i++) { sea._setSwellTime(i * 0.73); sea._swell(s * sea.cs, s * sea.sn, true); e += (sea._H * sea._H) / n; } return e; };
  const offshore = power(-2000);
  for (const s of [-600, -450, -330, -260]) {
    const d = v.depthAt(s), k = bisectK(w, d), sin = (k0 * Math.sin(angle)) / k, cos = Math.sqrt(1 - sin * sin);
    const want = Math.sqrt((cgx(k0, d0) * Math.cos(angle)) / (cgx(k, d) * cos)), got = Math.sqrt(power(s) / offshore);
    t.diagnostic(`d ${d.toFixed(2)} m: H/H0 ${got.toFixed(3)}, Ks Kr ${want.toFixed(3)}, angle ${(Math.asin(sin) / DEG).toFixed(1)} deg`);
    assert.ok(Math.abs(got / want - 1) < 0.02, `depth ${d}: ${got} vs ${want}`);
    sea._swell(s * sea.cs, s * sea.sn, true);
    near(sea._dx * -sea.sn + sea._dy * sea.cs, sin, 2e-3, 'refracted direction');
  }
});

test('breaking: onset, decay, reform over the pool, second break, dry land', (t) => {
  const sea = new Sea({ seed: 6, venue: 'reef' }), v = sea.venue, T = sea.table, { nS, M, nH, swell: sw } = sea;
  const row = Math.round((2 / sw.hMax) * (nH - 1)), h = (sw.hMax * row) / (nH - 1);
  const node = (s) => { const j = Math.round(s - sea.sMin), q = ((1 + M + row) * nS + j) * 4; return { H: h * T[4 * j + 2] * T[q], Q: T[q + 1], d: v.depthAt(s) }; };
  let on = -820; while (node(on).Q === 0) on++;
  const a = node(on), limit = breakerHeight(a.d, sw.Tp, v.slope(on));
  t.diagnostic(`offshore ${h.toFixed(2)} m breaks at depth ${a.d.toFixed(2)} m with H ${a.H.toFixed(2)} m, Weggel ${limit.toFixed(2)} m`);
  assert.ok(Math.abs(a.H / limit - 1) < 0.05, 'onset height');
  for (let s = on; s < -245; s++) assert.ok(node(s + 1).H <= node(s).H * 1.0001, `broken wave grew at ${s}`);
  near(node(-242).H / node(-242).d, 0.4, 0.05, 'stable height on the shelf');
  assert.equal(node(-150).Q, 0); // reformed over the deeper pool
  let again = -100; while (node(again).Q === 0) again++;
  assert.ok(again > -60 && again < -5, `second break at ${again}`);
  assert.equal(node(0).H, 0);
  assert.ok(T.every(Number.isFinite), 'table is finite');
});

test('steep side of a wave faces the beach', () => {
  const sea = new Sea({ seed: 6, venue: 'reef', wind: { U10: 3 } });
  let front = 0, back = 0;
  for (let i = 0; i < 4000; i++) for (const s of [-420, -390]) {
    sea._setSwellTime(i * 0.31); sea._swell(s * sea.cs, s * sea.sn, true);
    const g = sea._ex * sea.cs + sea._ey * sea.sn; // slope toward the beach: negative on the front
    front = Math.max(front, -g); back = Math.max(back, g);
  }
  assert.ok(front > 2 * back, `front ${front}, back ${back}`);
  assert.ok(front > Math.tan(25 * DEG) && front < Math.tan(60 * DEG), `front slope ${front}`);
});

test('normal and velocity agree with the drawn surface', (t) => {
  const o = {}, uniform = rng(77);
  for (const id of ['lagoon', 'bay', 'reef']) {
    const sea = new Sea({ seed: 3, venue: id });
    let slope = 0, kin = 0, kinSum = 0, count = 0;
    for (const time of [0.011, 47.3111, 812.007]) for (let i = 0; i < 1500; i++) {
      const [x, y] = wet(sea, uniform, 0.05), h = 2e-5, dt = 2e-5;
      sea.sample(x, y, time, o);
      const gx = (sea.elevation(x + h, y, time) - sea.elevation(x - h, y, time)) / (2 * h);
      const gy = (sea.elevation(x, y + h, time) - sea.elevation(x, y - h, time)) / (2 * h);
      slope = Math.max(slope, Math.hypot(gx + o.n[0] / o.n[2], gy + o.n[1] / o.n[2]));
      const e = Math.abs((sea.elevation(x + o.u[0] * dt, y + o.u[1] * dt, time + dt) - o.z) / dt - o.u[2]);
      kin = Math.max(kin, e); kinSum += e; count++;
      assert.equal(sea.elevation(x, y, time), o.z);
      near(Math.hypot(...o.n), 1, 1e-12, 'unit normal');
    }
    t.diagnostic(`${id}: slope error max ${slope.toExponential(1)}, vertical velocity error mean ${(kinSum / count).toExponential(1)}, max ${kin.toExponential(1)} m/s`);
    assert.ok(slope < 5e-3 && kin < 5e-3 && kinSum / count < 1e-4);
  }
});

test('a drifting particle stays on the surface for seconds', () => {
  const sea = new Sea({ seed: 9, venue: 'reef' }), a = {}, b = {}, dt = 1 / 240;
  for (const y0 of [700, 405, 330]) {
    let x = 3, y = y0, z = sea.elevation(x, y, 40);
    for (let i = 0; i < 1200; i++) { // midpoint rule
      const t = 40 + i * dt;
      sea.sample(x, y, t, a); sea.sample(x + (a.u[0] * dt) / 2, y + (a.u[1] * dt) / 2, t + dt / 2, b);
      x += b.u[0] * dt; y += b.u[1] * dt; z += b.u[2] * dt;
    }
    near(z, sea.elevation(x, y, 45), 5e-3, `after 5 s from y ${y0}`);
  }
});

test('orbital motion: crests carry water forward, troughs back, broken water runs with the wave', () => {
  const sea = new Sea({ seed: 9, venue: openWater(12), wind: { U10: 2 }, swell: { Hs: 1, Tp: 10, dirTo: 0, spreadDeg: 0 } }), o = {};
  const w = TAU / 10, k = bisectK(w, 12);
  let zz = 0, zu = 0;
  for (let i = 0; i < 1500; i++) { sea.sample(0, 0, 5 + i / 15, o); zz += sea._eta ** 2; zu += sea._eta * o.u[0]; }
  near(zu / zz, w / Math.tanh(k * 12), 0.05, 'u = a w coth kd');
  const reef = new Sea({ seed: 6, venue: 'reef' });
  let best = {}, top = 0;
  for (let i = 0; i < 240; i++) for (let s = -430; s < -290; s++) {
    reef.sample(0, s * reef.sn, 30 + i / 2, o);
    if (o.breaking > top) { top = o.breaking; best = { ...o, u: [...o.u], waveDir: [...o.waveDir] }; }
  }
  assert.ok(top > 0.4, `breaking ${top}`);
  const along = best.u[0] * best.waveDir[0] + best.u[1] * best.waveDir[1];
  assert.ok(along > 0.5 * best.waveSpeed && along < 1.6 * best.waveSpeed, `roller ${along} vs c ${best.waveSpeed}`);
});

test('chop never folds, up to 25 m/s', (t) => {
  const uniform = rng(5);
  for (const [id, fetch] of [['bay', 5000], ['reef', 15000], ['lagoon', 1000]]) {
    const sea = new Sea({ seed: 13, venue: id, wind: { U10: 25, fetch }, swell: null });
    let low = 9;
    for (let f = 0; f < 60; f++) for (let i = 0; i < 4000; i++) {
      const [x, y] = wet(sea, uniform); sea.elevation(x, y, f * 1.37); low = Math.min(low, sea._J);
    }
    t.diagnostic(`${id}: smallest Jacobian ${low.toFixed(3)} at chop factor ${sea.windSea.chop.toFixed(2)}`);
    assert.ok(low > 0.05, `${id}: J ${low}`);
  }
});

test('crests of the chop are sharper than its troughs', () => {
  const sea = new Sea({ seed: 13, venue: openWater(200), wind: { U10: 12, dirTo: 0, fetch: 5000 }, swell: null }), h = 0.15;
  let up = 0, down = 0;
  for (let i = 0; i < 30000; i++) {
    const x = i * 0.37, y = (i % 97) * 5.1, c = sea.elevation(x + h, y, 2) - 2 * sea.elevation(x, y, 2) + sea.elevation(x - h, y, 2);
    up = Math.max(up, -c); down = Math.max(down, c);
  }
  assert.ok(up > 1.3 * down, `crest curvature ${up}, trough ${down}`);
});

test('same seed, same sea, whatever the call pattern; other seed, other sea', () => {
  const o = {}, p = {}, mk = (seed) => new Sea({ seed, venue: 'reef' }), a = mk(5), b = mk(5), c = mk(6);
  for (let i = 1; i <= 90; i++) a.advance(i / 60);     // frames built in slices
  a.sample(10, 400, 1.5, o); b.sample(10, 400, 1.5, p); // and all at once
  assert.deepEqual(o, p);
  assert.notEqual(c.elevation(10, 400, 1.5), o.z);
  for (const n of [41, 42, 900]) near(b.elevation(3, 420, n / 30 - 1e-9), b.elevation(3, 420, n / 30 + 1e-9), 1e-7, 'continuous across frames');
  const before = b.elevation(-30, 500, 0.4); b.advance(20); b.elevation(1, 1, 25);
  assert.equal(b.elevation(-30, 500, 0.4), before, 'earlier times can still be read');
});

test('next frame is ready before it is needed at 60 Hz', () => {
  const sea = new Sea({ seed: 5, venue: 'bay' }), ws = sea.windSea;
  let late = 0;
  const slice = ws._slice; let perCall = 0;
  ws._slice = function (...q) { perCall++; return slice.apply(this, q); };
  for (let i = 1; i < 240; i++) { perCall = 0; sea.advance(i / 60); if (i > 2 && perCall > 4) late++; }
  assert.equal(late, 0);
});

test('odd conditions give finite water: swell on a dry bar, oblique swell, land, far away', () => {
  const o = {}, uniform = rng(2);
  const cases = [['lagoon', { Hs: 1.5, Tp: 9, dirTo: 80 * DEG, spreadDeg: 8 }], ['bay', { Hs: 1, Tp: 7, dirTo: 175 * DEG, spreadDeg: 15 }], ['reef', { Hs: 4, Tp: 16, dirTo: -90 * DEG, spreadDeg: 5 }]];
  for (const [id, swell] of cases) {
    const sea = new Sea({ seed: 1, venue: id, swell });
    for (let i = 0; i < 6000; i++) {
      const s = -900 + 1900 * uniform(), r = 1e4 * (uniform() - 0.5), x = s * sea.cs - r * sea.sn, y = s * sea.sn + r * sea.cs;
      sea.sample(x, y, 3 + i * 0.001, o);
      for (const v of [o.z, ...o.n, ...o.u, o.depth, o.foam, o.breaking, o.front, o.jacobian]) assert.ok(Number.isFinite(v), `${id} s ${s}: ${JSON.stringify(o)}`);
      if (o.depth <= 0) { assert.equal(o.z, 0); assert.equal(o.breaking, 0); }
      assert.ok(o.foam >= 0 && o.foam <= 1 && o.breaking >= 0 && o.breaking <= 1);
      if (o.depth > 0.3) assert.ok(o.z > -o.depth, `${id}: surface below the bottom at s ${s}, depth ${o.depth}, z ${o.z}`);
    }
  }
  for (const U10 of [0, 1, 3]) {
    const calm = new Sea({ seed: 1, venue: 'bay', wind: { U10 } });
    calm.sample(5, -400, 2, o);
    assert.ok([o.z, ...o.n, ...o.u, o.foam].every(Number.isFinite) && Math.abs(o.z) < 0.1 && o.foam === 0, `wind ${U10}: ${JSON.stringify(o)}`);
  }
  // A basin deeper than the offshore boundary, met at a grazing angle.
  const pit = makeVenue({ id: 'pit', shoreDir: 0, waveDepth: 5, fetch: 1000, defaultWind: { U10: 5, dirTo: 0 }, defaultSwell: null, knots: [[-200, 4], [-100, 30], [0, 0]] });
  const deep = new Sea({ seed: 1, venue: pit, wind: { fetch: undefined }, swell: { Hs: 1, dirTo: 1.4 } });
  assert.ok(deep.table.every(Number.isFinite) && deep.wind.fetch === 1000 && deep.swell.Tp === 9);
  // The bar shelters the lagoon from swell.
  const sea = new Sea({ seed: 1, venue: 'lagoon', swell: cases[0][1] });
  sea.sample(0, 300, 5, o); assert.equal(o.waveHeight, 0);
});

test('venues: safe spawn, room to sail, monotone knots', () => {
  for (const v of Object.values(venues)) {
    const { spawn, extent: e, defaultWind: w } = v, heading = w.dirTo + Math.PI + spawn.side * spawn.twa;
    assert.ok(v.contains(spawn.x, spawn.y, 50));
    for (let d = 0; d <= 250; d += 5) {
      const x = spawn.x + d * Math.cos(heading), y = spawn.y + d * Math.sin(heading);
      assert.ok(v.contains(x, y), `${v.id}: leaves the extent after ${d} m`);
      assert.ok(v.depth(x, y) > 1, `${v.id}: depth ${v.depth(x, y)} after ${d} m`);
    }
    assert.ok(e.x1 - e.x0 >= 2000 && e.y1 - e.y0 >= 800);
    const h = 1e-3, s = (v.s0Range[0] + v.s0Range[1]) / 2 + 0.3;
    near(v.slope(s), -(v.depthAt(s + h) - v.depthAt(s - h)) / (2 * h), 1e-5, `${v.id} slope`);
  }
  const sea = new Sea({ seed: 1, venue: 'reef' }), sp = venues.reef.spawn, o = {};
  for (let i = 0; i < 300; i++) { sea.sample(sp.x, sp.y, i * 0.4, o); assert.equal(o.breakIntensity, 0); }
  // Lagoon depth is 1 to 3 m over the sailing area and the bar gives a lee.
  for (let s = 25; s < 800; s += 5) assert.ok(venues.lagoon.depthAt(s) > 1 && venues.lagoon.depthAt(s) < 3);
  assert.ok(venues.lagoon.fetchAt(40, 60 * DEG) < 60);
  near(venues.lagoon.fetchAt(860, 60 * DEG), 990, 15, 'far shore fetch');
  assert.throws(() => makeVenue({}));
});

test('still water has the same interface', () => {
  const o = {}, p = {}, f = new FlatSea({ depth: 3 }), s = new Sea({ seed: 1, venue: 'bay' });
  f.advance(1); f.sample(1, 2, 1, o); s.sample(1, -300, 0, p);
  assert.equal(f.elevation(1, 2, 1), 0); assert.equal(o.depth, 3); assert.deepEqual(o.n, [0, 0, 1]);
  assert.deepEqual(Object.keys(p).filter((k) => !(k in o)), []);
});

test('shader text uses no driver trigonometry and no filtered lookups', () => {
  for (const src of [SEA_GLSL, WIND_GLSL]) {
    const code = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/\b(sin|cos|tan|atan|exp|pow|texture)\s*\(/.test(code), 'unexpected builtin');
    assert.ok(!/uniform\s+sampler2D/.test(code), 'samplers need an explicit highp');
  }
});

test('cost per 1/60 s: one advance and 300 samples', (t) => {
  const sea = new Sea({ seed: 3, venue: 'reef' }), o = {}, ms = [];
  for (let f = 1; f <= 1500; f++) {
    const time = f / 60, t0 = performance.now();
    sea.advance(time);
    for (let j = 0; j < 4; j++) for (let i = 0; i < 75; i++) sea.sample(f * 0.1 + i * 0.03, 400 + (i % 5) * 0.12, time - (3 - j) / 240, o);
    if (f > 300) ms.push(performance.now() - t0);
  }
  ms.sort((a, b) => a - b);
  t.diagnostic(`median ${ms[ms.length >> 1].toFixed(2)} ms, 95th percentile ${ms[(ms.length * 0.95) | 0].toFixed(2)} ms`);
  assert.ok(ms[ms.length >> 1] < 1.5, `median ${ms[ms.length >> 1]} ms`);
});
