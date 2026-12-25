// Browser check of the drawn craft and spray, run by hand: node tests/windsurf/craftview.cjs [--shots dir]
//
// The real renderer draws the real simulation with every board, on both tacks, from the rider's eyes to 60 m away.
// Tries to break it: GL errors, colours that are not finite, a craft that does not show, casts no shadow or leaves
// something behind when it is taken away, a picture that changes without time, a simulation changed by being drawn,
// and a lost context. Exits 1 when something fails. Needs Playwright; about two minutes with a software rasteriser.
// It cannot judge whether the rider looks alive: for that, look at the pictures.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '../..'), at = process.argv.indexOf('--shots'), shots = at < 0 ? null : process.argv[at + 1];

const page = `<!DOCTYPE html><title>craft check</title><canvas id="c"></canvas><script type="module">
import { Renderer } from '/game/render/renderer.js';
import { createCraftView } from '/game/render/craftView.js';
import { createSpray } from '/game/render/spray.js';
import { World, kitFor } from '/game/sim/world.js';
import { makeCommand } from '/game/sim/pilot.js';
import { KNOT } from '/game/sim/math.js';
const canvas = document.getElementById('c'); let r, view, spray, world, cmd, step = 0;
const state = () => JSON.stringify([world.craft.pose, world.craft.info]);
const picture = () => { const c = document.createElement('canvas'); c.width = r.width; c.height = r.height; const x = c.getContext('2d'); x.drawImage(canvas, 0, 0); return x.getImageData(0, 0, c.width, c.height).data; };
const camera = ({ az = 150, dist = 7, eyes = false }) => {
  const p = world.craft.pose.board.p, h = world.craft.info.heading, e = view.body.eye, a = h + (az * Math.PI) / 180;
  if (eyes) { const pos = [p[0] + e[0], p[1] + e[1], p[2] + e[2]]; return { pos, target: [pos[0] + Math.cos(h), pos[1] + Math.sin(h), pos[2] - 0.15], up: [0, 0, 1], fov: 1.3 }; }
  const target = [p[0], p[1], p[2] + 1.2], pos = [target[0] + dist * Math.cos(a), target[1] + dist * Math.sin(a), target[2] + 0.12 * dist];
  pos[2] = Math.max(pos[2], world.sea.elevation(pos[0], pos[1], world.craft.t) + 0.4); return { pos, target, up: [0, 0, 1], fov: Math.min(0.9, 6 / dist) };
};
window.api = {
  async start() { r = await Renderer.create(canvas, { quality: 'low', base: '/game/' }); r.resize(320, 200, 1); view = r.add(await createCraftView(r.gl, '/game/')); spray = r.add(createSpray(r.gl)); },
  async world({ board, sail, twa, kn = 16, speed = 8, venue = 'bay', helmet = false }) {
    const table = await (await fetch('/game/assets/baked/' + board + '.json')).json();
    world = new World({ venue, U10: kn * KNOT, twa: Math.abs(twa), side: Math.sign(twa), speed, seed: 5, kit: kitFor({ board, sail, rider: 80 }, { [board]: table }) }); world.timeOfDay = 'noon'; step = 0;
    cmd = makeCommand(); cmd.twa = Math.abs(twa); view.helmet = helmet; await view.setKit(world.craft.kit); r.setWorld(world); r.render({ pos: [0, 0, 9], target: [1, 0, 8], fov: 1 }, 0);
  },
  run(seconds) { for (let i = 0; i < seconds * 60; i++) { world.step(cmd); view.update(world, 1 / 60); spray.update(world, 1 / 60); step++; } return { t: step / 60, state: world.craft.info.state, speed: world.craft.info.speed, side: world.craft.pose.sail.side, drops: spray.count }; },
  /** Draws the moment, then again without the craft, without its shadow and without the spray. */
  look(o) {
    const before = state(), c = camera(o), gl = r.gl, all = r.views, draw = () => { r.render(c, 0); return picture(); }, less = (keep) => { r.views = keep; const d = draw(); r.views = all; return d; };
    draw(); const full = draw(), error = gl.getError(), url = (r.render(c, 0), canvas.toDataURL('image/png')), again = draw();
    const T = r.targets, f = new Float32Array(4 * r.width * r.height); gl.bindFramebuffer(gl.FRAMEBUFFER, T.sceneFb ?? T.mainFb); gl.readPixels(0, 0, r.width, r.height, gl.RGBA, gl.FLOAT, f); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    let bad = 0; for (let i = 0; i < f.length; i += 4) if (!Number.isFinite(f[i] + f[i + 1] + f[i + 2]) || Math.min(f[i], f[i + 1], f[i + 2]) < 0) bad++;
    const none = less([spray]), flat = less([spray, { drawOpaque: (q) => view.drawOpaque(q), drawTransparent: (q) => view.drawTransparent(q) }]), dry = less([view]);
    const share = (a, b) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 18) n++; return (4 * n) / a.length; };
    return { error: error || gl.getError(), bad, craft: share(full, none), shadow: share(full, flat), spray: share(full, dry), again: share(full, again), same: before === state(), url };
  },
  pixels(o) { r.render(camera(o), 0); r.render(camera(o), 0); return Array.from(picture()); },
  async lose() {
    const e = r.gl.getExtension('WEBGL_lose_context'), back = new Promise((ok) => { r.onrestored = ok; });
    e.loseContext(); await new Promise((ok) => setTimeout(ok, 50)); view.update(world, 0); spray.update(world, 0); r.render(camera({}), 0); // must not throw
    e.restoreContext(); await back; return r.gl.getError();
  },
};
window.ready = true;
</script>`;

const checks = [], check = (name, ok, detail) => { checks.push(!!ok); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}  ${detail}`); }, pc = (v) => `${(100 * v).toFixed(2)} %`;
const server = http.createServer((q, s) => {
  const u = q.url.split('?')[0], file = path.join(root, path.normalize(u));
  if (u === '/') { s.setHeader('content-type', 'text/html'); return s.end(page); }
  if (!u.startsWith('/game/') || !fs.existsSync(file)) { s.statusCode = 404; return s.end(); }
  s.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream'); s.end(fs.readFileSync(file));
});
server.listen(0, '127.0.0.1', async () => {
  const { chromium } = require('playwright'), browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  try {
    const p = await browser.newPage(); p.setDefaultTimeout(0); p.on('pageerror', (e) => check('no page error', false, e.message.slice(0, 600))); p.on('console', (m) => { if (/GL_INVALID|not drawn|cannot be restored/.test(m.text())) check('quiet console', false, m.text().slice(0, 300)); });
    await p.goto(`http://127.0.0.1:${server.address().port}/`); await p.waitForFunction('window.ready');
    const call = (name, a) => p.evaluate(([n, a]) => window.api[n](a), [name, a]); await call('start');
    const look = async (name, o, need) => {
      const v = await call('look', o); if (shots) { fs.mkdirSync(shots, { recursive: true }); fs.writeFileSync(path.join(shots, `${name.replace(/[^a-z0-9]+/gi, '-')}.png`), Buffer.from(v.url.split(',')[1], 'base64')); }
      const ok = !v.error && !v.bad && v.same && v.again < 0.001 && v.craft > need.craft && v.craft < 0.98 && v.shadow > (need.shadow ?? 0) && v.spray > (need.spray ?? -1);
      check(name, ok, `error ${v.error}, not finite ${v.bad}, craft on ${pc(v.craft)} of the picture, its shadow ${pc(v.shadow)}, spray ${pc(v.spray)}, changes without time ${pc(v.again)}, simulation ${v.same ? 'untouched' : 'CHANGED'}`);
    };
    for (const [board, sail, twa, helmet] of [['freeride115', 7, 1.75, false], ['slalom125', 7.8, -1.75, true], ['wave85', 4.7, 1.75, true], ['rsx', 9.5, -1.75, false]]) {
      await call('world', { board, sail, twa, helmet, kn: board === 'wave85' ? 22 : 16 }); const s = await call('run', 0.8);
      check(`${board} ${sail}: sail on the right side`, s.side === (twa > 0 ? 1 : -1) || s.state !== 'sailing', `side ${s.side}, ${s.state} at ${s.speed.toFixed(1)} m/s, ${s.drops} drops`);
// Abeam at 6 m the picture is 5.8 m high and 9.3 m wide: most of the sail's area has to be there. From aft it is near edge-on.
      await look(`${board} abeam`, { dist: 6, az: twa > 0 ? 100 : -100 }, { craft: (0.6 * sail) / 53.7, shadow: 0.002, spray: s.drops > 100 ? 0.001 : -1 });
      await look(`${board} from aft`, { dist: 6, az: twa > 0 ? 155 : -155 }, { craft: 0.02, shadow: 0.002 });
      if (board === 'freeride115') { await look(`${board} from his eyes`, { eyes: true }, { craft: 0.03 }); await look(`${board} 60 m`, { dist: 60, az: 60 }, { craft: 0.003 }); }
    }
    await call('world', { board: 'freeride115', sail: 7, twa: 1.75 }); await call('run', 1); const a = await call('pixels', { dist: 6 });
    const e = await call('lose'), b = await call('pixels', { dist: 6 }); let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); d /= a.length;
    check('lost context: everything is there again', !e && d < 4, `error ${e}, mean difference ${d.toFixed(2)} of 255`); await look('after a lost context', { dist: 6 }, { craft: 0.05, shadow: 0.002 });
    const states = new Set(); for (let i = 0; i < 12; i++) { const s = await call('run', 1); if (!states.has(s.state)) { states.add(s.state); await look(`later, ${s.state}`, { dist: 5, az: 120 }, { craft: 0.02 }); } }
  } catch (e) { check('ran to the end', false, String(e.message).slice(0, 1500)); }
  await browser.close(); server.close(); const failed = checks.filter((ok) => !ok).length;
  console.log(failed ? `${failed} of ${checks.length} checks failed` : `all ${checks.length} checks passed`); process.exit(failed ? 1 : 0);
});
