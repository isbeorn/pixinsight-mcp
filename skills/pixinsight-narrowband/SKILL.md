---
name: pixinsight-narrowband
description: End-to-end narrowband SHO and HOO astrophotography processing in PixInsight via pixinsight-mcp, using LocalNormalization, 2x Drizzle, linear BlurXTerminator, exact 1.0x IntegerResample, StarNet2 star separation, iterative GHS, palette mapping, and NoiseXTerminator v3 color/frequency separation. Use when calibrating, stacking, or post-processing mono narrowband (Ha, OIII, SII) data in PixInsight.
---

# PixInsight Narrowband Workflow

Process mono narrowband data (`Ha`, `OIII`, `SII`) in PixInsight 1.9.5+ using `pixinsight-mcp` tools.

## Guardrails

- **Check capabilities first:** Call `ping_pixinsight` and `get_capabilities`. Check `marsDatabases` (MARS DR2 includes `Ha` and `OIII` tiles, not `SII`) and `gaiaDr3SpFiles`. Use `StarNet2` when installed (`mode: "starnet2"`); fall back to native `StarMask` only if no star-removal plugin exists.
- **Protect source data:** Write all calibration, drizzle, and export files to a separate output directory. Never overwrite raw subframes.
- **Clone before mutating:** Call `clone_image` before destructive steps (`run_bxt`, `stretch_image`, `enhance_detail`, `run_nxt`, `apply_curves`, `color_saturation`). Roll back with `restore_clone` if artifacts appear.
- **Gate every milestone:** Run `get_image_statistics` (target background `0.08-0.13`, zero highlight clipping) and inspect `export_preview` across **full frame** plus `1:1` crops of **nebula core**, **bright stars**, and **dark sky / corners** before finalizing.
- **Write a replayable history sidecar (HARD REQUIREMENT):** Every completed run MUST write a human-replayable sidecar file (`<output_stem>.history.md`, alongside the final compressed `.xisf`, lossless `.png`, and `.jpg`) recording the complete ordered tool and PixInsight process history with all exact parameters. Do not consider a run complete until this sidecar exists and matches the final image.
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
- [ ] Phase 7: Star color cleanup, protected-screen reblend, final QA & history sidecar
```

### Phase 1: Capability Check & Scan

1. Call `ping_pixinsight`, `get_capabilities`, and `list_open_images`. Call `start_log_run` with a target `label` (and optional `mirrorPath` inside the output directory, e.g. `<output_dir>/<target>.invocations.jsonl`) so the MCP invocation log isolates this target.
2. For raw subframes, call `scan_raw_dataset` to confirm per-filter light/flat counts, dark exposure matches (`darksByExposureSec`), and bias/superbias files.
3. Match the target type in [reference/target-playbooks.md](reference/target-playbooks.md).

### Phase 2: Calibration, Grading & 2x Drizzle

Follow exact thresholds and parameters in [reference/preprocessing-drizzle.md](reference/preprocessing-drizzle.md):

1. Build per-filter bias-calibrated master flats (`calibrate_frames` + `integrate_calibration_master`).
2. Calibrate all lights (`pedestal: 100`) and run `cosmetic_correction`.
3. Grade lights per filter with `measure_subframes`; reject worst FWHM/eccentricity outliers and select the sharpest `Ha` frame as the global alignment reference.
4. Run `align_and_integrate` (`generateDrizzleData: true`, `useLocalNormalization: true`, `rejection: "ESD"`, `distortionCorrection: true`) and `drizzle_integrate` (`scale: 2.0`, `dropShrink: 0.90`) per channel.

### Phase 3: 2x Linear Prep, BXT, 1.0x Downsample & Master Alignment

1. Open all `2x` drizzled masters (`Ha`, `OIII`, `SII`).
2. Run synchronized `crop_image` across all channels to trim dithering edges.
3. Remove linear gradients per channel:
   - **Preferred for `Ha` and `OIII` when MARS covers the target:** Plate-solve (`plate_solve`) and check `marsCoverage.matchingFilters` for `"Ha"` / `"OIII"`. When covered and local Gaia DR3/SP is configured, run `flux_calibrate` (`narrowbandMode: true`, `grayFilterWavelength: 656.3` for `Ha` or `500.7` for `OIII`, `grayFilterBandwidth: 3.0`) followed by `remove_gradient` (`method: "mgc"`, `useMars: true`, `marsGrayFilter: "Ha"` or `"OIII"`, `scale: 512`, `mgcEdgeCorrection: true`). This removes complex gradients without erasing faint extended emission shells.
   - **For `SII` or targets outside MARS coverage (e.g., Helix Nebula):** Run `remove_gradient` (`method: "gc"` for isolated nebulae, or degree-1 `method: "abe"` when emission spans 80–100% of the frame), followed by starless edge-pinned `DBE` in Phase 4 if corner gradients remain.
4. Run two-pass linear `run_bxt` on each `2x` master (`correctOnly: true`, then `correctOnly: false`, `sharpenStars: 0.25-0.28`, `sharpenNonstellar: 0.40-0.45`, `adjustStarHalos: -0.10 to -0.15`).
5. Downsample each master to exact `1.0x` with `resample_image` (`method: "integer_downsample"`, `factor: 2`, `downsamplingMode: "Average"`). Save the `1.0x` linear masters as a checkpoint.
6. **Pre-integrated master check:** If starting from pre-integrated stacks rather than raw subframes aligned to a shared reference, run `align_masters` (`OIII`/`SII` onto `Ha` with `distortionCorrection: true`) and apply a synchronized `crop_image` to trim registration borders before Phase 4. Never assume pre-integrated masters share the same pixel grid.

### Phase 4: SNR-Aware Linear NXT, Initial Stretch & StarNet2 Unscreen

1. Apply SNR-aware linear `run_nxt` to each `1.0x` master (`denoise: 0.40-0.45` on strong `Ha`, `0.50` on `OIII`, `0.65-0.75` on faint `SII`) so noisy channels do not turn into background blotches when stretched.
2. Apply a gentle initial `stretch_image` (`method: "ghs"`) on each stars-included master to bring background medians to `~0.10` with natural, full-size Gaussian star profiles.
3. Run `extract_stars` (`mode: "starnet2"`, **`linearData: false`** so `unscreen: true`) on each stretched master. Avoid `linearData: true` with `StarNet2`, which leaves star halos and diffraction spikes in the starless image.
4. Run smooth starless `remove_gradient` (`method: "dbe"`, `dbeSmoothing: 0.85`, perimeter/corner samples outside the nebula halo) on each starless channel if any localized corner gradient remains.
5. Combine the already-stretched unscreened star layers using `combine_channels` (`mode: "hoo_stars"` for flux-matched synthetic RGB stars from `Ha` + `OIII`, or `mode: "sho"` when `SII` is clean) into `Stars_Clean` for Phase 7.

### Phase 5: Starless Stretch, Palette & Green-Cast Color Balance

Follow [reference/ghs-and-palettes.md](reference/ghs-and-palettes.md):

1. Apply secondary starless-only `stretch_image` (`method: "ghs"`) passes (`ghsHP: 0.75-0.88`) to lift faint outer shells while keeping low-SNR channels smooth and restrained.
2. Combine into `sho_foraxx` (3-channel Hubble), `hoo_foraxx` (2-channel `Ha`+`OIII` with dynamic synthetic third channel), `sho`, or `hoo`; optionally fold `synthetic_luminance` via `mode: "lrgb"`, and run smooth starless `remove_gradient` (`method: "dbe"`, `dbeSmoothing: 0.88`) if isolated-target corners differ by `> 0.005`.
3. Remove excess green cast with `remove_green_cast` (`amount: 0.60-0.65`, `average_neutral`).
4. Build a strict **background-zeroed** `RangeSelection` nebula mask (`lowLimit: 0.135`, `fuzziness: 0.035` on a `0.095` sky so sky is `0.000` while faint outer shells stay inside the mask), attach it, and refine color with `apply_curves` (`green`, `red`, `blue`, `hue`) + `color_saturation`. Remove mask before running light `clean_star_color` (`0.20`) if any magenta tint appears.

### Phase 6: Core HDR / Silky Depth, Sky Desaturation & NXT v3

1. **Avoid "crunchy" over-processing:** Reserve tight-core `HDRMT` (`lowLimit: 0.36`, `5` layers, `65%` blend) and fine `LHE` (`r=48`) for extreme-dynamic-range planetary nebulae (e.g. Helix). For diffuse emission nebulae (e.g. Propeller, Cygnus clouds), skip `HDRMT` and fine `LHE` and use only one gentle broad `LHE` (`radius: 220`, `contrastLimit: 1.35`, `amount: 0.12`).
2. Invert the nebula mask (dark sky / dust cavities only) and reduce shadow chroma gently (`apply_curves`, `channel: "saturation"`).
3. Remove mask, balance tones with an **RGB (`K`)** curve (`apply_curves`, `channel: "rgb"`—never use RGB values on CIE `L*`, which lifts sky gray!), and run 2-iteration NXT v3 (`denoiseColor: 0.95`, `denoiseIntensityHighFreq: 0.50-0.78`, `denoiseIntensityLowFreq: 0.25-0.32`, `detail: 0.08` for silky diffuse gas or `0.20` for fine planetary knots).

### Phase 7: Star Cleanup, Reblend & 1:1 QA

1. Remove residual narrowband star tint with `clean_star_color` (`scnrAmount: 0.65-0.85`, `saturationBoost: 0.10-0.15`).
2. Reblend onto the starless image using `blend_stars` (`mode: "protected_screen"`, `strength: 0.90-0.95`, `coreProtection: 0.20-0.35`).
3. Verify `get_image_statistics` and inspect `export_preview` for full frame plus `1:1` crops of **core**, **bright stars** (no halos/pinpricks), and **dark sky** (no color blotches), then save the final master as compressed `.xisf` (`save_image(..., compression: "zstd+sh")`), lossless `.png`, and web-ready `.jpg` with `save_image`.
4. Call `get_session_log` (`format: "markdown"`, `mutatingOnly: true`, plus `format: "json"` if you need measured statistics from read-only steps) and write the required processing history sidecar (`<output_stem>.history.md`) alongside the final image, verifying every step against the recorded MCP invocation log.

## Processing History Sidecar (Required)

Every finished run MUST produce `<output_stem>.history.md` next to the final image (e.g., `Helix_Final_SHO.history.md` next to `Helix_Final_SHO.xisf`) so a human can replay the workflow step-by-step in PixInsight without the agent.

Always build `<output_stem>.history.md` from `get_session_log` (or the mirrored `.invocations.jsonl` / `~/.pixinsight-mcp/bridge/logs/session-*.jsonl` file) rather than relying on conversation memory.

Include:
1. **Run Metadata:** Date, target, PixInsight version, pixel scale, source directory, kept/rejected frame counts per filter, alignment reference frame, and final output paths + channel statistics.
2. **Ordered Replay Steps (1..N):** Every step that contributed to the final image, in exact execution order:
   - **PixInsight Process Name** (and `pixinsight-mcp` tool name)
   - **Target View(s)** and **Active Mask** (`none`, `<maskId>`, or `<maskId> (inverted)`)
   - **Exact Parameters:** Every numeric value, enum, curve control-point list (`[[x,y], ...]`), DBE sample coordinates, mask settings, PixelMath expression, or custom PJSR block taken directly from `get_session_log`. Never use vague placeholders like "gentle curve" or "default settings".
   - **Key Post-Step Check (when measured):** Resulting sky median/MAD or alignment RMS.
3. **Clean Replay Sequence:** Exclude rolled-back or discarded experiments (flagged by `restore_clone` rollback notes in `get_session_log`) from the main numbered steps (optionally summarize notable retries or caveats in a separate **Notes** section at the bottom).
