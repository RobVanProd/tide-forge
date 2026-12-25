// Four cameras. No DOM. They follow the craft's horizontal position exactly and smooth
// only offsets, so speed never makes the board swim in the picture. Heave, roll and trim of the
// board are low-passed or ignored: the horizon stays level in every view.
// DESIGN CHOICE: every distance, angle and time constant here, set by eye.
import { DEG, clamp, lerp, wrapPi } from '../sim/math.js';

export const CAMERAS = [
  { id: 'chase', name: 'Chase' }, { id: 'board', name: 'On board' },
  { id: 'drone', name: 'Drone, side on' }, { id: 'wave', name: 'From the wave' },
];
/** Fraction of the way to the goal after dt with time constant tau; frame-rate independent. */
export const ease = (dt, tau) => 1 - Math.exp(-dt / tau);

export class CameraRig {
  constructor({ mode = 'chase', calm = false } = {}) {
    this.mode = mode; this.calm = calm;
    this.pos = [0, 0, 5]; this.target = [0, 0, 1]; this.up = [0, 0, 1]; this.fov = 52 * DEG;
    this.aspect = 16 / 9; this.orbit = 0;
    this.reset();
  }
  reset() { this.fresh = true; this.kick = 0; this.wasUp = false; }
  next() {
    const i = CAMERAS.findIndex((c) => c.id === this.mode);
    this.mode = CAMERAS[(i + 1) % CAMERAS.length].id; this.fresh = true;
    return CAMERAS[(i + 1) % CAMERAS.length].name;
  }
  /** idle: slow orbit behind the setup screen; shift moves the craft right and up in the
   *  picture, in fractions of its height, to stay clear of the panel. */
  update(world, dt, { idle = false, shift = null } = {}) {
    const { craft, sea } = world, { pose, info, t } = craft, b = pose.board.p;
    const side = pose.sail?.side ?? 1, speed = info.speed ?? 0;
    if (this.fresh) {
      this.heading = info.heading; this.course = speed > 1.5 ? info.course : info.heading; this.speed = speed;
      this.z = b[2]; this.side = side; this.water = null;
    }
    this.heading += wrapPi(info.heading - this.heading) * ease(dt, 0.45);
    // At a crawl the course is noise; blend toward it with speed.
    const track = info.heading + wrapPi(info.course - info.heading) * clamp((speed - 1) / 3, 0, 1);
    this.course += wrapPi(track - this.course) * ease(dt, 0.6);
    this.speed += (speed - this.speed) * ease(dt, 0.9);
    this.z += (b[2] - this.z) * ease(dt, info.airborne ? 0.25 : 0.55);
    this.side += (side - this.side) * ease(dt, 0.8);
    if (this.wasUp && !info.airborne && !this.calm) this.kick = 0.05; // landing: 5 cm, gone in 0.3 s
    this.wasUp = !!info.airborne; this.kick *= Math.exp(-dt / 0.1);

    // Middle of the board: the origin is at the tail.
    const hx = Math.cos(info.heading), hy = Math.sin(info.heading);
    const cx = b[0] + hx * 1.1, cy = b[1] + hy * 1.1, narrow = clamp(1.1 / this.aspect, 1, 2); // portrait screens stand further back
    const { pos, target } = this;
    const mode = idle ? 'idle' : this.mode === 'board' && !pose.rider?.feet?.[1] ? 'chase' : this.mode; // no feet on the board, no eyes to follow
    let fov = 52, clear = 0.9;
    if (mode === 'board') {
      const { hip, feet } = pose.rider, fx = (feet[0][0] + feet[1][0]) / 2, fy = (feet[0][1] + feet[1][1]) / 2, fz = (feet[0][2] + feet[1][2]) / 2;
      const l = Math.hypot(hip[0] - fx, hip[1] - fy, hip[2] - fz) || 1, k = 0.68 / l; // hips to eyes
      const e = [hip[0] + (hip[0] - fx) * k - b[0], hip[1] + (hip[1] - fy) * k - b[1], hip[2] + (hip[2] - fz) * k - this.z];
      const o = this.eye && !this.fresh ? this.eye : (this.eye = e.slice()), a = ease(dt, 0.22);
      for (let i = 0; i < 3; i++) o[i] += (e[i] - o[i]) * a;
      pos[0] = b[0] + o[0]; pos[1] = b[1] + o[1]; pos[2] = this.z + o[2] + 0.12;
      // Down far enough to keep the nose in the picture and a little toward the sail.
      const a1 = this.course + this.side * 0.2;
      target[0] = pos[0] + Math.cos(a1) * 12; target[1] = pos[1] + Math.sin(a1) * 12; target[2] = pos[2] - 3.4;
      fov = 72; clear = 0.35;
    } else if (mode === 'drone' || mode === 'idle') {
      if (mode === 'idle') this.orbit += dt * (this.calm ? 0 : 0.05);
      // Windward beam, so the sail does not hide the rider; a change of tack swings round the stern.
      const a = this.course + (mode === 'idle' ? 2.3 + this.orbit : Math.PI + this.side * 100 * DEG), d = (mode === 'idle' ? 10 : 12 + 0.25 * this.speed) * narrow;
      pos[0] = cx + Math.cos(a) * d; pos[1] = cy + Math.sin(a) * d; pos[2] = this.z + (mode === 'idle' ? 2.4 : 3.6);
      target[0] = cx + hx * 0.8; target[1] = cy + hy * 0.8; target[2] = this.z + 1.9;
      fov = 42; clear = 1.2;
    } else if (mode === 'wave') {
      const w = world.swellDir ?? this.swellDir ?? info.heading;
      const a = w + 0.45 * (this.side > 0 ? 1 : -1), d = 17 * narrow; // ahead of the wave, looking back at its face
      pos[0] = cx + Math.cos(a) * d; pos[1] = cy + Math.sin(a) * d; pos[2] = this.z + 2.2;
      target[0] = cx; target[1] = cy; target[2] = this.z + 1.7;
      fov = 44; clear = 1.4;
    } else {
      const c = Math.cos(this.course), n = Math.sin(this.course), d = (6.6 + 0.22 * this.speed) * narrow;
      const off = -this.side * 1.7; // to windward, where the rider hangs clear of the sail
      pos[0] = cx - c * d - n * off; pos[1] = cy - n * d + c * off; pos[2] = this.z + 2.5 + 0.05 * this.speed;
      const ahead = 2.5 + 0.25 * this.speed;
      target[0] = cx + c * ahead; target[1] = cy + n * ahead; target[2] = this.z + 1.25;
      fov = this.calm ? 54 : 54 + clamp(this.speed - 6, 0, 12) * 0.9;
    }
    if (shift) {
      const dx = target[0] - pos[0], dy = target[1] - pos[1], h = Math.hypot(dx, dy) || 1, k = 2 * Math.tan(fov * DEG / 2);
      target[0] -= dy * k * shift[0]; target[1] += dx * k * shift[0]; target[2] -= h * k * shift[1];
    }
    // Never under the surface, nor on a chop crest: the floor follows the water slowly upward
    // and at once when a wave is about to wet the lens.
    const depth = sea.venue?.depth?.(pos[0], pos[1]) ?? 10;
    const w = Math.max(sea.elevation(pos[0], pos[1], t), -depth);
    this.water = this.water === null ? w : lerp(this.water, w, ease(dt, w > this.water ? 0.15 : 0.6));
    const floor = Math.max(this.water + clear, w + 0.35 * clear);
    this.lift = this.fresh ? Math.max(0, floor - pos[2]) : Math.max(floor - pos[2], (this.lift ?? 0) * Math.exp(-dt / 0.5), 0);
    pos[2] += this.lift + this.kick * Math.sin(t * 60);
    this.fov += (fov * DEG - this.fov) * (this.fresh ? 1 : ease(dt, 0.5));
    this.fresh = false;
    return this;
  }
}

/** World point -> CSS pixels for the HUD labels; null when behind the camera. */
export function project(camera, p, width, height, out = {}) {
  const f = [camera.target[0] - camera.pos[0], camera.target[1] - camera.pos[1], camera.target[2] - camera.pos[2]];
  const l = Math.hypot(...f); f[0] /= l; f[1] /= l; f[2] /= l;
  const u = camera.up; let sx = f[1] * u[2] - f[2] * u[1], sy = f[2] * u[0] - f[0] * u[2], sz = f[0] * u[1] - f[1] * u[0];
  const sl = Math.hypot(sx, sy, sz) || 1; sx /= sl; sy /= sl; sz /= sl;
  const ux = sy * f[2] - sz * f[1], uy = sz * f[0] - sx * f[2], uz = sx * f[1] - sy * f[0];
  const rx = p[0] - camera.pos[0], ry = p[1] - camera.pos[1], rz = p[2] - camera.pos[2];
  const z = rx * f[0] + ry * f[1] + rz * f[2];
  if (z < 0.1) return null;
  const k = height / 2 / Math.tan(camera.fov / 2) / z;
  out.x = width / 2 + (rx * sx + ry * sy + rz * sz) * k;
  out.y = height / 2 - (rx * ux + ry * uy + rz * uz) * k;
  out.depth = z;
  return out;
}
