# Broadband Pre-Processing, CFA Drizzle & Master Registration

This reference covers raw calibration, frame grading, `LocalNormalization`, `2x` mono or OSC CFA Drizzle, and pre-integrated master alignment using `pixinsight-mcp`.

## 1. Master Calibration Frames

- **Master Bias / Superbias:** Pass existing `SUPERBIAS.xisf` as `masterBiasPath`, or integrate raw biases with `integrate_calibration_master` (`masterType: "bias"`).
- **Master Darks:** Match dark exposure time to lights (`scan_raw_dataset` -> `darksByExposureSec`). Keep `optimizeDark: false` on cooled CMOS sensors (IMX571, IMX455, IMX533).
- **Master Flats:**
  1. Calibrate raw flats with `calibrate_frames` (`masterBiasPath` set, `optimizeDark: false`, `pedestal: 0`).
  2. Integrate per filter (or single OSC flat set) with `integrate_calibration_master` (`masterType: "flat"`).

## 2. OSC vs. Mono Light Calibration

### Mono LRGB (+ Ha)

For each filter (`L`, `R`, `G`, `B`, optional `Ha`):

1. `calibrate_frames`: `masterDarkPath` (exposure-matched), `masterFlatPath` (filter-matched), `optimizeDark: false`, `pedestal: 100` (prevents clipped shadows in dark dust / IFN / Ha).
2. `cosmetic_correction`: `hotSigma: 3.0`, `coldSigma: 3.0`, `cfa: false`.

### One-Shot Color (OSC)

1. `calibrate_frames`: exposure-matched `masterDarkPath` + `masterFlatPath`, `pedestal: 100`.
2. `cosmetic_correction`: **`cfa: true`**, `hotSigma: 3.0`, `coldSigma: 3.0` (must run before debayering or CFA drizzle).
3. Choose one registration path:
   - **CFA Drizzle Path (recommended when well-dithered, >= 20 frames):** Keep calibrated frames **undebayered** or run `debayer_frames` (`bayerPattern: "Auto" | "RGGB" | ...`) for alignment + `ImageIntegration` with `generateDrizzleData: true`, then run `drizzle_integrate` (`enableCFA: true`, `scale: 2.0`, `dropShrink: 0.90`). CFA Drizzle reconstructs full RGB directly from raw Bayer drops without interpolation blur.
   - **Standard Debayer Path:** Run `debayer_frames` (`bayerPattern: "Auto"` or sensor pattern), then `align_and_integrate` + `drizzle_integrate` (`enableCFA: false`, `scale: 2.0`, `dropShrink: 0.90`).

## 3. Subframe Grading (`measure_subframes`)

Compute exact pixel scale:

$$\text{pixelScaleArcsec} = \frac{206.265 \times \text{pixelSizeUm}}{\text{focalLengthMm}}$$

- Reject subframes with FWHM `> 1.35x` channel median, eccentricity `> 0.60`, elevated sky median (clouds/moon glow), or star count `< 50%` of median.
- Select the single sharpest `L` frame (or sharpest `OSC` frame) as the **global alignment reference** for all channels so `L`, `R`, `G`, `B`, and `Ha` share the exact same pixel grid.

## 4. Registration, LocalNormalization & 2x Drizzle

Run per filter with the shared reference frame:

1. `align_and_integrate`:
   - `referenceFile`: sharpest `L` (or `OSC`) calibrated frame.
   - `distortionCorrection: true`, `generateDrizzleData: true`.
   - `useLocalNormalization: true`, `localNormalizationScale: 1024` (use `1024-2048` for wide IFN/dark dust fields).
   - `rejection: "ESD"` (`>= 15` frames) or `"WinsorizedSigmaClip"` (`6-14` frames).
2. `drizzle_integrate`:
   - `drizzleDir`: `alignedDir`, `localNormalizationDir`: `alignedDir`.
   - `scale: 2.0`, `dropShrink: 0.90`, `kernel: "Square"`, `enableCFA: true` (undebayered OSC) or `false` (mono/debayered).

## 5. Pre-Integrated Master Registration (`align_masters`)

When starting from pre-integrated masters (`L`, `R`, `G`, `B`, `Ha`) instead of raw subframes:

1. Never assume pre-integrated masters share the same reference frame.
2. Call `align_masters` with `referenceFile` set to `L` (or `R`) and `targetFiles` set to the remaining masters (`distortionCorrection: true`).
3. Verify `rmsError < 0.35 px` and `inliers > 0.90`, then apply a synchronized `crop_image` across all channels to trim shifted borders cleanly before gradient removal and `BXT`.
