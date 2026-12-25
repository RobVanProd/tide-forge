// Analytic boards in the station-table format of the contract, for tests that must
// not depend on baked assets. Dimensions come from CALIBRATION.md where it lists
// them; outline, rocker and thickness laws are DESIGN CHOICES.
import { clamp, smoothstep } from './math.js';

// tail: width at the transom (m). wide: position of the widest point / length.
// scoop: rise of the nose bottom (m). Volume is met by scaling the thickness.
export const PRESETS = {
  wave: { id: 'wave85', name: 'Wave 85', length: 2.26, beam: 0.575, volume: 85, mass: 6.05,
    tail: 0.24, wide: 0.5, flatRun: 0.75, scoop: 0.26, finX: 0.13, mastX: [1.1, 1.3] },
  freeride: { id: 'freeride115', name: 'Freeride 115', length: 2.41, beam: 0.69, volume: 115, mass: 7.0,
    tail: 0.34, wide: 0.52, flatRun: 0.94, scoop: 0.2, finX: 0.13, mastX: [1.2, 1.4] },
  slalom: { id: 'slalom125', name: 'Slalom 125', length: 2.44, beam: 0.74, volume: 125, mass: 7.4,
    tail: 0.42, wide: 0.54, flatRun: 1.05, scoop: 0.17, finX: 0.12, mastX: [1.2, 1.4] },
  // Volume of the RS:X is not on the calibration sheet: DESIGN CHOICE.
  rsx: { id: 'rsx', name: 'RS:X-like', length: 2.86, beam: 0.93, volume: 236, mass: 19.5,
    tail: 0.55, wide: 0.52, flatRun: 1.3, scoop: 0.2, finX: 0.15, mastX: [1.3, 1.5] },
};

/** Half width at x: a smooth tail curve into an elliptical nose. */
const outline = (p, x) => {
  const hb = p.beam / 2, xw = p.wide * p.length;
  if (x <= xw) {
    const s = 1 - x / xw;
    const corner = Math.sqrt(1 - (1 - clamp(x / 0.03, 0, 1)) ** 2); // rounded tail corners
    return (hb - (hb - p.tail / 2) * s ** 2.1) * (0.93 + 0.07 * corner);
  }
  const s = clamp((x - xw) / (p.length - xw), 0, 1);
  return hb * Math.max(1 - s ** 2.3, 0) ** 0.6;
};

const bottomLine = (p, x) =>
  (x <= p.flatRun ? 0 : p.scoop * ((x - p.flatRun) / (p.length - p.flatRun)) ** 2.3);

/** Bottom and unit-thickness deck height at lateral fraction e = y / halfBeam. */
const section = (p, x, hb, e, T, out) => {
  const bend = smoothstep(0.45 * p.flatRun, 1.1 * p.flatRun, x); // 0 = hard edge, 1 = round rail
  const inboard = (1 - e) * hb;                              // distance from the rail
  const r = 0.045 * bend;
  const tuck = r > 1e-9 && inboard < r ? r - Math.sqrt(Math.max(r * r - (r - inboard) ** 2, 0)) : 0;
  const thick = T * (1 - 0.3 * e * e);
  const rd = Math.min(0.05, hb);
  const round = inboard < rd ? 1 - Math.sqrt(Math.max(1 - (1 - inboard / rd) ** 2, 0)) : 0;
  const zb = bottomLine(p, x) + Math.min(tuck, 0.45 * thick);
  const zt = bottomLine(p, x) + thick * (1 - 0.4 * round);
  out.zb = zb;
  out.zt = Math.max(zt, zb);
  return out;
};

const thicknessLine = (p, x) => {
  const s = x / p.length;
  // Full amidships, 65% at the tail, thin at the nose.
  return (0.65 + 0.35 * smoothstep(0, 0.4, s)) * (1 - 0.72 * smoothstep(0.62, 1, s));
};

/** Volume in litres by midpoint quadrature of the analytic shape itself. */
export const analyticVolume = (p, T, nx = 400, ny = 60) => {
  let v = 0;
  const o = {};
  for (let i = 0; i < nx; i++) {
    const x = ((i + 0.5) * p.length) / nx, hb = outline(p, x), t = T * thicknessLine(p, x);
    for (let j = 0; j < ny; j++) {
      section(p, x, hb, (j + 0.5) / ny, t, o);
      v += (o.zt - o.zb) * hb;
    }
  }
  return (2 * v * p.length * 1000) / (nx * ny);
};

/** Station table of an analytic board. `spec` is a preset name or an object of overrides. */
export const analyticBoard = (spec = 'freeride', nStations = 41, K = 17) => {
  const p = { ...PRESETS.freeride, ...(typeof spec === 'string' ? PRESETS[spec] : spec) };
  let T = 0.12;
  for (let it = 0; it < 30; it++) T *= p.volume / analyticVolume(p, T, 200, 40); // secant-free, monotone
  const stations = [];
  const o = {};
  for (let i = 0; i < nStations; i++) {
    // Cosine clustering at the nose, where the outline closes quickly.
    const x = p.length * Math.sin(((i / (nStations - 1)) * Math.PI) / 2);
    const hb = outline(p, x), t = T * thicknessLine(p, x);
    const st = { x, halfBeam: hb, y: [], zb: [], zt: [] };
    for (let j = 0; j < K; j++) {
      const e = Math.sin(((j / (K - 1)) * Math.PI) / 2); // clustered at the rail
      section(p, x, hb, e, t, o);
      st.y.push(e * hb); st.zb.push(o.zb); st.zt.push(o.zt);
    }
    stations.push(st);
  }
  const strapX = [0.3, 0.75];
  const deck = (x) => bottomLine(p, x) + T * thicknessLine(p, x);
  return {
    id: p.id, name: p.name, length: p.length, beam: p.beam, volume: p.volume, mass: p.mass,
    thickness: T, flatRun: p.flatRun, stations, finX: p.finX, mastX: p.mastX,
    straps: { front: [strapX[1], 0.9 * outline(p, strapX[1]), deck(strapX[1])],
      rear: [strapX[0], 0.9 * outline(p, strapX[0]), deck(strapX[0])] },
    deckZ: deck((p.mastX[0] + p.mastX[1]) / 2), mesh: null,
  };
};

/** Rectangular flat plate with hard edges: the prismatic reference of the planing data. */
export const flatPlate = ({ length = 3, beam = 0.6, thickness = 0.4, stations = 41 } = {}) => {
  const st = [];
  for (let i = 0; i < stations; i++) {
    st.push({ x: (length * i) / (stations - 1), halfBeam: beam / 2,
      y: [0, beam / 4, beam / 2], zb: [0, 0, 0], zt: [thickness, thickness, thickness] });
  }
  return { id: 'plate', name: 'Flat plate', length, beam, volume: length * beam * thickness * 1000, mass: 10,
    thickness, flatRun: length, stations: st, finX: 0.1, mastX: [1, 1.2], deckZ: thickness, mesh: null };
};
