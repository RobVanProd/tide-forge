// Browser check of the drawn sea, run by hand: node tests/windsurf/render.cjs [--shots dir] [--json out.json]
//
// Tries to break the renderer: every place and time of day must give finite, GL-error-free pictures that are
// neither black nor burnt out; the sea mesh must have no holes; changes of the mesh must not show; the drawn
// whitecap area is held against the published law; the same moment must give the same picture; and all of it
// has to survive a lost context and a driver without full-float targets. Exits 1 above the limits.
// Needs Playwright. A software rasteriser takes about four minutes; frame times are not checked.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '../..'), arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1]; };
const LIMIT = {
  burnt: 0.12,            // share of pixels at the white end, sun in the picture or not
  dark: 0.02, mean: [0.2, 0.75], // share of black pixels; mean of the picture, 0..1
  holes: 0,               // pixels below the horizon without water
  pop: 1.5,               // change of the picture where the mesh changes over that of an equal step where it does not
  cover: [0.6, 1.6],      // drawn whitecap area over the published law; a single window of the sea scatters by a third
};

const page = `<!DOCTYPE html><title>render check</title><canvas id="c"></canvas><script type="module">
import { Renderer } from '/game/render/renderer.js';
import { Sea } from '/game/sim/sea.js';
import { Wind } from '/game/sim/wind.js';
import { venues } from '/game/sim/venue.js';
import { KNOT } from '/game/sim/math.js';
if (location.hash === '#half') { const get = WebGL2RenderingContext.prototype.getExtension; WebGL2RenderingContext.prototype.getExtension = function (n) { return n === 'EXT_color_buffer_float' ? null : get.call(this, n); }; }
if (location.hash === '#bytes') { const get = WebGL2RenderingContext.prototype.getExtension; WebGL2RenderingContext.prototype.getExtension = function (n) { return /color_buffer/.test(n) ? null : get.call(this, n); }; }
const canvas = document.getElementById('c'); let r, world, calls = 0;
const makeWorld = ({ venue, kn = 20, time = 'afternoon', t = 60, seed = 7 }) => {
  const v = venues[venue], U10 = kn * KNOT, w = { sea: new Sea({ seed, venue, wind: { U10 } }), wind: new Wind({ seed, U10, dirTo: v.defaultWind.dirTo }), t, timeOfDay: time };
  w.sea.advance(t); return w;
};
window.api = {
  async start(quality) {
    r = await Renderer.create(canvas, { quality, base: '/game/' }); r.resize(320, 180, 1); window.r = r;
    const p = WebGL2RenderingContext.prototype;
    for (const n of ['drawArrays', 'drawElements', 'drawElementsInstanced', 'drawArraysInstanced']) { const f = p[n]; r.gl[n] = function (...a) { calls++; return f.apply(this, a); }; }
    return { half: r.caps.half, full: r.caps.full, samples: r.stats.samples };
  },
  world(o) { world = makeWorld(o); r.setWorld(world); },
  quality(q) { r.setQuality(q); },
  size(w, h) { r.resize(w, h, 1); },
  run(camera, n, dt) { for (let i = 0; i < n; i++) { world.t += dt; world.sea.advance(world.t); r.render(camera, dt); } },
  draw(camera) { calls = 0; r.render(camera, 0); return { error: r.gl.getError(), calls, patches: r.stats.patches, triangles: r.stats.waterTriangles, exposure: r.frame.light.exposure }; },
  picture() { const c = document.createElement('canvas'); c.width = r.width; c.height = r.height; const x = c.getContext('2d'); x.drawImage(canvas, 0, 0); return x.getImageData(0, 0, c.width, c.height).data; },
  look(camera) {
    const info = api.draw(camera), d = api.picture(); let burnt = 0, dark = 0, sum = 0; const n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) { const lo = Math.min(d[i], d[i + 1], d[i + 2]), hi = Math.max(d[i], d[i + 1], d[i + 2]); if (lo >= 250) burnt++; if (hi <= 6) dark++; sum += d[i] + d[i + 1] + d[i + 2]; }
    const { gl, targets: T } = r, f = new Float32Array(4 * r.width * r.height); let bad = 0, wild = 0;
    gl.bindFramebuffer(gl.FRAMEBUFFER, T.sceneFb ?? T.mainFb); gl.readPixels(0, 0, r.width, r.height, gl.RGBA, gl.FLOAT, f); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (let i = 0; i < f.length; i += 4) { const a = f[i], b = f[i + 1], c = f[i + 2], hi = Math.max(a, b, c); if (!Number.isFinite(a + b + c) || Math.min(a, b, c) < 0) bad++; else if (hi > 20 && hi > 12 * Math.min(a, b, c)) wild++; }
    return { ...info, error: info.error || gl.getError(), burnt: burnt / n, dark: dark / n, mean: sum / n / 765, bad, wild };
  },
  /** Everything behind the sea is painted with alpha -7; no such pixel may be left where water should be. */
  holes(camera, rows, drop = false) {
    const select = r.ocean._select; if (drop) r.ocean._select = function (f) { select.call(this, f); let n = 0; for (let i = 0; i < this.count; i++) if (i % 10) { this.patches.copyWithin(3 * n, 3 * i, 3 * i + 3); n++; } this.count = n; };
    const gl = r.gl, draw = r.sky.draw; r.sky.draw = () => { gl.clearColor(0, 0, 0, -7); gl.clear(gl.COLOR_BUFFER_BIT); };
    try { r.render(camera, 0); } finally { r.sky.draw = draw; r.ocean._select = select; }
    const T = r.targets, f = new Float32Array(4 * r.width * rows); gl.bindFramebuffer(gl.FRAMEBUFFER, T.sceneFb ?? T.mainFb); gl.readPixels(0, 0, r.width, rows, gl.RGBA, gl.FLOAT, f); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    let n = 0; for (let i = 3; i < f.length; i += 4) if (f[i] < 0.99) n++; return n;
  },
  /** Finds camera positions where the set of mesh patches changes, and compares the picture 1 mm before and after
   *  with a 1 mm step that changes nothing. Control, snap: a huge uMorph holds every vertex at the end of its morph, so levels
   *  switch abruptly. (Moving the start of the morph to its end is no control: vertices then snap before the patch changes.) */
  pops(camera, dir, wanted, snap = false) {
    const gl = r.gl, set = gl.uniform1f; if (snap) gl.uniform1f = function (l, v) { return set.call(this, l, l === r.ocean.prog.u.uMorph ? 1e6 : v); };
    const at = (d) => ({ ...camera, pos: camera.pos.map((v, i) => v + d * dir[i]), target: camera.target.map((v, i) => v + d * dir[i]) });
    const key = (d) => { const o = r.ocean, c = at(d); r._camera(c, 0); o._select(r.frame); let h = 0; for (let i = 0; i < o.count; i++) { const [x, y, l] = [0, 1].map((k) => o.patches[3 * i + k] + o.base[k]).concat(o.patches[3 * i + 2]); h = (h + Math.imul(Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(l + 1, 83492791), 2654435761)) | 0; } return h; };
    const T = r.targets, read = (d) => { r.render(at(d), 0); const f = new Float32Array(4 * r.width * r.height); gl.bindFramebuffer(gl.FRAMEBUFFER, T.sceneFb ?? T.mainFb); gl.readPixels(0, 0, r.width, r.height, gl.RGBA, gl.FLOAT, f); gl.bindFramebuffer(gl.FRAMEBUFFER, null); return f; };
    const jump = (d) => { const a = read(d - 5e-4), b = read(d + 5e-4); let s = 0; for (let i = 0; i < a.length; i++) if (i % 4 < 3) s += Math.abs(a[i] - b[i]); return (1000 * s) / (0.75 * a.length); };
    const change = [], still = [];
    for (let d = 0, k = key(0); change.length < wanted && d < 40; d += 0.05) {
      const n = key(d + 0.05); if (n === k) { if (still.length < wanted) still.push(jump(d + 0.025)); continue; }
      let lo = d, hi = d + 0.05; while (hi - lo > 2e-4) { const m = 0.5 * (lo + hi); if (key(m) === k) lo = m; else hi = m; }
      change.push(jump(0.5 * (lo + hi))); k = n;
    }
    delete gl.uniform1f; const mean = (v) => v.reduce((x, y) => x + y, 0) / Math.max(v.length, 1);
    return { n: change.length, change: mean(change), worst: Math.max(...change), still: mean(still) };
  },
  cover(depth) { return r.foam.foamCoverage(r.frame, depth); },
  async lose() {
    const e = r.gl.getExtension('WEBGL_lose_context'), back = new Promise((ok) => { r.onrestored = ok; });
    e.loseContext(); await new Promise((ok) => setTimeout(ok, 50)); api.draw({ pos: [0, 0, 2], target: [1, 0, 2], fov: 1 }); // must not throw
    e.restoreContext(); await back; return r.gl.getError();
  },
  // The picture is gone after the task that drew it, so both of these draw first.
  pixels(camera) { const { error } = api.draw(camera); return { error, data: Array.from(api.picture()) }; },
  shot(camera) { api.draw(camera); return canvas.toDataURL('image/png'); },
};
window.ready = true;
</script>`;

const camera = (pos, target) => ({ pos, target, up: [0, 0, 1], fov: 0.95 });
const VIEW = { lagoon: camera([-900, 90, 2.2], [-880, 110, 0]), bay: camera([0, -330, 2.2], [30, -338, 0.6]), reef: camera([60, 330, 2.5], [10, 356, 1]) };
const checks = [], shots = arg('--shots'), numbers = {};
const check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}  ${detail}`); };
const f = (v, n = 3) => (typeof v === 'number' ? v.toFixed(n) : String(v));

const server = http.createServer((q, s) => {
  const u = q.url.split('?')[0], file = path.join(root, path.normalize(u));
  if (u === '/') { s.setHeader('content-type', 'text/html'); return s.end(page); }
  if (!u.startsWith('/game/') || !fs.existsSync(file)) { s.statusCode = 404; return s.end(); }
  s.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream'); s.end(fs.readFileSync(file));
});
server.listen(0, '127.0.0.1', async () => {
  const { chromium } = require('playwright'), url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const open = async (hash = '') => { const p = await browser.newPage(); p.setDefaultTimeout(0); p.on('pageerror', (e) => check('no page error', false, e.message.slice(0, 400))); await p.goto(url + hash); await p.waitForFunction('window.ready'); return p; };
  try {
    const p = await open(), call = (name, ...a) => p.evaluate(([n, a]) => window.api[n](...a), [name, a]);
    const save = async (name, view) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from((await call('shot', view)).split(',')[1], 'base64')); } };
    console.log('driver', JSON.stringify(await call('start', 'low')));
    for (const [venue, time] of [['lagoon', 'noon'], ['bay', 'morning'], ['reef', 'afternoon'], ['reef', 'sunset']]) {
      await call('world', { venue, time, t: 112 }); const v = numbers[`${venue} ${time}`] = await call('look', VIEW[venue]); await save(`${venue}-${time}`, VIEW[venue]); v.steady = (await call('draw', VIEW[venue])).calls;
      check(`${venue}, ${time}`, !v.error && !v.bad && !v.wild && v.burnt < LIMIT.burnt && v.dark < LIMIT.dark && v.mean > LIMIT.mean[0] && v.mean < LIMIT.mean[1],
        `error ${v.error}, not finite or negative ${v.bad}, wild colour ${v.wild}, burnt ${f(v.burnt)}, black ${f(v.dark)}, mean ${f(v.mean)}, ${v.calls} draw calls for the first picture and ${v.steady} after, ${v.triangles} water triangles`);
    }
    // Out at sea off the reef, looking away from the land: water from the bottom of the picture to just under the horizon.
    let holes = 0; const heights = [0.8, 2.5, 12, 60];
    for (const h of heights) for (const a of [0.4, 1.6, 2.7]) holes += await call('holes', camera([13.37, 1500.21, h], [13.37 + 10 * Math.cos(a), 1500.21 + 10 * Math.sin(a), h - 1]), 60);
    check('no holes in the sea mesh', holes <= LIMIT.holes, `${holes} of ${heights.length * 3 * 60 * 320} pixels`); numbers.holes = holes;
    check('control: missing patches are seen', (await call('holes', camera([13.37, 1500.21, 12], [23.37, 1500.21, 11]), 60, true)) > 0, 'every tenth patch left out on purpose');
    const pops = (snap) => call('pops', camera([13.37, 1500.21, 6], [23.37, 1505.21, 4]), [0.894, 0.447, 0], 6, snap), smooth = await pops(false), snap = await pops(true);
    check('no pops when the mesh changes', smooth.n > 2 && smooth.worst < LIMIT.pop * smooth.still, `${smooth.n} changes of the mesh: picture moves ${f(smooth.change)}, worst ${f(smooth.worst)}, a step without change ${f(smooth.still)} (thousandths)`);
    check('control: with the morph held it pops', snap.worst > LIMIT.pop * snap.still, `${f(snap.change)}, worst ${f(snap.worst)}, without change ${f(snap.still)}`); numbers.pop = { smooth, snap };

    for (const [venue, kn, at, depth] of [['bay', 20, [0, -900, 3], 6], ['bay', 30, [0, -900, 3], 6], ['reef', 25, [0, 1500, 3], 10]]) {
      const c = camera(at, [at[0] + 50, at[1], 1]); await call('size', 64, 36); await call('world', { venue, kn }); await call('run', c, 90, 1 / 30); const v = await call('cover', depth); numbers[`cover ${venue} ${kn}`] = v;
      check(`whitecap area, ${venue}, ${kn} kn`, v.drawn / v.law > LIMIT.cover[0] && v.drawn / v.law < LIMIT.cover[1] && Math.abs(v.drawn - v.amount) < 0.08 * v.amount + 5e-4, `drawn ${f(100 * v.drawn, 2)} %, field ${f(100 * v.amount, 2)} %, law ${f(100 * v.law, 2)} %`);
    }
    // The same moment twice, the second time after another place, another size and another quality.
    await call('size', 320, 180); await call('world', { venue: 'bay', time: 'noon' }); const a = (await call('pixels', VIEW.bay)).data;
    await call('world', { venue: 'lagoon' }); await call('draw', VIEW.lagoon); await call('quality', 'high'); await call('size', 200, 90); const high = await call('look', VIEW.lagoon); await call('quality', 'low'); await call('size', 320, 180);
    const same = async (name) => { await call('world', { venue: 'bay', time: 'noon' }); const { error, data: b } = await call('pixels', VIEW.bay); let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); s /= a.length; check(name, !error && s < 0.6, `mean difference ${f(s)} of 255 (dither alone 0.3)`); };
    check('high quality', !high.error && !high.bad && !high.wild, `error ${high.error}, bad pixels ${high.bad}, ${high.calls} draw calls, ${high.triangles} water triangles`);
    await same('same moment, same picture');
    check('context restored', (await call('lose')) === 0, 'no error after the rebuild'); await same('same picture after a lost context');
    await p.close();

    const q = await open('#half'), caps = await q.evaluate(() => window.api.start('low'));
    await q.evaluate(() => window.api.world({ venue: 'reef', t: 112 })); const half = await q.evaluate((c) => window.api.draw(c), VIEW.reef);
    check('driver with half floats only', !caps.full && (!caps.half || !half.error), `${JSON.stringify(caps)}, error ${half.error}`); await q.close();
    const b = await open('#bytes'), said = await b.evaluate(() => window.api.start('low').then(() => 'nothing', (e) => e.message));
    check('driver without float targets is told so', /floating-point/.test(said), said);
  } catch (e) { check('ran to the end', false, String(e.message).slice(0, 1500)); }
  await browser.close(); server.close();
  if (arg('--json')) fs.writeFileSync(arg('--json'), JSON.stringify({ limits: LIMIT, checks, numbers }, null, 1));
  const failed = checks.filter((c) => !c.ok).length; console.log(failed ? `${failed} of ${checks.length} checks failed` : `all ${checks.length} checks passed`); process.exit(failed ? 1 : 0);
});
