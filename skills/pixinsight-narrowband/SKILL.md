---
name: pixinsight-narrowband
description: End-to-end narrowband SHO and HOO astrophotography processing in PixInsight via pixinsight-mcp, using LocalNormalization, 2x Drizzle, linear BlurXTerminator, exact 1.0x IntegerResample, StarNet2 star separation, iterative GHS, palette mapping, and NoiseXTerminator v3 color/frequency separation. Use when calibrating, stacking, or post-processing mono narrowband (Ha, OIII, SII) data in PixInsight.
---

# PixInsight Narrowband Workflow

Process mono narrowband data (`Ha`, `OIII`, `SII`) in PixInsight 1.9.5+ using `pixinsight-mcp` tools.

## Guardrails

- **Check capabilities first:** Call `ping_pixinsight` and `get_capabilities`. Use `StarNet2` when installed (`mode: "starnet2"`); fall back to native `StarMask` only if no star-removal plugin exists.
- **Protect source data:** Write all calibration, drizzle, and export files to a separate output directory. Never overwrite raw subframes.
- **Clone before mutating:** Call `clone_image` before destructive steps (`run_bxt`, `stretch_image`, `enhance_detail`, `run_nxt`, `apply_curves`, `color_saturation`). Roll back with `restore_clone` if artifacts appear.
- **Gate every milestone:** Run `get_image_statistics` (target background `0.08-0.13`, zero highlight clipping) and inspect `export_preview` across **full frame** plus `1:1` crops of **nebula core**, **bright stars**, and **dark sky / corners** before finalizing.
- **Support two modes:** In **Interactive Assist** mode, pause and show previews after each phase. In **Full-Run** mode, execute end-to-end and pause only on palette selection (Foraxx SHO vs. Classic SHO vs. HOO) unless the user pre-selected one.

## Workflow Checklist

Copy this checklist and check off each phase as you verify its gate:

```text
Narrowband Progress:
- [ ] Phase 1: Capability check & dataset scan
- [ ] Phase 2: Master calibration, subframe grading & 2x Drizzle stack
- [ ] Phase 3: Linear cleanup, 2-pass BXT & exact 1.0x IntegerResample
- [ ] Phase 4: Gentle linear NXT & star separation
- [ ] Phase 5: Starless iterative GHS, palette combine & selective color
- [ ] Phase 6: Masked HDRMT, two-scale LHE & NXT v3 color/frequency denoise
- [ ] Phase 7: Star color cleanup, protected-screen reblend & final QA
```

### Phase 1: Capability Check & Scan

1. Call `ping_pixinsight`, `get_capabilities`, and `list_open_images`.
2. For raw subframes, call `scan_raw_dataset` to confirm per-filter light/flat counts, dark exposure matches (`darksByExposureSec`), and bias/superbias files.
3. Match the target type in [reference/target-playbooks.md](reference/target-playbooks.md).

### Phase 2: Calibration, Grading & 2x Drizzle

Follow exact thresholds and parameters in [reference/preprocessing-drizzle.md](reference/preprocessing-drizzle.md):

1. Build per-filter bias-calibrated master flats (`calibrate_frames` + `integrate_calibration_master`).
2. Calibrate all lights (`pedestal: 100`) and run `cosmetic_correction`.
3. Grade lights per filter with `measure_subframes`; reject worst FWHM/eccentricity outliers and select the sharpest `Ha` frame as the global alignment reference.
4. Run `align_and_integrate` (`generateDrizzleData: true`, `useLocalNormalization: true`, `rejection: "ESD"`, `distortionCorrection: true`) and `drizzle_integrate` (`scale: 2.0`, `dropShrink: 0.90`) per channel.

### Phase 3: 2x Linear Prep, BXT & 1.0x Downsample

1. Open all `2x` drizzled masters (`Ha`, `OIII`, `SII`).
2. Run synchronized `crop_image` across all channels to trim dithering edges.
3. Run `remove_gradient` (`method: "gc"`) on each channel.
4. Run two-pass linear `run_bxt` on each `2x` master:
   - Pass 1: `correctOnly: true` (fixes optical aberrations).
   - Pass 2: `correctOnly: false`, `sharpenStars: 0.25`, `sharpenNonstellar: 0.45`, `adjustStarHalos: -0.15`.
5. Downsample each master to exact `1.0x` with `resample_image` (`method: "integer_downsample"`, `factor: 2`, `downsamplingMode: "Average"`). Save the `1.0x` linear masters as a checkpoint.

### Phase 4: SNR-Aware Linear NXT, Initial Stretch & StarNet2 Unscreen

1. Apply SNR-aware linear `run_nxt` to each `1.0x` master (`denoise: 0.40-0.45` on strong `Ha`, `0.50` on `OIII`, `0.65-0.75` on faint `SII`) so noisy channels do not turn into background blotches when stretched.
2. Apply a gentle initial `stretch_image` (`method: "ghs"`) on each stars-included master to bring background medians to `~0.10` with natural, full-size Gaussian star profiles.
3. Run `extract_stars` (`mode: "starnet2"`, **`linearData: false`** so `unscreen: true`) on each stretched master. Avoid `linearData: true` with `StarNet2`, which leaves star halos and diffraction spikes in the starless image.
4. Run smooth starless `remove_gradient` (`method: "dbe"`, `dbeSmoothing: 0.85`, perimeter/corner samples outside the nebula halo) on each starless channel if any localized corner gradient remains.
5. Combine the already-stretched unscreened star layers (`Ha` + `OIII` HOO-style blend or `SHO` if `SII` is clean) into `Stars_Clean` for Phase 7.

### Phase 5: Starless Stretch, Palette & Green-Cast Color Balance

Follow [reference/ghs-and-palettes.md](reference/ghs-and-palettes.md):

1. Apply secondary starless-only `stretch_image` (`method: "ghs"`) passes (`ghsHP: 0.75-0.82` on bright cores) to lift faint outer shells while keeping low-SNR `SII` restrained.
2. Combine into `sho_foraxx` (default dynamic Hubble), `sho` (classic Hubble), or `hoo`, optionally fold `synthetic_luminance` via `mode: "lrgb"`, and run one final smooth starless `remove_gradient` (`method: "dbe"`, `dbeSmoothing: 0.88`) if corners differ by `> 0.005`.
3. Remove excess green cast with `remove_green_cast` (`amount: 0.60-0.65`, `average_neutral`).
4. Build a strict **background-zeroed** `RangeSelection` nebula mask (`lowLimit: 0.135`, `fuzziness: 0.035` on a `0.095` sky so sky is `0.000` while faint outer shells stay inside the mask), attach it, and refine color with `apply_curves` (`green`, `red`, `blue`, `hue`) + `color_saturation`. Remove mask before running light `clean_star_color` (`0.20`) if any magenta tint appears.

### Phase 6: Core HDR Compression, Sky Desaturation & NXT v3

1. Build a tight **bright-core** `RangeSelection` mask (`lowLimit: 0.36`, `fuzziness: 0.22`, `blurSigma: 20`) to compress glaring cores without touching outer shells: run `enhance_detail` (`method: "hdrmt"`, `numberOfLayers: 5`, blended `65%` with clone) and core `enhance_detail` (`method: "lhe"`, `radius: 48`, `amount: 0.22`).
2. Switch to the full nebula mask for broad `LHE` (`radius: 144`, `amount: 0.20`), then invert the mask (dark sky only) and reduce sky saturation gently (`apply_curves`, `channel: "saturation"`).
3. Remove mask, balance core vs. outer halo with an **RGB (`K`)** curve (`apply_curves`, `channel: "rgb"`—never use RGB values on CIE `L*`, which lifts sky gray!), and run 2-iteration NXT v3 (`denoiseColor: 0.95`, `denoiseIntensityLowFreq: 0.25`, `frequencyScale: 8.0`).

### Phase 7: Star Cleanup, Reblend & 1:1 QA

1. Remove residual narrowband star tint with `clean_star_color` (`scnrAmount: 0.65-0.85`, `saturationBoost: 0.10-0.15`).
2. Reblend onto the starless image using `blend_stars` (`mode: "protected_screen"`, `strength: 0.90-0.95`, `coreProtection: 0.20-0.35`).
3. Verify `get_image_statistics` and inspect `export_preview` for full frame plus `1:1` crops of **core**, **bright stars** (no halos/pinpricks), and **dark sky** (no color blotches), then save final `.xisf`/`.jpg` with `save_image`.
