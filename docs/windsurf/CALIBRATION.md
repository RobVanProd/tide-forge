# Calibration sheet

The only numbers that may be used to build or tune the simulator. Validation data is kept
apart in `PROTOCOL.md`, `STUDY.md` and `artifacts/windsurf/study/`. **Whoever writes or
tunes simulation code must not read those three**; if a value is missing here, choose one
from first principles, mark it `DESIGN CHOICE` in the code and report it.

Constants: g 9.81, sea water 1025 kg/m³, kinematic viscosity 1.1e-6, air 1.21 kg/m³.

## Hull

* Planing lift, flat plate: `C_L0 = τ^1.1 (0.012 √λ + 0.0055 λ^2.5 / Cv²)`, lift
  `C_L ½ρV²b²`; τ trim in degrees, λ mean wetted length / beam, `Cv = V/√(g b)`. Valid
  0.6 ≤ Cv ≤ 13, λ ≤ 4, 2° ≤ τ ≤ 15°. Vee: `C_Lβ = C_L0 − 0.0065 β C_L0^0.6`.
  Centre of pressure ahead of the trailing edge `λ b (0.75 − 1/(5.21 (Cv/λ)² + 2.39))`.
  Calibrate the strip model to these over λ 0.8–2.5, τ 2–8°, Cv 1.5–6. The first term is
  dynamic, the second hydrostatic.
* Induced drag of planing lift `W tan τ`; friction `C_f = 0.075/(log10 Re − 2)²` on wetted
  area with mean bottom velocity `V √(1 − 0.012 τ^1.1 √λ /(λ cos τ))`.
* Strip force (2D+t): `f = D/Dt(m_a U_n) + C_Dc ρ b U_n²`, `m_a = k_a (π/2) ρ b²` with b
  the instantaneous wetted **half** beam, `k_a = 1`, `C_Dc = cos β`; `m_a` is frozen once the
  chine is wet. With this form buoyancy carries a factor ½ at planing speed. **Never add
  Savitsky lift on top of strip lift.** The growth term is singular for a flat bottom:
  it needs an effective minimum deadrise or cap, which is a DESIGN CHOICE.
* Finite-thickness rail, roll φ: side force / lift 0.166 at 5° and 0.33 at 15° of roll (trim 6°,
  no yaw). Side of the chine: pressure coefficient 1.0–1.3 at 10–20° yaw, centred at about 65%
  of the chine wetted length. Wetted-length difference between the two edges of a
  rolled plate: `2 cos φ tan φ /(π tan τ)` beams.
* Roll damping while planing (extrapolated to a flat bottom, ±20% at best):
  `c = ρ g b⁴ √(b/g) [0.134 sin|ψ| + 0.0290 Cv + 0.0199 l_m/b]` N·m·s/rad.
* Heave damping at planing speed is of order 1400 N·s/m (b 0.6 m, 8 m/s), so the system is
  stiff for an explicit integrator.
* Sub-planing resistance, whole board with appendages, RS:X hull (2.86 m, mean width 0.77 m),
  90 kg on the water: centreboard at 45°, neutral trim: 47/137/173 N at 2/3/4 m/s (±5 N).
  Centreboard fully down: 8 N at 1 m/s, 49 N at 2 m/s. Wave-resistance hump near
  `V/√(gL) ≈ 0.5`.
* RS:X flat run aft 1.3 m; modern freeride board about 0.94 m.

## Fin

Lift slope 4.4–5.2 /rad for a 0.37 m, 0.030 m² slalom fin (`2πα/(1+2/AR)`), maximum lift
coefficient 0.72 on an RS:X-like planform. Same slalom fin at 10.3 m/s: 294/546/748 N at
2/4/6°. Drag coefficient 0.006–0.008 / 0.012–0.016 / 0.021–0.029 at 2/4/6°. Use one consistent
`C_L(α)`. Surface-piercing foils ventilate with hysteresis when the suction side is
connected to air; below about 15° the flow is bistable and needs a trigger. The trigger
is a DESIGN CHOICE. RS:X fin: 0.063 m², span 0.655 m.

## Sail

* Flexible full-scale 8 m² sail, 8 m/s, low camber, (angle of attack°, C_L): (1.1, .151) (5.1,
  .374) (8.5, .542) (12.0, .730) (16.1, .901). High camber: peak .961 at 20.2°, .904 at 24.2°.
* Rigid quarter-scale model at 0/3/6/9/12/15/18/21/24°: C_L .117 .360 .583 .814 1.034 1.186
  1.216 1.173 1.024; C_D .076 .080 .096 .127 .173 .237 .299 .365 .509.
* After stall: C_L about 1.56 at 30° falling to 1.18 at 45° and 0.75 at 75° in one older test
  of a cambered sail (its peak is higher than the two above); square to the wind C_D about 1.4.
* Head twist grows with wind: C_L at 8 m/s over C_L at 4 m/s at the same angle 0.75–0.92.
* Centre of effort about 41% of mast height; twist lowers it slightly.
* Unsteady attached lift lag (Jones): `1 − 0.165 e^(−0.0455 s) − 0.335 e^(−0.3 s)`, `s = 2Ut/c`.
* Pumping is about 1 Hz with about 0.5 m of boom travel. Any extra force must come from the
  motion of the sail through the air, not from a multiplier.

## Rig and rider

* RS:X: rig 12.5 kg, its centre of mass 2.3 m up the 5.2 m mast; 9.5 m²; mast foot 1.4 m from the
  tail; boom clamp 1.44 m up. Harness line load 380–415 N in one instrumented case.
* Rider 77.5 kg clothed: hips 1.03 m from the feet, body at least 20° above horizontal at full
  hike. Straps: rear 0.3 m from the tail and 0.31 m off the centreline, front 0.45 m off.
* A rig canted to windward also lifts: include the vertical component.
* Other rigs: masts 1.2–1.7 kg, booms 2.4–3.6 kg, complete small wave rig 5–6 kg (weak).
* Rider windage: drag area about 0.6 m² × C_D 1 frontal, 0.42 × 0.95 side-on.

## Boards and sails for kits

| Board | Length × width | Mass | Fin |
| --- | --- | --- | --- |
| Wave 85 L | 2.26 × 0.575 m | 6.05 kg | 0.275–0.315 m |
| Freeride 115 L | 2.41 × 0.69 m | 7.0 kg | 0.40 m |
| Slalom/fast freeride 125 L | 2.44 × 0.74 m | 7.4 kg | 0.42 m |
| RS:X (validation hull) | 2.86 × 0.93 m max (mean 0.77 m) | 19.5 kg with appendages | 0.655 m, 0.063 m² |

## Wind

Mean profile 1/7 power law. Gust spectrum (Frøya), at height z:
`S(f) = 320 (U0/10)² (z/10)^0.45 / (1 + f̃^n)^(5/(3n))`, `f̃ = 172 f (z/10)^(2/3) (U0/10)^−0.75`,
n = 0.468, f above 1/2400 Hz, U0 the 1 h mean at 10 m. Use it as published. Lateral scale of gusts at
sail height was not found: DESIGN CHOICE.

## Waves

* `ω² = g k tanh(k d)`; `c_g = ½ c (1 + 2kd/sinh 2kd)`; Fenton–McKee start plus two Newton steps.
* JONSWAP: `S(ω) = (1 − 0.287 ln γ)(5/16) Hs² ω_p⁴ ω⁻⁵ exp(−1.25 (ω/ω_p)⁻⁴) γ^exp(−½((ω−ω_p)/(σ ω_p))²)`,
  σ 0.07/0.09, γ 3.3. Fetch: `f_p = 3.5 (g/U) x^−0.33`, `Hs = 4 √(1.6e−7 x) U²/g`, `x = gX/U²`.
  Depth factor `φ = tanh²(kd)/(1 + 2kd/sinh 2kd)`; state whether Hs is deep-water or local.
* Spreading (Donelan–Banner): `D = ½ b sech²(bθ)/tanh(bπ)`; `b = 2.61 r^1.3` (r < 0.95), `2.28 r^−1.3`
  (r < 1.6), `10^(0.8393 e^(−0.567 ln r²) − 0.4)` above; r = ω/ω_p.
* Choppy surface: `x = x0 − χ Σ (k_i/k) a coth(kd) sin θ`, mean level corrected by `+χ Σ k a²/2`; fold Jacobian
  `J = (1+∂Dx/∂x)(1+∂Dy/∂y) − (∂Dx/∂y)(∂Dy/∂x)`; keep it positive in the physics surface.
* Shoaling and refraction: `H = H0 Ks Kr`, alongshore wavenumber constant, phase `∫ k_s ds − ωt`.
* Breaking onset (Weggel): `H_b/d_b = b − a H_b/(gT²)`, `a = 43.8 (1 − e^(−19 m))`, `b = 1.56/(1 + e^(−19.5 m))`, m the
  bottom slope (≤ 0.1). After onset (Dally): `d(E c_g)/dx = −(0.15/d)(E c_g − (E c_g)_stable)`, stable height 0.4 d.
* Wave shape (Ruessink, Abreu): `Ur = (3/8) H k/(k d)³`; `B = 0.857/(1 + exp((−0.471 − log10 Ur)/0.297))`;
  `ψ = −90° + 90° tanh(0.815/Ur^0.672)`; `b = √2 B/√(2B² + 9)`, `r = 2b/(b² + 1)`, `φ = −ψ − π/2`, `f = √(1 − r²)`;
  `w(θ) = f [sin θ + r sin φ/(1 + f)]/[1 − r cos(θ + φ)]`. Check the sign: the **front** of the wave
  (shoreward face) must be the steep one.
* Whitecaps: `W% = 3.18e−3 (U − 3.70)³` below 10.2 m/s, `4.82e−4 (U + 1.98)³` above. Decay time of foam 1.4–4.8 s.
  Foam transport: advect, decay, add source where `J` falls below a **positive** threshold.
* Slope variance (Cox–Munk): `σ_u² = 3.16e−3 U`, `σ_c² = 3e−3 + 1.92e−3 U`. Whatever the mesh does not
  resolve belongs in the reflection model.
* Rough-water Fresnel: `F = R + (1−R)(1−cos θ_v)^(5 e^(−2.69 σ_v))/(1 + 22.7 σ_v^1.5)`, R = 0.02.
* Absorption of clear sea water 0.340/0.0565/0.00922 per m at 650/550/450 nm.
* Venues: Maui trade-wind sea Hs 1.6 m, Tp 8.3 s (summer), 2.45 m, 12.5 s (winter); sheltered bay fetch 1–5 km.
