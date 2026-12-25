# Decisions taken while working alone

Every entry can be undone. Format: what was chosen, why, how to reverse it. Registered gates,
bands and predictions in [PROTOCOL.md](PROTOCOL.md) are not touched by anything here.

## Before the first gate run (25 December 2026)

**1. The gate harness may be smoke-tested, but only blind.** `--blind` prints whether a gate
could be evaluated and which values are not finite, never a value and never pass or fail. A
harness that crashes in the one run that counts would waste it; a harness tested in the open
would spoil it. Reverse: ignore the option.

**2. Harness defects fixed before any value was seen:**

* N5 read the board's angular rate from a field that does not exist and fell back to zero.
  It could never have failed on angular rate. It now reads the real one and breaks if it is gone.
* The towing tank called the hull without its working storage (crash) and integrated heave
  and pitch with a guessed mass factor and damping. It now solves with the hull's own added mass
  and damping. The steady state it is judged on does not depend on this; whether it settles does,
  so runs that are still moving are counted and reported.
* N1 and N2 captured nothing: WebGL 2 forbids indexed draws during transform feedback, the error was
  not checked, and every venue came back empty. The blind run showed it as "not finite". The capture
  now takes the grid points and rebuilds the triangles from the mesh's own index list, and stops
  with an error when it is empty. A control (the sea 0.1 s later) shows that it can see a difference.
* N3 reads energy from `craft.momenta()`. The definition is the one registered: kinetic plus
  potential energy of board, rig and rider. Water energy is not in it.
* N7 measures the closed hull solid. The grip pads are drawn as open shells, which enclose no
  volume, and nominal litres are those of the hull. While wiring this I saw the baked part volumes
  of one board (freeride: hull 115.55 L, pads 3.03 L, straps 1.08 L), so **N7 is not blind** for
  that board.

**3. N1 is judged on what the ocean shader really puts out, at every vertex, near and far.**
The builder's own parity test compares the shared wave function only. The drawn sea also lifts
broken water and fades short waves with distance, and the registered text says "height drawn by
the shader at mesh vertices ... surf zone included". The strict reading may well fail for a
distance fade that nobody can see; then it is recorded as a failure, with the numbers by
distance beside it. Reverse: judge the reported near ring, as a new gate, not as N1.

**4. W7 has little value as a prediction.** The whitecap law was in the builder's calibration
data and the read-back is his own function. It tests the drawing.

**5. Agents that build do not see results of gates,** as registered. I have now read the code
and the protocol together, so changes I make myself are never "blind" again and burn every gate
they can affect.

**6. The baked game meshes (4.8 MB) are in git.** AGENTS.md keeps large temporary meshes out.
These are not temporary: the page loads them, and baking them takes several minutes and Python.
They come from the native scenes in `game/assets/scenes` and `scripts/build_windsurf_assets.py
--check` compares the two. Reverse: delete `game/assets/baked` and run the bake before playing.

**7. Work is committed before it is finished,** because this machine can be taken away at any time.
Commits that hold unfinished physics say so. The first gate run is made on a later, named commit.

**8. The bake fixes one BLAS kernel, and all 20 assets were baked again.** CI passed and failed on the
same commit, because its machines round matrix products differently and the mesh simplifier then
collapses other edges. The byte test stays as strict as it was. The new files have the same station
tables, volumes, masses, part volumes and dimensions, digit for digit; only the drawn triangles differ
(board surfaces by at most 7 mm, an upper bound that includes 4 mm of sampling distance). No gate
input changed. Limit: same bytes on x86-64 with AVX2 only. Reverse: take the older files from `c7b64cf`.

**9. Review findings are fixed before the first gate run, by agents who have not seen the gates.**
Four reviewers tried to break the finished parts and a second set tried to refute them: 23 findings,
all confirmed. The heaviest is in the force model. The baked boards take their transom from the last
8 mm of a rounded tail, so the RS:X has 21.6 N of drag at 2 m/s where the calibration sheet has 47 N;
the tank test missed it because it used the analytic test hull. The refit uses calibration points
only. No gate value was known to anyone when this was decided, so no gate is burned by it. The reflexes
of the rider were tuned on the old hull and are checked again on the new one. Reverse: `git revert`.

**10. The rider's reflexes are tuned again on the corrected hull.** The baked RS:X now gives 7.2 / 47.0 /
136.9 / 173.0 N at 1 / 2 / 3 / 4 m/s against 8 / 47 / 137 / 173 on the calibration sheet. Three constants
were fitted to these points, so this is a fit and proves nothing about other speeds. With the more
honest drag the old reflexes fail more: 35 falls instead of 8 in six runs of 40 s (freeride, 6.0 m2,
18 kn, bay). The hull stays corrected and the reflexes have to cope; going back to too little drag
because it sails more easily would be the wrong way round.

**11. The game gets a balance help that is not physics.** Even after tuning the rider falls far too often to be
fun: in 18 runs of one minute (three venues, 14 to 26 kn, the kit the page suggests, seeds 911 and 912)
he fell 58 times. `aid` in `game/sim/craft.js` adds capped forces from nowhere that push board, rig and hips
toward the rider's own plan. With it the same runs give 29 falls. It is on for players, named "Balance
help" on the setup page, and can be switched off. It is **off** by default in the simulation, so tests and
gates never sail with it; with `aid` 0 the runs are identical to those before it existed (position
hashes of two runs compared). Reverse: remove `help()` and `AID`.

**12. The thrown lip on the reef wave is a look, not a result.** The swell (2 m, 11.5 s) meets a bottom that
rises about 1 in 37 where it breaks. That gives an Iribarren number of 0.027 / sqrt(2 / 206) = 0.27, and
below about 0.5 the textbook wave spills: white water runs down the front and hardly any lip is thrown.
The drawn sheet (`game/render/breakers.js`, `surf.js`) starts where the wave model says that breaking begins, but its
throw is chosen by eye and the board does not feel it: physics still sees the smooth height field. Kept
because it reads as a reef wave. The honest alternative is a steeper reef edge (1 in 20 or more would
plunge), which changes the sea itself and would need the surf-zone checks again. Reverse: do not add
`surf.js` to the renderer.

**13. The gates run on the merged build before anything is improved further.** The agents who built straight-line
sailing and the turns have not seen the gates, but their reports (25 December, 12:47 UTC) hold numbers close
to what some gates measure, and I, who know the gates, have now read them:

- P6: over the hump unaided needs about 9.8 to 10 m/s with 6.0 m2 and 9.3 to 9.4 with 7.0 by the forces alone; the
  sailor manages 10.5 and 10.
- M10: pumping makes the board slower at three of four winds tried.
- M4, M5, M6: the carve gybe on the plane fell in every try (6 of 6) and is switched off.

From here I cannot ask for a change to hull, pumping or gybe without it being informed by that. So these
gates count as burned for every later build, whatever the first run says, and the first run is made on the
merged build as it is. P7 and P8 use the same onset and are treated the same way. Reverse: none needed.
