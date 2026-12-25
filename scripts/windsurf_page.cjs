/* The real game page under a clock we turn by hand, for the video recorder and the browser gates. */
'use strict';
const fs = require('fs'), path = require('path'), http = require('http');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.bin': 'application/octet-stream' };

/** Serve `root` on this computer only. */
const serve = (root) => new Promise((ok) => {
  const server = http.createServer((q, r) => {
    const f = path.join(root, path.normalize(decodeURIComponent(new URL(q.url, 'http://x').pathname)).replace(/^\/$/, '/index.html'));
    if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'content-type': TYPES[path.extname(f)] ?? 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
  });
  server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() }));
});

/** Runs in the page before anything else: animation frames, clock and random numbers are ours. window.__tick(ms) is one frame. */
const clock = (seed) => {
  let now = 0, queue = [], id = 0, a = seed >>> 0;
  window.requestAnimationFrame = (f) => { queue.push([++id, f]); return id; };
  window.cancelAnimationFrame = (n) => { queue = queue.filter((q) => q[0] !== n); };
  performance.now = () => now;
  Math.random = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  window.__tick = (ms) => { now += ms; const q = queue; queue = []; for (const [, f] of q) f(now); };
};

/** Open the game and wait for its setup screen. `init` functions run in the page first. */
async function open(browser, url, { width, height, seed = 1, init = [] }) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 }), errors = [];
  page.on('pageerror', (e) => errors.push(String(e))); page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.addInitScript(clock, seed);
  for (const f of init) await page.addInitScript(f);
  await page.goto(url);
  await page.waitForFunction(() => window.windsurf?.screen === 'setup' || window.windsurf?.screen === 'fault' || document.body.dataset.screen === 'fault', null, { timeout: 240000, polling: 200 });
  if (await page.evaluate(() => window.windsurf?.screen) !== 'setup') throw new Error('the page did not start: ' + errors.join(' | '));
  return { page, errors };
}
const ARGS = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
module.exports = { serve, open, ARGS };
