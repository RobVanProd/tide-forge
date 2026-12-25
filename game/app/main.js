// Page entry: loads the modules, owns the loop and the screens. The simulation advances in fixed
// 1/60 s steps; the picture is drawn after them. Everything optional may be missing.
import { KNOT, clamp } from '../sim/math.js';
import { InputMapper, bindInput } from './input.js';
import { CameraRig, project } from './camera.js';
import { Hud, Coach, UNITS, fmtSpeed, fmtTime, fmtDelta, forceName } from './hud.js';
import { MODE_LIST, createMode, planSlalom, swellSlope } from './modes.js';
import { createStore, cleanSettings, QUALITIES } from './store.js';

export const STEP = 1 / 60;
const MAX_STEPS = 4;

/** Real time -> number of fixed steps. On a 60 Hz display timer jitter would give 0 or 2
 *  steps now and then; keeping the last count while the debt stays under 0.75 step avoids it. */
export class FrameClock {
  constructor() { this.debt = 0; this.last = 1; this.dropped = 0; }
  reset() { this.debt = 0; }
  tick(dt) {
    this.debt += Math.max(0, dt) / STEP;
    let n = Math.floor(this.debt + 0.25);
    if (dt > 0.75 * STEP && Math.abs(this.debt - this.last) < 0.75) n = this.last;
    n = Math.max(0, n);
    if (n > MAX_STEPS) { this.dropped += n - MAX_STEPS; n = MAX_STEPS; this.debt = n; } // slow motion, not a spiral
    this.debt -= n; this.last = n;
    return n;
  }
}

/** Steps the picture quality down when frames stay slow. A level that failed is not tried again: it
 *  would only flicker. The exception: when even the lowest level draws no faster than the first slow
 *  one, drawing is not what holds the frames back (a display or browser capped at 30 Hz), so the
 *  level from before comes back and stays. DESIGN CHOICE: slow is a median above 25 ms in two windows
 *  of 90 frames or 4 s, faster is by a tenth. */
export class QualityGovernor {
  constructor(levels, start = 0) { this.levels = levels; this.i = start; this.reset(); }
  get level() { return this.levels[this.i]; }
  /** Forget what was measured and judge from the present level. */
  reset() { this.start = this.i; this.first = 0; this.settled = false; this.before = 0; this.#clear(); }
  #clear() { this.times = []; this.sum = 0; this.bad = 0; }
  /** Takes the time since the last frame; returns true when the level has changed. */
  frame(ms) {
    if (this.settled) return false;
    const slept = ms > 1000 && this.before < 500; // one long gap is a tab that slept, a row of them is a slow picture
    this.before = ms;
    if (slept) { this.#clear(); return false; }
    this.times.push(ms); this.sum += ms;
    if (this.times.length < 90 && this.sum < 4000) return false;
    const median = this.times.sort((a, b) => a - b)[this.times.length >> 1];
    this.times = []; this.sum = 0;
    if (median <= 25) { this.bad = 0; this.first = 0; this.start = this.i; return false; } // this level is fast enough
    if (++this.bad < 2) return false;
    this.bad = 0; this.first ||= median;
    if (this.i < this.levels.length - 1) { this.i++; return true; }
    this.settled = true;
    if (median <= 0.9 * this.first || this.i === this.start) return false;
    this.i = this.start;
    return true;
  }
}
export const LEVELS = [
  { quality: 'high', scale: 1 }, { quality: 'medium', scale: 1 }, { quality: 'medium', scale: 0.8 },
  { quality: 'low', scale: 0.8 }, { quality: 'low', scale: 0.6 }, { quality: 'low', scale: 0.45 },
];

const $ = (id) => document.getElementById(id);
const SHOTS = { start: 'horn', mark: 'mark', step: 'mark', record: 'mark' };
const NAMES = { spray: 'spray', markers: 'buoys', arrows: 'force arrows', audio: 'sound' };
/** What the coach tells the player to use to open the sail. With expert controls the arrows move the
 *  rig instead, and the trigger sheets in, so opening the sail means letting it go. */
export const easeWords = (device, expert = false) => (expert ? { keys: 'S', pad: 'let the right trigger go', touch: 'slide down' } : { keys: 'down arrow', pad: 'right trigger', touch: 'slide down' })[device];
const VENUE_TEXT = {
  lagoon: 'Flat water behind a sandbar. The place for speed and first tries.',
  bay: 'Open water with short, steep chop.',
  reef: 'Swell breaks on a shelf. The place for jumps and wave rides.',
};
const TIMES = { morning: 'Morning', noon: 'Midday', afternoon: 'Afternoon', sunset: 'Evening' };
const CONTROLS = [
  ['Steer', 'Left, right or A, D', 'Left stick'], ['Open the sail', 'Hold down or S', 'Right trigger'],
  ['Pump, or jump when planing', 'Space', 'A'], ['Gybe', 'G', 'B'], ['Tack', 'T', 'X'],
  ['Weight back, forward', 'Q or Shift, E', 'Left stick down, up'], ['Camera', 'C', 'Y'], ['Show forces', 'F', 'LB'],
  ['Pause', 'P or Esc', 'Start'], ['Restart', 'R', 'Back'], ['Sound', 'M', ''], ['This list', 'H', 'RB'],
];
const EXPERT_CONTROLS = [
  ['Press the rail', 'Left, right or A, D', 'Left stick'], ['Sheet in, out', 'W, S', 'Right trigger'],
  ['Rig forward, back', 'Up, down', 'Right stick up, down'],
];

export class App {
  constructor(hot) {
    this.store = createStore();
    this.settings = hot?.settings ? cleanSettings(hot.settings) : this.store.settings();
    this.hot = hot; this.screen = 'load'; this.world = null; this.views = {};
    this.mapper = new InputMapper(); this.coach = new Coach(); this.clock = new FrameClock();
    this.hud = new Hud($('hud')); this.last = 0; this.dirty = true; this.count = 0;
    this.motion = matchMedia('(prefers-reduced-motion: reduce)');
    this.coarse = matchMedia('(pointer: coarse)').matches;
    this.rig = new CameraRig({ mode: this.settings.camera });
    this.applyPrefs();
  }

  // ---- loading ----------------------------------------------------------------------------
  async load() {
    const parts = {
      world: ['../sim/world.js', 'Loading the sea', true], venue: ['../sim/venue.js', 'Loading the places', true],
      kits: ['../sim/kits.js', 'Rigging the boards', true], renderer: ['../render/renderer.js', 'Setting up the light', true],
      craftView: ['../render/craftView.js', 'Rigging the boards', true], spray: ['../render/spray.js', 'Setting up the light'],
      markers: ['../render/markers.js', 'Laying the buoys'], arrows: ['../render/forceArrows.js', 'Laying the buoys'],
      audio: ['./audio.js', 'Tuning the wind'],
    };
    const probe = document.createElement('canvas').getContext('webgl2');
    if (!probe) throw new Fault('This browser or device does not offer WebGL 2, which draws the sea. Try a current browser, or turn on hardware acceleration in its settings.');
    probe.getExtension('WEBGL_lose_context')?.loseContext();
    let done = 0; const total = Object.keys(parts).length + 2, missing = [];
    const tick = (text) => { $('loadtext').textContent = text; $('loadbar').style.setProperty('--v', (++done / total).toFixed(3)); };
    const mod = {};
    await Promise.all(Object.entries(parts).map(async ([k, [path, text, needed]]) => {
      try { mod[k] = await import(path); tick(text); } catch (e) {
        if (needed) throw new Fault('A file of the simulator did not load.', `${path}\n${e?.message ?? e}`);
        missing.push(k); console.warn('optional module missing', path, e);
      }
    }));
    this.mod = mod; this.missing = missing;
    // Stored names of places and boards this version does not have would stop every start.
    Object.assign(this.settings, cleanSettings(this.settings, { mode: MODE_LIST.map((m) => m.id), venue: Object.keys(mod.venue.venues), board: Object.keys(mod.kits.BOARDS), quality: QUALITIES, time: mod.renderer.Renderer.timesOfDay, sail: mod.kits.SAILS.map((o) => o.area) }));
    await this.loadBoards(); tick('Setting up the light');
    const start = this.settings.quality === 'auto' ? (this.coarse ? 2 : (navigator.hardwareConcurrency ?? 4) >= 8 ? 0 : 1) : 0;
    this.governor = new QualityGovernor(LEVELS, start);
    const canvas = $('view');
    this.renderer = await mod.renderer.Renderer.create(canvas, { quality: this.drawn = this.level.quality, base: './' });
    const gl = this.renderer.gl ?? canvas.getContext('webgl2');
    const makers = {
      craft: () => mod.craftView.createCraftView(gl, './'), markers: () => mod.markers?.createMarkers(gl, './'),
      spray: () => mod.spray?.createSpray(gl), arrows: () => mod.arrows?.createForceArrows(gl),
    };
    const add = async (name) => {
      try { const v = await makers[name](); if (v) { this.views[name] = v; this.renderer.add(v); } } catch (e) { if (!missing.includes(name)) missing.push(name); console.warn(`${name} is not available`, e); }
    };
    for (const name of Object.keys(makers)) await add(name);
    if (missing.length) { $('notice').textContent = `Not loaded: ${missing.map((m) => NAMES[m] ?? m).join(', ')}. The rest works.`; $('notice').hidden = false; }
    if (!this.views.craft) throw new Fault('The board and the rider could not be drawn.', missing.join('\n'));
    // The renderer rebuilds itself when the driver gives the picture back; if it does not, say so.
    const gone = () => this.fail('The graphics driver stopped the picture. Your records are kept.', '');
    let wait = 0;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); if (this.screen === 'play') this.show('pause'); clearTimeout(wait); wait = setTimeout(gone, 5000); });
    this.renderer.onrestored = async () => {
      clearTimeout(wait);
      // Views without a restore() were dropped: make them again.
      for (const name of Object.keys(this.views)) if (!this.renderer.views.includes(this.views[name])) { delete this.views[name]; await add(name); }
      if (!this.views.craft) return gone();
      this.views.craft.setKit?.(this.kit); this.syncMarkers(true); this.applyPrefs();
    };
    tick('Ready');
  }
  get level() { return this.settings.quality === 'auto' ? this.governor.level : { quality: this.settings.quality, scale: 1 }; }

  /** Station tables of every board in the catalogue; a board without its file is left out. */
  async loadBoards() {
    const { BOARDS } = this.mod.kits, why = [];
    this.boards = {}; this.tables = {};
    await Promise.all(Object.keys(BOARDS).map(async (id) => {
      const path = `assets/baked/${id}.json`;
      try {
        const r = await fetch('./' + path);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        this.tables[id] = await r.json();
      } catch (e) { why.push(`${path}\n${e.message}`); }
    }));
    for (const id of Object.keys(BOARDS)) if (this.tables[id]) this.boards[id] = BOARDS[id];
    if (!Object.keys(this.boards).length) throw new Fault('The board files did not load.', why.join('\n'));
    if (why.length) console.warn('boards left out:', why.join('; '));
  }
  /** Rule-of-thumb kit for the wind and the rider; a board picked by hand keeps its own sail range. */
  suggested() {
    const s = this.settings, { defaultsFor, SAILS } = this.mod.kits, d = defaultsFor(s.windKn * KNOT, s.rider), ids = Object.keys(this.boards);
    const own = this.boards[d.board] ? d.board : ids[0], board = this.boards[s.board] ? s.board : own;
    const [lo, hi] = this.boards[board].sails, fits = SAILS.map((o) => o.area).filter((a) => a >= lo - 0.05 && a <= hi + 0.05);
    const sail = fits.length ? fits.reduce((a, b) => (Math.abs(b - d.wanted) < Math.abs(a - d.wanted) ? b : a)) : d.sail;
    return { board: own, sail, fin: board === d.board ? d.fin : this.boards[board].fin };
  }
  gear() { const s = this.settings, d = this.suggested(); return { board: this.boards[s.board] ? s.board : d.board, sail: s.sail ?? d.sail, fin: d.fin }; }
  makeKit() { const g = this.gear(); return this.mod.kits.makeKit({ board: this.tables[g.board], fin: g.fin, sail: g.sail, rider: this.settings.rider }); }

  // ---- world ------------------------------------------------------------------------------
  build({ idle = false, at = null } = {}) {
    const { World } = this.mod.world, s = this.settings, venue = this.mod.venue.venues[s.venue];
    const wind = venue.defaultWind, spawn = venue.spawn, U10 = s.windKn * KNOT;
    const base = { venue: s.venue, windKn: s.windKn, dirTo: wind.dirTo, side: spawn.side, x: spawn.x, y: spawn.y, depth: venue.depth, contains: venue.contains };
    const pose = { x: spawn.x, y: spawn.y, twa: spawn.twa, side: spawn.side };
    let plan = null;
    if (!idle && s.mode === 'slalom') { plan = planSlalom(base); pose.side = plan.side; pose.twa = plan.twa; }
    if (at) Object.assign(pose, at);
    // Runs against the clock always meet the same sea and gusts, so a ghost is a fair rival.
    const seed = s.mode === 'slalom' || idle ? 7 : 1 + Math.floor(Math.random() * 1e6);
    const swell = venue.defaultSwell ? { ...venue.defaultSwell, Hs: s.swellHs } : null;
    const own = s.balance ? '' : '.unaided'; // records without the balance help are kept apart
    this.kit = this.makeKit();
    this.world?.dispose?.();
    this.world = new World({ seed, venue, U10, windDirTo: wind.dirTo, gustiness: s.gust, swell, kit: this.kit, aid: s.balance ? 1 : 0, ...pose });
    this.world.timeOfDay = s.time;
    this.venue = venue; this.dirTo = wind.dirTo; this.idleSide = pose.side;
    this.rig.swellDir = swell?.dirTo ?? venue.shoreDir; this.rig.reset();
    this.views.craft.setKit?.(this.kit);
    this.renderer.setWorld(this.world);
    this.mode = createMode(idle ? 'free' : s.mode, { ...base, ...pose, plan, best: (k) => this.store.best(k + own), save: (k, v) => this.store.saveBest(k + own, v) });
    this.syncMarkers(true); this.coach.reset(); this.hud.reset(); this.mapper.neutral(); this.clock.reset(); this.count = 0;
    this.slope = 0; this.ended = 0; this.dirty = true;
  }
  syncMarkers(force) {
    const m = this.views.markers, v = this.mode.view;
    if (!m) return;
    if (force || this.buoys !== v.buoys) { this.buoys = v.buoys; m.setBuoys(v.buoys); }
    if (force || this.ghost !== v.ghost) { this.ghost = v.ghost; m.setGhost(v.ghost); }
    m.ghostTime = v.ghostTime;
  }

  // ---- one step of the simulation and the game rules ----------------------------------------
  advance(command) {
    const { world, mode } = this;
    world.step(command); this.mapper.stepped(); this.count++;
    const { info, pose } = world.craft, p = pose.board.p;
    if (this.screen !== 'play') return;
    // The slope needs two looks at the sea, so it is refreshed at 15 Hz only.
    if (mode.id === 'wave' && this.count % 4 === 0) this.slope = swellSlope(world.sea, p[0], p[1], info.t, this.rig.swellDir);
    const s = this.sample ??= {};
    s.t = info.t; s.x = p[0]; s.y = p[1]; s.speed = info.speed; s.course = info.course; s.heading = info.heading;
    s.side = pose.sail?.side ?? 1; s.power = command.override?.sheet ?? command.power; s.info = info; s.slope = this.slope; s.along = info.speed * Math.cos(info.course - this.rig.swellDir);
    mode.device = this.mapper.device; mode.expert = this.mapper.expert;
    mode.update(s, STEP);
    for (const e of mode.drain()) { this.hud.say(e); if (SHOTS[e.key]) this.audio?.shot(SHOTS[e.key]); }
    for (const e of this.coach.update(info, STEP, { ease: easeWords(this.mapper.device, this.mapper.expert) })) if (!(mode.id === 'wave' && e.key === 'air')) this.hud.say(e);
    if (this.count % 20 === 0) this.edges(p, info);
    if (mode.view.result && !this.ended) { this.ended = info.t; this.audio?.shot('finish'); }
    if (this.ended && info.t - this.ended > 1.2 && this.ended !== Infinity) { this.ended = Infinity; this.show('result'); }
  }
  /** Shore and limits of the place. Running ashore ends the run: a labelled game rule. */
  edges(p, info) {
    const { venue } = this, ahead = 6 * Math.max(info.speed, 2), c = Math.cos(info.course), n = Math.sin(info.course);
    if (venue.depth(p[0], p[1]) < 0.35) { this.ended = Infinity; this.ashore = true; this.show('result'); return; }
    if (venue.depth(p[0] + c * ahead, p[1] + n * ahead) < 0.6) this.edge('shallow', 'Shallow water ahead: turn back', info.t);
    else if (venue.contains && !venue.contains(p[0], p[1], 40)) this.edge('limit', 'This is the edge of the water: turn back', info.t);
  }
  edge(key, text, t) { if (t - (this.warned ?? -99) > 6 || t < this.warned) { this.warned = t; this.hud.say({ key, text, tone: 'bad' }); } }

  // ---- frame ------------------------------------------------------------------------------
  frame(now) {
    requestAnimationFrame((t) => this.frame(t));
    const real = clamp((now - this.last) / 1000, 0, 0.25), ms = now - this.last; this.last = now;
    if (document.hidden || this.screen === 'fault' || !this.world) return;
    try {
      this.pads.readPad();
      const command = this.mapper.poll(real);
      for (const a of this.mapper.take()) this.act(a);
      const live = this.screen === 'play' || this.screen === 'setup';
      const n = live ? this.clock.tick(real) : 0;
      if (this.screen === 'setup') this.autopilot();
      for (let i = 0; i < n && (this.screen === 'play' || this.screen === 'setup'); i++) this.advance(this.screen === 'play' ? command : this.idle);
      if (live && this.settings.quality === 'auto' && this.governor.frame(ms)) this.applyQuality(true);
      if (n || this.dirty) this.draw(n * STEP);
      if (this.screen === 'play') this.audio?.update(this.world, this.rig, n * STEP);
    } catch (e) { console.error(e); this.fail('The simulation stopped because of an error.', String(e?.stack ?? e)); }
  }
  draw(dt) {
    this.dirty = false;
    const { rig, world, renderer, hud, mode, views } = this, idle = this.screen === 'setup', w = innerWidth, h = innerHeight;
    rig.aspect = w / h;
    rig.update(world, dt, idle ? { idle: true, shift: this.shift() } : undefined);
    this.syncMarkers(false);
    renderer.render(rig, dt);
    if (idle) return;
    const { info, pose } = world.craft, p = pose.board.p, labels = [];
    hud.update({ info, sail: pose.sail, dirTo: this.dirTo, mode, meter: mode.meter, x: p[0], y: p[1], dt });
    const put = (point, text, tone) => { const o = project(rig, point, w, h); if (o && o.x > 8 && o.x < w - 8 && o.y > 8 && o.y < h - 8) labels.push({ x: o.x, y: o.y, text, tone }); };
    if (views.arrows?.enabled) for (const it of views.arrows.items) if (it.shown) {
      const l = it.N || 1;
      put([it.tip[0] + it.F[0] / l * 0.3, it.tip[1] + it.F[1] / l * 0.3, it.tip[2] + it.F[2] / l * 0.3], `${forceName(it.name)} ${Math.round(it.N / 10) * 10} N`, 'force');
    }
    for (const b of views.markers?.buoys ?? []) if (b.label && b.z !== null && Math.hypot(b.x - p[0], b.y - p[1]) < 700) put([b.x, b.y, b.z + (b.active ? 3.7 : 1.9)], b.label, b.active ? 'mark' : 'force');
    hud.setLabels(labels);
  }
  /** Keep the board clear of the setup panel. */
  shift() {
    const r = $('setup').getBoundingClientRect(), w = innerWidth, h = innerHeight;
    return r.width < w * 0.9 ? [r.width / 2 / h, -0.08] : [0, (h - r.top) / 2 / h + 0.02];
  }
  /** Behind the setup screen the pilot reaches back and forth past the start. */
  autopilot() {
    const { venue, world } = this, p = world.craft.pose.board.p, c = this.idle ??= { steer: 0, twa: 0, side: null, power: 1, weight: 0, gybe: false, tack: false, pump: false, jump: false, override: null };
    const { info } = world.craft, dx = p[0] - venue.spawn.x, dy = p[1] - venue.spawn.y;
    const away = Math.cos(info.course) * dx + Math.sin(info.course) * dy > 0;
    c.twa = venue.spawn.twa; c.pump = !info.planing && info.speed < 4;
    const r = Math.hypot(dx, dy);
    if (r > 200 && away && world.craft.pose.sail.side === this.idleSide) this.idleSide = -this.idleSide;
    c.side = this.idleSide;
    if (r > 420 || venue.depth(p[0], p[1]) < 0.5) this.build({ idle: true }); // the gybe did not work out
  }

  // ---- screens ----------------------------------------------------------------------------
  show(name) {
    const from = this.screen;
    this.screen = name; document.body.dataset.screen = name;
    for (const id of ['load', 'setup', 'pause', 'result', 'help']) $(id).hidden = id !== name;
    $('hud').hidden = name === 'setup' || name === 'load' || (name === 'help' && from === 'setup');
    $('veil').hidden = !['pause', 'result', 'help'].includes(name);
    if (name === 'help') this.back = from;
    if (name === 'result') this.fillResult();
    if (name !== 'play') { this.mapper.releaseAll(); this.audio?.pause(true); }
    // A gamepad is read on every screen: B or X pressed in a dialog is not a gybe or tack.
    else { this.mapper.stepped(); this.clock.reset(); this.audio?.pause(false); }
    // The preferences are one set of controls that moves between setup and pause.
    const prefs = $('prefs');
    if (name === 'pause') $('prefslot').append(prefs); else if (name === 'setup') $('prefsbox').append(prefs);
    if (this.views.arrows) this.views.arrows.enabled = this.settings.arrows && name !== 'setup';
    this.dirty = true;
    if (name === 'pause' || name === 'result' || name === 'help') $(name).scrollTop = 0; // or it opens where it was left
    if (name === 'play') $('view').focus({ preventScroll: true });
    // The result comes up by itself, often with Space held for a jump: on 'Go again' that would skip it.
    else if (name === 'result') $(name).focus({ preventScroll: true });
    else if (name !== 'setup' && name !== 'load') $(name).querySelector('.primary')?.focus({ preventScroll: true });
  }
  begin() { this.build(); this.ashore = false; this.show('play'); }
  act(a) {
    const s = this.settings, play = this.screen === 'play';
    if (a === 'pause' && this.mapper.device === 'pad' && (this.screen === 'setup' || this.screen === 'result')) this.guard(() => this.begin()); // Start on a gamepad
    else if (a === 'pause') { if (play) this.show('pause'); else if (this.screen === 'pause') this.show('play'); else if (this.screen === 'help') this.show(this.back ?? 'setup'); }
    else if (a === 'resume' || a === 'keep') { if (a === 'keep') { this.keepSailing(); } this.show('play'); }
    else if (a === 'restart') { if (this.screen !== 'setup' && this.screen !== 'help') this.begin(); }
    else if (a === 'setup') { this.build({ idle: true }); this.fillForm(); this.show('setup'); }
    else if (a === 'help') { if (this.screen === 'help') this.show(this.back ?? 'setup'); else this.show('help'); }
    else if (a === 'closehelp') this.show(this.back === 'play' ? 'play' : this.back ?? 'setup');
    else if (a === 'camera' && play) { this.hud.say({ key: 'camera', text: `Camera: ${this.rig.next().toLowerCase()}`, tone: 'info' }); s.camera = this.rig.mode; this.save(); }
    else if (a === 'arrows' && play) { s.arrows = !s.arrows; this.applyPrefs(); this.save(); }
    else if (a === 'mute') { s.sound = !s.sound; this.applyPrefs(); this.save(); if (play) this.hud.say({ key: 'mute', text: s.sound ? 'Sound on' : 'Sound off', tone: 'info' }); }
    else if (a === 'fullscreen') this.fullscreen();
  }
  keepSailing() {
    const old = this.mode;
    this.mode = createMode('free', {}); this.mode.meter = old.meter; this.syncMarkers(true);
  }
  fullscreen() {
    const no = () => { $('fs').textContent = 'Full screen is not allowed here'; };
    try { const p = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(); p?.catch?.(no); } catch { no(); }
  }
  fail(text, more) { this.audio?.pause(true); this.screen = 'fault'; $('h-fault').textContent = 'The simulator stopped'; window.showFault(text, more); }

  fillResult() {
    const r = this.mode.view.result, rows = [];
    $('r-keep').hidden = this.ashore;
    if (this.ashore) {
      $('h-result').textContent = 'You ran ashore'; $('r-main').textContent = ''; $('r-text').textContent = 'The fin needs about half a metre of water. Start again from deep water.';
      $('r-rows').replaceChildren(); return;
    }
    $('h-result').textContent = r.title; $('r-text').textContent = r.text ?? (r.delta != null ? `${fmtDelta(r.delta)} s against your best` : '');
    $('r-main').textContent = r.time != null ? `${fmtTime(r.time)} s` : r.points != null ? `${r.points} points` : '';
    if (r.points != null) rows.push(['Best session', `${r.record} points`]);
    r.splits?.forEach((t, i) => rows.push([`Buoy ${i + 1}`, fmtTime(t) + (r.refSplits?.[i] ? ` (${fmtDelta(t - r.refSplits[i])})` : '')]));
    if (r.rows) rows.push(...r.rows);
    const { unit } = this.settings;
    if (this.mode.meter.best2 > 0) rows.push(['Best 2 s', `${fmtSpeed(this.mode.meter.best2, unit)} ${UNITS[unit].name}`]);
    $('r-rows').replaceChildren(...rows.map(([a, b]) => { const d = document.createElement('div'), t = document.createElement('dt'), v = document.createElement('dd'); t.textContent = a; v.textContent = b; d.append(t, v); return d; }));
  }

  // ---- settings ---------------------------------------------------------------------------
  save() { this.store.saveSettings(this.settings); }
  applyPrefs() {
    const s = this.settings;
    this.hud.unit = s.unit; this.mapper.expert = s.expert; if (!s.expert) this.mapper.command.override = null;
    this.rig.calm = s.calm ?? this.motion.matches;
    if (this.views.arrows) this.views.arrows.enabled = s.arrows && this.screen !== 'setup';
    document.querySelector('#bar [data-act=arrows]').setAttribute('aria-pressed', String(s.arrows));
    this.audio?.mute(!s.sound); this.audio?.volume(s.volume);
    this.dirty = true;
  }
  applyQuality(auto = false) {
    const { quality, scale } = this.level;
    if (this.drawn !== quality) { this.drawn = quality; this.renderer.setQuality(quality); }
    this.fit();
    if (auto) console.info(`picture quality set to ${quality}, scale ${scale}`);
  }
  fit() { this.renderer.resize(innerWidth, innerHeight, Math.min(devicePixelRatio || 1, 2) * this.level.scale); this.dirty = true; }
  touchMode(on) { document.body.classList.toggle('touch', on); if (on) this.mapper.device = 'touch'; }

  bind() {
    this.pads = bindInput(this.mapper, { stick: $('t-stick'), sheet: $('t-sheet'), pump: $('t-pump'), gybe: $('t-gybe'), tack: $('t-tack') }, { isPlaying: () => this.screen === 'play' });
    this.touchMode(this.settings.touch ?? this.coarse);
    addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch' && this.settings.touch === null) this.touchMode(true); }, true);
    let lifted = null, at = 0;
    // A second finger makes no click, and the first one is on the steering zone: take its lift for one.
    document.addEventListener('pointerup', (e) => {
      const b = e.pointerType === 'touch' && !e.isPrimary && document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-act]');
      if (b && b.contains(e.target)) { lifted = b; at = e.timeStamp; press(b); }
    });
    document.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (b && !(b === lifted && e.timeStamp - at < 300)) press(b); // should a browser send both, once is enough
    });
    const press = (b) => {
      this.act(b.dataset.act);
      if (this.screen === 'play') this.audio?.start(); // sound may only begin inside a click
      if (this.screen === 'play') b.blur(); // or the space bar would press it again
    };
    // On the click, not on the form's submit: a sandboxed frame may drop submissions. Enter in a field clicks it too.
    $('start').addEventListener('click', (e) => { e.preventDefault(); this.guard(() => this.begin()); if (this.screen === 'play') this.audio?.start(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden && this.screen === 'play') this.show('pause'); this.clock.reset(); });
    addEventListener('resize', () => this.fit());
    this.motion.addEventListener('change', () => this.applyPrefs());
    this.form();
  }
  form() {
    const s = this.settings, form = $('form');
    const radio = (name, id, text) => `<label><input type="radio" name="${name}" value="${id}" id="f-${name}-${id}">${text}</label>`;
    $('modes').insertAdjacentHTML('beforeend', `<div>${MODE_LIST.map((m) => radio('mode', m.id, m.name)).join('')}</div><p id="modetext"></p>`);
    const names = { lagoon: 'Lagoon', bay: 'Bay', reef: 'Reef' };
    $('venues').insertAdjacentHTML('beforeend', `<div>${Object.keys(this.mod.venue.venues).filter((id) => names[id]).map((id) => radio('venue', id, names[id])).join('')}</div><p id="venuetext"></p>`);
    const opt = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; return o; };
    const times = this.renderer.timesOfDay ?? this.renderer.constructor.timesOfDay ?? [];
    $('timefield').hidden = !times.length;
    $('f-time').append(...times.map((t) => opt(t, TIMES[t] ?? t)));
    $('keys').innerHTML = CONTROLS.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('') + '<tr><th colspan="3">Expert controls</th></tr>' + EXPERT_CONTROLS.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
    const rebuild = new Set(['venue', 'time', 'board', 'sail', 'windKn', 'swellHs']);
    let timer = 0;
    document.addEventListener('input', (e) => {
      const t = e.target, k = (t.name || t.id.replace(/^f-/, ''));
      if (!(k in s)) return;
      if (t.type === 'checkbox') s[k] = t.checked;
      else if (k === 'sail' || k === 'board') s[k] = t.value === 'auto' ? null : k === 'sail' ? Number(t.value) : t.value;
      else s[k] = t.type === 'range' ? Number(t.value) : t.value;
      if (k === 'mode' && s.mode === 'wave') s.venue = 'reef';
      if (k === 'venue' && s.mode === 'wave' && s.venue !== 'reef') s.mode = 'free';
      this.fillForm(); this.applyPrefs(); this.save();
      if (k === 'quality') { this.governor.reset(); this.applyQuality(); }
      if (this.screen === 'setup' && (rebuild.has(k) || k === 'mode')) { clearTimeout(timer); timer = setTimeout(() => { if (this.screen === 'setup') this.guard(() => this.build({ idle: true })); }, 350); }
    });
    form.addEventListener('submit', (e) => e.preventDefault());
  }
  guard(fn) { try { fn(); } catch (e) { console.error(e); this.fail('The simulation could not start with these settings.', String(e?.stack ?? e)); } }
  fillForm() {
    const s = this.settings, set = (id, v) => { const e = $(id); if (e && e.value !== String(v)) e.value = v; }, out = (id, v) => { $(id).textContent = v; };
    for (const [n, v] of [['mode', s.mode], ['venue', s.venue]]) { const e = $(`f-${n}-${v}`); if (e) e.checked = true; }
    for (const k of ['windKn', 'gust', 'swellHs', 'rider', 'quality', 'unit', 'time']) set('f-' + k, s[k]);
    $('f-sound').checked = s.sound; $('f-volume').disabled = !s.sound; set('f-volume', s.volume); $('f-expert').checked = s.expert; $('f-balance').checked = s.balance; $('f-calm').checked = s.calm ?? this.motion.matches;
    const d = this.suggested(), { SAILS } = this.mod.kits;
    const fill = (id, value, list) => {
      const e = $(id), sig = JSON.stringify(list);
      if (e.dataset.sig !== sig) { e.dataset.sig = sig; e.replaceChildren(...list.map(([v, t]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; return o; })); }
      e.value = value;
    };
    fill('f-board', this.boards[s.board] ? s.board : 'auto', [['auto', `Auto: ${this.boards[d.board].name}`], ...Object.entries(this.boards).map(([id, b]) => [id, b.name])]);
    fill('f-sail', s.sail === null ? 'auto' : String(s.sail), [['auto', `Auto: ${d.sail.toFixed(1)} m²`], ...SAILS.map((o) => [String(o.area), `${o.area.toFixed(1)} m²`])]);
    out('modetext', MODE_LIST.find((m) => m.id === s.mode)?.text ?? ''); out('venuetext', VENUE_TEXT[s.venue] ?? '');
    out('o-windKn', `${fmtSpeed(s.windKn * KNOT, s.unit, 0)} ${UNITS[s.unit].name}`); out('o-rider', `${s.rider} kg`); out('o-swellHs', `${s.swellHs.toFixed(1)} m`);
    out('o-gust', s.gust === 0 ? 'None' : s.gust < 0.9 ? 'Light' : s.gust < 1.2 ? 'Natural' : 'Strong');
    out('moreline', `${s.rider} kg${s.venue === 'reef' ? `, ${s.swellHs.toFixed(1)} m swell` : ''}`);
    $('swellfield').hidden = s.venue !== 'reef';
  }

  async run() {
    await this.load();
    this.bind(); this.applyQuality();
    try { this.audio = wrapAudio(this.mod.audio); } catch (e) { console.warn('no sound', e); }
    this.applyPrefs(); this.fillForm();
    const h = this.hot;
    if (h?.playing && h.at) { this.build({ at: h.at }); this.show('play'); this.show('pause'); } else { this.build({ idle: true }); this.show('setup'); }
    this.last = performance.now();
    requestAnimationFrame((t) => this.frame(t));
  }
  /** State for a reload of the page in place. */
  snapshot() {
    const playing = ['play', 'pause', 'help'].includes(this.screen) && !$('hud').hidden, c = this.world?.craft;
    return { settings: this.settings, playing, at: playing && c ? { x: c.pose.board.p[0], y: c.pose.board.p[1], twa: Math.max(0.9, c.info.twa), side: c.pose.sail.side } : null };
  }
}
class Fault extends Error { constructor(message, more = '') { super(message); this.more = more; } }

/** audio.js is optional and starts only inside a click; every call is safe without it. */
export function wrapAudio(mod) {
  const make = mod?.createAudio;
  if (!make) return null;
  const a = make(), call = (f, ...x) => { try { const p = a[f]?.(...x); p?.catch?.(() => {}); } catch (e) { console.warn('sound', e); } };
  return {
    start: () => call('start'), pause: (p) => call('setPaused', p), mute: (m) => call('setMuted', m), volume: (v) => call('setVolume', v),
    update: (world, camera, dt) => call('update', world, camera, dt), shot: (name) => call('oneShot', name),
  };
}

async function boot(hot) {
  const app = window.windsurf = new App(hot ?? {});
  window.claude?.hot?.snapshot?.(() => app.snapshot());
  try { await app.run(); } catch (e) {
    console.error(e);
    window.showFault(e instanceof Fault ? e.message : 'The simulator could not start.', e instanceof Fault ? e.more : String(e?.stack ?? e));
  }
}
if (globalThis.document) { const hot = window.claude?.hot; if (hot?.ready) hot.ready(boot); else boot(hot?.data ?? {}); }
