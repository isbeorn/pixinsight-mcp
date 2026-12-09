# Broadband Target Playbooks

Use these target-class recipes alongside [../SKILL.md](../SKILL.md).

## 1. Spiral & Active Galaxies (e.g., M31, M51, M81/M82, M101, NGC 891)

- **Key Challenge:** Extreme dynamic range from a blazing galactic nucleus to whisper-faint tidal streams/outer spiral arms, plus delicate internal dust lanes and optional H-II knots.
- **Gradient Removal:** When `plate_solve` reports `marsCoverage.covered === true`, prefer `flux_calibrate` (`SPFC`) -> `remove_gradient` (`method: "mgc"`, `useMars: true`, `scale: 384`, `mgcEdgeCorrection: true`) on combined linear RGB to eliminate both border ramps and central domes while preserving outer tidal streams. If MARS does not cover the target, fall back to combined-RGB edge-pinned `DBE` (perimeter at `0.006..0.994`, `dbeExcludeCenter: true`).
- **Color & SPCC:** `whiteReference: "Average Spiral Galaxy"` anchors golden-yellow core populations and blue star-forming outer arms accurately.
- **Core Compression:** Use a tight bright-core mask (`lowLimit: 0.38`, `fuzziness: 0.20`, `blurSigma: 18`) with `HDRMT` (`5-6` layers, blended `50-65%` with clone) to resolve dust lanes right into the core without flattening the nucleus.
- **HaLRGB Enhancement:** Continuum-subtract starless `Ha` (`Ha - k * R`, `k ~ 0.30-0.45`) and inject with `combine_channels` (`mode: "hargb"`, `haStrength: 0.35-0.45`) to light up pink-red H-II star-forming knots cleanly.
- **Detail & Denoise:** Moderate `LHE` (`radius: 120`, `contrastLimit: 1.5`, `amount: 0.18`) on galaxy mask; NXT v3 `detail: 0.15`, `denoiseColor: 0.95`, `denoiseIntensityHighFreq: 0.55`, `denoiseIntensityLowFreq: 0.25`.

## 2. Reflection Nebulae, Dark Dust & IFN (e.g., Iris, Pleiades, LDN/LBN Dust, Angel, Polaris IFN)

- **Key Challenge:** Faint dusty clouds and IFN often fill 70-100% of the frame near the noise floor; aggressive gradient tools erase real dust, and stacked sharpening/HDRMT makes soft dust look gritty and "crunchy".
- **Gradient Removal:** **MARS MGC is strongly preferred here** whenever `marsCoverage.covered === true` (`flux_calibrate` -> `remove_gradient(method: "mgc", scale: 512, mgcEdgeCorrection: true)`), because the MARS reference survey prevents subtracting real cosmic dust/IFN. If MARS does not cover the target, avoid small-scale `GC` and use degree-1 `ABE` (`polyDegree: 1`) or sparse manual `DBE` (`dbeSmoothing: 0.90`, explicit `dbeSamples` only on confirmed dust-free patches).
- **Stretching:** Use `ArcsinhStretch` (`factor: 15-20`) early on RGB to protect blue reflection cores (e.g., Iris core, Merope), then slow, multi-pass `GHS` with low `ghsB` (`1.2-2.0`) to lift faint brown/amber dust gently above the noise floor.
- **Anti-Crunch Restraint:** Skip `HDRMT` (except a very gentle `35%` pass if a reflection core like Iris NGC 7023 genuinely blows out) and skip fine-scale `LHE`. Use at most one light broad `LHE` (`radius: 220`, `contrastLimit: 1.35`, `amount: 0.12`).
- **Denoise:** Linear `NXT` (`detail: 0.06-0.08`) before stretching, and 2-iteration NXT v3 finish (`detail: 0.06-0.08`, `denoiseColor: 0.95`, `denoiseIntensityHighFreq: 0.75`, `denoiseIntensityLowFreq: 0.30`, `frequencyScale: 6.0`) for velvety, smooth cosmic dust.

## 3. Star Clusters (Globular & Open, e.g., M13, M45, Double Cluster)

- **Key Challenge:** Stars ARE the subject—heavy star removal, aggressive deconvolution, or harsh stretching clips cores to pure white and destroys true stellar B-V colors (blue stragglers vs. golden giants).
- **Linear Prep:** `BXT` Pass 1 (`correctOnly: true`) -> `plate_solve` -> `SPCC` (`whiteReference: "Average Spiral Galaxy"` or `"G2V Star"`) -> conservative `BXT` Pass 2 (`sharpenStars: 0.20`, `sharpenNonstellar: 0.25`, `adjustStarHalos: 0.0`).
- **Stretching:** Rely primarily on `ArcsinhStretch` (`factor: 25-50`) + gentle `GHS` (`ghsHP: 0.90-0.95`) **without** removing stars (or separate only if stretching faint background dust around an open cluster like M45).
- **Core Resolution (Globulars):** If the globular core is packed tight, apply a very gentle core-masked `HDRMT` (`5` layers, blended `25-35%`) or gentle highlight roll-off on `channel: "rgb"` to separate core stars without dark ringing.
- **Denoise:** Light NXT v3 (`denoiseIntensityHighFreq: 0.40`, `denoiseColor: 0.85`, `detail: 0.20`) so faint cluster members are never treated as noise.

## 4. Comet in a Deep-Sky Field (bright or near the detection limit)

- **Key Challenge:** The comet moves against the stars. A star-aligned stack smears it into a faint trail; a comet-aligned stack trails the stars.
- **Ephemeris and times:** Get the comet position per frame from JPL Horizons (`COMMAND='DES=<id>;CAP;NOFRAG'`, observer `500@399` or, better, your site coordinates). Use UT mid-exposure times; check the camera clock against file names or a log first. Convert RA/Dec to pixel offsets with the plate solution of the star-aligned stack. A geocentric ephemeris can be off by a few arcsec (topocentric parallax); search a small box around it.
- **Bright comets (clear in single frames):** Use PixInsight's `CometAlignment` on the star-registered frames, with operand subtraction of the star-aligned master so star trails do not enter the comet stack. Integrate the stars and the comet separately and combine them (the PixInsight NEOWISE example follows this pattern).
- **Faint comets (not visible in single frames):** Run the same operand subtraction with `run_script`:
  1. For each registered frame, cut a box around the comet shifted by the ephemeris offset (whole pixels are enough when the per-frame motion is small).
  2. `LinearFit` the star-aligned master box to the frame box, subtract it, and add a small constant (for example `+0.1`).
  3. Integrate the residual boxes (`AdditiveWithScaling`, `WinsorizedSigmaClip`, sigma `3/3`). Also integrate the plain shifted boxes for a display stack.
- **Detection gate (do not skip):** Measure aperture photometry at the ephemeris position (radii 4/8/14 px) against at least 200 random apertures, and run a null test with reversed motion (-dx, -dy). Claim a detection only if the comet is >= 5 sigma at the ephemeris, round in the comet-aligned stack, and the null test stays below about 2 sigma.
- **Display:** For a faint comet, either inject the comet-aligned residual into the linear star-aligned image at its position for one reference epoch (cosine taper, before SPFC/SPCC), or show it as an annotation inset from the comet-aligned stack, clearly labelled as such. Keep a comet-free linear clone. State the method and the epoch in the history sidecar.
- **Sources:** https://pixinsight.com/examples/NEOWISE/ , https://www.astronomy.com/observing/how-to-image-faint-comets/ , https://www.astrobin.com/forum/post/157899/ , https://www.astrobin.com/forum/post/54069/
