# Scientific Annotation Design & Astrometric Reference

## Visual Hierarchy & Palette

Keep annotations understated so the astrophotography remains the star of the plate:

- **Hero / Transient Discovery Accent:** Warm observatory gold (`#F5C451`, `rgba(245, 196, 81, 0.92)` for markers/titles, `0.65` for inset projection rays).
- **Primary & Secondary Field Objects:** Soft ice-white (`#E6EEF8`, `rgba(230, 238, 248, 0.88)` for labels, `0.62` for leader lines and reticles).
- **Subtitles & Technical Metadata:** Muted slate-silver (`#A9B8CC`, `rgba(169, 184, 204, 0.82)`).
- **Legibility Halos / Plates:** Never use opaque black boxes behind field labels. Use soft dark text shadows (`rgba(6, 9, 14, 0.82)`) for field callouts and subtle translucent matte plates (`rgba(8, 12, 18, 0.72)` with `1 px` hairline `rgba(255, 255, 255, 0.16)` border) only for the title block and zoomed inset frame.

## Typography Scale (Relative to 4096 px Width)

Scale all font sizes proportionally to `width / 4096.0`:

- **Plate Title:** Bold sans-serif (`Segoe UI Bold` / `Bahnschrift` / `DejaVu Sans Bold`), `~46 px`.
- **Plate Subtitle / Integration Info:** Regular sans-serif or monospace (`Consolas` / `DejaVu Sans Mono`), `~24–26 px`.
- **Hero Object Label / Inset Title:** Bold sans-serif, `~36–40 px`.
- **Field Object Catalog ID:** Semibold sans-serif, `~30–32 px`.
- **Field Object Type Subtitle:** Light/Regular sans-serif, `~22–24 px`.
- **Compass / Scale Bar Labels:** Monospace, `~24–26 px`.

## Anti-Crowding Rules

1. **Maximum Object Count:** 1 hero target + 5–9 field objects on a wide-field image. Prioritize physically associated group members, iconic H II complexes, and visually striking edge-on/peculiar background galaxies over faint anonymous PGC dots.
2. **Minimum Label Spacing:** Keep at least `2.5%` of image width between label blocks; fan elbow leaders radially outward from dense pairs (e.g., NGC 5485 & NGC 5486).
3. **Open Reticles Over Filled Circles:** Use **4-tick open crosshairs** (`gap` around the star/supernova so the object pixels remain 100% uncovered!) for point sources, and delicate thin **dashed circles/ellipses** (`1.5 px` at 4K) or subtle corner ticks for extended galaxies.

## Zoomed Inset Cutout & Projection Lines

- **Inset Size:** `20–25%` of image width (square, e.g., `940×940` on a `4096×2716` plate).
- **Placement:** Choose an empty dark-sky quadrant at least `4%` from frame borders and well clear of all labeled galaxies and bright foreground stars.
- **Native Pixel Source:** When `sourceImage` is provided on the inset (`nativeCropImage` + `nativeCropRect`), resample directly from full-resolution sensor pixels with `LANCZOS` rather than upscaling a downsampled JPEG.
- **Projection Lines:** Draw two crisp hairline rays connecting the two outermost tangent corners of the small source rectangle on the main image to the corresponding corners of the inset frame (e.g., if inset is upper-right of source box, connect source `top-left -> inset top-left` and source `bottom-right -> inset bottom-right`, or `top-right -> top-left` and `bottom-right -> bottom-left` when strictly to the right, choosing whichever pair does not cross the source box itself).
- **Inset Internal HUD:** Include a compact top-left caption (`Name`, `Type · J2000 RA/Dec`, `Discovery/Epoch note`), a precision open reticle on the hero target, 1–2 optional micro-annotations inside the inset (e.g. an adjacent H II knot), and a bottom-right angular scale bar (`30"` or `1'`).

## Astrometric TAN WCS & Orientation Math

Given 3+ anchor pairs `(x_i, y_i) <-> (RA_i, Dec_i)` around tangent point `(RA_0, Dec_0)`:

1. Project each anchor to standard coordinates `(xi, eta)` in degrees via gnomonic (TAN) projection.
2. Solve linear least squares `[xi, eta] = [x, y, 1] @ C` (`C` is `3×2`), with `A = C[:2, :].T`.
3. Verify residuals `hypot(xi_pred - xi, eta_pred - eta) * 3600 < 5"`.
4. Invert `A` to get pixel vectors for North (`vN = inv(A) @ [0, 1]`) and East (`vE = inv(A) @ [1, 0]`).
   - Exact pixel scale: `scale_arcsec_per_px = 3600.0 / hypot(vN[0], vN[1])`.
   - Unit compass vectors in image coordinates (`+x` right, `+y` down): `uN = vN / ||vN||`, `uE = vE / ||vE||`.
   - Scale bar pixel length for `L_arcmin`: `px = (L_arcmin * 60.0) / scale_arcsec_per_px`.

## JSON Sidecar Schema (`*.annotations.json`)

```json
{
  "inputImage": "D:/path/master_4k.png",
  "outputPng": "D:/path/Target_Annotated.png",
  "outputJpg": "D:/path/Target_Annotated.jpg",
  "jpgQuality": 95,
  "supersample": 2,
  "plate": {
    "title": "M 101 & SUPERNOVA SN 2023ixf",
    "lines": [
      "Ursa Major  ·  FOV 2.30° × 1.52°  ·  Scale 1.44\"/px  ·  J2000",
      "RGB 7.4 h (74×120s R, G, B)  ·  540 mm f/6  ·  2023-05-26 – 2023-05-29"
    ],
    "position": "bottom_left"
  },
  "wcs": {
    "pixelScaleArcsec": 2.017,
    "northVector": [-0.9656, -0.2600],
    "eastVector": [-0.2648, 0.9643]
  },
  "scaleBar": {
    "arcmin": 15,
    "label": "15'",
    "position": "bottom_right"
  },
  "inset": {
    "sourceRect": [2017, 1300, 2247, 1530],
    "targetRect": [2980, 260, 3920, 1200],
    "nativeCropImage": "D:/path/optional_native_1to1_crop.png",
    "accentColor": "#F5C451",
    "title": "SN 2023ixf",
    "subtitle": "Type II Supernova  ·  14h 03m 38.6s  +54° 18' 42\" (J2000)",
    "detail": "Discovered 2023-05-19 (K. Itagaki)  ·  ~11 mag at capture",
    "scaleBarArcmin": 1.0,
    "scaleBarLabel": "1'",
    "markers": [
      {
        "x": 2132.0,
        "y": 1440.0,
        "label": "SN 2023ixf",
        "kind": "hero_crosshair",
        "color": "#F5C451",
        "gap": 18,
        "tickLen": 28,
        "labelOffset": [42, -34]
      }
    ]
  },
  "objects": [
    {
      "id": "M 101",
      "subtitle": "Pinwheel Galaxy · SAB(rs)cd",
      "x": 2098.0,
      "y": 1315.0,
      "marker": "dashed_circle",
      "radius": 290,
      "leaderAngleDeg": -135,
      "leaderLen": 95,
      "elbowLen": 45
    }
  ]
}
```

The inset header can take an optional fourth line, `note` (colour `noteColor`, default `#A9B8CC`). Use it to explain a marker in words, for example a second object that falls in the same pixel as the hero marker. Do not add a free-floating label with a leader line for such an object: the reader cannot tell which end of the line marks the position.

Put the author credit as the last `plate.lines` entry (`Image: <name>`). Use the name the user gives for the credit; do not take it from git config or account data.
