# How a windsurf board moves: study behind the simulator

This is the evidence the game's physics is built on. It was collected before any
simulator code existed. Six researchers covered forces, movement and sea state;
three independent checkers then reopened the sources and tried to refute every
claim. Of 207 claims, 130 were confirmed, 76 were confirmed only after a
correction, and one was unsupported. The full table, with quotes, URLs, verdicts and corrections, is
[`artifacts/windsurf/study/claims.json`](../../artifacts/windsurf/study/claims.json).

Tags: **measured**, **modelled**, **taught** (coaching text, no data), **analogy**
(measured on something that is not a windsurf board).

## The short version

1. **Rider weight, not sail power, sets the limit when planing.** The rig stands on
   a universal joint that carries force but no moment, so the rider must supply
   every newton-metre that holds it up. For a 77.5 kg clothed rider that is about
   970 N·m from the rear straps (modelled, reproduced from geometry).
2. **A board has two steering systems.** Moving the rig fore and aft works at every
   speed. Tilting the board on its rail works when planing. The rig-rake sign does
   not flip between regimes; if anything flips, it is the rail.
3. **Planing is a jump between two states.** One GPS log shows a shortboard falling
   from 15–20 kn to about 4 kn as the wind dropped from about 15 to 12 kn, with
   almost nothing in between.
4. **Trim controls the hump.** In a towing tank, 2.3° of extra nose-up trim raised
   drag at 3 m/s by about 53%. Standing too far back too early is what stops a board
   from planing.
5. **Nobody has published measured roll, pitch or yaw of a windsurf board.** Two
   researchers and a checker searched and found none. Rates in this game are
   therefore predictions, not reproductions.

## Forces

**Hull.** The only measured sailboard resistance found is a full-scale tank test of
the RS:X ([Ma, Zheng & He 2007](https://ojs.ub.uni-konstanz.de/cpa/article/view/584/523)).
At 90 kg, neutral trim, centreboard at 45°, it needs about 47 / 137 / 173 / 172 / 174 N
at 2 / 3 / 4 / 5 / 6 m/s (read from a figure, ±5 N): a steep rise, then a plateau, and
no hump. A hump appears only nose-up or heavily loaded. Adding 10 kg costs 10–16%.
Neither theory we tried reproduces the level: 2-D planing theory gives about 100 N at
6 m/s ([Gourlay & Martellotta 2011](https://cmst.curtin.edu.au/local/docs/pubs/gourlay_2011_02_aero_hydrodynamics_of_an_RSX_Olympic_racing_sailboard.pdf))
and the Savitsky equations 113–132 N at the tank weight. The tank figure includes some
centreboard drag, so it is an upper reference.

**Rail.** On a banked flat plate the side force is close to lift × tan(roll), but only for a
knife edge. With a finite edge the flow clings to the lowered rail and side force
nearly doubles at 5° of roll (0.166 of lift instead of 0.088). At 10–20° of yaw with the
**leading** rail down, lift collapses and the plate submerges; with the trailing rail
down it does not. That is a measured "caught rail"
([NACA TN 4187](https://ntrs.nasa.gov/api/citations/19930085133/downloads/19930085133.pdf)).

**Fin.** Lift slope is 4.4–5.2 per radian for a 37 cm slalom fin; published CFD of the same
fin disagrees inside that range. Maximum lift coefficient is 0.72 on a similar RS:X
planform (wind tunnel, cited second-hand). A 0.063 m² fin can therefore hold about
220 N at 6 kn and 886 N at 12 kn. This is why pointing too high before the board is
moving causes spin-out. Surface-piercing foils ventilate with hysteresis, and below
about 15° the flow is bistable and needs an air trigger
([Aguiar Ferreira et al. 2025](https://arxiv.org/pdf/2503.18015)).

**Sail.** Lift of a full-scale flexible 8 m² sail rises almost linearly to about 12° and
peaks near 1.0–1.1 at 17–20°, then falls gently
([Zhang et al. 2025](https://arxiv.org/pdf/2501.13254)). At a fixed angle its lift
coefficient is 8–25% lower at 8 m/s than at 4 m/s because the head twists open. Best
lift-to-drag is 6.4–6.9 on two rigid models, at angles that disagree (9° against 15–20°).
The centre of effort sits about 41% up the mast. A rig leaned to windward also lifts: about
260 N at 450 N of side force and 30° of lean, roughly a quarter of total weight (derived).

**Rider.** Mean harness-line load is 380–415 N, near half of body weight
([Walls & Gale 2001](https://api.figshare.com/v2/articles/22841867), one expert).
Olympic pumping runs at about 1 Hz and 0.5 m amplitude; at that Strouhal number
the model-scale lift gain is about 15–35%, not the often-quoted 60%
([Bertrand et al. 2026](https://arxiv.org/pdf/2603.20734v1)).

## Movement

| Movement | What drives it | Evidence |
| --- | --- | --- |
| Head up / bear away | Rig aft / rig forward. Sail force and hydrodynamic side force must be co-linear in plan; any offset yaws the board | Modelled and taught, sources agree |
| Same, planing | Weight on the windward or leeward rail; feet and rig act together | Taught. Sign measured only at 10° deadrise (analogy) |
| Small windward heel upwind on a big fin | May **bear away**, because the fin stops lifting | Taught, contradicts the simple rule |
| Bow drop onto the plane | Trim peaks near the hump, then falls | Modelled: 9.7° at 8 kn, 3.0° at 12 kn, 0.55° at 24 kn |
| Nose rises, board stops | Sheeting out removes the bow-down moment and mast-foot pressure | Modelled and taught |
| Carve gybe | Course changes 30–40°/s for about 4 s mid-turn; minimum speed 50–56% of entry; apparent wind nearly vanishes dead downwind | GPS, one amateur; duration by other definitions is 10–18 s |
| Wave turns | Surfboards: bottom turn 1.7–1.9 rad/s, cutback 2.2–3.2 rad/s | Measured on surfboards (analogy, upper envelope) |
| Jumps | Small unhooked jumps are close to ballistic | Measured on kiteboards (analogy) |

**What goes wrong, and why.** *Spin-out*: too much side load for the speed. *Catapult*: a gust
exceeds the righting moment while the rider holds on. *Nosedive*: bow-down moment plus a wave
face on a broad reach. *Caught rail*: leading rail down with yaw. *Tail-walk*: gust with weight
aft. Coaching sources agree on the triggers; no source gives a numeric threshold.

## Performance envelope

Independent of the force data above, and therefore usable as tests.

| Condition | Value | Source type |
| --- | --- | --- |
| RS:X men, upwind VMG, 12–15 kn wind | 5.7 ± 0.6 kn, including tacks | GPS, 28 racers ([Sensors 2026](https://www.mdpi.com/1424-8220/26/11/3312)) |
| Same, above 15 kn | 6.6 ± 0.7 kn | same |
| Same, first beam reach, 12–15 kn | 18.6 ± 1.3 kn | same |
| RS:X planing upwind | 11–14 kn board speed; example 58° off the wind | GPS, Gourlay |
| Shortboard, not planing | 4–5 kn | GPS, one sailor |
| Unpumped planing onset, 7.0 m² | about 15.6 kn | one sailor, mass not stated |
| 500 m record | 53.49 kn average | [Guinness](https://www.guinnessworldrecords.com/world-records/fastest-speed-on-a-windsurfer-by-a-man) |

## Sea and wind

Wind sea uses the JONSWAP form with the TMA depth factor taken from its definition,
because the closed form printed in DNV-RP-C205 (2010) does not equal its own
definition. Swell is a separate narrow spectrum: the standard rule for peak
sharpness gives real swell the *broadest* spectrum and destroys sets. Shoaling and
refraction follow linear theory with the phase integrated over depth, since using the
local wavenumber times position is 25–49% wrong. Breaking onset follows Weggel,
decay follows Dally, and the front steepens with Ursell number.

A sum of 32–48 waves is too few: it fails wave-height statistics that about 200
pass. The usual foam rule (surface folding, Jacobian below zero) would draw no whitecaps
at all at physical amplitudes. Gusts use the Frøya over-water spectrum; the common
Kaimal form at sail height has a time scale near 1.5 s and produces flutter, not puffs.

## Errors found in the sources

* **Gourlay & Martellotta, centre of gravity.** Printed 0.35 m ahead of the tail. The paper's
  own masses and positions give 0.45 m, which moves its centre of pressure from
  0.60 to 0.70 m and every planing number derived from it.
* **Same paper, rig righting moment.** 240 N·m uses cos 30°. For 30° of lean it is
  sin 30°, 141 N·m. The implied sail force falls from 450 to about 410 N.
* **Same paper, maximum fin lift.** 1080 N does not follow from its inputs, which give 886 N.
* **Kunoth et al. 2007** (*Speed Windsurfing: Modeling and Numerics*). Its sail force is
  0.82 at zero angle of attack, has no stall and rests on the equal-path-length argument.
  Not used here.
* **Sutherland 1993** velocity prediction has no righting-moment limit; its polar
  needs about 1.3 times the side force the thesis itself says a rider can hold.
* **Coastal Engineering Manual, Eq. II-2-36** prints 0.651 where its worked example uses 0.751.

## Not found

Board-mounted motion data; gybe radius or yaw rate from instruments; measured leeway;
rig swing inertia; sheeting and raking rates; mast-foot or foot loads; jump height on a
windsurf board; the effect of a measured sea state on board speed; frame times of a
comparable WebGL2 ocean on phones. The first is the cheapest to fix: a 100 Hz IMU
and 10 Hz GNSS logger taped to a board for one session would settle most of the
movement table.
