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
ITTC line with the bottom velocity from Bernoulli. A slice that lies deeper than the tail, as on a
board floating on its nose or on its back, needs a hollow as deep as itself. Nothing switches
between modes. A search for jumps along random lines through speed, trim, heel, draft and rates,
forwards, backwards, upside down and tumbling, found none above 0.02 N or N m.

**Tail.** The baked boards have no square transom. The bottom runs on to a sharp lip at x = 0
and the deck is rounded down to it over the last 4 cm. The water leaves at the lip, so the whole
rounding above it runs dry together. The transom force therefore takes the section where the
rounding ends, 4.5 cm from the tail on every board, under the water plane at the lip:

| cm² | Wave 85 | Freeride 115 | Slalom 125 | RS:X |
|---|---|---|---|---|
| Section at x = 0 (used before) | 0 | 7 | 28 | 61 |
| Section at x = 4.5 cm (used now) | 75 | 143 | 195 | 324 |

A square tail has the same section in both places. Each baked board now drags within 3% of the
same board with its tail cut square at that section (before: up to 50% less at 2 m/s). The place
matters little: 3.5 cm or 6 cm instead of 4.5 changes the resistance by about 2 N at most.

Going backwards the same section is the blunt stern (drag coefficient 1). The rounding is then no
longer counted as a slope of the deck as well: that had braked the boards 1.6 to 4 times too
hard. Level at 1 m/s backwards: 7, 11, 14 and 22 N for the four boards.

**Deck near a dry tail.** Bottom and deck end at the same edge, so the static pressure fades to
zero on both. The factor above used to act on the bottom alone: water on a sunk tail then pulled
it down, harder the deeper it went, and the boards squatted to 12-14° of trim at 3 m/s. With the
same factor on the deck (no new constant) the peak is 5° on the RS:X and 7-9° on the others.

**Energy.** Pressures along the bottom normal proportional to `U` only take energy. Static loss
and rocker suction can give some back and are limited together to what the others dissipate
(active in 41 of 16000 random states). The added mass stores `y A y / 2` in the water, so
each change of `A` must be paid for by a force. That needs four things that are easy to miss:
the reaction `A [omega x v; 0]` to the turning of the normals (included in `F`, `M`; its power is
`info.storedPower`), growth forces also where a face is flooded while moving away, no clipping of
the slamming force, and growth at the right place across the board. A column of width s holds the
share `(pi/8) rho w s` of the added mass, so half of what immersion adds belongs to the columns that
are getting wet, at their own speed, and half to the whole width. Without the first three thrown
boards gained up to 3 times their energy, without the fourth up to a third while rolling flat.

**Interface.** The caller solves `(M_body + A + dt D) dv = dt (F + other loads)`; `dv` is the
change of the *world* velocity (linear and angular) written in board axes. Passing the step as
sixth argument, `hullForces(hull, body, sea, t, out, dt)`, makes the entry force a mean over the
step. `out.F` is then a prediction: the load felt is `F - (A + dt D) dv / dt`.

### Tuned constants

| Constant | Value | Fitted to |
|---|---|---|
| `P_TRACK`, `K_DYN`, `K_STATIC` | 0.343, 7.5, 1.5 | planing plate, 125 points |
| `C_WAVE`, `FN_WAVE`, `S_WAVE` | 0.11, 0.83, 0.49 | resistance of the baked RS:X at 2/3/4 m/s |

Design choices are marked in the code: 3 mm wetting layer, entry layer 0.04 (slamming cap: mean
pressure coefficient `(pi/2) b / 0.04`, 26 at b = 0.69 m), 20 mm deck layer, `Cv` 0.7 for the
blend, transom opening at 1.6, tail section at 4.5 cm, radiation damping 0.7, stern drag 1.

### Planing plate: every grid point

b = 0.6 m. Lift error in % / error of the centre of pressure as a fraction of the wetted length.

| λ | τ | Cv 1.5 | 2 | 3 | 4 | 6 |
|---|---|---|---|---|---|---|
| 0.8 | 2° | +3.1 / +0.004 | +2.8 / -0.010 | +2.7 / -0.018 | +2.7 / -0.021 | +2.7 / -0.023 |
| 0.8 | 3° | +1.0 / +0.013 | +0.9 / -0.000 | +0.9 / -0.009 | +0.9 / -0.012 | +1.0 / -0.013 |
| 0.8 | 4° | -0.2 / +0.019 | -0.2 / +0.005 | -0.1 / -0.003 | -0.1 / -0.006 | +0.0 / -0.008 |
| 0.8 | 6° | -1.4 / +0.027 | -1.2 / +0.013 | -1.0 / +0.005 | -0.9 / +0.002 | -0.7 / -0.000 |
| 0.8 | 8° | -2.1 / +0.030 | -1.7 / +0.015 | -1.4 / +0.006 | -1.2 / +0.003 | -1.1 / +0.001 |
| 1 | 2° | +3.0 / +0.012 | +2.7 / -0.003 | +2.4 / -0.014 | +2.4 / -0.017 | +2.3 / -0.020 |
| 1 | 3° | +1.0 / +0.023 | +0.9 / +0.008 | +0.8 / -0.002 | +0.8 / -0.006 | +0.8 / -0.008 |
| 1 | 4° | -0.4 / +0.025 | -0.3 / +0.010 | -0.2 / -0.001 | -0.2 / -0.004 | -0.2 / -0.007 |
| 1 | 6° | -1.9 / +0.025 | -1.5 / +0.009 | -1.2 / -0.002 | -1.1 / -0.006 | -1.0 / -0.009 |
| 1 | 8° | -2.7 / +0.023 | -2.0 / +0.006 | -1.6 / -0.006 | -1.4 / -0.010 | -1.3 / -0.013 |
| 1.5 | 2° | +3.2 / +0.023 | +2.2 / +0.005 | +1.1 / -0.010 | +0.7 / -0.015 | +0.3 / -0.019 |
| 1.5 | 3° | +1.0 / +0.030 | +0.4 / +0.012 | -0.3 / -0.002 | -0.6 / -0.008 | -0.8 / -0.012 |
| 1.5 | 4° | -0.4 / +0.032 | -0.6 / +0.013 | -0.9 / -0.002 | -1.2 / -0.008 | -1.3 / -0.012 |
| 1.5 | 6° | -1.8 / +0.031 | -1.4 / +0.011 | -1.2 / -0.006 | -1.2 / -0.013 | -1.2 / -0.018 |
| 1.5 | 8° | -2.4 / +0.029 | -1.5 / +0.008 | -0.8 / -0.011 | -0.6 / -0.019 | -0.5 / -0.024 |
| 2 | 2° | +4.3 / +0.033 | +2.5 / +0.014 | +0.5 / -0.004 | -0.5 / -0.011 | -1.3 / -0.017 |
| 2 | 3° | +1.6 / +0.035 | +0.4 / +0.015 | -1.0 / -0.004 | -1.8 / -0.012 | -2.4 / -0.018 |
| 2 | 4° | -0.0 / +0.035 | -0.7 / +0.015 | -1.6 / -0.006 | -2.2 / -0.014 | -2.6 / -0.021 |
| 2 | 6° | -1.7 / +0.035 | -1.6 / +0.012 | -1.6 / -0.011 | -1.7 / -0.021 | -1.9 / -0.028 |
| 2 | 8° | -2.2 / +0.033 | -1.7 / +0.010 | -0.8 / -0.016 | -0.6 / -0.027 | -0.5 / -0.036 |
| 2.5 | 2° | +4.9 / +0.039 | +2.8 / +0.020 | +0.2 / -0.001 | -1.3 / -0.010 | -2.6 / -0.017 |
| 2.5 | 3° | +2.0 / +0.041 | +0.5 / +0.021 | -1.3 / -0.001 | -2.4 / -0.011 | -3.4 / -0.019 |
| 2.5 | 4° | +0.3 / +0.041 | -0.7 / +0.021 | -1.8 / -0.003 | -2.6 / -0.014 | -3.2 / -0.023 |
| 2.5 | 6° | -1.5 / +0.041 | -1.7 / +0.020 | -1.6 / -0.007 | -1.8 / -0.020 | -1.9 / -0.032 |
| 2.5 | 8° | -1.9 / +0.039 | -1.9 / +0.018 | -0.7 / -0.012 | -0.3 / -0.027 | -0.0 / -0.040 |

Lift: rms 1.7%, worst 4.9%. Centre: rms 0.019, worst 0.041. For b = 0.45 and 0.77 m the worst
lift errors are 4.7% and 5.0%. The centre is too far forward at Cv 1.5 and too far aft at Cv 6.

### RS:X tank points

90 kg over the static centre of buoyancy, towed at x = 1.4 m, free to trim and heave. The table
that is held to the sheet is the baked RS:X, the board that is sailed.

| m/s | Baked RS:X N | Sheet N | Trim | Friction N | Residuary term N | Analytic RS:X N |
|---|---|---|---|---|---|---|
| 1 | 7.2 | 8 (board down) | 0.3° | 4 | 0 | 8.1 |
| 2 | 47.0 | 47 ± 5 | 2.8° | 17 | 4 | 49.8 |
| 3 | 136.9 | 137 ± 5 | 5.0° | 32 | 44 | 140.9 |
| 4 | 173.0 | 173 ± 5 | 4.3° | 48 | 65 | 175.4 |

The three constants of the residuary term are fitted to the three points at 2, 3 and 4 m/s on the
baked board, so its row there is a fit, not a test. Two things were not fitted: 1 m/s, and the
analytic RS:X of `testHull.js`, which has another tail, section and volume and stays within 4 N.
Without the residuary term the baked board gives 42, 93 and 108 N at 2, 3 and 4 m/s.

Known differences from the tank: the sheet includes a centreboard at 45°, which the model has not,
so the residuary term carries its drag too. Hull shape, volume and tow point are assumptions. Trim
was not measured, or is not on the sheet, so the trims above are *predictions*.

Resistance of all four boards in N, before and after the change of the tail and the refit
(*prediction* except the RS:X at 2-4 m/s). Same tow; the other boards at their mast track. The wave
board carries 75 kg, because 90 kg would sink it.

| m/s | RS:X, 90 kg | Slalom 125, 90 kg | Freeride 115, 90 kg | Wave 85, 75 kg |
|---|---|---|---|---|
| 0.5 | 1.7 → 1.7 | 1.5 → 1.5 | 1.6 → 1.6 | 1.7 → 1.7 |
| 1 | 6.1 → 7.2 | 5.8 → 6.2 | 6.0 → 6.2 | 11.0 → 10.9 |
| 1.5 | 12.5 → 21.0 | 14.2 → 17.5 | 15.7 → 17.0 | 25.8 → 25.6 |
| 2 | 22 → 47 | 36 → 44 | 38 → 43 | 47 → 47 |
| 2.5 | 55 → 91 | 78 → 95 | 78 → 92 | 80 → 87 |
| 3 | 110 → 137 | 133 → 148 | 129 → 143 | 123 → 132 |
| 3.5 | 143 → 163 | 171 → 173 | 166 → 169 | 154 → 156 |
| 4 | 145 → 173 | 173 → 179 | 170 → 176 | 164 → 163 |
| 5 | 154 → 163 | 165 → 168 | 165 → 168 | 159 → 155 |
| 6 | 156 → 148 | 160 → 154 | 163 → 156 | 152 → 145 |
| 7 | 155 → 146 | 156 → 149 | 160 → 153 | 146 → 141 |
| 8 | 162 → 156 | 156 → 152 | 160 → 154 | 145 → 142 |
| 9 | 178 → 175 | 162 → 162 | 165 → 163 | 146 → 144 |
| 10 | 202 → 201 | 176 → 177 | 178 → 177 | 150 → 150 |

### Heel: signs

* **Roll stiffness restores.** The low side is deeper and its waterline reaches further forward,
  so volume and pressure move to the low rail. Holds in all 454 states tried with a dry deck,
  0.5 to 25 m/s, analytic and baked boards. With the nose 2° down and water on deck it can
  reverse (147 of 3772 states): the rail is caught.
* **Side force points to the low rail** while planing. Pressure acts along the normal of the
  bottom, which leans to the low side: `F_side = N tan(heel)`.
* **Yaw turns the bow to the low rail** while planing. That side force acts ahead of the tail,
  and the longer wetted low side has more friction.
* At 2 m/s and 20° of heel, 90 kg on the baked freeride board, 2 to 6° of trim: 46 to 60 N to the low
  rail (10 to 44 N before the tail was changed). The low side runs dry and pushes back less.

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

The reported angle, which also decides on ventilation, is the mean over the strips of the angle from
the chord line, whichever way the fin travels: 5° of leeway going backwards is 5°, not 175°.

## Limits

* **Steps.** The energy left over in 160 violent throws is integration error: worst 15% at 1/240 s,
  6% at 1/480 s, 0.9% at 1/960 s, vanishing further. Impacts are shorter than 1/240 s: their
  impulse is right within 4%, their peak load is off by up to 46%. Subdivide on impact.
  These are throws of the analytic freeride board. The baked boards leave 0.7 to 3.1% at 1/960 s
  with an 8 kg body and at most 0.6% with 75 kg; the worst throws leave 0.1% at 1/3840 s. Other
  throws are harder: in a second set of 50 the slalom board, landing on its edge, gained 17% at
  1/960 s, 4% at 1/3840 s and 0.6% at 1/15360 s with 8 kg (1.9, 0.5 and 0.1% with 75 kg).
* **Sides that narrow aft.** The dry side of a board loses its static pressure across the board
  only. Where the outline narrows, the side also looks aft and would add drag if it were dry: 10 to
  14 N on the RS:X at 2 to 4 m/s, 2 N at 8 m/s. It is left out, because the water has to follow such
  a side at no more than 0.3 of the board speed and should manage that at 2 to 4 m/s (a judgement).
  With it the RS:X would be 10 N too high at 2 m/s, where the residuary term is too small to make
  up for it.
* **Porpoising** of a rigid 90 kg lump (*prediction*, no data): unstable above about 9.5° at 5 m/s,
  7.5° at 6, 4° at 8, 2.5° at 10, 1.3° at 14 m/s. A sailor's legs must damp it. These figures and
  the scatter of the heave derivative below were not measured again after the tail was changed.
* No force from the acceleration of the water in waves on the added mass; the slope and the
  velocity of the water are included.
* The heave derivative scatters with the position of the waterline between slices: 2380 to 3690
  N s/m for neighbouring wetted lengths at the default 44 slices, 2550 to 2650 with 400.
* The wave term of the RS:X is largest at 3.9 m/s, `V / sqrt(g L)` = 0.74, and its resistance at
  4.1 m/s; the sheet puts the hump near 0.5 (2.6 m/s). The sheet's own points still rise by
  36 N from 3 to 4 m/s (0.57 to 0.76), 16 N of it friction, and the fit follows the points.
* The fin has no added mass, no lift lag, no free-surface loss besides the open root.
* Cost on an idle core: 52 us floating, 21 us planing, 64 us fully submerged, 1.5 us in the air;
  fin 1.3 us. The budget of 60 us is passed by a little in the submerged case.
