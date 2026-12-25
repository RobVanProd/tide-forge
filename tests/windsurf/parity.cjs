// Browser parity check, run by hand: node tests/windsurf/parity.cjs [--json out.json]
//
// Puts mesh points through SEA_GLSL in a vertex shader, reads them back by
// transform feedback and compares with sea.elevation / sea.sample at the same
// displaced position. A second pass with the clock 20 ms off is the control: it
// must fail the same limits, or the check could not see an error. Exits 1 above
// the limits. Needs Playwright.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '../..');
const LIMIT = { rms: 5e-5, max: 3e-4 }; // metres; float32 at 5 km from the origin gives about 6e-6 and 2e-5

const page = `<!DOCTYPE html><title>parity</title><script type="module">
import { Sea } from '/game/sim/sea.js';
import { venues } from '/game/sim/venue.js';
import { Wind } from '/game/sim/wind.js';
import { SEA_GLSL, WIND_GLSL, uploadSea, uploadWind } from '/game/render/seaGlsl.js';
const gl = document.createElement('canvas').getContext('webgl2');
const compile = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
const head = '#version 300 es\\nprecision highp float;\\nprecision highp int;\\n';
const prog = gl.createProgram();
gl.attachShader(prog, compile(gl.VERTEX_SHADER, head + SEA_GLSL + WIND_GLSL + \`
layout(location=0) in vec2 q; out vec3 p, n, v; out vec4 e;
void main() { SeaInfo i; p = seaPosition(q, i); n = i.normal; v = i.velocity; e = vec4(i.depth, i.foam, i.breaking, windGust(q)); gl_Position = vec4(0.0); }\`));
gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, head + 'out vec4 o; void main() { o = vec4(1.0); }'));
gl.transformFeedbackVaryings(prog, ['p', 'n', 'v', 'e'], gl.INTERLEAVED_ATTRIBS);
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
const side = 80, count = side * side, F = 13;
const run = (sea, wind, origin, t, q) => {
  uploadSea(gl, prog, sea, { origin, t }); uploadWind(gl, prog, wind, { origin, t });
  const a = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, a); gl.bufferData(gl.ARRAY_BUFFER, q, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const b = gl.createBuffer(); gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, b); gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, count * F * 4, gl.STREAM_READ);
  gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, b);
  gl.enable(gl.RASTERIZER_DISCARD); gl.beginTransformFeedback(gl.POINTS); gl.drawArrays(gl.POINTS, 0, count); gl.endTransformFeedback(); gl.disable(gl.RASTERIZER_DISCARD);
  const out = new Float32Array(count * F); gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, out);
  gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null); gl.deleteBuffer(a); gl.deleteBuffer(b);
  return out;
};
const results = [];
for (const [id, places] of Object.entries({
  lagoon: { spawn: [-900, 90], bar: [300, 9], far: [5000, 700] },
  bay: { spawn: [0, -330], beach: [900, -12], far: [4800, -5000] },
  reef: { spawn: [0, 640], surf: [120, 330], shelf: [-700, 250], beach: [40, 12], far: [-4900, 5000] },
})) {
  const sea = new Sea({ seed: 11, venue: id }), wind = new Wind({ seed: 4, ...venues[id].defaultWind }), o = {};
  for (const t of [0, 7.3819, 61.0457, 3600.51]) {
    sea.advance(t);
    for (const [place, origin] of Object.entries(places)) for (const span of [30, 400]) {
      const q = new Float32Array(2 * count);
      for (let i = 0; i < count; i++) { q[2 * i] = ((i % side) / side - 0.5) * span * 1.0037; q[2 * i + 1] = (Math.floor(i / side) / side - 0.5) * span * 0.9971; }
      const r = run(sea, wind, origin, t, q), s = { z: 0, n: 0, u: 0, foam: 0, gust: 0 }, m = { z: 0, n: 0, u: 0, foam: 0, gust: 0 };
      let bad = 0, breaking = 0;
      for (let i = 0; i < count; i++) {
        const k = i * F, x = origin[0] + r[k], y = origin[1] + r[k + 1];
        sea.sample(x, y, t, o);
        const d = { z: Math.abs(r[k + 2] - sea.elevation(x, y, t)), n: Math.hypot(r[k + 3] - o.n[0], r[k + 4] - o.n[1], r[k + 5] - o.n[2]),
          u: Math.hypot(r[k + 6] - o.u[0], r[k + 7] - o.u[1], r[k + 8] - o.u[2]), foam: Math.abs(r[k + 10] - o.foam),
          gust: Math.abs(r[k + 12] - wind.gust(origin[0] + q[2 * i], origin[1] + q[2 * i + 1], t)) };
        for (const f in d) { if (!Number.isFinite(d[f])) bad++; s[f] += d[f] * d[f]; m[f] = Math.max(m[f], d[f]); }
        breaking = Math.max(breaking, o.breaking);
      }
      for (const f in s) s[f] = Math.sqrt(s[f] / count);
      let control = 0;
      for (let i = 0; i < count; i += 7) control = Math.max(control, Math.abs(r[i * F + 2] - sea.elevation(origin[0] + r[i * F], origin[1] + r[i * F + 1], t + 0.02)));
      results.push({ venue: id, place, span, t, rms: s, max: m, bad, breaking, control });
    }
  }
}
window.results = { renderer: gl.getParameter(gl.VERSION), error: gl.getError(), results };
</script>`;

const server = http.createServer((q, s) => {
  if (q.url === '/') { s.setHeader('content-type', 'text/html'); return s.end(page); }
  const f = path.join(root, path.normalize(q.url.split('?')[0]));
  if (!f.startsWith(root) || !fs.existsSync(f)) { s.statusCode = 404; return s.end(); }
  s.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
  s.end(fs.readFileSync(f));
});
server.listen(0, '127.0.0.1', async () => {
  const { chromium } = require('playwright');
  const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  let code = 1;
  try {
    const p = await b.newPage();
    p.on('pageerror', (e) => console.error('page error:', e.message)); p.on('console', (m) => m.type() === 'error' && console.error(m.text()));
    await p.goto(`http://127.0.0.1:${server.address().port}/`);
    await p.waitForFunction('window.results', null, { timeout: 300000 });
    const { renderer, error, results } = await p.evaluate('window.results');
    const f = (v) => v.toExponential(1);
    const top = (list, get) => Math.max(...list.map(get)).toExponential(1);
    for (const key of new Set(results.map((r) => `${r.venue}/${r.place}`))) {
      const l = results.filter((r) => `${r.venue}/${r.place}` === key);
      console.log(`${key}: z rms ${top(l, (r) => r.rms.z)} max ${top(l, (r) => r.max.z)}  normal max ${top(l, (r) => r.max.n)}  velocity max ${top(l, (r) => r.max.u)}  foam max ${top(l, (r) => r.max.foam)}  gust max ${top(l, (r) => r.max.gust)}  largest breaking ${Math.max(...l.map((r) => r.breaking)).toFixed(2)}`);
    }
    const worst = { rms: Math.max(...results.map((r) => r.rms.z)), max: Math.max(...results.map((r) => r.max.z)), n: Math.max(...results.map((r) => r.max.n)),
      u: Math.max(...results.map((r) => r.max.u)), gust: Math.max(...results.map((r) => r.max.gust)), nonFinite: results.reduce((a, r) => a + r.bad, 0),
      control: Math.min(...results.map((r) => r.control)) };
    const pass = worst.rms < LIMIT.rms && worst.max < LIMIT.max && worst.nonFinite === 0 && error === 0 && worst.control > LIMIT.max;
    console.log(renderer, JSON.stringify(worst), pass ? 'PASS' : 'FAIL');
    const at = process.argv.indexOf('--json');
    if (at > 0) fs.writeFileSync(process.argv[at + 1], JSON.stringify({ renderer, worst, pass, results }, null, 1));
    code = pass ? 0 : 1;
  } catch (e) { console.error(e.message); }
  await b.close(); server.close(); process.exit(code);
});
