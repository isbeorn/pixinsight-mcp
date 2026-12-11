---
name: pixinsight-annotate
description: Create publication-grade scientific astrophotography annotations with astrometrically verified catalog labels, zoomed cutout insets with dual projection lines, true North/East compass roses, angular scale bars, and minimal metadata plates. Use when annotating deep-sky images, highlighting supernovae, comets, or faint companions, or adding scientific overlays to PixInsight exports.
---

# PixInsight Scientific Annotations

Produce clean, journal- and observatory-grade scientific annotations on finished deep-sky images using verified J2000 coordinates and the bundled deterministic renderer [scripts/render_annotations.py](scripts/render_annotations.py).

## Guardrails

- **Never guess object IDs or orientation:** Fit a TAN WCS from at least 3–4 verified catalog anchors (or read an existing PixInsight WCS) and check residuals (`< 5"` RMS) before labeling any object or drawing a North/East compass.
- **Anti-crowding budget:** Annotate **1 hero object** (optional zoomed inset) plus **5–9 notable field objects** max. Never plaster dense catalog grids over galaxies, nebulae, or stars.
- **Protect the original image:** Always save a lossless `<stem>_Annotated.png` (and optional `.jpg`) onto a copy. Never overwrite the unannotated final master.
- **Write a replayable annotation spec (HARD REQUIREMENT):** Every annotated output MUST keep its exact JSON specification sidecar (`<stem>_Annotated.annotations.json`) so a human can tweak labels, positions, inset zoom, or colors and re-run `scripts/render_annotations.py` in seconds.
- **Visual QA gate:** Inspect both the full annotated plate and `1:1` crops of the zoomed inset and leader labels before finalizing.

## Workflow Checklist

```text
Annotation Progress:
- [ ] Step 1: Export lossless 4K master PNG (and native 1:1 cutout if using a zoomed inset)
- [ ] Step 2: Fit or read TAN WCS, verify < 5" residuals, and identify field objects
- [ ] Step 3: Select empty sky quadrant for zoomed inset and curated 5–9 field labels
- [ ] Step 4: Write <stem>_Annotated.annotations.json and run scripts/render_annotations.py
- [ ] Step 5: Inspect full plate and 1:1 inset/label crops; refine until zero overlap
```

### Step 1: Export Source Plates

1. Export a lossless 8-bit sRGB PNG (`maxDimension: 3600–4096`) from PixInsight via `export_preview` (`autoStretch: false`, `format: "png"`).
2. If creating a zoomed inset of a small target (supernova, core knot, distant galaxy), optionally export a native `1:1` `cropRect` PNG from PixInsight so the inset renders from full-resolution sensor pixels.

### Step 2: Astrometric Lock & Object Selection

1. Measure pixel centroids of 3–4 unambiguous reference objects (`M`-catalog core, known NGC companions, supernova, or plate-solved WCS) and fit a TAN gnomonic projection (`[xi, eta] = A * [x, y, 1]`).
2. Verify anchor residuals (`< 5"`), compute exact `pixelScaleArcsec`, true North unit vector `(nx, ny)`, and true East unit vector `(ex, ey)`.
3. Project candidate NGC/IC/PGC/Messier/transient coordinates into pixel space and verify each matches a visible object before adding it to the spec.

### Step 3: Compose Layout & Spec

Follow typography, color hierarchy, and inset geometry rules in [reference/design-and-catalogs.md](reference/design-and-catalogs.md):

1. Place any zoomed inset box in an **empty dark-sky quadrant** clear of primary targets and companion galaxies, connected to the source box by two hairline projection lines.
2. Assign each field object a short catalog ID (`M 101`, `NGC 5474`), concise type subtitle (`Peculiar Dwarf Spiral`), subtle open reticle or dashed ellipse, and non-overlapping 45° elbow leader direction.
3. Include a minimal bottom-left metadata plate (target, FOV, native scale, integration/dates) and a bottom-right true North/East compass rose + angular scale bar.

### Step 4: Render Deterministically

```bash
python scripts/render_annotations.py --spec path/to/<stem>_Annotated.annotations.json
```

### Step 5: Visual QA

Inspect the full annotated image and `1:1` crops of the inset and dense label zones. Fix any crossing leaders, clipped text, off-center crosshairs, or visual clutter by editing the JSON spec and re-running Step 4.
