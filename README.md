# pixinsight-mcp

An MCP (`stdio`) server for driving **PixInsight 1.9.5+ (V8)** from Claude, Antigravity, or Codex.

It runs short on-demand PJSR scripts inside your open PixInsight instance (`-x`), so PixInsight stays unlocked between tool calls and you can jump in manually at any point.

## What It Does

- **Interactive processing:** inspect stats and stretched/1:1 previews, clone before risky steps, mask, stretch, combine, and polish.
- **Exact invocation traceability:** automatically logs every MCP tool call (exact tool name, full validated parameters, timings, status and result summary) to append-only JSONL under `~/.pixinsight-mcp/bridge/logs/` with `start_log_run` and `get_session_log` for generating replayable `.history.md` sidecars.
- **Full pre-processing & batch runs:** scan raw FITS/XISF folders, calibrate, cosmetic-correct, debayer, grade subframes, run `LocalNormalization`, `2x Drizzle`, and save checkpoints (`batch-manifest.json`).
- **Auto-detects your plugins:** uses BlurXTerminator, NoiseXTerminator (including v3 color/frequency separation), and StarNet2 or StarXTerminator when installed, falling back to native PixInsight `StarMask` if neither star-removal plugin is present.
- **Workflows:** OSC, Mono LRGB (+Ha), Mono Narrowband (SHO, Foraxx SHO, HOO, dynamic Foraxx HOO + synthetic RGB stars).

## Requirements

- **PixInsight 1.9.5+** (tested on 1.9.6 / V8)
- **Node.js 22+**
- Optional plugins: BlurXTerminator, NoiseXTerminator, StarNet2 or StarXTerminator

## Setup

```powershell
git clone <repo-url>
cd pixinsight-mcp

npm install
npm run build
npm run setup
```

Then open PixInsight normally and check the connection:

```powershell
npm run ping
```

No watcher script is needed in the default on-demand mode.

## Connect an MCP Client

Add the built server to your MCP client config (Antigravity, Claude Desktop / Claude Code, or Codex):

```json
{
  "mcpServers": {
    "pixinsight": {
      "command": "node",
      "args": ["<path-to-repo>/build/index.js"]
    }
  }
}
```

## Optional Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `PIXINSIGHT_BRIDGE_MODE` | `ondemand` | `ondemand` runs one-shot `-x` scripts; `watcher` talks to `pjsr/pixinsight-mcp-watcher.js` |
| `PIXINSIGHT_SLOT` | *(unset)* | Target a specific PixInsight instance slot (e.g. `2` for `PixInsight.exe -n=2`) |
| `PIXINSIGHT_BIN` / `PIXINSIGHT_EXE` | auto-detected | Explicit path to `PixInsight.exe` |
| `PIXINSIGHT_BRIDGE_DIR` | `~/.pixinsight-mcp/bridge` | Override bridge IPC directory |
| `PIXINSIGHT_PREVIEW_MAX_AGE_DAYS` | `7` | Maximum age in days before old preview files are pruned (`0` disables) |
| `PIXINSIGHT_PREVIEW_MAX_FILES` | `200` | Maximum number of preview files retained on disk (`0` disables) |
| `PIXINSIGHT_LOG_MAX_AGE_DAYS` | `30` | Maximum age in days before old session log files are pruned (`0` disables) |
| `PIXINSIGHT_LOG_MAX_FILES` | `100` | Maximum number of session log files retained on disk (`0` disables) |
| `PIXINSIGHT_DISABLE_RUN_SCRIPT` | *(unset)* | Set to `1` or `true` to disable the `run_script` escape-hatch tool |
| `PIXINSIGHT_ALLOWED_DIRS` | *(unset)* | Path-delimiter-separated (`;` on Windows, `:` on POSIX) list of directories allowed for `save_image`, `start_log_run` `mirrorPath`, `get_session_log` `exportPath` and `export_preview` `outputPath` (bridge logs and previews directories remain allowed) |

In `watcher` mode, use `scripts/windows/mcp-pause.bat`, `mcp-resume.bat`, and `mcp-stop.bat` to pause or stop the watcher.

## MCP Capabilities

- **Tool annotations:** Registered tools declare standard MCP safety hints (`readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`) so clients can distinguish read-only inspections from destructive image or filesystem operations.
- **Progress notifications, cancellation & bridge coordination:** Long-running commands emit MCP `notifications/progress` updates and respect client cancellation via `AbortSignal`. In `watcher` mode, concurrent requests are queued cleanly and active execution status is exposed through `executing.json`.
- **Protocol logging, validation error logging & graceful shutdown:** Operational diagnostics (such as `plate_solve` VizieR fallbacks) are emitted via MCP `notifications/message`, pre-handler input validation and tool-lookup errors are recorded in the invocation log without double-logging, and `SIGINT`/`SIGTERM` flush pending logs before closing the server.
- **Structured tool output (`structuredContent`):** JSON-returning tools (`get_capabilities`, `start_log_run`, `get_session_log` in `json` format, `plan_batch_pipeline`, `get_batch_status`, `check_bayer_pattern`, `inspect_fits_headers`, `scan_raw_dataset`, `scan_mosaic_dataset` and `analyze_mosaic_composition`) return matching `structuredContent` objects while preserving `content[0].text` JSON for backwards compatibility.

## Read-Only MCP Resources

| Resource URI | Purpose |
|---|---|
| `pixinsight://session/log` | Current session tool invocation log entries |
| `pixinsight://session/history-draft` | Markdown replay draft generated from recorded invocations |
| `pixinsight://bridge/status` | Live bridge mode, directory and execution status (including `executing.json` busy state when active) |
| `pixinsight://workspace/images` | Currently open PixInsight image windows and metadata |

## Tools Overview

| Category | Tools |
|---|---|
| **Workspace** | `ping_pixinsight`, `get_capabilities`, `describe_process`, `list_open_images`, `open_image`, `save_image`, `clone_image`, `restore_clone`, `close_image`, `purge_undo`, `run_script`, `start_log_run`, `get_session_log` |
| **Inspection** | `get_image_statistics`, `export_preview`, `inspect_fits_headers` |
| **Pre-Processing** | `scan_raw_dataset`, `integrate_calibration_master`, `calibrate_frames`, `cosmetic_correction`, `debayer_frames`, `measure_subframes`, `local_normalize`, `align_and_integrate`, `align_masters`, `drizzle_integrate` |
| **Mosaic** | `scan_mosaic_dataset`, `analyze_mosaic_composition`, `stitch_mosaic` (`AstrometricRegistration` / `GradientMergeMosaic`) |
| **Post-Processing** | `remove_gradient` (`gc`/`mgc`/`abe`/`dbe`), `plate_solve`, `color_calibrate`, `run_bxt`, `run_nxt`, `resample_image`, `crop_image`, `linear_fit`, `color_saturation`, `stretch_image`, `apply_curves`, `remove_green_cast`, `combine_channels`, `enhance_detail`, `run_pixelmath` |
| **Masks & Stars** | `create_mask`, `set_mask`, `extract_stars`, `clean_star_color`, `blend_stars` |
| **Batch & Prompts** | `plan_batch_pipeline`, `run_batch_pipeline`, `get_batch_status` · Prompts: `pixinsight_assist`, `pixinsight_batch` |

## Bundled Skills

- `skills/pixinsight-narrowband/` — Mono narrowband (SHO, Foraxx SHO, HOO, dynamic Foraxx HOO + synthetic RGB stars) with `LocalNormalization`, `2x Drizzle -> BXT -> 1.0x IntegerResample`, stretched `StarNet2` unscreen, `1:1` QA checks, and replayable `.history.md` sidecars.
- `skills/pixinsight-broadband/` — Broadband OSC, Mono LRGB, and HaLRGB (galaxies, reflection/dark dust/IFN, star clusters) with CFA/2x Drizzle, combined-RGB edge-pinned DBE, `BXT Correct-Only -> SPCC -> BXT Sharpen`, restrained `ArcsinhStretch` + GHS, `1:1` QA checks, and replayable `.history.md` sidecars.
- `skills/pixinsight-mosaic/` — Multi-panel narrowband and broadband mosaics with pre-stacking composition & overlap verification (`scan_mosaic_dataset` + `analyze_mosaic_composition`), centered per-panel reference frame selection, per-panel `2x Drizzle -> BXT -> 1.0x`, seamless PixInsight 1.9.6 `AstrometricRegistration` stitching (or `GradientMergeMosaic` fallback), global MARS MGC, and handoff to `pixinsight-narrowband` / `pixinsight-broadband`.
- `skills/pixinsight-annotate/` — Publication-grade scientific annotations with TAN WCS verification, zoomed cutout insets with dual projection lines, true North/East compass roses, angular scale bars, minimal metadata plates, and replayable `.annotations.json` sidecars.

Copy any folder into your agent's skills directory (for example `~/.agents/skills/`) to enable it globally.

## Development & Checks

```powershell
npm test          # Unit + MCP stdio server + PJSR compliance tests
npm run lint      # ESLint
npm run smoke     # Live round-trip smoke test against a running PixInsight instance
```
