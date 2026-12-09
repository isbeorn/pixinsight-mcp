# Broadband Linear SPCC, Color-Preserving Stretching & LRGB/HaRGB

This reference details the linear calibration order, `ArcsinhStretch` + `GHS` stretching, stretched `StarNet2` unscreen, non-linear `LRGBCombination`, `Ha` continuum subtraction, and NXT v3 finish.

## 1. Exact Linear Order (Crop -> Gradient -> BXT Correct-Only -> SPCC -> BXT Sharpen -> 1.0x)

1. **Synchronized Crop (`crop_image`):** Crop all open masters identically (`40-180` px at `2x` scale) to remove stacking borders before gradient modeling.
2. **Mono RGB Assembly:** For Mono LRGB, combine linear `R`, `G`, `B` via `combine_channels` (`mode: "rgb"`, `outputViewId: "RGB_linear"`). Keep `L` separate.
3. **Linear Gradient Removal (`remove_gradient`):**
   - Isolated galaxies / clusters: `method: "gc"` (`scale: 5`, `smoothness: 0.4`).
   - Wide IFN / dark dust / large reflection nebulae: use sparse `method: "dbe"` (`dbeSmoothing: 0.85`, explicit `dbeSamples` on true dust-free sky) or degree-1 `method: "abe"` so faint dust is never subtracted.
4. **BXT Pass 1 (`run_bxt`, `correctOnly: true`):** Run on `RGB_linear` (or `OSC`) and `L` **before** plate solving and SPCC. Fixing chromatic dispersion and corner coma first improves both astrometry and SPCC star photometry.
5. **Plate Solve & SPCC (`plate_solve` + `color_calibrate`):**
   - Call `plate_solve` on `RGB_linear` / `OSC` (pass `raDeg`, `decDeg`, `pixelScaleArcsec` if headers lack hints).
   - Call `color_calibrate` (`method: "spcc"`, `whiteReference: "Average Spiral Galaxy"`, `backgroundNeutralization: true`, optional `qeCurve` and filter names).
   - If astrometry is unavailable, fall back to `method: "pcc"` or `method: "bn"`.
   - **Camera curves per data type (SPCC and SPFC):** Always pass explicit filter and QE names. The tools load the curves from PixInsight's `filters.xspd`; an unknown name fails with close-match suggestions.
     - **Mono:** the real filter set (for example `Astronomik Deep Sky R/G/B`) with the sensor QE curve.
     - **Cooled OSC:** `Sony Color Sensor R/G/B` (or the `-UVIRcut` variant when the camera has a UV/IR-cut window), plus the matching `Sony CMOS ... / <filter>` entry when a broadband light-pollution filter is in the path. QE: `Ideal QE curve`, because these color curves already include the sensor response.
     - **DSLR / mirrorless (stock):** the camera body's `R/G/B` curves (for example `Canon EOS 600D R/G/B`) with `qeCurve: "Ideal QE curve"`. If the exact body is missing, use the nearest body with the same sensor generation and write that choice in the history sidecar.
     - **Astro-modified DSLR:** use the `Canon Full Spectrum R/G/B` curves (or the matching `Full Spectrum / <filter>` entry). Stock curves do not model the extra red response of a modified sensor, so the red calibration is wrong.
   - **Gaia per instance:** SPFC and SPCC need local Gaia DR3/SP (or DR4/SP) files configured in the PixInsight instance that runs the job. Each instance slot has its own settings. If the PixInsight console error says the database files are not available, configure them in that instance (`Gaia`, `command: "configure"`, `dataRelease: Gaia.DataRelease_3_SP`, `databaseFilePaths: [[path], ...]`).
   - **Small flat mismatches (dust shadows):** MGC/DBE cannot remove a dark dust donut of 100-300 px; a smaller MGC scale removes galaxy halo flux (on M66, scale 128 removed 12 % of the halo and the spot remained). The real fix is matching flats. If none exist, measure the spot's radial profile per channel (annulus medians against a reference ring) and divide by it inside the spot with a cosine taper, before SPFC, using `run_script`. Record the profile in the history sidecar.
6. **BXT Pass 2 (`run_bxt`, `correctOnly: false`):** `automaticPsf: true`, `sharpenStars: 0.25`, `sharpenNonstellar: 0.40-0.50`, `adjustStarHalos: -0.10` on `RGB_linear` / `OSC` and `L`.
7. **Exact 1.0x Downsample (`resample_image`):** If `2x` drizzled, run `method: "integer_downsample"`, `factor: 2`, `downsamplingMode: "Average"` on all masters and save linear `1.0x` checkpoints.

## 2. Linear NXT, Color-Preserving Stretch & Stretched StarNet2

1. **SNR-Aware Linear `run_nxt`:**
   - `L`: `denoise: 0.35-0.42`, `detail: 0.10-0.12` (preserves fine dust lanes and spiral structure).
   - `RGB` / `OSC`: `denoise: 0.45-0.55`, `detail: 0.08-0.10`.
2. **Color-Preserving Initial Stretch (Stars Included):**
   - **RGB / OSC:** Trim the linear black floor gently (`median - 4*MAD` via `ht`), apply `stretch_image` (`method: "arcsinh"`, `arcsinhFactor: 15-25`, `shadowsClipping: 0.0`) to lock in star and galaxy core chromaticity, then `1-2` light `ghs` passes to bring sky median to `~0.10`.
   - **Luminance `L`:** Apply `2` gentle `ghs` passes (`ghsD: 5.0` then `1.6`, `ghsHP: 0.95`) to bring sky median to `~0.10`.
3. **Stretched `StarNet2` Unscreen (`extract_stars`):**
   - Call `extract_stars` (`mode: "starnet2"`, **`linearData: false`** -> `unscreen: true`) on `RGB`/`OSC` (and on `L` for Mono LRGB).
   - Why stretched unscreen: extracts full Gaussian star wings and diffraction spikes cleanly with zero ghost halos and preserves true SPCC star colors.

4. **Measured Two-Stage Stretch (stars included; preferred for galaxy fields):**
   - Measure on the final linear image (after linear NXT) with `run_script`: sky median and MAD from a star-free box, and median profiles of the targets (galaxy annuli at a few radii, or boxes along an edge-on disk).
   - **Stage 1:** `stretch_image` `method: "arcsinh"`, `arcsinhFactor: 100-300`, `shadowsClipping` = sky - 8 x MAD. Measure the result (sky, MAD, target values). Then fit `stretch_image` `method: "ht"` (`shadowsClipping`, `midtones`) to those measured values with the exact HT midtones transfer function `y = (m - 1) x / ((2m - 1) x - m)` on `x = (a - s) / (1 - s)`. Constraints: sky `0.10-0.12`, sky MAD `<= 0.015`, brightest core `<= 0.95`. Do not model ArcsinhStretch from its formula; its normalization differs from a plain `asinh(b x) / asinh(b)`, so always measure its output.
   - **Stage 2:** Build a sky-zeroed `range` mask (Phase 5 settings in SKILL.md). Through it, apply `apply_curves` (`channel: "rgb"`) with the identity point at the sky (`[sky, sky]`) and points that map the measured target values to the target levels (faint disks/arms `0.35-0.50`, inner disk `0.65-0.75`, cores `<= 0.93`). Example from the Leo Triplet (sky 0.114): `[[0,0],[0.114,0.114],[0.20,0.27],[0.30,0.42],[0.45,0.60],[0.66,0.84],[0.75,0.90],[1,1]]`.
   - Why two stages: for faint targets the sky noise sets a hard limit. A global stretch that makes a faint disk bright also makes the sky noisy, and the mask moves that lift to the target only.

## 3. Starless Stretch, Non-Linear LRGBCombination & Ha Continuum Injection

1. **Secondary Starless Stretch (`stretch_image`, `method: "ghs"`):**
   - Stretch starless `RGB` modestly (`median ~ 0.10-0.11`) so color stays saturated and unwashed.
   - Stretch starless `L` deeper (`ghsHP: 0.78-0.88` to protect galaxy cores while lifting outer spiral arms and IFN), anchoring its black point and sky median (`~0.10`) to match `RGB`.
   - If a stubborn non-linear corner glow remains on either starless view, run smooth starless `remove_gradient` (`method: "dbe"`, `dbeSmoothing: 0.85`).
2. **Non-Linear `LRGBCombination` (Mono LRGB):**
   - Call `combine_channels` (`mode: "lrgb"`, `lViewId`, `rgbViewId`, `lightnessWeight: 0.45-0.50`, `saturationWeight: 0.42-0.48`).
   - Note: `saturationWeight` slightly below `0.50` increases color saturation cleanly as Luminance detail transfers in.
3. **Ha Continuum Subtraction & HaRGB Injection (HaLRGB):**
   - Align starless `Ha` onto `RGB` (`align_masters` while linear, then stretch gently).
   - Subtract scaled broadband Red continuum from `Ha` using `run_pixelmath`:
     ```text
     max(0, Ha_starless - k * (RGB_starless[0] - med(RGB_starless[0])))
     ```
     Start with `k = 0.25-0.45` so continuum galaxy body cancels to near zero while H-II star-forming knots stay bright.
   - Inject clean `Ha` into `RGB` via `combine_channels` (`mode: "hargb"`, `haStrength: 0.30-0.50`)—this adds `Ha` to Red and `20%` to Blue for natural rose/crimson H-II regions.

## 4. Masked Color, Target-Matched Detail & NXT v3

1. **Subtle Green Check:** Run `remove_green_cast` (`amount: 0.30-0.50`, `average_neutral`) only if a residual green cast appears after SPCC.
2. **Strict Background-Zeroed Target Mask:** Create a `RangeSelection` mask (`lowLimit` strictly above sky median, `fuzziness: 0.03-0.05`, `blurSigma: 6-10`) so dark sky stays `0.000`.
3. **Masked Color Polish:** With the target mask attached, use `color_saturation` or `apply_curves` (`channel: "saturation"`) to enrich blue spiral arms, golden galaxy cores, or dusty amber reflection wisps without coloring background noise.
4. **Target-Matched Detail:**
   - **Bright Galaxy Cores:** Build a tight core mask (`lowLimit: 0.38`, `blurSigma: 18`), run `enhance_detail` (`method: "hdrmt"`, `numberOfLayers: 5-6`, blended `50-65%` with clone via `run_pixelmath`), plus moderate `LHE` (`radius: 96-144`, `contrastLimit: 1.5`, `amount: 0.18`).
   - **Diffuse Reflection / Dark Dust / IFN (anti-crunch):** Skip `HDRMT` and fine `LHE`; use only one light broad `LHE` (`radius: 220`, `contrastLimit: 1.35`, `amount: 0.12`).
5. **Sky Chroma Cleanup & RGB Curve:** Invert the target mask to gently desaturate background sky (`apply_curves`, `channel: "saturation"`), remove mask, and set final contrast on **`channel: "rgb"`** (never RGB values on CIE `L*`).
6. **NXT v3 Finish (`run_nxt`):**
   - `enableColorSeparation: true`, `enableFrequencySeparation: true`, `iterations: 2`.
   - `denoiseColorHighFreq: 0.95`, `denoiseColorLowFreq: 0.95`.
   - Galaxies: `detail: 0.15`, `denoiseIntensityHighFreq: 0.55`, `denoiseIntensityLowFreq: 0.25`, `frequencyScale: 8.0`.
   - Diffuse dust / IFN: `detail: 0.06-0.08`, `denoiseIntensityHighFreq: 0.75`, `denoiseIntensityLowFreq: 0.30`, `frequencyScale: 6.0`.

## 5. Broadband Star Reblend & 1:1 QA

1. Keep the SPCC-calibrated RGB stars view natural: mild `apply_curves` (`saturation`, e.g. `[[0,0],[0.45,0.54],[1,1]]`), optional light `remove_green_cast(0.20)`. Avoid strong magenta SCNR on broadband stars so real red giants keep natural color.
2. Reblend via `blend_stars` (`mode: "protected_screen"`, `strength: 0.90-1.0`, `coreProtection: 0.20-0.30`).
3. Inspect full frame plus `1:1` crops of **core**, **bright stars**, and **dark sky / corners** via `export_preview` before exporting final `.xisf`/`.jpg`.
