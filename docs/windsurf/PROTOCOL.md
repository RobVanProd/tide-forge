# Pre-registered validation protocol

Committed before any force model, wave code or renderer exists. The git history
is the timestamp. Sources and corrections are in [STUDY.md](STUDY.md).

## Rules

1. **Tuning uses the calibration set only.** Nothing in the gate table may be used to
   choose a parameter.
2. **The first complete run is reported as it falls**, in
   `artifacts/windsurf/gates-first-run.json`, and is never overwritten.
3. Once a gate's result has been seen, any later change that could affect it makes that
   gate **burned**. A burned gate can show that a defect was fixed. It is no longer
   evidence of prediction. Reports show first-run and current results side by side.
4. Bands are not widened and gates are not removed after the first run. If a gate turns
   out to be wrong, it stays, marked, with the reason, under *Amendments*.
5. A bug that makes a gate impossible to evaluate (crash, wrong units in the harness)
   may be fixed and rerun. The fix is logged.
6. A pass means "inside the band under these conditions". It does not validate
   anything outside them. Unit tests of formulas are not gates and are not counted.

## Calibration set (allowed for tuning)

| Id | Data | Used for |
| --- | --- | --- |
| C1 | Savitsky lift, centre of pressure and drag, 2–8° trim, 0.8–2.5 beams wetted, Cv 1.5–6 | Planing lift and its distribution along the hull |
| C2 | RS:X tank resistance, 90 kg, neutral trim, 45° centreboard, **1–4 m/s only** | Sub-planing drag |
| C3 | Sail lift: Zhang et al. (8 m/s, low camber). Drag: rigid quarter-scale polar. Above 25°: Alexander & Furniss shape | Sail coefficients |
| C4 | Fin lift slope 4.4–5.2 /rad, maximum lift 0.72, CFD drag at 2/4/6° | Fin |
| C5 | Rider geometry: hips 1.03 m from feet, at least 20° above horizontal, foot positions | Righting moment |
| C6 | NACA TN 4187 finite-edge side force at 5–15° roll | Rail grip |

**Design choices without a source** (must be labelled in code): rig inertia, rate limits
of rake, sheet and lean, rider reaction time, strap pull limit, slam cap for a flat bottom,
ventilation trigger, swell bandwidth.

## Standard conditions

Wind speeds are 10 m values. "Steady" means gustiness 0. "Flat" means significant wave height
below 0.05 m. Steady-state values are means over 60 s after 60 s of settling. No gate
uses pumping unless it says so. True wind angle (TWA) is 0° head to wind. The pilot in
`pilot.js` sails every gate and may use only `controls`.

* **RSX**: 2.86 m, 0.063 m² fin, 9.5 m² sail, rider 77.5 kg clothed.
* **FR**: freeride about 115 L, 0.40 m fin, 7.0 m² sail, rider 80 kg clothed, unless stated.

## Gates

P(pass) is my prediction, written now, before results.

### Hull in a virtual towing tank (towed at the mast foot, free to heave and pitch, no rig)

| Id | Gate | Band | P(pass) |
| --- | --- | --- | --- |
| H1 | RSX at 90 kg: ballast giving 2.34° nose-up **static** trim raises drag at 3 m/s relative to neutral | +25 to +75% (measured +53%) | 0.45 |
| H2 | Same with 2.28° nose-down at 3 m/s | −30 to 0% (measured −11%) | 0.6 |
| H3 | 90 → 100 kg at 4 and 5 m/s | +5 to +25% each (measured +16, +14%) | 0.7 |
| H4 | Plateau: drag at 6 m/s relative to 4 m/s, neutral | within ±15% (measured +1%) | 0.35 |
| H5 | Roll stiffness at 4° trim increases from Cv 1.5 to 4 | sign | 0.8 |
| H6 | Trim 6°, yaw 20°, 10° roll: lift with the leading rail down relative to trailing rail down, same draft | ratio below 0.5 | 0.4 |

### Performance (steady, flat)

| Id | Gate | Band | P(pass) |
| --- | --- | --- | --- |
| P1 | RSX best upwind VMG at 13.5 kn | 5.1–7.5 kn | 0.5 |
| P2 | RSX board speed at TWA 58°, 14 kn | 11–14 kn | 0.45 |
| P3 | RSX beam reach at 13.5 kn | 15.0–21.5 kn | 0.5 |
| P4 | FR at 20 kn: fastest TWA; and speed at 65° relative to the maximum | 95–140°; at most 80% | 0.6 |
| P5 | FR beam reach, wind lowered 0.25 kn at a time: speed falls by a factor of 2.5 or more within a wind drop of 30% or less | yes | 0.5 |
| P6 | FR unpumped planing onset on a beam reach (first wind at which speed exceeds 5.5 m/s from rest, 0.5 kn steps) | 13–19 kn | 0.5 |
| P7 | Onset falls with 8.5 m² and rises with a 95 kg rider | both signs | 0.85 |
| P8 | Onset wind exceeds drop-off wind | by 1 kn or more | 0.5 |
| P9 | FR beam reach at 12 kn wind (6.2 m/s), started from rest, not planing | 3–5.2 kn | 0.5 |
| P10 | Slalom kit, 45 kn wind, any course and any sail offered: best 500 m average | at most 53.49 kn | 0.6 |
| P11 | 82 kg rider, 25.5 kn, beam reach, sail held at best angle for 60 s: 5.5 m² overpowers the rider, 4.0 m² does not | both | 0.45 |

### Movement

| Id | Gate | Band | P(pass) |
| --- | --- | --- | --- |
| M1 | From trimmed straight sailing with other controls frozen, rake aft yaws toward the wind and rake forward away, on both tacks, displacement and planing (8 cases) | 8 of 8 signs | 0.6 |
| M2 | Planing broad reach, 10° or more of roll: the board turns toward the lowered rail, both rails, both tacks (4 cases) | 4 of 4 signs | 0.6 |
| M3 | Full sheet-out while planing on a beam reach: within 3 s trim rises, speed falls, no crash | all three | 0.7 |
| M4 | FR carve gybe, 20 kn wind, entry 20–25 kn: mean course rate over the fastest 90° | 25–50 °/s | 0.4 |
| M5 | Same gybe: minimum speed over entry speed | 0.30–0.65 | 0.4 |
| M6 | Same gybe: apparent wind at the rig falls below 35% of true wind | yes | 0.6 |
| M7 | Spin-out: full power and a commanded TWA of 45° at 5 m/s in 20 kn stalls the fin; steady TWA 100° at the same wind does not in 60 s | both | 0.6 |
| M8 | Catapult pair: broad reach, 1.7× gust over 0.5 s. Sail held in: crash or rig pulled past vertical to leeward. Sheeted out within 0.4 s: no crash | both | 0.5 |
| M9 | One minute of 0.4 m, 2.4 s chop slows the FR beam reach at 20 kn | 5–35% (direction is the claim; the size has weak support) | 0.5 |
| M10 | Pumping lowers the FR planing onset | by 1 kn or more | 0.5 |

### Sea, measured from the synthesised surface, not from its coefficients

| Id | Gate | Band | P(pass) |
| --- | --- | --- | --- |
| W1 | Open sea, 1000+ zero-crossing waves at a point: height ratios | H⅓ = 3.7–4.0σ; H1/10 = 1.24–1.28 H⅓ | 0.6 |
| W2 | Phase speed by cross-spectrum between two points, energetic bands, against linear dispersion | within 3% | 0.75 |
| W3 | Swell height variance ratio between depths, before breaking, against Ks·Kr | within 5% | 0.7 |
| W4 | Steepest front slope of the swell where breaking starts, and where depth exceeds three wave heights | 15–35°; below 15° | 0.4 |
| W5 | Kinematic consistency at the surface: rms of `eta_t + u·∇eta − w` relative to rms of `w` | below 10% | 0.45 |
| W6 | Fetch-limited chop, 12 m/s, 5 km: Hs and Tp from a time series | 0.35–0.60 m; 2.1–3.1 s | 0.7 |
| W7 | Whitecap foam area in the drawn foam field, open sea at 10 m/s | 0.27–2.4% (3× Callaghan) | 0.35 |
| W8 | Correlation of successive heights: swell; wind sea | above 0.5; below 0.5 and lower than swell | 0.6 |
| W9 | Gust factor at 4.1 m, 10 m/s: peak 5 s over 8 min mean, median of 100+ windows | 1.18–1.32 | 0.6 |

### Parity and numerics

| Id | Gate | Band | P(pass) |
| --- | --- | --- | --- |
| N1 | Height drawn by the shader at mesh vertices against `sea.sample`, all venues, surf zone included | rms below 5 mm, max below 30 mm | 0.6 |
| N2 | Same, inside mesh cells within 8 m of the board | rms below 15 mm | 0.6 |
| N3 | No wind, flat water, board released at 8 m/s: total mechanical energy never rises | below 0.5% of initial | 0.6 |
| N4 | Halving the time step changes FR beam-reach speed at 20 kn; gybe minimum speed | below 1%; below 8% | 0.6 |
| N5 | 20 seeds × 3 minutes of random input in 25 kn and 2 m swell: no NaN, speed below 35 m/s, angular rate below 60 rad/s | all | 0.6 |
| N6 | Same seed and inputs twice | identical bits | 0.9 |
| N7 | Volume of the drawn board mesh and of the hydrodynamic table against nominal litres | both within 5% | 0.6 |
| N8 | Simulation cost for one 60 Hz frame in Node on this machine, 95th percentile | below 4 ms | 0.6 |

Summed predictions: about 25 of 44 pass on the first run. A much better first run would
itself be a reason to suspect leakage from the gate table into the code.

## Not gated, and why

Top speed of freeride gear (the source gives no wind speed), gybe duration (three
incompatible definitions), leeway (only modelled with the same formula), jump airtime (tests
gravity), breaker index and dissipation (inputs), waterstart wind (no sail size), frame rate
on a real GPU (none available here: must be measured on the player's machine).

## Amendments

None.
