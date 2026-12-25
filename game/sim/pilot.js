// The sailor's head: turns a command (course, steering, power) into the intentions of
// rider.js. It only uses what a sailor can sense: apparent wind at the boom, attitude and
// turn rate of the board, speed, course, pull. It never touches a force.
//
// Every gain, angle and threshold here is a DESIGN CHOICE: this is skill, not physics.
import { clamp, interp, lerp, smoothstep, wrapPi, DEG } from './math.js';
import { sailForces, sailOut, sailState } from './sail.js';
import { SHEET_IN, SHEET_OUT } from './rider.js';
import { Manoeuvres } from './manoeuvres.js';

export const SKILL = {
  // steering; Fast is on the plane, Slow below 4 m/s
  turnGain: 1.8, turnFast: 0.12, turnSlow: 0.0519,      // 1/s, rad/s: how fast the held heading goes to the wanted one
  leadFast: 0.0696, leadSlow: 0.037,                   // rad, heading error he acts on
  rakeSumFast: 0.379, rakeSumSlow: 0.5, rakeOffFast: 0, rakeOffSlow: 4.5, rakeTurnFast: 0.245, rakeTurnSlow: 0.33, // rake per rad s, rad, rad/s
  edgeFast: 1, edgeSlow: 1.4,                         // rail per rad/s
  steerUp: 10, steerDown: 18, steerEase: 0.3,         // degrees/s at full steering, toward the wind and away from it: faster ones threw him; s to give in to it
  // when he gives up height to keep the board running: speeds m/s, courses in degrees
  keepFrom: 6, keepTo: 8.5, keepCourse: 105, wayFrom: 1.64, wayTo: 2.6, wayCourse: 95,
  // getting onto the plane: wind² x sail / mass (m³/s² per kg) he starts and goes all out at, s; course while slow and past the hump
  tryFrom: 5, tryTo: 7, tryLag: 1.2, launchSlow: 115, launchFast: 104, launchMost: 45,
  launchFrom: 75, launchTo: 92, // asked to sail higher than this he wants height, not the plane: no bearing away for it, all of it from there on
  // the fin has let go: how fast he feels it s, share of the sail he keeps, how fast he opens and closes it 1/s, leeway he turns
  // the board to degrees, how much faster than usual rad/s, and the mast he throws forward for it
  slipFrom: 4.5, slipFeel: 0.08, slipKeep: 0.45, slipOpen: 5.5, slipClose: 2.8, slipLeeway: 1.1, slipTurn: 0.5, slipRake: 0.9,
  slackGain: 3.3, slackFast: 8.57,
  // sail: highest angle of attack running free, standing without wind for planing (easier on fin and man), over the hump
  angle: 16, angleSlow: 13, angleHump: 20, humpFrom: 2.5, freeFrom: 6.5, freeTo: 8, angleStep: 12.1, closing: 3.5, // degrees, m/s, degrees, s
  crouch: 0.3, // bent knees while he stands
  // trim, degrees: running free, and how much more over the hump; speeds at which he lets it come down
  freeTrim: 3, humpTrim: 3.5, trimFrom: 5, trimTo: 7, trimSense: 0.25, weightFast: 6, weightSlow: 0, weightStill: 0.06,
  hookIn: 600, hookOut: 60, holdFrom: 0.75, holdTo: 0.95, // N, N; hookIn: standing on the line he fell, so in practice he hooks in when he planes
  strapsIn: 5.8, strapsOut: 4.8,                      // m/s
};

/** Fresh intentions, all neutral. */
export const makeControls = () => ({ sheet: 0.8, rake: 0, edge: 0, weight: 0, crouch: 0, pump: 0, hook: false, flip: false, pop: false,
  stance: 0, trim: null, off: 0, turn: 0, slip: 0 }); // this line is an addition to the contract; slip 0..1: the fin is loose, come in
export const makeCommand = () => ({ steer: 0, twa: null, side: null, power: 1, weight: 0, gybe: false, tack: false, pump: false, jump: false, override: null });

/**
 * What a practised sailor knows about his sail: the angle of attack with the best drive for
 * every apparent wind angle, found on the sail model itself. A newton sideways costs
 * `price` newtons of drag at the fin and the hull.
 */
export function trimTable(sail, aws = 9, price = 0.06) {
  const pose = { foot: [0, 0, 0], footV: [0, 0, 0], q: [1, 0, 0, 0], w: [0, 0, 0] }, out = sailOut(), a = [], X = [], Y = [];
  for (let d = 2; d <= 60; d += d < 26 ? 2 : 6) {
    const c = Math.cos(d * DEG), s = Math.sin(d * DEG), st = sailState(sail, -1);
    const wind = { at(x, y, z, t, o) { o[0] = aws * c; o[1] = aws * s; o[2] = 0; return o; } };
    for (let i = 0; i < 60; i++) sailForces(sail, pose, wind, 0, st, i < 40 ? 0.03 : 3, out);
    a.push(d * DEG); Y.push(-out.F[0] * s + out.F[1] * c); X.push(out.F[0] * c + out.F[1] * s); // lift, drag
  }
  const beta = [], best = [], full = [];
  for (let b = 15; b <= 175; b += 10) {
    const s = Math.sin(b * DEG), c = Math.cos(b * DEG);
    const J = (i) => Y[i] * s - X[i] * c - price * Math.abs(Y[i] * c + X[i] * s);
    let top = 0, k = 0;
    for (let i = 0; i < a.length; i++) top = Math.max(top, J(i));
    // The least angle that gives a share of it: the last few percent cost a stalled, heavy sail.
    const least = (share) => {
      while (k < a.length - 1 && J(k) < share * top) k++;
      const p = k > 0 ? J(k - 1) : 0;
      return k > 0 ? lerp(a[k - 1], a[k], clamp((share * top - p) / Math.max(J(k) - p, 1e-6), 0, 1)) : a[0];
    };
    beta.push(b * DEG); best.push(least(0.92)); full.push(least(0.99));
  }
  return { beta, best, full };
}

const FIN_LIMIT = 9 * DEG; // angle of attack of the fin the sailor stays below
const DEEP = 140 * DEG; // with the wind from further aft the rig cannot be held beside the body
const SLIDE = 7 * DEG; // leeway he makes up for; with more he is stalled and needs way on, not height
const toward = (x, goal, step) => (x < goal ? Math.min(goal, x + step) : Math.max(goal, x - step));

export class Pilot {
  constructor({ skill = 1 } = {}) { this.skill = skill; this.moves = new Manoeuvres(); this.reset(); }
  reset() {
    this.table = null; this.course = null; this.wind = null; this.alpha = 8 * DEG; this.ease = 1; this.spill = 0; this.rakeI = 0; this.trimI = 0;
    this.planing = false; this.steering = false; this.speed = 0; this.weight = 0; this.pull = 0; this.hang = false; this.last = null; this.edge = 0; this.slack = 0; this.launch = 0; this.keen = 1;
    this.slow = 0; this.fin = 0; this.gone = 0; this.slide = 0; this.trimSlow = 0; this.aim = 0; this.rate = 0;
  }

  update(craft, wind, command, dt, controls) {
    const i = craft.info, u = controls, side = craft.rider.side, up = -side; // up: sign of a turn toward the wind
    if (!this.table || this.sail !== craft.sail) { this.sail = craft.sail; this.table = trimTable(craft.sail); }
    if (craft.state !== this.last) { if (craft.state === 'sailing') this.settle(i); this.last = craft.state; }
    if (this.moves.update(craft, command, dt, this)) return u; // manoeuvres.js has the helm
    command = this.moves.command ?? command;
    u.flip = false; u.pop = false; u.pump = command.pump ? 1 : 0; u.crouch = this.planing ? 0 : SKILL.crouch;
    if (craft.state !== 'sailing') { u.rake = 0; u.edge = 0; u.weight = 0; u.sheet = 0.7; u.hook = false; u.stance = 0; u.off = 0; u.turn = 0; return u; }
    const k = (T) => 1 - Math.exp(-dt / T), v = i.speed;
    this.speed += (v - this.speed) * k(0.3);

    // Getting going: a slow board asks more of its fin than it can give, and has a hump to climb. With wind enough
    // to plane he bears away until it runs. Easing would not help the fin, for its angle depends on the
    // direction of the sail's force, not on its size.
    this.fin += (Math.abs(i.finAlpha) - this.fin) * k(0.4);
    this.slack = clamp(this.slack + clamp(this.fin - FIN_LIMIT, -0.05, 0.1) * SKILL.slackGain * dt, 0, (this.planing ? SKILL.slackFast : 12) * DEG);
    this.slow = this.planing ? 0 : this.slow + dt;
    // Spin-out: the tail slides away to leeward. It stays so as long as the fin is loaded, so he takes the load off (sail
    // open, body in over the board) and turns the board back under him, to where it is really going.
    this.gone += (i.finVent - this.gone) * k(SKILL.slipFeel);
    const lost = smoothstep(0.3, 0.7, this.gone) * smoothstep(SKILL.slipFrom, SKILL.slipFrom + 1, v);
    // The hump asks for a wind² x sail / mass of about 7.5 on a course of 110 to 115 degrees (docs/windsurf/craft.md), so he
    // goes for it when the wind he feels comes near, which in unsteady wind is in the gusts, and else sails his course.
    const wind2 = (i.tws * i.tws * craft.sail.area) / craft.kit.rider.mass;
    this.launch += ((this.planing ? 0 : smoothstep(SKILL.tryFrom, SKILL.tryTo, wind2) * this.keen) - this.launch) * k(this.planing ? 1.5 : SKILL.tryLag);

    // --- where to go: a course to the wind, or the player's rate of turn
    const from = i.tws > 0.5 ? this.windFrom(i, side) : wrapPi(i.heading - side * 1.5);
    let goal, rate = 0;
    if (command.twa !== null && command.twa !== undefined) { goal = wrapPi(from + (command.side ?? side) * command.twa); this.course = goal; this.steering = false; } else {
      const s = clamp(command.steer ?? 0, -1, 1);
      this.course ??= i.course;
      if (Math.abs(s) > 0.02) {
        rate = s * (s * up > 0 ? SKILL.steerUp : SKILL.steerDown) * DEG; this.steering = true;
        // The target runs ahead of the board by what it turns in half a second, no further.
        this.course = wrapPi(this.course + rate * dt);
        this.course = wrapPi(i.course + clamp(wrapPi(this.course - i.course), -0.35 - 0.2 * Math.abs(rate), 0.35 + 0.2 * Math.abs(rate)));
      } else if (this.steering) { this.steering = false; this.course = wrapPi(i.course + 0.25 * i.yawRate); }
      goal = this.course;
    }
    // Stay on this side of the wind: the turns through it are manoeuvres of their own.
    const twaGoal = clamp(side * wrapPi(goal - from), 38 * DEG, DEEP);
    this.keen = smoothstep(SKILL.launchFrom * DEG, SKILL.launchTo * DEG, twaGoal);
    // Without way on there is nothing to hold height with: first off the wind, then up.
    // The same on the plane: rather a lower course than off the plane.
    const way = this.planing ? (1 - smoothstep(SKILL.keepFrom, SKILL.keepTo, this.speed)) * clamp(SKILL.keepCourse * DEG - twaGoal, 0, 1)
      : (1 - smoothstep(SKILL.wayFrom, SKILL.wayTo, this.speed)) * smoothstep(3, 6, i.tws) * clamp(SKILL.wayCourse * DEG - twaGoal, 0, 1);
    // Off the wind for less side force and more drive, further off the slower he is; from a broad reach he comes up to it.
    const off0 = lerp(SKILL.launchSlow, SKILL.launchFast, smoothstep(4, 5.5, this.speed)) * DEG - twaGoal, most = SKILL.launchMost * DEG;
    goal = wrapPi(from + side * (twaGoal + Math.max(way, this.slack, this.launch * clamp(off0, 0, most)) + this.launch * clamp(off0, -0.35, 0)));
    if (command.twa === null || command.twa === undefined) this.course = wrapPi(from + side * twaGoal);
    // Steer the board, not the slide: leeway enters slowly. The heading he holds, `aim`, moves toward the goal no
    // faster than he can follow: 0.1 rad/s at 9 m/s already changes the pull by a fifth.
    this.slide += (clamp(i.leeway, -SLIDE, SLIDE) - this.slide) * k(1.5);
    const lee = clamp(-up * i.leeway, 0, 0.6), save = lost * clamp(lee - SKILL.slipLeeway * DEG, 0, 0.5); // leeway to the lee side
    const fast = smoothstep(4, 7, v), want = lerp(wrapPi(goal - this.slide - this.aim), wrapPi(i.heading - up * save - this.aim), lost), miss = want, top = lerp(SKILL.turnSlow, SKILL.turnFast, smoothstep(1, 4, v)) + Math.abs(rate) + SKILL.slipTurn * lost;
    const turn = clamp(SKILL.turnGain * miss + rate, -top, top);
    this.rate += (turn - this.rate) * k(SKILL.steerEase);
    this.aim = wrapPi(this.aim + this.rate * dt);
    this.aim = wrapPi(i.heading + clamp(wrapPi(this.aim - i.heading), -SKILL.leadFast, SKILL.leadFast));
    const off = wrapPi(i.heading - this.aim), some = lerp(SKILL.leadSlow, SKILL.leadFast, smoothstep(1, 3, v));
    u.off = clamp(off, -some, some); u.turn = this.rate;

    // --- sail: best angle for this apparent wind, opened when the pull is more than can be held
    const beta = clamp(Math.abs(i.awBoat), 0, Math.PI), best = interp(this.table.beta, this.table.best, beta), full = interp(this.table.beta, this.table.full, beta);
    const over = i.holdFraction - 0.93;
    this.ease = clamp(this.ease - (over > 0 ? 5 * over : 0.6 * Math.max(over, -0.5)) * dt, 0.15, 1);
    this.spill = clamp(this.spill + (lost > 0.5 ? SKILL.slipOpen : -SKILL.slipClose) * dt, 0, 1 - SKILL.slipKeep);
    const power = clamp(command.power ?? 1, 0, 1);
    // He keeps some lift in hand: near the stall closing the sail no longer holds him up.
    // To climb the hump he takes what the sail has, as long as he can hold it.
    const push = smoothstep(SKILL.humpFrom, SKILL.humpFrom + 1, v) * (1 - smoothstep(SKILL.freeFrom, SKILL.freeTo, this.speed)) * (1 - smoothstep(SKILL.holdFrom, SKILL.holdTo, i.holdFraction));
    const aim = Math.min(lerp(best, full, push), (this.planing ? lerp(SKILL.angle, SKILL.angleHump, push) : lerp(SKILL.angleSlow, SKILL.angleHump, push * this.launch)) * DEG) * this.ease * (1 - this.spill) * power;
    this.alpha += (aim - this.alpha) * k(aim < this.alpha ? 0.12 : SKILL.closing); // open at once, close as the body follows
    this.alpha = Math.min(this.alpha, i.aoa + SKILL.angleStep * DEG);
    // The boom angle that gives it, judged from the angle felt now.
    const felt = i.aoa * (Math.sign(craft.sOut.info.aoa) === side * -1 ? 1 : -1), now = i.sheetAngle + felt;
    this.flow = this.flow === undefined ? now : this.flow + clamp(now - this.flow, -0.5, 0.5) * k(0.15);
    const boom = i.aws < 1 ? 25 * DEG : clamp(this.flow - this.alpha - (power < 0.02 ? 4 * DEG : 0), SHEET_IN, SHEET_OUT);
    u.sheet = (SHEET_OUT - boom) / (SHEET_OUT - SHEET_IN);
    u.trim = this.alpha;

    // --- stance: into the straps once the board runs free, back to the mast foot when it settles
    if (!this.planing && this.speed > SKILL.strapsIn && i.trim < 12 * DEG) this.planing = true;
    else if (this.planing && this.speed < SKILL.strapsOut) this.planing = false;
    u.stance = this.planing ? 1 : 0;
    this.pull += (i.boomTension - this.pull) * k(1);
    this.hang = this.planing || (this.pull > (this.hang ? SKILL.hookOut : SKILL.hookIn) && v > 2.5 && this.slow > 5);
    u.hook = this.hang;

    // --- steering: rake aft turns toward the wind, a loaded rail toward its side
    this.rakeI = clamp(this.rakeI + side * off * lerp(SKILL.rakeSumSlow, SKILL.rakeSumFast, fast) * dt, -0.8, 0.8);
    u.rake = clamp(this.rakeI + side * (off * lerp(SKILL.rakeOffSlow, SKILL.rakeOffFast, fast) - this.rate * lerp(SKILL.rakeTurnSlow, SKILL.rakeTurnFast, fast)) - SKILL.slipRake * lost, -1, 1);
    u.slip = lost;
    this.edge += (clamp(this.rate * lerp(SKILL.edgeSlow, SKILL.edgeFast, fast), -1, 1) - this.edge) * k(0.2);
    u.edge = this.edge;

    // --- weight: hold a trim that keeps the nose out and the tail from dragging
    // Level when slow; over the hump the board needs some nose up; low again when it runs.
    const trimGoal = (SKILL.freeTrim + SKILL.humpTrim * smoothstep(2.5, 3.5, v) * (1 - smoothstep(SKILL.trimFrom, SKILL.trimTo, v))) * DEG, trimErr = (this.trimSlow += (i.trim - this.trimSlow) * k(SKILL.trimSense)) - trimGoal;
    this.weight = clamp(lerp(SKILL.weightStill, 1, smoothstep(0.5, 2, v)) * lerp(SKILL.weightSlow, SKILL.weightFast, fast) * trimErr, -1, 1);
    u.weight = clamp(this.weight + (command.weight ?? 0), -1, 1);

    // --- jump: see manoeuvres.js
    this.moves.jump(craft, command, u, dt, this.planing);
    if (command.override) for (const n in command.override) if (command.override[n] !== undefined) u[n] = command.override[n];
    if (command.override && command.override.sheet !== undefined) u.trim = null; // raw hands
    return u;
  }

  /** Direction the true wind comes from, as sensed: apparent wind plus own motion, averaged over gusts. */
  windFrom(i, side) {
    const f = wrapPi(i.course + (i.fromSide ?? side) * -i.twa);
    this.wind = this.wind === null ? f : wrapPi(this.wind + wrapPi(f - this.wind) * 0.01);
    return this.wind;
  }
  /** Start of sailing, from the state the board is in. */
  settle(i) {
    this.speed = i.speed; this.edge = 0; this.slack = 0; this.launch = 0; this.keen = 1; this.slow = 0; this.fin = 0; this.gone = 0; this.slide = i.leeway; this.trimSlow = i.trim; this.aim = i.heading; this.rate = 0;
    this.course = null; this.wind = null; this.ease = 1; this.spill = 0; this.rakeI = 0; this.planing = i.speed > 5; this.hang = i.hooked; this.pull = i.boomTension; this.flow = undefined; this.weight = 0; this.alpha = Math.min(i.aoa, 14 * DEG);
  }
}
