# Iterative GHS, Narrowband Palettes & Color Polish

This reference defines the starless stretching, channel combination, selective color, detail enhancement, NXT v3 denoise, and star reblending workflow.

## 1. SNR-Aware Linear NXT, Initial Stretch & StarNet2 Unscreen

1. On each `1.0x` linear master, run SNR-aware `run_nxt` **before** stretching:
   - High-SNR `Ha`: `denoise: 0.40-0.45`, `detail: 0.15`.
   - Medium-SNR `OIII`: `denoise: 0.50`, `detail: 0.15`.
   - Faint/noisy `SII`: `denoise: 0.65-0.75`, `detail: 0.10` (prevents low-SNR SII noise from exploding into red sky blotches during stretching).
2. Apply a gentle initial `stretch_image` (`method: "ghs"`, 2 modest passes) on each stars-included channel to bring background medians to `~0.10` while keeping round, full-profile Gaussian stars.
3. Separate stars with `extract_stars`:
   - `mode: "starnet2"`, **`linearData: false`** (enables `unscreen: true`).
   - Why stretched unscreen instead of `linearData: true`: `StarNet2` is trained on stretched data. Running it in linear subtraction mode leaves outer star halos and Newtonian diffraction spikes inside the starless nebula image and leaves truncated tiny star cores. Stretched `unscreen: true` pairs mathematically with `blend_stars(mode: "screen" | "protected_screen")`.
4. Combine the already-stretched star layers into one clean RGB stars view:
   - Prefer an HOO-style natural star blend (`R = Ha_stars`, `G = 0.45*Ha_stars + 0.55*OIII_stars`, `B = OIII_stars` via `run_pixelmath`) when `SII` stars are noisy, or `combine_channels(mode: "sho")` when all three channels have high SNR.

## 2. Secondary Starless GHS Stretching

Now that stars are safely removed, apply `1-2` additional `stretch_image` (`method: "ghs"`) passes to each starless channel to reveal faint outer shells:

1. Check updated `median` and `max` via `get_image_statistics`. Place `ghsSP` just above background median (`median + 0.8 * MAD`).
2. Use `ghsD: 1.8-2.2`, `ghsB: 1.5-2.0`, `ghsHP: 0.80-0.88` on `Ha`/`OIII` to protect bright inner cores; keep `SII` gentler (`ghsD: 1.2-1.5`) and optionally run one extra starless `run_nxt` (`0.70-0.75`) on faint `SII` before combining.
3. Anchor each channel's background floor cleanly to `~0.092-0.095` via `stretch_image` (`method: "ht"`) with zero clipped highlights.

## 3. Narrowband Palettes (`combine_channels`)

| Palette | `combine_channels` Mode | Character & Best Use |
|---|---|---|
| **Foraxx SHO** | `sho_foraxx` | Dynamic gold/amber outer shells + electric cyan/teal inner OIII without overwhelming green cast. Ideal default for planetary nebulae and balanced SHO targets. |
| **Classic Hubble SHO** | `sho` | Direct `R=SII, G=Ha, B=OIII`. Follow with `remove_green_cast` (`amount: 0.65-0.85`) and `color_saturation` / `CurvesTransformation` (`a`, `b`, `H`) for gold-and-blue Hubble styling. |
| **Bi-Color HOO** | `hoo` | Natural crimson/red Ha with teal/blue OIII. Ideal when SII signal is weak or absent. |

### Optional Synthetic Luminance (`L_synth`)

When `Ha` and `OIII` carry much cleaner fine structure than `SII`:

1. Call `combine_channels` with `mode: "synthetic_luminance"`:
   - Planetary nebulae (strong OIII core + Ha halo): `haWeight: 0.6`, `oWeight: 0.35`, `sWeight: 0.05`.
   - Emission nebulae (Ha-dominated): `haWeight: 0.75`, `oWeight: 0.15`, `sWeight: 0.10`.
2. Apply detail work (`HDRMT` / `LHE`) to `L_synth` (or directly on the RGB lightness), then fold `L_synth` into the color image via `combine_channels` (`mode: "lrgb"`, `lightnessWeight: 0.45`, `saturationWeight: 0.45`).

## 4. Masked Selective Color Tuning (`color_saturation` & `apply_curves`)

Always attach a **strict background-zeroed `RangeSelection` nebula mask** (`lowLimit` strictly above the sky median, e.g. `0.145` on a `0.095` background, `fuzziness: 0.12`, `smoothness: 18`, `blurSigma: 8`) **before** running `color_saturation`. Unmasked saturation amplifies background noise into red and cyan blotches.

Hue coordinates in `color_saturation` (`x` in `[0, 1]`):

- `0.00 / 1.00`: Red
- `0.12-0.18`: Orange / Gold
- `0.33`: Green
- `0.50`: Cyan (OIII)
- `0.65`: Blue (OIII)
- `0.83`: Magenta

Example balanced SHO boost (lifts gold and cyan/blue while keeping green/magenta restrained):

```json
[
  [0.00, 0.10],
  [0.14, 0.35],
  [0.33, -0.15],
  [0.54, 0.35],
  [0.68, 0.25],
  [0.83, -0.25],
  [1.00, 0.10]
]
```

Pair with gentle S-curve contrast (`apply_curves`, `channel: "rgb"`) and CIE `a`/`b` tweaks if needed.

## 5. Masked Detail, Background Desaturation & NXT v3

1. Keep the strict background-zeroed `RangeSelection` nebula mask attached (`set_mask`, `inverted: false`) so `HDRMT` and `LHE` never amplify sky noise into large blotches.
2. **HDRMT (`enhance_detail`, `method: "hdrmt"`):** `numberOfLayers: 6`, `iterations: 1`, `toLightness: true`, `preserveHue: true`. Clone before running; blend `45-55%` with the clone via `run_pixelmath`.
3. **Two-Scale LHE (`enhance_detail`, `method: "lhe"`):**
   - Broad structure: `radius: 144`, `histogramBins: "Bit10"`, `contrastLimit: 1.7`, `amount: 0.22`.
   - Fine knots/filaments: `radius: 28`, `histogramBins: "Bit10"`, `contrastLimit: 1.9`, `amount: 0.18`.
4. **Background Chroma Cleanup:** Invert the nebula mask (`set_mask`, `action: "invert"`, selecting only the dark sky) and apply `apply_curves` (`channel: "saturation"`, e.g. `[[0,0],[0.5,0.18],[1,0.35]]`) to neutralize sky chroma blotches without touching nebula color. Then remove the mask (`set_mask`, `action: "remove"`).
5. **NXT v3 Nonlinear Polish (`run_nxt`):**
   - `enableColorSeparation: true`, `enableFrequencySeparation: true`, `frequencyScale: 8.0`, `detail: 0.20`, `iterations: 2`.
   - `denoiseColorHighFreq: 0.95`, `denoiseColorLowFreq: 0.95` (eliminates remaining chroma mottle).
   - `denoiseIntensityHighFreq: 0.55`, `denoiseIntensityLowFreq: 0.25-0.30` (smooths grain while keeping faint outer halo wisps intact).

## 6. Star Cleanup, Protected Reblend & 1:1 QA

1. Because stars were extracted from gently stretched masters with `unscreen: true`, they already have full natural profiles and diffraction spikes—do not clip or over-shrink them.
2. Remove residual narrowband color cast with `clean_star_color` (`scnrAmount: 0.65-0.85`, `saturationBoost: 0.10-0.15`).
3. Reblend with `blend_stars`:
   - `mode: "protected_screen"`, `strength: 0.90-0.95`, `coreProtection: 0.20-0.35`.
4. Always inspect `export_preview` for **full frame** AND three `1:1` regions (`region: "center"` for core detail, plus `region: "custom"` crops on bright stars and dark background sky) to confirm clean star wings and blotch-free sky before saving final outputs.
