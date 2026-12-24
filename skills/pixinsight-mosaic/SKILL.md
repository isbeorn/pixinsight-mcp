---
name: pixinsight-mosaic
description: End-to-end multi-panel astrophotography mosaic workflow in PixInsight via pixinsight-mcp, covering pre-stacking composition verification, centered per-panel reference frame selection, per-panel 2x Drizzle and optical correction, seamless AstrometricRegistration stitching (with GradientMergeMosaic/PhotometricMosaic fallback), global MARS gradient correction, and handoff to pixinsight-narrowband or pixinsight-broadband post-processing. Use when calibrating, stacking, stitching, or processing multi-panel narrowband or broadband mosaics in PixInsight.
---

# PixInsight Mosaic Workflow

Build seamless multi-panel narrowband (`SHO`/`HOO`) and broadband (`OSC`/`LRGB`/`HaLRGB`) mosaics in PixInsight 1.9.5+ using `pixinsight-mcp`. This skill handles **mosaic-specific geometry, reference frames, pre-stitch linear prep, and seamless stitching**, and delegates general calibration, stretching, color/palette, denoise, and star reblend to **`pixinsight-narrowband`** or **`pixinsight-broadband`**.

## Guardrails

- **Check capabilities first:** Call `ping_pixinsight` and `get_capabilities`. Check `hasAstrometricRegistration`, `recommendedMosaicWorkflow`, `marsDatabases`, and `gaiaDr3SpFiles`. Prefer PixInsight 1.9.6+ native `AstrometricRegistration` (`stitch_mosaic(engine: "astrometric_registration")`); fall back to `MosaicByCoordinates` + `PhotometricMosaic`/`GradientMergeMosaic` on older versions.
- **Verify composition BEFORE stacking:** Never stack hundreds of subframes blindly. Always select centered per-panel reference frames and pass the `analyze_mosaic_composition` overlap/connectivity gate first.
- **Keep one pixel grid per panel, one sky geometry across filters:** Register every filter of Panel `k` onto Panel `k`'s single centered reference frame. Stitch all filters together (or lock additional filters with `solutionReferencePath`) so every channel mosaic shares identical dimensions and WCS.
- **Protect seams during linear prep:** Fit 2D surface-spline distortion models (`plate_solve(distortionCorrection: true)`), trim only ragged stacking edges (`<= recommendedMaxCropPx`), run `BXT Correct-Only` per panel before stitching, **equalize per-panel linear noise floors before stitching whenever `max(noiseMRS) / min(noiseMRS) > 1.20`**, and **never** apply MGC `edgeCorrection` to individual panels.
- **Manage large-canvas memory:** Full-frame mosaics reach `80-150+ MP`. Close panel windows before post-processing, call `purge_undo` after heavy steps, and keep at most `1-2` rollback clones open.
- **Write a replayable history sidecar (HARD REQUIREMENT):** Every completed mosaic MUST write `<output_stem>.history.md` alongside the final compressed `.xisf`, lossless `.png`, and `.jpg` recording dataset layout, per-panel references, stitching settings, overlap metrics, and all downstream processing parameters.

## Workflow Checklist

```text
Mosaic Progress:
- [ ] Phase 1: Capability check & multi-panel dataset scan
- [ ] Phase 2: Centered per-panel reference selection & pre-stacking composition gate
- [ ] Phase 3: Per-panel calibration, grading & 2x Drizzle stack (narrowband / broadband rules)
- [ ] Phase 4: Synchronized panel border crop, BXT, 1.0x downsample, distortion-spline plate solve & per-panel noise equalization
- [ ] Phase 5: Seamless mosaic stitching (AstrometricRegistration) & 1:1 linear seam parity QA
- [ ] Phase 6: Global post-stitch gradient removal (MARS MGC / DBE), 4-quadrant sky-flatness gate & synchronized outer crop
- [ ] Phase 7: Handoff to pixinsight-narrowband or pixinsight-broadband Phases 4-7, QA & history sidecar
```

### Phase 1: Capability Check & Dataset Scan

1. Call `ping_pixinsight`, `get_capabilities`, and `list_open_images`. Call `start_log_run` with a target `label` (and optional `mirrorPath` inside the output directory, e.g. `<output_dir>/<target>.invocations.jsonl`) so the MCP invocation log isolates this mosaic run.
2. Call `scan_mosaic_dataset` (`includeFilePaths: true`) on the mosaic root folder to detect panels, per-panel vs. shared flats, bias/darks, cross-filter `RA/Dec` scatter, and ranked `centeredReferenceCandidates` per panel.
3. Review dataset warnings (missing darks, large pointing scatter `> 2.5'`, missing flats).

### Phase 2: Reference Frame Selection & Composition Gate (Before Stacking!)

Follow [reference/prestack-composition-and-refs.md](reference/prestack-composition-and-refs.md):

1. Build calibration masters first (shared bias/darks; per-panel bias-calibrated master flats if each panel has its own flats).
2. For each panel, grade its top `3-5` `centeredReferenceCandidates` (from `scan_mosaic_dataset`) with `measure_subframes` (calibrate those few candidates first if raw hot pixels skew FWHM). Pick the sharpest **well-centered** frame (low FWHM/eccentricity and near panel median `RA/Dec`) as Panel `k`'s stacking reference for **all filters**.
3. Call `analyze_mosaic_composition` on the `N` selected reference frames (`distortionCorrection: true`).
4. **Composition gate:** Confirm `connected === true` (zero gaps), verify `minAdjacentOverlapPct >= 10%` (or note narrow-overlap caution), record `recommendedMaxCropPx` and `rotationSpreadDeg`, and check `marsCoverage` before stacking all subframes.

### Phase 3: Per-Panel Calibration, Grading & Drizzle Stack

Execute per panel following `pixinsight-narrowband` (`reference/preprocessing-drizzle.md`) or `pixinsight-broadband` (`reference/preprocessing-broadband.md`):

1. Calibrate all lights per panel × filter (if no darks exist for a cooled CMOS camera, use `masterBiasPath` + `masterFlatPath` + `pedestal: 100`, omit `masterDarkPath`, and always run `cosmetic_correction`).
2. Grade subframes per panel × filter with `measure_subframes` and reject severe FWHM/eccentricity/cloud outliers.
3. Run `align_and_integrate` (`useLocalNormalization: true`, `generateDrizzleData: true`, `distortionCorrection: true`, `rejection: "ESD"`) and `drizzle_integrate` (`scale: 2.0`, `dropShrink: 0.90`, `enableCFA` per sensor) for every filter of Panel `k` using **Panel `k`'s single verified centered reference frame**.

### Phase 4: Pre-Stitching Linear Prep (Per Panel)

For each panel `k`, open all of its `2x` drizzled filter masters together:

1. **Synchronized minimal border crop:** Call `crop_image` with identical margins across all filters of Panel `k`, trimming only ragged dither borders and keeping `marginPx <= recommendedMaxCropPx * 2` (at `2x` scale) so seam overlaps remain intact.
2. **Optical correction in native panel coordinates:** Run `run_bxt(correctOnly: true)` on every `2x` panel before stitching so telescope corners are corrected before becoming interior mosaic seams.
3. **Branch by data type:**
   - **Broadband color/OSC panels (must be color-calibrated BEFORE stitching):** `combine_channels("rgb")` if mono RGB -> `plate_solve` -> conservative MARS `MGC` (**`mgcEdgeCorrection: false`**) or gentle `DBE` -> `color_calibrate("spcc")` -> `run_bxt(correctOnly: false)` -> `resample_image("integer_downsample", factor: 2)`.
   - **Mono narrowband (`Ha`/`OIII`/`SII`) or mono `L` panels:** Run `run_bxt(correctOnly: false)` with identical conservative settings across all panels (`automaticPsf: true`, `sharpenStars: 0.25`, `sharpenNonstellar: 0.40`, `adjustStarHalos: -0.10`) to equalize seeing across nights -> `resample_image("integer_downsample", factor: 2, downsamplingMode: "Average")`.
4. **Fresh distortion-spline plate solve at `1.0x` (shared per panel):** Solve each panel's richest star-field filter (`Ha` or `L`) with `plate_solve(distortionCorrection: true)` (prefer local `Gaia DR3/SP (XPSD)` in crowded Milky Way fields) and verify `hasDistortionModel: true`. Because all filters of Panel `k` share an identical pixel grid from Phase 3 and Step 1, copy that exact 2D surface-spline solution directly onto Panel `k`'s sibling filters (`OIII`/`SII` or `R`/`G`/`B`) via `copyAstrometricSolution`—faster, immune to faint-channel solve failures, and zero inter-channel spline jitter. Save all `1.0x` solved masters.
5. **Closed-form per-panel linear noise equalization (CRITICAL for multi-night / unequal-depth mosaics):** Measure `noiseMRS` on every `1.0x` solved panel per filter. If `max(noiseMRS) / min(noiseMRS) > 1.20` (common when one panel was shot under brighter moonlight or with fewer subframes), do **NOT** stitch raw unequal-noise panels—a uniform post-stitch denoise preserves the noise ratio and causes both visible noise-pattern seams AND noise-broadened stretch brightness steps! Instead, equalize all panels of that filter to one shared floor **before stitching**:
   - Set `targetNoise = 0.48 * min(noiseMRS)` (typically `0.45–0.50 ×` the cleanest panel's noise).
   - Because linear `NoiseXTerminator` scales `noiseMRS` by `noise_after ≈ noise_before * (1 - denoise)` within ~`1%`, compute exact `denoise = clamp(1 - targetNoise / panelNoiseMRS, 0.35, 0.85)` per panel and keep `detail` **identical** across all panels of a filter (e.g., `0.14` for `Ha`/`OIII`, `0.12` for `SII`).
   - Verify after `run_nxt` that every panel hits `targetNoise` within `±5%` (never guess by hand and overshoot the noisiest panel, which simply inverts the seam!). Save the equalized `1.0x` masters (preserving WCS) and close panel windows.

### Phase 5: Seamless Mosaic Stitching & Seam QA

Follow [reference/stitching-and-gradients.md](reference/stitching-and-gradients.md):

1. **Primary (PixInsight 1.9.6+):** Call `stitch_mosaic` (`engine: "astrometric_registration"`) passing **all `1.0x` solved (and noise-equalized) panel masters across all filters** in one call (`normalization: "photometric"`, `equalizeBackground: true`, `equalizeTexture: false` when panels were pre-equalized from unequal nights or `true` for uniform-SNR nights, `seamStars: "separation"`, `interpolation: "lanczos3"`, `rotationMode: "mean"`). All filter mosaics automatically share identical dimensions, projection, and WCS.
2. **Overlap check & gradient policy:** Review console output and an **aggressively stretched linear full-frame X-ray check** (`targetBg: 0.28`, `shadowsClipping: -2.2`) for every channel before stretching:
   - **MARS-covered narrowband or broadband filters (`Ha`, `OIII`, `R`, `G`, `B`):** Stitch the noise-equalized `1.0x` panels with **`frameGradientCorrection: "none"`, `mosaicGradientCorrection: false`, `edgeCorrection: false`** first so per-panel MGC/edgeCorrection cannot carve dark holes around bright filaments. Then in Phase 6 run **global ultra-large-scale MARS `MGC`** (`SPFC` + `remove_gradient(method: "mgc", useMars: true, scale: 4096, mgcEdgeCorrection: false)` for widefield mosaics, followed by a 4-parameter harmonic bilinear corner lock after cropping): this uses MARS sky truth to remove opposing multi-night panel-tilt ridges (e.g., a `/ \` ridge along the vertical seam) with zero `2048 px` waves and zero dark nebula cutouts!
   - **Non-MARS filters (e.g., `SII`):** Stitch locked via `solutionReferencePath` (`frameGradientCorrection: "gc"` if individual panels have curved flat/moonlight bowls, or `"none"` on clean nights) and flatten any residual corner tilt in Phase 6 with a **4-parameter harmonic bilinear surface** (`z = a + b*u + c*v + d*u*v`, $\nabla^2 z = 0$ — never perimeter-only thin-plate `DBE` with an unconstrained center, which extrapolates an interior dome and carves a crater!).
3. **Linear `1:1` seam parity QA gate:** Before stretching, inspect STF-stretched full-frame `export_preview` plus `1:1` crops across every seam intersection and panel boundary in **each individual linear channel** (confirm `MAD`/`noiseMRS` ratio across each seam is within `0.90–1.12`, zero doubled stars, zero brightness steps, zero texture steps, and zero halo cuts).

### Phase 6: Global Post-Stitch Gradient Removal, X-Ray Flatness Gate & Synchronized Outer Crop

1. **Global gradient correction on the unified canvas (BEFORE outer crop for MARS MGC so WCS stays intact):**
   - **MARS-covered mosaics (`Ha`, `OIII`, combined linear `RGB`, `L`):** Run `flux_calibrate` (`SPFC`) and **global ultra-large-scale** `remove_gradient(method: "mgc", useMars: true, scale: 4096, mgcEdgeCorrection: false)` (keep `scale >= 4096` and `mgcEdgeCorrection: false` on widefield nebulae so mid-scale waves and edge scales never carve dark moats next to bright filaments; MGC ignores exact `0` exterior wedges automatically).
   - **Synchronized outer crop & harmonic bilinear corner lock (ALL channels):** Call `crop_image` with identical margins across all stitched filter mosaics, then apply a **4-parameter harmonic bilinear surface** (`z(u,v) = a + b*u + c*v + d*u*v`, $\nabla^2 z = 0$) fitted to `16–24` outer-border dark-sky medians across **every** channel (`Ha`, `OIII`, `SII`) to eliminate any residual opposite diagonal corner tilt (`TL <-> BR`)—never run perimeter-only thin-plate `DBE` (`derivativeOrder = 2`) with an empty center!
2. **10-column profile & X-ray cutout gate:** Measure horizontal top/bottom 10-column sky profiles (checking for zero seam tent ridges at `x = 50%`) and visually inspect an aggressively stretched full-frame preview (`targetBg: 0.28`, `clip: -2.2`) of **each** linear channel (`Ha`, `OIII`, `SII` or `R`, `G`, `B`) to confirm uniform sky and zero dark holes or nebula cutouts before stretching. Save compressed `.xisf` linear mosaic checkpoints.

### Phase 7: Downstream Post-Processing, Color-Neutral Sky, Mosaic QA & History Sidecar

1. Hand off the clean `1.0x` linear stitched mosaics directly to **`pixinsight-narrowband`** (Phases 4–7) or **`pixinsight-broadband`** (Phases 4–7), enforcing three mosaic-scale anti-artifact rules:
   - **Zero `RangeSelection` masks for background desaturation or `SCNR`:** On an `80–150+ MP` mosaic, even a `60 px` mask blur is only `0.5%` of the frame width and creates visible contour borders and isolated mask islands around faint sky transitions! Instead, apply `SCNR` and nebula color enhancement to a clone and blend continuously onto the neutral dark sky using a pixel-wise **$C^1$ Hermite smoothstep** in `PixelMath` (`t = clamp((max(R,G,B) - low) / span, 0, 1); w = t*t*(3 - 2*t)`), which has zero spatial thresholds and cannot form contour borders.
   - **Unmasked uniform `NXT v3` & exact `R = G = B` dark-sky neutralization:** Keep starless GHS anchored well above sky (`SP = med + 3.3–3.6 * MAD`, `LP = 0.14–0.15`), run `NXT v3` **unmasked** so noise grain stays 100% uniform everywhere, skip `LHE` on already-sharp drizzled narrowband filaments, and run exact multi-zone dark-sky `R = G = B` alignment before star reblend.
2. During final QA, inspect `export_preview` for full frame, a **contrast/saturation-boosted background X-ray check** (confirming zero cutouts, zero blotchy patches, zero mask borders, and color-neutral sky), plus `1:1` crops of **target core**, **bright seam stars**, **seam intersections**, and **dark sky / corners**.
3. Save the final mosaic as compressed `.xisf` (`save_image(..., compression: "zstd+sh")`), lossless `.png`, and web-ready `.jpg`. Call `get_session_log` (`format: "markdown"`, `mutatingOnly: true`, plus `format: "json"` for read-only stats or composition metrics) and build the required `<output_stem>.history.md` sidecar from the recorded MCP invocation log so both mosaic assembly and downstream post-processing steps carry exact verified parameters.
