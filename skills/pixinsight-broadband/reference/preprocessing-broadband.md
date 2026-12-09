# Broadband Pre-Processing, CFA Drizzle & Master Registration

This reference covers raw calibration, frame grading, `LocalNormalization`, `2x` mono or OSC CFA Drizzle, and pre-integrated master alignment using `pixinsight-mcp`.

## 1. Master Calibration Frames

- **Master Bias / Superbias:** Pass existing `SUPERBIAS.xisf` as `masterBiasPath`, or integrate raw biases with `integrate_calibration_master` (`masterType: "bias"`).
- **Master Darks:** Match dark exposure time to lights (`scan_raw_dataset` -> `darksByExposureSec`). Keep `optimizeDark: false` on cooled CMOS sensors (IMX571, IMX455, IMX533).
- **Master Flats:**
  1. Calibrate raw flats with `calibrate_frames` (`masterBiasPath` set, `optimizeDark: false`, `pedestal: 0`).
  2. Integrate per filter (or single OSC flat set) with `integrate_calibration_master` (`masterType: "flat"`).

## 2. Data Type Branches (Mono, Cooled OSC, DSLR / Mirrorless)

Pick the branch from `scan_raw_dataset` before calibration:

- **Mono:** FITS/XISF frames with a `FILTER` keyword per channel.
- **Cooled OSC:** FITS frames with `BAYERPAT` and a regulated `CCD-TEMP` / `SET-TEMP`.
- **DSLR / mirrorless:** camera raw files (`.CR2`, `.CR3`, `.NEF`, `.ARW`, `.RAF`, `.DNG`), no regulated temperature.

### 2a. Mono LRGB (+ Ha)

For each filter (`L`, `R`, `G`, `B`, optional `Ha`):

1. `calibrate_frames`: `masterDarkPath` (exposure-matched), `masterFlatPath` (filter-matched), `optimizeDark: false`, `pedestal: 100` (prevents clipped shadows in dark dust / IFN / Ha).
2. `cosmetic_correction`: `hotSigma: 3.0`, `coldSigma: 3.0`, `cfa: false`.

### 2b. Cooled OSC (astronomy camera)

1. Masters: exposure-, gain-, offset- and temperature-matched darks; flats calibrated with flat-darks or a bias (`masterBiasPath`).
2. `calibrate_frames`: `masterDarkPath` + `masterFlatPath`, `optimizeDark: false`, `pedestal: 100`.
3. `cosmetic_correction`: **`cfa: true`**, `hotSigma: 3.0`, `coldSigma: 3.0` (must run before debayering or CFA drizzle).
4. Check that the Bayer pattern from `BAYERPAT` matches what `debayer_frames` (`bayerPattern: "Auto"`) resolves. A wrong pattern gives a strong green or magenta cast that SPCC cannot repair.
5. Continue with the registration choice in 2d.

### 2c. DSLR / Mirrorless Raw

1. **Raw format hints:** Keep PixInsight's pure raw CFA hints (the `raw cfa` defaults of ImageCalibration and ImageIntegration). Do not let the RAW module debayer, white-balance or apply a camera profile before calibration. Calibrated lights must stay single-channel CFA images.
2. **Black level check:** Integrate the bias set with `integrate_calibration_master` (`masterType: "bias"`) and check its median with `get_image_statistics`. It must be at the camera black level (for example 2048 ADU on 14-bit Canon bodies such as the 550D/600D). A large difference means a wrong ISO, a different camera, or a format conversion.
3. **Bias:**
   - Use a real master bias at the **same ISO** as the lights (at least 20-30 frames). Bias frames from another ISO do not match: check them before use, not by file name.
   - If no matched bias exists, a constant synthetic bias at the black level is an accepted fallback (Siril "synthetic biases"). On a Canon 550D test set, a real ISO 800 master bias and a synthetic 2048 bias gave the same background noise within 2 %; prefer the real bias when available.
4. **Darks (uncooled sensor):**
   - Use darks only if exposure and ISO match and the sensor temperature is close to the lights (EXIF temperature or file names). Old dark libraries taken at another temperature add noise.
   - With darks, PixInsight's master-frames tutorial uses dark optimization (`optimizeDark: true`) to scale the thermal signal; test it on a few frames before committing.
   - Without usable darks, calibrate with bias + flats only and rely on `cosmetic_correction` (auto-detect) plus dithering or natural drift to reject hot pixels.
5. **Flats:** Calibrate flats with a bias (or flat-darks) at the flats' ISO. Never calibrate flats with nothing: the black level offset makes flat division wrong.
6. `calibrate_frames` (lights): bias + flat (+ dark if matched), `pedestal: 0` for bright broadband or `100` for faint targets.
7. `cosmetic_correction`: **`cfa: true`**, `hotSigma: 3.0`, `coldSigma: 3.0`.
8. **Registration:** DSLR frames are noisy at the star-detection scale. If `align_and_integrate` reports `failedFrames` (for example "Unable to find an initial set of putative star pair matches"), run it again with `noiseReductionFilterRadius: 2-4` before rejecting frames. On a Canon 550D set, the default registered 27 of 41 frames and radius 3 registered all 41.
9. **Capture times:** Camera clocks are often wrong. For time-critical work (comets, asteroids, occultations) check `DATE-OBS` against the file names or a log, and convert local time to UT.
10. Continue with the registration choice in 2d.

### 2d. OSC / DSLR Registration Choice

- **CFA Drizzle Path (only with >= 20 frames and real dithering):** Real dithering means scattered offsets of several pixels between frames. Natural drift of 1-2 px per frame is not enough: red and blue cover only 1 in 4 pixels, and with little dither spread many output pixels get only one Bayer colour (Siril drizzle documentation; measured on a Canon 550D set with |z| up to 40 in `check_bayer_pattern`). Run `debayer_frames` (`bayerPattern: "Auto"` or the sensor pattern) only for alignment, then `align_and_integrate` with `generateDrizzleData: true`, then `drizzle_integrate` with `enableCFA: true`. CFA drizzle rebuilds full RGB from the raw Bayer drops without interpolation blur.
  - Undersampled data (star FWHM < about 2 px): `scale: 2.0`, `dropShrink: 0.90`.
  - Well-sampled data (FWHM >= about 3 px, typical for long focal length DSLR work): `scale: 1.0`, `dropShrink: 1.0`. Then skip the later 1.0x downsample.
  - **Gate (required):** Run `check_bayer_pattern` on the CFA drizzle stack and on the debayered `align_and_integrate` stack. If the drizzle stack shows `patternDetected` (|z| > 10, typically red and blue with opposite signs at the frame edges) and the debayered stack does not, use the debayered stack. Do not try to repair a CFA checkerboard later; it survives stretching and noise reduction.
- **Standard Debayer Path:** Run `debayer_frames`, then `align_and_integrate` + `drizzle_integrate` (`enableCFA: false`, `scale: 2.0`, `dropShrink: 0.90`), or plain integration when not drizzling.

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
   - `scale: 2.0`, `dropShrink: 0.90`, `kernel: "Square"`, `enableCFA: true` (OSC / DSLR CFA drizzle) or `false` (mono/debayered). Use `scale: 1.0`, `dropShrink: 1.0` for well-sampled OSC / DSLR data (see 2d).
   - Inspect `failedFrames` in the `align_and_integrate` result. The tool writes the StarAlignment console log to `alignedDir/StarAlignment.log` and lists the reason per failed frame.

## 5. Pre-Integrated Master Registration (`align_masters`)

When starting from pre-integrated masters (`L`, `R`, `G`, `B`, `Ha`) instead of raw subframes:

1. Never assume pre-integrated masters share the same reference frame.
2. Call `align_masters` with `referenceFile` set to `L` (or `R`) and `targetFiles` set to the remaining masters (`distortionCorrection: true`).
3. Verify `rmsError < 0.35 px` and `inliers > 0.90`, then apply a synchronized `crop_image` across all channels to trim shifted borders cleanly before gradient removal and `BXT`.

## Sources

- PixInsight master-frames tutorial (calibration, dark optimization): https://pixinsight.com/tutorials/master-frames/
- PixInsight SPCC documentation (camera filter curves, QE curves): https://pixinsight.com/doc/docs/SPCC/SPCC.html
- PixInsight forum, what SPCC filter curves include: https://pixinsight.com/forum/index.php?threads/what-exactly-do-the-spcc-filter-curves-include.22294/
- Siril documentation, drizzle (CFA drizzle at scale 1, coverage needs scattered dither positions): https://siril.readthedocs.io/en/latest/preprocessing/drizzle.html
- PixInsight forum, Bayer drizzle instead of debayering with OSC: https://pixinsight.com/forum/index.php?threads/bayer-drizzle-instead-of-de-bayering-with-osc.12996/
- PixInsight forum, dark frames with an uncooled DSLR: https://pixinsight.com/forum/index.php?threads/what-is-best-practice-using-dark-frames-with-an-uncooled-dslr.11389/
- PixInsight forum, CFA keyword and raw CFA hints: https://pixinsight.com/forum/index.php?threads/wbpp-keyword-to-indicate-cfa-frames.21648/
- PixInsight forum, bias frames for flats: https://pixinsight.com/forum/index.php?threads/wbpp-complaining-about-bias-frames.16811/
- Siril tutorial, synthetic biases: https://siril.org/tutorials/synthetic-biases/
