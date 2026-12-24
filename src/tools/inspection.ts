import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import type { BridgeClient } from '../bridge/client.js';
import { assertPathAllowed } from '../bridge/security.js';
import {
  jsPath,
  pjsrAutoStfSnippet,
  pjsrCreateWindowFromImage,
  pjsrRequireView,
  pjsrSafeCloseWindowSnippet,
  pjsrUndoNoSwapExpr,
} from '../pjsr-helpers/builders.js';
import { readQuickAstroHeaders } from '../pjsr-helpers/fits-scanner.js';
import type { BridgeResultSuccess, ChannelStatistics } from '../types.js';
import { errText, formatChannelStats, getErrorMessage, okJson, okText } from './common.js';

const CENTER_CROP_SIZE_PX = 1024;
const DEFAULT_SHADOWS_CLIPPING = -2.8;
const MIN_TARGET_BACKGROUND = 0.05;
const MAX_TARGET_BACKGROUND = 0.6;
const DEFAULT_TARGET_BACKGROUND = 0.25;
const MIN_PREVIEW_DIMENSION = 256;
const MAX_PREVIEW_DIMENSION = 4096;
const DEFAULT_PREVIEW_DIMENSION = 1280;
const DEFAULT_BAYER_REGION_SIZE = 256;
const MIN_BAYER_REGION_SIZE = 64;
const MAX_BAYER_REGION_SIZE = 1024;
// A clean debayered stack measured up to |z| 7.5 (green diagonal only); CFA drizzle artifacts measured 16-40.
const DEFAULT_BAYER_Z_THRESHOLD = 10;
// Pixels brighter than this multiple of the region median (stars) are replaced by the median.
const BAYER_BRIGHT_PIXEL_FACTOR = 3;
const BAYER_BRIGHT_PIXEL_OFFSET = 0.01;
const MAD_TO_SIGMA = 1.4826;

export interface ExportPreviewParams {
  viewId: string;
  autoStretch: boolean;
  linkedStretch: boolean;
  shadowsClipping: number;
  targetBackground: number;
  region: 'full' | 'center' | 'custom';
  cropRect?: { x: number; y: number; width: number; height: number };
  maxDimension: number;
  format: 'jpg' | 'png';
  outputPath?: string;
}

export async function renderPreviewImage(
  bridge: BridgeClient,
  params: ExportPreviewParams
): Promise<{
  filePath: string;
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  appliedAutoStretch: boolean;
}> {
  await bridge.ensureDirectories();
  const safeName = params.viewId.replace(/[^A-Za-z0-9_-]/g, '_');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const ext = params.format === 'png' ? 'png' : 'jpg';
  const outputPath =
    params.outputPath ||
    join(bridge.getPreviewsDir(), `${safeName}_${params.region}_${stamp}.${ext}`);

  const cropCode =
    params.region === 'center'
      ? `
        var cw = Math.min(${CENTER_CROP_SIZE_PX}, img.width);
        var ch = Math.min(${CENTER_CROP_SIZE_PX}, img.height);
        var cx = Math.floor((img.width - cw) / 2);
        var cy = Math.floor((img.height - ch) / 2);
        var C = new Crop;
        C.leftMargin = -cx;
        C.topMargin = -cy;
        C.rightMargin = -(img.width - (cx + cw));
        C.bottomMargin = -(img.height - (cy + ch));
        C.mode = Crop.AbsolutePixels;
        C.executeOn(tmp.mainView);
      `
      : params.region === 'custom' && params.cropRect
        ? `
          var cx = Math.max(0, Math.min(img.width - 1, ${Math.floor(params.cropRect.x)}));
          var cy = Math.max(0, Math.min(img.height - 1, ${Math.floor(params.cropRect.y)}));
          var cw = Math.max(1, Math.min(img.width - cx, ${Math.floor(params.cropRect.width)}));
          var ch = Math.max(1, Math.min(img.height - cy, ${Math.floor(params.cropRect.height)}));
          var C = new Crop;
          C.leftMargin = -cx;
          C.topMargin = -cy;
          C.rightMargin = -(img.width - (cx + cw));
          C.bottomMargin = -(img.height - (cy + ch));
          C.mode = Crop.AbsolutePixels;
          C.executeOn(tmp.mainView);
        `
        : '';

  const resizeCode =
    params.maxDimension > 0 && params.region === 'full'
      ? `
        var curW = tmp.mainView.image.width;
        var curH = tmp.mainView.image.height;
        var maxSide = Math.max(curW, curH);
        if (maxSide > ${params.maxDimension}) {
          var scale = ${params.maxDimension} / maxSide;
          var R = new Resample;
          R.xSize = scale;
          R.ySize = scale;
          R.mode = Resample.RelativeDimensions;
          R.interpolation = Resample.Auto;
          R.executeOn(tmp.mainView);
        }
      `
      : '';

  const stfCode = params.autoStretch
    ? `
      var __needStretch = true;
      ${pjsrAutoStfSnippet('tmp.mainView', {
        shadowsClipping: params.shadowsClipping,
        targetBackground: params.targetBackground,
        linked: params.linkedStretch,
      })}
    `
    : `var __needStretch = false;`;

  const code = `
    (function() {
      ${pjsrRequireView('src', params.viewId)}
      var img = src.image;
      var tmpId = '__mcp_prev_' + Date.now();
      ${pjsrCreateWindowFromImage('tmp', 'img', 'tmpId')}
      try {
        tmp.mainView.beginProcess(${pjsrUndoNoSwapExpr()});
        tmp.mainView.image.assign(img);
        tmp.mainView.endProcess();

        ${cropCode}
        ${stfCode}
        ${resizeCode}

        var outW = tmp.mainView.image.width;
        var outH = tmp.mainView.image.height;
        var outPath = ${jsPath(outputPath)};
        var parentDir = File.extractDrive(outPath) + File.extractDirectory(outPath);
        if (parentDir && !File.directoryExists(parentDir)) {
          File.createDirectory(parentDir, true);
        }
        var ok = tmp.saveAs(outPath, false, false, false, false);
        if (!ok) throw new Error('Failed to save preview to ' + outPath);
        return JSON.stringify({
          filePath: outPath,
          width: outW,
          height: outH,
          appliedAutoStretch: __needStretch
        });
      } finally {
        ${pjsrSafeCloseWindowSnippet('tmp')}
      }
    })();
  `;

  const { parsed } = await bridge.executePjsr<{
    filePath: string;
    width: number;
    height: number;
    appliedAutoStretch: boolean;
  }>(code);

  return {
    filePath: outputPath,
    mimeType: params.format === 'png' ? 'image/png' : 'image/jpeg',
    width: parsed?.width ?? 0,
    height: parsed?.height ?? 0,
    appliedAutoStretch: parsed?.appliedAutoStretch ?? params.autoStretch,
  };
}

export function registerInspectionTools(server: McpServer, bridge: BridgeClient): void {
  server.tool(
    'get_image_statistics',
    'Compute per-channel statistics (median, mean, MAD, stdDev, min, max, low/high clipping %) for an open PixInsight image.',
    {
      viewId: z.string().describe('View ID of the open image'),
    },
    async ({ viewId }) => {
      const result = await bridge.sendCommand('get_image_statistics', '__internal__', { viewId });

      if (result.status === 'error') {
        return errText(result.error.message);
      }

      const out = (result as BridgeResultSuccess).outputs;
      const stats = (out.statistics ?? []) as ChannelStatistics[];

      return okText(formatChannelStats(viewId, stats));
    }
  );

  server.tool(
    'export_preview',
    'Export a non-destructive preview of an open PixInsight image (optionally auto-stretched and cropped to 1:1 center or custom rect). Saves to disk and returns an inline MCP image by default so the assistant can inspect the image visually.',
    {
      viewId: z.string().describe('Open view ID to preview'),
      autoStretch: z
        .boolean()
        .default(true)
        .describe(
          'Apply a temporary auto-STF stretch on the preview clone (leaves the open view untouched)'
        ),
      linkedStretch: z
        .boolean()
        .default(true)
        .describe(
          'Link RGB channels during auto-STF (set false for uncalibrated linear RGB or SHO)'
        ),
      shadowsClipping: z
        .number()
        .default(DEFAULT_SHADOWS_CLIPPING)
        .describe('STF shadows clipping in MAD units (default -2.8)'),
      targetBackground: z
        .number()
        .min(MIN_TARGET_BACKGROUND)
        .max(MAX_TARGET_BACKGROUND)
        .default(DEFAULT_TARGET_BACKGROUND)
        .describe('STF target background median (default 0.25)'),
      region: z
        .enum(['full', 'center', 'custom'])
        .default('full')
        .describe(
          'full = resized full frame; center = 1:1 1024px center crop; custom = exact cropRect'
        ),
      cropRect: z
        .object({
          x: z.number().int().min(0),
          y: z.number().int().min(0),
          width: z.number().int().min(1),
          height: z.number().int().min(1),
        })
        .optional()
        .describe("Required when region='custom'"),
      maxDimension: z
        .number()
        .int()
        .min(MIN_PREVIEW_DIMENSION)
        .max(MAX_PREVIEW_DIMENSION)
        .default(DEFAULT_PREVIEW_DIMENSION)
        .describe("Maximum width or height for region='full' (default 1280px)"),
      format: z.enum(['jpg', 'png']).default('jpg').describe('Output image format'),
      outputPath: z
        .string()
        .optional()
        .describe('Optional explicit output path; defaults to ~/.pixinsight-mcp/previews/'),
      returnInlineImage: z
        .boolean()
        .default(true)
        .describe(
          'Return inline base64 image in MCP tool output (set false to save tokens in batch mode)'
        ),
    },
    async (params) => {
      if (params.outputPath) {
        const check = assertPathAllowed(params.outputPath, {
          extraAllowedDirs: [bridge.getPreviewsDir()],
          label: 'export_preview outputPath',
        });

        if (!check.ok) {
          return errText(check.error);
        }
      }

      try {
        const preview = await renderPreviewImage(bridge, params);
        const summary =
          `Exported preview for **${params.viewId}** (${preview.width}x${preview.height}, ` +
          `autoStretch=${preview.appliedAutoStretch}, region=${params.region})\n` +
          `Saved to: ${preview.filePath}`;

        if (!params.returnInlineImage) {
          return okText(summary);
        }

        const bytes = await readFile(preview.filePath);
        const base64 = bytes.toString('base64');

        return {
          content: [
            { type: 'text' as const, text: summary },
            {
              type: 'image' as const,
              data: base64,
              mimeType: preview.mimeType,
            },
          ],
        };
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'check_bayer_pattern',
    'Measure a residual Bayer (2x2 checkerboard) pattern in an OSC/DSLR image. For each channel in nine regions (corners, edge centres, centre) it projects the pixels onto the three period-2 patterns (columns, rows, diagonal) and returns z-scores against the local noise. CFA drizzle without enough dithering gives |z| above 10, often with red and blue of opposite sign at the frame edges. Isolated values of 5-8 in one channel are usually invisible; confirm with a 1:1 export_preview.',
    {
      viewId: z.string().describe('Open view ID (linear stack or stretched result)'),
      regionSize: z
        .number()
        .int()
        .min(MIN_BAYER_REGION_SIZE)
        .max(MAX_BAYER_REGION_SIZE)
        .default(DEFAULT_BAYER_REGION_SIZE)
        .describe('Square region size in pixels (even values; default 256)'),
      zThreshold: z
        .number()
        .positive()
        .default(DEFAULT_BAYER_Z_THRESHOLD)
        .describe('Report patternDetected when any |z| exceeds this value (default 10)'),
    },
    async ({ viewId, regionSize, zThreshold }) => {
      const size = regionSize - (regionSize % 2);
      const code = `
        (function() {
          ${pjsrRequireView('v', viewId)}
          var img = v.image;
          var S = Math.min(${size}, img.width - (img.width % 2), img.height - (img.height % 2));
          var W = img.width, H = img.height;
          var xs = [0, Math.floor((W - S) / 2), W - S];
          var ys = [0, Math.floor((H - S) / 2), H - S];
          var names = [['topLeft', 'top', 'topRight'], ['left', 'center', 'right'], ['bottomLeft', 'bottom', 'bottomRight']];
          var buf = new Float32Array(S * S);
          var regions = [];
          var maxAbsZ = 0;
          for (var ry = 0; ry < 3; ++ry) {
            for (var rx = 0; rx < 3; ++rx) {
              var x0 = xs[rx] - (xs[rx] % 2);
              var y0 = ys[ry] - (ys[ry] % 2);
              var channels = [];
              for (var c = 0; c < img.numberOfChannels; ++c) {
                img.getSamples(buf, new Rect(x0, y0, x0 + S, y0 + S), c);
                var sorted = Array.prototype.slice.call(buf).sort(function(p, q) { return p - q; });
                var med = sorted[sorted.length >> 1];
                var limit = med * ${BAYER_BRIGHT_PIXEL_FACTOR} + ${BAYER_BRIGHT_PIXEL_OFFSET};
                var sx = 0, sy = 0, sxy = 0;
                for (var y = 0; y < S; ++y) {
                  for (var x = 0; x < S; ++x) {
                    var val = buf[y * S + x];
                    if (val > limit) {
                      val = med;
                    }
                    var px = (x & 1) ? -1 : 1;
                    var py = (y & 1) ? -1 : 1;
                    sx += px * val;
                    sy += py * val;
                    sxy += px * py * val;
                  }
                }
                var diffs = [];
                for (var y2 = 0; y2 < S; ++y2) {
                  for (var x2 = 0; x2 + 2 < S; x2 += 2) {
                    var a = Math.min(buf[y2 * S + x2], limit);
                    var b = Math.min(buf[y2 * S + x2 + 2], limit);
                    diffs.push(Math.abs(a - b));
                  }
                }
                diffs.sort(function(p, q) { return p - q; });
                var sigma = diffs[diffs.length >> 1] * ${MAD_TO_SIGMA} / Math.SQRT2;
                var n = S * S;
                var se = sigma > 0 ? sigma / Math.sqrt(n) : 0;
                var z = se > 0 ? [sx / n / se, sy / n / se, sxy / n / se] : [0, 0, 0];
                for (var k = 0; k < 3; ++k) {
                  maxAbsZ = Math.max(maxAbsZ, Math.abs(z[k]));
                }
                channels.push({ zColumns: +z[0].toFixed(1), zRows: +z[1].toFixed(1), zDiagonal: +z[2].toFixed(1) });
              }
              regions.push({ region: names[ry][rx], x: x0, y: y0, size: S, channels: channels });
            }
          }
          return JSON.stringify({ viewId: v.id, maxAbsZ: +maxAbsZ.toFixed(1), regions: regions });
        })();
      `;

      try {
        const { parsed } = await bridge.executePjsr<{
          viewId: string;
          maxAbsZ: number;
          regions: unknown[];
        }>(code);

        if (!parsed) {
          return errText('check_bayer_pattern returned no result.');
        }

        const result = { ...parsed, zThreshold, patternDetected: parsed.maxAbsZ > zThreshold };

        return okJson(result);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'inspect_fits_headers',
    'Read FITS/XISF metadata keywords (filter, exposure, temperature, Bayer pattern, WCS, object) from either an open PixInsight view or a file on disk.',
    {
      viewId: z
        .string()
        .optional()
        .describe('Open view ID in PixInsight (mutually exclusive with filePath)'),
      filePath: z
        .string()
        .optional()
        .describe(
          'Absolute path to a .fits/.fit/.xisf file on disk (reads directly without opening in PixInsight)'
        ),
    },
    async ({ viewId, filePath }) => {
      if (!viewId && !filePath) {
        return errText('Provide either viewId or filePath.');
      }

      try {
        if (filePath) {
          const headers = await readQuickAstroHeaders(filePath);

          return okJson({ filePath, headers });
        }

        if (!viewId) {
          return errText('Provide either viewId or filePath.');
        }

        const code = `
          (function() {
            ${pjsrRequireView('v', viewId)}
            var kws = v.window.keywords;
            var out = {};
            for (var i = 0; i < kws.length; ++i) {
              out[kws[i].name] = kws[i].strippedValue;
            }
            return JSON.stringify({ viewId: v.id, hasAstrometricSolution: v.window.hasAstrometricSolution, headers: out });
          })();
        `;
        const { parsed, consoleOutput } = await bridge.executePjsr<Record<string, unknown>>(code);

        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return okJson(parsed, consoleOutput);
        }

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );
}
