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
4. **Starless DBE for Stubborn Corner Gradients:** Automated `GradientCorrection` and degree-1 `ABE` often leave localized non-linear corner glows (such as low-altitude OIII skyglow). Run `remove_gradient` (`method: "dbe"`, `dbeSmoothing: 0.85`, `dbeExcludeCenter: true`) on each freshly starless channel (and once more at `dbeSmoothing: 0.88` after RGB combine if corner medians still differ by `> 0.005`). Starless DBE eliminates corner ramps cleanly without star-halo distortion or eating outer nebula shells.
5. Combine the already-stretched star layers into one clean RGB stars view:
   - For bi-color `Ha` + `OIII` (or when `SII` stars are noisy), call `combine_channels` (`mode: "hoo_stars"`), which flux-matches `OIII` stars to `Ha` stars using `mean` and `stdDev` and synthesizes the green spectral midpoint (`0.52*Ha + 0.48*OIII_matched`) for natural blue-white / white / golden-orange RGB stars.
   - Follow with light `remove_green_cast(0.25)` + `clean_star_color(scnrAmount: 0.50, saturationBoost: 0.22)`.

## 2. Secondary Starless GHS Stretching

Now that stars are safely removed, apply `1-2` additional `stretch_image` (`method: "ghs"`) passes to each starless channel to reveal faint outer shells:

1. Check updated `median` and `max` via `get_image_statistics`. Place `ghsSP` just above background median (`median + 0.8 * MAD`).
2. Use `ghsD: 1.8-2.2`, `ghsB: 1.5-2.0`, `ghsHP: 0.80-0.88` on `Ha`/`OIII` to protect bright inner cores; keep `SII` gentler (`ghsD: 1.2-1.5`) and optionally run one extra starless `run_nxt` (`0.70-0.75`) on faint `SII` before combining.
3. Anchor each channel's background floor cleanly to `~0.092-0.095` via `stretch_image` (`method: "ht"`) with zero clipped highlights.

## 3. Narrowband Palettes (`combine_channels`)

| Palette | `combine_channels` Mode | Character & Best Use |
|---|---|---|
| **Foraxx SHO** | `sho_foraxx` | Dynamic gold/amber outer shells + electric cyan/teal inner OIII without overwhelming green cast. Ideal default for planetary nebulae and balanced SHO targets. |
| **Dynamic Foraxx HOO (Synthetic 3rd Channel)** | `hoo_foraxx` | Builds a dynamic synthetic green third channel from `Ha` + `OIII` (`0.60*ForaxxG + 0.40*(0.28*Ha + 0.72*OIII)`), producing copper-crimson Ha clouds, champagne-gold overlap regions, and deep sapphire OIII without flat red/cyan banding. |
| **Classic Hubble SHO** | `sho` | Direct `R=SII, G=Ha, B=OIII`. Follow with `remove_green_cast` (`amount: 0.65-0.85`) and `color_saturation` / `CurvesTransformation` (`a`, `b`, `H`) for gold-and-blue Hubble styling. |
| **Bi-Color HOO** | `hoo` | Static crimson/red Ha with teal/blue OIII. |

### Optional Synthetic Luminance (`L_synth`)

When `Ha` and `OIII` carry much cleaner fine structure than `SII`:

1. Call `combine_channels` with `mode: "synthetic_luminance"`:
   - Planetary nebulae (strong OIII core + Ha halo): `haWeight: 0.6`, `oWeight: 0.35`, `sWeight: 0.05`.
   - Emission nebulae (Ha-dominated): `haWeight: 0.75`, `oWeight: 0.15`, `sWeight: 0.10`.
2. Apply detail work (`HDRMT` / `LHE`) to `L_synth` (or directly on the RGB lightness), then fold `L_synth` into the color image via `combine_channels` (`mode: "lrgb"`, `lightnessWeight: 0.45`, `saturationWeight: 0.45`).

## 4. Green-Cast Removal & Masked Color Balance

In `sho_foraxx` and Classic `sho`, overlapping `Ha` and `OIII` emission frequently creates a seafoam-green cast in transition rings. Fix it in order:

1. **Targeted `SCNR`:** Call `remove_green_cast` (`amount: 0.60-0.65`, `protectionMethod: "average_neutral"`, `preserveLightness: true`).
2. **Strict Background-Zeroed Nebula Mask:** Create a `RangeSelection` mask on `L_synth` with tight fuzziness (`lowLimit: 0.135`, `fuzziness: 0.035`, `smoothness: 12`, `blurSigma: 6` on a `0.095` sky floor). Keeping `lowLimit - fuzziness > skyMedian` keeps the dark sky at `0.000` while keeping faint outer Ha shells inside the nebula mask (preventing accidental outer-halo desaturation).
3. **Masked Channel & Hue Refinement:** With the nebula mask attached:
   - Pull `green` midtones gently down (`[0.35, 0.305]`, `[0.65, 0.585]`) and lift `red` / `blue` slightly (`apply_curves`).
   - Shift `hue` (`apply_curves`, `channel: "hue"`) so yellow-greens (`~0.32 -> 0.25`) warm into copper/gold and cyan-greens (`~0.48 -> 0.54`) deepen into sapphire blue.
   - Apply `color_saturation` to boost gold/crimson (`0.00-0.18`) and sapphire/cyan (`0.55-0.68`) while trimming residual green (`0.33`) and magenta (`0.83`).
4. **Optional Magenta Cleanup:** Remove masks (or rely on mask-safe `clean_star_color`) and run light `clean_star_color` (`scnrAmount: 0.20`) if any magenta transition fringe appears. Never run raw `Invert -> SCNR -> Invert` manually through a feathered mask (`Inv_m(Inv_m(x)) != x`, which fogs partial-alpha regions toward `0.5` gray).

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

## 5. Core-to-Halo Dynamic Range, Sky Cleanup & NXT v3

1. **Tight Core Mask for Glaring Cores:** Build a second `RangeSelection` mask targeting only the bright core/inner ring (`lowLimit: 0.36`, `fuzziness: 0.22`, `smoothness: 28`, `blurSigma: 20`). Attach it and run:
   - **Core `HDRMT` (`enhance_detail`, `method: "hdrmt"`):** `numberOfLayers: 5`, `iterations: 1`, `toLightness: true`, `preserveHue: true`. Clone before running and blend **`60-70%` HDRMT + `30-40%` pre-HDR** via `run_pixelmath` to tame core brightness without creating dark halos.
   - **Core Fine `LHE` (`enhance_detail`, `method: "lhe"`):** `radius: 48`, `histogramBins: "Bit10"`, `contrastLimit: 1.8`, `amount: 0.22` to crisp up inner knots and filaments.
2. **Broad Nebula `LHE`:** Switch to the full nebula mask (`lowLimit: 0.135`, `fuzziness: 0.035`) and run `LHE` (`radius: 144`, `contrastLimit: 1.6`, `amount: 0.20`).
3. **Background Chroma Cleanup:** Invert the nebula mask (`set_mask`, `action: "invert"`, selecting only dark sky) and apply `apply_curves` (`channel: "saturation"`, e.g. `[[0,0],[0.5,0.16],[1,0.32]]`), then remove the mask.
4. **RGB (`K`) Dynamic-Range Curve:** Apply `apply_curves` on **`channel: "rgb"`** (`[[0,0],[0.095,0.085],[0.18,0.215],[0.34,0.385],[0.60,0.595],[0.82,0.765],[1,0.90]]`) to anchor the dark sky, lift the faint outer halo, and roll off bright core highlights. **Important:** Do not enter RGB sky coordinates on `channel: "lightness"` (CIE `L*` is perceptually gamma-encoded—RGB `0.11` sits near `L* = 0.40`, so an RGB-shaped curve on `L*` lifts the sky to bright gray).
5. **NXT v3 Nonlinear Polish (`run_nxt`):**
   - `enableColorSeparation: true`, `enableFrequencySeparation: true`, `iterations: 2`.
   - `denoiseColorHighFreq: 0.95`, `denoiseColorLowFreq: 0.95` (eliminates remaining chroma mottle).
   - **Anti-crunch tuning:** For **silky diffuse emission nebulae**, set `detail: 0.08`, `frequencyScale: 6.0`, `denoiseIntensityHighFreq: 0.75-0.80`, `denoiseIntensityLowFreq: 0.30` (smooths gritty micro-texture into weightless gas). For **high-contrast planetary knots**, use `detail: 0.20`, `frequencyScale: 8.0`, `denoiseIntensityHighFreq: 0.50`, `denoiseIntensityLowFreq: 0.25`.

## 6. Star Cleanup, Protected Reblend & 1:1 QA

1. Because stars were extracted from gently stretched masters with `unscreen: true`, they already have full natural profiles and diffraction spikes—do not clip or over-shrink them.
2. Remove residual narrowband color cast with `clean_star_color` (`scnrAmount: 0.65-0.85`, `saturationBoost: 0.10-0.15`).
3. Reblend with `blend_stars`:
   - `mode: "protected_screen"`, `strength: 0.90-0.95`, `coreProtection: 0.20-0.35`.
4. Always inspect `export_preview` for **full frame** AND three `1:1` regions (`region: "center"` for core detail, plus `region: "custom"` crops on bright stars and dark background sky) to confirm clean star wings and blotch-free sky before saving final outputs.
