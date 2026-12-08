# Narrowband Target Playbooks

Use these target-class adjustments alongside the core workflow in [../SKILL.md](../SKILL.md).

## 1. Planetary Nebulae (e.g., Helix NGC 7293, Dumbbell M27, Owl M97)

- **Key Challenge:** Extreme dynamic range between a bright central OIII eye/ring and a very faint outer Ha/OIII halo, plus delicate radial cometary knots.
- **Pre-Processing:**
  - Often shot at lower altitude (e.g., Helix from northern latitudes): `useLocalNormalization: true` (`localNormalizationScale: 1024`) is mandatory to remove session-long sky gradient drift.
  - `2x Drizzle -> BXT -> 1.0x IntegerResample` is high value for resolving fine radial cometary knots.
- **Linear Prep:**
  - `GradientCorrection`: `scale: 5`, `smoothness: 0.4` works cleanly because the nebula occupies the center with ample background sky around it.
  - `BXT` Pass 2: `sharpenNonstellar: 0.45`, `sharpenStars: 0.25`, `adjustStarHalos: -0.15`.
- **Stretching & Palette:**
  - Use **Foraxx SHO** (or Classic SHO with gentle `SCNR 0.70`) so the OIII teal/cyan inner eye contrasts cleanly against copper/gold Ha+SII outer rings.
  - Stretch starless channels with 2-3 iterative GHS passes using `ghsHP: 0.80-0.90` on OIII so the bright ring never clips while faint outer arcs emerge.
- **Detail & Denoise:**
  - Masked `HDRMT` (`6` layers, blended `40-60%` if strong) reveals radial knots inside the bright ring.
  - Two-scale `LHE` (`radius: 144` @ `0.25`, then `radius: 28` @ `0.20`).
  - NXT v3: `denoiseColorLowFreq: 0.85`, `denoiseIntensityLowFreq: 0.25` to keep faint outer halo rings smooth and unbroken.

## 2. Bright Emission Nebulae & Ionization Fronts (e.g., Rosette, Soul, Lagoon, Orion, Pillars)

- **Key Challenge:** Nebulosity often spans 70-100% of the frame, making gradient removal prone to subtracting real signal, and Ha can overpower SII and OIII by 5-10x.
- **Pre-Processing:**
  - `useLocalNormalization: true` with larger scale (`1024-2048`) to preserve large dust clouds.
- **Linear Prep:**
  - `GradientCorrection`: increase `scale` to `7-8` and `smoothness: 0.5`, or inspect `discardModel: false` to ensure true nebula is not inside the subtracted model.
  - Consider `linear_fit` (fitting `Ha` and `SII` to `OIII`, or matching stretched medians carefully) before Classic SHO combination.
- **Stretching & Palette:**
  - Both Classic SHO (with `SCNR 0.75-0.85` + `color_saturation`) and Foraxx SHO excel.
  - `synthetic_luminance` (`haWeight: 0.75`, `oWeight: 0.15`, `sWeight: 0.10`) preserves razor-sharp Ha dust pillars.
- **Detail & Denoise:**
  - Masked `HDRMT` (`6-7` layers) on bright ionized cores (e.g., Lagoon hourglass, Cygnus Wall).
  - `LHE` at `radius: 160` (`amount: 0.25`) + `radius: 40` (`amount: 0.20`).

## 3. Faint Supernova Remnants & Tidal Shells (e.g., Veil, Spaghetti Sh2-240, Squid Ou4)

- **Key Challenge:** Extremely faint, filamentary OIII and Ha strands near the noise floor embedded in dense Milky Way star fields.
- **Pre-Processing:**
  - Keep `2x Drizzle -> BXT -> 1.0x IntegerResample` for crisp filaments and cleaner `StarNet2` removal in dense star fields.
  - Be less aggressive on subframe rejection (keep ~85-90% of frames to maximize total SNR).
- **Linear Prep:**
  - Moderate `BXT` Pass 2 (`sharpenNonstellar: 0.35`, `sharpenStars: 0.30`) to avoid sharpening background noise into worms.
  - Slightly stronger gentle linear `run_nxt` (`denoise: 0.35`, `detail: 0.15`) before `StarNet2`.
- **Stretching & Palette:**
  - Usually **HOO** (or Foraxx SHO when SII is strong).
  - Use 3 gentle GHS passes with lower `ghsB` (`2.0-3.5`) so faint filaments separate smoothly from the background without harsh contrast edges.
- **Detail & Denoise:**
  - Skip `HDRMT` unless a bright filament clips; rely on masked fine-scale `LHE` (`radius: 36`, `amount: 0.20`).
  - Keep `blend_stars` `strength` moderate (`0.70-0.85`) so dense Milky Way stars do not bury faint nebulosity.
