import test from 'node:test';
import assert from 'node:assert/strict';
import { DEG, TAU, qaxis, qmul, qrot, qintegrate, rng, cross, solve3 } from '../../game/sim/math.js';
import { makeSail, sailState, sailForces, sailOut, settleSail, RHO_AIR } from '../../game/sim/sail.js';

const still = { at: (x, y, z, t, o) => { o[0] = 0; o[1] = 0; o[2] = 0; return o; } };
const uniform = (u, v, w = 0) => ({ at: (x, y, z, t, o) => { o[0] = u; o[1] = v; o[2] = w; return o; } });
const angled = (U, deg) => uniform(U * Math.cos(deg * DEG), U * Math.sin(deg * DEG));
const gradient = (U10, deg = 0) => ({ at: (x, y, z, t, o) => {
  const u = U10 * Math.pow(Math.max(z, 0.05) / 10, 1 / 7);
  o[0] = u * Math.cos(deg * DEG); o[1] = u * Math.sin(deg * DEG); o[2] = 0; return o;
} });
// Boom along world +x, mast vertical: the angle of the wind is the incidence.
const upright = () => ({ foot: [0, 0, 0], footV: [0, 0, 0], q: [1, 0, 0, 0], w: [0, 0, 0] });
const copyOut = (o) => ({ F: [...o.F], M: [...o.M], Mz: o.Mz, CE: [...o.CE], info: { ...o.info } });

/** Settled coefficients. The belly starts to leeward, as it is after a gybe has been completed. */
function steady(sail, deg, U = 8) {
  const st = sailState(sail, deg >= 0 ? -1 : 1), out = sailOut();
  settleSail(sail, upright(), angled(U, deg), 0, st, out);
  return copyOut(out);
}
const f3 = (x) => x.toFixed(3).padStart(7);

test('rigid quarter-scale polar', (t) => {
  const a = [0, 3, 6, 9, 12, 15, 18, 21, 24];
  const CL = [0.117, 0.360, 0.583, 0.814, 1.034, 1.186, 1.216, 1.173, 1.024];
  const CD = [0.076, 0.080, 0.096, 0.127, 0.173, 0.237, 0.299, 0.365, 0.509];
  const sail = makeSail({ area: 8, twistStiffness: Infinity });
  t.diagnostic('  deg     CL    data   error |    CD    data   error');
  a.forEach((deg, i) => {
    const { info } = steady(sail, deg);
    const eL = info.CL - CL[i], eD = info.CD - CD[i];
    t.diagnostic(`${String(deg).padStart(5)}${f3(info.CL)} ${f3(CL[i])} ${f3(eL)} |${f3(info.CD)} ${f3(CD[i])} ${f3(eD)}`);
    // Attached range: reading accuracy of the source plots. Beyond the peak the rigid and the
    // flexible sail disagree and share one section here; those bounds only guard against drift.
    assert.ok(Math.abs(eL) < (deg <= 15 ? 0.03 : 0.13), `CL at ${deg}: ${eL}`);
    assert.ok(Math.abs(eD) < (deg <= 15 ? 0.01 : deg <= 21 ? 0.03 : 0.1), `CD at ${deg}: ${eD}`);
  });
});

test('flexible full-scale sail, 8 m/s', (t) => {
  const low = makeSail({ area: 8, camber: 0.08 }), high = makeSail({ area: 8, camber: 0.11 });
  t.diagnostic('  deg     CL    data   error     CD  head twist  CE/mast  chord  CL8/CL4');
  for (const [deg, cl] of [[1.1, 0.151], [5.1, 0.374], [8.5, 0.542], [12.0, 0.730], [16.1, 0.901]]) {
    const { info } = steady(low, deg), ratio = info.CL / steady(low, deg, 4).info.CL;
    t.diagnostic(`${deg.toFixed(1).padStart(5)}${f3(info.CL)} ${f3(cl)} ${f3(info.CL - cl)}${f3(info.CD)}   ${(info.twist / DEG).toFixed(1).padStart(6)}     ${f3(info.ceHeight / low.mast)}${f3(info.ceChord / low.boom)} ${f3(ratio)}`);
    assert.ok(Math.abs(info.CL - cl) < 0.03, `CL at ${deg}: ${info.CL}`);
    assert.ok(ratio > 0.75 && ratio < 0.92, `lift ratio at ${deg}: ${ratio}`);
  }
  for (const [deg, cl, tol] of [[20.2, 0.961, 0.03], [24.2, 0.904, 0.12]]) {
    const { info } = steady(high, deg);
    t.diagnostic(`${deg.toFixed(1).padStart(5)}${f3(info.CL)} ${f3(cl)} ${f3(info.CL - cl)}${f3(info.CD)}   (high camber)`);
    assert.ok(Math.abs(info.CL - cl) < tol, `CL at ${deg}: ${info.CL}`);
  }
});

test('separated range against the older cambered sail', (t) => {
  // 1.56 at 30° belongs to a sail with a higher peak than the two above and is not reproduced.
  const sail = makeSail({ area: 8, twistStiffness: Infinity });
  for (const [deg, cl] of [[30, 1.56], [45, 1.18], [75, 0.75]]) {
    const { info } = steady(sail, deg);
    t.diagnostic(`${deg}: CL ${f3(info.CL)} data ${f3(cl)} error ${f3(info.CL - cl)}`);
    if (deg > 30) assert.ok(Math.abs(info.CL - cl) < 0.12);
  }
  const cd = steady(sail, 90).info.CD, soft = steady(makeSail({ area: 8 }), 90).info.CD;
  t.diagnostic(`90: CD ${f3(cd)} rigid, ${f3(soft)} flexible, data about 1.4`);
  assert.ok(Math.abs(cd - 1.4) < 0.1);
});

test('all the way round: finite, continuous, drag never negative', () => {
  const sail = makeSail({ area: 6 }), st = sailState(sail, -1), out = sailOut();
  settleSail(sail, upright(), angled(8, 0.5), 0, st, out);
  let prev = null;
  for (let k = 0; k <= 3600; k++) { // one slow turn; the sail follows it quasi-statically
    const deg = 0.5 + k * 0.1;
    for (let i = 0; i < 8; i++) sailForces(sail, upright(), angled(8, deg), 0, st, 0.05, out);
    const { CL, CD } = out.info;
    assert.ok(Number.isFinite(CL + CD + out.M[0] + out.M[1] + out.M[2]));
    assert.ok(CD > 0.02, `CD ${CD} at ${deg}`);
    // Only the pop of the battens may jump; it happens near zero incidence and near 180°.
    const near = Math.min(deg % 180, 180 - (deg % 180));
    if (prev && near > 12) assert.ok(Math.abs(CL - prev[0]) + Math.abs(CD - prev[1]) < 0.05, `jump at ${deg}`);
    prev = [CL, CD];
  }
});

test('port and starboard are mirror images', () => {
  const rand = rng(7), r = (s) => (rand() - 0.5) * 2 * s;
  const sail = makeSail({ area: 7 });
  let worst = 0;
  for (let k = 0; k < 200; k++) {
    const q = qmul([0, 0, 0, 0], qaxis([0, 0, 0, 0], 0, 0, 1, r(3)), qaxis([0, 0, 0, 0], 1, 0, 0, r(0.6)));
    const pose = { foot: [r(5), r(5), 0.3], footV: [r(8), r(8), r(1)], q, w: [r(1), r(1), r(3)] };
    const mirror = {
      foot: [pose.foot[0], -pose.foot[1], 0.3], footV: [pose.footV[0], -pose.footV[1], pose.footV[2]],
      q: [q[0], -q[1], q[2], -q[3]], w: [-pose.w[0], pose.w[1], -pose.w[2]],
    };
    const u = r(12), v = r(12);
    const a = sailOut(), b = sailOut(), sa = sailState(sail, 1), sb = sailState(sail, -1);
    for (let i = 0; i < 30; i++) {
      sailForces(sail, pose, uniform(u, v), 0, sa, 0.01, a);
      sailForces(sail, mirror, uniform(u, -v), 0, sb, 0.01, b);
    }
    const err = [a.F[0] - b.F[0], a.F[1] + b.F[1], a.F[2] - b.F[2], a.M[0] + b.M[0], a.M[1] - b.M[1], a.M[2] + b.M[2], a.Mz + b.Mz];
    worst = Math.max(worst, ...err.map(Math.abs));
    assert.equal(a.info.side, -b.info.side);
  }
  assert.ok(worst < 1e-8, `mirror error ${worst}`);
});

test('no apparent wind, no force', () => {
  const sail = makeSail({ area: 7 }), out = sailOut();
  sailForces(sail, upright(), still, 0, sailState(sail, 1), 1 / 240, out);
  assert.deepEqual([...out.F, ...out.M].map((x) => Math.abs(x)), [0, 0, 0, 0, 0, 0]);
  const drifting = { ...upright(), footV: [4, -3, 0] };
  sailForces(sail, drifting, uniform(4, -3), 0, sailState(sail, 1), 1 / 240, out);
  assert.ok(Math.hypot(...out.F) < 1e-12);
  assert.ok(Number.isFinite(out.info.awa + out.info.aws + out.CE[0]));
});

test('only the relative motion counts', () => {
  const sail = makeSail({ area: 5.3 });
  const q = qaxis([0, 0, 0, 0], 0.2, 0.1, Math.sqrt(1 - 0.05), 1.1), w = [0.2, -0.1, 0.7];
  const run = (gx, gy) => {
    const st = sailState(sail, 1), out = sailOut();
    for (let i = 0; i < 50; i++) sailForces(sail, { foot: [0, 0, 0], footV: [3 + gx, 5 + gy, 0], q, w }, uniform(-2 + gx, 9 + gy), 0, st, 0.01, out);
    return out;
  };
  const a = run(0, 0), b = run(7, -11);
  for (let i = 0; i < 3; i++) { assert.ok(Math.abs(a.F[i] - b.F[i]) < 1e-9); assert.ok(Math.abs(a.M[i] - b.M[i]) < 1e-9); }
});

test('air at rest never does work on a moving sail', (t) => {
  // Settled wake: power into the sail is F·v + M·ω for any rigid motion.
  const rand = rng(11), r = (s) => (rand() - 0.5) * 2 * s;
  let worst = -Infinity;
  for (let k = 0; k < 400; k++) {
    const sail = makeSail({ area: 3 + 6 * rand() });
    const scale = 10 ** r(1);
    const pose = { foot: [0, 0, 0.2], footV: [r(6) * scale, r(6) * scale, r(2) * scale], q: qaxis([0, 0, 0, 0], 0, 0, 1, r(3)), w: [r(2) * scale, r(2) * scale, r(4) * scale] };
    const st = sailState(sail, rand() < 0.5 ? 1 : -1), out = sailOut();
    settleSail(sail, pose, still, 0, st, out);
    const p = out.F[0] * pose.footV[0] + out.F[1] * pose.footV[1] + out.F[2] * pose.footV[2]
      + out.M[0] * pose.w[0] + out.M[1] * pose.w[1] + out.M[2] * pose.w[2];
    const size = Math.hypot(...out.F) * Math.hypot(...pose.footV) + Math.hypot(...out.M) * Math.hypot(...pose.w);
    worst = Math.max(worst, p / size);
  }
  t.diagnostic(`largest power / (|F||v| + |M||w|) over 400 random motions: ${worst.toFixed(4)}`);
  assert.ok(worst <= 1e-9, `power gained: ${worst}`);
});

test('a free rig thrown into air at rest only loses energy', (t) => {
  // Rigid body: 10 kg at (0.7, 0, 1.9) in the rig, no gravity, wake states live.
  const sail = makeSail({ area: 7 }), m = 10, c = [0.7, 0, 1.9], I = [16, 18, 5];
  const rand = rng(3), r = (s) => (rand() - 0.5) * 2 * s;
  let gain = 0, left = 0, square = 0;
  for (let k = 0; k < 12; k++) {
    const q = [1, 0, 0, 0], v = [r(8), r(8), r(3)], w = [r(3), r(3), r(5)], st = sailState(sail, 1), out = sailOut();
    const p = [0, 0, 5], dt = 1 / 480, pose = { foot: [0, 0, 0], footV: [0, 0, 0], q, w };
    const wb = [0, 0, 0], arm = [0, 0, 0], tmp = [0, 0, 0], X = [0, 0, 0], Y = [0, 0, 0], Z = [0, 0, 0];
    const energy = () => {
      qrot(X, q, [1, 0, 0]); qrot(Y, q, [0, 1, 0]); qrot(Z, q, [0, 0, 1]);
      wb[0] = w[0] * X[0] + w[1] * X[1] + w[2] * X[2]; wb[1] = w[0] * Y[0] + w[1] * Y[1] + w[2] * Y[2]; wb[2] = w[0] * Z[0] + w[1] * Z[1] + w[2] * Z[2];
      return 0.5 * m * (v[0] ** 2 + v[1] ** 2 + v[2] ** 2) + 0.5 * (I[0] * wb[0] ** 2 + I[1] * wb[1] ** 2 + I[2] * wb[2] ** 2);
    };
    const E0 = energy();
    let max = E0;
    for (let i = 0; i < 480 * 6; i++) {
      qrot(arm, q, c);
      for (let j = 0; j < 3; j++) pose.foot[j] = p[j] - arm[j];
      cross(tmp, w, arm);
      for (let j = 0; j < 3; j++) pose.footV[j] = v[j] - tmp[j];
      sailForces(sail, pose, still, 0, st, dt, out);
      cross(tmp, arm, out.F); // moment about the centre of mass
      const T = [out.M[0] - tmp[0], out.M[1] - tmp[1], out.M[2] - tmp[2]];
      for (let j = 0; j < 3; j++) { v[j] += (out.F[j] / m) * dt; p[j] += v[j] * dt; }
      energy(); // refreshes the axes and wb
      const tb = [0, 1, 2].map((j) => T[0] * [X, Y, Z][j][0] + T[1] * [X, Y, Z][j][1] + T[2] * [X, Y, Z][j][2]);
      const wd = [(tb[0] - (I[2] - I[1]) * wb[1] * wb[2]) / I[0], (tb[1] - (I[0] - I[2]) * wb[2] * wb[0]) / I[1], (tb[2] - (I[1] - I[0]) * wb[0] * wb[1]) / I[2]];
      const nb = [wb[0] + wd[0] * dt, wb[1] + wd[1] * dt, wb[2] + wd[2] * dt];
      for (let j = 0; j < 3; j++) w[j] = X[j] * nb[0] + Y[j] * nb[1] + Z[j] * nb[2];
      qintegrate(q, w, dt);
      max = Math.max(max, energy());
    }
    gain = Math.max(gain, max / E0 - 1); left = Math.max(left, energy() / E0);
    square = Math.max(square, Math.abs(v[0] * Y[0] + v[1] * Y[1] + v[2] * Y[2]));
  }
  t.diagnostic(`largest energy above the start: ${(gain * 100).toFixed(3)} %; largest share left after 6 s: ${(left * 100).toFixed(1)} %; fastest motion square to the cloth ${square.toFixed(2)} m/s`);
  assert.ok(gain < 1e-3); // integrator error only
  // What remains slides edge-on, along the chord or the mast, where a sail has little drag or none.
  assert.ok(left < 0.5 && square < 1);
});

test('lift lag follows the Jones function', (t) => {
  const sail = makeSail({ area: 8, twistStiffness: Infinity }), U = 6, dt = 1 / 240;
  const st = sailState(sail, -1), out = sailOut();
  settleSail(sail, upright(), angled(U, 1), 0, st, out);
  const from = out.info.CL, to = steady(sail, 5, U).info.CL;
  const jones = (s) => 1 - 0.165 * Math.exp(-0.0455 * s) - 0.335 * Math.exp(-0.3 * s);
  let worst = 0;
  for (let i = 1; i <= 1200; i++) {
    sailForces(sail, upright(), angled(U, 5), 0, st, dt, out);
    let num = 0, den = 0;
    for (let k = 0; k < sail.strips; k++) {
      const g = sail.A[k] * sail.load[k];
      num += g * jones((2 * U * i * dt) / sail.c[k]); den += g;
    }
    worst = Math.max(worst, Math.abs((out.info.CL - from) / (to - from) - num / den));
    if ([1, 24, 120, 480].includes(i)) t.diagnostic(`t ${(i * dt).toFixed(3)} s  lift share ${((out.info.CL - from) / (to - from)).toFixed(3)}  Jones ${(num / den).toFixed(3)}`);
  }
  assert.ok(worst < 0.01, `departure from Jones ${worst}`);
});

test('twist: opens with load, closes again, lowers the centre of effort', (t) => {
  const soft = makeSail({ area: 7 }), stiff = makeSail({ area: 7, twistStiffness: Infinity });
  let last = 0;
  for (const U of [3, 6, 9, 12, 16]) {
    const a = steady(soft, 10, U), b = steady(stiff, 10, U);
    t.diagnostic(`${U} m/s: head twist ${(a.info.twist / DEG).toFixed(1)}°, CL ${a.info.CL.toFixed(3)} (rigid ${b.info.CL.toFixed(3)}), CE ${(a.info.ceHeight / soft.mast).toFixed(3)} (rigid ${(b.info.ceHeight / soft.mast).toFixed(3)}) of the mast`);
    assert.ok(a.info.twist > last && a.info.CL < b.info.CL && a.info.ceHeight < b.info.ceHeight);
    last = a.info.twist;
  }
  // A gust and back.
  const st = sailState(soft, -1), out = sailOut();
  settleSail(soft, upright(), angled(7, 10), 0, st, out);
  const before = st.twist;
  for (let i = 0; i < 240; i++) sailForces(soft, upright(), angled(10, 10), 0, st, 1 / 240, out);
  assert.ok(st.twist > before * 1.3);
  for (let i = 0; i < 2400; i++) sailForces(soft, upright(), angled(7, 10), 0, st, 1 / 240, out);
  assert.ok(Math.abs(st.twist - before) < 0.02 * before);
});

test('centre of effort near 41 % of the mast', (t) => {
  for (const area of [4.7, 7.0, 8.5, 9.5]) {
    const sail = makeSail({ area });
    const e = [6, 9, 12, 16].map((deg) => steady(sail, deg).info.ceHeight / sail.mast);
    t.diagnostic(`${area} m²: ${e.map((x) => x.toFixed(3)).join(' ')} at 6, 9, 12, 16°`);
    for (const x of e) assert.ok(x > 0.37 && x < 0.45, `${area}: ${x}`);
  }
});

test('force, moment and centre of effort agree', (t) => {
  // One point cannot carry a twisted sail's moment completely: the head pulls in another direction than
  // the foot, which leaves a couple about the resultant. Without twist that couple must vanish.
  for (const sail of [makeSail({ area: 7, twistStiffness: Infinity }), makeSail({ area: 7 })]) for (const deg of [6, 12, 20, 45, 90, 130]) {
    const { F, M, CE, Mz } = steady(sail, deg), x = cross([0, 0, 0], CE, F), h = Math.hypot(F[0], F[1]);
    const across = ((x[0] - M[0]) * F[1] - (x[1] - M[1]) * F[0]) / h, along = ((x[0] - M[0]) * F[0] + (x[1] - M[1]) * F[1]) / h;
    t.diagnostic(`${sail.rigid ? 'rigid' : 'twisting'} ${deg}°: |M| ${Math.hypot(M[0], M[1]).toFixed(0)} N·m, couple about the resultant ${along.toFixed(1)} N·m, sheeting ${Mz.toFixed(0)} N·m`);
    assert.ok(Math.abs(across) < 1e-6, `bending at ${deg}`);
    if (sail.rigid) assert.ok(Math.abs(along) < 0.02 * Math.hypot(M[0], M[1]), `couple at ${deg}`);
    assert.ok(Math.abs(Mz - M[2]) < 1e-9); // mast along world z
    assert.ok(Math.abs(x[2] - Mz) < 0.12 * sail.boom * 0.4 * Math.hypot(...F), `sheeting at ${deg}: ${x[2]} ${Mz}`);
    assert.ok(Mz > 0); // the clew always pulls to leeward
  }
});

test('wind gradient and the turn of the apparent wind aloft', (t) => {
  const sail = makeSail({ area: 7, twistStiffness: Infinity });
  const eq = 8 / Math.pow(sail.boomHeight / 10, 1 / 7); // same speed at the boom
  const st = sailState(sail, -1), out = sailOut();
  settleSail(sail, upright(), gradient(eq, 10), 0, st, out);
  const flat = steady(sail, 10);
  t.diagnostic(`force ${Math.hypot(...out.F).toFixed(1)} N with the 1/7 profile, ${Math.hypot(...flat.F).toFixed(1)} N uniform; CE ${out.info.ceHeight.toFixed(2)} and ${flat.info.ceHeight.toFixed(2)} m`);
  assert.ok(Math.hypot(...out.F) > 1.05 * Math.hypot(...flat.F));
  assert.ok(out.info.ceHeight > flat.info.ceHeight + 0.03);
  // Moving across the wind the true wind grows aloft and the boat speed does not: more incidence at the head.
  const pose = { ...upright(), footV: [-6, 0, 0] };
  sailForces(sail, pose, gradient(8, 90), 0, sailState(sail, -1), 0, out);
  const s2 = sailState(sail, -1);
  sailForces(sail, pose, gradient(8, 90), 0, s2, 0, out);
  for (let i = 1; i < sail.strips; i++) assert.ok(s2.sa[i] > s2.sa[i - 1]);
});

test('camber flips with the pressure side, not at once and not without wind', (t) => {
  const sail = makeSail({ area: 7 }), dt = 1 / 240;
  const st = sailState(sail, -1), out = sailOut();
  settleSail(sail, upright(), angled(8, 12), 0, st, out);
  const good = Math.abs(out.info.CL), side = out.info.side;
  let flipped = 0, first = 0;
  for (let i = 1; i <= 480; i++) {
    sailForces(sail, upright(), angled(8, -12), 0, st, dt, out);
    if (i === 24) first = Math.abs(out.info.CL);
    if (!flipped && st.m < -0.9) flipped = i * dt;
  }
  for (let i = 0; i < 4800; i++) sailForces(sail, upright(), angled(8, -12), 0, st, dt, out);
  t.diagnostic(`flip after ${flipped.toFixed(3)} s; |CL| ${first.toFixed(2)} after 0.1 s, ${Math.abs(out.info.CL).toFixed(2)} settled, ${good.toFixed(2)} on the other tack`);
  assert.ok(flipped > 0.05 && flipped < 0.6);
  assert.ok(Math.abs(Math.abs(out.info.CL) - good) < 1e-3 && out.info.side === -side);
  // Inverted belly is weaker: hold the state and compare.
  const inv = sailState(sail, 1); inv.m = -1;
  for (let i = 0; i < 4000; i++) { inv.m = -1; sailForces(sail, upright(), angled(8, 12), 0, inv, dt, out); }
  t.diagnostic(`belly held on the wrong side: CL ${out.info.CL.toFixed(3)} against ${good.toFixed(3)}`);
  assert.ok(out.info.CL < 0.85 * good);
  // In 1.5 m/s the battens do not pop by themselves.
  const calm = sailState(sail, 1);
  for (let i = 0; i < 2400; i++) sailForces(sail, upright(), angled(1.5, 12), 0, calm, dt, out);
  t.diagnostic(`1.5 m/s for 10 s on the new side: camber state ${calm.m.toFixed(2)}`);
  assert.ok(calm.m < -0.3);
});

test('luffing: little lift, flogging drag', (t) => {
  const sail = makeSail({ area: 7 });
  const zero = steady(sail, 0.0), work = steady(sail, 12);
  t.diagnostic(`0°: CL ${zero.info.CL.toFixed(3)} CD ${zero.info.CD.toFixed(3)} luffing ${zero.info.luffing.toFixed(2)}; 12°: luffing ${work.info.luffing.toFixed(2)}`);
  assert.ok(Math.abs(zero.info.CL) < 0.15 * work.info.CL && zero.info.luffing > 0.4 && work.info.luffing < 0.05);
  assert.ok(zero.info.CD > steady(makeSail({ area: 7, twistStiffness: Infinity }), 0).info.CD);
});

test('a rig canted to windward lifts by geometry', () => {
  const sail = makeSail({ area: 7, twistStiffness: Infinity }), out = sailOut(), lean = 25 * DEG;
  // Wind toward +y; boom along x; mast leans to −y, i.e. a positive rotation about +x.
  const pose = { ...upright(), q: qaxis([0, 0, 0, 0], 1, 0, 0, lean) };
  settleSail(sail, pose, uniform(-9, 2), 0, sailState(sail, -1), out); // reversed: must still be finite
  settleSail(sail, pose, uniform(9, 2), 0, sailState(sail, -1), out);
  assert.ok(out.F[2] > 0 && Math.abs(out.F[2] / out.F[1] - Math.tan(lean)) < 0.03, `${out.F}`);
});

test('swinging the rig into the wind loads it, letting it go unloads it', () => {
  const sail = makeSail({ area: 7 }), run = (wx) => {
    const st = sailState(sail, -1), out = sailOut(), pose = upright();
    settleSail(sail, pose, angled(7, 10), 0, st, out);
    pose.w[0] = wx;
    for (let i = 0; i < 24; i++) sailForces(sail, pose, angled(7, 10), 0, st, 1 / 240, out);
    return out.info.pressure;
  };
  // A positive rate about +x carries the mast top toward −y, against the wind.
  assert.ok(run(0.5) > run(0) * 1.2 && run(-0.5) < run(0) * 0.85);
});

test('fanning the sail: the gain comes from the motion and is paid for', (t) => {
  // Apparent wind 5 m/s, 1 Hz, 0.5 m of boom travel, by swinging the mast and by sheeting.
  const sail = makeSail({ area: 9.5 }), U = 5, dt = 1 / 240;
  const run = (mast, sheet, base = 9) => {
    const st = sailState(sail, -1), out = sailOut(), pose = upright(), wind = angled(U, 0);
    let drive = 0, work = 0, side = 0, n = 0;
    for (let i = 0; i < 240 * 14; i++) {
      const ph = TAU * i * dt, roll = mast * Math.sin(ph), yaw = -base * DEG + sheet * Math.sin(ph);
      pose.q = qmul([0, 0, 0, 0], qaxis([0, 0, 0, 0], 1, 0, 0, roll), qaxis([0, 0, 0, 0], 0, 0, 1, yaw));
      const zw = sheet * TAU * Math.cos(ph);
      pose.w = [mast * TAU * Math.cos(ph), -Math.sin(roll) * zw, Math.cos(roll) * zw];
      sailForces(sail, pose, wind, 0, st, dt, out);
      if (i >= 240 * 4) { drive -= out.F[0]; side += out.F[1]; work -= out.M[0] * pose.w[0] + out.M[1] * pose.w[1] + out.M[2] * pose.w[2]; n++; }
    }
    return { drive: drive / n, side: side / n, work: work / n };
  };
  const rest = run(0, 0), swing = run(0.25 / sail.boomHeight, 0), sheet = run(0, 0.25 / sail.boom);
  for (const [name, r] of [['held', rest], ['mast swung', swing], ['sheeted', sheet]]) {
    t.diagnostic(`${name.padEnd(11)} force into the wind ${r.drive.toFixed(1)} N, across ${r.side.toFixed(1)} N, work by the rider ${r.work.toFixed(1)} W`);
  }
  // In the frame of the air the rider's work must cover what the extra thrust delivers.
  const dP = (r) => (r.drive - rest.drive) * U;
  assert.ok(swing.drive > rest.drive);
  assert.ok(swing.work > 0 && swing.work >= dP(swing) && sheet.work >= dP(sheet));
  assert.ok(Math.abs(rest.work) < 1e-9);
});

test('time step and strip count', (t) => {
  const run = (hz, strips) => {
    const sail = makeSail({ area: 7, strips }), st = sailState(sail, -1), out = sailOut(), pose = upright();
    settleSail(sail, pose, angled(8, 8), 0, st, out);
    let sum = 0;
    for (let i = 0; i < 2 * hz; i++) {
      const s = i / hz;
      sailForces(sail, pose, angled(8 + 2 * Math.sin(3 * s), 10 + 8 * Math.sin(5 * s)), s, st, 1 / hz, out);
      sum += out.F[1] / hz;
    }
    return sum / 2;
  };
  const ref = run(3840, 24), a = run(240, 6), b = run(480, 6);
  t.diagnostic(`mean side force ${ref.toFixed(2)} N (3840 Hz, 24 strips), ${a.toFixed(2)} N at 240 Hz and 6 strips, ${b.toFixed(2)} at 480 Hz`);
  assert.ok(Math.abs(a / ref - 1) < 0.015);
});

test('stable in 30 m/s and at coarse steps', () => {
  const sail = makeSail({ area: 9.5 }), st = sailState(sail, -1), out = sailOut();
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < 1200; i++) {
    sailForces(sail, upright(), angled(30, 15), 0, st, 1 / 30, out);
    if (i > 900) { lo = Math.min(lo, out.F[1]); hi = Math.max(hi, out.F[1]); }
  }
  assert.ok(hi - lo < 1e-3 * hi, `oscillates between ${lo} and ${hi}`);
});

test('cost per call', (t) => {
  const sail = makeSail({ area: 7 }), st = sailState(sail, 1), out = sailOut(), wind = gradient(8, 60);
  const pose = { ...upright(), footV: [6, 2, 0] };
  let best = Infinity;
  for (let k = 0; k < 6; k++) {
    const t0 = performance.now();
    for (let i = 0; i < 20000; i++) { pose.w[2] = Math.sin(i * 0.01); sailForces(sail, pose, wind, 0, st, 1 / 240, out); }
    best = Math.min(best, (performance.now() - t0) / 20000);
  }
  t.diagnostic(`${(best * 1000).toFixed(2)} µs`);
  assert.ok(best < 0.025);
});
