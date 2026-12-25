# Water forces on hull and fin

Code: `game/sim/hull.js`, `game/sim/fin.js`; analytic boards: `game/sim/testHull.js`; tests:
`tests/windsurf/hull.test.mjs`, `tests/windsurf/fin.test.mjs`. Tuned only to `CALIBRATION.md`
("the sheet"). Everything marked *prediction* has been compared with nothing.

## Hull model

A slice of water is fixed in the earth; the board passes over it at `u`. The slice sees the
wetted width `w` grow and carries the momentum `M U`, with `U` the velocity of the bottom
into the water along its normal and

    M = (pi/8) rho w^2 E(s),   E = 1 + sig (s^P - 1),   sig = Cv^4 / (Cv^4 + 0.7^4)

`s` is the wetted area the slice has met so far over beam^2. Per unit length the board feels

    [dM/dt - u dM/dx]+ U   growth of the slice, by immersion and by passage
    - u M dU/dx            change of U along the bottom: suction on convex rocker
    + rho/2 w U^2          crossflow
    + rho g (volume)       exact gradient of the displaced volume, so it is conservative

A shrinking section returns nothing: that is the separation at rails and tail. Near a dry
transom the dynamic pressure is multiplied by `1 - dry exp(-K_DYN x/b)` and the static one by
`1 - dry exp(-K_STATIC x/b)`. `dry` rises smoothly with `u / sqrt(g d)` at the tail (half at
1.6); below that the missing transom pressure is the low-speed suction drag. Friction uses the
ITTC line with the bottom velocity from Bernoulli. Nothing switches between modes.

**Energy.** Pressures along the bottom normal proportional to `U` only take energy. Static loss
and rocker suction can give some back and are limited together to what the others dissipate
(active in 0.4% of random sailing states). The added mass stores `y A y / 2` in the water, so
each change of `A` must be paid for by a force. That needs three things that are easy to miss:
the reaction `A [omega x v; 0]` to the turning of the normals (included in `F`, `M`; its power is
`info.storedPower`), growth forces also where a face is flooded while moving away, and no
clipping of the slamming force. Without them thrown boards gained up to 3 times their energy.

**Interface.** The caller solves `(M_body + A + dt D) dv = dt (F + other loads)`; `dv` is the
change of the *world* velocity (linear and angular) written in board axes. Passing the step as
sixth argument, `hullForces(hull, body, sea, t, out, dt)`, makes the entry force a mean over the
step. `out.F` is then a prediction: the load felt is `F - (A + dt D) dv / dt`.

### Tuned constants

| Constant | Value | Fitted to |
|---|---|---|
| `P_TRACK`, `K_DYN`, `K_STATIC` | 0.343, 7.5, 1.5 | planing plate, 125 points |
| `C_WAVE`, `FN_WAVE`, `S_WAVE` | 0.068, 1.1, 0.5 | RS:X resistance at 2/3/4 m/s |

Design choices are marked in the code: 3 mm wetting layer, entry layer 0.04 (slamming cap: mean
pressure coefficient `(pi/2) b / 0.04`, 26 at b = 0.69 m), 20 mm deck layer, `Cv` 0.7 for the
blend, transom opening at 1.6, radiation damping 0.7, stern drag 1.

### Planing plate: every grid point

b = 0.6 m. Lift error in % / error of the centre of pressure as a fraction of the wetted length.

| λ | τ | Cv 1.5 | 2 | 3 | 4 | 6 |
|---|---|---|---|---|---|---|
| 0.8 | 2° | +3.0 / +0.004 | +2.8 / -0.010 | +2.7 / -0.018 | +2.7 / -0.021 | +2.7 / -0.023 |
| 0.8 | 3° | +0.9 / +0.014 | +0.8 / -0.000 | +0.9 / -0.009 | +0.9 / -0.012 | +1.0 / -0.013 |
| 0.8 | 4° | -0.4 / +0.020 | -0.3 / +0.006 | -0.1 / -0.003 | -0.1 / -0.006 | +0.0 / -0.008 |
| 0.8 | 6° | -1.6 / +0.028 | -1.3 / +0.014 | -1.0 / +0.005 | -0.9 / +0.002 | -0.7 / -0.000 |
| 0.8 | 8° | -2.4 / +0.031 | -1.8 / +0.016 | -1.4 / +0.006 | -1.2 / +0.003 | -1.1 / +0.001 |
| 1 | 2° | +2.9 / +0.012 | +2.6 / -0.003 | +2.4 / -0.014 | +2.4 / -0.017 | +2.3 / -0.020 |
| 1 | 3° | +0.8 / +0.024 | +0.8 / +0.008 | +0.8 / -0.002 | +0.8 / -0.006 | +0.8 / -0.008 |
| 1 | 4° | -0.6 / +0.026 | -0.4 / +0.010 | -0.2 / -0.001 | -0.2 / -0.004 | -0.2 / -0.007 |
| 1 | 6° | -2.1 / +0.026 | -1.6 / +0.009 | -1.2 / -0.002 | -1.1 / -0.006 | -1.0 / -0.009 |
| 1 | 8° | -3.0 / +0.024 | -2.2 / +0.006 | -1.6 / -0.006 | -1.4 / -0.010 | -1.3 / -0.013 |
| 1.5 | 2° | +3.2 / +0.023 | +2.1 / +0.005 | +1.1 / -0.010 | +0.7 / -0.015 | +0.3 / -0.019 |
| 1.5 | 3° | +0.9 / +0.030 | +0.3 / +0.013 | -0.3 / -0.002 | -0.6 / -0.008 | -0.8 / -0.012 |
| 1.5 | 4° | -0.4 / +0.032 | -0.7 / +0.014 | -1.0 / -0.002 | -1.2 / -0.008 | -1.3 / -0.012 |
| 1.5 | 6° | -1.9 / +0.031 | -1.6 / +0.012 | -1.3 / -0.006 | -1.2 / -0.013 | -1.2 / -0.018 |
| 1.5 | 8° | -2.5 / +0.030 | -1.8 / +0.009 | -0.9 / -0.011 | -0.6 / -0.019 | -0.5 / -0.024 |
| 2 | 2° | +4.3 / +0.032 | +2.4 / +0.014 | +0.4 / -0.004 | -0.5 / -0.011 | -1.3 / -0.017 |
| 2 | 3° | +1.7 / +0.034 | +0.3 / +0.015 | -1.1 / -0.004 | -1.8 / -0.012 | -2.4 / -0.018 |
| 2 | 4° | +0.1 / +0.035 | -0.9 / +0.015 | -1.7 / -0.005 | -2.2 / -0.014 | -2.6 / -0.021 |
| 2 | 6° | -1.5 / +0.034 | -1.8 / +0.013 | -1.7 / -0.010 | -1.7 / -0.020 | -1.9 / -0.028 |
| 2 | 8° | -2.0 / +0.033 | -2.0 / +0.011 | -1.0 / -0.015 | -0.7 / -0.027 | -0.5 / -0.036 |
| 2.5 | 2° | +5.0 / +0.038 | +2.8 / +0.020 | +0.1 / -0.001 | -1.3 / -0.010 | -2.6 / -0.017 |
| 2.5 | 3° | +2.2 / +0.040 | +0.5 / +0.021 | -1.4 / -0.001 | -2.4 / -0.011 | -3.4 / -0.019 |
| 2.5 | 4° | +0.5 / +0.041 | -0.8 / +0.021 | -2.0 / -0.002 | -2.6 / -0.014 | -3.2 / -0.023 |
| 2.5 | 6° | -1.2 / +0.040 | -1.9 / +0.020 | -1.8 / -0.007 | -1.8 / -0.020 | -1.9 / -0.032 |
| 2.5 | 8° | -1.5 / +0.038 | -2.1 / +0.019 | -1.0 / -0.011 | -0.4 / -0.027 | -0.0 / -0.040 |

Lift: rms 1.7%, worst 5.0%. Centre: rms 0.019, worst 0.041. For b = 0.45 and 0.77 m the worst
lift errors are 4.9% and 5.1%. The centre is too far forward at Cv 1.5 and too far aft at Cv 6.

### RS:X tank points

90 kg over the static centre of buoyancy, towed at x = 1.4 m, free to trim and heave.

| m/s | Model N | Sheet N | Trim | Friction N | Residuary term N |
|---|---|---|---|---|---|
| 1 | 8 | 8 (board down) | 0.3° | 4 | 0 |
| 2 | 41 | 47 ± 5 | 3.5° | 15 | 1 |
| 3 | 139 | 137 ± 5 | 10.2° | 26 | 25 |
| 4 | 170 | 173 ± 5 | 6.6° | 41 | 53 |

The three constants of the residuary term are fitted to three points, so this is a fit, not a
test. Hull shape, volume and tow point are assumptions. The sheet includes a centreboard, which
the model has not: the term carries its drag too. *Prediction:* 172, 162, 155, 182, 290 N at
5, 6, 8, 10, 14 m/s with trim 4.5, 3.6, 2.5, 1.8, 1.0°.

### Heel: signs

* **Roll stiffness restores.** The low side is deeper and its waterline reaches further forward,
  so volume and pressure move to the low rail. Holds in all 490 states tried with a dry deck,
  0 to 25 m/s. With the nose 2° down and water on deck it can reverse (66 of 1820 states):
  the rail is caught.
* **Side force points to the low rail** while planing. Pressure acts along the normal of the
  bottom, which leans to the low side: `F_side = N tan(heel)`.
* **Yaw turns the bow to the low rail** while planing. That side force acts ahead of the tail,
  and the longer wetted low side has more friction.
* At 2 m/s and 20° of heel the side force is about zero (4 N to the high side).

| Rolled plate, trim 6° | 5° | 10° | 15° | 20° |
|---|---|---|---|---|
| Side force / lift, model | 0.088 | 0.177 | 0.267 | 0.361 |
| Side force / lift, sheet | 0.166 | | 0.33 | |
| Edge length difference, model (beams) | 0.47 | 0.99 | 1.48 | 1.96 |
| Edge length difference, sheet | 0.53 | 1.05 | 1.57 | 2.07 |

**Misfit:** the side force is 47% low at 5° and 19% low at 15°. The model has only the leaning
normal force; the sheet has a further force on the rail that was not added as a fudge.

Yawed plate, side pressure coefficient 1.36 / 1.24 at 10 / 20° (sheet 1.0-1.3), centre at
63-66% (sheet 65%). Roll damping, not tuned: 28 / 38 / 57 N m s at Cv 2 / 3.3 / 5 (sheet 28 / 39 /
53). Heave damping at 8 m/s: 2590 N s/m, against "of order 1400" on the sheet.

## Fin

Six strips see the local velocity (motion, roll and yaw rate, orbital velocity). Only flow normal
to the span line counts. `C_L = 0.79 tanh(a alpha / 0.79)`, `a = 2 pi / (1 + 2/AR_e)`, `AR_e = 2 AR`
while the hull closes the root and `AR` when it is out. Stall blends to a plate from 12 to 24°.

| Slalom fin, 10.3 m/s | 2° | 4° | 6° |
|---|---|---|---|
| Lift N, model (sheet) | 282 (294) | 536 (546) | 744 (748) |
| C_D, model | 0.0068 | 0.0141 | 0.0247 |
| C_D, sheet | 0.006-0.008 | 0.012-0.016 | 0.021-0.029 |

Slope 5.15 per rad (sheet 4.4-5.2); highest C_L of the RS:X fin 0.717 at 12.9° (sheet 0.72).

Ventilation: above 15° (sheet) a cavity opens by itself; between 7 and 15° it needs the root out
of the water; it stays until the angle is below 4.5° or suction cannot hold it, and closes with a
time constant of 0.35 s. All but the 15° are design choices, as is the ventilated lift.

## Limits

* **Steps.** The energy left over in 160 violent throws is integration error: worst 15% at 1/240 s,
  6% at 1/480 s, 0.9% at 1/960 s, vanishing further. Impacts are shorter than 1/240 s: their
  impulse is right within 4%, their peak load is off by up to 46%. Subdivide on impact.
* **Porpoising** of a rigid 90 kg lump (*prediction*, no data): unstable above about 9.5° at 5 m/s,
  7.5° at 6, 4° at 8, 2.5° at 10, 1.3° at 14 m/s. A sailor's legs must damp it.
* No force from the acceleration of the water in waves on the added mass; the slope and the
  velocity of the water are included.
* The heave derivative scatters with the position of the waterline between slices: 2380 to 3690
  N s/m for neighbouring wetted lengths at the default 44 slices, 2550 to 2650 with 400.
* The resistance peak lies at 3 to 5 m/s, `V / sqrt(g L)` 0.57 and up; the sheet says near 0.5.
* The fin has no added mass, no lift lag, no free-surface loss besides the open root.
* Cost on an idle core: 49 us floating, 20 us planing, 58-61 us fully submerged, 1.5 us in the air;
  fin 1.3 us. The budget of 60 us is reached in the submerged case.
