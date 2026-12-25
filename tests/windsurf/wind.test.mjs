import test from 'node:test';
import assert from 'node:assert/strict';
import { TAU } from '../../game/sim/math.js';
import { plan, fftLine } from '../../game/sim/fft.js';
import { Wind, froya, froyaVariance } from '../../game/sim/wind.js';

/** One-sided periodogram with a Hann window. */
function periodogram(x, dt, S) {
  const n = x.length, p = plan(n), re = new Float64Array(n), im = new Float64Array(n), mean = x.reduce((a, b) => a + b) / n;
  for (let i = 0; i < n; i++) re[i] = (x[i] - mean) * Math.sin((Math.PI * i) / n) ** 2;
  fftLine(p, re, im, 0);
  for (let f = 1; f < n / 2; f++) { const o = p.order[f]; S[f] += (2 * dt * (re[o] ** 2 + im[o] ** 2)) / (0.375 * n); }
}
const downwind = (w, o) => o[0] * w.cx + o[1] * w.cy;

test('steady wind follows the 1/7 power law and its direction', () => {
  const o = [0, 0, 0], w = new Wind({ seed: 1, U10: 10, dirTo: 2, gustiness: 0 });
  for (const z of [0.5, 2, 5, 10, 20]) {
    w.at(3, 4, z, 5, o);
    assert.ok(Math.abs(o[0] - 10 * (z / 10) ** (1 / 7) * Math.cos(2)) < 1e-12 && Math.abs(o[1] - 10 * (z / 10) ** (1 / 7) * Math.sin(2)) < 1e-12);
    assert.equal(o[2], 0);
  }
  assert.equal(w.gust(100, 7, 3), 1);
  w.at(0, 0, -1, 0, o); assert.ok(Number.isFinite(o[0]), 'below still water');
  new Wind({ seed: 1, U10: 0 }).at(1, 2, 3, 4, o); assert.ok(o.every((v) => Math.abs(v) < 1e-12), 'calm');
});

test('a fixed anemometer measures the published spectrum', (t) => {
  const dt = 0.4, n = 8192, K = 24, o = [0, 0, 0];
  for (const [U10, z] of [[9, 10], [9, 3], [15, 10]]) {
    const w = new Wind({ seed: 7, U10, dirTo: -1.1 }), S = new Float64Array(n / 2), x = new Float64Array(n);
    let mean = 0, cross = 0;
    for (let k = 0; k < K; k++) {
      for (let i = 0; i < n; i++) { w.at(k * 3511, k * -7333, z, i * dt, o); x[i] = downwind(w, o); mean += x[i] / (n * K); cross += (o[1] * w.cx - o[0] * w.cy) / (n * K); }
      periodogram(x, dt, S);
    }
    const target = U10 * (z / 10) ** (1 / 7), se = Math.sqrt(froyaVariance(U10, z, 1 / 2400, 1) / K);
    assert.ok(Math.abs(mean - target) < 3 * se * 0.4 && Math.abs(cross) < 0.2, `mean ${mean} vs ${target}, cross ${cross}`);
    const row = [];
    for (let f = 1 / 600; f < 0.7; f *= 2) {
      let got = 0, want = 0, bins = 0;
      for (let i = Math.ceil(f * n * dt); i < 2 * f * n * dt; i++) { got += S[i] / K; want += froya(i / (n * dt), U10, z); bins++; }
      const r = got / want, tol = Math.max(0.12, 4 / Math.sqrt((bins * K) / 1.5)); // 4 standard errors, Hann correlation included
      row.push(`${f.toFixed(4)}:${r.toFixed(2)}`);
      assert.ok(Math.abs(r - 1) < tol, `U ${U10} z ${z} f ${f}: ratio ${r}, tolerance ${tol}`);
    }
    t.diagnostic(`U10 ${U10} z ${z} measured/published by octave ${row.join(' ')}`);
  }
});

test('gusts travel downwind at the mean speed and exist on the water too', () => {
  const w = new Wind({ seed: 3, U10: 11, dirTo: 0.6 }), o = [0, 0, 0];
  for (let i = 0; i < 200; i++) {
    const x = i * 13.7, y = i * -5.1, t = i * 0.9, dt = 7.3;
    assert.ok(Math.abs(w.gust(x, y, t) - w.gust(x + 11 * dt * w.cx, y + 11 * dt * w.cy, t + dt)) < 1e-9, 'frozen pattern');
    w.at(x, y, 10, t, o);
    assert.ok(Math.abs(downwind(w, o) / 11 - w.gust(x, y, t)) < 1e-9, 'sail and water read one field');
  }
});

test('a sailor meets gusts at the Doppler-shifted rate', () => {
  // Sailing upwind at half the wind speed crosses the pattern 1.5 times faster.
  const w = new Wind({ seed: 3, U10: 10, dirTo: 0 }), n = 6000, dt = 0.2, still = [], moving = [];
  const crossings = (v) => { let c = 0; for (let i = 1; i < v.length; i++) c += (v[i - 1] - 1) * (v[i] - 1) < 0; return c; };
  for (let k = 0; k < 6; k++) for (let i = 0; i < n; i++) { still.push(w.gust(0, k * 900, i * dt)); moving.push(w.gust(-5 * i * dt, k * 900, i * dt)); }
  const r = crossings(moving) / crossings(still);
  assert.ok(r > 1.35 && r < 1.65, `crossing ratio ${r}`);
});

test('gusts have width: coherence across the wind falls with separation and frequency', (t) => {
  // Design: exp(-8 f dy / U), a Lorentzian in the crosswind wavenumber, cut where
  // the band's lattice ends. The cut makes gusts smoother than the plain formula.
  const w = new Wind({ seed: 12, U10: 9, dirTo: 0 }), n = 512, dt = 0.5, K = 160, p = plan(n), rows = [];
  const design = (f, dy) => {
    const B = w.bands.find((b) => f >= b.f0 && f < b.f1), k1 = (TAU * f) / 9, c = (8 * f) / 9;
    const edge = Math.sqrt((TAU / (3 * B.dx)) ** 2 - k1 * k1), m = 20000;
    let a = 0, s = 0;
    for (let i = 0; i < m; i++) { const k = (edge * (i + 0.5)) / m, q = 1 / (c * c + k * k); a += q; s += q * Math.cos(k * dy); }
    return s / a;
  };
  for (const [f0, dy] of [[0.05, 5], [0.05, 20], [0.05, 50], [0.2, 2], [0.2, 10]]) {
    let xy = 0, yx = 0, xx = 0, yy = 0;
    for (let k = 0; k < K; k++) {
      const re = new Float64Array(n), im = new Float64Array(n);
      for (let i = 0; i < n; i++) { const h = Math.sin((Math.PI * i) / n) ** 2; re[i] = h * (w.gust(0, k * 977, i * dt + k * 300) - 1); im[i] = h * (w.gust(0, k * 977 + dy, i * dt + k * 300) - 1); }
      fftLine(p, re, im, 0); // two real records in one transform
      for (let b = Math.round(f0 * n * dt) - 2; b <= Math.round(f0 * n * dt) + 2; b++) {
        const a = p.order[b], c = p.order[n - b], ar = (re[a] + re[c]) / 2, ai = (im[a] - im[c]) / 2, br = (im[a] + im[c]) / 2, bi = (re[c] - re[a]) / 2;
        xx += ar * ar + ai * ai; yy += br * br + bi * bi; xy += ar * br + ai * bi; yx += ai * br - ar * bi;
      }
    }
    const coh = Math.hypot(xy, yx) / Math.sqrt(xx * yy), want = Math.abs(design(f0, dy)), plain = Math.exp((-8 * f0 * dy) / 9);
    rows.push(`f ${f0} dy ${dy}: ${coh.toFixed(2)} (design ${want.toFixed(2)}, uncut ${plain.toFixed(2)})`);
    assert.ok(Math.abs(coh - want) < 0.12, rows.at(-1));
  }
  t.diagnostic(rows.join(', '));
});

test('no visible repeat within an hour', (t) => {
  // Remove the slowest band, which has too few cycles per hour to judge, and look
  // for any lag at which the gust record resembles itself.
  for (const U10 of [6, 9, 15]) {
    const w = new Wind({ seed: 5, U10, dirTo: 0.3 }), n = 8192, dt = 0.5, m = 7200, re = new Float64Array(2 * n), im = new Float64Array(2 * n), p = plan(2 * n);
    for (let i = 0; i < m; i++) re[i] = w.gust(40, 7, i * dt) - 1;
    fftLine(p, re, im, 0);
    const a = new Float64Array(2 * n), b = new Float64Array(2 * n);
    for (let f = 0; f < 2 * n; f++) { const k = Math.min(f, 2 * n - f) / (2 * n * dt), o = p.order[f]; if (k > w.bands[1].f0) a[f] = re[o] ** 2 + im[o] ** 2; }
    fftLine(p, a, b, 0);
    let worst = 0, lag = 0;
    for (let l = 120; l < m * 0.8; l++) { const r = Math.abs(a[p.order[l]] / a[p.order[0]]) * (m / (m - l)); if (r > worst) { worst = r; lag = l * dt; } }
    t.diagnostic(`U10 ${U10}: largest autocorrelation beyond 60 s is ${worst.toFixed(2)} at ${lag} s`);
    assert.ok(worst < 0.4, `resembles itself after ${lag} s: ${worst}`);
  }
});

test('pulse is uniform, smooth and exact', () => {
  const w = new Wind({ seed: 1, U10: 8, dirTo: 0, gustiness: 0 }), o = [0, 0, 0];
  w.addPulse({ t0: 10, rise: 2, hold: 5, factor: 1.6 });
  const at = (t) => w.at(0, 0, 10, t, o)[0] / 8;
  assert.equal(at(9.9), 1); assert.ok(Math.abs(at(11) - 1.3) < 1e-12); assert.ok(Math.abs(at(14) - 1.6) < 1e-12);
  assert.ok(Math.abs(at(17) - 1.6) < 1e-12); assert.equal(at(19.01), 1); assert.equal(w.gust(500, 500, 14), at(14));
  for (let t = 9; t < 20; t += 0.01) assert.ok(Math.abs(at(t + 0.01) - at(t)) < 0.01);
});

test('seed decides the field; gustiness scales it; extremes stay positive', () => {
  const a = new Wind({ seed: 5 }), b = new Wind({ seed: 5 }), c = new Wind({ seed: 6 }), half = new Wind({ seed: 5, gustiness: 0.5 });
  assert.deepEqual(a.data, b.data); assert.notDeepEqual(a.data, c.data);
  assert.ok(Math.abs((half.gust(5, 6, 7) - 1) * 2 - (a.gust(5, 6, 7) - 1)) < 1e-12);
  const wild = new Wind({ seed: 5, gustiness: 4 });
  let low = 9; for (let i = 0; i < 50000; i++) low = Math.min(low, wild.gust(i * 7.7, i * 3.3, i));
  assert.ok(low >= 0.05);
});

test('renderer state reproduces the simulation field at any origin', () => {
  const w = new Wind({ seed: 5, U10: 12, dirTo: 1 }), g = w.gpu, N = g.N;
  for (let i = 0; i < 300; i++) {
    const ox = (i - 150) * 33.3, oy = i * 17.1, qx = i * 0.7 - 100, qy = 50 - i * 0.3, t = i * 11.7, s = g.state(t, ox, oy);
    let sum = 0;
    for (let b = 0; b < 4; b++) {
      const c = s.axes[2 * b], n = s.axes[2 * b + 1], u = qx * c + qy * n + s.origin[2 * b], v = qy * c - qx * n + s.origin[2 * b + 1];
      const iu = Math.floor(u + 0.5), iv = Math.floor(v + 0.5), p = u - iu, q = v - iv;
      const W = (a) => [0.5 * (0.5 - a) ** 2, 0.75 - a * a, 0.5 * (0.5 + a) ** 2], X = W(p), Y = W(q);
      for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) sum += X[k] * Y[j] * g.data[((((iv + j - 1) % N) + N) % N * N + (((iu + k - 1) % N) + N) % N) * 4 + b];
    }
    assert.ok(Math.abs(1 + sum - w.gust(ox + qx, oy + qy, t)) < 1e-9);
  }
});
