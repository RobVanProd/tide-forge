// Heads-up display. The formatting functions and the Coach are pure and tested in Node;
// class Hud only writes their results into the elements of index.html.
import { DEG, KNOT, clamp, wrapPi } from '../sim/math.js';

const MINUS = '−';
export const UNITS = { kn: { k: 1 / KNOT, name: 'kn' }, kmh: { k: 3.6, name: 'km/h' } };
export const speedIn = (ms, unit) => ms * (UNITS[unit] ?? UNITS.kn).k;
/** m/s -> '14.3'. Not a number, or no value yet, gives an en dash. */
export const fmtSpeed = (ms, unit = 'kn', digits = 1) => (Number.isFinite(ms) ? speedIn(Math.max(0, ms), unit).toFixed(digits) : '–');
/** Records: zero means none yet. */
export const fmtBest = (ms, unit = 'kn') => (ms > 0 ? fmtSpeed(ms, unit) : '–');
/** Seconds -> '7.42' or '1:07.42'; rounds first so 59.996 becomes 1:00.00. */
export const fmtTime = (s, digits = 2) => {
  if (!Number.isFinite(s)) return '–';
  const k = 10 ** digits, n = Math.round(Math.abs(s) * k), m = Math.floor(n / (60 * k)), r = ((n - m * 60 * k) / k).toFixed(digits);
  return (s < 0 && n ? MINUS : '') + (m ? `${m}:${r.padStart(digits ? 3 + digits : 2, '0')}` : r);
};
export const fmtDelta = (s) => (s < 0 ? MINUS : '+') + Math.abs(s).toFixed(2);
export const fmtDist = (m) => (m < 1000 ? `${Math.round(m / 5) * 5} m` : `${(m / 1000).toFixed(1)} km`);
export const fmtDeg = (rad) => `${Math.round(rad / DEG)}°`;
/** Clockwise screen angle (degrees, 0 = up = the bow) of a world direction. */
export const dialAngle = (dir, heading) => { const a = -wrapPi(dir - heading) / DEG; return a === 0 ? 0 : a; };
/** Apparent wind as a vector and the direction it comes from. */
export function apparent(tws, dirTo, speed, course) {
  const x = tws * Math.cos(dirTo) - speed * Math.cos(course), y = tws * Math.sin(dirTo) - speed * Math.sin(course);
  return { aws: Math.hypot(x, y), from: Math.atan2(-y, -x) };
}

// Sail bar in degrees of attack. Attached lift peaks at 18 to 20 degrees in CALIBRATION.md;
// the luff edge at 5 degrees is a DESIGN CHOICE of the display.
export const SAIL_BAR = { luff: 5, stall: 19, end: 36 };
export function sailState(aoa, luffing = 0) {
  const deg = Math.abs(aoa) / DEG;
  const word = luffing > 0.5 || deg < SAIL_BAR.luff ? 'Luffing' : deg > SAIL_BAR.stall ? 'Stalled' : 'Pulling';
  return { pos: clamp(deg / SAIL_BAR.end, 0, 1), word, tone: word === 'Pulling' ? 'good' : 'warn' };
}
/** Pull demanded over pull available. The bar ends at 130 %, yellow from 85 % (DESIGN CHOICE). */
export function holdState(h) {
  const f = Number.isFinite(h) ? Math.max(0, h) : 0;
  return { pos: clamp(f / 1.3, 0, 1), word: `${Math.min(999, Math.round(f * 100))}%`, tone: f >= 1 ? 'bad' : f > 0.85 ? 'warn' : 'good' };
}
// Below about 15 degrees the flow on a surface-piercing foil needs a trigger to ventilate
// (CALIBRATION.md), so 15 degrees is the end of the scale and the cue starts at 10 (DESIGN CHOICE).
export function finState(alpha, vent = 0) {
  const deg = Math.abs(alpha) / DEG, v = Number(vent) || 0;
  const word = v > 0.5 ? 'Let go' : v > 0.12 ? 'Air on it' : deg > 10 ? 'Near limit' : 'Grips';
  return { pos: clamp(deg / 15, 0, 1), word, tone: v > 0.5 ? 'bad' : v > 0.12 || deg > 10 ? 'warn' : 'good' };
}

const FALLS = {
  catapult: 'Catapult: the sail pulled harder than you could hold. Open it before the gust hits.',
  windward: 'Fell to windward: the wind dropped and nothing held you up. Close the sail or stand up sooner.',
  leeward: 'The sail pulled you over. Open it earlier, or point closer to the wind.',
  nosedive: 'The nose went under. Move your weight back before the trough.',
  'spinout-fall': 'The fin let go and the board slid away. Ease the back foot before you head up again.',
};
/** Turns changes in craft.info into short teaching messages, each with a rest time.
 *  DESIGN CHOICE: the limits and rest times; they only decide when a sentence is shown. */
export class Coach {
  constructor() { this.reset(); }
  reset() { this.last = new Map(); this.prev = null; this.over = 0; this.slow = 0; this.off = 0; this.air0 = null; }
  update(info, dt, key = {}) {
    const out = [], p = this.prev, t = info.t;
    const say = (id, text, tone, rest = 12) => { if (t - (this.last.get(id) ?? -1e9) >= rest) { this.last.set(id, t); out.push({ text, tone, key: id }); } };
    const sailing = info.state === 'sailing';
    if (info.finVent > 0.5 && !(p?.vent > 0.5) && sailing) say('fin', 'Fin let go: ease the back foot and sheet out a little', 'bad', 6);
    this.over = info.holdFraction > 1 && sailing ? this.over + dt : 0;
    if (this.over > 0.4) say('over', `Overpowered: open the sail${key.ease ? ` (${key.ease})` : ''} or head up a little`, 'bad', 10);
    if (info.crash && info.crash !== p?.crash) say('crash', FALLS[info.crash] ?? 'You fell. Wait for the waterstart.', 'bad', 1);
    if (info.state === 'waterstart' && p && p.state !== 'waterstart') say('water', 'Waterstart: let the sail lift you, then bear away to get going', 'info', 20);
    if (info.planing && p && !p.planing && !info.airborne) say('plane', 'Planing', 'good', 20);
    this.off = p && !info.planing && sailing && this.was ? this.off + dt : 0;
    if (info.planing) this.was = true;
    if (this.off > 1.5) { this.was = false; say('unplane', 'Off the plane: bear away a little, or pump', 'info', 25); }
    if (info.airborne) this.air0 ??= t;
    else if (this.air0 !== null) { const a = t - this.air0; this.air0 = null; if (a > 0.35 && info.state !== 'fallen') say('air', `${a.toFixed(1)} s in the air`, 'good', 0.5); }
    this.slow = sailing && info.twa < 45 * DEG && info.speed < 2 ? this.slow + dt : 0;
    if (this.slow > 3) say('nogo', 'Too close to the wind: turn away from the red zone', 'info', 12);
    this.prev = { vent: info.finVent, crash: info.crash, state: info.state, planing: info.planing };
    return out;
  }
}

export const STATE_WORDS = { gybing: 'Gybing', tacking: 'Tacking', airborne: 'In the air', fallen: 'In the water', waterstart: 'Waterstart' };
export const stateWord = (info) => STATE_WORDS[info.state] ?? (info.airborne ? 'In the air' : info.planing ? 'Planing' : info.speed < 0.7 ? 'Stopped' : 'Not planing');

const FORCE_NAMES = { hull: 'Water on hull', fin: 'Fin', sail: 'Sail', weight: 'Weight', gravity: 'Weight', rider: 'Rider', boom: 'Boom pull', drag: 'Drag', buoyancy: 'Buoyancy', mastFoot: 'Mast foot' };
export const forceName = (n) => FORCE_NAMES[n] ?? n.charAt(0).toUpperCase() + n.slice(1).replace(/([A-Z])/g, (c) => ' ' + c.toLowerCase());

export class Hud {
  constructor(root) {
    this.root = root; this.unit = 'kn'; this.old = new Map(); this.clock = 1; this.msgs = []; this.shown = null;
    const el = this.el = {};
    for (const e of root.querySelectorAll('[data-h]')) el[e.dataset.h] = e;
    this.labels = [];
  }
  #text(k, v) { if (this.old.get(k) !== v) { this.old.set(k, v); if (this.el[k]) this.el[k].textContent = v; } }
  #attr(k, name, v) { const id = k + name; if (this.old.get(id) !== v) { this.old.set(id, v); this.el[k]?.setAttribute(name, v); } }
  #prop(k, name, v) { const id = k + name; if (this.old.get(id) !== v) { this.old.set(id, v); this.el[k]?.style.setProperty(name, v); } }
  #hide(k, v) { const id = k + 'hidden'; if (this.old.get(id) !== v) { this.old.set(id, v); if (this.el[k]) this.el[k].hidden = v; } }
  #gauge(k, s) { this.#prop(k, '--v', s.pos.toFixed(3)); this.#attr(k, 'data-tone', s.tone); this.#text(k + 'Word', s.word); }
  reset() { this.msgs.length = 0; this.shown = null; this.clock = 1; this.#text('msg', ''); this.#hide('msg', true); }
  say(m) {
    // The same key replaces its own message; anything else queues, at most two deep.
    const i = this.msgs.findIndex((o) => o.key === m.key);
    if (this.shown?.key === m.key) { this.shown = null; this.msgs.unshift(m); } else if (i >= 0) this.msgs[i] = m; else this.msgs.push(m);
    if (this.msgs.length > 2) this.msgs.splice(0, this.msgs.length - 2);
  }
  #messages(dt) {
    if (this.shown) {
      this.shown.left -= dt * (this.msgs.length ? 1.8 : 1);
      if (this.shown.left > 0) return;
      this.shown = null;
    }
    const m = this.msgs.shift();
    if (!m) { this.#hide('msg', true); return; }
    this.shown = { ...m, left: 2 + m.text.length * 0.045 }; // reading time
    this.#text('msg', m.text); this.#attr('msg', 'data-tone', m.tone); this.#hide('msg', false);
  }
  /** d = { info, sail, dirTo, mode, meter, x, y, dt } */
  update(d) {
    const { info, mode, meter, dt } = d, { unit } = this, v = mode.view;
    // Pointers move every frame; figures change ten times a second so they can be read.
    const ap = apparent(info.tws, d.dirTo, info.speed, info.course), from = d.dirTo + Math.PI;
    const turn = (k, dir) => this.#attr(k, 'transform', `rotate(${dialAngle(dir, info.heading).toFixed(1)})`);
    turn('nogo', from); turn('trueWind', from); turn('appWind', ap.from); turn('course', info.course);
    this.#hide('course', info.speed < 0.7);
    this.#gauge('sail', sailState(info.aoa, d.sail?.luffing));
    this.#gauge('hold', holdState(info.holdFraction));
    this.#gauge('fin', finState(info.finAlpha, info.finVent));
    if (v.target) turn('mark', Math.atan2(v.target.y - d.y, v.target.x - d.x));
    this.#hide('mark', !v.target);
    this.#messages(dt);
    this.clock += dt;
    if (this.clock < 0.1) return;
    this.clock = 0;
    this.#text('speed', fmtSpeed(info.speed, unit)); this.#text('unit', UNITS[unit].name);
    this.#text('best2', fmtBest(meter.best2, unit)); this.#text('best500', fmtBest(meter.best500, unit));
    this.#text('state', info.airborne && info.airtime > 0 ? `In the air ${info.airtime.toFixed(1)} s` : stateWord(info));
    this.#attr('state', 'data-on', info.planing || info.airborne ? '1' : '0');
    this.#text('tws', fmtSpeed(info.tws, unit, 0)); this.#text('aws', fmtSpeed(ap.aws, unit, 0));
    this.#text('twa', fmtDeg(info.twa));
    const main = v.speed != null ? `${fmtSpeed(v.speed, unit, 2)} ${UNITS[unit].name}` : v.main ?? (v.time != null ? fmtTime(v.time) : '');
    this.#hide('task', !v.title);
    this.#text('taskTitle', v.step ? `${v.title}, ${v.step.toLowerCase()}` : v.speed != null ? `${v.title}: ${v.main}` : v.title);
    this.#text('taskMain', main);
    this.#text('taskSub', v.target ? `${v.sub}, ${fmtDist(Math.hypot(v.target.x - d.x, v.target.y - d.y))}` : v.sub);
    this.#hide('taskBar', v.progress == null);
    if (v.progress != null) this.#prop('taskBar', '--v', v.progress.toFixed(3));
  }
  /** list = [{ x, y, text, tone }] in CSS pixels. Labels that would cover each other move down. */
  setLabels(list) {
    const box = this.el.labels;
    list.sort((a, b) => a.y - b.y);
    for (let i = 1; i < list.length; i++) for (let j = 0; j < i; j++) {
      const a = list[j], b = list[i];
      if (Math.abs(a.x - b.x) < 4.2 * (a.text.length + b.text.length) && b.y - a.y < 24) b.y = a.y + 24;
    }
    while (this.labels.length < list.length) { const e = document.createElement('span'); box.append(e); this.labels.push(e); }
    this.labels.forEach((e, i) => {
      const l = list[i];
      e.hidden = !l;
      if (!l) return;
      if (e.textContent !== l.text) e.textContent = l.text;
      if (e.dataset.tone !== l.tone) e.dataset.tone = l.tone;
      e.style.transform = `translate(${l.x.toFixed(1)}px,${l.y.toFixed(1)}px) translate(-50%,-50%)`;
    });
  }
}
