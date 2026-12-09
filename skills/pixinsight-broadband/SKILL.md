---
name: pixinsight-broadband
description: End-to-end broadband OSC, Mono LRGB, and HaLRGB astrophotography processing in PixInsight via pixinsight-mcp, using LocalNormalization, 2x/CFA Drizzle, BXT Correct-Only before SPCC, exact 1.0x IntegerResample, ArcsinhStretch + GHS color-preserving stretches, stretched StarNet2 unscreen, non-linear LRGBCombination, Ha continuum injection, and NoiseXTerminator v3 color/frequency separation. Use when calibrating, stacking, or post-processing broadband (OSC, RGB, LRGB, or HaLRGB) galaxies, reflection nebulae, dark dust/IFN, or star clusters in PixInsight.
---

# PixInsight Broadband Workflow

Process broadband **OSC**, **Mono LRGB**, and **HaLRGB** data in PixInsight 1.9.5+ using `pixinsight-mcp` tools.

## Guardrails

- **Check capabilities first:** Call `ping_pixinsight` and `get_capabilities`. Use `StarNet2` (`mode: "starnet2"`) or `StarXTerminator` when installed; fall back to native `StarMask` only if neither is available.
- **Protect source data:** Write all intermediates and exports to a separate output folder. Never overwrite raw frames or pre-integrated masters.
- **Clone before mutating:** Call `clone_image` before destructive steps (`run_bxt`, `color_calibrate`, `stretch_image`, `enhance_detail`, `run_nxt`, `apply_curves`). Roll back with `restore_clone` if artifacts appear.
- **Keep SPCC ordering strict:** Always run `run_bxt(correctOnly: true)` **before** `plate_solve` and `color_calibrate(method: "spcc")`, and run full deconvolution `run_bxt(correctOnly: false)` **after** SPCC while still linear.
- **Gate every milestone:** Check `get_image_statistics` (target sky `0.08-0.12`, zero highlight clipping) and inspect `export_preview` across **full frame** plus `1:1` crops of **target core**, **bright stars**, and **dark sky / corners**.
- **Write a replayable history sidecar (HARD REQUIREMENT):** Every completed run MUST write a human-replayable sidecar file (`<output_stem>.history.md`, alongside the final `.xisf`/`.jpg`) recording the complete ordered tool and PixInsight process history with all exact parameters. Do not consider a run complete until this sidecar exists and matches the final image.

## Workflow Checklist

```text
Broadband Progress:
- [ ] Phase 1: Capability check, dataset scan & target class selection
- [ ] Phase 2: Calibration, subframe grading & 2x (or CFA) Drizzle stack
- [ ] Phase 3: Linear crop, gradient removal, BXT Correct-Only -> SPCC -> BXT Sharpen & 1.0x resample
- [ ] Phase 4: SNR-aware linear NXT, color-preserving initial stretch & StarNet2 unscreen
- [ ] Phase 5: Starless stretch, non-linear LRGB / HaRGB combine & masked color balance
- [ ] Phase 6: Target-matched detail (core HDR or silky anti-crunch), sky cleanup & NXT v3
- [ ] Phase 7: SPCC star polish, protected-screen reblend, 1:1 QA & history sidecar
```

### Phase 1: Capability Check & Scan

1. Call `ping_pixinsight`, `get_capabilities`, and `list_open_images`.
2. For raw data, call `scan_raw_dataset` (`includeFilePaths: true`) to verify OSC Bayer pattern or L/R/G/B/Ha frame counts, flats, and exposure-matched darks.
3. Match the target class in [reference/target-playbooks.md](reference/target-playbooks.md).

### Phase 2: Calibration, Grading & Drizzle Stack

Follow exact settings in [reference/preprocessing-broadband.md](reference/preprocessing-broadband.md):

1. Build master bias/dark/flats (`calibrate_frames` + `integrate_calibration_master`).
2. Calibrate lights (`pedestal: 100` for faint IFN/Ha, `0-100` for bright broadband) and run `cosmetic_correction` (`cfa: true` for undebayered OSC).
3. Grade frames with `measure_subframes`; reject worst FWHM/eccentricity/cloud outliers and pick the sharpest `L` (or `OSC`) frame as the global alignment reference.
4. Run `align_and_integrate` (`useLocalNormalization: true`, `generateDrizzleData: true`, `rejection: "ESD"`, `distortionCorrection: true`) and `drizzle_integrate` (`scale: 2.0`, `dropShrink: 0.90`, `enableCFA: true` for undebayered OSC or `false` for mono/debayered).

### Phase 3: Linear Prep, SPCC, BXT & 1.0x Downsample

1. Open masters (`OSC`, or `L`, `R`, `G`, `B`, optional `Ha`). If starting from pre-integrated stacks, run `align_masters` onto `L` (or `R`) first.
2. Run synchronized `crop_image` across all views to remove dithering/registration edges.
3. Combine linear `R`, `G`, `B` via `combine_channels` (`mode: "rgb"`) for mono LRGB.
4. Remove linear gradients with `remove_gradient` (`method: "gc"` for isolated galaxies; sparse `method: "dbe"` or degree-1 `abe` for wide IFN/dark dust so real dust is not subtracted).
5. Run linear deconvolution and photometric color calibration in exact order:
   - `run_bxt` (`correctOnly: true`) on `RGB`/`OSC` (and `L`).
   - `plate_solve` + `color_calibrate` (`method: "spcc"`, `whiteReference: "Average Spiral Galaxy"`, `backgroundNeutralization: true`) on `RGB`/`OSC`.
   - `run_bxt` (`correctOnly: false`, `sharpenStars: 0.25`, `sharpenNonstellar: 0.40-0.50`, `adjustStarHalos: -0.10`) on `RGB`/`OSC` and `L`.
6. If `2x` drizzled, downsample to exact `1.0x` via `resample_image` (`method: "integer_downsample"`, `factor: 2`, `downsamplingMode: "Average"`) and save linear checkpoints.

### Phase 4: Linear NXT, Color-Preserving Stretch & StarNet2

Follow [reference/color-and-stretching.md](reference/color-and-stretching.md):

1. Apply SNR-aware linear `run_nxt` (`L`: `0.35-0.45`, `RGB`/`OSC`: `0.45-0.55`, `detail: 0.08-0.12`).
2. Apply an early color-preserving stretch on `RGB`/`OSC` (`stretch_image`, `method: "arcsinh"`, `arcsinhFactor: 15-25`, followed by gentle `ghs` to `median ~ 0.10`) to lock in star and galaxy core hues; stretch `L` gently with `ghs` to `median ~ 0.10`.
3. Run `extract_stars` (`mode: "starnet2"`, **`linearData: false`** so `unscreen: true`) on `RGB`/`OSC` (and `L` if Mono LRGB). Preserve the extracted SPCC RGB stars view for Phase 7.

### Phase 5: Starless Stretch, LRGB / HaRGB Combine & Color

1. Apply secondary starless `stretch_image` (`method: "ghs"`) on starless `RGB` (modest, color-rich) and starless `L` (deeper, `ghsHP: 0.78-0.88` to protect galaxy cores).
2. Run smooth starless `remove_gradient` (`method: "dbe"`, `dbeSmoothing: 0.85`) if localized corner gradients remain.
3. For Mono LRGB, fold starless `L` into starless `RGB` via `combine_channels` (`mode: "lrgb"`, `lightnessWeight: 0.45-0.50`, `saturationWeight: 0.42-0.48`).
4. For HaLRGB, subtract scaled Red continuum from starless `Ha` (`run_pixelmath`) and inject via `combine_channels` (`mode: "hargb"`, `haStrength: 0.30-0.50`).
5. Apply subtle `remove_green_cast` (`amount: 0.30-0.50`) if any green tint remains, then attach a strict background-zeroed `RangeSelection` mask (`lowLimit - fuzziness > skyMedian`) before `color_saturation` or `apply_curves` (`saturation`).

### Phase 6: Target-Matched Detail, Sky Cleanup & NXT v3

1. **Galaxies:** Use a tight bright-core mask (`lowLimit: 0.38`, `blurSigma: 18`) for `HDRMT` (`5-6` layers, `50-65%` blend) + moderate `LHE` (`r=96-144`, `0.15-0.20`).
2. **Reflection / Dark Dust / IFN (anti-crunch):** Skip `HDRMT` and fine `LHE`; use at most one light broad `LHE` (`r=220`, `contrastLimit: 1.35`, `amount: 0.12`).
3. Invert the nebula/galaxy mask to gently neutralize background sky chroma (`apply_curves`, `channel: "saturation"`), remove mask, shape final contrast with an **RGB (`K`)** curve (never RGB coordinates on CIE `L*`), and finish with 2-iteration NXT v3 (`enableColorSeparation: true`, `enableFrequencySeparation: true`, `denoiseColor: 0.95`, `denoiseIntensityLowFreq: 0.25-0.30`).

### Phase 7: Star Polish, Reblend & 1:1 QA

1. Keep SPCC-calibrated RGB stars natural: gentle `apply_curves` (`saturation`) boost and light `remove_green_cast(0.20)` only if needed (avoid aggressive magenta removal that strips real K/M red-giant color).
2. Reblend with `blend_stars` (`mode: "protected_screen"`, `strength: 0.90-1.0`, `coreProtection: 0.20-0.30`).
3. Inspect `get_image_statistics` and `export_preview` for full frame plus `1:1` crops of **core**, **bright stars**, and **dark sky / corners**, then save final `.xisf`/`.jpg` via `save_image`.
4. Write the required processing history sidecar (`<output_stem>.history.md`) alongside the final image and verify every step matches the exact parameters used to produce the final output.

## Processing History Sidecar (Required)

Every finished run MUST produce `<output_stem>.history.md` next to the final image (e.g., `M101_Final_RGB.history.md` next to `M101_Final_RGB.xisf`) so a human can replay the workflow step-by-step in PixInsight without the agent.

Include:
1. **Run Metadata:** Date, target, PixInsight version, pixel scale, source directory, kept/rejected frame counts per filter, alignment reference frame, and final output paths + channel statistics.
2. **Ordered Replay Steps (1..N):** Every step that contributed to the final image, in exact execution order:
   - **PixInsight Process Name** (and `pixinsight-mcp` tool name)
   - **Target View(s)** and **Active Mask** (`none`, `<maskId>`, or `<maskId> (inverted)`)
   - **Exact Parameters:** Every numeric value, enum, curve control-point list (`[[x,y], ...]`), DBE sample coordinates, mask settings, PixelMath expression, or custom PJSR block. Never use vague placeholders like "gentle curve" or "default settings".
   - **Key Post-Step Check (when measured):** Resulting sky median/MAD or alignment RMS.
3. **Clean Replay Sequence:** Exclude rolled-back or discarded experiments from the main numbered steps (optionally summarize notable retries or caveats in a separate **Notes** section at the bottom).
