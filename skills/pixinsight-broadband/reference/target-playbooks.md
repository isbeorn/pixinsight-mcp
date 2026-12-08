# Broadband Target Playbooks

Use these target-class recipes alongside [../SKILL.md](../SKILL.md).

## 1. Spiral & Active Galaxies (e.g., M31, M51, M81/M82, M101, NGC 891)

- **Key Challenge:** Extreme dynamic range from a blazing galactic nucleus to whisper-faint tidal streams/outer spiral arms, plus delicate internal dust lanes and optional H-II knots.
- **Gradient Removal:** `GradientCorrection` (`scale: 5`, `smoothness: 0.4`) works cleanly on isolated galaxies; follow after `StarNet2` with smooth starless `DBE` (`dbeSmoothing: 0.85`, `dbeExcludeCenter: true`) if corners still show residual tilt.
- **Color & SPCC:** `whiteReference: "Average Spiral Galaxy"` anchors golden-yellow core populations and blue star-forming outer arms accurately.
- **Core Compression:** Use a tight bright-core mask (`lowLimit: 0.38`, `fuzziness: 0.20`, `blurSigma: 18`) with `HDRMT` (`5-6` layers, blended `50-65%` with clone) to resolve dust lanes right into the core without flattening the nucleus.
- **HaLRGB Enhancement:** Continuum-subtract starless `Ha` (`Ha - k * R`, `k ~ 0.30-0.45`) and inject with `combine_channels` (`mode: "hargb"`, `haStrength: 0.35-0.45`) to light up pink-red H-II star-forming knots cleanly.
- **Detail & Denoise:** Moderate `LHE` (`radius: 120`, `contrastLimit: 1.5`, `amount: 0.18`) on galaxy mask; NXT v3 `detail: 0.15`, `denoiseColor: 0.95`, `denoiseIntensityHighFreq: 0.55`, `denoiseIntensityLowFreq: 0.25`.

## 2. Reflection Nebulae, Dark Dust & IFN (e.g., Iris, Pleiades, LDN/LBN Dust, Angel, Polaris IFN)

- **Key Challenge:** Faint dusty clouds and IFN often fill 70-100% of the frame near the noise floor; aggressive gradient tools erase real dust, and stacked sharpening/HDRMT makes soft dust look gritty and "crunchy".
- **Gradient Removal:** Avoid small-scale `GC`. Use degree-1 `ABE` (`polyDegree: 1`) or sparse manual `DBE` (`dbeSmoothing: 0.90`, explicit `dbeSamples` only on confirmed dust-free patches).
- **Stretching:** Use `ArcsinhStretch` (`factor: 15-20`) early on RGB to protect blue reflection cores (e.g., Iris core, Merope), then slow, multi-pass `GHS` with low `ghsB` (`1.2-2.0`) to lift faint brown/amber dust gently above the noise floor.
- **Anti-Crunch Restraint:** Skip `HDRMT` (except a very gentle `35%` pass if a reflection core like Iris NGC 7023 genuinely blows out) and skip fine-scale `LHE`. Use at most one light broad `LHE` (`radius: 220`, `contrastLimit: 1.35`, `amount: 0.12`).
- **Denoise:** Linear `NXT` (`detail: 0.06-0.08`) before stretching, and 2-iteration NXT v3 finish (`detail: 0.06-0.08`, `denoiseColor: 0.95`, `denoiseIntensityHighFreq: 0.75`, `denoiseIntensityLowFreq: 0.30`, `frequencyScale: 6.0`) for velvety, smooth cosmic dust.

## 3. Star Clusters (Globular & Open, e.g., M13, M45, Double Cluster)

- **Key Challenge:** Stars ARE the subject—heavy star removal, aggressive deconvolution, or harsh stretching clips cores to pure white and destroys true stellar B-V colors (blue stragglers vs. golden giants).
- **Linear Prep:** `BXT` Pass 1 (`correctOnly: true`) -> `plate_solve` -> `SPCC` (`whiteReference: "Average Spiral Galaxy"` or `"G2V Star"`) -> conservative `BXT` Pass 2 (`sharpenStars: 0.20`, `sharpenNonstellar: 0.25`, `adjustStarHalos: 0.0`).
- **Stretching:** Rely primarily on `ArcsinhStretch` (`factor: 25-50`) + gentle `GHS` (`ghsHP: 0.90-0.95`) **without** removing stars (or separate only if stretching faint background dust around an open cluster like M45).
- **Core Resolution (Globulars):** If the globular core is packed tight, apply a very gentle core-masked `HDRMT` (`5` layers, blended `25-35%`) or gentle highlight roll-off on `channel: "rgb"` to separate core stars without dark ringing.
- **Denoise:** Light NXT v3 (`denoiseIntensityHighFreq: 0.40`, `denoiseColor: 0.85`, `detail: 0.20`) so faint cluster members are never treated as noise.
