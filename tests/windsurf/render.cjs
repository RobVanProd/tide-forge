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
  wake: [0.62, 1.1],      // drawn area of the board's trail over the 0.85 of its amount that foam.js promises, near and far
  surf: [0.7, 1.15],      // the same for surf foam near by
  lift: 0.005,            // m, height of a drawn vertex of the sea over the shared wave functions in the surf
  crest: 0.03,            // how far a line of breakers lies under the highest point of the model's wave, share of the wave height
};

const page = `<!DOCTYPE html><title>render check</title><canvas id="c"></canvas><script type="module">
import { Renderer } from '/game/render/renderer.js';
import { Sea } from '/game/sim/sea.js';
import { Wind } from '/game/sim/wind.js';
import { venues } from '/game/sim/venue.js';
import { KNOT } from '/game/sim/math.js';
import { FOAM_GLSL } from '/game/render/foam.js';
import { program, texture, framebuffer, drawFullscreen, FULLSCREEN_VS } from '/game/render/gl.js';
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
  /** Everything behind the sea is painted with alpha -7; no such pixel may be left where water should be.
   *  Within 4 columns of the sides only three in a row count: there a rasteriser may cut triangles at the frame, and the two that
   *  share an edge get cuts that differ in the last bit. Such a pixel is gone when the same rays are drawn in a frame 2 columns
   *  wider on each side, so it is no crack in the mesh. A patch left out at the side is wider than that. */
  holes(camera, rows, drop = false) {
    const select = r.ocean._select; if (drop) r.ocean._select = function (f) { select.call(this, f); let n = 0; for (let i = 0; i < this.count; i++) if (i % 10) { this.patches.copyWithin(3 * n, 3 * i, 3 * i + 3); n++; } this.count = n; };
    const gl = r.gl, draw = r.sky.draw; r.sky.draw = () => { gl.clearColor(0, 0, 0, -7); gl.clear(gl.COLOR_BUFFER_BIT); };
    try { r.render(camera, 0); } finally { r.sky.draw = draw; r.ocean._select = select; }
    const T = r.targets, f = new Float32Array(4 * r.width * rows); gl.bindFramebuffer(gl.FRAMEBUFFER, T.sceneFb ?? T.mainFb); gl.readPixels(0, 0, r.width, rows, gl.RGBA, gl.FLOAT, f); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const W = r.width, hole = (x, y) => f[4 * (y * W + x) + 3] < 0.99; let n = 0;
    for (let y = 0; y < rows; y++) for (let x = 0; x < W; x++) if (hole(x, y) && ((x >= 4 && x < W - 4) || (hole(Math.max(x - 1, 0), y) && hole(Math.min(x + 1, W - 1), y)))) n++;
    return n;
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
  /** Drawn share of the picture when the same amount of foam lies everywhere, for whitecaps, surf and wake, seen at \`m\` metres a pixel. N places: surf foam comes in patches metres wide, and six places gave up to half too much by chance. */
  share(amount, m, N = 48) {
    const gl = r.gl, S = 256, P = r.foam.shareProg ??= program(gl, FULLSCREEN_VS, FOAM_GLSL + \`in vec2 vUv; out vec4 o; uniform vec4 uAmount; uniform float uSpan;
      void main() { vec2 q = (vUv - 0.5) * uSpan; float a = uAmount.x; o = vec4(foamSurface(q, vec4(a, 0.0, 0.0, 0.0), 0.0, 1.0, vec2(1.0, 0.0)).cover, foamSurface(q, vec4(0.0, a, 0.0, 0.0), 0.0, 1.0, vec2(1.0, 0.0)).cover, foamSurface(q, vec4(0.0, 0.0, a, 0.0), 0.0, 1.0, vec2(1.0, 0.0)).cover, 1.0); }\`, 'foam share');
    const t = texture(gl, S, S, null), fb = framebuffer(gl, t), d = new Uint8Array(4 * S * S), sum = [0, 0, 0];
    gl.useProgram(P.p); gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    for (let n = 0; n < N; n++) {
      r.foam.upload(P, 3, [137.3 * n, 71.9 * n, 2], 0); gl.uniform4f(P.u.uAmount, amount, 0, 0, 0); gl.uniform1f(P.u.uSpan, S * m);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.viewport(0, 0, S, S); drawFullscreen(gl); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, d);
      for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += d[i + k] / (255 * S * S * N);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteTexture(t); gl.deleteFramebuffer(fb); return sum;
  },
  cover(depth) { return r.foam.foamCoverage(r.frame, depth); },
  async lose() {
    const e = r.gl.getExtension('WEBGL_lose_context'), back = new Promise((ok) => { r.onrestored = ok; });
    e.loseContext(); await new Promise((ok) => setTimeout(ok, 50)); api.draw({ pos: [0, 0, 2], target: [1, 0, 2], fov: 1 }); // must not throw
    e.restoreContext(); await back; return r.gl.getError();
  },
  /** Heights of the vertices that the shader of the sea puts out against the sea of the physics, near the camera. */
  mesh(camera, late = 0) {
    const { gl, ocean } = r, own = ocean.prog.p, src = gl.getAttachedShaders(own).map((h) => [gl.getShaderParameter(h, gl.SHADER_TYPE), gl.getShaderSource(h)]);
    const p = gl.createProgram(); for (const [type, text] of src) { const h = gl.createShader(type); gl.shaderSource(h, text); gl.compileShader(h); gl.attachShader(p, h); }
    gl.transformFeedbackVaryings(p, ['vRel', 'vDepth'], gl.INTERLEAVED_ATTRIBS); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    // The uniforms of the last picture, copied one by one; the units of the textures are among them.
    r.render(camera, 0); const all = [];
    for (let i = 0; i < gl.getProgramParameter(own, gl.ACTIVE_UNIFORMS); i++) { const a = gl.getActiveUniform(own, i); for (let k = 0; k < a.size; k++) { const n = a.size > 1 ? a.name.replace('[0]', '[' + k + ']') : a.name; all.push([n, a.type, gl.getUniform(own, gl.getUniformLocation(own, n))]); } }
    const draw = gl.drawElementsInstanced, set = { [gl.FLOAT]: '1f', [gl.FLOAT_VEC2]: '2fv', [gl.FLOAT_VEC3]: '3fv', [gl.FLOAT_VEC4]: '4fv' }; let out = null, cam = null;
    gl.drawElementsInstanced = function (mode, n, type, at, count) {
      if (!out && this.getParameter(this.CURRENT_PROGRAM) === own) {
        this.useProgram(p);
        for (const [n, type, v] of all) { const l = this.getUniformLocation(p, n); if (!l) continue; if (type === this.FLOAT_MAT4) this.uniformMatrix4fv(l, false, v); else if (set[type]) this['uniform' + set[type]](l, v); else this.uniform1i(l, v); }
        const points = 17 * 17, buffer = this.createBuffer(), size = 28 * points * count, tf = this.createTransformFeedback(); out = new Float32Array(size / 4); cam = r.frame.camPos.slice();
        this.bindBuffer(this.TRANSFORM_FEEDBACK_BUFFER, buffer); this.bufferData(this.TRANSFORM_FEEDBACK_BUFFER, size, this.STREAM_READ); this.bindBuffer(this.TRANSFORM_FEEDBACK_BUFFER, null);
        this.bindTransformFeedback(this.TRANSFORM_FEEDBACK, tf); this.bindBufferBase(this.TRANSFORM_FEEDBACK_BUFFER, 0, buffer);
        this.enable(this.RASTERIZER_DISCARD); this.beginTransformFeedback(this.POINTS); this.drawArraysInstanced(this.POINTS, 0, points, count); this.endTransformFeedback(); this.disable(this.RASTERIZER_DISCARD);
        this.bindTransformFeedback(this.TRANSFORM_FEEDBACK, null); this.bindBuffer(this.TRANSFORM_FEEDBACK_BUFFER, buffer); this.getBufferSubData(this.TRANSFORM_FEEDBACK_BUFFER, 0, out); this.bindBuffer(this.TRANSFORM_FEEDBACK_BUFFER, null);
        this.useProgram(own);
      }
      return draw.call(this, mode, n, type, at, count);
    };
    try { r.render(camera, 0); } finally { gl.drawElementsInstanced = draw; }
    let worst = 0, sum = 0, n = 0, broken = 0; const near = ocean.tier.cell * 40, state = {}, t = world.t + late;
    for (let i = 0; i < out.length; i += 7) {
      const x = out[i], y = out[i + 1]; if (Math.hypot(x, y) > near || !(out[i + 3] > 0.3)) continue;
      const e = Math.abs(out[i + 2] + cam[2] - world.sea.elevation(cam[0] + x, cam[1] + y, t)); worst = Math.max(worst, e); sum += e * e; n++;
      if (n % 7 === 0) { world.sea.sample(cam[0] + x, cam[1] + y, t, state); if (state.breaking > 0.3) broken++; }
    }
    return { error: gl.getError(), n, broken, worst, rms: Math.sqrt(sum / n) };
  },
  /** Draw calls and size of the breaking wave and the share of the picture it changes: the same picture with it and without. */
  surf(camera) { for (let i = 0; i < 4; i++) api.draw(camera); /* what a new world or quality does once */ const on = api.draw(camera), { surfTriangles: triangles, puffs } = r.stats, a = api.picture(), draw = r.surf.draw;
    r.surf.draw = () => {}; const off = api.draw(camera), b = api.picture(); r.surf.draw = draw; let n = 0; for (let i = 0; i < a.length; i += 4) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 8) n++;
    return { error: on.error || off.error, calls: on.calls - off.calls, triangles, puffs, changed: n / (a.length / 4) }; },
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

/** Lines of breakers.js against the sea they come from. No browser needed. */
async function breakers() {
  const load = (n) => import(require('url').pathToFileURL(path.join(root, 'game', n))), { Sea } = await load('sim/sea.js'), { Breakers, NODE } = await load('render/breakers.js');
  const v = { n: 0, off: 0, early: 0, late: 1, path: 0 }, sea = new Sea({ seed: 7, venue: 'reef' }), used = new Breakers(sea), cam = [-8, 355, 2];
  const crest = (s, r) => { sea._swell(s * sea.cs - r * sea.sn, s * sea.sn + r * sea.cs, true); return sea._eta; };
  for (const t of [106, 112.04, 118, 122.5, 170]) {
    const B = new Breakers(sea).update(t, cam, 240), W = B.width, sc = cam[0] * sea.cs + cam[1] * sea.sn; used.update(t - 3.21, [40, 300, 2], 240); used.update(t, cam, 240);
    for (let i = 0; i < 4 * 2 * W * B.lines; i++) v.path = Math.max(v.path, Math.abs(B.data[i] - used.data[i])); if (B.lines !== used.lines) v.path = 1;
    sea._setSwellTime(t);
    for (let l = 0; l < B.lines; l++) for (let i = 0; i < W; i++) {
      const a = 4 * (2 * l * W + i), b = a + 4 * W, run = B.data[a + 2]; if (B.data[b + 2] < 0.5 || run < -10 || B.data[a + 1] < 0.3) continue;
      const s = B.data[a] + sc, r = (B.first + i) * NODE; let high = -9; for (let d = -1; d <= 1; d += 0.02) high = Math.max(high, crest(s + d, r));
      const h = B.data[a + 1]; v.n++; v.off = Math.max(v.off, (high - crest(s, r)) / h); if (h < 1.5) continue;
      if (run < -3) v.early = Math.max(v.early, sea._Q); else if (run > 3 && run < 12) v.late = Math.min(v.late, sea._Q);
    }
  }
  return v;
}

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
    let holes = 0; const heights = [0.8, 2.5, 12, 60]; await call('size', 352, 180);
    for (const h of heights) for (const a of [0.4, 1.6, 2.7]) holes += await call('holes', camera([13.37, 1500.21, h], [13.37 + 10 * Math.cos(a), 1500.21 + 10 * Math.sin(a), h - 1]), 60);
    check('no holes in the sea mesh', holes <= LIMIT.holes, `${holes} of ${heights.length * 3 * 60 * 352} pixels, the 4 columns at each side less strictly`); numbers.holes = holes;
    check('control: missing patches are seen', (await call('holes', camera([13.37, 1500.21, 12], [23.37, 1500.21, 11]), 60, true)) > 0, 'every tenth patch left out on purpose'); await call('size', 320, 180);
    const pops = (snap) => call('pops', camera([13.37, 1500.21, 6], [23.37, 1505.21, 4]), [0.894, 0.447, 0], 6, snap), smooth = await pops(false), snap = await pops(true);
    check('no pops when the mesh changes', smooth.n > 2 && smooth.worst < LIMIT.pop * smooth.still, `${smooth.n} changes of the mesh: picture moves ${f(smooth.change)}, worst ${f(smooth.worst)}, a step without change ${f(smooth.still)} (thousandths)`);
    check('control: with the morph held it pops', snap.worst > LIMIT.pop * snap.still, `${f(snap.change)}, worst ${f(snap.worst)}, without change ${f(snap.still)}`); numbers.pop = { smooth, snap };

    for (const [venue, kn, at, depth] of [['bay', 20, [0, -900, 3], 6], ['bay', 30, [0, -900, 3], 6], ['reef', 25, [0, 1500, 3], 10]]) {
      const c = camera(at, [at[0] + 50, at[1], 1]); await call('size', 64, 36); await call('world', { venue, kn }); await call('run', c, 90, 1 / 30); const v = await call('cover', depth); numbers[`cover ${venue} ${kn}`] = v;
      check(`whitecap area, ${venue}, ${kn} kn`, v.drawn / v.law > LIMIT.cover[0] && v.drawn / v.law < LIMIT.cover[1] && Math.abs(v.drawn - v.amount) < 0.08 * v.amount + 5e-4, `drawn ${f(100 * v.drawn, 2)} %, field ${f(100 * v.amount, 2)} %, law ${f(100 * v.law, 2)} %`);
    }
    // An even layer of foam has to cover the area it stands for, or thin foam vanishes from the picture.
    const thin = numbers.share = {}; for (const m of [0.02, 0.05, 0.2, 0.8]) for (const a of [0.1, 0.2, 0.4, 0.7]) { const v = await call('share', a, m); (thin.wake ??= []).push(v[2] / (0.85 * a)); if (m < 0.1) (thin.surf ??= []).push(v[1] / a); }
    for (const k of ['wake', 'surf']) { const lo = Math.min(...thin[k]), hi = Math.max(...thin[k]); check(`${k} foam covers what it stands for`, lo > LIMIT[k][0] && hi < LIMIT[k][1], `between ${f(lo, 2)} and ${f(hi, 2)} of it, amounts 0.1 to 0.7, ${k === 'wake' ? '2 to 80' : '2 to 5'} cm a pixel`); }
    // The breaking wave. The sea may not be lifted to draw it: the board rides on what is drawn.
    const surf = numbers.surf = {}, inside = camera([-24, 352, 2.5], [-40, 366, 1]);
    await call('size', 320, 180); await call('quality', 'low'); await call('world', { venue: 'reef', t: 112 });
    const mesh = surf.mesh = await call('mesh', inside), off = surf.control = await call('mesh', inside, 0.05);
    check('the drawn sea has the height of the shared waves in the surf', !mesh.error && mesh.broken > 50 && mesh.worst < LIMIT.lift, `${mesh.n} vertices, at least ${mesh.broken} of them on broken water: worst ${f(1000 * mesh.worst, 2)} mm, rms ${f(1000 * mesh.rms, 2)} mm`);
    check('control: a twentieth of a second is seen', off.worst > LIMIT.lift, `worst ${f(1000 * off.worst, 1)} mm`);
    const clean = surf.shoulder = await call('surf', camera([12, 352, 2.2], [34, 367, 0.8])), broken = await call('surf', inside);
    check('the wave that has not broken yet stays clean', clean.triangles > 0 && clean.changed < 0.001 && broken.changed > 0.05, `the breaking wave changes ${f(100 * clean.changed, 2)} % of a picture of the shoulder and ${f(100 * broken.changed, 1)} % of one of the broken part`);
    for (const [q, calls] of [['low', 1], ['medium', 2], ['high', 2]]) {
      await call('quality', q); const v = surf[q] = await call('surf', inside);
      check(`the breaking wave at ${q} quality`, !v.error && v.calls === calls && v.triangles > 0 && (v.puffs > 0) === (q !== 'low'), `error ${v.error}, ${v.calls} draw calls more, ${v.triangles} triangles, ${v.puffs} puffs`);
    }
    await call('quality', 'medium'); const wave = await call('pixels', inside), twin = async (name, t) => { await call('world', { venue: 'reef', t }); await call('draw', VIEW.reef); await call('world', { venue: 'reef', t: 112 }); const v = await call('pixels', inside); let s = 0; for (let i = 0; i < v.data.length; i++) s += Math.abs(v.data[i] - wave.data[i]); s /= v.data.length; check(name, !v.error && s < 0.6, `mean difference ${f(s)} of 255`); };
    await call('world', { venue: 'reef', t: 112 }); wave.data = (await call('pixels', inside)).data; await twin('the same wave at the same moment, after another one', 87.3);
    await call('quality', 'low'); await call('world', { venue: 'bay', t: 112 }); const none = surf.none = await call('surf', VIEW.bay); check('no breaker where there is no swell', !none.error && none.calls === 0 && none.triangles === 0, `${none.calls} draw calls more`);
    const lines = surf.lines = await breakers(); check('lines of breakers lie on the crests of the model', lines.n > 200 && lines.off < LIMIT.crest, `${lines.n} points, at most ${f(100 * lines.off, 1)} % of the wave height under the highest point within a metre`);
    check('breaking begins where the model says so', lines.early < 0.05 && lines.late > 0.1, `waves over 1.5 m: largest intensity more than 3 m before ${f(lines.early)}, least from 3 m to 12 m after ${f(lines.late)}`);
    check('lines do not depend on what was asked before', lines.path < 1e-6, `largest difference ${lines.path.toExponential(1)}`);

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
