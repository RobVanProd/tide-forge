#!/usr/bin/env node
/* Record the windsurf game to video, one simulated frame at a time.
 *
 *   node scripts/record_windsurf_video.cjs shots.json --out clip.mp4 [--frames DIR] [--only 0,2] [--game DIR]
 *
 * The page's clock, animation frames and random numbers are replaced, so every picture is
 * exactly 1/fps of simulated time after the last one however long it takes to draw. The film
 * therefore shows the picture and the motion of the game, NOT the frame rate of this machine.
 * Nothing in the simulation is changed: a shot sets the options of the setup screen, then sends
 * either key presses (keys) or the pilot command the setup screen itself uses (command).
 *
 * shots.json: { width, height, fps, shots: [{ name, settings: {venue, windKn, ...}, at, seed,
 *   simSeed, warmup, drawn, seconds, camera, events: [{ t, down|up|press: 'KeyG' } | { t, command: {...} }] }] }
 * Times in seconds from the start of the filmed part; warm-up runs before it without drawing,
 * except its last `drawn` seconds (1), which are drawn so foam and spray are in place.
 */
const fs = require('fs'), path = require('path');
const { spawnSync } = require('child_process');
const { chromium } = require('playwright');
const { serve, open, ARGS } = require('./windsurf_page.cjs');

const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf('--' + n); return i < 0 ? d : args.splice(i, 2)[1]; };
const outFile = opt('out', 'windsurf.mp4'), frameDir = opt('frames', outFile + '.frames'), only = opt('only', null), logFile = opt('log', outFile + '.json'), gameDir = opt('game', path.join(__dirname, '..', 'game'));
const plan = JSON.parse(fs.readFileSync(args[0], 'utf8'));
const { width = 1280, height = 720, fps = 30 } = plan;
const GAME = path.resolve(gameDir);
(async () => {
  const server = await serve(GAME);
  const browser = await chromium.launch({ args: ARGS });
  const pick = only ? only.split(',').map(Number) : plan.shots.map((_, i) => i), log = [];
  let bad = 0;
  for (const n of pick) {
    const shot = plan.shots[n], dir = path.join(frameDir, String(n).padStart(2, '0')), began = Date.now();
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    const { page, errors } = await open(browser, server.url, { width, height, seed: shot.seed ?? 1 });
    await page.evaluate(({ settings, at, camera, film, simSeed }) => {
      const app = window.windsurf;
      Object.assign(app.settings, { quality: 'high', sound: false, unit: 'kn', balance: true }, settings, camera ? { camera } : {});
      app.rig.mode = app.settings.camera; app.applyPrefs(); app.applyQuality(); app.fillForm();
      const rnd = Math.random; if (simSeed) Math.random = () => (simSeed - 0.5) / 1e6; // the seed the page draws for a free sail
      app.build({ at }); Math.random = rnd; app.ashore = false; app.show('play');
      const poll = app.mapper.poll.bind(app.mapper), draw = app.draw.bind(app);
      app.mapper.poll = (r) => { const c = poll(r); return window.__command ? Object.assign(c, window.__command) : c; };
      app.draw = (dt) => { if (!window.__blind) draw(dt); };
      if (film) document.head.insertAdjacentHTML('beforeend', '<style>#hud{display:none!important}</style>');
    }, { settings: shot.settings ?? {}, at: shot.at ?? null, camera: shot.camera, film: shot.hud === false, simSeed: shot.simSeed ?? 0 });
    const events = [...(shot.events ?? [])].sort((a, b) => a.t - b.t), warm = shot.warmup ?? 0, trace = [];
    const act = async (e) => {
      if (e.down) await page.keyboard.down(e.down); if (e.up) await page.keyboard.up(e.up); if (e.press) await page.keyboard.press(e.press, { delay: 20 });
      if (e.command !== undefined) await page.evaluate((c) => { window.__command = c; }, e.command);
      if (e.camera) await page.evaluate((c) => { const r = window.windsurf.rig; r.mode = c; r.fresh = true; }, e.camera);
    };
    let k = 0; const N = Math.round((warm + shot.seconds) * fps);
    for (let f = 0; f < N; f++) {
      const t = f / fps - warm;
      while (k < events.length && events[k].t <= t + 1e-9) await act(events[k++]);
      const s = await page.evaluate(({ ms, blind }) => {
        window.__blind = blind; window.__tick(ms);
        const { craft } = window.windsurf.world, i = craft.info;
        return { screen: window.windsurf.screen, state: i.state, kn: i.speed / 0.514444, planing: !!i.planing, air: !!i.airborne, crash: i.crash ?? null, twa: i.twa * 180 / Math.PI };
      }, { ms: 1000 / fps, blind: t < -(shot.drawn ?? 1) });
      if (f % Math.round(fps / 2) === 0) trace.push({ t: +t.toFixed(2), ...s, kn: +s.kn.toFixed(1), twa: +s.twa.toFixed(0) });
      if (t >= -1e-9) await page.screenshot({ path: path.join(dir, `${String(Math.round(t * fps)).padStart(5, '0')}.jpg`), type: 'jpeg', quality: 95 });
      if (s.screen !== 'play') { errors.push(`screen became ${s.screen} at ${t.toFixed(2)} s`); break; }
    }
    await page.close();
    const entry = { shot: n, name: shot.name, seconds: (Date.now() - began) / 1000, frames: fs.readdirSync(dir).length, errors, trace };
    log.push(entry); if (errors.length) bad = 1;
    console.log(`shot ${n} ${shot.name}: ${entry.frames} frames in ${entry.seconds.toFixed(0)} s${errors.length ? ' ERRORS ' + errors.slice(0, 3).join(' | ') : ''}`);
  }
  await browser.close(); server.close();
  const list = path.join(frameDir, 'list.txt'), clips = [];
  for (const n of pick) {
    const dir = path.join(frameDir, String(n).padStart(2, '0')), clip = dir + '.mp4';
    const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(fps), '-i', path.join(dir, '%05d.jpg'), '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', clip], { stdio: 'inherit' });
    if (r.status) process.exit(1); clips.push(clip);
  }
  fs.writeFileSync(list, clips.map((c) => `file '${path.resolve(c)}'`).join('\n'));
  const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', outFile], { stdio: 'inherit' });
  fs.writeFileSync(logFile, JSON.stringify(log, null, 1));
  console.log(`${outFile}: ${(fs.statSync(outFile).size / 1e6).toFixed(1)} MB`);
  process.exit(r.status || bad);
})().catch((e) => { console.error(e); process.exit(1); });
