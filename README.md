# PixInsight MCP Server

Client-agnostic Model Context Protocol (`stdio`) server for controlling **PixInsight 1.9.5+ (V8 PJSR)** from **Claude**, **Antigravity**, or **Codex**.

Supports both:
- **Step-by-step interactive assist** with live auto-STF visual previews (`export_preview`), numeric stats, and rollback clones.
- **Whole batch processing from scratch** (raw subframes → calibration → cosmetic correction → debayer → alignment → integration → linear prep → stretch) with on-disk checkpoints (`batch-manifest.json`).

Built for **OSC**, **Mono LRGB (+Ha)**, and **Mono Narrowband (SHO/HOO)** with **BlurXTerminator (BXT)** and **NoiseXTerminator (NXT)** support and **no StarXTerminator requirement** (auto-detects `StarNet2` if installed, or falls back to native PixInsight `StarMask`).

---

## Requirements

- **PixInsight 1.9.5+** (V8 scripting runtime)
- **Node.js v22+**
- Optional third-party plugins detected automatically via `get_capabilities`: BlurXTerminator, NoiseXTerminator, StarNet2, StarXTerminator, GraXpert

---

## Quick Start (Windows)

```powershell
# 1. Install dependencies and build TypeScript
npm install
npm run build

# 2. Configure bridge folders and ImageSolver paths (auto-detects C:\Program Files\PixInsight)
npm run setup

# 3. Open PixInsight normally (no watcher script needed in default on-demand mode)

# 4. Verify connectivity
npm run ping
```

### Bridge Modes (On-Demand Default vs. Optional Watcher)

- **On-demand mode (default):** Each MCP tool call runs a short one-shot script via `PixInsight.exe --no-focus-stealing -x=...` inside your open PixInsight instance, then exits immediately. Between tool calls, PixInsight stays **100% unlocked** for manual editing on the same open images.
- **Target a specific PixInsight slot:** Set `PIXINSIGHT_SLOT=2` to run against a second PixInsight instance launched with `PixInsight.exe -n=2 --no-focus-stealing`.
- **Optional persistent watcher mode:** Set `PIXINSIGHT_BRIDGE_MODE=watcher` and run `pjsr/pixinsight-mcp-watcher.js` inside PixInsight if you want ~100 ms polling latency for tight loops. Use `scripts/windows/mcp-pause.bat`, `mcp-resume.bat`, and `mcp-stop.bat` to pause, resume, or stop the watcher.

---

## Connecting MCP Clients

Point any MCP client to `node D:\Projects\pixinsight-mcp\build\index.js` over `stdio`:

```json
{
  "mcpServers": {
    "pixinsight": {
      "command": "node",
      "args": ["D:\\Projects\\pixinsight-mcp\\build\\index.js"]
    }
  }
}
```

Works identically in:
- **Antigravity** (MCP server configuration)
- **Claude Desktop / Claude Code** (`claude_desktop_config.json` or `.mcp.json`)
- **Codex** (`config.toml` MCP server entry)

---

## Tool Groups

- **Workspace & Introspection:** `ping_pixinsight`, `get_capabilities`, `describe_process`, `list_open_images`, `open_image`, `save_image`, `clone_image`, `restore_clone`, `close_image`, `purge_undo`, `run_script`
- **Inspection:** `get_image_statistics`, `export_preview` (disk + inline MCP image), `inspect_fits_headers`
- **Pre-Processing (From Scratch):** `scan_raw_dataset`, `integrate_calibration_master`, `calibrate_frames`, `cosmetic_correction`, `debayer_frames`, `measure_subframes`, `local_normalize`, `align_and_integrate`, `align_masters`, `drizzle_integrate`
- **Post-Processing:** `remove_gradient` (GC/MGC/ABE/starless DBE), `plate_solve`, `color_calibrate`, `run_bxt`, `run_nxt` (with NXT v3 color/frequency separation), `resample_image` (`IntegerResample` / `Resample`), `crop_image`, `linear_fit`, `color_saturation`, `stretch_image`, `apply_curves`, `remove_green_cast`, `combine_channels` (RGB/LRGB/HaRGB/SHO/Foraxx/HOO/`hoo_foraxx`/`hoo_stars`/`synthetic_luminance`), `enhance_detail`, `run_pixelmath`
- **Masks & Stars:** `create_mask`, `set_mask`, `extract_stars` (auto `StarNet2` / `StarXTerminator` / native `StarMask`), `clean_star_color`, `blend_stars`
- **Batch Pipeline:** `plan_batch_pipeline`, `run_batch_pipeline`, `get_batch_status`
- **MCP Prompts:** `pixinsight_assist`, `pixinsight_batch`
- **Bundled Agent Skill:** `skills/pixinsight-narrowband` (end-to-end narrowband SHO/HOO workflow with `2× Drizzle → BXT → 1.0× IntegerResample`)

---

## Running Tests

```powershell
npm test
```
