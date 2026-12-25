import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFin, finForces, finOut, finState, finCoefficients, finSlope } from '../../game/sim/fin.js';
import { DEG, fromAttitude, qrotInv, qnorm, rng } from '../../game/sim/math.js';

const RHO = 1025;
const plane = (u = [0, 0, 0], z = 0) => ({ sample(x, y, t, o) {
  o.z = z; o.n[0] = 0; o.n[1] = 0; o.n[2] = 1; o.u[0] = u[0]; o.u[1] = u[1]; o.u[2] = u[2]; return o;
} });
const still = plane(), out = finOut();
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} got ${a}, want ${b} +- ${tol}`);
const slalom = makeFin({ area: 0.03, span: 0.37 }), rsx = makeFin({ area: 0.063, span: 0.655, x: 0.15 });
/** Board level at depth `d` of the fin root, moving at V with leeway a (rad) to port. */
const sail = (fin, V, a, { d = 0.03, heel = 0, w = [0, 0, 0], state = finState(), dt = 0 } = {}) =>
  finForces(fin, { p: [0, 0, -d], q: fromAttitude([], 0, 0, heel), v: [V * Math.cos(a), V * Math.sin(a), 0], w }, still, 0, state, dt, out);
const lift = (a) => -out.F[1] * Math.cos(a) + Math.hypot(out.F[0], out.F[2]) * Math.sin(a) * Math.sign(out.F[0]);

test('loads, drag and maximum lift of the calibration sheet', (t) => {
  assert.ok(slalom.slope >= 4.4 && slalom.slope <= 5.2, `slope ${slalom.slope}`);
  for (const [deg, load, lo, hi] of [[2, 294, 0.006, 0.008], [4, 546, 0.012, 0.016], [6, 748, 0.021, 0.029]]) {
    sail(slalom, 10.3, deg * DEG);
    const L = lift(deg * DEG), CD = out.info.drag / (0.5 * RHO * 10.3 ** 2 * 0.03);
    t.diagnostic(`${deg} deg: lift ${L.toFixed(0)} N (sheet ${load}, ${(100 * (L / load - 1)).toFixed(1)}%), C_D ${CD.toFixed(4)} (sheet ${lo}-${hi})`);
    near(L, load, 0.05 * load, `${deg} deg`);
    assert.ok(CD >= lo && CD <= hi, `C_D ${CD}`);
  }
  let max = 0, at = 0;
  for (let a = 0; a < 45; a += 0.1) { const { CL } = finCoefficients(rsx, a * DEG); if (CL > max) { max = CL; at = a; } }
  t.diagnostic(`RS:X fin: slope ${rsx.slope.toFixed(2)} per rad, maximum C_L ${max.toFixed(3)} at ${at.toFixed(1)} deg (sheet 0.72)`);
  near(max, 0.72, 0.015);
});

test('one smooth odd curve over the full circle, lower slope with a free root', () => {
  for (const vent of [0, 0.5, 1]) {
    let prev = finCoefficients(slalom, -Math.PI, { vent });
    for (let a = -Math.PI; a <= Math.PI; a += 1e-3) {
      const c = finCoefficients(slalom, a, { vent }), m = finCoefficients(slalom, -a, { vent });
      near(c.CL, -m.CL, 1e-12); near(c.CD, m.CD, 1e-12);
      assert.ok(c.CD > 0 && Math.abs(c.CL - prev.CL) < 0.02 && Math.abs(c.CD - prev.CD) < 0.02, `jump at ${a}`);
      prev = c;
    }
  }
  assert.ok(finSlope(4.5, 0) < finSlope(4.5, 1));
});

test('lift is perpendicular to the flow in the fin plane; drag along it', () => {
  const fin = makeFin({ area: 0.03, span: 0.37, rakeDeg: 20 }), a = 4 * DEG;
  sail(fin, 9, a);
  // Chordwise part of the flow after removing the spanwise component.
  const c = [Math.cos(20 * DEG), 0, -Math.sin(20 * DEG)], vc = 9 * Math.cos(a) * c[0], vy = 9 * Math.sin(a), V = Math.hypot(vc, vy);
  const Fc = out.F[0] * c[0] + out.F[2] * c[2], span = [-Math.sin(20 * DEG), 0, -Math.cos(20 * DEG)];
  near(out.F[0] * span[0] + out.F[2] * span[2], 0, 1e-9, 'no force along the span');
  const D = -(Fc * vc + out.F[1] * vy) / V, L = (Fc * vy - out.F[1] * vc) / V;
  near(D, out.info.drag, 1e-6 * L); assert.ok(L > 10 * D);
  // The moment is that of a force at the reported centre of effort.
  const [x, , z] = out.info.ce;
  near(out.M[0], -z * out.F[1], 0.02 * Math.abs(out.M[0])); near(out.M[2], x * out.F[1], 0.02 * Math.abs(out.M[2]));
  assert.ok(z < -0.35 * 0.37 && z > -0.55 * 0.37, `centre of effort ${z}`);
});

test('leeway to starboard lifts the windward rail: sign of the rolling moment', () => {
  // Wind from port pushes the board to starboard (v_y < 0). The fin pushes back to
  // port below the board, which rolls the starboard rail down and the port rail up.
  sail(slalom, 9, -3 * DEG);
  assert.ok(out.F[1] > 0 && out.M[0] > 0, `Fy ${out.F[1]} Mx ${out.M[0]}`);
  // Behind the centre of the board the same force turns the bow to starboard.
  finForces(slalom, { p: [0, 0, -0.03], q: [1, 0, 0, 0], v: [9, -0.4, 0], w: [0, 0, 0] }, still, 0, finState(), 0, out);
  assert.ok(out.M[2] - 1.0 * out.F[1] < 0, 'moment about a point 1 m ahead of the tail');
});

test('roll and yaw rates are damped by the local flow', () => {
  sail(slalom, 9, 0, { w: [2, 0, 0] });
  assert.ok(out.M[0] < -1, `roll damping ${out.M[0]}`);
  sail(slalom, 9, 0, { w: [0, 0, 1] });
  // The fin sits at x > 0: turning to port sweeps it to port, the water pushes back.
  assert.ok(out.F[1] < 0 && out.M[2] < 0, `yaw damping ${out.F[1]} ${out.M[2]}`);
});

test('partial immersion fades the load to zero as the tail leaves the water', () => {
  let prev = Infinity;
  for (let d = 0.05; d > -0.5; d -= 0.005) {
    sail(slalom, 9, 4 * DEG, { d });
    const F = Math.hypot(...out.F);
    assert.ok(F <= prev + 1e-9 && prev - F < 0.1 * 500 || prev === Infinity, `d ${d}: ${prev} -> ${F}`);
    prev = F;
  }
  assert.equal(prev, 0);
  assert.equal(out.info.submerged, 0);
});

const hold = (state, V, a, T, opt = {}) => {
  for (let t = 0; t < T; t += 1 / 240) sail(slalom, V, a * DEG, { ...opt, state, dt: 1 / 240 });
  return state.vent;
};

test('ventilation: needs a trigger below 15 degrees, holds with hysteresis, recovers with time', () => {
  const s = finState();
  assert.equal(hold(s, 9, 11, 2), 0, 'no trigger, no cavity');
  const attached = Math.abs(out.F[1]);
  hold(s, 9, 11, 0.15, { d: -0.05 });                      // the root leaves the water
  assert.ok(s.vent > 0.5, `triggered ${s.vent}`);
  assert.ok(hold(s, 9, 11, 1) > 0.99, 'the cavity stays with the root back in the water');
  assert.ok(Math.abs(out.F[1]) < 0.5 * attached, 'spin-out loses more than half of the side force');
  assert.ok(hold(s, 9, 7, 1) > 0.99, 'and still at 7 degrees');
  const v = hold(s, 9, 3, 0.1);
  assert.ok(v > 0.5 && v < 1, 'recovery takes time');
  assert.ok(hold(s, 9, 3, 2) < 0.01, 'and completes');
  assert.equal(hold(s, 9, 7, 1) > 0.01, false, 'back at 7 degrees it stays attached');
  assert.ok(hold(finState(), 9, 17, 0.5) > 0.99, 'above 15 degrees it opens by itself');
  assert.ok(hold(finState(), 1.2, 25, 1) < 0.01, 'too slow for a cavity');
});

test('going backwards: the angle is counted from the chord line and a nearly aligned fin keeps its grip', () => {
  // The side flow changes sign along the span: some strips see +179 degrees, some -179.
  const run = (vx, state, w = [1.4, 0, 0], vy = -0.25) => finForces(slalom, { p: [0, 0, -0.05], q: [1, 0, 0, 0], v: [vx, vy, 0], w }, still, 0, state, 1 / 240, out);
  const load = [];
  for (const vx of [4, -4]) {
    const s = finState();
    for (let i = 0; i < 48; i++) run(vx, s);
    assert.ok(!s.open && s.vent === 0, `cavity at ${vx} m/s`);
    assert.ok(Math.abs(out.info.alpha) < 3 * DEG, `${out.info.alpha / DEG} degrees at ${vx} m/s`);
    load.push(out.F[1]);
  }
  near(load[1], load[0], 0.02 * Math.abs(load[0]) + 0.2, 'side force');
  // Plain sternway with 5 degrees of leeway is 5 degrees, not 175 (a little more for the 12
  // degrees of rake, which take the flow along the span out). Past the limit it lets go.
  run(-6, finState(), [0, 0, 0], 6 * Math.tan(5 * DEG)); near(out.info.alpha, Math.atan(Math.tan(5 * DEG) / Math.cos(12 * DEG)), 1e-9);
  const s = finState();
  for (let i = 0; i < 48; i++) run(-9, s, [0, 0, 0], 9 * Math.tan(17 * DEG));
  assert.ok(s.open && s.vent > 0.9, `17 degrees backwards ${s.vent}`);
});

test('still water takes energy from the fin; damping is positive semidefinite; output is bounded', () => {
  const r = rng(9), R = (a, b) => a + (b - a) * r();
  let worst = -Infinity;
  for (let i = 0; i < 20000; i++) {
    const q = qnorm([R(-1, 1), R(-1, 1), R(-1, 1), R(-1, 1)]), v = [R(-25, 25), R(-25, 25), R(-10, 10)], w = [R(-15, 15), R(-15, 15), R(-15, 15)];
    const state = { vent: r(), side: r() > 0.5 ? 1 : -1, open: r() > 0.5 };
    finForces(i % 2 ? slalom : rsx, { p: [0, 0, R(-0.6, 0.6)], q, v, w }, still, 0, state, 1 / 240, out);
    const b = qrotInv([], q, v), o = qrotInv([], q, w);
    const P = out.F[0] * b[0] + out.F[1] * b[1] + out.F[2] * b[2] + out.M[0] * o[0] + out.M[1] * o[1] + out.M[2] * o[2];
    worst = Math.max(worst, P / (1 + Math.hypot(...out.F) * Math.hypot(...v)));
    assert.ok(Math.hypot(...out.F) < 6e4 && state.vent >= 0 && state.vent <= 1);
    for (let k = 0; k < 4; k++) {
      const x = Array.from({ length: 6 }, () => R(-1, 1));
      let s = 0;
      for (let m = 0; m < 6; m++) for (let n = 0; n < 6; n++) s += x[m] * out.D[6 * m + n] * x[n];
      assert.ok(s >= -1e-6, `x D x = ${s}`);
    }
  }
  assert.ok(worst <= 1e-12, `power into the fin ${worst}`);
});

test('mirror symmetry and dependence on relative motion only', () => {
  const r = rng(2), R = (a, b) => a + (b - a) * r(), o2 = finOut();
  for (let i = 0; i < 500; i++) {
    const q = fromAttitude([], R(-3, 3), R(-0.2, 0.2), R(-0.5, 0.5)), v = [R(-5, 14), R(-14, 14), R(-2, 2)], w = [R(-2, 2), R(-2, 2), R(-2, 2)], p = [1, 2, R(-0.2, 0.2)];
    finForces(slalom, { p, q, v, w }, still, 0, finState(), 0, out);
    finForces(slalom, { p: [1, -2, p[2]], q: [q[0], -q[1], q[2], -q[3]], v: [v[0], -v[1], v[2]], w: [-w[0], w[1], -w[2]] }, still, 0, finState(), 0, o2);
    near(o2.F[0], out.F[0], 1e-8); near(o2.F[1], -out.F[1], 1e-8); near(o2.M[0], -out.M[0], 1e-8); near(o2.M[1], out.M[1], 1e-8); near(o2.M[2], -out.M[2], 1e-8);
    const u = [1, -2, 0.5];
    finForces(slalom, { p, q, v: v.map((x, k) => x + u[k]), w }, plane(u), 0, finState(), 0, o2);
    for (let k = 0; k < 3; k++) near(o2.F[k], out.F[k], 1e-7);
  }
});

test('cost per call', (t) => {
  const s = finState();
  for (let i = 0; i < 20000; i++) sail(slalom, 9, 0.05, { state: s, dt: 1 / 240 });
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 20000; i++) sail(slalom, 9, 0.05, { state: s, dt: 1 / 240 });
  const us = Number(process.hrtime.bigint() - t0) / 2e7;
  t.diagnostic(`${us.toFixed(2)} us including test overhead`);
  assert.ok(us < 20);
});
