// Keyboard, gamepad and touch -> one `command` for the pilot. InputMapper is pure
// (no DOM) and is what the tests drive; bindInput wires it to a page.
import { clamp } from '../sim/math.js';

export const KEY_ACTIONS = {
  ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right',
  ArrowDown: 'ease', KeyS: 'ease', ArrowUp: 'sheet', KeyW: 'sheet',
  Space: 'pump', ShiftLeft: 'aft', ShiftRight: 'aft', KeyQ: 'aft', KeyE: 'fore',
  KeyG: 'gybe', KeyT: 'tack', KeyC: 'camera', KeyF: 'arrows', KeyR: 'restart',
  KeyP: 'pause', Escape: 'pause', KeyM: 'mute', KeyH: 'help',
};
// In expert mode the arrow keys move the rig and the letters keep feet and sheet.
const EXPERT_KEYS = { ArrowUp: 'rigFore', ArrowDown: 'rigAft', ArrowLeft: 'left', ArrowRight: 'right' };
export const HELD = new Set(['left', 'right', 'ease', 'sheet', 'pump', 'aft', 'fore', 'rigFore', 'rigAft']);
/** Standard gamepad buttons. Held ones are read as levels, the rest on their rising edge. */
export const PAD_ACTIONS = { 0: 'pump', 1: 'gybe', 2: 'tack', 3: 'camera', 4: 'arrows', 5: 'help', 8: 'restart', 9: 'pause' };

export const deadzone = (v, d = 0.12) => (Math.abs(v) <= d ? 0 : Math.sign(v) * (Math.abs(v) - d) / (1 - d));
const toward = (x, goal, step) => (x < goal ? Math.min(goal, x + step) : Math.max(goal, x - step));

// DESIGN CHOICE: seconds for a held key to reach full travel, and to return.
const RAMP = { steerIn: 0.35, steerOut: 0.18, ease: 0.45, sheet: 0.6, weight: 0.3, rake: 0.8 };

export class InputMapper {
  constructor({ expert = false } = {}) {
    this.expert = expert;
    this.held = new Set();      // codes of held keys
    this.pad = null;            // { axes, buttons:[{value, pressed}] }
    this.padBefore = [];
    this.touch = { steer: 0, weight: 0, power: 1, pump: false };
    this.device = 'keys';
    this.actions = [];          // UI actions waiting: camera, pause, ...
    this.steer = 0;             // ramped steering, also the edge in expert mode
    this.override = { rake: 0, edge: 0, sheet: 0.85, weight: 0 };
    this.command = { steer: 0, twa: null, side: null, power: 1, weight: 0, gybe: false, tack: false, pump: false, jump: false, override: null };
  }
  action(code) { return (this.expert && EXPERT_KEYS[code]) || KEY_ACTIONS[code] || null; }
  /** Returns true when the key belongs to the game (the page then prevents scrolling). */
  key(code, down, repeat = false) {
    const a = this.action(code);
    if (!a) return false;
    if (down) this.device = 'keys';
    if (HELD.has(a)) { if (down) this.held.add(code); else this.held.delete(code); } else if (down && !repeat) this.press(a);
    return true;
  }
  /** One-shot action. Gybe and tack stay latched until a world step has seen them. */
  press(a) {
    if (a === 'gybe' || a === 'tack') this.command[a] = true; else this.actions.push(a);
  }
  releaseAll() { this.held.clear(); Object.assign(this.touch, { steer: 0, weight: 0, power: 1, pump: false }); }
  neutral() {
    this.releaseAll(); this.actions.length = 0; this.steer = 0;
    Object.assign(this.override, { rake: 0, edge: 0, sheet: 0.85, weight: 0 });
    Object.assign(this.command, { steer: 0, power: 1, weight: 0, gybe: false, tack: false, pump: false, jump: false, override: null });
  }
  #is(a) { for (const c of this.held) if (this.action(c) === a) return 1; return 0; }
  /** Read the devices. dt is the real time since the last poll. */
  poll(dt) {
    const { command: c, touch, pad } = this;
    let axis = 0, lean = 0, trigger = 0, pumpPad = false;
    if (pad) {
      axis = deadzone(pad.axes[0] ?? 0); lean = 0 - deadzone(pad.axes[1] ?? 0);
      trigger = deadzone(pad.buttons[7]?.value ?? 0, 0.05); pumpPad = !!pad.buttons[0]?.pressed;
      let used = axis || lean || trigger;
      for (const [i, a] of Object.entries(PAD_ACTIONS)) {
        const now = !!pad.buttons[i]?.pressed;
        if (now) used = 1;
        if (now && !this.padBefore[i] && a !== 'pump') this.press(a);
        this.padBefore[i] = now;
      }
      if (used) this.device = 'pad';
    }
    const keySteer = this.#is('left') - this.#is('right');
    const analogue = axis || touch.steer;
    // steer > 0 is a turn to port, so a stick pushed left is positive.
    const steer = keySteer || 0 - analogue;
    this.steer = analogue && !keySteer ? clamp(steer, -1, 1) : toward(this.steer, steer, dt / (steer ? RAMP.steerIn : RAMP.steerOut));
    c.steer = this.steer;
    const w = this.#is('fore') - this.#is('aft');
    const weight = lean || touch.weight || w;
    c.weight = lean || touch.weight ? clamp(weight, -1, 1) : toward(c.weight, weight, dt / RAMP.weight);
    // Released everywhere means well trimmed; every device opens the sail from there.
    const analogPower = Math.min(1 - trigger, touch.power);
    const ease = this.#is('ease'), pull = this.#is('sheet');
    c.power = analogPower < 1 ? analogPower : toward(c.power, ease && !pull ? 0 : 1, dt / (pull ? RAMP.sheet / 2 : ease ? RAMP.ease : RAMP.sheet));
    c.pump = c.jump = !!this.#is('pump') || pumpPad || touch.pump;
    if (this.expert) this.#raw(dt, trigger); else c.override = null;
    return c;
  }
  #raw(dt, trigger) {
    const o = this.override, c = this.command, { touch, pad } = this;
    o.edge = this.steer; o.weight = c.weight;
    const stick = pad ? deadzone(pad.axes[3] ?? 0) : 0;
    // Sheet and rake stay where they are left, like the hands do.
    const rig = this.#is('rigAft') - this.#is('rigFore');
    o.rake = clamp(o.rake + (rig + stick) * dt / RAMP.rake, -1, 1);
    const s = this.#is('sheet') - this.#is('ease');
    if (this.device === 'pad' && pad) o.sheet = trigger;
    else if (this.device === 'touch') o.sheet = touch.power;
    else o.sheet = clamp(o.sheet + s * dt / RAMP.sheet, 0, 1);
    c.steer = 0; c.override = o;
  }
  /** Call after every world step: pulses have been seen. */
  stepped() { this.command.gybe = false; this.command.tack = false; }
  /** Drain the waiting UI actions. */
  take() { const a = this.actions; this.actions = []; return a; }
}

/** Drag from where the thumb lands: 56 px is full travel. */
export const thumb = (dx, dy, reach = 56) => ({ steer: clamp(dx / reach, -1, 1), weight: Math.abs(dy) < 24 ? 0 : clamp(-(dy - Math.sign(dy) * 24) / reach, -1, 1) });

/** Wire a mapper to the page. `el` = { stick, sheet, pump, gybe, tack } are the touch zones (may be null). */
export function bindInput(mapper, el, { isPlaying, onTouch } = {}) {
  const off = [];
  const on = (t, type, fn, opt) => { t?.addEventListener(type, fn, opt); off.push(() => t?.removeEventListener(type, fn, opt)); };
  const typing = (e) => /^(INPUT|SELECT|TEXTAREA)$/.test(e.target?.tagName ?? '') || e.target?.isContentEditable;
  on(window, 'keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!isPlaying() && (typing(e) || e.code === 'Space' || !['KeyP', 'Escape', 'KeyM', 'KeyH', 'KeyR'].includes(e.code))) return;
    if (mapper.key(e.code, true, e.repeat)) e.preventDefault();
  });
  on(window, 'keyup', (e) => mapper.key(e.code, false));
  on(window, 'blur', () => mapper.releaseAll());

  const ids = { stick: null, sheet: null, pump: null, gybe: null, tack: null };
  const zone = (name, down, move, up) => {
    const z = el[name];
    if (!z) return;
    on(z, 'pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault(); ids[name] = e.pointerId;
      try { z.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      mapper.device = 'touch'; onTouch?.(); down(e, z); z.classList.add('on');
    });
    on(z, 'pointermove', (e) => { if (e.pointerId === ids[name]) move?.(e, z); });
    const end = (e) => { if (e.pointerId !== ids[name]) return; ids[name] = null; up(z); z.classList.remove('on'); };
    on(z, 'pointerup', end); on(z, 'pointercancel', end); on(z, 'lostpointercapture', end);
  };
  let sx = 0, sy = 0;
  const { touch } = mapper;
  const knob = (z, t) => { z.style.setProperty('--dx', t.steer.toFixed(3)); z.style.setProperty('--dy', (-t.weight).toFixed(3)); };
  zone('stick', (e, z) => { sx = e.clientX; sy = e.clientY; const r = z.getBoundingClientRect(); z.style.setProperty('--ox', `${e.clientX - r.left}px`); z.style.setProperty('--oy', `${e.clientY - r.top}px`); },
    (e, z) => { Object.assign(touch, thumb(e.clientX - sx, e.clientY - sy)); knob(z, touch); },
    (z) => { touch.steer = touch.weight = 0; knob(z, touch); });
  const slide = (e, z) => { const r = z.getBoundingClientRect(); touch.power = clamp(1 - (e.clientY - r.top - 22) / (r.height - 44), 0, 1); z.style.setProperty('--p', touch.power.toFixed(3)); };
  zone('sheet', slide, slide, (z) => { if (!mapper.expert) touch.power = 1; z.style.setProperty('--p', touch.power.toFixed(3)); });
  zone('pump', () => { touch.pump = true; }, null, () => { touch.pump = false; });
  // On the press, not on `click`: a browser sends no click for a second finger, and the first one steers.
  // A click without a press (detail 0) comes from Enter on the button or from a screen reader.
  for (const a of ['gybe', 'tack']) { zone(a, () => mapper.press(a), null, () => {}); on(el[a], 'click', (e) => { if (e.detail === 0) mapper.press(a); }); }

  return {
    readPad() {
      let pads = [];
      try { pads = navigator.getGamepads?.() ?? []; } catch { /* blocked by permissions policy */ }
      mapper.pad = null;
      for (const p of pads) if (p?.connected && p.axes.length >= 2) { mapper.pad = p; break; }
    },
    dispose() { off.forEach((f) => f()); },
  };
}
