// Procedural sound: every buffer is computed here, there are no samples.
//
// A fixed graph is built once, from a user gesture. Each layer is a looping noise or
// event buffer through filters into its own gain; `update` only moves parameters along
// short exponentials, at most 30 times a second and only when they changed, so there are
// no clicks and nothing is allocated per frame. One-shots play prepared buffers.
//
//   layers -> mix -> compressor -> master gain -> bounded soft clip -> destination
//
// Levels follow quantities of the simulation (apparent wind, luffing, wetted length, fin
// ventilation, breaking). All mappings and timbres are DESIGN CHOICES made by ear and
// by the checks in the headless test; none of them feeds back into the simulation.
import { clamp, lerp, rng, smoothstep, TAU } from '../sim/math.js';

const CEILING = 0.89;       // −1 dBFS, the most the final stage can put out
const INTERVAL = 1 / 30;    // s between parameter updates
const MAX_VOICES = 10;      // one-shots sounding at the same time
const num = (x, d = 0) => (Number.isFinite(x) ? x : d);

export const ONE_SHOTS = ['splash', 'landing', 'crash', 'snap', 'whoosh', 'horn', 'mark', 'finish', 'click'];

/** A parameter that is only touched when its target has moved. */
class Ramp {
  constructor(param, tau, value) { this.param = param; this.tau = tau; this.last = value; param.value = value; }
  to(value, now) {
    const v = num(value, this.last), d = Math.abs(v - this.last);
    if (d < 1e-5 || d < 0.004 * Math.abs(this.last)) return;
    this.last = v;
    this.param.setTargetAtTime(v, now, this.tau);
  }
}

// --- buffers -------------------------------------------------------------------------

function makeBuffer(ctx, seconds, channels, fill) {
  const n = Math.round(seconds * ctx.sampleRate), b = ctx.createBuffer(channels, n, ctx.sampleRate);
  for (let c = 0; c < channels; c++) fill(b.getChannelData(c), n, ctx.sampleRate, c);
  return b;
}
function normalise(d, peak) {
  let m = 0;
  for (let i = 0; i < d.length; i++) m = Math.max(m, Math.abs(d[i]));
  if (m > 0) for (let i = 0; i < d.length; i++) d[i] *= peak / m;
}
const white = (rand) => (d, n) => { for (let i = 0; i < n; i++) d[i] = rand() * 2 - 1; };
/** White noise through a leaky integrator, run twice round so that the loop has no seam. */
const brown = (rand, cutoff) => (d, n, rate) => {
  const a = Math.exp((-TAU * cutoff) / rate), src = new Float32Array(n);
  let y = 0;
  for (let i = 0; i < n; i++) src[i] = rand() * 2 - 1;
  for (let k = 0; k < 2; k++) for (let i = 0; i < n; i++) { y = a * y + (1 - a) * src[i]; d[i] = y; }
  normalise(d, 0.9);
};
/** Sum of three leaky integrators: close to −3 dB per octave. */
const pink = (rand) => (d, n, rate) => {
  const src = new Float32Array(n), a = [20, 400, 6000].map((f) => Math.exp((-TAU * f) / rate)), y = [0, 0, 0], g = [6, 1.6, 0.6];
  for (let i = 0; i < n; i++) src[i] = rand() * 2 - 1;
  for (let k = 0; k < 2; k++) for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < 3; j++) { y[j] = a[j] * y[j] + (1 - a[j]) * src[i]; s += g[j] * y[j]; }
    d[i] = s;
  }
  normalise(d, 0.9);
};
/** Random events added round the loop: `event(add, rand)` calls add(sampleOffset, value). */
const events = (rand, count, event) => (d, n, rate) => {
  for (let k = 0; k < count; k++) {
    const at = Math.floor(((k + rand()) / count) * n);
    event((i, v) => { d[(at + i) % n] += v; }, rand, rate);
  }
  normalise(d, 0.9);
};
// A chop hitting the bottom: a short low knock with a wet edge.
const knock = (add, rand, rate) => {
  const f = 70 + 130 * rand(), amp = 0.25 + 0.75 * rand() ** 2, len = Math.floor(0.09 * rate);
  let y = 0;
  for (let i = 0; i < len; i++) {
    const t = i / rate, env = Math.min(t / 0.002, 1) * Math.exp(-t / 0.02) * (1 - i / len);
    y += 0.25 * (rand() * 2 - 1 - y);
    add(i, amp * env * (Math.sin(TAU * f * t * (1 - 1.5 * t)) + 0.9 * y));
  }
};
// A bubble under the hull: a rising, quickly damped sine.
const bubble = (add, rand, rate) => {
  const f = 280 + 700 * rand() ** 2, amp = 0.2 + 0.8 * rand(), dur = 0.03 + 0.06 * rand(), len = Math.floor(dur * 5 * rate);
  let ph = 0;
  for (let i = 0; i < len; i++) {
    const t = i / rate;
    ph += (TAU * f * (1 + 1.6 * t / dur * 0.2)) / rate;
    add(i, amp * Math.min(t / 0.004, 1) * Math.exp(-t / dur) * (1 - i / len) * Math.sin(ph));
  }
};

/** One-shot buffers: [seconds, generator(t, state) → sample]. The end is faded in all of them. */
function shotBuffers(ctx, rand) {
  const make = (seconds, peak, gen) => makeBuffer(ctx, seconds, 1, (d, n, rate) => {
    const s = { a: 0, b: 0, ph: 0, rate };
    for (let i = 0; i < n; i++) d[i] = gen(i / rate, s, rand() * 2 - 1) * Math.min(1, (n - i) / (0.02 * rate), i / (0.001 * rate));
    normalise(d, peak);
  });
  const lp = (s, k, x, f) => (s[k] += (1 - Math.exp((-TAU * f) / s.rate)) * (x - s[k]));
  const sine = (s, f) => Math.sin((s.ph += (TAU * f) / s.rate));
  const spray = (t, s, w, f0, tau) => { const l = lp(s, 'a', w, f0 * Math.exp(-t / tau) + 300); return l - lp(s, 'b', l, 120); };
  const tone = (t, f, tau) => Math.sin(TAU * f * t) * Math.exp(-t / tau);
  return {
    splash: make(0.9, 0.8, (t, s, w) => spray(t, s, w, 5200, 0.35) * Math.min(t / 0.012, 1) * Math.exp(-t / 0.22)),
    landing: make(1.0, 0.95, (t, s, w) => 0.9 * sine(s, 48 + 70 * Math.exp(-t / 0.05)) * Math.exp(-t / 0.11) + 1.6 * spray(t, s, w, 3800, 0.3) * Math.exp(-t / 0.2)),
    crash: make(2.2, 0.95, (t, s, w) => 0.7 * sine(s, 40 + 50 * Math.exp(-t / 0.08)) * Math.exp(-t / 0.2)
      + 2.2 * spray(t, s, w, 6000, 0.7) * Math.exp(-t / 0.55) * (0.75 + 0.25 * Math.sin(TAU * 9 * t))),
    snap: make(0.35, 0.8, (t, s, w) => spray(t, s, w, 2600, 0.08) * Math.exp(-t / 0.03) * 2 + 0.5 * tone(t, 170, 0.05) + 0.3 * tone(t, 410, 0.03)),
    whoosh: make(0.7, 0.6, (t, s, w) => spray(t, s, w, 1500, 0.6) * Math.sin(Math.PI * Math.min(t / 0.7, 1)) ** 2),
    horn: make(1.1, 0.5, (t) => [220, 277.2, 329.6, 440].reduce((x, f) => x + Math.tanh(2 * Math.sin(TAU * f * t)), 0) * Math.min(t / 0.03, 1) * Math.min(1, (1.1 - t) / 0.15)),
    mark: make(0.6, 0.4, (t) => tone(t, 880, 0.15) + 0.6 * tone(Math.max(t - 0.09, 0), 1318.5, 0.18)),
    finish: make(1.4, 0.45, (t) => [523.3, 659.3, 784, 1046.5].reduce((x, f, i) => x + (t > i * 0.12 ? tone(t - i * 0.12, f, 0.35) : 0), 0)),
    click: make(0.06, 0.25, (t) => tone(t, 1400, 0.008)),
  };
}

// --- engine --------------------------------------------------------------------------

export class GameAudio {
  constructor() {
    this.ctx = null;
    this.error = null;                 // why there is no sound, for the settings page
    this.volume = 0.8; this.muted = false; this._paused = false;
    this.levels = { wind: 0, flap: 0, chatter: 0, hiss: 0, rush: 0, fin: 0, tear: 0, surf: 0, lap: 0 };
    this._since = 1; this._voices = 0; this._ring = new Float64Array(16); this._k = 0;
    this._was = { airborne: false, airtime: 0, crash: null, side: 0, craft: null };
    this._out = { z: 0, n: [0, 0, 1], u: [0, 0, 0], depth: 0, foam: 0, breaking: 0 };
  }
  get ready() { return this.ctx !== null; }

  /** Call from a click, key or touch. Resolves to false, never throws, when the browser refuses. */
  async create(context) {
    if (this.ctx) return this.resume();
    let ctx = null;
    try {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!context && !AC) throw new Error('Web Audio is not available');
      ctx = context || new AC({ latencyHint: 'interactive' });
      this._build(ctx);
      this.ctx = ctx;
      this.error = null;
    } catch (e) {
      this.error = String((e && e.message) || e);
      this.ctx = null; this.g = null;
      if (ctx && !context && ctx.close) ctx.close().catch(() => {});
      return false;
    }
    this.offline = !!context; // rendered by the caller, for tests
    if (context) { this._level(0.05); return true; }
    return this.resume();
  }

  async resume() {
    if (!this.ctx) return false;
    this._paused = false; this._level(0.05);
    const ctx = this.ctx;
    // Without a user gesture some browsers leave this promise pending for ever: do not wait for it.
    if (ctx.state !== 'running') {
      const tried = Promise.resolve().then(() => ctx.resume()).catch((e) => { this.error = String((e && e.message) || e); });
      await Promise.race([tried, new Promise((r) => setTimeout(r, 400))]);
    }
    return ctx.state === 'running';
  }
  /** Fades out first; the promise resolves when the context has stopped. */
  async suspend() {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    try {
      this._paused = true; this._level(0.025);
      await new Promise((r) => setTimeout(r, 120));
      if (this._paused) await ctx.suspend();
      if (!this._paused) await this.resume(); // resumed meanwhile
    } catch (e) { this.error = String((e && e.message) || e); }
  }
  start() { return this.create(); }
  setPaused(p) { return p ? this.suspend() : this.resume(); }
  setMuted(m) { this.muted = !!m; this._level(0.03); }
  setVolume(v) { this.volume = clamp(num(v, 0.8), 0, 1); this._level(0.03); }
  _level(tau) {
    if (!this.g) return;
    this.g.master.tau = tau;
    this.g.master.to(this.muted || this._paused ? 0 : this.volume * this.volume, this.ctx ? this.ctx.currentTime : 0);
  }

  _build(ctx) {
    const rand = rng(20240611), g = (this.g = {});
    const gain = (v) => { const n = ctx.createGain(); n.gain.value = v; return n; };
    const filter = (type, f, q = 0.7) => { const n = ctx.createBiquadFilter(); n.type = type; n.frequency.value = f; n.Q.value = q; return n; };
    const pan = () => (ctx.createStereoPanner ? ctx.createStereoPanner() : gain(1)); // centred
    const chain = (...n) => { for (let i = 1; i < n.length; i++) n[i - 1].connect(n[i]); return n[n.length - 1]; };
    const loop = (buffer, rate = 1, offset = 0) => {
      const s = ctx.createBufferSource();
      s.buffer = buffer; s.loop = true; s.playbackRate.value = rate; s.start(0, offset % buffer.duration);
      return s;
    };

    // Output stage. The curve is linear up to about a third and cannot exceed CEILING.
    const master = gain(0), comp = ctx.createDynamicsCompressor(), clip = ctx.createWaveShaper();
    comp.threshold.value = -9; comp.knee.value = 6; comp.ratio.value = 14; comp.attack.value = 0.003; comp.release.value = 0.18;
    const curve = new Float32Array(4097);
    for (let i = 0; i < curve.length; i++) curve[i] = CEILING * Math.tanh((i / 2048 - 1) / CEILING);
    clip.curve = curve;
    const mix = gain(1);
    chain(mix, comp, master, clip, ctx.destination);
    g.master = new Ramp(master.gain, 0.05, 0);
    g.mix = mix;

    const W = makeBuffer(ctx, 3.1, 2, white(rand)), P = makeBuffer(ctx, 7.3, 2, pink(rand)), B = makeBuffer(ctx, 9.7, 2, brown(rand, 60));
    const slow = makeBuffer(ctx, 11.3, 1, brown(rand, 1.2)); // gust-like modulation, ±0.9
    const K = makeBuffer(ctx, 4.3, 1, events(rand, 60, knock)), L = makeBuffer(ctx, 8.9, 1, events(rand, 46, bubble));
    this._shots = shotBuffers(ctx, rand);

    // Wind in the ears: a broad band that rises in pitch, a rumble, a thin whistle at speed.
    const wind = gain(0), low = gain(0), whistle = gain(0), flutter = gain(1), depth = gain(0.35);
    const wb = filter('bandpass', 350, 0.55), wl = filter('lowpass', 130), wh = filter('bandpass', 1500, 5);
    chain(loop(P), wb, wind, flutter, mix);
    chain(loop(B, 1.3, 2), wl, low, flutter);
    chain(loop(W, 1, 1), wh, whistle, flutter);
    chain(loop(slow, 2.4), depth, flutter.gain);
    g.wind = new Ramp(wind.gain, 0.12, 0); g.windF = new Ramp(wb.frequency, 0.12, 350);
    g.low = new Ramp(low.gain, 0.12, 0); g.whistle = new Ramp(whistle.gain, 0.15, 0); g.whistleF = new Ramp(wh.frequency, 0.15, 1500);

    // Sail cloth: noise opened by a train of sharp pulses with a wandering rate.
    const flap = gain(0), gate = gain(0), pulses = ctx.createOscillator(), shape = ctx.createWaveShaper(), wander = gain(3), side = pan();
    const uneven = gain(0.8), hit = gain(1.4);
    const sc = new Float32Array(1025);
    for (let i = 0; i < sc.length; i++) sc[i] = Math.exp(-(((i / 1024) * 2) ** 2) * 5.5); // sawtooth −1..1 → sharp attack, soft tail
    shape.curve = sc;
    pulses.type = 'sawtooth'; pulses.frequency.value = 4;
    const soften = filter('lowpass', 90);
    chain(pulses, shape, soften, gate.gain);
    chain(loop(slow, 7, 3), wander, pulses.frequency);
    const fb = filter('bandpass', 700, 0.6);
    chain(loop(slow, 9, 6), hit, uneven.gain); // no two beats alike
    chain(loop(P, 1.7, 1), fb, gate, uneven, flap, side, mix);
    chain(loop(W, 0.8, 1.4), filter('bandpass', 2300, 1.2), gain(0.25), gate);
    pulses.start();
    g.flap = new Ramp(flap.gain, 0.05, 0); g.flapRate = new Ramp(pulses.frequency, 0.1, 4); g.flapWander = new Ramp(wander.gain, 0.1, 3); g.flapPan = side.pan ? new Ramp(side.pan, 0.1, 0) : null;

    // Hull over chop: recorded-in-advance knocks played faster and brighter with speed.
    const chatter = gain(0), cs = loop(K), cf = filter('lowpass', 500);
    chain(cs, cf, chatter, mix);
    g.chatter = new Ramp(chatter.gain, 0.035, 0); g.chatterRate = new Ramp(cs.playbackRate, 0.1, 1); g.chatterF = new Ramp(cf.frequency, 0.1, 500);

    // Water leaving the bottom: a hiss above, a rush below it.
    const hiss = gain(0), hf = filter('highpass', 2600), rush = gain(0), rf = filter('bandpass', 500, 0.6);
    chain(loop(W, 1, 0.5), hf, hiss, mix);
    chain(loop(P, 1.2, 4), rf, rush, mix);
    g.hiss = new Ramp(hiss.gain, 0.05, 0); g.hissF = new Ramp(hf.frequency, 0.1, 2600);
    g.rush = new Ramp(rush.gain, 0.05, 0); g.rushF = new Ramp(rf.frequency, 0.1, 500);

    // Fin: a hum that climbs with speed.
    const fin = gain(0), o1 = ctx.createOscillator(), o2 = ctx.createOscillator(), ff = filter('lowpass', 700);
    o1.type = 'triangle'; o2.type = 'triangle'; o1.frequency.value = 150; o2.frequency.value = 151.3; o2.detune.value = 9;
    o1.connect(ff); o2.connect(ff); chain(ff, fin, mix); o1.start(); o2.start();
    g.fin = new Ramp(fin.gain, 0.1, 0); g.finF1 = new Ramp(o1.frequency, 0.08, 150); g.finF2 = new Ramp(o2.frequency, 0.08, 151);

    // Ventilated fin: noise torn up by fast, irregular modulation.
    const tear = gain(0), rip = gain(0.4), tb = filter('bandpass', 950, 0.8), fast = makeBuffer(ctx, 2.9, 1, brown(rand, 28)), amount = gain(1.1);
    chain(loop(W, 0.9, 2), tb, rip, tear, mix);
    chain(loop(fast), amount, rip.gain);
    g.tear = new Ramp(tear.gain, 0.03, 0);

    // Surf: low, wide, from where the waves break.
    const surf = gain(0), sf = filter('lowpass', 260), sp = pan(), sh = gain(0);
    chain(loop(B, 0.9, 5), sf, surf, sp, mix);
    chain(loop(P, 0.8, 2), filter('bandpass', 900, 0.5), sh, sp);
    g.surf = new Ramp(surf.gain, 0.4, 0); g.surfHiss = new Ramp(sh.gain, 0.4, 0); g.surfF = new Ramp(sf.frequency, 0.4, 260);
    g.surfPan = sp.pan ? new Ramp(sp.pan, 0.4, 0) : null;

    // Lapping: bubbles and small slaps when nearly stopped.
    const lap = gain(0);
    chain(loop(L), filter('lowpass', 1400), lap, mix);
    chain(loop(P, 0.5, 1), filter('bandpass', 420, 0.8), gain(0.22), lap);
    g.lap = new Ramp(lap.gain, 0.3, 0);
    this._level(0.05);
  }

  /** Once per frame. Reads the world, changes nothing in it. The camera may be left out: no panning then. */
  update(world, camera, dt) {
    if (typeof camera === 'number') { dt = camera; camera = null; }
    const g = this.g, craft = world && world.craft;
    if (!g || !this.ctx || !craft || !craft.info) return;
    const i = craft.info, sail = (craft.pose && craft.pose.sail) || {}, now = this.ctx.currentTime;
    this._events(craft, i, sail);
    this._since += num(dt, INTERVAL);
    if (this._since < INTERVAL - 1e-4) return;
    this._since = 0;

    const speed = Math.max(num(i.speed), 0), aws = Math.max(num(i.aws), 0), down = i.state === 'fallen' || i.state === 'waterstart';
    const length = num(craft.kit && craft.kit.board && craft.kit.board.length, 2.4);
    const wet = i.airborne ? 0 : clamp(num(i.wettedLength, length) / length, 0, 1), touch = i.airborne ? 0 : smoothstep(0, 0.12, wet);
    const Hs = world.sea && world.sea.Hs ? num(world.sea.Hs.wind, 0.3) : 0.3;
    const L = this.levels;

    // Pressure fluctuations at the ear go as wind speed squared; loudness is compressed a little.
    const w = Math.pow(aws / 14, 1.7);
    L.wind = 0.42 * Math.min(w, 2.2);
    g.wind.to(L.wind, now); g.windF.to(clamp(160 + 42 * aws, 160, 1300), now);
    g.low.to(0.34 * Math.min(w, 2), now);
    g.whistle.to(0.10 * smoothstep(9, 22, aws), now); g.whistleF.to(900 + 55 * aws, now);

    L.flap = down ? 0 : 1.1 * smoothstep(0.12, 0.75, num(sail.luffing)) * Math.min(Math.pow(aws / 9, 1.3), 1.8);
    g.flap.to(L.flap, now); const beat = clamp(1.5 + 0.55 * aws, 1.5, 11);
    g.flapRate.to(beat, now); g.flapWander.to(0.7 * beat, now);
    if (camera) this._pan(g.flapPan, craft.pose && craft.pose.rig && craft.pose.rig.foot, camera, now, 0.3);

    // Knock rate goes as speed over the spacing of the chop, their force with speed and chop height.
    const pace = smoothstep(1.5, 11, speed);
    L.chatter = down ? 0 : 0.85 * touch * pace * (0.25 + 0.75 * clamp(Hs / 0.5, 0, 1.3)) * lerp(0.75, 1, wet);
    g.chatter.to(L.chatter, now); g.chatterRate.to(clamp(0.45 + 0.085 * speed, 0.45, 1.9), now); g.chatterF.to(260 + 95 * speed, now);

    L.hiss = down ? 0 : 0.17 * touch * smoothstep(3.5, 13, speed) * lerp(0.6, 1, wet);
    g.hiss.to(L.hiss, now); g.hissF.to(3600 - 90 * Math.min(speed, 16), now);
    L.rush = down ? 0 : 0.5 * touch * smoothstep(0.8, 8, speed) * lerp(0.7, 1, wet);
    g.rush.to(L.rush, now); g.rushF.to(330 + 45 * speed, now);

    const vent = clamp(num(i.finVent), 0, 1);
    L.fin = down ? 0 : 0.10 * touch * smoothstep(8.5, 16, speed) * (1 - vent) * (0.5 + 0.5 * clamp(Math.abs(num(i.finLoad)) / 500, 0, 1));
    g.fin.to(L.fin, now); g.finF1.to(40 + 14 * speed, now); g.finF2.to((40 + 14 * speed) * 1.507, now);
    L.tear = down ? 0 : 0.7 * touch * vent * smoothstep(1.5, 9, speed);
    g.tear.to(L.tear, now);

    const b = this._breaking(world, craft);
    L.surf = 1.1 * clamp(b, 0, 1);
    g.surf.to(L.surf, now); g.surfHiss.to(0.35 * clamp(b, 0, 1) ** 1.5, now); g.surfF.to(180 + 260 * clamp(b, 0, 1), now);
    if (camera && this._from) this._pan(g.surfPan, this._from, camera, now, 0.7);

    L.lap = 0.26 * (i.airborne ? 0 : 1) * (1 - smoothstep(0.6, 3.2, speed));
    g.lap.to(L.lap, now);
  }

  /** Breaking around the board. One point of three rings is sampled per update, so the picture is renewed
   *  every half second at a small, constant cost. */
  _breaking(world, craft) {
    const sea = world.sea, p = craft.pose && craft.pose.board && craft.pose.board.p, n = this._ring.length;
    if (!sea || !sea.sample || !p) return 0;
    const k = (this._k = (this._k + 1) % n), a = (k * TAU * 5) / n, r = RADII[k % 3];
    const x = num(p[0]) + r * Math.cos(a), y = num(p[1]) + r * Math.sin(a), o = this._out;
    o.breaking = 0;
    try { sea.sample(x, y, num(craft.t, num(craft.info.t)), o); } catch { return 0; }
    this._ring[k] = clamp(num(o.breaking), 0, 1) / (1 + r / 45);
    let sum = 0, sx = 0, sy = 0;
    for (let j = 0; j < n; j++) {
      const v = this._ring[j], b = (j * TAU * 5) / n;
      sum += v; sx += v * Math.cos(b); sy += v * Math.sin(b);
    }
    const from = (this._from = this._from || [0, 0, 0]);
    from[0] = p[0] + (sum > 0 ? (30 * sx) / sum : 0); from[1] = p[1] + (sum > 0 ? (30 * sy) / sum : 0); from[2] = p[2];
    return Math.sqrt(sum / n) * 1.6;
  }

  _pan(ramp, at, camera, now, width) {
    if (!ramp || !at || !camera.pos || !camera.target) return;
    const fx = camera.target[0] - camera.pos[0], fy = camera.target[1] - camera.pos[1], f = Math.hypot(fx, fy);
    const dx = at[0] - camera.pos[0], dy = at[1] - camera.pos[1], d = Math.hypot(dx, dy);
    if (f < 1e-6 || d < 1e-6) return;
    ramp.to((clamp((dx * fy - dy * fx) / (f * d), -1, 1)) * width, now); // positive to the right
  }

  /** Landings, falls and the sail changing sides, seen as changes between frames. */
  _events(craft, i, sail) {
    const w = this._was;
    if (w.craft !== craft) { w.craft = craft; w.airborne = !!i.airborne; w.airtime = 0; w.crash = i.crash || null; w.side = num(sail.side); return; }
    if (i.airborne) w.airtime = Math.max(w.airtime, num(i.airtime));
    else if (w.airborne) {
      if (w.airtime > 0.12) this.oneShot(w.airtime > 0.45 ? 'landing' : 'splash', clamp(0.35 + 0.6 * w.airtime, 0.35, 1.2));
      w.airtime = 0;
    }
    w.airborne = !!i.airborne;
    const crash = i.crash || null;
    if (crash && !w.crash) this.oneShot('crash', 1);
    w.crash = crash;
    const side = Math.sign(num(sail.side));
    if (side && w.side && side !== w.side) this.oneShot('snap', clamp(num(i.aws) / 14, 0.15, 0.9));
    if (side) w.side = side;
  }

  /** Play a prepared sound: one of ONE_SHOTS. Returns false when silent, unknown or too many at once. */
  oneShot(name, strength = 1, pan = 0) {
    const ctx = this.ctx, b = this._shots && this._shots[name];
    if (!ctx || !b || this.muted || this._voices >= MAX_VOICES || (ctx.state !== 'running' && !this.offline)) return false;
    try {
      const s = ctx.createBufferSource(), v = ctx.createGain();
      s.buffer = b; v.gain.value = clamp(num(strength, 1), 0, 1.5);
      // Never quite the same twice; Math.random is fine outside the simulation.
      if (name !== 'horn' && name !== 'mark' && name !== 'finish') s.playbackRate.value = 0.92 + 0.16 * Math.random();
      s.connect(v);
      let end = v;
      if (pan && ctx.createStereoPanner) { end = ctx.createStereoPanner(); end.pan.value = clamp(pan, -1, 1); v.connect(end); }
      end.connect(this.g.mix);
      this._voices++;
      s.onended = () => { this._voices--; s.disconnect(); v.disconnect(); if (end !== v) end.disconnect(); };
      s.start();
      return true;
    } catch (e) { this.error = String((e && e.message) || e); return false; }
  }
}
const RADII = [12, 35, 80]; // m

export const createAudio = () => new GameAudio();
