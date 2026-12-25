// Sea, wind, craft and pilot, advanced together in steps of exactly 1/60 s.
// The same class runs in the page, in the tests and in the gates.
import { Sea, FlatSea } from './sea.js';
import { Wind } from './wind.js';
import { Craft } from './craft.js';
import { Pilot, makeControls, makeCommand } from './pilot.js';
import { venues } from './venue.js';
import { makeKit, defaultsFor } from './kits.js';
import { analyticBoard } from './testHull.js';
import { wrapPi } from './math.js';

export const STEP = 1 / 60;
const ANALYTIC = { wave85: 'wave', freeride115: 'freeride', slalom125: 'slalom', rsx: 'rsx' };

/**
 * Speed of a start nobody asked a speed for. DESIGN CHOICE: on the plane where the wind can keep it there
 * (U² S / rider mass above 7 m³/s² per kg, courses 70 to 130 degrees), else at walking pace.
 * A board that sinks under its rider can only be started planing.
 */
export const startSpeed = (kit, U, twa) => {
  const sinks = kit.board.volume * 1.025 < kit.totalMass, runs = (U * U * kit.sail.area) / kit.rider.mass > 7 && twa > 1.2 && twa < 2.3;
  return U > 6 && (sinks || runs) ? 7.5 : 2.5;
};

/** Kit by names and sizes. `tables` maps board ids to baked station tables; without one the analytic board serves. */
export const kitFor = ({ board, sail, fin, rider }, tables = {}) => makeKit({ board: tables[board] ?? analyticBoard(ANALYTIC[board] ?? 'freeride'), sail, fin, rider });

export class World {
  /**
   * venue: id or venue object; `flat: true` gives still water. swell: null, or {Hs, Tp, dirTo}.
   * speed: m/s at the start; left out, a speed the wind can keep up.
   * aid: 0 to 1, balance help for a player (AID in craft.js); it is not physics, so it is off unless asked for.
   * kit: from makeKit, or left out for the rule-of-thumb choice for this wind.
   */
  constructor({ seed = 1, venue = 'bay', U10, windDirTo, gustiness = 1, swell, kit, twa, side, x, y, speed, skill = 1, flat = false, tables, aid = 0 } = {}) {
    const V = typeof venue === 'string' ? venues[venue] : venue, W = V.defaultWind;
    const U = U10 ?? W.U10, dirTo = windDirTo ?? W.dirTo;
    this.venue = V; this.seed = seed;
    this.sea = flat ? new FlatSea() : new Sea({ seed, venue: V, wind: { U10: U, dirTo }, swell });
    this.wind = new Wind({ seed, U10: U, dirTo, gustiness });
    this.kit = kit ?? kitFor(defaultsFor(U), tables);
    const s = side ?? V.spawn?.side ?? 1, a = twa ?? V.spawn?.twa ?? Math.PI / 2;
    this.t = 0; this.steps = 0;
    this.sea.advance(0);
    this.craft = new Craft({ kit: this.kit, sea: this.sea, wind: this.wind, x: x ?? V.spawn?.x ?? 0, y: y ?? V.spawn?.y ?? 0,
      heading: wrapPi(dirTo + Math.PI + s * a), side: s, speed: speed ?? startSpeed(this.kit, U, a), aid });
    this.pilot = new Pilot({ skill });
    this.controls = makeControls();
    this.idle = makeCommand();
  }

  /** One frame of 1/60 s. The command is read once, the controls hold for the frame. */
  step(command = this.idle) {
    // Counting steps keeps the clock exact for any length of run.
    this.sea.advance(++this.steps * STEP);
    this.pilot.update(this.craft, this.wind, command, STEP, this.controls);
    this.craft.step(this.controls, STEP);
    this.t = this.craft.t = this.steps * STEP;
    return this;
  }
}
