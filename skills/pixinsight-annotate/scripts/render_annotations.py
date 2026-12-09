#!/usr/bin/env python3
"""
Publication-grade scientific annotation renderer for deep-sky astrophotography.

Reads a replayable JSON annotation spec (*.annotations.json) and renders
2x-supersampled anti-aliased vector overlays, zoomed cutout insets with dual
projection lines, open crosshair reticles, dashed galaxy rings, 45-deg elbow
leader callouts, true-PA North/East compass rose, angular scale bars, and a
minimal translucent scientific title plate.

Dependencies: Pillow, numpy (standard scientific Python stack).
"""

import argparse
import json
import math
import os
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont


SIXTEEN_BIT_TO_EIGHT_BIT = 1.0 / 257.0


def open_as_rgba(path: str) -> Image.Image:
    """Open an image as 8-bit RGBA.

    PixInsight exports monochrome PNGs as 16-bit grayscale (mode I;16). A direct
    convert("RGBA") clips those values to 255 and turns the image white, so
    high-bit-depth grayscale is rescaled to 8 bits first.
    """
    img = Image.open(path)
    if img.mode in ("I;16", "I;16B", "I;16L", "I"):
        img = img.convert("I").point(lambda v: v * SIXTEEN_BIT_TO_EIGHT_BIT).convert("L")
    elif img.mode == "F":
        img = img.point(lambda v: v * 255.0).convert("L")
    return img.convert("RGBA")


def hex_to_rgba(hex_color: str, alpha: int = 255) -> tuple[int, int, int, int]:
    h = hex_color.lstrip("#")
    if len(h) == 6:
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), alpha)
    if len(h) == 8:
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), int(h[6:8], 16))
    raise ValueError(f"Unsupported color format: {hex_color}")


def load_font(role: str, size: int) -> ImageFont.FreeTypeFont:
    font_dirs = [
        Path("C:/Windows/Fonts"),
        Path("/usr/share/fonts/truetype/dejavu"),
        Path("/usr/share/fonts/truetype/liberation"),
        Path("/System/Library/Fonts"),
        Path("/Library/Fonts"),
    ]
    candidates = {
        "bold": ["segoeuib.ttf", "bahnschrift.ttf", "arialbd.ttf", "DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf"],
        "semibold": ["seguisb.ttf", "segoeuib.ttf", "bahnschrift.ttf", "DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf"],
        "regular": ["segoeui.ttf", "arial.ttf", "DejaVuSans.ttf", "LiberationSans-Regular.ttf"],
        "light": ["segoeuisl.ttf", "segoeuil.ttf", "segoeui.ttf", "DejaVuSans.ttf"],
        "mono": ["consola.ttf", "DejaVuSansMono.ttf", "LiberationMono-Regular.ttf", "Courier New.ttf"],
        "mono_bold": ["consolab.ttf", "DejaVuSansMono-Bold.ttf", "LiberationMono-Bold.ttf"],
    }.get(role, ["segoeui.ttf", "DejaVuSans.ttf"])

    for d in font_dirs:
        if not d.exists():
            continue
        for name in candidates:
            p = d / name
            if p.exists():
                return ImageFont.truetype(str(p), size=max(8, int(round(size))))
    return ImageFont.load_default()


def draw_text_shadow(
    draw: ImageDraw.ImageDraw,
    xy: tuple[float, float],
    text: str,
    font: ImageFont.FreeTypeFont,
    fill: tuple[int, int, int, int],
    shadow_alpha: int = 215,
    shadow_offset: int = 2,
    anchor: str = "la",
):
    x, y = xy
    # Subtle multi-directional dark halo for crisp readability over starfields
    sh = (5, 8, 13, shadow_alpha)
    for dx, dy in (
        (-shadow_offset, 0),
        (shadow_offset, 0),
        (0, -shadow_offset),
        (0, shadow_offset),
        (shadow_offset, shadow_offset),
    ):
        draw.text((x + dx, y + dy), text, font=font, fill=sh, anchor=anchor)
    draw.text((x, y), text, font=font, fill=fill, anchor=anchor)


def draw_dashed_circle(
    draw: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    radius: float,
    color: tuple[int, int, int, int],
    width: int = 3,
    dash_deg: float = 7.0,
    gap_deg: float = 5.0,
):
    step = dash_deg + gap_deg
    angle = 0.0
    bbox = [cx - radius, cy - radius, cx + radius, cy + radius]
    while angle < 360.0:
        draw.arc(bbox, start=angle, end=min(360.0, angle + dash_deg), fill=color, width=width)
        angle += step


def draw_open_crosshair(
    draw: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    gap: float,
    tick_len: float,
    color: tuple[int, int, int, int],
    width: int = 4,
    diagonal: bool = False,
):
    # Dark outer shadow stroke first for contrast over bright spiral arms
    sh = (4, 6, 10, 190)
    angles = [45, 135, 225, 315] if diagonal else [0, 90, 180, 270]
    for deg in angles:
        rad = math.radians(deg)
        x0 = cx + math.cos(rad) * gap
        y0 = cy + math.sin(rad) * gap
        x1 = cx + math.cos(rad) * (gap + tick_len)
        y1 = cy + math.sin(rad) * (gap + tick_len)
        draw.line([(x0, y0), (x1, y1)], fill=sh, width=width + 4)
        draw.line([(x0, y0), (x1, y1)], fill=color, width=width)


def draw_corner_brackets(
    draw: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    half: float,
    arm: float,
    color: tuple[int, int, int, int],
    width: int = 3,
):
    sh = (4, 6, 10, 180)
    corners = [
        (cx - half, cy - half, 1, 1),
        (cx + half, cy - half, -1, 1),
        (cx - half, cy + half, 1, -1),
        (cx + half, cy + half, -1, -1),
    ]
    for x, y, sx, sy in corners:
        pts = [(x + sx * arm, y), (x, y), (x, y + sy * arm)]
        draw.line(pts, fill=sh, width=width + 3, joint="curve")
        draw.line(pts, fill=color, width=width, joint="curve")


def draw_dashed_line(
    draw: ImageDraw.ImageDraw,
    p0: tuple[float, float],
    p1: tuple[float, float],
    color: tuple[int, int, int, int],
    width: int = 3,
    dash: float = 16.0,
    gap: float = 10.0,
):
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    dist = math.hypot(dx, dy)
    if dist < 1e-3:
        return
    ux, uy = dx / dist, dy / dist
    t = 0.0
    while t < dist:
        t_end = min(dist, t + dash)
        a = (p0[0] + ux * t, p0[1] + uy * t)
        b = (p0[0] + ux * t_end, p0[1] + uy * t_end)
        draw.line([a, b], fill=color, width=width)
        t += dash + gap


def select_projection_corners(
    src: tuple[float, float, float, float],
    dst: tuple[float, float, float, float],
) -> list[tuple[tuple[float, float], tuple[float, float]]]:
    """Choose the two non-crossing outer tangent corner pairs between source box and inset box."""
    sx0, sy0, sx1, sy1 = src
    dx0, dy0, dx1, dy1 = dst
    scx, scy = 0.5 * (sx0 + sx1), 0.5 * (sy0 + sy1)
    dcx, dcy = 0.5 * (dx0 + dx1), 0.5 * (dy0 + dy1)

    if dcx >= scx and dcy <= scy:
        # Inset is upper-right of source box
        return [((sx0, sy0), (dx0, dy0)), ((sx1, sy1), (dx1, dy1))]
    if dcx < scx and dcy <= scy:
        # Inset is upper-left
        return [((sx1, sy0), (dx1, dy0)), ((sx0, sy1), (dx0, dy1))]
    if dcx >= scx and dcy > scy:
        # Inset is lower-right
        return [((sx1, sy0), (dx1, dy0)), ((sx0, sy1), (dx0, dy1))]
    # Inset is lower-left
    return [((sx0, sy0), (dx0, dy0)), ((sx1, sy1), (dx1, dy1))]


def draw_field_object(
    draw: ImageDraw.ImageDraw,
    obj: dict,
    ss: int,
    scale: float,
    fonts: dict,
):
    x = obj["x"] * ss
    y = obj["y"] * ss
    marker = obj.get("marker", "crosshair")
    color_hex = obj.get("color", "#E6EEF8")
    sub_hex = obj.get("subtitleColor", "#A9B8CC")
    line_col = hex_to_rgba(color_hex, int(obj.get("lineAlpha", 185)))
    text_col = hex_to_rgba(color_hex, int(obj.get("textAlpha", 235)))
    sub_col = hex_to_rgba(sub_hex, 210)
    w_thin = max(2, int(round(2.0 * scale * ss)))

    r = obj.get("radius", 26.0) * ss
    if marker == "dashed_circle":
        draw_dashed_circle(draw, x, y, r, line_col, width=w_thin, dash_deg=6.0, gap_deg=4.5)
        start_r = r + 6 * scale * ss
    elif marker == "circle":
        bbox = [x - r, y - r, x + r, y + r]
        draw.ellipse(bbox, outline=line_col, width=w_thin)
        start_r = r + 6 * scale * ss
    elif marker == "brackets":
        draw_corner_brackets(draw, x, y, r, arm=max(10, r * 0.35), color=line_col, width=w_thin)
        start_r = r * 1.15
    elif marker == "crosshair":
        gap = obj.get("gap", 14.0) * scale * ss
        tick = obj.get("tickLen", 14.0) * scale * ss
        draw_open_crosshair(draw, x, y, gap, tick, line_col, width=w_thin, diagonal=obj.get("diagonal", False))
        start_r = gap + tick + 6 * scale * ss
    else:
        start_r = 14 * scale * ss

    angle_deg = obj.get("leaderAngleDeg", -45.0)
    leader_len = obj.get("leaderLen", 75.0) * scale * ss
    elbow_len = obj.get("elbowLen", 38.0) * scale * ss
    rad = math.radians(angle_deg)

    p0 = (x + math.cos(rad) * start_r, y + math.sin(rad) * start_r)
    p1 = (p0[0] + math.cos(rad) * leader_len, p0[1] + math.sin(rad) * leader_len)
    go_right = math.cos(rad) >= -0.05
    p2 = (p1[0] + (elbow_len if go_right else -elbow_len), p1[1])

    sh = (4, 6, 10, 175)
    draw.line([p0, p1, p2], fill=sh, width=w_thin + 3)
    draw.line([p0, p1, p2], fill=line_col, width=w_thin)
    # Crisp tiny anchor dot at start of leader
    dot_r = max(2, int(round(2.8 * scale * ss)))
    draw.ellipse([p0[0] - dot_r, p0[1] - dot_r, p0[0] + dot_r, p0[1] + dot_r], fill=line_col)

    pad = 12 * scale * ss
    tx = p2[0] + (pad if go_right else -pad)
    anchor = "lm" if go_right else "rm"
    subtitle = obj.get("subtitle", "")

    if subtitle:
        line_gap = 15 * scale * ss
        draw_text_shadow(
            draw, (tx, p2[1] - line_gap * 0.72), obj["id"], fonts["obj_id"], text_col,
            shadow_offset=max(1, int(round(1.5 * ss))), anchor=anchor
        )
        draw_text_shadow(
            draw, (tx, p2[1] + line_gap * 0.92), subtitle, fonts["obj_sub"], sub_col,
            shadow_offset=max(1, int(round(1.5 * ss))), anchor=anchor
        )
    else:
        draw_text_shadow(
            draw, (tx, p2[1]), obj["id"], fonts["obj_id"], text_col,
            shadow_offset=max(1, int(round(1.5 * ss))), anchor=anchor
        )


def draw_compass_and_scale(
    draw: ImageDraw.ImageDraw,
    W: int,
    H: int,
    ss: int,
    scale: float,
    wcs: dict,
    scale_bar: dict,
    fonts: dict,
):
    margin_x = 90 * scale * ss
    margin_y = 85 * scale * ss
    col_main = hex_to_rgba("#E6EEF8", 225)
    col_dim = hex_to_rgba("#A9B8CC", 205)
    col_n = hex_to_rgba("#F5C451", 235)
    w_line = max(2, int(round(2.4 * scale * ss)))

    # 1. Scale bar at bottom-right
    arcmin = float(scale_bar.get("arcmin", 15.0))
    px_scale = float(wcs["pixelScaleArcsec"])
    bar_len = (arcmin * 60.0 / px_scale) * ss
    bar_x1 = W * ss - margin_x
    bar_x0 = bar_x1 - bar_len
    bar_y = H * ss - margin_y
    tick_h = 12 * scale * ss

    sh = (4, 6, 10, 195)
    draw.line([(bar_x0, bar_y), (bar_x1, bar_y)], fill=sh, width=w_line + 4)
    draw.line([(bar_x0, bar_y), (bar_x1, bar_y)], fill=col_main, width=w_line)
    for bx in (bar_x0, bar_x1):
        draw.line([(bx, bar_y - tick_h), (bx, bar_y + tick_h * 0.4)], fill=sh, width=w_line + 4)
        draw.line([(bx, bar_y - tick_h), (bx, bar_y + tick_h * 0.4)], fill=col_main, width=w_line)
    # Midpoint tick
    mid_x = 0.5 * (bar_x0 + bar_x1)
    draw.line([(mid_x, bar_y - tick_h * 0.55), (mid_x, bar_y)], fill=col_dim, width=max(1, w_line - 1))

    label = scale_bar.get("label", f"{arcmin:g}'")
    draw_text_shadow(
        draw, (mid_x, bar_y - 22 * scale * ss), label, fonts["mono_bold"], col_main,
        shadow_offset=max(1, int(round(1.5 * ss))), anchor="mb"
    )

    # 2. True North / East compass rose just left of scale bar (auto-lift cy if N or E points downward!)
    uN = wcs["northVector"]
    uE = wcs["eastVector"]
    n_len = 86 * scale * ss
    e_len = 66 * scale * ss
    cx = bar_x0 - 155 * scale * ss
    down_reach = max(0.0, uN[1] * (n_len + 34 * scale * ss), uE[1] * (e_len + 34 * scale * ss))
    cy = min(bar_y - 16 * scale * ss, H * ss - margin_y - down_reach + 10 * scale * ss)

    # Subtle compass center ring
    r0 = 5 * scale * ss
    draw.ellipse([cx - r0, cy - r0, cx + r0, cy + r0], outline=col_dim, width=max(1, w_line - 1))

    def draw_arrow(ux, uy, length, col, lbl):
        ex = cx + ux * length
        ey = cy + uy * length
        draw.line([(cx, cy), (ex, ey)], fill=sh, width=w_line + 4)
        draw.line([(cx, cy), (ex, ey)], fill=col, width=w_line)
        # Arrowhead
        ah = 15 * scale * ss
        aw = 7 * scale * ss
        px, py = -uy, ux
        tip = (ex, ey)
        b1 = (ex - ux * ah + px * aw, ey - uy * ah + py * aw)
        b2 = (ex - ux * ah - px * aw, ey - uy * ah - py * aw)
        draw.polygon([tip, b1, b2], fill=col)
        lx = cx + ux * (length + 24 * scale * ss)
        ly = cy + uy * (length + 24 * scale * ss)
        draw_text_shadow(
            draw, (lx, ly), lbl, fonts["mono_bold"], col,
            shadow_offset=max(1, int(round(1.5 * ss))), anchor="mm"
        )

    draw_arrow(uE[0], uE[1], e_len, col_main, "E")
    draw_arrow(uN[0], uN[1], n_len, col_n, "N")


def draw_title_plate(
    draw: ImageDraw.ImageDraw,
    W: int,
    H: int,
    ss: int,
    scale: float,
    plate: dict,
    fonts: dict,
):
    title = plate.get("title", "")
    lines = plate.get("lines", [])
    if not title and not lines:
        return

    margin_x = 80 * scale * ss
    margin_y = 74 * scale * ss
    pad_x = 30 * scale * ss
    pad_y = 22 * scale * ss
    line_h = 34 * scale * ss
    title_h = 54 * scale * ss

    # Measure max text width
    widths = []
    if title:
        bb = draw.textbbox((0, 0), title, font=fonts["plate_title"])
        widths.append(bb[2] - bb[0])
    for ln in lines:
        bb = draw.textbbox((0, 0), ln, font=fonts["plate_sub"])
        widths.append(bb[2] - bb[0])
    box_w = max(widths) + 2 * pad_x + 14 * scale * ss
    box_h = pad_y * 2 + (title_h if title else 0) + len(lines) * line_h

    x0 = margin_x
    y1 = H * ss - margin_y
    y0 = y1 - box_h
    x1 = x0 + box_w

    # Matte translucent scientific plate with gold accent left bar
    draw.rounded_rectangle(
        [x0, y0, x1, y1],
        radius=int(round(10 * scale * ss)),
        fill=(7, 11, 17, 185),
        outline=(230, 238, 248, 45),
        width=max(1, int(round(1.5 * scale * ss))),
    )
    bar_w = max(4, int(round(5 * scale * ss)))
    draw.rectangle(
        [x0 + 1, y0 + 14 * scale * ss, x0 + bar_w + 1, y1 - 14 * scale * ss],
        fill=hex_to_rgba("#F5C451", 230),
    )

    tx = x0 + pad_x + bar_w
    ty = y0 + pad_y
    if title:
        draw.text((tx, ty), title, font=fonts["plate_title"], fill=hex_to_rgba("#F4F7FC", 248), anchor="la")
        ty += title_h
    for ln in lines:
        draw.text((tx, ty), ln, font=fonts["plate_sub"], fill=hex_to_rgba("#B4C3D6", 225), anchor="la")
        ty += line_h


def render_annotated_image(spec_path: Path):
    with open(spec_path, "r", encoding="utf-8") as f:
        spec = json.load(f)

    base_img = open_as_rgba(spec["inputImage"])
    W, H = base_img.size
    ss = int(spec.get("supersample", 2))
    scale = W / 4096.0

    fonts = {
        "plate_title": load_font("bold", 42 * scale * ss),
        "plate_sub": load_font("mono", 22 * scale * ss),
        "obj_id": load_font("semibold", 30 * scale * ss),
        "obj_sub": load_font("light", 22 * scale * ss),
        "inset_title": load_font("bold", 38 * scale * ss),
        "inset_sub": load_font("mono", 20 * scale * ss),
        "inset_marker": load_font("semibold", 26 * scale * ss),
        "mono_bold": load_font("mono_bold", 24 * scale * ss),
    }

    # Step 1: Prepare zoomed inset cutout directly at native 1x canvas resolution (before overlay compositing)
    inset = spec.get("inset")
    if inset:
        sx0, sy0, sx1, sy1 = [int(round(v)) for v in inset["sourceRect"]]
        tx0, ty0, tx1, ty1 = [int(round(v)) for v in inset["targetRect"]]
        tw, th = tx1 - tx0, ty1 - ty0

        if inset.get("nativeCropImage") and os.path.exists(inset["nativeCropImage"]):
            crop_img = open_as_rgba(inset["nativeCropImage"])
        else:
            crop_img = base_img.crop((sx0, sy0, sx1, sy1))
        inset_img = crop_img.resize((tw, th), Image.Resampling.LANCZOS)

        # Soft outer drop shadow behind inset frame
        shadow_pad = max(16, int(round(36 * scale)))
        shadow_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        sd = ImageDraw.Draw(shadow_layer)
        sd.rectangle(
            [tx0 - 4, ty0 - 4, tx1 + 4, ty1 + 4],
            fill=(0, 0, 0, 175),
        )
        shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=shadow_pad * 0.5))
        base_img = Image.alpha_composite(base_img, shadow_layer)
        base_img.paste(inset_img, (tx0, ty0))

    # Step 2: Draw all crisp vector annotations on a 2x-supersampled RGBA overlay
    overlay = Image.new("RGBA", (W * ss, H * ss), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    # 2a. Inset source rectangle, projection rays, inset frame, internal markers, caption & scale bar
    if inset:
        sx0, sy0, sx1, sy1 = [v * ss for v in inset["sourceRect"]]
        tx0, ty0, tx1, ty1 = [v * ss for v in inset["targetRect"]]
        accent = inset.get("accentColor", "#F5C451")
        col_box = hex_to_rgba(accent, 230)
        col_ray = hex_to_rgba(accent, 155)
        w_box = max(2, int(round(2.4 * scale * ss)))
        w_ray = max(2, int(round(1.8 * scale * ss)))

        # Projection lines (subtle dashed/hairline rays)
        for p_src, p_dst in select_projection_corners((sx0, sy0, sx1, sy1), (tx0, ty0, tx1, ty1)):
            draw_dashed_line(
                draw, p_src, p_dst, col_ray, width=w_ray,
                dash=16 * scale * ss, gap=9 * scale * ss
            )

        # Source cutout box on main image
        draw.rectangle([sx0, sy0, sx1, sy1], outline=(4, 6, 10, 190), width=w_box + 4)
        draw.rectangle([sx0, sy0, sx1, sy1], outline=col_box, width=w_box)

        # Inset internal markers (mapped from main-image coords into inset coords!)
        src_w = sx1 - sx0
        src_h = sy1 - sy0
        dst_w = tx1 - tx0
        dst_h = ty1 - ty0
        zoom_x = dst_w / src_w
        zoom_y = dst_h / src_h

        for m in inset.get("markers", []):
            mx = tx0 + (m["x"] * ss - sx0) * zoom_x
            my = ty0 + (m["y"] * ss - sy0) * zoom_y
            m_col = hex_to_rgba(m.get("color", accent), 235)
            kind = m.get("kind", "hero_crosshair")
            gap = m.get("gap", 18.0) * scale * ss
            tick = m.get("tickLen", 26.0) * scale * ss
            mw = max(2, int(round(2.6 * scale * ss)))

            if kind == "hero_crosshair":
                draw_open_crosshair(draw, mx, my, gap, tick, m_col, width=mw, diagonal=False)
            elif kind == "sub_crosshair":
                draw_open_crosshair(draw, mx, my, gap * 0.75, tick * 0.7, m_col, width=max(2, mw - 1), diagonal=True)
            elif kind == "dashed_circle":
                mr = m.get("radius", 32.0) * scale * ss
                draw_dashed_circle(draw, mx, my, mr, m_col, width=max(2, mw - 1))

            if m.get("label"):
                ox, oy = m.get("labelOffset", [36, -34])
                lx = mx + ox * scale * ss
                ly = my + oy * scale * ss
                anchor = m.get("anchor", "lm" if ox >= 0 else "rm")
                # Subtle short connector if offset is large
                if math.hypot(ox, oy) > 56:
                    ang = math.atan2(oy, ox)
                    c0 = (mx + math.cos(ang) * (gap + tick + 6 * scale * ss), my + math.sin(ang) * (gap + tick + 6 * scale * ss))
                    c1 = (lx - (12 if ox >= 0 else -12) * scale * ss, ly)
                    draw.line([c0, c1], fill=hex_to_rgba(m.get("color", accent), 185), width=max(2, int(round(1.8 * scale * ss))))
                draw_text_shadow(
                    draw, (lx, ly), m["label"], fonts["inset_marker"], m_col,
                    shadow_offset=max(1, int(round(1.6 * ss))), anchor=anchor
                )

        # Inset top caption header strip (translucent matte gradient bar inside top of inset)
        header_lines = 92 + (32 if inset.get("detail") else 0) + (27 if inset.get("note") else 0)
        header_h = int(round(header_lines * scale * ss))
        draw.rectangle([tx0, ty0, tx1, ty0 + header_h], fill=(6, 10, 16, 190))
        draw.line([(tx0, ty0 + header_h), (tx1, ty0 + header_h)], fill=hex_to_rgba(accent, 95), width=max(1, int(round(1.5 * scale * ss))))

        hx = tx0 + 26 * scale * ss
        hy = ty0 + 18 * scale * ss
        if inset.get("title"):
            draw.text((hx, hy), inset["title"], font=fonts["inset_title"], fill=hex_to_rgba(accent, 250), anchor="la")
            hy += 52 * scale * ss
        if inset.get("subtitle"):
            draw.text((hx, hy), inset["subtitle"], font=fonts["inset_sub"], fill=hex_to_rgba("#E6EEF8", 230), anchor="la")
            hy += 27 * scale * ss
        if inset.get("detail"):
            draw.text((hx, hy), inset["detail"], font=fonts["inset_sub"], fill=hex_to_rgba("#A9B8CC", 215), anchor="la")
            hy += 27 * scale * ss
        if inset.get("note"):
            note_col = hex_to_rgba(inset.get("noteColor", "#A9B8CC"), 225)
            draw.text((hx, hy), inset["note"], font=fonts["inset_sub"], fill=note_col, anchor="la")

        # Inset internal angular scale bar at bottom-right of inset
        if inset.get("scaleBarArcmin") and spec.get("wcs", {}).get("pixelScaleArcsec"):
            in_arcmin = float(inset["scaleBarArcmin"])
            px_scale = float(spec["wcs"]["pixelScaleArcsec"])
            in_bar_len = (in_arcmin * 60.0 / px_scale) * zoom_x * ss
            ibx1 = tx1 - 28 * scale * ss
            ibx0 = ibx1 - in_bar_len
            iby = ty1 - 28 * scale * ss
            itick = 8 * scale * ss
            iw = max(2, int(round(2.0 * scale * ss)))
            col_ib = hex_to_rgba("#E6EEF8", 230)
            draw.line([(ibx0, iby), (ibx1, iby)], fill=(4, 6, 10, 200), width=iw + 4)
            draw.line([(ibx0, iby), (ibx1, iby)], fill=col_ib, width=iw)
            for bx in (ibx0, ibx1):
                draw.line([(bx, iby - itick), (bx, iby + itick * 0.4)], fill=col_ib, width=iw)
            draw_text_shadow(
                draw, (0.5 * (ibx0 + ibx1), iby - 16 * scale * ss),
                inset.get("scaleBarLabel", f"{in_arcmin:g}'"),
                fonts["inset_sub"], col_ib,
                shadow_offset=max(1, int(round(1.4 * ss))), anchor="mb"
            )

        # Crisp inset outer frame border
        draw.rectangle([tx0, ty0, tx1, ty1], outline=col_box, width=max(2, int(round(2.8 * scale * ss))))

    # 2b. Field object annotations
    for obj in spec.get("objects", []):
        draw_field_object(draw, obj, ss, scale, fonts)

    # 2c. Compass rose & scale bar
    if spec.get("wcs") and spec.get("scaleBar"):
        draw_compass_and_scale(draw, W, H, ss, scale, spec["wcs"], spec["scaleBar"], fonts)

    # 2d. Minimal scientific title plate
    if spec.get("plate"):
        draw_title_plate(draw, W, H, ss, scale, spec["plate"], fonts)

    # Downsample 2x supersampled overlay with LANCZOS for razor-sharp anti-aliasing
    if ss > 1:
        overlay = overlay.resize((W, H), Image.Resampling.LANCZOS)

    out_img = Image.alpha_composite(base_img, overlay).convert("RGB")

    if spec.get("outputPng"):
        Path(spec["outputPng"]).parent.mkdir(parents=True, exist_ok=True)
        out_img.save(spec["outputPng"], format="PNG", optimize=True)
        print(f"Saved PNG: {spec['outputPng']} ({W}x{H})")
    if spec.get("outputJpg"):
        Path(spec["outputJpg"]).parent.mkdir(parents=True, exist_ok=True)
        out_img.save(spec["outputJpg"], format="JPEG", quality=int(spec.get("jpgQuality", 95)), subsampling=0)
        print(f"Saved JPG: {spec['outputJpg']} ({W}x{H})")


def main():
    parser = argparse.ArgumentParser(description="Render publication-grade scientific annotations.")
    parser.add_argument("--spec", required=True, help="Path to *.annotations.json specification file")
    args = parser.parse_args()
    render_annotated_image(Path(args.spec))


if __name__ == "__main__":
    main()
