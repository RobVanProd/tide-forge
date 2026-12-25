// Game modes: pure logic on plain samples, no DOM and no clock, so they run in Node.
//
// sample = { t, x, y, speed, course, heading, side, power, info, slope }
//   info   craft.info as in ARCHITECTURE.md
//   side   side of the board the sail is on (+1 port, -1 starboard)
//   slope  rise of the swell per metre along its travel; negative on the front face
//   along  speed of the board in the direction of the swell
// mode.view is what the HUD and the markers show; mode.events are drained messages.
import { DEG, clamp, wrapPi } from '../sim/math.js';

export const MODE_LIST = [
  { id: 'free', name: 'Free sail', text: 'Go where you like.' },
  { id: 'lesson', name: 'First lesson', text: 'Six short steps, from standing still to a gybe.' },
  { id: 'speed', name: 'Speed run', text: 'Best 2 seconds and best 500 metres.' },
  { id: 'slalom', name: 'Slalom', text: 'Four buoys downwind against the clock and your best run.' },
  { id: 'wave', name: 'Wave session', text: 'Five minutes at the reef: jumps, rides and turns.', venue: 'reef' },
];

/** Speeds over a 2 s window and over 500 m, from positions only. Distance is taken along the
 *  track in 0.1 s chords, as a GPS logger does, so yaw wobble cannot inflate it. */
export class SpeedMeter {
  constructor({ rate = 10, minutes = 10 } = {}) {
    this.step = 1 / rate;
    this.cap = Math.ceil(rate * 60 * minutes) + 2;
    this.T = new Float64Array(this.cap); this.S = new Float64Array(this.cap);
    this.best2 = 0; this.best500 = 0;
    this.cut();
  }
  /** Forget the track (restart, teleport); records stay. */
  cut() { this.n = 0; this.head = 0; this.tail2 = 0; this.tail500 = 0; this.now2 = 0; this.now500 = 0; this.total = 0; }
  push(t, x, y) {
    if (this.n) {
      if (t < this.lastT + this.step - 1e-6) return;
      const ds = Math.hypot(x - this.lastX, y - this.lastY);
      if (ds > 45 * (t - this.lastT)) this.cut(); else this.total += ds; // 45 m/s is past any record: a teleport
    }
    const { cap } = this;
    this.T[this.head % cap] = t; this.S[this.head % cap] = this.total;
    this.lastT = t; this.lastX = x; this.lastY = y;
    this.head++; this.n = Math.min(this.n + 1, cap);
    const first = this.head - this.n;
    this.now2 = this.#window(t - 2, first);
    this.now500 = this.#distance(500, first);
    if (this.now2 > this.best2) this.best2 = this.now2;
    if (this.now500 > this.best500) this.best500 = this.now500;
  }
  #window(t0, first) {
    const { T, S, cap } = this;
    let i = Math.max(this.tail2, first);
    if (T[i % cap] > t0 + 1e-9) return 0;
    while (i + 1 < this.head && T[(i + 1) % cap] <= t0) i++;
    this.tail2 = i;
    const a = i % cap, b = (i + 1) % cap;
    const f = (t0 - T[a]) / (T[b] - T[a]);
    return (this.total - (S[a] + f * (S[b] - S[a]))) / (this.lastT - t0);
  }
  #distance(d, first) {
    const { T, S, cap } = this, s0 = this.total - d;
    let i = Math.max(this.tail500, first);
    if (S[i % cap] > s0) return 0;
    while (i + 1 < this.head && S[(i + 1) % cap] <= s0) i++;
    this.tail500 = i;
    const a = i % cap, b = (i + 1) % cap, ds = S[b] - S[a];
    const t0 = T[a] + (ds > 0 ? ((s0 - S[a]) / ds) * (T[b] - T[a]) : 0);
    return d / (this.lastT - t0);
  }
}

/** Counts a rounding by the string rule: crossing the ray that runs outward from the mark
 *  while going downwind is +1, crossing it back is -1. The mark is rounded at +1, so a loop
 *  around the wrong side has to be unwound first. */
export class Rounding {
  /** ox, oy: unit vector outward from the course; dx, dy: unit vector downwind. */
  constructor(mark, x, y) { this.m = mark; this.wind = 0; this.inside = false; this.#rel(x, y); this.a0 = this.a; this.b0 = this.b; }
  #rel(x, y) {
    const { m } = this, rx = x - m.x, ry = y - m.y;
    this.a = rx * m.ox + ry * m.oy; this.b = rx * m.dx + ry * m.dy;
  }
  /** Returns 'rounded', 'wrong' (went past on the inside) or null. */
  update(x, y) {
    this.#rel(x, y);
    const { a, b, a0, b0 } = this;
    this.a0 = a; this.b0 = b;
    if ((b0 < 0) === (b < 0)) return null;
    const outer = a0 + (a - a0) * (b0 / (b0 - b)) > 0, down = b >= 0;
    if (!outer) { this.inside = down; return down ? 'wrong' : null; }
    this.wind += down ? 1 : -1;
    return this.wind >= 1 ? 'rounded' : null;
  }
}

const ORANGE = [1.0, 0.16, 0.02], YELLOW = [1.0, 0.62, 0.02], GREY = [0.45, 0.47, 0.48];

/** Lay a downwind slalom from the start position. Legs are broad reaches: the drop per leg is
 *  0.36 of its width, a true wind angle of 110 degrees (DESIGN CHOICE). `depth(x, y)` keeps
 *  marks and legs off the beach: narrower courses and the other tack are tried in turn. */
export function planSlalom({ x, y, dirTo, side = 1, depth = () => 10, contains = () => true, marks = 4, minDepth = 1.2 }) {
  const d = [Math.cos(dirTo), Math.sin(dirTo)];
  let best = null;
  for (const width of [170, 140, 110, 85, 65]) for (const s of [side, -side]) {
    const h = dirTo + Math.PI + s * Math.PI / 2, f = [Math.cos(h), Math.sin(h)]; // first leg, across the wind
    const at = (u, v) => ({ x: x + f[0] * u + d[0] * v, y: y + f[1] * u + d[1] * v });
    const drop = 0.36 * width, lead = 25;
    const start = [at(lead, -14), at(lead, 14)];
    const list = [];
    for (let i = 0; i < marks; i++) {
      const out = i % 2 ? -1 : 1;
      const m = at(out > 0 ? lead + width : lead, drop * (i + 0.75));
      // With the sail to port the first leg runs to the right of downwind, so bearing away is a
      // turn to port and the mark stays on that hand; the next one is on the other.
      list.push({ ...m, ox: f[0] * out, oy: f[1] * out, dx: d[0], dy: d[1], leave: out * s > 0 ? 'port' : 'starboard' });
    }
    let shallow = Infinity, p = { x, y }, length = 0;
    for (const m of [...start, ...list]) {
      for (let k = 0; k <= 8; k++) shallow = Math.min(shallow, depth(p.x + (m.x - p.x) * k / 8, p.y + (m.y - p.y) * k / 8));
      shallow = Math.min(shallow, depth(m.x + (m.ox ?? 0) * 25, m.y + (m.oy ?? 0) * 25)); // room to gybe outside
      if (!contains(m.x, m.y, 25)) shallow = Math.min(shallow, 0);
      p = m;
    }
    p = at(lead, 0);
    for (const m of list) { length += Math.hypot(m.x - p.x, m.y - p.y); p = m; }
    const plan = { side: s, twa: 95 * DEG, dirTo, start, f, marks: list, width, length, minDepth: shallow, ok: shallow >= minDepth };
    if (plan.ok) return plan;
    if (!best || plan.minDepth > best.minDepth) best = plan;
  }
  return best;
}

/** Position on a recorded track [{t,x,y,h}] at time t, or null outside it. */
export function ghostAt(track, t, out = {}) {
  if (!track?.length || t < track[0].t || t > track[track.length - 1].t) return null;
  let lo = 0, hi = track.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (track[m].t <= t) lo = m; else hi = m; }
  const a = track[lo], b = track[hi], f = b.t > a.t ? clamp((t - a.t) / (b.t - a.t), 0, 1) : 0;
  out.x = a.x + (b.x - a.x) * f; out.y = a.y + (b.y - a.y) * f;
  out.heading = a.h + wrapPi(b.h - a.h) * f;
  return out;
}

class Mode {
  constructor(id, ctx) {
    this.id = id; this.ctx = ctx; this.events = []; this.done = false;
    this.meter = new SpeedMeter();
    this.view = { title: '', main: '', sub: '', progress: null, buoys: [], target: null, ghost: null, ghostTime: 0, result: null };
  }
  say(text, tone = 'info', key = text) { this.events.push({ text, tone, key }); }
  drain() { const e = this.events; this.events = []; return e; }
  update(s, dt) { this.meter.push(s.t, s.x, s.y); this.step?.(s, dt); }
}

class FreeSail extends Mode {
  constructor(ctx) { super('free', ctx); }
}

class SpeedRun extends Mode {
  constructor(ctx) {
    super('speed', ctx);
    this.key = `speed.${ctx.venue}`;
    this.record = { two: 0, five: 0, ...ctx.best?.(this.key) };
    this.view.title = 'Speed run';
  }
  step(s) {
    const { meter, record, view } = this;
    const run = Math.min(1, meter.total / 500);
    view.main = run < 1 ? 'Warm-up' : '500 m average';
    view.sub = run < 1 ? `${Math.round(500 - meter.total)} m until the first 500 m counts` : '';
    view.progress = run < 1 ? run : null;
    view.speed = run < 1 ? null : meter.now500;
    // Announced once the peak has passed, not on every step of the climb.
    if (meter.best2 > record.two + 0.05) { record.two = meter.best2; this.fresh = 'best 2 s'; this.freshAt = s.t; this.save(); }
    if (meter.best500 > record.five + 0.05) { record.five = meter.best500; this.fresh = 'best 500 m'; this.freshAt = s.t; this.save(); }
    if (this.fresh && s.t - this.freshAt > 3) { this.say(`New record at this venue: ${this.fresh}`, 'good', 'record'); this.fresh = null; }
  }
  save() { this.ctx.save?.(this.key, this.record); }
}

class Slalom extends Mode {
  constructor(ctx) {
    super('slalom', ctx);
    this.plan = ctx.plan ?? planSlalom(ctx);
    // A ghost only makes sense on the same course.
    const { plan } = this, last = plan.marks[plan.marks.length - 1];
    this.key = `slalom.${ctx.venue}.${Math.round(ctx.windKn ?? 0)}`;
    this.sign = [plan.start[0], ...plan.marks].map((m) => `${Math.round(m.x)},${Math.round(m.y)}`).join(' ');
    const best = ctx.best?.(this.key);
    this.best = best?.sign === this.sign && best.time > 0 ? best : null;
    this.last = last;
    this.view.title = 'Slalom';
    this.view.ghost = this.best?.track ?? null;
    this.next = -1; this.splits = []; this.track = []; this.t0 = null; this.time = 0;
    this.#buoys();
  }
  #buoys() {
    const { plan, next } = this;
    this.view.buoys = [
      ...plan.start.map((m, i) => ({ x: m.x, y: m.y, color: YELLOW, active: next < 0 && !this.done, label: next < 0 && !i ? 'Start' : '' })),
      ...plan.marks.map((m, i) => ({ x: m.x, y: m.y, color: i < next || this.done ? GREY : ORANGE, active: i === Math.max(next, 0) && next >= 0 && !this.done, label: String(i + 1) })),
    ];
  }
  /** Did the last move cross the start line toward the first mark? */
  #crossedStart(s) {
    const [a, b] = this.plan.start, { f } = this.plan;
    const u = (s.x - a.x) * f[0] + (s.y - a.y) * f[1], v = ((s.x - a.x) * (b.x - a.x) + (s.y - a.y) * (b.y - a.y)) / ((b.x - a.x) ** 2 + (b.y - a.y) ** 2);
    const p = this.prev; this.prev = { u, v, t: s.t };
    if (!p || !(p.u < 0 && u >= 0)) return null;
    const k = p.u / (p.u - u), at = p.v + (v - p.v) * k;
    return at >= 0 && at <= 1 ? p.t + (s.t - p.t) * k : null;
  }
  step(s, dt) {
    if (this.done) return;
    const { plan, view } = this, n = plan.marks.length;
    const started = this.next <= 0 ? this.#crossedStart(s) : null; // the clock may be restarted before mark 1
    if (started !== null) {
      this.t0 = started; this.next = 0; this.splits = []; this.track = [{ t: 0, x: s.x, y: s.y, h: s.heading }];
      this.round = new Rounding(plan.marks[0], s.x, s.y);
      this.#buoys(); this.say('Clock running', 'good', 'start');
    }
    if (this.next < 0) {
      const [a, b] = plan.start;
      view.main = 'Cross the start line'; view.sub = 'Between the two yellow buoys';
      view.target = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, leave: null };
      view.ghostTime = 0;
      return;
    }
    this.time = s.t - this.t0; view.ghostTime = this.time;
    if (this.time - this.track[this.track.length - 1].t >= 0.1 - 1e-6 && this.track.length < 6000) this.track.push({ t: +this.time.toFixed(3), x: +s.x.toFixed(2), y: +s.y.toFixed(2), h: +s.heading.toFixed(3) });
    const { b0, wind: w0 } = this.round, what = this.round.update(s.x, s.y), mark = plan.marks[this.next];
    // Going back up on the outside is a loop the wrong way round, and coming down again only undoes it.
    if (what === 'wrong') this.say(`Wrong side of buoy ${this.next + 1}. Go back up the way you came, then leave it to ${mark.leave}`, 'bad', 'wrong');
    else if (!what && this.round.wind > w0) this.say(`Not counted: that only undid the wrong loop. Go back up between buoy ${this.next + 1} and the course, then leave it to ${mark.leave}`, 'bad', 'wrong');
    if (what === 'rounded') {
      const b = this.round.b, split = this.time - dt * (b / (b - b0)); // interpolated crossing
      this.splits.push(split);
      const ref = this.best?.splits?.[this.next];
      this.next++;
      if (this.next === n) { this.#finish(split, s); return; }
      this.say(`Buoy ${this.next} rounded${ref ? `, ${signed(split - ref)} s on your best` : ''}`, !ref || split <= ref ? 'good' : 'info', 'mark');
      this.round = new Rounding(plan.marks[this.next], s.x, s.y);
      this.#buoys();
    }
    const m = plan.marks[this.next];
    view.main = null; view.time = this.time;
    view.sub = `Buoy ${this.next + 1} of ${n}: leave it to ${m.leave}`;
    view.target = { x: m.x, y: m.y, leave: m.leave };
  }
  #finish(time, s) {
    const old = this.best;
    this.done = true; this.time = time; this.next = this.plan.marks.length;
    this.track.push({ t: +time.toFixed(3), x: +s.x.toFixed(2), y: +s.y.toFixed(2), h: +s.heading.toFixed(3) });
    const record = !old || time < old.time;
    if (record) { this.best = { time, splits: this.splits, track: this.track, sign: this.sign }; this.ctx.save?.(this.key, this.best); }
    this.#buoys();
    this.view.target = null; this.view.time = time; this.view.sub = record ? 'New best' : `Best ${old.time.toFixed(2)} s`;
    this.view.result = { title: record ? 'New best run' : 'Finished', time, delta: old ? time - old.time : null, splits: this.splits.slice(), refSplits: old?.splits ?? null };
  }
}
const signed = (x) => (x < 0 ? '−' : '+') + Math.abs(x).toFixed(2);

/** Airtime from the airborne flag: skips shorter than 0.08 s of water contact are one jump. */
export class JumpTimer {
  constructor() { this.up = false; this.t0 = 0; this.down = 0; this.last = 0; }
  /** Returns the airtime when a jump has ended, else 0. */
  update(airborne, t) {
    if (airborne) { if (!this.up) { this.up = true; this.t0 = t; } this.down = 0; this.now = t - this.t0; return 0; }
    if (!this.up) return 0;
    if (!this.down) this.down = t;
    if (t - this.down < 0.08) return 0;
    this.up = false; this.last = this.down - this.t0; this.now = 0;
    return this.last;
  }
}

/** Distance ridden on the front of the swell and the turns made there. */
export class RideMeter {
  // DESIGN CHOICE: a face steeper than 0.07 (10 m mean slope; 14 m/s chop alone gives 0.03), 3 m/s, and
  // 2 m/s of it with the wave start a ride, so sailing out over a wave is not one. It ends 1.2 s after
  // the face flattens below 0.03. A turn is a swing of the course by 50 degrees one way.
  constructor() { this.on = false; this.dist = 0; this.turns = 0; this.off = 0; }
  update(s, dt) {
    const afloat = !s.info.airborne && s.info.state === 'sailing';
    const steep = -(s.slope ?? 0);
    if (!this.on) {
      if (!(afloat && steep > 0.07 && s.speed > 3 && (s.along ?? 0) > 2)) return null;
      this.on = true; this.dist = 0; this.turns = 0; this.off = 0; this.acc = 0; this.lo = 0; this.hi = 0; this.way = 0; this.c0 = s.course;
    }
    const good = steep > 0.03 && s.speed > 2 && s.info.state !== 'fallen';
    this.off = good ? 0 : this.off + dt;
    if (good) this.dist += s.speed * dt;
    this.acc += wrapPi(s.course - this.c0); this.c0 = s.course;
    this.lo = Math.min(this.lo, this.acc); this.hi = Math.max(this.hi, this.acc);
    const swing = 50 * DEG;
    if (this.way <= 0 && this.acc - this.lo > swing) { this.way = 1; this.turns++; this.hi = this.acc; }
    else if (this.way >= 0 && this.hi - this.acc > swing) { this.way = -1; this.turns++; this.lo = this.acc; }
    if (this.off < 1.2 && s.info.state !== 'fallen') return null;
    this.on = false;
    return this.dist > 15 ? { dist: this.dist, turns: this.turns } : null;
  }
}

// DESIGN CHOICE, game rules: heat length in s, 100 points per second of a landed jump, 1 per metre
// ridden, 20 per turn.
export const HEAT = 300;
class WaveSession extends Mode {
  constructor(ctx) {
    super('wave', ctx);
    this.key = 'wave.' + ctx.venue; this.record = ctx.best?.(this.key)?.score ?? 0;
    this.jump = new JumpTimer(); this.ride = new RideMeter();
    this.score = 0; this.jumps = []; this.rides = []; this.pending = null; this.t0 = null;
    this.view.title = 'Wave session';
  }
  #landed() {
    const { air } = this.pending, p = Math.round(100 * air);
    this.pending = null; this.jumps.push(air); this.score += p;
    this.say(`${air.toFixed(1)} s jump, ${p} points`, 'good', 'jump');
  }
  #ridden(r) {
    const p = Math.round(r.dist + 20 * r.turns); this.rides.push(r); this.score += p;
    this.say(`${Math.round(r.dist)} m ride, ${r.turns} turn${r.turns === 1 ? '' : 's'}, ${p} points`, 'good', 'ride');
  }
  step(s, dt) {
    if (this.done) return;
    this.t0 ??= s.t;
    const left = HEAT - (s.t - this.t0), { view, ride } = this;
    const air = this.jump.update(!!s.info.airborne, s.t);
    // A jump counts when the rider is still sailing one second after landing.
    if (air > 0.35) this.pending = { air, t: s.t };
    if (this.pending) {
      if (s.info.state === 'fallen') { this.say(`${this.pending.air.toFixed(1)} s in the air, not landed`, 'bad', 'jump'); this.pending = null; }
      // Time is up: a landing the rider still stands on counts now.
      else if (s.t - this.pending.t > 1 || left <= 0) this.#landed();
    }
    const r = ride.update(s, dt);
    if (r) this.#ridden(r);
    else if (left <= 0 && ride.on && ride.dist > 15) { this.#ridden({ dist: ride.dist, turns: ride.turns }); ride.on = false; } // so does the ride under way
    view.main = `${this.score} points`; view.time = undefined;
    view.sub = ride.on ? `Riding: ${Math.round(ride.dist)} m, ${ride.turns} turn${ride.turns === 1 ? '' : 's'}`
      : `${Math.floor(Math.max(0, left) / 60)}:${String(Math.floor(Math.max(0, left) % 60)).padStart(2, '0')} left`;
    if (left <= 0) {
      this.done = true;
      const record = this.score > this.record;
      if (record) this.ctx.save?.(this.key, { score: this.score });
      view.result = {
        title: record ? 'New best session' : 'Time', points: this.score, record: Math.max(this.record, this.score),
        rows: [['Jumps landed', String(this.jumps.length)], ['Longest jump', `${Math.max(0, ...this.jumps).toFixed(1)} s`],
          ['Waves ridden', String(this.rides.length)], ['Longest ride', `${Math.round(Math.max(0, ...this.rides.map((r) => r.dist)))} m`],
          ['Turns', String(this.rides.reduce((a, r) => a + r.turns, 0))]],
      };
    }
  }
}

const KEYS = {
  keys: { ease: 'the down arrow', left: 'left arrow', right: 'right arrow', gybe: 'G', pump: 'the space bar', steer: 'the left and right arrows' },
  pad: { ease: 'the right trigger', left: 'the stick left', right: 'the stick right', gybe: 'B', pump: 'A', steer: 'the left stick' },
  touch: { ease: 'the right slider', left: 'your left thumb left', right: 'your left thumb right', gybe: 'Gybe', pump: 'Jump', steer: 'your left thumb' },
};
// Expert controls: other keys open the sail, the trigger closes it, and the sheet stays where it is left.
const EXPERT = {
  keys: { ...KEYS.keys, open: 'hold S', sheet: 'Hold S until the pull drops, then hold W to close the sail again.' },
  pad: { ...KEYS.pad, open: 'let the right trigger go', sheet: 'Let the right trigger go, then pull it again.' },
  touch: { ...KEYS.touch, open: 'slide down', sheet: 'Slide down, then slide up again.' },
};
// DESIGN CHOICE: the speeds, angles and times that count as success; they are teaching goals.
// `hold` is how long the condition must last. `test` reads the sample and the lesson's memory `m`.
export const LESSON = [
  { id: 'move', title: 'Get moving', hold: 2,
    text: (k) => `The sail is set for you. Steer across the wind with ${k.steer} and let it pull.`,
    hint: (k, s) => (s.info.twa < 60 * DEG ? 'You point too close to the wind. Turn away from the red zone on the dial.' : s.info.twa > 140 * DEG ? 'You point almost straight downwind. Turn back across the wind.' : `Tap ${k.pump} to pump the sail and get going.`),
    test: (s) => s.speed > 2.5 && upright(s) },
  { id: 'sheet', title: 'Open and close the sail', hold: 0.6,
    text: (k, m) => k.sheet ?? (m.eased ? 'Now let go. The sail closes and pulls again.' : `Hold ${k.ease} for a second. The sail opens and the pull drops.`),
    hint: (k) => k.sheet ?? `Hold ${k.ease} until the sail bar reads Luffing or the pull drops, then let go.`,
    test: (s, m) => {
      if (s.power < 0.4 && upright(s)) m.easedFor = (m.easedFor ?? 0) + s.dt;
      if ((m.easedFor ?? 0) > 0.8) m.eased = true;
      return m.eased && s.power > 0.85;
    } },
  { id: 'plane', title: 'Get planing', hold: 3,
    text: () => 'Sail across the wind or a little away from it until the board lifts and skims.',
    hint: (k, s) => (s.info.twa < 85 * DEG ? 'Turn a little further away from the wind to pick up speed.' : s.info.twa > 130 * DEG ? 'Turn back toward the wind: you are running away from your power.' : `Pump with ${k.pump} when a gust comes.`),
    test: (s) => !!s.info.planing && upright(s) },
  { id: 'up', title: 'Steer upwind', hold: 2,
    text: () => 'Turn toward the wind until the needle is near the red zone. Stop before you enter it.',
    hint: (k, s) => (s.info.twa > 68 * DEG ? `Hold ${towardWind(s) > 0 ? k.left : k.right} until you point closer to the wind.` : 'Too slow: turn away a little and let the board run.'),
    test: (s) => s.info.twa < 66 * DEG && s.info.twa > 35 * DEG && s.speed > 2 && upright(s) },
  { id: 'down', title: 'Bear away', hold: 2,
    text: () => 'Now turn away from the wind, past across. Expect the board to speed up.',
    hint: (k, s) => `Hold ${towardWind(s) > 0 ? k.right : k.left}. If the pull gets too strong, ${k.open ?? `use ${k.ease}`}.`,
    test: (s) => s.info.twa > 112 * DEG && s.speed > 2 && upright(s) },
  { id: 'gybe', title: 'Gybe', hold: 1.5,
    text: (k) => `Press ${k.gybe}. The rider carves downwind and flips the sail to the other side.`,
    hint: () => 'Start the gybe with speed, from a broad reach. If you fall, wait for the waterstart and try again.',
    enter: (s, m) => { m.side = s.side; },
    test: (s, m) => s.side === -m.side && s.info.state === 'sailing' && s.speed > 1.5 && s.info.twa > 45 * DEG },
];
const upright = (s) => s.info.state === 'sailing' && !s.info.crash;
/** +1 when a turn to port heads up. Sail to port means the wind comes from starboard. */
const towardWind = (s) => (s.side > 0 ? -1 : 1);

class Lesson extends Mode {
  constructor(ctx) {
    super('lesson', ctx);
    this.i = 0; this.held = 0; this.since = 0; this.memory = {}; this.entered = false;
    this.view.title = 'First lesson'; this.device = 'keys'; this.expert = false;
  }
  step(s, dt) {
    if (this.done) return;
    const { view } = this, st = LESSON[this.i], m = this.memory, words = this.expert ? EXPERT : KEYS, k = words[this.device] ?? words.keys;
    s.dt = dt;
    if (!this.entered) { st.enter?.(s, m); this.entered = true; }
    this.since += dt;
    this.held = st.test(s, m) ? this.held + dt : Math.max(0, this.held - 2 * dt);
    view.main = st.title; view.step = `Step ${this.i + 1} of ${LESSON.length}`;
    view.sub = this.since > 14 && this.held === 0 ? st.hint(k, s) : st.text(k, m); // stuck: say what to change
    view.progress = clamp(this.held / st.hold, 0, 1);
    if (this.held < st.hold) return;
    this.i++; this.held = 0; this.since = 0; this.memory = {}; this.entered = false;
    if (this.i < LESSON.length) { this.say(`${st.title}: done`, 'good', 'step'); return; }
    this.done = true;
    this.ctx.save?.('lesson', { done: true });
    view.progress = 1; view.sub = '';
    view.result = { title: 'Lesson complete', text: 'You can plane, steer both ways and gybe. Try the slalom next.' };
  }
}

/** Swell slope along its travel, over a 10 m baseline so that chop averages out. */
export function swellSlope(sea, x, y, t, dirTo) {
  const c = Math.cos(dirTo) * 5, s = Math.sin(dirTo) * 5;
  return (sea.elevation(x + c, y + s, t) - sea.elevation(x - c, y - s, t)) / 10;
}

/** ctx = { venue, windKn, dirTo, side, x, y, depth, best(key), save(key, value) } */
export function createMode(id, ctx) {
  const M = { free: FreeSail, speed: SpeedRun, slalom: Slalom, wave: WaveSession, lesson: Lesson }[id] ?? FreeSail;
  return new M(ctx);
}
