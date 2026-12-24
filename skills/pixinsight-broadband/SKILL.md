---
name: pixinsight-broadband
description: End-to-end broadband OSC, DSLR / mirrorless raw, Mono LRGB, and HaLRGB astrophotography processing in PixInsight via pixinsight-mcp, using LocalNormalization, 2x/CFA Drizzle, BXT Correct-Only, MARS MultiscaleGradientCorrection (SPFC + MGC when MARS covers the target, falling back to edge-pinned DBE), SPCC, exact 1.0x IntegerResample, ArcsinhStretch + GHS color-preserving stretches, and NoiseXTerminator v3. Use when calibrating, stacking, or post-processing broadband (OSC, RGB, LRGB, HaLRGB, or DSLR) galaxies, reflection nebulae, dark dust/IFN, or star clusters in PixInsight.
---

# PixInsight Broadband Workflow

Process broadband **OSC** (cooled astronomy cameras), **DSLR / mirrorless raw**, **Mono LRGB**, and **HaLRGB** data in PixInsight 1.9.5+ using `pixinsight-mcp` tools.

## Guardrails

- **Check capabilities first:** Call `ping_pixinsight` and `get_capabilities`. Check `marsDatabases`, `gaiaDr3SpFiles`, and `recommendedGradientWorkflow` (`"mgc_mars"` vs `"dbe"`). Use `StarNet2` (`mode: "starnet2"`) or `StarXTerminator` when installed; fall back to native `StarMask` only if neither is available.
- **Protect source data:** Write all intermediates and exports to a separate output folder. Never overwrite raw frames or pre-integrated masters.
- **Clone before mutating:** Call `clone_image` before destructive steps (`run_bxt`, `color_calibrate`, `stretch_image`, `enhance_detail`, `run_nxt`, `apply_curves`). Roll back with `restore_clone` if artifacts appear.
- **Keep SPCC ordering strict:** Always run `run_bxt(correctOnly: true)` **before** `plate_solve` and `color_calibrate(method: "spcc")`, and run full deconvolution `run_bxt(correctOnly: false)` **after** SPCC while still linear.
- **Gate every milestone:** Check `get_image_statistics` (target sky `0.08-0.12`, zero highlight clipping) and inspect `export_preview` across **full frame** plus `1:1` crops of **target core**, **bright stars**, and **dark sky / corners**.
- **Write a replayable history sidecar (HARD REQUIREMENT):** Every completed run MUST write a human-replayable sidecar file (`<output_stem>.history.md`, alongside the final compressed `.xisf`, lossless `.png`, and `.jpg`) recording the complete ordered tool and PixInsight process history with all exact parameters. Do not consider a run complete until this sidecar exists and matches the final image.

## Workflow Checklist

```text
Broadband Progress:
- [ ] Phase 1: Capability check, dataset scan & target class selection
- [ ] Phase 2: Calibration, subframe grading & 2x (or CFA) Drizzle stack
- [ ] Phase 3: Linear crop, gradient removal, BXT Correct-Only -> SPCC -> BXT Sharpen & 1.0x resample
- [ ] Phase 4: Single linear NXT, restrained direct stretch & optional star separation
- [ ] Phase 5: Optional LRGB / HaRGB combine & range-masked color
- [ ] Phase 6: Restrained detail, sky chroma neutralization & chroma-only finish
- [ ] Phase 7: SPCC star polish, protected-screen reblend, 1:1 QA & history sidecar
```

### Phase 1: Capability Check & Scan

1. Call `ping_pixinsight`, `get_capabilities`, and `list_open_images`. Call `start_log_run` with a target `label` (and optional `mirrorPath` inside the output directory, e.g. `<output_dir>/<target>.invocations.jsonl`) so the MCP invocation log isolates this target.
2. For raw data, call `scan_raw_dataset` (`includeFilePaths: true`) to verify OSC Bayer pattern or L/R/G/B/Ha frame counts, flats, and exposure-matched darks.
3. Pick the **data type branch** (mono, cooled OSC, or DSLR / mirrorless raw) from the file types and headers, as in [reference/preprocessing-broadband.md](reference/preprocessing-broadband.md) section 2. The branch sets bias/dark handling, `cosmetic_correction` CFA mode, drizzle settings, and the SPCC camera curves.
4. Match the target class in [reference/target-playbooks.md](reference/target-playbooks.md). If a comet or asteroid may be in the field, also follow playbook 4.

### Phase 2: Calibration, Grading & Drizzle Stack

Follow exact settings in [reference/preprocessing-broadband.md](reference/preprocessing-broadband.md):

1. Build master bias/dark/flats (`calibrate_frames` + `integrate_calibration_master`) per the data type branch. DSLR: ISO-matched bias with its median at the camera black level; darks only if temperature-matched.
2. Calibrate lights (`pedestal: 100` for faint IFN/Ha, `0-100` for bright broadband) and run `cosmetic_correction` (`cfa: true` for undebayered OSC and DSLR raw).
3. Grade frames with `measure_subframes`; reject worst FWHM/eccentricity/cloud outliers and pick the sharpest `L` (or `OSC`) frame as the global alignment reference.
4. Run `align_and_integrate` (`useLocalNormalization: true`, `generateDrizzleData: true`, `rejection: "ESD"`, `distortionCorrection: true`). If the result lists `failedFrames`, read the reasons and retry with `noiseReductionFilterRadius: 2-4` (noisy DSLR frames) before rejecting frames.
5. Run `drizzle_integrate` (`scale: 2.0`, `dropShrink: 0.90` when undersampled; `scale: 1.0`, `dropShrink: 1.0` for well-sampled OSC/DSLR data; `enableCFA: true` for OSC/DSLR CFA drizzle or `false` for mono/debayered). CFA drizzle needs real dithering (scattered offsets of several pixels), not 1-2 px drift.
6. **OSC/DSLR gate:** Run `check_bayer_pattern` on the drizzle stack and on the debayered stack. If only the drizzle stack shows `patternDetected`, continue with the debayered stack.

### Phase 3: Linear Prep, MARS MGC / DBE, SPCC, BXT & 1.0x Downsample

1. Open masters (`OSC`, or `L`, `R`, `G`, `B`, optional `Ha`). If starting from pre-integrated stacks, run `align_masters` onto `L` (or `R`) first.
2. Run synchronized `crop_image` across all views to remove dithering/registration edges.
3. Combine linear `R`, `G`, `B` via `combine_channels` (`mode: "rgb"`) **before** gradient removal on mono RGB/LRGB. Never run `GradientCorrection` on separate `R`, `G`, `B` channels before combining, which introduces channel-mismatched radial color ripples.
4. Run `run_bxt` (`correctOnly: true`) on `RGB`/`OSC` (and real `L` if present) **before** astrometric/photometric steps.
5. Run `plate_solve` on `RGB`/`OSC` (and real `L` if present) and inspect `marsCoverage` in the returned JSON. Pass explicit SPFC/SPCC filter and QE curve names for the data type branch ([reference/color-and-stretching.md](reference/color-and-stretching.md) section 1.5):
   - **Preferred path — MARS covers target (`marsCoverage.covered === true` and matching `R/G/B` filters exist, plus local Gaia DR3/SP is configured):**
     1. Run `flux_calibrate` (`SpectrophotometricFluxCalibration`, `narrowbandMode: false`, `generateGraphs: false`).
     2. Run `remove_gradient` (`method: "mgc"`, `useMars: true`, `scale: 384`, `mgcEdgeCorrection: true` for galaxies/fields, or `scale: 512` for wide diffuse nebulae/IFN). Because MGC compares against the MARS reference survey, it removes both edge ramps and central color domes without eating faint tidal arms or IFN.
     3. Run `color_calibrate` (`method: "spcc"`, `whiteReference: "Average Spiral Galaxy"`, `backgroundNeutralization: true`).
   - **Fallback path — MARS not installed or target outside MARS sky coverage (e.g., southern sky):**
     1. Run `remove_gradient` (`method: "dbe"`, edge-pinned perimeter samples at `0.006..0.994`, nudged off bright stars and target galaxies) on the combined linear `RGB`/`OSC` (and real `L` if present).
     2. Run `color_calibrate` (`method: "spcc"`, `whiteReference: "Average Spiral Galaxy"`, `backgroundNeutralization: true`), or native `BackgroundNeutralization` + `ColorCalibration` (`structureDetection: true`) if plate solve cannot reach Gaia catalogs.
6. Run full linear deconvolution `run_bxt` (`correctOnly: false`, `sharpenStars: 0.20-0.25`, `sharpenNonstellar: 0.35-0.45`, `adjustStarHalos: -0.05 to -0.10`) on `RGB`/`OSC` and real `L`.
7. If `2x` drizzled, downsample to exact `1.0x` via `resample_image` (`method: "integer_downsample"`, `factor: 2`, `downsamplingMode: "Average"`) and save linear checkpoints.

### Phase 4: Single Linear NXT, Restrained Stretch & Optional Star Separation

Follow [reference/color-and-stretching.md](reference/color-and-stretching.md):

1. Apply **one** clean standard linear `run_nxt` pass (`denoise: 0.65-0.75`, `detail: 0.12-0.18`, `iterations: 1`, without frequency split) while linear so photon noise cleans smoothly without mottled "worm" artifacts.
2. **Do not synthesize a fake `L` from pure RGB** for `LRGBCombination` when no dedicated Luminance filter exists—stretching a synthetic `L` adds noise without adding SNR.
3. **Measure, then stretch to targets** (see [reference/color-and-stretching.md](reference/color-and-stretching.md) section 2.4). Measure the linear sky, sky MAD and target radial profiles with `run_script`, then stretch in two stages:
   - **Stage 1, sky-limited global stretch:** `stretch_image` arcsinh with `shadowsClipping` (black point) at about sky - 8 x MAD, then `stretch_image` ht with shadows/midtones fitted to the measured arcsinh output so the sky lands at `0.10-0.12` with sky `MAD <= 0.015` and cores below `0.95`.
   - **Stage 2, target lift:** through a sky-zeroed `range` mask, apply an RGB (`K`) curve that lifts the target body. Typical galaxy targets in the final sRGB image: faint disks and arms `0.35-0.50`, inner disk `0.65-0.75`, cores `<= 0.93`. Check them with the same measurement.
   - A single GHS with the symmetry point at the sky level keeps the sky right but leaves galaxies dim (measured on the Leo Triplet: arms 0.19, faint disk 0.16). Never overshoot the sky to `0.18+` and crush it back with steep curves.
4. **Star separation policy:** On crowded starfields (Milky Way nebulae), extract stars with `StarXTerminator` (`unscreen: true`) or `StarNet2` (`linearData: false`). On sparse wide-field galaxies (e.g., M101), **prefer direct stars-included GHS with highlight protection (`HP: 0.75-0.82`)** unless `StarXTerminator` is verified clean—`StarNet2` frequently leaves round star-halo ghosts and chews up compact H-II knots in spiral arms.

### Phase 5: Optional LRGB / HaRGB Combine & Masked Color

1. Only if dedicated `L` frames exist, stretch starless `L` gently (`ghsHP: 0.78-0.88`, `MAD <= 0.015`) and fold into `RGB` via `combine_channels` (`mode: "lrgb"`, `lightnessWeight: 0.45-0.50`, `saturationWeight: 0.42-0.48`).
2. For HaLRGB, subtract scaled Red continuum from `Ha` (`run_pixelmath`) and inject via `combine_channels` (`mode: "hargb"`, `haStrength: 0.30-0.50`).
3. **Target mask:** `create_mask` with `maskType: "range"`, `lowLimit` at sky median + 3 x sky MAD of the stretched image, `fuzziness: 0.08`, `smoothness: 12`, `blurSigma: 8-10` (the blur prevents sharp rings around companion galaxies). Check that the mask is about 0 on the sky. Do not use `maskType: "luminance"` for this: it is the raw L* channel, so the sky keeps about 0.3-0.4 weight.
4. Attach the mask before `color_saturation` or `apply_curves` (`saturation`).
5. **Green check by measurement:** Measure the sky-subtracted R/G/B ratios in several target regions. Only if green is the highest channel in all of them, apply `remove_green_cast` (`amount: 0.30-0.50`, `average_neutral`) **through the target mask**. Unmasked SCNR clips green sky noise and turns the sky magenta (measured: G 0.113 vs R/B 0.116). Opinions on SCNR after SPCC differ (it can hide a real hue), so keep the amount at or below 0.5 and record the measured ratios.

### Phase 6: Restrained Detail, Sky Chroma & Finishing

1. **Avoid over-processing and mottling:** Do **not** stack multiple `NXT` passes or apply `LHE` to delicate galaxy arms. Reserve tight-core `HDRMT` (`5-6` layers, `25-40%` blend) only if the nucleus approaches clipping.
2. Invert the target mask to gently neutralize faint residual sky chroma (`apply_curves`, `channel: "saturation"`), remove mask, and shape final contrast gently with an **RGB (`K`)** curve (never RGB coordinates on CIE `L*`).
3. If any residual color speckle remains after stretching, apply at most **one** chroma-only `run_nxt` finish (`enableColorSeparation: true`, `enableFrequencySeparation: false`, `denoiseColor: 0.60-0.70`, `denoiseIntensity: 0.08-0.12`, `iterations: 1`).

### Phase 7: Star Polish, Reblend & 1:1 QA

1. Keep SPCC-calibrated RGB stars natural: gentle `apply_curves` (`saturation`) boost and light `remove_green_cast(0.20)` only if needed (avoid aggressive magenta removal that strips real K/M red-giant color).
2. Reblend with `blend_stars` (`mode: "protected_screen"`, `strength: 0.90-1.0`, `coreProtection: 0.20-0.30`).
3. Inspect `get_image_statistics` and `export_preview` for full frame plus `1:1` crops of **core**, **bright stars**, and **dark sky / corners**, then save the final master as compressed `.xisf` (`save_image(..., compression: "zstd+sh")`), lossless `.png`, and web-ready `.jpg` via `save_image`.
4. Call `get_session_log` (`format: "markdown"`, `mutatingOnly: true`, plus `format: "json"` if you need measured statistics from read-only steps) and write the required processing history sidecar (`<output_stem>.history.md`) alongside the final image, verifying every step against the recorded MCP invocation log.

## Processing History Sidecar (Required)

Every finished run MUST produce `<output_stem>.history.md` next to the final image (e.g., `M101_Final_RGB.history.md` next to `M101_Final_RGB.xisf`) so a human can replay the workflow step-by-step in PixInsight without the agent.

Always build `<output_stem>.history.md` from `get_session_log` (or the mirrored `.invocations.jsonl` / `~/.pixinsight-mcp/bridge/logs/session-*.jsonl` file) rather than relying on conversation memory.

Include:
1. **Run Metadata:** Date, target, PixInsight version, pixel scale, source directory, kept/rejected frame counts per filter, alignment reference frame, and final output paths + channel statistics.
2. **Ordered Replay Steps (1..N):** Every step that contributed to the final image, in exact execution order:
   - **PixInsight Process Name** (and `pixinsight-mcp` tool name)
   - **Target View(s)** and **Active Mask** (`none`, `<maskId>`, or `<maskId> (inverted)`)
   - **Exact Parameters:** Every numeric value, enum, curve control-point list (`[[x,y], ...]`), DBE sample coordinates, mask settings, PixelMath expression, or custom PJSR block taken directly from `get_session_log`. Never use vague placeholders like "gentle curve" or "default settings".
   - **Key Post-Step Check (when measured):** Resulting sky median/MAD or alignment RMS.
3. **Clean Replay Sequence:** Exclude rolled-back or discarded experiments (flagged by `restore_clone` rollback notes in `get_session_log`) from the main numbered steps (optionally summarize notable retries or caveats in a separate **Notes** section at the bottom).
