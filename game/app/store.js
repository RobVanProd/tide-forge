// Settings, records and the slalom ghost. localStorage may be missing, full or
// refuse access inside a sandboxed frame, so every call falls back to memory.

const PREFIX = 'windsurf.v1.';

export const DEFAULTS = Object.freeze({
  mode: 'free', venue: 'bay', windKn: 18, gust: 1, swellHs: 1.6,
  board: null, sail: null, rider: 80,                // null = what suits wind and weight
  time: 'afternoon', quality: 'auto', sound: true, volume: 0.8,
  unit: 'kn', expert: false, balance: true, camera: 'chase', arrows: false,
  calm: null,                                        // reduced motion; null follows the system
  touch: null,                                       // on-screen controls; null = when a touch is seen
});

export const QUALITIES = ['auto', 'high', 'medium', 'low'];

/** Keep only known keys with the type and range the setup screen can produce. The names of places,
 *  boards and modes and the sizes of sails live in other modules: `known` = { key: [values] } resets any other. */
export function cleanSettings(raw, known = {}) {
  const o = { ...DEFAULTS };
  if (!raw || typeof raw !== 'object') return o;
  const num = (k, lo, hi) => { if (Number.isFinite(raw[k])) o[k] = Math.min(hi, Math.max(lo, raw[k])); };
  const word = (k) => { if (typeof raw[k] === 'string' && /^[a-z0-9-]{1,24}$/i.test(raw[k]) && (!known[k] || known[k].includes(raw[k]))) o[k] = raw[k]; };
  const flag = (k, nullable) => { if (typeof raw[k] === 'boolean' || (nullable && raw[k] === null)) o[k] = raw[k]; };
  num('windKn', 8, 35); num('gust', 0, 1.5); num('swellHs', 0.5, 4); num('rider', 45, 110); num('volume', 0, 1);
  if (raw.sail === null) o.sail = null; else num('sail', 3, 12);
  if (known.sail && !known.sail.includes(o.sail)) o.sail = null;
  for (const k of ['mode', 'venue', 'board', 'time', 'quality', 'camera']) word(k);
  if (o.mode === 'wave') o.venue = 'reef'; // the setup screen ties the two together
  if (raw.unit === 'kmh' || raw.unit === 'kn') o.unit = raw.unit;
  flag('sound'); flag('expert'); flag('balance'); flag('arrows'); flag('calm', true); flag('touch', true);
  return o;
}

export function createStore(backend = undefined) {
  let ls = backend;
  if (ls === undefined) { try { ls = globalThis.localStorage; } catch { ls = null; } }
  const memory = new Map();
  const read = (key) => {
    let text = null;
    try { text = ls ? ls.getItem(PREFIX + key) : null; } catch { text = null; }
    text ??= memory.get(key) ?? null;
    if (text === null) return null;
    try { return JSON.parse(text); } catch { return null; }
  };
  const write = (key, value) => {
    const text = JSON.stringify(value);
    memory.set(key, text);
    try { ls?.setItem(PREFIX + key, text); return !!ls; } catch { return false; }
  };
  return {
    settings: () => cleanSettings(read('settings')),
    saveSettings: (s) => write('settings', cleanSettings(s)),
    /** A record under a key such as `slalom.bay.18`; null when there is none. */
    best: (key) => read('best.' + key),
    saveBest: (key, value) => write('best.' + key, value),
    flag: (key) => read('flag.' + key) === true,
    setFlag: (key) => write('flag.' + key, true),
  };
}
