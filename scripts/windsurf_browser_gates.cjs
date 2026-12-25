#!/usr/bin/env node
/* Browser gates of docs/windsurf/PROTOCOL.md: W7, N1, N2, on the real page and renderer.
 *
 *   node scripts/windsurf_browser_gates.cjs [--only N1,N2] [--out file.json] [--blind]
 *
 * Written before any result was seen; choices the protocol leaves open:
 *  - "Height drawn at mesh vertices" is what the ocean program itself puts out, taken by transform feedback from
 *    the very draw call of the frame: foam lift and distance fading included. Only the drop of the earth's
 *    curvature, which is viewing geometry, is taken back. Land (depth <= 0) is left out, for no water is there.
 *  - N1 counts every vertex the mesh draws, near and far, in all venues; the pass is judged on the worst case. The
 *    same numbers by distance from the camera are reported beside it, not judged.
 *  - N2 counts points spread over the drawn triangles that have a corner within 8 m of the middle of the board.
 *  - W7 is the mean of foamCoverage() over 6 looks 5 s apart in the deep part of the bay, wind 10 m/s, no swell,
 *    after 20 s of drawn history. foamCoverage() is the builder's own read-back of the drawn pattern, and the
 *    whitecap law was among his calibration data, so W7 tests the drawing, not a prediction of the sea.
 *  - Control: the near ring compared with the sea 0.1 s later. It must be far worse, or the check sees nothing.
 * --blind prints only whether each gate could be evaluated, never a value.
 */
'use strict';
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const { serve, open, ARGS } = require('./windsurf_page.cjs');
const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
const blind = process.argv.includes('--blind'), only = (arg('--only') ?? 'W7,N1,N2').split(','), out = arg('--out');

/** In the page: remember the ocean program, and copy its vertices out of the next draw when asked. */
const tap = () => {
  const G = WebGL2RenderingContext.prototype, link = G.linkProgram, draw = G.drawElementsInstanced; let ocean = null;
  G.linkProgram = function (p) {
    if (this.getAttachedShaders(p).some((s) => /\baPatch\b/.test(this.getShaderSource(s)))) { ocean = p; this.transformFeedbackVaryings(p, ['vRel', 'vDepth'], this.INTERLEAVED_ATTRIBS); }
    return link.call(this, p);
  };
  G.drawElementsInstanced = function (mode, count, type, off, n) {
    if (window.__grab && this.getParameter(this.CURRENT_PROGRAM) === ocean) {
      // Indexed draws are not allowed during transform feedback, so the grid points go through one by one and the
      // triangles are put together again with the mesh's own index list.
      window.__grab = false; while (this.getError()); const idx = new Uint16Array(count); this.getBufferSubData(this.ELEMENT_ARRAY_BUFFER, 0, idx);
      const F = 7, V = idx.reduce((a, b) => Math.max(a, b), 0) + 1, size = V * n * F, b = this.createBuffer();
      this.bindBuffer(this.TRANSFORM_FEEDBACK_BUFFER, b); this.bufferData(this.TRANSFORM_FEEDBACK_BUFFER, size * 4, this.STREAM_READ); this.bindBufferBase(this.TRANSFORM_FEEDBACK_BUFFER, 0, b);
      this.enable(this.RASTERIZER_DISCARD); this.beginTransformFeedback(this.POINTS); this.drawArraysInstanced(this.POINTS, 0, V, n); this.endTransformFeedback(); this.disable(this.RASTERIZER_DISCARD);
      const o = new Float32Array(size); this.getBufferSubData(this.TRANSFORM_FEEDBACK_BUFFER, 0, o); this.bindBufferBase(this.TRANSFORM_FEEDBACK_BUFFER, 0, null); this.deleteBuffer(b);
      const error = this.getError(); if (error || off || type !== this.UNSIGNED_SHORT) throw new Error('mesh capture failed: GL error ' + error);
      window.__mesh = { o, F, V, n, idx };
    }
    return draw.call(this, mode, count, type, off, n);
  };
};
const start = (page, settings, at) => page.evaluate(({ settings, at }) => {
  const app = window.windsurf; Object.assign(app.settings, { quality: 'high', sound: false, balance: false, mode: 'free', camera: 'chase' }, settings);
  app.rig.mode = 'chase'; app.applyPrefs(); app.applyQuality(); app.build({ at }); app.show('play');
}, { settings, at });

async function heights(browser, url) {
  // Spawn points of the three venues and the break of the reef, at three moments each.
  const { page, errors } = await open(browser, url, { width: 320, height: 180, init: [tap] }), cases = [];
  for (const [venue, name, at] of [['lagoon', 'spawn', null], ['bay', 'spawn', null], ['reef', 'spawn', null], ['reef', 'surf', { x: 120, y: 330 }]]) {
    await start(page, { venue }, at);
    for (const wait of [30, 90, 150]) cases.push({ venue, name, ...(await page.evaluate((frames) => {
      const app = window.windsurf; app.draw = Object.getPrototypeOf(app).draw;
      const held = app.draw; app.draw = () => {}; for (let i = 0; i < frames - 1; i++) window.__tick(1000 / 60); app.draw = held;
      if (app.screen !== 'play') return { stopped: app.screen };
      window.__mesh = null; window.__grab = true; window.__tick(1000 / 60); app.dirty = true; if (!window.__mesh) window.__tick(1000 / 60);
      const { o, F, V, n, idx } = window.__mesh, f = app.renderer.frame, sea = app.world.sea, c = f.camPos, t = f.time, b = app.world.craft.pose.board.p, h = app.world.craft.info.heading;
      const X = b[0] + 1.1 * Math.cos(h), Y = b[1] + 1.1 * Math.sin(h), rings = [30, 100, 300, 1000, Infinity], R = rings.map(() => [0, 0, 0]), all = [0, 0, 0], cell = [0, 0, 0], surf = [0, 0, 0], late = [0, 0, 0], sample = { n: [0, 0, 0], u: [0, 0, 0] };
      const add = (s, e) => { s[0] += e * e; s[1]++; s[2] = Math.max(s[2], Math.abs(e)); }, z = (k) => o[k + 2] + c[2] + (o[k] ** 2 + o[k + 1] ** 2) / 14.8e6;
      const close = (q) => Math.hypot(c[0] + o[q] - X, c[1] + o[q + 1] - Y) < 8;
      for (let q = 0; q < o.length; q += F) {
        if (o[q + 3] <= 0) continue; const x = c[0] + o[q], y = c[1] + o[q + 1], e = z(q) - sea.elevation(x, y, t), r = Math.hypot(o[q], o[q + 1]);
        add(all, e); add(R[rings.findIndex((m) => r <= m)], e); if (r < 300 && sea.sample(x, y, t, sample).breaking > 0.03) add(surf, e); if (r < 100) add(late, z(q) - sea.elevation(x, y, t + 0.1));
      }
      for (let p = 0; p < n; p++) for (let k = 0; k < idx.length; k += 3) {
        const v = [0, 1, 2].map((i) => (p * V + idx[k + i]) * F);
        if (v.some(close) && v.every((q) => o[q + 3] > 0)) for (const [a, b2] of [[1 / 3, 1 / 3], [0.6, 0.2], [0.2, 0.6], [0.2, 0.2], [0.5, 0.5], [0.5, 0], [0, 0.5]]) {
          const w = [a, b2, 1 - a - b2], m = (i) => w[0] * o[v[0] + i] + w[1] * o[v[1] + i] + w[2] * o[v[2] + i], Z = w[0] * z(v[0]) + w[1] * z(v[1]) + w[2] * z(v[2]);
          add(cell, Z - sea.elevation(c[0] + m(0), c[1] + m(1), t));
        }
      }
      if (!all[1] || !cell[1]) throw new Error(`nothing to compare: ${all[1]} vertices, ${cell[1]} points near the board`);
      const s = (a) => ({ rms: Math.sqrt(a[0] / a[1]), max: a[2], n: a[1] });
      return { t, control: s(late), all: s(all), cells: s(cell), surf: surf[1] ? s(surf) : null, byDistance: Object.fromEntries(rings.map((r, i) => [r === Infinity ? 'beyond' : 'to ' + r, R[i][1] ? s(R[i]) : null])) };
    }, wait)) });
  }
  await page.close(); if (errors.length) throw new Error(errors.slice(0, 3).join(' | '));
  if (cases.some((c) => c.stopped)) throw new Error('a run ended early: ' + JSON.stringify(cases.filter((c) => c.stopped)));
  const top = (k, f) => Math.max(...cases.map((c) => c[k][f]));
  return {
    N1: { pass: top('all', 'rms') < 0.005 && top('all', 'max') < 0.030, value: { rms: top('all', 'rms'), max: top('all', 'max') }, unit: 'm', cases },
    N2: { pass: top('cells', 'rms') < 0.015, value: top('cells', 'rms'), unit: 'm', points: cases.map((c) => c.cells.n) },
  };
}
async function whitecaps(browser, url) {
  const { page, errors } = await open(browser, url, { width: 320, height: 180 }), looks = [];
  await start(page, { venue: 'bay', windKn: 10 / 0.5144444 }, null);
  for (let i = 0; i < 6; i++) looks.push(await page.evaluate((s) => { for (let k = 0; k < s * 10; k++) window.__tick(100); return window.windsurf.screen === 'play' ? window.windsurf.renderer.foamCoverage() : NaN; }, i ? 5 : 20));
  await page.close(); if (errors.length) throw new Error(errors.slice(0, 3).join(' | '));
  const x = (100 * looks.reduce((a, b) => a + b)) / looks.length; return { W7: { pass: x >= 0.27 && x <= 2.4, value: x, unit: '% of the area', looks: looks.map((v) => 100 * v) } };
}
(async () => {
  const server = await serve(path.join(__dirname, '..', 'game')), browser = await chromium.launch({ args: ARGS }), results = {};
  const run = async (ids, f) => { if (!ids.some((i) => only.includes(i))) return; const t = Date.now(); let r; try { r = await f(browser, server.url); } catch (e) { r = Object.fromEntries(ids.map((i) => [i, { pass: null, error: String(e?.stack ?? e).slice(0, 1200) }])); } for (const i of ids) if (only.includes(i)) results[i] = { ...r[i], seconds: (Date.now() - t) / 1000 }; };
  await Promise.all([run(['N1', 'N2'], heights), run(['W7'], whitecaps)]);
  await browser.close(); server.close();
  const holes = (v, at = '') => (typeof v === 'number' ? (Number.isFinite(v) ? [] : [at]) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => holes(x, `${at}.${k}`)) : []);
  for (const [i, r] of Object.entries(results)) console.log(blind ? `${i} ${r.pass === null ? 'ERROR ' + r.error : 'evaluated'} ${holes(r).slice(0, 6).join(' ')} (${r.seconds.toFixed(0)} s)` : `${i} ${r.pass === null ? 'ERROR' : r.pass ? 'pass ' : 'FAIL '} ${JSON.stringify(r.value ?? r.error)} (${r.seconds.toFixed(0)} s)`);
  if (out && !blind) { if (out.includes('first-run') && fs.existsSync(out)) throw new Error('the first run is never overwritten'); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify({ schema: 'tide-forge/windsurf-gates/1', results }, (k, v) => (typeof v === 'number' ? Number(v.toPrecision(4)) : v), 1)); }
})().catch((e) => { console.error(e); process.exit(1); });
