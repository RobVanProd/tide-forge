# Windsurf simulator: architecture contract

This file is the interface between modules. Change it first, then the code.

## Principles

1. **One sea.** The board, the rider, the spray and the drawn water all use the
   surface defined in `game/sim/sea.js`. The shader evaluates the same formulas
   from the same arrays. Parity is a gate, not an intention.
2. **One board.** Native Tide Forge scenes in `game/assets/scenes/` are the source
   of truth. The drawn mesh and the hydrodynamic station table are both sampled
   from them by `scripts/build_windsurf_assets.py`.
3. **No scripted outcomes.** Planing, spin-out, being overpowered and catapults
   must come out of forces and limits. Code may not contain "if wind > x then
   plane". Player assists are allowed only as control inputs (what a skilled
   rider would do with hands, feet and body), never as forces on the board.
4. **Calibration data and gate data are disjoint.** Builders use `CALIBRATION.md` and do not
   read `PROTOCOL.md`, `STUDY.md` or the study claims.
5. The simulation is pure: no DOM, no clock, no `Math.random`, no allocation in
   the per-substep path where avoidable, deterministic for a given seed and
   input sequence. It runs unchanged in Node.

## Layout

```
game/index.html, style.css         page shell
game/sim/     pure ES modules (Node + browser)
game/render/  WebGL2 only
game/app/     input, HUD, modes, audio, main loop
game/assets/  scenes/*.json (native source), baked/* (generated)
tests/windsurf/*.test.mjs          node --test
scripts/windsurf_gates.mjs         pre-registered gates -> artifacts/windsurf/
```

No bundler and no runtime dependency. ES modules with relative imports.

## Frames and signs

`game/sim/math.js` fixes conventions. World: x east, y north, z up, SI units.
Board: x forward, y to port, z up; the origin is on the hull bottom centreline at
the tail (transom), so stations have x > 0. Quaternion `[w,x,y,z]` maps board to
world. `yaw` is counter-clockwise from +x, `trim` bow-up positive, `heel`
starboard-rail-down positive.

Directions of wind and waves are given as the angle they travel **toward**
(`dirTo`, radians, counter-clockwise from +x). `side` is the side of the board the
sail is on: `+1` = sail to port (wind from starboard, starboard tack), `-1` = sail
to starboard. The rider stands on the opposite side.

## Sea: `game/sim/sea.js` (also `fft.js`, `spectrum.js`, `venue.js`)

Surface = wind sea + swell, over a venue bathymetry.

**Bathymetry** is uniform along a coastline direction and varies with the
cross-shore coordinate `s = x*cos(shoreDir) + y*sin(shoreDir)`, increasing toward
the beach. `venue.depth(x, y)` is still-water depth (negative on land). It may
include a bar or reef shelf in `s`.

**Wind sea.** JONSWAP/TMA with directional spreading, synthesised by inverse FFT
on two periodic tiles with disjoint wavenumber bands, Tessendorf horizontal
displacement. Complex amplitudes are drawn once from the seed. Frames are computed
on a fixed 1/30 s grid and interpolated linearly in time; CPU and GPU interpolate
the same two frames from the same `Float32Array`s. Attenuated in shallow water by
`att(depth)`.

**Swell.** `M <= 16` narrow-band components refracted and shoaled by linear theory:
alongshore wavenumber conserved, cross-shore phase `∫ k_s ds` and amplitude factor
tabulated in `s`. Their complex sum gives a local envelope `A` and phase `psi`.
Unbroken height `H = 2A` maps through a tabulated surf-zone transformation
`H_b(s, H_unbroken)` that integrates the dissipation model shoreward and also yields
a breaking intensity. Wave shape follows the Ursell-number parameterisation. The swell
is an Eulerian height `eta_swell(x, y, t)`, not a displacement.

```
p  = p0 + att(depth(p0)) * D_wind(p0, t)          horizontal, p0 = undisplaced
z  = att(depth(p0)) * h_wind(p0, t) + eta_swell(p, t)
```

```js
const sea = new Sea({ seed, venue, wind: {U10, dirTo, fetch}, swell: {Hs, Tp, dirTo, spreadDeg} | null });
sea.advance(t);                      // makes the frames bracketing t available; t may only grow
sea.sample(x, y, t, out);            // out = { z, n:[3], u:[3], depth, foam, breaking }
sea.elevation(x, y, t);              // z only, cheaper
sea.gpu                              // plain arrays + scalars the renderer uploads
sea.Hs                               // {wind, swell} nominal offshore heights
export class FlatSea { ... }         // same interface, z = 0, for tank tests
```

`n` is the unit surface normal of the surface as drawn; `u` the water velocity at the
surface. The two must satisfy the kinematic condition: a particle moving with `u` stays
on the surface. `z` at fixed `(x, y)` requires inverting the horizontal displacement
(fixed point, at most a few iterations, no folds in the physics surface).

`game/render/seaGlsl.js` exports GLSL source defining
`vec3 seaPosition(vec2 p0, out SeaInfo info)` from those arrays, plus
`uploadSea(gl, program, sea)`. All time-dependent phases are reduced modulo 2π in
float64 on the CPU before upload. Interpolation is `texelFetch` plus explicit lerp in
the shader (hardware filtering has 8-bit weights), and trigonometry of phases uses a
polynomial shared by both sides rather than the driver's `sin`.

## Venues: `game/sim/venue.js`

`venues = { lagoon, bay, reef }`, each `{ id, name, shoreDir, depth(x,y), slope(s), s0Range,
defaultWind, defaultSwell, fetch, spawn:{x,y,twa,side} }`. Lagoon: flat water behind a sand
bar with a short fetch. Bay: open chop. Reef: side-shore wind with a ground swell breaking on
a shelf.

## Wind: `game/sim/wind.js`

```js
const wind = new Wind({ seed, U10, dirTo, gustiness });   // gustiness 1 = published spectrum, 0 = steady
wind.at(x, y, z, t, out);            // out = [u, v, w]
wind.gust(x, y, t);                  // ratio of local to mean 10 m speed
wind.addPulse({ t0, rise, hold, factor }); // uniform gust, for tests and squalls
wind.gpu
```
A frozen random field advected downwind, sampled by the sail and drawn as dark patches from the
same array.

## Hydrodynamic table (from `scripts/build_windsurf_assets.py`)

`game/assets/baked/<id>.json`:
```
{ id, name, length, beam, volume, mass, thickness, flatRun,
  stations: [ { x, halfBeam, y:[K], zb:[K], zt:[K] } ],   // x from 0 (tail) up, y from 0 to halfBeam,
                                                         // bottom and top heights, symmetric about y = 0
  finX, mastX:[aft, fwd], straps:{ front:[x, y, z], rear:[x, y, z] }, deckZ, mesh:{ file, ... } }
```
`game/sim/testHull.js` exports `analyticBoard({length, beam, ...})` producing the same shape
without baked files, for unit tests.

## Force modules

Pure functions of state. Each returns a force and a moment about the board origin in the
**board frame**, and a diagnostics object used by HUD, spray and gates.
`body = { p:[3], q:[4], v:[3], w:[3] }`: `p` world position of the board origin, `v` its world
velocity, `w` the **world** angular velocity.

```js
// hull.js
const hull = makeHull(table, opts);
hullForces(hull, body, sea, t, out)
//  out.F[3], out.M[3]           total water force and moment, buoyancy and friction included, no added-mass inertia
//  out.A                        added-mass 6x6 (row-major Float64Array(36), board frame, about the origin)
//  out.D                        linearised damping 6x6 (positive semidefinite part of -dF/dv), for implicit steps
//  out.info = { wettedLength, wettedArea, draftTail, dynLift, buoyancy, drag, sideForce, xCp, railDown,
//               noseSubmergence, slam, sprayPoints: [{x,y,side,strength}], planing }
// fin.js
const fin = makeFin({ area, span, rakeDeg, x, chord });
finForces(fin, body, sea, t, state, dt, out)     // state = { vent, ... } created by finState()
//  out.F, out.M, out.D, out.info = { alpha, CL, CD, load, vent, submerged }
// sail.js
const sail = makeSail({ area, luff, boom, camber, twistStiffness, mast });
sailForces(sail, rigPose, wind, t, state, dt, out)
//  rigPose = { foot:[3] world, footV:[3], q:[4] rig->world, w:[3] world angular velocity }
//  rig frame: z up the mast, x from mast to clew (aft along the boom), y = z × x
//  out.F, out.M world frame, M about the mast foot; out.CE world; out.info = { aoa, CL, CD, luffing, aws, awa,
//  twist, side, power, camber }
```

## Craft: `game/sim/craft.js`, `rider.js`, `kits.js`

Three coupled bodies at a fixed substep (1/240 s, internal subdivision allowed):

* **Board**, rigid, 6 degrees of freedom, with added mass while wetted.
* **Rig**, attached at the mast foot by a universal joint that carries force and **no moment**.
  The mast direction (2 degrees of freedom) is dynamic, driven by sail force, weight, the
  acceleration of the foot and the pull at the boom. Sheeting about the mast is a rate and force
  limited actuator.
* **Rider**, a point mass at the hips on two legs (compliant, unilateral except for a
  limited strap pull, limited friction, limited heel/toe moment). Pulls on the boom along the line from
  body to boom (tension only, limited by what body weight and lean can balance).

Every rig moment is therefore supplied by the rider's tension, its reaction loads the feet, and the
largest sail force that can be held follows from body weight and lean. If demand exceeds
capacity the rig goes to leeward and forward and takes the rider with it. Falls end
in the water; the restart is a waterstart or uphaul sequence that is a labelled game rule.

```js
const kit = makeKit({ board: tableJson, fin: 0.40 | {area, span}, sail: 7.0, rider: 80 });
const craft = new Craft({ kit, sea, wind, x, y, heading, side, speed });
craft.step(controls, dt);            // advances craft.t by dt with internal substeps
craft.pose   = { board:{p,q}, rig:{q, foot:[3]}, sail:{side, camber, twist, luffing, sheet},
                 rider:{ hip:[3], feet:[[3],[3]], hands:[[3],[3]], side, state, lean } }
craft.info   = { t, state, speed, course, heading, leeway, twa, tws, awa, aws, vmg, trim, heel,
                 planing, airborne, airtime, wettedLength, dynLiftFraction, finAlpha, finVent, finLoad,
                 aoa, CL, sheetAngle, boomTension, holdFraction, feetLoad, mastRake, mastLean,
                 crash: null | 'catapult' | 'windward' | 'leeward' | 'nosedive' | 'spinout-fall',
                 forces: [{ name, at:[3], F:[3] }] }     // world frame, for the overlay
```
`state` is `sailing | gybing | tacking | airborne | fallen | waterstart`. `holdFraction` is the pull demanded
over the pull available. `speed` in m/s, angles in radians, `twa` in 0..π.

`controls = { sheet: 0..1, rake: -1..1, edge: -1..1, weight: -1..1, crouch: 0..1, pump: 0..1,
hook: bool, flip: bool, pop: bool }` are intentions of the rider, rate and force limited.
`sheet` 1 is fully sheeted in. `edge > 0` loads the port rail, `rake > 0` moves the rig aft,
`weight > 0` moves the body forward. They are not tack relative.

Heading for a true wind angle: `heading = wind.dirTo + π + side*twa`.

## Pilot: `game/sim/pilot.js`

```js
const pilot = new Pilot({ skill });
pilot.update(craft, wind, command, dt, controls);   // writes controls
command = { steer: -1..1 (positive = turn to port), twa: rad | null, side: ±1 | null, power: 0..1,
            weight: -1..1, gybe, tack, pump, jump: bool, override: Partial<controls> | null }
```
Uses only quantities a rider can sense: apparent wind at the boom, board attitude and rates,
speed, course, pull in the arms. With `twa` set it holds that course; with `steer` it follows
the player. The same pilot sails the gates. Assist levels change the pilot, never the physics.

## World: `game/sim/world.js`

`new World({ seed, venue, U10, windDirTo, gustiness, swell, kit, twa, side, x, y })` wires sea, wind,
craft and pilot; `world.step(command)` advances exactly 1/60 s. The same class runs in the page, in Node
tests and in the gates.

## Rendering

`render/gl.js` holds the WebGL2 helpers and `render/lighting.js` the shared light and shadow
functions. Camera-relative coordinates throughout. HDR forward pass, tone mapped once.

```js
// render/renderer.js
const r = await Renderer.create(canvas, { quality: 'low'|'medium'|'high', base: './' });
r.setWorld(world);                   // new sea, venue, time of day
r.add(view);                         // see below
r.setQuality(q); r.resize(cssW, cssH, dpr);
r.render(camera, dt);                // camera = { pos:[3], target:[3], up:[3], fov (rad, vertical) }
r.stats                              // { ms, width, height, ... }
```

`frame` passed to views: `{ gl, view, proj, viewProj, invViewProj, camPos:[3], time, dt, width, height,
light:{ sunDir, sunColor, skyColor, horizonColor, waterColor, exposure }, shadow:{ mat }, shadowTexture,
opaqueColor, opaqueDepth, quality, world }`. `view` holds rotation only; subtract `camPos` from world
positions in float64 before upload.

A view (craft, spray, buoys, overlay) is
`{ update(world, dt), drawShadow(frame, shadowViewProj), drawOpaque(frame), drawTransparent(frame) }`, each
optional. Order: shadow, sky, shore, opaque views, copy, ocean (sees opaque colour and depth),
transparent views, post. The ocean reads `world.craft` for the wake and hull interaction.

`craftView.js` exports `createCraftView(gl, base) -> Promise<view>` (`view.setKit(kit)`), `spray.js`
exports `createSpray(gl) -> view`, `markers.js` exports `createMarkers(gl) -> view` with
`setBuoys([{x, y, color, active}])` and `setGhost(track|null)`, `forceArrows.js` exports
`createForceArrows(gl) -> view` drawing `craft.info.forces` when `enabled`.
`foam.js` keeps a world-space foam field around the camera that is updated from the drawn sea.

Quality tiers change resolution, grid density and effect counts, never the simulation.

## App: `game/app/`

`main.js` (loop, fixed 1/60 s world steps with an accumulator), `input.js` (keyboard, gamepad, touch →
`command`), `camera.js`, `hud.js`, `modes.js` (free sail, speed run, slalom, wave session, first lesson),
`audio.js` (procedural Web Audio), `store.js` (settings, bests, in try/catch).
