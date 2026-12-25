# Board, rig and rider

Code: `game/sim/craft.js` (mechanics, falls, restart, practice), `game/sim/rider.js` (body and
reflexes), `game/sim/pilot.js` (course, sail and trim decisions), `game/sim/world.js` (60 Hz
wrapper). Tests: `tests/windsurf/craft.test.mjs`, `tests/windsurf/pilot.test.mjs`. "The sheet" is
`CALIBRATION.md`. All gains, times and angles of the rider and the pilot are DESIGN CHOICES:
there is no source for what a sailor's reflexes are. They were searched on this model for the
longest runs without a fall and are therefore skill, not evidence.

## Mechanics

Twelve unknowns in world axes: velocity and rotation of the board (origin at the tail), rotation of
the rig about the mast foot, velocity of the rider's centre of mass. One symmetric 12 x 12 matrix
holds the board, the added mass of the water, the rig as a rigid pendulum on a joint without moment,
the air that moves with the sail and the rider. The force in the mast foot is part of that solution
and is never lagged. Each substep of 1/240 s solves

    (M + dt D) du = dt (F + sum_e f_e J_e)

`D` is the damping of hull, fin and rig in the water, taken at the end of the step. Then positions
follow from the new velocities. When a hull enters the water, a substep is cut in four.

Seven forces act between the three bodies. Each is one number `f` along a direction `J` in the space
of the unknowns, so its reaction and the moments cancel exactly (test 1).

| Element | Acts between | Limits (80 kg, scaled with mass^2/3) |
|---|---|---|
| front, rear leg | foot and hips, along the leg | push 1900 N; pull only in a strap, 260 N; straight at 1.03 m |
| ankle | body and deck, across | pressure stays within 0.10 m of the foot (0.18 m with feet apart), 80 N m more in the straps |
| line | hips and boom | rope: tension only, 9000 N/m, 500 N s/m |
| arms | shoulder and boom | pull 420 N, push 160 N; above a quarter of that they tire in about 40 s |
| hand | fore and aft along the boom | 300 N, shared with the arms |
| sheet | couple of front and back hand | 130 N m |

The solver takes a force beyond its limit, holds it there and solves again (six passes at most). The
pull he can hold follows from weight, lean and these limits. There is no table of it. No yaw moment
is ever added: turning comes from where sail, fin and hull forces act.

## Reflexes

A plan moves slowly: where the hips, the feet, the mast and the rail should be. The forces are

    f = f_learned - K (deviation from the plan, 21 numbers)

`f_learned` follows the forces that really acted with a lag of `learn`. It acts as the integral part
and carries the steady load. `K` comes from a linear quadratic regulator on this very model, linearised
by finite differences about steady sailing with the kit at hand (`practise`). Four sets are blended:
planing in the straps, standing, standing on the harness line, and almost no wind. A set is taken at the
wind, speed and trim in `DRILL`; if the board has no balance there, in less wind. `WORTH` says which
deviation counts as much as a force of `EFFORT`. This happens once per kit when a `Craft` is made.

Around it, slow loops:

- **Out and in.** He goes further out when the sail stands at less than the wanted angle of attack, for
  to be held further out needs more pull. Too far out for the wind, he comes in.
- **Sheet by hand.** Standing, he closes a sail that has gone slack; in the straps he opens one that has
  stalled.
- **Feet.** Standing, he steps to where the pressure is, under his falling weight, and up a heeling deck.
  Leaving the straps he unhooks at once and steps to where statics can carry the drive.
- **Straps.** On the way in, the place of the hips between the feet is found from statics with the present sail force.
- **Harness.** He hooks in when he planes. Hooking in or out, the holding forces are computed anew from statics (`guess`).

## Pilot

He senses apparent wind, heading, course, speed, attitude, pull and the angle of the fin. Course error
moves a held heading; heading error gives mast rake, and turn rate gives rake and rail. The sail aims at
the least angle of attack with 92% of the best drive (`trimTable`, computed on the sail model), less when
`holdFraction` nears one or the fin nears its stall. Below the hump and with a loaded fin he bears away.
Courses are limited to 38-140 degrees from the wind; through the wind is work for a manoeuvre.

## Falls and restart

A fall is read off the bodies: rig out of reach or on the water, hips in the water, off the feet, or board
over, for 0.08 s. The name tells what came before: `nosedive`, `spinout-fall`, `windward`, `catapult`,
`leeward`. Then the rider goes limp for 2.2 s while the mechanics run on. After that comes a **game rule**:
a waterstart played as a movement of 2.6 s to a balanced pose at 100 degrees to the wind. It starts at
2 m/s, or at 7 m/s on a board that cannot float its rider.

## Forces on a steady planing reach

Freeride 115, 6.0 m2, 36 cm fin, 80 kg, 10 m/s at 10 m height, 95 degrees to the wind, flat water. Mean
of 8 s. Level frame; moments about the mast foot. Roll is positive to windward, yaw toward the wind.

| Outer force | ahead N | to windward N | up N | roll N m | pitch N m | yaw N m |
|---|---|---|---|---|---|---|
| sail | 144 | -260 | 126 | 411 | 370 | 293 |
| hull | -116 | 5 | 811 | -4 | 472 | -4 |
| fin | 2 | 280 | 0 | 100 | -1 | -314 |
| weight of board | 0 | 0 | -73 | 0 | -9 | 0 |
| weight of rig | 0 | 0 | -79 | -3 | -92 | 0 |
| weight of rider | 0 | 0 | -785 | -518 | -721 | 0 |
| wind on rider | -27 | -21 | 0 | 16 | -20 | 37 |
| **sum** | **4** | **4** | **0** | **2** | **-2** | **12** |

(The sign of the roll column is that of the script: sail and fin against the rider's weight.) The rest of
the yaw sum is wind on the board, which is not listed. Speed 8.7 m/s, trim 3.3 degrees, heel 0, leeway and
fin 2.8 degrees, angle of attack 12.7 degrees. Inside: harness line 400 N (the sheet has 380-415 N in one
measured case), arms 8 N, hands 31 N, front foot 150 N, rear foot 494 N. The body leans 31 degrees, hips
0.66 m to windward of the centreline. By hand: 260 N at the sail's height over the mast foot plus the fin
below it must equal 785 N times 0.66 m = 518 N m. The model gives 411 + 100 + 16 - 3 - 4 = 520 N m.

## Speed on flat water

Steady wind, 95 degrees asked, 40 s. "From 7.5" starts on the plane, "from 2.5" at a walk.

| m/s at 10 m | 7 | 8 | 9 | 10 | 11 | 12 | 14 |
|---|---|---|---|---|---|---|---|
| Freeride 6.0, from 2.5 | 2.6 | 2.9 | 3.2 | 3.6 | 7.9 (planes at 25 s) | 10.2 (15 s) | 9.9 (9 s) |
| Freeride 6.0, from 7.5 | falls | 2.8 | 3.6 | 8.7 | 9.8 | 10.3 | 11.3 |
| Freeride 7.0, from 2.5 | 2.8 | 3.1 | 3.4 | 7.6 (25 s) | 9.8 (15 s) | 10.2 (10 s) | falls |
| Freeride 7.0, from 7.5 | 2.8 | 3.0 | 8.1 | 9.3 | 9.8 | 10.1 | falls |
| Slalom 7.8, from 2.5 | 2.9 | 3.2 | 3.1 | 8.9 (19 s) | 10.2 (13 s) | falls | falls |
| Slalom 7.8, from 7.5 | 2.8 | 6.6 | 8.8 | 9.7 | 10.0 | 10.3 | falls |
| Wave 4.7, from 7.5 | falls | 2.5 | 2.7 | 2.9 | falls | 6.3 | 11.5 |
| RS:X 9.5, from 2.5 | 3.0 | 3.2 | 2.5 | 7.6 (25 s) | falls | falls | falls |
| RS:X 9.5, from 7.5 | 2.9 | 6.8 | 7.9 | 8.4 | 8.7 | 9.5 | falls |

Planing begins late: 11 m/s (21 kn) for 80 kg on 115 litres with 6.0 m2. The sheet has no number for this. Once
planing, he keeps it down to about 10 m/s with 6.0 m2 and 8 m/s with 7.8 m2.

Courses (flat, from 25 s to 40 s): 110 and 130 degrees are held within 4 degrees. On the plane at 10-12 m/s the
closest courses reached are 75-83 degrees, whatever higher course is asked, because he bears away below 8.5 m/s
rather than lose the plane. At 6-8 m/s he reaches 86-92 degrees at best. Asking 55-65 degrees can end in a fall
(8 and 12 m/s). **He does not make ground to windward on the plane.**

## How often he falls

Runs of 60 s with restarts, gusts on, five seeds (301-305) that were not used for tuning. Column "201-205": five more. Falls per minute of
sailing. Rider 80 kg.

| Venue, wind m/s | Kit | Start | Course | Falls per minute | Falls in each run | Planing | 201-205 |
|---|---|---|---|---|---|---|---|
| bay 6.2 | freeride 7.0 | 2.5 m/s | 95 | 8.0 | 6 6 6 3 4 | 1% | 7.5 |
| bay 8.2 | freeride 6.0 | 2.5 | 95 | 4.0 | 4 3 2 2 4 | 2% | 3.9 |
| bay 9.3 | freeride 6.0 | 2.5 | 95 | 7.5 | 4 7 4 2 7 | 5% | 6.3 |
| bay 10.3 | freeride 6.0 | 2.5 | 95 | 9.9 | 6 8 8 6 0 | 34% | 9.8 |
| bay 11.3 | freeride 6.0 | 7.5 | 100 | 0 | 0 0 0 0 0 | 94% | 0 |
| bay 12.9 | freeride 5.3 | 7.5 | 100 | 1.8 | 0 0 0 0 8 | 92% | 3.0 |
| bay 5 | RS:X 9.5 | 2.5 | 100 | 1.8 | 2 1 1 3 1 | 1% | 1.6 |
| bay 7 | RS:X 9.5 | 2.5 | 100 | 1.3 | 1 2 2 0 1 | 4% | 1.8 |
| bay 9.5 | slalom 7.8 | 7.5 | 105 | 0 | 0 0 0 0 0 | 93% | 0 |
| bay 12 | slalom 7.0 | 7.5 | 105 | 0.2 | 0 0 0 0 1 | 92% | 1.1 |
| lagoon 9.3 | freeride 6.0 | 2.5 | 95 | 0.6 | 1 1 0 1 0 | 4% | 0.6 |
| lagoon 11.3 | freeride 6.0 | 7.5 | 100 | 0 | 0 0 0 0 0 | 100% | 0 |
| lagoon 12 | wave 4.7 | 7.5 | 120 | 0.6 | 1 0 1 1 0 | 88% | 2.2 |
| reef 11 | wave 5.3 | 7.5 | 95 | 4.9 | 3 2 5 3 4 | 89% | 4.3 |
| reef 13 | wave 4.7 | 7.5 | 100 | 3.1 | 2 0 2 5 3 | 91% | 3.9 |
| reef 15 | wave 4.0 | 7.5 | 100 | 7.0 | 6 3 4 4 4 | 90% | 2.5 |

**Standing on a small board in chop is the weak spot.** At 9.3 m/s in the bay (Hs 0.32 m, slopes of 7.5 degrees rms)
with 6.0 m2:

| Changed | Falls per minute |
|---|---|
| nothing | 7.5 |
| no gusts | 5.1 |
| flat water, with gusts | 0.6 |
| 44 cm fin | 5.3 |
| 5.3 m2 | 5.2 |
| 7.0 m2, 40 cm fin | 21 |
| started on the plane | 4.3 |

The chop is the driver: flat water with the same gusts takes away nine tenths of the falls. One change at a time on five seeds;
runs of one setting differ by a factor of three, so 7.5 against 5 is not a proven difference.

What the last second before a fall looks like, all falls of ten seeds (201-205, 301-305):

| | bay 9.3, freeride 6.0 | bay 10.3, freeride 6.0 | reef 11, wave 5.3 | reef 15, wave 4.0 |
|---|---|---|---|---|
| falls | 40 | 41 | 29 | 36 |
| ankle at its limit for more than 30% of the time | 17 | 20 | 1 | 9 |
| ankle never at its limit | 3 | 7 | 13 | 7 |
| rolled more than 15 degrees to leeward / windward | 21 / 8 | 20 / 12 | 1 / 7 | 3 / 11 |
| fin ventilated for more than 30% of the time | 32 | 20 | 9 | 17 |
| lost more than 1 m/s in 3 s | 4 | 4 | 23 | 26 |
| trim above 15 degrees | 19 | 23 | 23 | 20 |

*Standing in chop* there is no single cause. The fin is ventilated in half to four fifths of the falls: at 2-3 m/s it cannot carry
the side force. In about half the ankle is also at its limit, so he does run out of strength across the board there; whether that
starts the fall or only follows from a roll already under way was not separated. In the other half he has authority left. Not tested,
but missing from the model: he does not see the wave that is about to lift one rail (reflexes and plan refer to the horizon and to
forces already felt), he does not choose when to push over the hump, and he does not unload a ventilated fin. The gains are linear
and taken on flat water. A fall in the bay starts a series, since every restart begins at a walk (12.9 m/s, one run: 8 falls).

*On the reef* (Hs 1.5 m at 11 m/s) he mostly loses speed first (medians 6.4 to 4.3 and 7.5 to 4.9 m/s in 3 s) with the bow high, and
strength across the board is rarely the limit. In the two traces read in full this was a climb up a wave face.

## What the tests show

- Internal forces do no work and no turning in a rigid motion of the whole (random poses).
- Free fall in vacuum, reflexes active: momentum and angular momentum are kept; the error shrinks with the step.
- Free fall and still water with limp limbs: the energy never rises. In water it is measured with the work that the
  hull's buoyancy returns when a load leaves it (bound 45 J).
- No wind: he stands, the board is level and stays in place. Port and starboard mirror to 1e-6. Same seed, same bits.
- Halved steps lead to one answer. A steady reach is steady with zero sum of outer forces. A nudge of 0.15 rad/s dies out on
  the plane, at a walk and without wind.
- Random hands on three boards and seas: all numbers stay finite and bounded.
- With the clew let go the sail is empty after 1 s and has swung out after 2 s, with him still standing (6 and 9 m/s).
- Pilot: courses within 3 degrees on four kits; turning rate follows the command; equal speed on both tacks; too much sail
  sheeted hard throws him, easing avoids it; he gets going after a fall; 45 s in the lagoon's gusts without a fall.

## Limits

- Rates above. Weak: small boards at a walk in chop, the reef, courses above 80 degrees.
- The wave board carries 87 kg in all. Under 80 kg of rider it has no standing balance: its standing gains are taken at the nearest
  pose found (1.7 m/s2 left over), and it must plane to stay up. The sets for standing on the line did not settle either for the wave
  board (0.6 left over) and the RS:X (1.3).
- Large sails above their range fall within seconds (7.0 m2 at 14 m/s, 7.8 m2 from a walk at 12 m/s).
- The rider is a point mass. Upper body and arms have no inertia, so quick shifts of the torso are not in the model.
- In the air the reflexes are halved: without added mass the board turns too easily for gains made on water at 240 Hz.
- First use of a kit costs 0.2-0.8 s for the gains.
- A fallen rider bobs 0.5-1 m down before he comes up: only 8% of his weight is free buoyancy.
- Not checked: jumps, pumping as a help onto the plane, nose dives in isolation, port tack beyond the mirror tests.

## For the turns (gybe, tack)

- `rider.manoeuvre` is free to use and is reset by `reset`. States `gybing` and `tacking` are not set here.
- `controls.flip = true` lets the clew go: the hands walk to the mast at 0.5 m/s, no couple, no hold on the sheet angle. Faster
  hands threw him at 9 m/s, because the holding forces still belonged to the loaded sail. Set it false and the sail is caught as it
  stands. Tried standing only, not in the straps or on the line.
- `craft.rider.changeSide(craft)` moves the body to the other side of the boom without a jump in position or
  momentum (test 12). Feet, plan and holding forces are set anew in the next substep.
- Gains are mirrored with `side`. They hold for sailing with the rig beside the body, not for a rig that
  swings over the bow; a turn needs a plan of its own for hips and feet.
- `controls.stance` 1 asks for the straps, 0 for standing, `trim` is the wanted angle of attack (null: raw
  `sheet` is held), `off` and `turn` are heading error and turn rate wanted.
