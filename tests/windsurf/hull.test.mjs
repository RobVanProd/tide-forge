import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeHull, hullForces, hullOut } from '../../game/sim/hull.js';
import { analyticBoard, analyticVolume, flatPlate, PRESETS } from '../../game/sim/testHull.js';
import { DEG, fromAttitude, qrot, qrotInv, qnorm, qmul, qintegrate, rng, interp } from '../../game/sim/math.js';

const RHO = 1025, G = 9.81;
/** A plane of water z = c + sx x + sy y moving with velocity u. */
const plane = ({ c = 0, sx = 0, sy = 0, u = [0, 0, 0] } = {}) => ({
  sample(x, y, t, o) {
    const n = Math.hypot(sx, sy, 1);
    o.z = c + sx * x + sy * y;
    o.n[0] = -sx / n; o.n[1] = -sy / n; o.n[2] = 1 / n;
    o.u[0] = u[0]; o.u[1] = u[1]; o.u[2] = u[2];
    o.depth = 50; o.foam = 0; o.breaking = 0;
    return o;
  },
});
const still = plane();
const out = hullOut();
const att = (yaw, trim, heel) => fromAttitude([1, 0, 0, 0], yaw * DEG, trim * DEG, heel * DEG);
const run = (hull, b, sea = still, dt) => hullForces(hull, { v: [0, 0, 0], w: [0, 0, 0], ...b }, sea, 0, out, dt);
const world = (b) => ({ F: qrot([], b.q, out.F), M: qrot([], b.q, out.M) });
const boards = Object.fromEntries(Object.keys(PRESETS).map((k) => [k, makeHull(analyticBoard(k))]));
// The boards that are sailed. Tests of random states run on both kinds.
const baked = Object.fromEntries(['wave85', 'freeride115', 'slalom125', 'rsx']
  .map((id) => [id, JSON.parse(readFileSync(new URL(`../../game/assets/baked/${id}.json`, import.meta.url), 'utf8'))]));
const sailed = Object.values(baked).map((t) => makeHull(t));
const hulls = [...Object.values(boards), ...sailed];
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} got ${a}, want ${b} +- ${tol}`);

/** Random states: `calm` sailing attitudes, otherwise any attitude and violent motion. */
const states = (seed) => {
  const r = rng(seed), R = (a, b) => a + (b - a) * r();
  return (calm) => {
    const q = calm ? att(R(-180, 180), R(-6, 12), R(-20, 20)) : qnorm([R(-1, 1), R(-1, 1), R(-1, 1), R(-1, 1)]);
    const v = calm ? [R(-1, 14), R(-1.5, 1.5), R(-1.5, 1.5)] : [R(-25, 25), R(-10, 10), R(-10, 10)], s = calm ? 1 : 10;
    return { p: [R(-5, 5), R(-5, 5), calm ? R(-0.25, 0.02) : R(-1.5, 0.8)], q, v: qrot([], q, v), w: [R(-s, s), R(-s, s), R(-s, s)] };
  };
};

test('analytic boards meet their volume and the hull resampling keeps it', () => {
  for (const k of Object.keys(boards)) {
    const t = boards[k].table;
    near(analyticVolume({ ...PRESETS.freeride, ...PRESETS[k] }, t.thickness, 700, 120), t.volume, 0.005 * t.volume, k);
    near(boards[k].volume * 1000, t.volume, 0.01 * t.volume, `${k} resampled`);
    assert.ok(t.stations.every((s, i) => i === 0 || s.x > t.stations[i - 1].x));
    assert.ok(t.stations.every((s) => s.zt.every((z, j) => z >= s.zb[j])));
  }
  const s = boards.rsx.table.stations;
  let a = 0;
  for (let i = 1; i < s.length; i++) a += (s[i].halfBeam + s[i - 1].halfBeam) * (s[i].x - s[i - 1].x);
  near(a / 2.86, 0.77, 0.02, 'RS:X mean width');
});

test('Archimedes at rest for heeled, trimmed, standing and inverted boards', () => {
  const zAt = (st, key, x, e) => {
    let i = 1;
    while (i < st.length - 1 && st[i].x < x) i++;
    const a = st[i - 1], b = st[i], f = (x - a.x) / (b.x - a.x);
    return (1 - f) * interp(a.y, a[key], e * a.halfBeam) + f * interp(b.y, b[key], e * b.halfBeam);
  };
  for (const [k, trim, heel, z] of [['freeride', 0, 0, -0.06], ['freeride', 0, 12, -0.08], ['wave', 4, -8, -0.12], ['rsx', -5, 25, 0.0],
    ['slalom', 2, 90, -0.05], ['freeride', 0, 180, 0.03], ['wave', 70, 10, -1.2], ['freeride', 3, 135, 0.05]]) {
    const { table } = boards[k], st = table.stations, q = att(20, trim, heel), p = [1, 2, z];
    // Independent fine quadrature of the submerged volume of the same table.
    const NX = 260, NY = 40, NZ = 24, up = qrotInv([], q, [0, 0, 1]);
    let V = 0;
    const m = [0, 0, 0];
    for (let i = 0; i < NX; i++) {
      const x = ((i + 0.5) * table.length) / NX;
      const hb = interp(st.map((s) => s.x), st.map((s) => s.halfBeam), x);
      for (let j = 0; j < NY; j++) {
        const e = (j + 0.5) / NY, zb = zAt(st, 'zb', x, e), zt = zAt(st, 'zt', x, e);
        for (const s of [-1, 1]) for (let l = 0; l < NZ; l++) {
          const zz = zb + ((l + 0.5) * (zt - zb)) / NZ, y = s * e * hb;
          if (z + up[0] * x + up[1] * y + up[2] * zz > 0) continue;
          const dv = ((((table.length / NX) * hb) / NY) * (zt - zb)) / NZ;
          V += dv; m[0] += dv * x; m[1] += dv * y; m[2] += dv * zz;
        }
      }
    }
    run(boards[k], { p, q });
    const { F } = world({ q }), W = RHO * G * V, tag = `${k} trim ${trim} heel ${heel}`;
    near(F[2], W, 0.02 * W + 2, tag);
    near(F[0], 0, 1e-9 * W, tag); near(F[1], 0, 1e-9 * W, tag);
    const arm = [m[1] * up[2] - m[2] * up[1], m[2] * up[0] - m[0] * up[2], m[0] * up[1] - m[1] * up[0]].map((a) => a * RHO * G);
    for (let i = 0; i < 3; i++) near(out.M[i], arm[i], 0.012 * W + 2, `${tag} moment ${i}`);
  }
});

test('buoyancy is conservative: no work around a closed path of poses', () => {
  const h = boards.freeride;
  let W = 0, Wa = 0, prev = null;
  for (let i = 0; i <= 8000; i++) {
    const a = (2 * Math.PI * i) / 8000;
    const q = fromAttitude([], 0.3 * Math.sin(a), 0.25 * Math.sin(a), 0.6 * Math.cos(a)), p = [0, 0, -0.08 + 0.06 * Math.sin(2 * a)];
    run(h, { p, q });
    const now = { p, q, ...world({ q }) };
    if (prev) {
      const d = qmul([], q, [prev.q[0], -prev.q[1], -prev.q[2], -prev.q[3]]);
      let w = 0;
      for (let k = 0; k < 3; k++) w += 0.5 * (now.F[k] + prev.F[k]) * (p[k] - prev.p[k]) + (now.M[k] + prev.M[k]) * d[k + 1];
      W += w; Wa += Math.abs(w);
    }
    prev = now;
  }
  assert.ok(Math.abs(W) < 2e-4 * Wa, `net ${W} J of ${Wa} J exchanged`);
});

test('no force in air, all finite and bounded in violent states', () => {
  const next = states(11);
  for (let i = 0; i < 300; i++) {
    const b = next(false);
    b.p[2] = 3.5;
    run(hulls[i % 8], b);
    assert.ok([...out.F, ...out.M, ...out.A, ...out.D].every((x) => x === 0));
    assert.equal(out.info.planing, false);
  }
  let max = 0;
  for (let i = 0; i < 12000; i++) {
    const b = next(false);
    run(hulls[i % 8], b, still, i % 2 ? 1 / 240 : undefined);
    const f = Math.hypot(...out.F);
    assert.ok(Number.isFinite(f + Math.hypot(...out.M)) && out.A.every(Number.isFinite) && out.D.every(Number.isFinite));
    max = Math.max(max, f);
  }
  // Slamming cap of the widest board, (pi/2) b / 0.04 with pile-up pi/2, over its bottom.
  const cap = (Math.PI / 2) ** 2 * 0.93 / 0.04;
  assert.ok(max < cap * 0.5 * RHO * 32 ** 2 * 2.86 * 0.93, `largest force ${max} N`);
});

test('mirror symmetry in y', () => {
  const next = states(5), b2 = hullOut();
  const seaA = plane({ sx: 0.05, sy: 0.08, u: [0.3, -0.7, 0.2] }), seaB = plane({ sx: 0.05, sy: -0.08, u: [0.3, 0.7, 0.2] });
  for (let i = 0; i < 400; i++) {
    const h = hulls[i % 8], a = next(i % 2 === 0);
    // Reflection: vectors flip y, axial vectors flip x and z.
    const m = { p: [a.p[0], -a.p[1], a.p[2]], q: [a.q[0], -a.q[1], a.q[2], -a.q[3]], v: [a.v[0], -a.v[1], a.v[2]], w: [-a.w[0], a.w[1], -a.w[2]] };
    hullForces(h, a, seaA, 0, out); hullForces(h, m, seaB, 0, b2);
    const s = 1e-8 * (1 + Math.hypot(...out.F, ...out.M));
    for (const [k, f] of [[0, 1], [1, -1], [2, 1]]) {
      near(b2.F[k], f * out.F[k], s, `F${k}`); near(b2.M[k], -f * out.M[k], s, `M${k}`);
    }
    near(b2.info.railDown, -out.info.railDown, 1e-12); near(b2.info.sprayPoints[0].strength, out.info.sprayPoints[1].strength, s);
  }
});

test('forces depend on motion relative to the water only', () => {
  const next = states(8), b2 = hullOut();
  for (let i = 0; i < 200; i++) {
    const h = hulls[i % 8], a = next(true), c = [1.1, -0.6, 0.4];
    hullForces(h, a, still, 0, out);
    hullForces(h, { ...a, v: a.v.map((x, k) => x + c[k]) }, plane({ u: c }), 0, b2);
    for (let k = 0; k < 3; k++) near(b2.F[k], out.F[k], 1e-7 * (1 + Math.hypot(...out.F)));
  }
});

test('no instantaneous energy source besides the kinetic energy stored in the water; A and D positive semidefinite', () => {
  const next = states(7), rest = hullOut();
  const psd = (A) => {
    const L = new Float64Array(36);
    let tr = 0;
    for (let i = 0; i < 6; i++) tr += A[7 * i];
    for (let i = 0; i < 6; i++) for (let j = 0; j <= i; j++) {
      assert.ok(Math.abs(A[6 * i + j] - A[6 * j + i]) <= 1e-12 * tr);
      let s = A[6 * i + j] + (i === j ? 1e-9 * tr + 1e-12 : 0);
      for (let k = 0; k < j; k++) s -= L[6 * i + k] * L[6 * j + k];
      if (i !== j) L[6 * i + j] = s / L[7 * j]; else if (s <= 0) return false; else L[7 * i] = Math.sqrt(s);
    }
    return true;
  };
  let worst = -Infinity, limited = 0;
  const n = 16000;
  for (let i = 0; i < n; i++) {
    const h = hulls[i % 8], b = next(i % 2 === 0);
    run(h, b, still, i % 3 ? undefined : 1 / 240);
    hullForces(h, { ...b, v: [0, 0, 0], w: [0, 0, 0] }, still, 0, rest);
    const F = out.F.map((f, k) => f - rest.F[k]), M = out.M.map((f, k) => f - rest.M[k]);
    const v = qrotInv([], b.q, b.v), w = qrotInv([], b.q, b.w);
    const P = F[0] * v[0] + F[1] * v[1] + F[2] * v[2] + M[0] * w[0] + M[1] * w[1] + M[2] * w[2];
    // F holds the reaction of the added mass to the turning normals. It trades energy
    // with y A y / 2, which only a trajectory can account for: next test.
    worst = Math.max(worst, (P - out.info.storedPower) / (1 + Math.hypot(...out.F) * Math.hypot(...v)));
    if (out.info.lendLimit < 1) limited++;
    assert.ok(psd(out.A) && psd(out.D), `state ${i}`);
  }
  assert.ok(worst < 1e-9, `largest relative energy gain ${worst}`);
  assert.ok(limited < 0.01 * n, `the passivity limit acts in ${limited} of ${n} states`);
});

test('forces are continuous: changes shrink with the step of the state', () => {
  const next = states(3), r = rng(4);
  for (let i = 0; i < 6000; i++) {
    const h = hulls[i % 8], b = next(i % 2 === 0), d = Array.from({ length: 13 }, () => 2 * r() - 1);
    const at = (e) => {
      run(h, { p: b.p.map((x, k) => x + e * d[k]), q: qnorm(b.q.map((x, k) => x + e * d[3 + k])),
        v: b.v.map((x, k) => x + e * d[7 + k]), w: b.w.map((x, k) => x + e * d[10 + k]) });
      return [...out.F, ...out.M];
    };
    const f0 = at(0), scale = 1000 + Math.hypot(...f0), jump = (e) => Math.max(...at(e).map((x, k) => Math.abs(x - f0[k]))) / scale;
    assert.ok(jump(1e-8) < 1e-3, `state ${i} jumps by ${jump(1e-8)}`);
  }
  // Touching down: the first contact starts from zero.
  const h = boards.freeride, q = att(0, 3, 4);
  for (let z = 0.2, prev = 0; z > -0.05; z -= 1e-5) {
    run(h, { p: [0, 0, z], q, v: [8, 0.5, -2] });
    assert.ok(Math.abs(out.F[2] - prev) < 60, `jump ${out.F[2] - prev} N at z ${z}`);
    prev = out.F[2];
  }
});

const savitsky = (l, t, cv) => ({
  CL: t ** 1.1 * (0.012 * Math.sqrt(l) + (0.0055 * l ** 2.5) / cv ** 2),
  cp: 0.75 - 1 / (5.21 * (cv / l) ** 2 + 2.39),
});
const planePlate = (hull, b, l, t, cv, heel = 0, yaw = 0) => {
  const V = cv * Math.sqrt(G * b), q = att(yaw, t, heel);
  run(hull, { p: [0, 0, -l * b * Math.sin(t * DEG)], q, v: [V, 0, 0] });
  return { V, ...world({ q }) };
};

test('planing plate reproduces lift and centre of pressure over the calibration grid', (t) => {
  const rows = [];
  for (const b of [0.45, 0.6, 0.77]) {
    const hull = makeHull(flatPlate({ length: 4 * b, beam: b, thickness: 0.8 * b }));
    let r = 0, rc = 0, m = 0, mc = 0, n = 0;
    for (const l of [0.8, 1, 1.5, 2, 2.5]) for (const tr of [2, 3, 4, 6, 8]) {
      let row = `b ${b} lambda ${l} trim ${tr}:`;
      for (const cv of [1.5, 2, 3, 4, 6]) {
        const want = savitsky(l, tr, cv), { V, F } = planePlate(hull, b, l, tr, cv);
        const e = F[2] / (0.5 * RHO * V * V * b * b) / want.CL - 1, c = -out.M[1] / out.F[2] / (l * b) - want.cp;
        r += e * e; rc += c * c; n++;
        m = Math.max(m, Math.abs(e)); mc = Math.max(mc, Math.abs(c));
        row += ` ${(100 * e).toFixed(1)}%/${c.toFixed(3)}`;
      }
      if (b === 0.6) rows.push(row);
    }
    rows.push(`b ${b}: lift error rms ${(100 * Math.sqrt(r / n)).toFixed(1)}% max ${(100 * m).toFixed(1)}%, cp error / wetted length rms ${Math.sqrt(rc / n).toFixed(3)} max ${mc.toFixed(3)}`);
    assert.ok(m < 0.06, `b ${b}: lift error ${m}`);
    assert.ok(mc < 0.055, `b ${b}: centre of pressure error ${mc}`);
  }
  t.diagnostic('columns Cv 1.5 2 3 4 6, lift error / centre of pressure error');
  rows.forEach((x) => t.diagnostic(x));
});

test('dry transom leaves only bottom pressure: drag = lift tan(trim) + friction', () => {
  const b = 0.6, hull = makeHull(flatPlate({ length: 2.4, beam: b, thickness: 0.4 }));
  for (const [l, tr, cv] of [[1, 4, 4], [1.5, 6, 3], [2, 3, 5]]) {
    const { F } = planePlate(hull, b, l, tr, cv);
    near(-F[0], F[2] * Math.tan(tr * DEG) + out.info.frictionDrag + out.info.residuaryDrag, 0.03 * -F[0], `${l} ${tr} ${cv}`);
  }
});

test('heeled plate: restoring roll, side force and yaw towards the low rail', (t) => {
  const b = 0.6, hull = makeHull(flatPlate({ length: 2.4, beam: b, thickness: 0.12 }));
  for (const cv of [2, 3, 5]) for (const heel of [1, 5, 10, 15, 20]) {
    const { F, M } = planePlate(hull, b, 1.5, 6, cv, heel);
    assert.ok(out.M[0] < 0, 'starboard down must be pushed back up');
    assert.ok(F[1] < 0, 'the normal force leans towards the low (starboard) rail');
    assert.ok(M[2] < 0, 'and acts ahead of the tail: the bow turns to starboard');
    near(-F[1] / F[2], Math.tan(heel * DEG), 0.05 * Math.tan(heel * DEG) + 0.002, 'only normal pressure is left');
    if (heel === 5 || heel === 15) t.diagnostic(`Cv ${cv} heel ${heel}: side force / lift ${(-F[1] / F[2]).toFixed(3)}, sheet ${heel === 5 ? 0.166 : 0.33}`);
    if (heel >= 5 && 1.5 * Math.tan(6 * DEG) > Math.sin(heel * DEG) / Math.PI) {
      const { N, C, wx, bot } = hull, edge = (s) => {
        let l = 0;
        for (let k = 0; k < N; k++) if (bot.width[k] > 0) l += bot.chi[k * C + C - 2 + s] * wx[k];
        return l;
      };
      const want = (2 * Math.sin(heel * DEG)) / (Math.PI * Math.tan(6 * DEG));
      near((edge(0) - edge(1)) / b, want, 0.12 * want, 'wetted length difference of the edges');
    }
  }
});

test('yawed plate: chine pressure coefficient and its centre', () => {
  const b = 0.6, hull = makeHull(flatPlate({ length: 2.4, beam: b, thickness: 0.3 }));
  for (const yaw of [10, 20]) {
    planePlate(hull, b, 1.5, 6, 2.5, 0, yaw);
    const vl = 2.5 * Math.sqrt(G * b) * Math.sin(yaw * DEG), A = 0.5 * (1.5 * b) ** 2 * Math.sin(6 * DEG);
    const cp = out.F[1] / (0.5 * RHO * vl * vl * A);
    assert.ok(cp > 1 && cp < 1.45, `yaw ${yaw}: Cp ${cp}`);
    near(1 - out.M[2] / out.F[1] / (1.5 * b), 0.65, 0.05, 'centre from the front of the wetted chine');
  }
});

test('roll and heave damping while planing', (t) => {
  const b = 0.6, hull = makeHull(flatPlate({ length: 2.4, beam: b, thickness: 0.2 }));
  for (const [cv, l] of [[2, 1.5], [3.3, 1.2], [5, 1]]) {
    const V = cv * Math.sqrt(G * b), tr = 4 * DEG, q = att(0, 4, 0), e = 0.02;
    const f = (p, vz) => { run(hull, { p: [0, 0, -l * b * Math.sin(tr)], q, v: [V, 0, vz], w: qrot([], q, [p, 0, 0]) }); return [out.M[0], world({ q }).F[2]]; };
    const roll = (f(-e, 0)[0] - f(e, 0)[0]) / (2 * e), heave = (f(0, -e)[1] - f(0, e)[1]) / (2 * e);
    const sheet = RHO * G * b ** 4 * Math.sqrt(b / G) * (0.029 * cv + 0.0199 * l);
    near(roll, sheet, 0.2 * sheet, `roll damping Cv ${cv}`);
    assert.ok(heave > 700 && heave < 4500, `heave damping ${heave}`);
    t.diagnostic(`Cv ${cv} (${V.toFixed(1)} m/s): roll damping ${roll.toFixed(1)}, sheet ${sheet.toFixed(1)} N m s; heave damping ${heave.toFixed(0)} N s/m (sheet: of order 1400 at 8 m/s)`);
  }
});

/** Trim and draft of a towed board carrying W newtons at (xG, zG), towed at (xT, zT). */
const towed = (hull, W, xG, zG, xT, zT, V) => {
  const at = (z, tr) => {
    const q = fromAttitude([], 0, tr, 0);
    run(hull, { p: [0, 0, z], q, v: [V, 0, 0] });
    const s = Math.sin(tr), c = Math.cos(tr), Fx = out.F[0] * c - out.F[2] * s, Fz = out.F[0] * s + out.F[2] * c;
    // Bow-up moment about the origin of water, weight and tow.
    return { Fx, Fz, m: -out.M[1] + W * (zG * s - xG * c) + Fx * (zT * c + xT * s) };
  };
  const heave = (tr) => {
    let z = 0.6;
    while (at(z, tr).Fz < W) z -= 0.004;
    let a = z, b = z + 0.004;
    for (let i = 0; i < 30; i++) { const m = 0.5 * (a + b); if (at(m, tr).Fz > W) a = m; else b = m; }
    return 0.5 * (a + b);
  };
  if (xT === null) { const z = heave(0); at(z, 0); return { z, lcb: -out.M[1] / W }; }
  let lo = -2 * DEG, hi = 14 * DEG;                        // stable root: moment falls with trim
  for (let i = 0; i < 30; i++) { const m = 0.5 * (lo + hi); if (at(heave(m), m).m > 0) lo = m; else hi = m; }
  const tr = 0.5 * (lo + hi), z = heave(tr), e = at(z, tr);
  return { z, trim: tr / DEG, R: -e.Fx, info: { ...out.info } };
};

// The constants of the wave resistance are fitted to the baked board at 2, 3 and 4 m/s. The
// analytic board has another tail, section and volume and takes no part in the fit.
for (const [kind, table] of [['the baked board', baked.rsx], ['the analytic board', boards.rsx.table]]) test(`RS:X tank points, ${kind}: resistance free to trim and heave`, (t) => {
  const hull = makeHull(table), W = 90 * G, { lcb } = towed(hull, W, 0, 0.15, null, 0, 0);
  // +-5 N is the sheet's own tolerance at 2, 3 and 4 m/s; it gives none at 1 m/s.
  const sheet = { 1: 8, 2: 47, 3: 137, 4: 173 }, tol = { 1: 3, 2: 5, 3: 5, 4: 5 };
  for (const V of [1, 2, 3, 4]) {
    const e = towed(hull, W, lcb, 0.15, 1.4, 0.15, V);
    t.diagnostic(`${V} m/s: ${e.R.toFixed(1)} N (sheet ${sheet[V]}), trim ${e.trim.toFixed(1)} deg, friction ${e.info.frictionDrag.toFixed(0)}, residuary ${e.info.residuaryDrag.toFixed(0)}`);
    near(e.R, sheet[V], tol[V], `${V} m/s`);
  }
  // Past the hump the residuary part fades without a switch and trim keeps falling.
  let trim = Infinity;
  for (const V of [5, 7, 10, 14]) {
    const e = towed(hull, W, lcb, 0.15, 1.4, 0.15, V);
    assert.ok(e.trim < trim && e.R > 0, `trim ${e.trim} at ${V}`);
    trim = e.trim;
    if (V >= 10) assert.ok(e.info.residuaryDrag < 0.03 * e.R && e.info.planing);
  }
});

test('a rounded tail loses as much as a square one of the same section', (t) => {
  // The flow leaves at the lower lip, so the rounding above it is dry as a whole.
  const X = 0.045;
  for (const table of Object.values(baked)) {
    const S = table.stations, i = S.findIndex((s) => s.x > X), a = S[i - 1], b = S[i], f = (X - a.x) / (b.x - a.x);
    const end = { halfBeam: a.halfBeam + f * (b.halfBeam - a.halfBeam) };
    for (const k of ['y', 'zb', 'zt']) end[k] = a[k].map((v, j) => v + f * (b[k][j] - v));
    const round = makeHull(table), square = makeHull({ ...table, stations: [{ ...end, x: 0 }, { ...end, x: X }, ...S.slice(i)] }), row = [];
    for (const [V, tr, z] of [[2, 3, -0.12], [3, 5, -0.15], [4, 4, -0.12], [6, 3, -0.08], [8, 2, -0.05]]) {
      const [R, Q] = [round, square].map((h) => { run(h, { p: [0, 0, z], q: att(0, tr, 0), v: [V, 0, 0] }); return out.info.drag; });
      row.push(`${V} m/s ${R.toFixed(0)} N`);
      near(R, Q, 0.03 * Q, `${table.name} at ${V} m/s`);
    }
    t.diagnostic(`${table.name}: ${row.join(', ')}`);
  }
});

test('a sunk tail at speed is supported less, but never pulled down', () => {
  // Level plate under water: no dynamic lift. What is left is the weight of the displaced
  // water, reduced near the dry tail, whatever the depth.
  const h = makeHull(flatPlate({ length: 2.4, beam: 0.6, thickness: 0.06 }));
  const lift = [-0.1, -0.2, -0.3].map((z) => { run(h, { p: [0, 0, z], q: att(0, 0, 0), v: [14, 0, 0] }); return out.F[2] / out.info.buoyancy; });
  assert.ok(lift[0] > 0.7 && lift[0] < 0.95, `share of the buoyancy left ${lift}`);
  for (const l of lift) near(l, lift[0], 1e-3);
});

test('no jumps along sweeps of speed, trim and draft on the boards that are sailed', (t) => {
  let worst = 0;
  for (const h of sailed) for (const [what, f, a, b] of [['speed', (x) => [x, 4, -0.12, 0], -1, 9], ['trim', (x) => [3, x, -0.14, 0], -3, 12],
    ['draft', (x) => [3, 4, x, 0], -0.35, 0.05], ['draft, heeled', (x) => [3, 4, x, 10], -0.35, 0.05], ['trim, heeled', (x) => [8, x, -0.05, 8], -3, 12]]) {
    const at = (x) => { const [V, tr, z, heel] = f(x); run(h, { p: [0, 0, z], q: att(0, tr, heel), v: [V, 0, 0] }); return [...out.F, ...out.M]; };
    // Largest second difference: a smooth curve loses 16 with steps of a quarter, a kink 4,
    // and a jump keeps its size.
    const second = (n) => {
      let m = 0, p = at(a), q = at(a + (b - a) / n);
      for (let i = 2; i <= n; i++) { const r = at(a + ((b - a) * i) / n); for (let k = 0; k < 6; k++) m = Math.max(m, Math.abs(r[k] - 2 * q[k] + p[k])); p = q; q = r; }
      return m;
    };
    const c = second(1000), d = second(4000);
    worst = Math.max(worst, d);
    assert.ok(d < 0.6 * c || d < 0.05, `${h.table.name}, ${what}: ${c} then ${d}`);
  }
  t.diagnostic(`largest second difference with 4000 steps ${worst.toFixed(2)} N or N m`);
});

test('no jump where a slice, the tail or the headway comes to nothing', () => {
  // Bisect the largest step along a short path: a jump keeps its size.
  const jump = (h, at, a, b) => {
    const F = (x) => { run(h, at(x)); return [...out.F, ...out.M]; }, d = (p, q) => Math.max(...p.map((v, i) => Math.abs(v - q[i])));
    let lo = a, hi = b, p = F(a), q = F(b), best = -1;
    for (let i = 1, prev = p; i <= 200; i++) { const x = a + ((b - a) * i) / 200, y = F(x), e = d(prev, y); if (e > best) { best = e; hi = x; lo = a + ((b - a) * (i - 1)) / 200; p = prev; q = y; } prev = y; }
    for (let i = 0; i < 40; i++) { const m = 0.5 * (lo + hi), y = F(m); if (d(p, y) > d(y, q)) { hi = m; q = y; } else { lo = m; p = y; } }
    return d(p, q);
  };
  for (const h of sailed) {
    // Tail out of the water, afloat on the nose or on the deck: from sternway to headway.
    for (const [tr, heel, z] of [[-9.9, 1, 0.04], [-6, 180, 0.09], [-8, 188, 0.05], [-64, 135, 0.28]]) {
      const q = att(0, tr, heel), j = jump(h, (u) => ({ p: [0, 0, z], q, v: qrot([], q, [u, 0.6, -0.5]) }), -0.5, 0.5);
      assert.ok(j < 0.05, `${h.table.name}, trim ${tr}, heel ${heel}: ${j} N at rest`);
    }
    // The last slice before the waterline, near the nose.
    for (const tr of [3, 6, 9]) {
      const q = att(0, tr, 0), j = jump(h, (z) => ({ p: [0, 0, z], q, v: [8.5, 0, 0] }), -0.6, -0.1);
      assert.ok(j < 0.05, `${h.table.name}, trim ${tr}: ${j} N along the draft`);
    }
  }
});

test('going backwards a board drags its blunt stern, not more; on its back it drags no harder slow than fast', () => {
  for (const h of sailed) {
    const drag = (V, heel, z) => { run(h, { p: [0, 0, z], q: att(0, 1, heel), v: [V, 0, 0] }); return out.info.drag; };
    // Section at the end of the rounded edge, all of it under water.
    const A = h.tail.zt.reduce((a, z, c) => a + (z - h.tail.zb[c]) * h.tail.dy[c], 0);
    for (const V of [1, 2]) {
      const d = drag(-V, 0, -0.1), stern = 0.5 * RHO * V * V * A;
      assert.ok(d > stern && d < 1.8 * stern + 5 * V * V, `${h.table.name} ${-V} m/s: ${d} N, blunt stern ${stern} N`);
    }
    const back = [0.5, 1, 2, 4].map((V) => drag(V, 180, 0.07));
    for (let i = 1; i < 4; i++) assert.ok(back[i] > 1.5 * back[i - 1], `${h.table.name} on its back: ${back}`);
  }
});

test('drag is positive and heel is resisted at every speed until the deck is awash', (t) => {
  let awash = 0, caught = 0;
  for (const h of hulls) for (const V of [0.5, 1, 2, 3, 4, 5, 6, 8, 10, 14, 20, 25]) for (const tr of [-2, 0, 2, 5, 8]) for (const z of [-0.02, -0.05, -0.1]) {
    const tag = `${h.table.name} ${V} m/s trim ${tr} z ${z}`;
    run(h, { p: [0, 0, z], q: att(0, tr, 0), v: [V, 0, 0] });
    if (out.info.wettedArea > 0.01) assert.ok(out.info.drag > 0, `${tag}: drag ${out.info.drag}`);
    for (const heel of [2, 4, 10]) {
      run(h, { p: [0, 0, z], q: att(0, tr, heel), v: [V, 0, 0] });
      if (out.info.wettedArea <= 0.05) continue;
      const { deck } = h;
      if (deck.width.some((w) => w > 0)) awash++;
      // Nose down with water over the low side of the deck the rail is caught: that
      // is the one case in which the moment may turn over.
      if (out.M[0] >= 0) { caught++; assert.ok(tr < 0 && deck.width.some((w) => w > 0), `${tag} heel ${heel}: roll moment ${out.M[0]}`); }
    }
  }
  t.diagnostic(`rail caught in ${caught} of ${awash} states with water on deck, in none with a dry deck`);
  assert.ok(caught > 0 && caught < 0.1 * awash);
});

test('a wave face pushes along its slope without an extra term', () => {
  const h = boards.freeride, s = 0.12;
  run(h, { p: [0, 0, -0.06], q: att(0, 0, 0) }, plane({ sx: s }));
  near(out.F[0] / out.F[2], -s, 1e-9);                       // down the slope, W times slope
});

test('a buried nose is pushed down and back', () => {
  const h = boards.freeride;
  run(h, { p: [0, 0, 0], q: att(0, -9, 0), v: [9, 0, 0] });
  assert.ok(out.info.noseSubmergence > 0.05);
  const dyn = out.F[2] - out.info.buoyancy;
  assert.ok(dyn < -200 && out.info.drag > 200, `dynamic lift ${dyn}, drag ${out.info.drag}`);
});

/** Linear solve for the free-body tests. */
const solve = (A, b) => {
  const n = 6, M = Array.from({ length: n }, (_, i) => [...A.slice(6 * i, 6 * i + 6), b[i]]);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const f = M[j][i] / M[i][i];
    for (let k = i; k <= n; k++) M[j][k] -= f * M[i][k];
  }
  const x = new Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = M[i][n]; for (let k = i + 1; k < n; k++) s -= M[i][k] * x[k]; x[i] = s / M[i][i]; }
  return x;
};
/** One step of a free body of mass m centred at (cx, 0, 0), implicit in the water damping. */
const step = (hull, b, m, cx, I, dt) => {
  run(hull, b, still, dt);
  const B = Array.from(out.A, (a, k) => a + dt * out.D[k]), w = qrotInv([], b.q, b.w), g = qrotInv([], b.q, [0, 0, -G * m]);
  B[0] += m; B[7] += m; B[14] += m; B[16] -= m * cx; B[26] -= m * cx; B[11] += m * cx; B[31] += m * cx;
  B[21] += I[0]; B[28] += I[1] + m * cx * cx; B[35] += I[2] + m * cx * cx;
  // Centripetal force of the offset mass and gyroscopic moment, board axes.
  const c = [-m * cx * (w[1] * w[1] + w[2] * w[2]), m * cx * w[0] * w[1], m * cx * w[0] * w[2]];
  const A = Array.from(out.A, (a, k) => a + dt * out.D[k]);
  const x = solve(B, [out.F[0] + g[0] - c[0], out.F[1] + g[1] - c[1], out.F[2] + g[2] - c[2],
    out.M[0] - (I[2] - I[1]) * w[1] * w[2], out.M[1] - cx * (g[2] - c[2]) - (I[0] - I[2]) * w[2] * w[0],
    out.M[2] + cx * (g[1] - c[1]) - (I[1] - I[0]) * w[0] * w[1]].map((f) => f * dt));
  const dv = qrot([], b.q, x.slice(0, 3)), dw = qrot([], b.q, x.slice(3));
  for (let k = 0; k < 3; k++) { b.v[k] += dv[k]; b.w[k] += dw[k]; b.p[k] += b.v[k] * dt; }
  qintegrate(b.q, b.w, dt);
  // Load the board has felt: out.F is the prediction before the implicit correction.
  return Math.hypot(...[0, 1, 2].map((r) => out.F[r] - x.reduce((a, v, c) => a + A[6 * r + c] * v, 0) / dt));
};
const drop = (hull, { m, cx, vz, trim, dt, T }) => {
  const b = { p: [0, 0, 0.05], q: att(0, trim, 0), v: [0, 0, vz], w: [0, 0, 0] };
  let peak = 0, impulse = 0;
  for (let t = 0; t < T - 1e-9; t += dt) { const f = step(hull, b, m, cx, [1, 5, 5], dt); peak = Math.max(peak, f); impulse += f * dt; }
  return { b, peak, impulse };
};

test('flat landings lose their momentum to added mass, at any step size', (t) => {
  for (const [vz, trim] of [[-3, 0], [-5, 0], [-5, 5]]) {
    const c = { m: 15, cx: 1, vz, trim, T: 0.05 }, r = [240, 480, 1920, 3840].map((n) => drop(boards.freeride, { ...c, dt: 1 / n }));
    const v = r.map((x) => x.b.v[2]), z = r.map((x) => x.b.p[2]), F = r.map((x) => x.peak), J = r.map((x) => x.impulse);
    t.diagnostic(`${vz} m/s, trim ${trim}, steps 1/240 1/480 1/1920 1/3840 s: velocity after 0.05 s ${v.map((x) => x.toFixed(2))} m/s, impulse ${J.map((x) => x.toFixed(1))} N s, peak ${F.map((x) => x.toFixed(0))} N`);
    assert.ok(v[3] > 0.15 * vz, 'most of the impact velocity is gone');
    near(z[0], z[3], 0.04, 'depth'); near(v[0], v[3], 0.45, 'velocity'); near(v[1], v[3], 0.25, 'velocity');
    for (const j of J) near(j, J[3], 0.05 * J[3], 'impulse');
    // The impact is shorter than 1/240 s: its peak is only resolved by finer steps.
    near(F[2], F[3], 0.03 * F[3], 'peak load has converged');
  }
});

test('thrown boards never gain energy: body + gravity + buoyancy + moving water', (t) => {
  let h = boards.freeride;
  const cx = 1, r = rng(5), R = (a, b) => a + (b - a) * r(), aft = hullOut(), rest = hullOut();
  const starts = Array.from({ length: 80 }, () => ({ q: fromAttitude([], 0, R(-1.2, 1.2), R(-3, 3)),
    p: [0, 0, R(0.3, 1.2)], v: [R(-14, 14), R(-6, 6), R(-7, 2)], w: [R(-8, 8), R(-8, 8), R(-5, 5)] }));
  const gain = (s, m, I, n) => {
    const b = { p: [...s.p], q: [...s.q], v: [...s.v], w: [...s.w] }, dt = 1 / n;
    let Wb = 0;                                            // work done by buoyancy
    const load = () => { hullForces(h, { ...b, v: [0, 0, 0], w: [0, 0, 0] }, still, 0, rest); return [...qrot([], b.q, rest.F), ...qrot([], b.q, rest.M)]; };
    const energy = () => {
      hullForces(h, b, still, 0, aft);
      const v = qrotInv([], b.q, b.v), w = qrotInv([], b.q, b.w), y = [...v, ...w], vc = [v[0], v[1] + w[2] * cx, v[2] - w[1] * cx];
      let e = 0.5 * m * (vc[0] ** 2 + vc[1] ** 2 + vc[2] ** 2) + 0.5 * (I[0] * w[0] ** 2 + I[1] * w[1] ** 2 + I[2] * w[2] ** 2);
      e += m * G * (b.p[2] + cx * qrotInv([], b.q, [0, 0, 1])[0]) - Wb;
      for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) e += 0.5 * y[i] * aft.A[6 * i + j] * y[j];
      return e;
    };
    const E0 = energy(), ref = E0 + 2 * m * G;
    let f = load(), top = -Infinity, low = Infinity;
    gain.rise = 0;                                         // largest rise from an earlier low
    for (let k = 0; k < n; k++) {
      step(h, b, m, cx, I, dt);
      const g = load();
      for (let j = 0; j < 3; j++) Wb += 0.5 * dt * ((f[j] + g[j]) * b.v[j] + (f[j + 3] + g[j + 3]) * b.w[j]);
      f = g;
      const e = (energy() - E0) / ref;
      top = Math.max(top, e); low = Math.min(low, e); gain.rise = Math.max(gain.rise, e - low);
    }
    return top;
  };
  // The throws that exposed unpaid added mass while this model was written, and a sample.
  const pick = [14, 21, 22, 28, 40, 42, 44, 53, 54, 63, 0, 1, 2, 3, 4, 5, 6, 7];
  for (const [m, I] of [[8, [0.4, 3, 3]], [75, [6, 10, 6]]]) {
    const g = pick.map((i) => [gain(starts[i], m, I, 960), i]).sort((a, b) => b[0] - a[0]), w = starts[g[0][1]];
    const fine = gain(w, m, I, 3840);
    t.diagnostic(`${m} kg: worst gain ${(100 * g[0][0]).toFixed(2)}% of the initial energy at 1/960 s, the same throw ${(100 * fine).toFixed(2)}% at 1/3840 s`);
    // What is left must be integration error: small, and vanishing with the step.
    assert.ok(g[0][0] < 0.012 && fine < 0.4 * g[0][0] + 1e-4, `gain ${g[0]} then ${fine}`);
  }
  // Light boards that land on an edge and roll flat: the water they meet last moves fastest.
  // While its growth was paid for at the mean speed they gained up to a third at any step size.
  for (h of sailed) {
    const w = [7, 17, 40].map((i) => { gain(starts[i], 8, [0.4, 3, 3], 1920); return gain.rise; });
    t.diagnostic(`${h.table.name}, 8 kg, rolling flat: largest rise ${w.map((x) => (100 * x).toFixed(2)).join(', ')}% at 1/1920 s`);
    assert.ok(Math.max(...w) < 0.006, `${h.table.name}: ${w}`);
  }
});

test('a dropped board settles afloat', () => {
  const { b } = drop(boards.freeride, { m: 60, cx: 1.05, vz: -0.5, trim: 0, dt: 1 / 240, T: 12 });
  // Heave and rotation die out; a slow drift is left, as friction is quadratic.
  assert.ok(Math.abs(b.v[2]) < 1e-5 && Math.hypot(...b.w) < 1e-5, `vz ${b.v[2]} w ${b.w}`);
  assert.ok(Math.hypot(b.v[0], b.v[1]) < 0.02);
  run(boards.freeride, b);
  near(world(b).F[2], 60 * G, 0.1);
});

test('cost per call with the shared FlatSea', async (t) => {
  const { FlatSea } = await import('../../game/sim/sea.js'), flat = new FlatSea();
  // Other processes slow this machine by up to 2. A fixed loop timed in between corrects
  // part of that (REF is its time on an idle core), not contention for memory. So this
  // only guards against regressions; judge the 60 us budget by the figures printed.
  const REF = 86, a = Float64Array.from({ length: 440 }, (_, i) => 1 + (i % 7) * 0.1);
  let sink = 0;
  const loop = () => { for (let j = 0; j < 20; j++) for (let i = 0; i < 440; i++) sink += Math.sqrt(a[i] * a[439 - i] + sink * 1e-9) * a[i]; sink = 1; };
  const time = (f, n) => { const t0 = process.hrtime.bigint(); for (let i = 0; i < n; i++) f(); return Number(process.hrtime.bigint() - t0) / (1e3 * n); };
  const h = boards.freeride;
  time(loop, 2000);
  for (const [name, z, tr, heel, v] of [['floating', -0.07, 0, 3, 1], ['planing', -0.03, 3.5, 3, 10], ['submerged', -0.4, -6, 17, 3]]) {
    const b = { p: [0, 0, z], q: att(10, tr, heel), v: [v, 0.1, 0], w: [0.1, 0.1, 0.1] }, call = () => hullForces(h, b, flat, 0, out);
    time(call, 4000);
    let best = Infinity, ref = Infinity;
    for (let r = 0; r < 40; r++) { best = Math.min(best, time(call, 100)); ref = Math.min(ref, time(loop, 60)); }
    const slow = Math.max(ref / REF, 1);
    t.diagnostic(`${name}: ${best.toFixed(1)} us, reference loop ${ref.toFixed(1)} us, so ${(best / slow).toFixed(1)} us on an idle core`);
    assert.ok(best / slow < 90, `${name} ${best} us at slowdown ${slow}`);
  }
});
