# Seamless Mosaic Stitching & Gradient Correction Guide

## 1. Primary Engine: PixInsight 1.9.6+ `AstrometricRegistration`

`stitch_mosaic(engine: "astrometric_registration")` drives PixInsight 1.9.6's native `AstrometricRegistration` v1.1+ script headlessly in a `.arproject` bundle. It supersedes older multi-step `MosaicByCoordinates` + `PhotometricMosaic` / `GradientMergeMosaic` chains by combining:

1. **Distortion-spline astrometric reprojection:** Maps every panel through its own WCS + 2D surface spline distortion model onto one optimal sky projection (`Gnomonic <= 10 deg`, `Mercator <= 90 deg`, `Stereographic <= 180 deg`, `Hammer-Aitoff > 180 deg`) with sub-0.1 px accuracy.
2. **Multi-filter shared geometry:** Passing all panel masters of all filters (`Ha`, `OIII`, `SII` or `L`, `R`, `G`, `B`) in one run creates one mosaic per filter sharing **identical dimensions, projection, rotation, and astrometric solution**—ready for direct `combine_channels` or `run_pixelmath` without extra `StarAlignment`.
   - Alternatively, lock a later filter run pixel-for-pixel onto an existing mosaic with `solutionReferencePath`.
3. **Global + photometric normalization:** Computes Tukey biweight location/scale, then refines multiplicative scale ratios via hybrid PSF/aperture photometry of unsaturated common stars (`< 70%` saturation) solved jointly over the entire overlap graph.
4. **Overlap background equalization & disagreement check:** Fits per-panel background offsets and linear planes across overlaps (`equalizeBackground: true`) and warns if any pair still disagrees by `> 5%` of sky background.
5. **Multiscale starlet blending, texture equalization & seam star separation:**
   - Automatically limits detail scales to fit within measured overlap widths (spreading large-scale background differences across narrow overlaps).
   - Preserves high-frequency background noise texture across seams (`equalizeTexture: true`).
   - Separates stars near seams from backgrounds (`seamStars: "separation"`) and assigns each star—including bright stars like 52 Cygni whose halos cross seams—to the single sharpest, spike-free covering frame.

### Recommended `stitch_mosaic` Defaults

| Parameter | Default | Guidance |
|---|---|---|
| `projection` | `"auto"` | Uses Gnomonic up to `10 deg`; override only for ultra-wide artistic framing. |
| `rotationMode` | `"mean"` | Minimizes black canvas waste on diagonally framed mosaics (e.g., Veil). Use `"north_up"` if exact equatorial orientation is required. |
| `resolutionMode` | `"finest"` | Preserves full detail. Use `"coarsest"` when combining mixed-binning panels (`1x1` + `2x2`). |
| `normalization` | `"photometric"` | Recovers true flux ratios within ~`0.3%` even when panels have very different nebula fill. |
| `equalizeBackground` | `true` | Essential whenever nebulosity fills panels unevenly. |
| `equalizeTexture` | `true` (uniform SNR) / `false` (pre-equalized unequal nights) | Prevents smoother "blurred bands" on uniform-SNR panels. Set `false` after per-panel linear noise equalization so multiband transitions stay invisible across the overlap. |
| `seamStars` | `"separation"` | Best quality; eliminates split/pinched stars and bright-star halo cuts on seams. |
| `interpolation` | `"lanczos3"` | Safe against ringing on undersampled stars (`FWHM < 2 px`). Use `"quintic_bspline"` only for well-sampled data (`FWHM >= 2.5 px`). |

## 2. Gradient Correction Ordering (Critical Rules!)

1. **Color images MUST be color-calibrated before stitching:** For broadband OSC or combined linear RGB panels, run `BXT Correct-Only` -> conservative gradient removal -> `SPCC` -> `BXT Sharpen` -> `1.0x` downsample on each panel *before* stitching. A color-balance mismatch between panels creates tint steps across seams that normalization cannot hide.
2. **Mono narrowband / widefield emission mosaics (CRITICAL — zero seam ridges AND zero dark nebula cutouts!):**
   - **What fails and why (proven on 98% moonlight 2x2 Veil data):**
     - `AstrometricRegistration` with `frameGradientCorrection: "mars"` + `edgeCorrection: true` carves deep dark moats next to bright `OIII` filaments (creating large red/blue sky cutouts in SHO).
     - Per-panel `ABE` tilts individual panels away from bright arcs near panel borders.
     - Perimeter-only `DBE` (`derivativeOrder = 2` thin-plate spline) with an empty center extrapolates an interior dome and carves a black crater through the nebula when subtracted.
     - Stitching raw opposing-moonlight panels with `frameGradientCorrection: "none"` + harmonic bilinear alone can leave a symmetric `/ \` tent ridge right along the vertical seam (`x = 50%`) when left and right panels had opposing night-to-night moonlight slopes!
   - **Proven widefield narrowband recipe:**
     1. Stitch the noise-equalized `1.0x` panels of MARS-covered filters (`Ha`, `OIII`) with **`frameGradientCorrection: "none"`, `mosaicGradientCorrection: false`, `edgeCorrection: false`, `equalizeBackground: true`, `equalizeTexture: false`**.
     2. On the unified stitched `Ha` and `OIII` mosaics (BEFORE cropping, while WCS is intact), run `flux_calibrate` (`SPFC`, `narrowbandMode: true`) followed by **global ultra-large-scale MARS `MGC`** (`remove_gradient(method: "mgc", useMars: true, scale: 4096, mgcEdgeCorrection: false)`). Using `scale: 4096` with **`mgcEdgeCorrection: false`** removes opposing two-panel `/ \` seam ridges using MARS sky ground truth without introducing `2048 px` waves or carving dark moats around bright filaments!
     3. For non-MARS `SII`, stitch locked via `solutionReferencePath` (`frameGradientCorrection: "gc"` when individual panels have curved flat/moonlight bowls), crop identically across all three filters, and apply a **4-parameter harmonic bilinear surface** (`z(u,v) = a + b*u + c*v + d*u*v`, $\nabla^2 z = 0$) fitted to `16–24` outer-border dark-sky medians on **all three channels** (`Ha`, `OIII`, `SII`) to eliminate any residual opposite corner tilts.
3. **Sparse / compact-target mosaics (galaxies, isolated clusters, compact nebulae):**
   - **Never enable MGC `edgeCorrection` on individual panels:** Panel edges are interior mosaic seams; small edge scales model crossing structures as gradients.
   - Prefer stitching with `frameGradientCorrection: "none"` first and running **global** `SPFC + MARS MGC` (`scale: 1024-2048`, `mgcEdgeCorrection: false` or conservative `true` only if verified clean on an aggressively stretched linear X-ray check).

## 3. Per-Panel Linear Noise-Floor Equalization (Eliminating Noise-Pattern & Stretch Seams)

When mosaic panels are captured across multiple nights with different moon phase, transparency, or subframe counts, one panel can easily have `1.5x–2.0x` higher background `noiseMRS` than its neighbors. Stitching raw unequal-noise panels causes **two distinct panel-visibility artifacts**:

1. **Direct noise-texture step along the seam:** `AstrometricRegistration`'s multiscale starlet blender transitions the finest detail scale (`scale 0`, 1–2 px) over only a few pixels along the Voronoi seam. Running one uniform `NoiseXTerminator` pass *after* stitching scales every panel by the same factor, preserving the `2x` noise-ratio jump right across the seam!
2. **Noise-broadened background brightness/color step after stretching:** Stretching a panel whose noise distribution is `2x` wider clips more of its lower tail while lifting its upper tail—creating a bright/tinted rectangular panel footprint even when linear medians matched!

### Exact Closed-Form Equalization Procedure (Run in Phase 4 Before Stitching)

1. Measure `noiseMRS` on every `1.0x` solved panel master of each filter.
2. If `max(noiseMRS) / min(noiseMRS) <= 1.20`, skip per-panel denoise and proceed to stitching.
3. If `max(noiseMRS) / min(noiseMRS) > 1.20`:
   - Choose a shared linear noise floor per filter: `targetNoise = 0.48 * min(noiseMRS)` (within `0.45–0.50x` of the cleanest panel).
   - Linear `NoiseXTerminator` obeys `noise_after ≈ noise_before * (1 - denoise)` to within `~1%`. Compute exact per-panel `denoise = clamp(1 - targetNoise / noise_before, 0.35, 0.85)`.
   - Keep `detail` **identical across all panels of a filter** (e.g., `0.14` for `Ha`/`OIII`, `0.12` for `SII`) so high-frequency micro-texture matches seamlessly.
   - Verify every panel's post-NXT `noiseMRS` lands within `±5%` of `targetNoise` (typically `±1%` on the first pass). Never guess `denoise` by hand—overshooting the noisiest panel flips the step upside down (making that panel visibly smoother than its neighbors).
   - Preserve the panel's astrometric solution (`copyAstrometricSolution` if needed) when saving the equalized `1.0x` master, and stitch with `equalizeTexture: false`.

## 4. Shared Per-Panel Distortion-Spline WCS

Because Phase 3 registers every filter of Panel `k` onto Panel `k`'s single centered reference frame and Phase 4 applies identical crop and `1.0x` downsample margins across filters:
- Solve only the richest star-field filter of Panel `k` (`Ha` or `L`) with `plate_solve(distortionCorrection: true)`—preferring local `Gaia DR3/SP (XPSD)` in crowded Milky Way regions where online VizieR queries can time out or flood RANSAC.
- Copy that exact astrometric solution + 2D surface spline (`copyAstrometricSolution`) directly onto the panel's sibling filters (`OIII`, `SII` or `R`, `G`, `B`). This prevents faint-channel solve failures and guarantees sub-millipixel co-registration between channels during `AstrometricRegistration`.

## 5. Fallback Engine (PixInsight 1.9.5 Without `AstrometricRegistration`)

If `get_capabilities` reports `hasAstrometricRegistration: false`:
1. Solve every `1.0x` panel master with `plate_solve(distortionCorrection: true)`.
2. Reproject all panels per filter onto a common canvas with `MosaicByCoordinates` (keeping identical projection, center, resolution, and dimensions across filters; verify with `StarAlignment` onto the `Ha`/`L` mosaic if needed).
3. Trim `2-5 px` of fractional interpolation border off each registered tile (`TrimMosaicTile`) so edges are exact `0.0`.
4. Stitch using either:
   - **`PhotometricMosaic`** (if installed): stitch two adjacent panels at a time into rows/columns first (e.g. `P1+P2 -> Row1`, `P3+P4 -> Row2`), then merge rows (`Row1+Row2 -> Final`).
   - **`stitch_mosaic(engine: "gradient_merge_mosaic")`**: `gmmCombination: "Overlay"`, `gmmShrinkRadius: 1-3`, `gmmFeatherRadius: 15-40`. Match panel pedestals with `linear_fit` or `DNA_LinearFit` first if severe steps exist.

## 6. Seam, Cutout X-Ray & Neutral-Sky QA Checklist

Inspect stretched previews (`export_preview`) and quadrant statistics before and after post-processing:
- **Linear X-ray cutout check (Phase 6, before stretching):** Export an aggressively stretched (`targetBg: 0.28`, `clip: -2.2`) full-frame preview of **each individual linear channel** (`Ha`, `OIII`, `SII` or `R`, `G`, `B`). Confirm zero dark holes/moats adjacent to bright filaments and flat 4-quadrant medians (typically within `~0.2–0.4x MAD` after harmonic bilinear flattening).
- **`1:1` per-channel linear seam parity crops:** Inspect STF-stretched `1:1` crops straddling every seam boundary in each linear channel and verify cross-seam `MAD` and `noiseMRS` ratios stay within `0.90–1.15` with zero texture steps.
- **Final color-neutral background & boosted X-ray check (Phase 7):** Avoid `RangeSelection` masks for background desaturation or `SCNR` on large mosaics (even 60 px feathering is `0.5%` of an 11k px frame and creates visible contour borders and mask islands); use a continuous pixel-wise $C^1$ Hermite smoothstep blend in `PixelMath` plus unmasked uniform `NXT v3` and multi-zone `R = G = B` dark-sky alignment. Measure corner dark-sky RGB medians and inspect a contrast/saturation-boosted full-frame check to confirm zero blue/red background blotches and zero contour borders.
- **`1:1` seam intersections & bright seam stars:** Pan across each 4-panel junction and bright seam star; verify continuous filaments, round cores, symmetric halos, and zero doubled or pinched stars.
