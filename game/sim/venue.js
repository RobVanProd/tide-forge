// Venues: a bathymetry that is uniform alongshore, plus default conditions.
//
// Cross-shore coordinate s = x cos(shoreDir) + y sin(shoreDir) grows toward the
// beach; alongshore r = -x sin(shoreDir) + y cos(shoreDir). Depth is still-water
// depth, negative on land. Outside `s0Range` the profile is constant, so the
// swell phase can be continued exactly to any distance offshore.
//
// All profiles, extents and default conditions are DESIGN CHOICES guided by the
// task: they are invented places, not surveys.
import { DEG } from './math.js';

/** Monotone cubic through [s, depth] knots: no overshoot, continuous slope. */
function profile(knots) {
  const n = knots.length, x = knots.map((k) => k[0]), y = knots.map((k) => k[1]);
  const h = [], g = [], m = new Array(n).fill(0);
  for (let i = 0; i < n - 1; i++) { h.push(x[i + 1] - x[i]); g.push((y[i + 1] - y[i]) / h[i]); }
  for (let i = 1; i < n - 1; i++) {
    if (g[i - 1] * g[i] <= 0) continue;
    const a = 2 * h[i] + h[i - 1], b = h[i] + 2 * h[i - 1];
    m[i] = (a + b) / (a / g[i - 1] + b / g[i]);
  }
  const cell = (s) => { let i = 0; while (i < n - 2 && s >= x[i + 1]) i++; return i; };
  return {
    lo: x[0], hi: x[n - 1],
    at(s) {
      if (s <= x[0]) return y[0];
      if (s >= x[n - 1]) return y[n - 1];
      const i = cell(s), u = (s - x[i]) / h[i], v = 1 - u;
      return y[i] * (1 + 2 * u) * v * v + y[i + 1] * u * u * (3 - 2 * u) + h[i] * u * v * (m[i] * v - m[i + 1] * u);
    },
    d(s) {
      if (s <= x[0] || s >= x[n - 1]) return 0;
      const i = cell(s), u = (s - x[i]) / h[i];
      return 6 * u * (1 - u) * g[i] + m[i] * (1 - u) * (1 - 3 * u) + m[i + 1] * u * (3 * u - 2);
    },
  };
}

/** Build a venue. `extent` is the playable rectangle {x0, x1, y0, y1}; `waveDepth`
 *  is the one depth used for the dispersion of the wind sea. */
export function makeVenue(o) {
  const p = profile(o.knots), c = Math.cos(o.shoreDir), n = Math.sin(o.shoreDir);
  // Waterlines, for the fetch available in the lee of land.
  const dry = [];
  for (let s = p.lo, open = null; s <= p.hi + 1; s += 0.5) {
    const land = p.at(s) <= 0 && s <= p.hi;
    if (land && open === null) open = s;
    if (!land && open !== null) { dry.push([open, s >= p.hi ? Infinity : s]); open = null; }
  }
  const venue = {
    ...o,
    s0Range: [p.lo, p.hi],
    dry,
    s: (x, y) => x * c + y * n,
    depthAt: (s) => p.at(s),
    depth: (x, y) => p.at(x * c + y * n),
    /** Bottom slope, positive where the water shoals toward the beach. */
    slope: (s) => -p.d(s),
    /** Open water upwind of s, metres, for wind travelling toward dirTo. */
    fetchAt(s, dirTo, max = o.fetch) {
      const q = Math.cos(dirTo - o.shoreDir);
      let f = max;
      for (const [a, b] of dry) {
        if (s >= a && s <= b) return 0;
        if (q > 1e-3 && b < s) f = Math.min(f, (s - b) / q);
        if (q < -1e-3 && a > s) f = Math.min(f, (a - s) / -q);
      }
      return f;
    },
    contains: (x, y, margin = 0) => !o.extent || (x > o.extent.x0 + margin && x < o.extent.x1 - margin
      && y > o.extent.y0 + margin && y < o.extent.y1 - margin),
  };
  delete venue.knots;
  return venue;
}

/** Unbounded water of one depth, for tests and tank runs. */
export const openWater = (depth = 200, o = {}) => makeVenue({
  id: 'open', name: 'Open water', shoreDir: 0, waveDepth: depth, knots: [[-8, depth], [8, depth]], fetch: 5000,
  defaultWind: { U10: 9, dirTo: 0, fetch: 5000 }, defaultSwell: null, spawn: { x: 0, y: 0, twa: 90 * DEG, side: 1 }, ...o,
});

export const venues = {
  // Speed strip. s = 0 is the lee waterline of a low sand bar; the wind crosses
  // it 30 degrees off the normal, so a run along the bar is a 120 degree true
  // wind angle in the flattest water, and the far shore has 1 km of fetch.
  lagoon: makeVenue({
    id: 'lagoon', name: 'Sandbar Lagoon', shoreDir: 90 * DEG, fetch: 1000, waveDepth: 2.2,
    knots: [[-320, 7], [-220, 5], [-130, 2], [-80, 0], [-62, -0.9], [-22, -0.9], [0, 0], [9, 0.9], [30, 1.35],
      [120, 1.8], [300, 2.4], [520, 2.8], [700, 2.2], [820, 1], [866, 0], [890, -1], [930, -1.8]],
    defaultWind: { U10: 12, dirTo: 60 * DEG, fetch: 1000 }, defaultSwell: null,
    extent: { x0: -1500, x1: 1500, y0: 8, y1: 840 },
    spawn: { x: -900, y: 90, twa: 120 * DEG, side: 1 },
  }),
  bay: makeVenue({
    id: 'bay', name: 'Westerly Bay', shoreDir: 90 * DEG, fetch: 5000, waveDepth: 7,
    knots: [[-760, 9], [-520, 7.5], [-260, 4.4], [-110, 2.3], [-36, 1.1], [0, 0], [22, -1], [60, -2.2]],
    defaultWind: { U10: 9, dirTo: 10 * DEG, fetch: 5000 }, defaultSwell: null,
    extent: { x0: -1600, x1: 1600, y0: -1800, y1: -14 },
    spawn: { x: 0, y: -330, twa: 95 * DEG, side: 1 },
  }),
  // North shore with the beach to the south and trades from the east. A shelf
  // rises to 1.6 m, then a deeper pool lets broken waves reform before the beach.
  reef: makeVenue({
    id: 'reef', name: 'Trade Wind Reef', shoreDir: -90 * DEG, fetch: 15000, waveDepth: 18,
    knots: [[-820, 28], [-640, 18], [-500, 8.5], [-430, 5], [-370, 3.3], [-310, 2], [-280, 1.6], [-240, 1.6],
      [-205, 2.9], [-160, 3.4], [-90, 2.8], [-40, 1.4], [0, 0], [20, -1.1], [60, -2.6]],
    defaultWind: { U10: 11, dirTo: 190 * DEG, fetch: 15000 },
    defaultSwell: { Hs: 2, Tp: 11.5, dirTo: -72 * DEG, spreadDeg: 7 },
    extent: { x0: -1500, x1: 1500, y0: 16, y1: 1900 },
    spawn: { x: 0, y: 640, twa: 95 * DEG, side: 1 },
  }),
};
