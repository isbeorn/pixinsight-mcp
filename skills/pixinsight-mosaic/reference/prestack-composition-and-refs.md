# Pre-Stacking Mosaic Composition & Reference Frame Guide

Checking mosaic geometry and choosing centered reference frames **before** stacking prevents the two most common multi-panel failures: shrunk/broken overlaps from drifted reference frames and wasted hours stacking incomplete or misaligned sessions.

## 1. Why Pre-Stacking Reference Selection Matters

In a single-panel stack, picking the single lowest-FWHM `Ha` or `L` frame is optimal. In a **multi-panel mosaic**, multi-night pointing drift, meridian flips, and dithering commonly introduce `1.5'-4.5'` (`60-200 px`) of scatter within a panel.

If the sharpest frame happens to sit at an edge of that scatter:
- Every subframe of every filter shifts onto that off-center grid.
- Overlap with the opposite neighbor shrinks by `100-200 px`, potentially dropping below the width needed for photometric star matching and multiscale seam blending.
- Larger ragged stacking borders appear on the opposite side, forcing heavier pre-stitch crops.

## 2. Step-by-Step Reference Frame Selection

1. Run `scan_mosaic_dataset(rootDir, includeFilePaths: true)`:
   - Inspect per-panel `medianRaDeg`, `medianDecDeg`, `spanRaArcmin`, `spanDecArcmin`, and `spanMaxPx`.
   - Inspect `centeredReferenceCandidates` for each panel (already ranked by radial distance from the panel's **cross-filter** median pointing).
2. Calibrate the top `3-5` centered candidates of each panel (using the panel's bias-calibrated master flat and shared master bias/dark) and grade them with `measure_subframes`.
   - Why calibrate first: uncalibrated hot pixels (especially without darks) or strong vignetting can bias `SubframeSelector` FWHM and star detection.
3. Choose the candidate with the lowest FWHM and eccentricity (`< 0.55`) within the centered cluster (ideally `< 1.0'` or `< 40 px` of the panel median) as **Panel `k`'s global stacking reference**.
4. Use that **exact same reference frame** for every filter (`Ha`, `OIII`, `SII` or `L`, `R`, `G`, `B`) of Panel `k`.

## 3. Pre-Stacking Composition Gate (`analyze_mosaic_composition`)

Pass the `N` chosen reference frames (one per panel) to `analyze_mosaic_composition(distortionCorrection: true)`:

| Metric | Target / Pass Gate | Action if Failed |
|---|---|---|
| `connected` | `true` (`components.length === 1`) | Stop and inspect missing/mispointed panel data before stacking. |
| `minAdjacentOverlapPct` | `>= 10%` (ideal `12-25%`) | If `5-10%`, proceed with caution: keep border crops minimal and do not over-crop. If `< 5%`, check if a better-centered reference frame restores overlap. |
| `minAdjacentOverlapPx` | `>= 300 px` (ideal `450-900 px`) | Below `250 px`, `AstrometricRegistration` automatically reduces blend scales and applies wide overlap background feathering. |
| `rotationSpreadDeg` | `<= 3 deg` modulo `180 deg` (acceptable `<= 5 deg`) | Meridian flips (`~180 deg` difference) preserve the identical sky rectangle and are normalized automatically. Above `5 deg` true rotator spread, verify camera rotator angle consistency and expect larger outer canvas crop after stitching. |
| `recommendedMaxCropPx` | `floor(0.25 * minAdjacentOverlapPx)` | Never exceed this `1x` border crop (`2x` value on `2x` drizzled masters) when trimming stacking edges before stitching. |
| `hasDistortionModel` | `true` for every panel | Re-solve with `distortionCorrection: true` (linear WCS causes doubled stars at seams). |
| `marsCoverage` | Check `covered` and `matchingFilters` | Determines whether global MARS `MGC` applies to `Ha`/`OIII`/`R`/`G`/`B` (note MARS DR2 does not include `SII`). |

## 4. Handling Calibration Variations Across Panels

- **Per-panel flats vs. shared flats:** If panels were shot on different nights or with a camera rotator, always build separate bias-calibrated master flats per panel × filter so dust motes and flat-field illumination match each night accurately.
- **No dark frames (modern cooled CMOS such as IMX455 / IMX571):**
  - Calibrate flats with master bias (`masterBiasPath`, `optimizeDark: false`, `pedestal: 0`).
  - Calibrate lights with `masterBiasPath` + `masterFlatPath` + `pedestal: 100` (omit `masterDarkPath`).
  - **Always run `cosmetic_correction`** (`hotSigma: 3.0`, `coldSigma: 3.0`) before registration and drizzle. Hot-pixel spikes near seams can otherwise degrade seam star selection and drizzle drops.
- **LocalNormalization per panel:** Always enable `useLocalNormalization: true` (`scale: 1024`) in `align_and_integrate` so drifting sky gradients across multi-night subframes are flattened *inside* each panel before stitching.
