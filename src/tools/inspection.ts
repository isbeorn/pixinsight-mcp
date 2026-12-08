import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import type { BridgeClient } from '../bridge/client.js';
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
import { errText, formatChannelStats, getErrorMessage, okText } from './common.js';

const CENTER_CROP_SIZE_PX = 1024;
const DEFAULT_SHADOWS_CLIPPING = -2.8;
const MIN_TARGET_BACKGROUND = 0.05;
const MAX_TARGET_BACKGROUND = 0.6;
const DEFAULT_TARGET_BACKGROUND = 0.25;
const MIN_PREVIEW_DIMENSION = 256;
const MAX_PREVIEW_DIMENSION = 4096;
const DEFAULT_PREVIEW_DIMENSION = 1280;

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

          return okText(JSON.stringify({ filePath, headers }, null, 2));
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
        const { consoleOutput } = await bridge.executePjsr(code);

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );
}
