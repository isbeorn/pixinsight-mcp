# Narrowband Pre-Processing & 2x Drizzle to 1.0x Guide

This reference covers raw calibration, frame grading, `LocalNormalization`, `2x Drizzle`, linear `BlurXTerminator`, and `1.0x IntegerResample` using `pixinsight-mcp` tools.

## 1. Master Calibration Frames

- **Master Bias / Superbias:** If a `SUPERBIAS.xisf` exists, pass it directly as `masterBiasPath`. Otherwise integrate raw biases with `integrate_calibration_master` (`masterType: "bias"`).
- **Master Darks:** Match dark exposure time to light exposure time from `scan_raw_dataset` (`darksByExposureSec` vs. `lightExposuresSec`). Use the matched master dark directly if already integrated; otherwise integrate matching raw darks with `masterType: "dark"`.
- **Master Flats (per filter):**
  1. Calibrate each filter's raw flats with `calibrate_frames` (`masterBiasPath` set, `optimizeDark: false`, `pedestal: 0`).
  2. Integrate calibrated flats per filter with `integrate_calibration_master` (`masterType: "flat"`).

## 2. Light Calibration & Cosmetic Correction

For each narrowband filter (`Ha`, `OIII`, `SII`):

1. Call `calibrate_frames`:
   - `masterDarkPath`: exposure-matched master dark (do **not** enable `optimizeDark` for cooled CMOS sensors such as IMX571).
   - `masterFlatPath`: filter-matched master flat.
   - `masterBiasPath`: omit when using an unoptimized exposure-matched master dark (dark already contains bias); include only when no master dark is present.
   - `pedestal`: `100` (prevents clipped zero pixels in faint narrowband backgrounds).
2. Call `cosmetic_correction` (`hotSigma: 3.0`, `coldSigma: 3.0`, `masterDarkPath` optional) to strip residual hot/cold pixels before registration and drizzle.

## 3. Subframe Grading (`measure_subframes`)

Call `measure_subframes` per filter with accurate `pixelScaleArcsec`:

$$\text{pixelScaleArcsec} = \frac{206.265 \times \text{pixelSizeUm}}{\text{focalLengthMm}}$$

### Rejection Rules

- Reject frames with extreme FWHM (> `1.35x` channel median) or high eccentricity (> `0.60`, or > `0.65` for very low-altitude targets).
- Reject frames with obvious cloud attenuation (`median` elevated sharply or `stars` count < `50%` of channel median).
- Aim to keep `80-90%` of subframes; never drop below `15` frames per channel when planning `2x Drizzle`.
- Choose the single sharpest `Ha` frame (lowest FWHM, low eccentricity, high star count) as the **global registration reference** for all three channels (`Ha`, `OIII`, `SII`) so every channel aligns to the identical pixel grid.

## 4. Registration, LocalNormalization & 2x Drizzle

Run per filter (`Ha`, `OIII`, `SII`) using the same global `Ha` reference frame:

1. Call `align_and_integrate`:
   - `referenceFile`: sharpest `Ha` calibrated frame.
   - `generateDrizzleData: true` (writes `.xdrz` alongside every `_r.xisf`).
   - `distortionCorrection: true` (2D surface splines).
   - `useLocalNormalization: true`, `localNormalizationScale: 1024` (runs `LocalNormalization` automatically and writes `.xnml` files; critical for low-altitude targets with drifting sky gradients).
   - `rejection: "ESD"` (Generalized Extreme Studentized Deviate for >= 15 frames; use `WinsorizedSigmaClip` for 6-14 frames).
   - Saves a standard `1x` reference stack and updates `.xdrz` with rejection/weighting data.
2. Call `drizzle_integrate`:
   - `drizzleDir`: the `alignedDir` passed to `align_and_integrate`.
   - `localNormalizationDir`: the same `alignedDir` (contains matching `.xnml` files).
   - `scale: 2.0`, `dropShrink: 0.90`, `kernel: "Square"`, `enableCFA: false`.
   - Produces the `2x` drizzled master (e.g., `master_Ha_drizzle2x.xisf`).

## 5. Linear Prep on 2x Masters & Exact 1.0x Downsample

Open all three `2x` drizzled masters (`Ha_2x`, `OIII_2x`, `SII_2x`), then:

1. **Synchronized Crop (`crop_image`):** Inspect borders or apply an identical `marginPx` (typically `40-120` px at `2x` scale) to `viewIds: ["Ha_2x", "OIII_2x", "SII_2x"]`.
2. **Gradient Removal (`remove_gradient`):** Run `method: "gc"` (`scale: 5`, `smoothness: 0.4`) on each channel. If a large nebula fills most of the frame, raise `scale` to `7-8` or verify the gradient model (`discardModel: false`) so nebulosity is not subtracted.
3. **Two-Pass Linear BlurXTerminator (`run_bxt`):**
   - Pass 1 (`correctOnly: true`): removes coma, tilt, and guiding elongation cleanly across the `2x` oversampled grid.
   - Pass 2 (`correctOnly: false`, `automaticPsf: true`, `sharpenStars: 0.25`, `sharpenNonstellar: 0.45`, `adjustStarHalos: -0.15`): sharpens fine filaments and cometary knots without ringing.
4. **Exact 1.0x Downsample (`resample_image`):**
   - Run `method: "integer_downsample"`, `factor: 2`, `downsamplingMode: "Average"` on each channel.
   - Why here: `2x2` integer averaging recovers SNR cleanly, eliminates drizzle grid micro-correlation, and prevents `StarNet2` from creating ring artifacts on oversized PSFs.
5. Save the `1.0x` linear deconvolved masters (`save_image`) before running `run_nxt` or `extract_stars`.
