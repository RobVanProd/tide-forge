// Wave theory used by the sea: dispersion, fetch-limited spectra, directional
// spreading, surf-zone and slope statistics. Pure functions, SI units, radians.
// Every constant is from docs/windsurf/CALIBRATION.md unless marked.
import { clamp } from './math.js';

export const G = 9.81;

/** Wavenumber for angular frequency w in depth d: Fenton-McKee start plus two
 *  Newton steps on w^2 = g k tanh(k d). */
export function wavenumber(w, d) {
  const k0 = (w * w) / G;
  if (!(d < 1e4)) return k0;
  let k = k0 * Math.pow(1 / Math.tanh(Math.pow(w * Math.sqrt(d / G), 1.5)), 2 / 3);
  for (let i = 0; i < 2; i++) {
    const t = Math.tanh(k * d);
    k -= (G * k * t - w * w) / (G * t + G * k * d * (1 - t * t));
  }
  return k;
}
export const frequency = (k, d) => Math.sqrt(G * k * Math.tanh(k * d));

/** 2kd / sinh 2kd without overflow. */
const shallowness = (kd) => (kd > 20 ? 0 : kd < 1e-6 ? 1 : (2 * kd) / Math.sinh(2 * kd));
export const groupVelocity = (w, k, d) => 0.5 * (w / k) * (1 + shallowness(k * d));

/** Fetch-limited growth. X is the fetch in metres. DESIGN CHOICE: growth stops at
 *  the dimensionless fetch where fp reaches 0.13 g/U, the fully developed sea. */
export function fetchLimited(U10, X) {
  const x = Math.min((G * X) / (U10 * U10), 2.15e4);
  const fp = 3.5 * (G / U10) * Math.pow(x, -0.33);
  return { fp, wp: 2 * Math.PI * fp, Tp: 1 / fp, Hs: 4 * Math.sqrt(1.6e-7 * x) * (U10 * U10) / G };
}

/** JONSWAP variance density in angular frequency, m^2 s. The sheet's
 *  (1 - 0.287 ln gamma) is an approximate normalisation; callers that need an
 *  exact Hs divide by the numerical integral. */
export function jonswap(w, wp, Hs, gamma = 3.3) {
  if (w <= 0) return 0;
  const r = w / wp, sig = r <= 1 ? 0.07 : 0.09, d = (r - 1) / sig;
  const r2 = 1 / (r * r);
  return (1 - 0.287 * Math.log(gamma)) * (5 / 16) * Hs * Hs * Math.pow(r, -5) / wp
    * Math.exp(-1.25 * r2 * r2) * Math.pow(gamma, Math.exp(-0.5 * d * d));
}
/** Integral of f over 0.4..12 wp on a log grid; enough for a w^-5 tail. */
export function bandIntegral(f, wp, lo = 0.4, hi = 12, n = 600) {
  const h = Math.log(hi / lo) / n;
  let s = 0;
  for (let i = 0; i < n; i++) { const w = wp * lo * Math.exp((i + 0.5) * h); s += f(w) * w * h; }
  return s;
}

/** TMA depth factor for frequency w. */
export function tmaFactor(w, d) {
  if (d <= 0) return 0;
  const kd = wavenumber(w, d) * d, t = Math.tanh(kd);
  return (t * t) / (1 + shallowness(kd));
}

/** Donelan-Banner spreading: width parameter for r = w / wp. */
export function spreadBeta(r) {
  if (r < 0.95) return 2.61 * Math.pow(r, 1.3);
  if (r < 1.6) return 2.28 * Math.pow(r, -1.3);
  return Math.pow(10, 0.8393 * Math.exp(-0.567 * Math.log(r * r)) - 0.4);
}
export function spreading(theta, r) {
  const b = spreadBeta(r), c = Math.cosh(b * theta);
  return (0.5 * b) / (c * c * Math.tanh(b * Math.PI));
}

/** Cox-Munk slope variances, up/downwind and crosswind. */
export const coxMunk = (U) => ({ along: 3.16e-3 * U, cross: 3e-3 + 1.92e-3 * U });

/** Whitecap coverage as a fraction, active and decaying foam together. */
export const whitecapCover = (U) =>
  (U < 10.2 ? 3.18e-3 * Math.pow(Math.max(0, U - 3.7), 3) : 4.82e-4 * Math.pow(U + 1.98, 3)) / 100;

/** Weggel breaker height for depth d, period T and bottom slope m. */
export function breakerHeight(d, T, m) {
  const s = clamp(m, 0, 0.1);
  const a = 43.8 * (1 - Math.exp(-19 * s)), b = 1.56 / (1 + Math.exp(-19.5 * s));
  return (b * d) / (1 + (a * d) / (G * T * T));
}

/** Wave shape from the Ursell number (Ruessink et al.) as the Abreu parameters
 *  returned as p = r cos(phi), q = r sin(phi). */
export function waveShape(H, k, d, out = [0, 0]) {
  const kd = k * d, Ur = (0.375 * H * k) / (kd * kd * kd);
  if (!(Ur > 1e-9)) { out[0] = 0; out[1] = 0; return out; }
  const B = 0.857 / (1 + Math.exp((-0.471 - Math.log10(Ur)) / 0.297));
  const psi = (Math.PI / 2) * (Math.tanh(0.815 / Math.pow(Ur, 0.672)) - 1);
  const b = (Math.SQRT2 * B) / Math.sqrt(2 * B * B + 9), r = (2 * b) / (b * b + 1);
  const phi = -psi - Math.PI / 2;
  out[0] = r * Math.cos(phi); out[1] = r * Math.sin(phi);
  return out;
}

/** Inverse of the standard normal upper tail (bisection on erfc). */
export function normalQuantileUpper(p) {
  let lo = 0, hi = 8;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (upperTail(m) > p) lo = m; else hi = m; }
  return (lo + hi) / 2;
}
function upperTail(x) { // Abramowitz & Stegun 7.1.26 on the scaled form, 1e-7 relative to 1
  const z = x / Math.SQRT2, t = 1 / (1 + 0.5 * z);
  return 0.5 * t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418
    + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
}
