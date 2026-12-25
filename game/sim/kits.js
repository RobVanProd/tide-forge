// Equipment and rider: catalogues, masses, inertias and geometry. Pure data plus the
// arithmetic that derives one from the other; the board's station table is passed in.
//
// Board frame: x forward from the tail, y to port, z up from the bottom.
// Rig frame: origin at the mast foot, z up the mast, x toward the clew.
import { clamp, interp, KNOT } from './math.js';
import { makeSail } from './sail.js';

/** Dimensions from CALIBRATION.md. The RS:X volume, `finRange` for the slalom board, rake, aspect ratio and sail ranges are
 *  DESIGN CHOICES, except the slalom aspect ratio (0.37 m, 0.030 m²) and the RS:X fin. */
export const BOARDS = {
  wave85: { id: 'wave85', name: 'Wave 85', length: 2.26, width: 0.575, volume: 85, mass: 6.05,
    fin: 0.29, finRange: [0.275, 0.315], finAspect: 3.4, finRake: 30, sails: [3.4, 6.0] },
  freeride115: { id: 'freeride115', name: 'Freeride 115', length: 2.41, width: 0.69, volume: 115, mass: 7.0,
    fin: 0.40, finRange: [0.34, 0.44], finAspect: 4.2, finRake: 14, sails: [4.0, 8.5] },
  slalom125: { id: 'slalom125', name: 'Slalom 125', length: 2.44, width: 0.74, volume: 125, mass: 7.4,
    fin: 0.42, finRange: [0.37, 0.45], finAspect: 4.56, finRake: 6, sails: [6.0, 8.5] },
  rsx: { id: 'rsx', name: 'RS:X', length: 2.86, width: 0.93, volume: 220, mass: 19.5,
    fin: { span: 0.655, area: 0.063 }, finRange: [0.655, 0.655], finAspect: 6.81, finRake: 8, sails: [8.5, 9.5], finIncluded: true },
};

/** Mast lengths are the usual sizes; camber 0.095 for the two sails with camber inducers: DESIGN CHOICE.
 *  Luff and boom come from makeSail's size table. */
export const SAILS = [
  { id: 'wave34', name: 'Wave 3.4', area: 3.4, mast: 3.7 },
  { id: 'wave40', name: 'Wave 4.0', area: 4.0, mast: 3.7 },
  { id: 'wave47', name: 'Wave 4.7', area: 4.7, mast: 4.0 },
  { id: 'wave53', name: 'Wave 5.3', area: 5.3, mast: 4.0 },
  { id: 'free60', name: 'Freeride 6.0', area: 6.0, mast: 4.3 },
  { id: 'free70', name: 'Freeride 7.0', area: 7.0, mast: 4.6 },
  { id: 'race78', name: 'Slalom 7.8', area: 7.8, mast: 4.6, camber: 0.095 },
  { id: 'race85', name: 'Slalom 8.5', area: 8.5, mast: 4.9, camber: 0.095 },
  { id: 'rsx95', name: 'RS:X 9.5', area: 9.5, mast: 5.2, mass: 12.5, com: 2.3 },
];

/** Spans offered per board, 2 cm apart. */
export const finsFor = (boardId) => {
  const b = BOARDS[boardId], [lo, hi] = b.finRange, list = [];
  for (let s = lo; s < hi + 1e-9; s += boardId === 'wave85' ? 0.01 : 0.02) list.push(finSpec(b, Math.round(s * 1000) / 1000));
  return list;
};

/** Fin from a span (m) or from {span, area}. DESIGN CHOICE: 14 kg of laminate per m² of planform. */
export function finSpec(board, fin) {
  const span = typeof fin === 'number' ? fin : fin.span;
  const area = (typeof fin === 'object' && fin.area) || (span * span) / board.finAspect;
  return { span, area, chord: area / span, rakeDeg: fin.rakeDeg ?? board.finRake, mass: 14 * area };
}

export const RIDER_MASS = [45, 110];
const REF_MASS = 77.5, REF_HEIGHT = 1.79; // DESIGN CHOICE: height that goes with the 77.5 kg rider

/** Rider geometry. The hips and the lean limit are measured on a 77.5 kg rider; the rest follows body
 *  height with segment ratios after Winter: DESIGN CHOICE. */
export function makeRider(spec) {
  const o = typeof spec === 'number' ? { mass: spec } : spec;
  const mass = clamp(o.mass, RIDER_MASS[0], RIDER_MASS[1]);
  const height = o.height ?? REF_HEIGHT * Math.pow(mass / REF_MASS, 0.25);
  const h = height / REF_HEIGHT, skin = Math.pow(mass / REF_MASS, 2 / 3);
  return {
    mass, height,
    hip: 1.03 * h,                       // feet to centre of mass, legs straight
    hipMin: 0.55 * h,                    // the same, deep crouch
    shoulder: 0.818 * height,
    torso: 0.288 * height,               // hip joint to shoulder
    arm: 0.39 * height,                  // shoulder to grip
    leg: 0.53 * height,                  // sole to hip joint
    stance: 0.33 * height,               // half of it to each foot when out of the straps
    minElevation: (20 * Math.PI) / 180,  // body above horizontal at full hike
    harness: { hook: 1.0 * h, line: 0.6, reach: 0.27 }, // hook above the feet, loop length, boom to hook
    dragArea: { frontal: 0.6 * skin, side: 0.42 * 0.95 * skin }, // C_D A, m²
    inertia: mass * (0.33 * height) ** 2 * 0.55, // about a horizontal axis through the centre of mass, arms out
  };
}

/** Mass, centre and inertia of a board from its station table. DESIGN CHOICE: half of the mass is skin,
 *  spread over deck and bottom, half is core and fittings, spread through the volume. */
export function boardInertia(table, mass) {
  const S = table.stations, acc = [new Float64Array(7), new Float64Array(7)];
  const add = (o, w, x, z, y2, z2) => {
    o[0] += w; o[1] += w * x; o[2] += w * z; o[3] += w * x * x; o[4] += w * y2; o[5] += w * z2; o[6] += w * x * z;
  };
  for (let i = 0; i < S.length; i++) {
    const st = S[i], x = st.x;
    const dx = 0.5 * ((i + 1 < S.length ? S[i + 1].x : x) - (i > 0 ? S[i - 1].x : x));
    for (let j = 0; j + 1 < st.y.length; j++) {
      const dy = st.y[j + 1] - st.y[j], y = 0.5 * (st.y[j + 1] + st.y[j]);
      const zb = 0.5 * (st.zb[j] + st.zb[j + 1]), zt = 0.5 * (st.zt[j] + st.zt[j + 1]);
      const da = 2 * dx * dy, T = Math.max(zt - zb, 0), zm = 0.5 * (zt + zb); // both halves
      if (!(da > 0)) continue;
      const y2 = y * y + (dy * dy) / 12;
      add(acc[0], da * T, x, zm, y2, zm * zm + (T * T) / 12);
      add(acc[1], da, x, zb, y2, zb * zb);
      add(acc[1], da, x, zt, y2, zt * zt);
    }
  }
  const t = new Float64Array(7);
  for (const a of acc) for (let k = 0; k < 7; k++) t[k] += (0.5 * mass * a[k]) / a[0];
  return pointsToBody(t);
}
/** Sums {m, mx, mz, mxx, myy, mzz, mxz} to mass, centre and central inertia. */
function pointsToBody(t) {
  const m = t[0], x = t[1] / m, z = t[2] / m;
  const xx = t[3] - m * x * x, yy = t[4], zz = t[5] - m * z * z;
  return { mass: m, com: [x, 0, z], inertia: { xx: yy + zz, yy: xx + zz, zz: xx + yy, xz: t[6] - m * x * z } };
}

/**
 * Rig: a mast, a boom and cloth in the plane y = 0, so I_yy = I_xx + I_zz. Second moments about the
 * mast foot; `xz` is the sum of m x z (the off-diagonal inertia element is its negative).
 * Mast 1.2-1.7 kg and boom 2.4-3.6 kg over the size range; cloth and battens 0.5 kg/m² (0.58 with cambers)
 * and 0.6 kg for extension and joint are DESIGN CHOICES. The RS:X rig takes its measured mass and centre.
 */
export function rigBody(sail, spec = {}) {
  const mMast = interp([3.4, 5.0], [1.2, 1.7], sail.luff), mBoom = interp([1.36, 2.25], [2.4, 3.6], sail.boom);
  const mSail = sail.area * (sail.camber > 0.09 ? 0.58 : 0.5), mBase = 0.6;
  const top = sail.tack + sail.luff, zb = sail.boomHeight, B = sail.boom;
  let m = mMast + mBoom + mSail + mBase;
  // Mast: heavier below, centre at 0.45 of its length. Boom: both ends carry the fittings.
  let mz = mMast * 0.45 * top + mBoom * zb + mBase * 0.05, mx = mBoom * 0.5 * B;
  let zz = mMast * (0.2025 + 1 / 12) * top * top + mBoom * zb * zb, xx = (mBoom * B * B) / 3, xz = mBoom * 0.5 * B * zb;
  for (let i = 0; i < sail.strips; i++) {
    const w = (mSail * sail.A[i]) / sail.area, c = sail.c[i], z = sail.z[i];
    mz += w * z; mx += 0.5 * w * c; zz += w * z * z; xx += (w * c * c) / 3; xz += 0.5 * w * c * z;
  }
  const parts = { mast: mMast, boom: mBoom, sail: mSail, base: mBase };
  if (spec.mass) {
    const k = spec.mass / m;
    m *= k; mz *= k; mx *= k; zz *= k; xx *= k; xz *= k;
    for (const n in parts) parts[n] *= k;
  }
  if (spec.com) { const k = (spec.com * m) / mz; mz *= k; zz *= k * k; xz *= k; }
  return { mass: m, com: [mx / m, 0, mz / m], inertia: { xx: zz, yy: xx + zz, zz: xx, xz }, parts, added: sail.added };
}

const nearest = (area) => SAILS.reduce((a, b) => (Math.abs(b.area - area) < Math.abs(a.area - area) ? b : a));

/**
 * Complete kit. `board` is a baked station table, `fin` a span in metres or {span, area}, `sail` an area in m²
 * or sail options, `rider` a mass in kg or {mass, height}.
 */
export function makeKit({ board: table, fin, sail: sailSpec, rider: riderSpec = 80 }) {
  const base = BOARDS[table.id] ?? { ...BOARDS.freeride115, id: table.id, name: table.name, mass: table.mass };
  const rider = makeRider(riderSpec);

  const so = typeof sailSpec === 'object' ? sailSpec : { area: sailSpec ?? 7 };
  const known = nearest(so.area), exact = Math.abs(known.area - so.area) < 0.05 ? known : {};
  // The RS:X boom sits 1.44 m up for the reference rider. DESIGN CHOICE: shorter boards 6 cm lower, and
  // everybody sets it to their own shoulders.
  const boomHeight = so.boomHeight ?? (table.id === 'rsx' ? 1.44 : 1.38) * (rider.height / REF_HEIGHT);
  const sail = makeSail({ mast: exact.mast ?? known.mast, camber: exact.camber, ...so, boomHeight });
  const rig = rigBody(sail, exact);

  const f = finSpec(base, fin ?? base.fin);
  const finMass = base.finIncluded ? 0 : f.mass;
  const hull = boardInertia(table, table.mass ?? base.mass);
  const b = withPoint(hull, finMass, table.finX, -0.4 * f.span);

  const deck = table.deckZ ?? table.thickness ?? 0.12;
  const track = table.mastX ?? [0.5 * table.length, 0.58 * table.length];
  const straps = table.straps ?? { front: [0.33 * table.length, 0.3 * table.beam, deck], rear: [0.13 * table.length, 0.2 * table.beam, deck] };
  const thick = table.thickness ?? 0.12;
  return {
    id: `${table.id}-${sail.area.toFixed(1)}-${Math.round(f.span * 100)}`,
    name: `${table.name ?? base.name}, ${sail.area.toFixed(1)} m², ${Math.round(f.span * 100)} cm`,
    table,
    // Spread so that makeHull(kit.board) and makeHull(kit.table) both work.
    board: { ...table, mass: b.mass, com: b.com, inertia: b.inertia,
      // Windage C_D A, m², of the hull seen from ahead, from the side and from below. DESIGN CHOICE: C_D 0.8, 1.0, 1.2.
      dragArea: { front: 0.8 * table.beam * thick * 0.7, side: 1.0 * table.length * thick * 0.7, plan: 1.2 * table.length * table.beam * 0.78 } },
    fin: { area: f.area, span: f.span, chord: f.chord, rakeDeg: f.rakeDeg, x: table.finX, mass: f.mass },
    sail,
    rig,
    rider,
    mast: { track, x: table.id === 'rsx' ? clamp(1.4, track[0], track[1]) : 0.5 * (track[0] + track[1]), z: deck },
    straps,
    boomHeight,
    totalMass: b.mass + rig.mass + rider.mass,
  };
}

/** Add a point mass to a body given about its own centre. */
function withPoint(body, m, x, z) {
  if (!(m > 0)) return body;
  const M = body.mass + m, [cx, , cz] = body.com, I = body.inertia;
  const nx = (body.mass * cx + m * x) / M, nz = (body.mass * cz + m * z) / M;
  const r = (body.mass * m) / M, dx = x - cx, dz = z - cz; // reduced mass
  return { mass: M, com: [nx, 0, nz], inertia: {
    xx: I.xx + r * dz * dz, yy: I.yy + r * (dx * dx + dz * dz), zz: I.zz + r * dx * dx, xz: I.xz + r * dx * dz } };
}

/**
 * RULE OF THUMB, not physics: sail area = 1.4 × rider mass (kg) / wind (knots), the usual planing size for a
 * practised sailor, rounded to the catalogue; the board follows the sail and the rider's weight, and the fin
 * grows 4 cm per m² of sail (7.0 m² on a 40 cm fin). DESIGN CHOICE throughout.
 */
export function defaultsFor(U10, riderMass = 80) {
  const knots = Math.max(U10, 1) / KNOT, mass = clamp(riderMass, RIDER_MASS[0], RIDER_MASS[1]);
  const wanted = clamp((1.4 * mass) / knots, 3.4, 9.5);
  const sail = nearest(wanted).area;
  let id = sail > 9 ? 'rsx' : sail > 7.2 ? 'slalom125' : sail > 5.4 ? 'freeride115' : 'wave85';
  // The wave board is a strong-wind board. It carries 87 kg in all, so it sinks under riders of more
  // than about 73 kg and has to be kept moving, as is usual for its size. Above 95 kg of rider it is
  // more than 20 kg short: the freeride board takes its place, with the same small sails.
  if (id === 'wave85' && mass > 95) id = 'freeride115';
  const b = BOARDS[id];
  const span = id === 'rsx' ? b.fin : id === 'wave85' ? 0.235 + 0.0125 * sail : 0.12 + 0.04 * sail;
  const fin = typeof span === 'object' ? span : Math.round(clamp(span, b.finRange[0], b.finRange[1]) * 100) / 100;
  return { board: id, sail, fin, rider: mass, wanted, rule: 'sail m² = 1.4 × rider kg / wind kn (rule of thumb)' };
}
