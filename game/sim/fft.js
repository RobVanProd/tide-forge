// In-place complex FFT for the sea and wind tiles. Radix-4 decimation in
// frequency with one radix-2 stage when log2(n) is odd. The output is left in
// digit-reversed order: callers gather through `order`, which they do anyway
// when interleaving fields, so no permutation pass is paid for.
//
// Sign: x[m] = sum_k X[k] exp(+2 pi i k m / n), unnormalised (synthesis).
import { TAU } from './math.js';

const plans = new Map();

/** Twiddles and output order for length n (power of two, at least 4). */
export function plan(n) {
  let p = plans.get(n);
  if (p) return p;
  if (n < 4 || (n & (n - 1))) throw new Error(`fft length ${n} is not a power of two`);
  const stages = [];
  let m = n;
  for (; m >= 4; m >>= 2) {
    const q = m >> 2, tw = new Float64Array(6 * q);
    for (let k = 0; k < q; k++) for (let r = 1; r <= 3; r++) {
      const a = (TAU * k * r) / m;
      tw[6 * k + 2 * r - 2] = Math.cos(a);
      tw[6 * k + 2 * r - 1] = Math.sin(a);
    }
    stages.push({ m, q, tw });
  }
  // position[f]: where output index f ends up; the sub-transform r of a block
  // holds the outputs congruent to r modulo the radix.
  const order = new Int32Array(n);
  const walk = (base, size, offset, stride) => {
    if (size === 1) { order[offset] = base; return; }
    const r = size >= 4 ? 4 : 2, part = size / r;
    for (let i = 0; i < r; i++) walk(base + i * part, part, offset + i * stride, stride * r);
  };
  walk(0, n, 0, 1);
  p = { n, stages, tail2: m === 2, order };
  plans.set(n, p);
  return p;
}

/** One transform of n contiguous values starting at `at`. */
export function fftLine(p, re, im, at) {
  const { n, stages, tail2 } = p;
  for (let s = 0; s < stages.length; s++) {
    const { m, q, tw } = stages[s];
    for (let base = at; base < at + n; base += m) {
      for (let k = 0, w = 0; k < q; k++, w += 6) {
        const i0 = base + k, i1 = i0 + q, i2 = i1 + q, i3 = i2 + q;
        const ar = re[i0], ai = im[i0], br = re[i1], bi = im[i1];
        const cr = re[i2], ci = im[i2], dr = re[i3], di = im[i3];
        const pr = ar + cr, pi = ai + ci, qr = ar - cr, qi = ai - ci;
        const sr = br + dr, si = bi + di, tr = di - bi, ti = br - dr; // i (b - d)
        re[i0] = pr + sr; im[i0] = pi + si;
        const ur = qr + tr, ui = qi + ti, vr = pr - sr, vi = pi - si, xr = qr - tr, xi = qi - ti;
        if (k === 0) {
          re[i1] = ur; im[i1] = ui; re[i2] = vr; im[i2] = vi; re[i3] = xr; im[i3] = xi;
        } else {
          const c1 = tw[w], s1 = tw[w + 1], c2 = tw[w + 2], s2 = tw[w + 3], c3 = tw[w + 4], s3 = tw[w + 5];
          re[i1] = ur * c1 - ui * s1; im[i1] = ur * s1 + ui * c1;
          re[i2] = vr * c2 - vi * s2; im[i2] = vr * s2 + vi * c2;
          re[i3] = xr * c3 - xi * s3; im[i3] = xr * s3 + xi * c3;
        }
      }
    }
  }
  if (tail2) {
    for (let i = at; i < at + n; i += 2) {
      const ar = re[i], ai = im[i], br = re[i + 1], bi = im[i + 1];
      re[i] = ar + br; im[i] = ai + bi; re[i + 1] = ar - br; im[i + 1] = ai - bi;
    }
  }
}

/** Transform down the columns c0..c1-1 of an n x n row-major array. The inner
 *  loop runs along rows, so the pass is cache friendly and columns that hold no
 *  energy can be left out. */
export function fftColumns(p, re, im, c0, c1) {
  const { n, stages, tail2 } = p;
  for (let s = 0; s < stages.length; s++) {
    const { m, q, tw } = stages[s];
    for (let base = 0; base < n; base += m) {
      for (let k = 0, w = 0; k < q; k++, w += 6) {
        const r0 = (base + k) * n, d1 = q * n, d2 = 2 * d1, d3 = 3 * d1;
        const c1r = tw[w], s1 = tw[w + 1], c2 = tw[w + 2], s2 = tw[w + 3], c3 = tw[w + 4], s3 = tw[w + 5];
        for (let i0 = r0 + c0, end = r0 + c1; i0 < end; i0++) {
          const i1 = i0 + d1, i2 = i0 + d2, i3 = i0 + d3;
          const ar = re[i0], ai = im[i0], br = re[i1], bi = im[i1];
          const cr = re[i2], ci = im[i2], dr = re[i3], di = im[i3];
          const pr = ar + cr, pi = ai + ci, qr = ar - cr, qi = ai - ci;
          const sr = br + dr, si = bi + di, tr = di - bi, ti = br - dr;
          re[i0] = pr + sr; im[i0] = pi + si;
          const ur = qr + tr, ui = qi + ti, vr = pr - sr, vi = pi - si, xr = qr - tr, xi = qi - ti;
          re[i1] = ur * c1r - ui * s1; im[i1] = ur * s1 + ui * c1r;
          re[i2] = vr * c2 - vi * s2; im[i2] = vr * s2 + vi * c2;
          re[i3] = xr * c3 - xi * s3; im[i3] = xr * s3 + xi * c3;
        }
      }
    }
  }
  if (tail2) {
    for (let r = 0; r < n; r += 2) {
      for (let i = r * n + c0, end = r * n + c1; i < end; i++) {
        const j = i + n, ar = re[i], ai = im[i], br = re[j], bi = im[j];
        re[i] = ar + br; im[i] = ai + bi; re[j] = ar - br; im[j] = ai - bi;
      }
    }
  }
}

/** Full 2D synthesis of an n x n array, natural order in and out. For set-up
 *  work and tests; the sea runs the passes itself, a slice at a time. */
export function synth2(n, re, im) {
  const p = plan(n), o = p.order;
  fftColumns(p, re, im, 0, n);
  for (let r = 0; r < n; r++) fftLine(p, re, im, r * n);
  const a = re.slice(), b = im.slice();
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    const from = o[r] * n + o[c], to = r * n + c;
    re[to] = a[from]; im[to] = b[from];
  }
}
