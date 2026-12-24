import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

import type { BridgeClient } from '../bridge/client.js';
import { type InvocationLogger, readInvocationLogFile } from '../bridge/invocation-log.js';
import { readPixInsightDatabaseSettings } from '../bridge/pixinsight-settings.js';
import { toPjsrPath } from '../bridge/platform.js';
import { assertPathAllowed, isRunScriptDisabled } from '../bridge/security.js';
import {
  jsStr,
  pjsrCapabilitiesSnippet,
  pjsrCopyAstrometry,
  pjsrCreateWindowFromImage,
  pjsrRequireView,
  pjsrUndoNoSwapExpr,
} from '../pjsr-helpers/builders.js';
import type { BridgeResultSuccess, PixInsightCapabilities } from '../types.js';
import { errText, getErrorMessage, okJson, okText } from './common.js';

const PING_TIMEOUT_MS = 10_000;
const MIN_SCRIPT_TIMEOUT_MS = 1000;
const MAX_SCRIPT_TIMEOUT_MS = 3_600_000;

export type XisfCompression = 'zstd+sh' | 'zstd' | 'lz4+sh' | 'lz4' | 'zlib+sh' | 'zlib' | 'none';

export const DEFAULT_XISF_COMPRESSION: XisfCompression = 'zstd+sh';

export function resolveSaveFormatHints(
  filePath: string,
  compression: XisfCompression = DEFAULT_XISF_COMPRESSION,
  formatHints?: string
): string {
  const trimmedHints = formatHints?.trim() ?? '';

  if (trimmedHints.length > 0) {
    return trimmedHints;
  }

  if (filePath.toLowerCase().endsWith('.xisf') && compression !== 'none') {
    return `compression-codec ${compression}`;
  }

  return '';
}

export function registerWorkspaceTools(
  server: McpServer,
  bridge: BridgeClient,
  logger?: InvocationLogger
): void {
  server.tool(
    'ping_pixinsight',
    'Check whether PixInsight is running and responsive over the MCP bridge.',
    {},
    async () => {
      const res = await bridge.ping(PING_TIMEOUT_MS);
      const executingText = res.executing
        ? `\nExecuting: ${res.executing.tool} (id=${res.executing.id}, startedAt=${res.executing.startedAt})`
        : '';

      if (!res.alive) {
        return errText(`PixInsight did not respond: ${res.error ?? 'timeout'}${executingText}`);
      }

      const stateText = res.watcherState
        ? `\nBridge state: ${JSON.stringify(res.watcherState)}`
        : '';

      if (res.busy === true) {
        const activeDetail = res.executing
          ? `${res.executing.tool} (id=${res.executing.id}, startedAt=${res.executing.startedAt})`
          : 'unknown command';

        return okText(
          `PixInsight bridge is alive (mode=${res.mode}, busy=true). Active command: ${activeDetail}. Image listing skipped while busy.${stateText}`
        );
      }

      return okText(
        `PixInsight bridge is alive (mode=${res.mode}). Open images: ${res.imageCount ?? 0}.${executingText}${stateText}`
      );
    }
  );

  server.tool(
    'get_capabilities',
    'Detect installed PixInsight version, V8 runtime, ImageSolver library, available processes (BXT, NXT, StarNet2, SXT, GHS, SPFC, MGC, GradientCorrection, etc.), and configured MARS/Gaia databases. Run this at the start of a session before planning edits.',
    {},
    async () => {
      try {
        const [{ parsed, consoleOutput }, dbSettings] = await Promise.all([
          bridge.executePjsr<PixInsightCapabilities>(pjsrCapabilitiesSnippet(), {
            useSolverRunner: true,
          }),
          readPixInsightDatabaseSettings(),
        ]);

        if (!parsed) {
          return errText(`Failed to parse capability output: ${consoleOutput}`);
        }

        const hasMarsDb = dbSettings.marsDatabases.some((db) => db.exists && db.tileCount > 0);
        const canUseMars =
          hasMarsDb &&
          Boolean(parsed.processes.MultiscaleGradientCorrection) &&
          Boolean(parsed.processes.SpectrophotometricFluxCalibration);

        const piRootDir = dirname(dirname(bridge.getConfig().pixinsightPath));
        const hasAstrometricRegistration =
          Boolean(parsed.hasAstrometricRegistration) ||
          existsSync(
            join(
              piRootDir,
              'src',
              'scripts',
              'AstrometricRegistration',
              'AstrometricRegistrationEngine.js'
            )
          );
        const hasMosaicByCoordinates =
          Boolean(parsed.hasMosaicByCoordinates) ||
          existsSync(
            join(piRootDir, 'src', 'scripts', 'MosaicByCoordinates', 'MosaicByCoordinatesEngine.js')
          );

        const enriched: PixInsightCapabilities = {
          ...parsed,
          hasAstrometricRegistration,
          hasMosaicByCoordinates,
          recommendedGradientWorkflow: canUseMars ? 'mgc_mars' : 'dbe',
          recommendedMosaicWorkflow: hasAstrometricRegistration
            ? 'astrometric_registration'
            : 'gradient_merge_mosaic',
          marsDatabases: dbSettings.marsDatabases,
          gaiaDr3SpFiles: dbSettings.gaiaDr3SpFiles,
        };

        return okJson({ ...enriched });
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'describe_process',
    'Inspect the real V8 constants and default parameters of any installed PixInsight process (e.g., BlurXTerminator, GeneralizedHyperbolicStretch, ImageIntegration). Use before writing custom run_script code.',
    {
      process: z
        .string()
        .describe(
          "Process class name (e.g. 'BlurXTerminator', 'ImageCalibration', 'CurvesTransformation')"
        ),
    },
    async ({ process }) => {
      const result = await bridge.sendCommand('describe_process', '__internal__', { process });

      if (result.status === 'error') {
        return errText(result.error.message);
      }

      const out = (result as BridgeResultSuccess).outputs;
      const constantsObj = (out.constants ?? {}) as Record<string, number>;
      const constantsLines = Object.entries(constantsObj).map(
        ([k, v]) => `${out.process ?? process}.${k} = ${v}`
      );
      const text =
        `# ${out.process ?? process}\n\n` +
        `## Constants\n${constantsLines.join('\n') || '(none)'}\n\n` +
        `## Parameters (defaults)\n${String(out.parameters ?? '(unavailable)')}`;

      return okText(text);
    }
  );

  server.tool(
    'list_open_images',
    'List all currently open image windows in PixInsight with dimensions, color mode, bit depth, and active mask.',
    {},
    async () => {
      try {
        const images = await bridge.listOpenImages();

        if (images.length === 0) {
          return okText('No images are currently open in PixInsight.');
        }

        const lines = images.map(
          (img) =>
            `- **${img.id}**: ${img.width}x${img.height}, ${img.channels}ch, ` +
            `${img.isColor ? 'color' : 'mono'}, ${img.bitDepth}-bit` +
            (img.hasMask ? `, mask=${img.maskId}` : '') +
            (img.filePath ? ` (${img.filePath})` : '')
        );

        return okText(`Open images (${images.length}):\n${lines.join('\n')}`);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'open_image',
    'Open an image file (XISF, FITS, TIFF, PNG, JPEG) in PixInsight.',
    {
      filePath: z.string().describe('Absolute path to the image file'),
      closeCropMasks: z
        .boolean()
        .default(true)
        .describe('Automatically close extra crop_mask windows stored in XISF files'),
    },
    async ({ filePath, closeCropMasks }) => {
      const result = await bridge.sendCommand('open_image', '__internal__', {
        filePath: toPjsrPath(filePath),
        closeCropMasks,
      });

      if (result.status === 'error') {
        return errText(result.error.message);
      }

      const out = (result as BridgeResultSuccess).outputs;

      return okText(
        `Opened **${out.id}** (${out.width}x${out.height}, ${out.channels}ch, ${out.bitDepth}-bit)`
      );
    }
  );

  server.tool(
    'save_image',
    'Save an open PixInsight view to disk (.xisf, .fits, .tiff, .png, .jpg). Defaults to lossless zstd+sh compression for .xisf outputs.',
    {
      viewId: z.string().describe('View ID of the image to save'),
      filePath: z.string().describe('Absolute output file path'),
      overwrite: z.boolean().default(true).describe('Overwrite if the target file already exists'),
      compression: z
        .enum(['zstd+sh', 'zstd', 'lz4+sh', 'lz4', 'zlib+sh', 'zlib', 'none'])
        .default(DEFAULT_XISF_COMPRESSION)
        .describe(
          'Lossless XISF compression codec for .xisf files (default: "zstd+sh"; ignored for non-XISF formats). Pass "none" for uncompressed XISF.'
        ),
      formatHints: z
        .string()
        .optional()
        .describe(
          'Optional raw PixInsight FileFormat output hints (overrides compression when provided, e.g. "compression-codec zstd+sh").'
        ),
    },
    async ({ viewId, filePath, overwrite, compression, formatHints }) => {
      const check = assertPathAllowed(filePath, { label: 'save_image' });

      if (!check.ok) {
        return errText(check.error);
      }

      const resolvedHints = resolveSaveFormatHints(filePath, compression, formatHints);
      const result = await bridge.sendCommand('save_image', '__internal__', {
        viewId,
        filePath: toPjsrPath(filePath),
        overwrite,
        formatHints: resolvedHints,
      });

      if (result.status === 'error') {
        return errText(result.error.message);
      }

      const hintNote = resolvedHints.length > 0 ? ` (${resolvedHints})` : '';

      return okText(`Saved **${viewId}** to ${filePath}${hintNote}`);
    }
  );

  server.tool(
    'clone_image',
    'Clone an open image view into a new window (useful as a rollback checkpoint before destructive operations).',
    {
      sourceViewId: z.string().describe('Existing view ID to clone'),
      cloneViewId: z.string().describe('View ID for the new cloned window'),
      show: z
        .boolean()
        .default(true)
        .describe('Show the cloned window in the PixInsight workspace'),
    },
    async ({ sourceViewId, cloneViewId, show }) => {
      try {
        const code = `
          (function() {
            ${pjsrRequireView('src', sourceViewId)}
            var existing = ImageWindow.windowById(${jsStr(cloneViewId)});
            if (!existing.isNull) {
              throw new Error('Target clone ID already exists: ' + ${jsStr(cloneViewId)});
            }
            var img = src.image;
            ${pjsrCreateWindowFromImage('w', 'img', jsStr(cloneViewId))}
            w.mainView.beginProcess(${pjsrUndoNoSwapExpr()});
            w.mainView.image.assign(img);
            w.mainView.endProcess();
            try { w.keywords = src.window.keywords; } catch (e) {}
            ${pjsrCopyAstrometry('w', 'src.window')}
            if (${show ? 'true' : 'false'}) w.show();
            return JSON.stringify({
              id: w.mainView.id,
              width: img.width,
              height: img.height,
              channels: img.numberOfChannels
            });
          })();
        `;
        const { parsed } = await bridge.executePjsr<{ id: string }>(code);

        return okText(`Cloned **${sourceViewId}** -> **${parsed?.id ?? cloneViewId}**`);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'restore_clone',
    'Restore pixels from a saved clone back into a working view (safe rollback).',
    {
      targetViewId: z.string().describe('Working view ID to overwrite'),
      cloneViewId: z.string().describe('Clone view ID to copy pixels from'),
    },
    async ({ targetViewId, cloneViewId }) => {
      try {
        const code = `
          (function() {
            ${pjsrRequireView('dst', targetViewId)}
            ${pjsrRequireView('src', cloneViewId)}
            dst.beginProcess();
            dst.image.assign(src.image);
            dst.endProcess();
            return 'Restored ' + dst.id + ' from ' + src.id;
          })();
        `;
        const { consoleOutput } = await bridge.executePjsr(code);

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'close_image',
    'Safely close an open image window (detaches masks, purges undo history, drains UI events).',
    {
      viewId: z.string().describe('View ID of the window to close'),
    },
    async ({ viewId }) => {
      try {
        const msg = await bridge.safeCloseView(viewId);

        return okText(msg);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'purge_undo',
    'Purge PixInsight undo history to reclaim swap disk space and RAM without altering image pixels.',
    {
      viewId: z
        .string()
        .optional()
        .describe('Specific view ID to purge; omit to purge all open windows'),
    },
    async ({ viewId }) => {
      try {
        const code = viewId
          ? `
            (function() {
              var w = ImageWindow.windowById(${jsStr(viewId)});
              if (w.isNull) throw new Error('Window not found: ' + ${jsStr(viewId)});
              w.purge();
              CoreApplication.processEvents();
              return 'Purged undo history for ' + w.mainView.id;
            })();
          `
          : `
            (function() {
              var ws = ImageWindow.windows;
              var n = 0;
              for (var i = 0; i < ws.length; ++i) {
                try { ws[i].purge(); n++; } catch (e) {}
              }
              CoreApplication.processEvents();
              return 'Purged undo history on ' + n + ' open window(s).';
            })();
          `;
        const { consoleOutput } = await bridge.executePjsr(code);

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'run_script',
    'Execute custom PJSR JavaScript inside PixInsight V8 runtime (escape hatch for processes without dedicated tools). Call describe_process first to verify real process property names.',
    {
      code: z.string().describe('PJSR JavaScript code to evaluate in PixInsight'),
      timeoutMs: z
        .number()
        .int()
        .min(MIN_SCRIPT_TIMEOUT_MS)
        .max(MAX_SCRIPT_TIMEOUT_MS)
        .optional()
        .describe('Optional timeout in milliseconds (default 300000)'),
    },
    async ({ code, timeoutMs }) => {
      if (isRunScriptDisabled()) {
        return errText('run_script is disabled by PIXINSIGHT_DISABLE_RUN_SCRIPT.');
      }

      try {
        const { consoleOutput } = await bridge.executePjsr(code, timeoutMs);

        return okText(consoleOutput || 'Script executed.');
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  if (logger) {
    server.tool(
      'start_log_run',
      'Start a new labeled processing run in the MCP tool invocation log (and optionally mirror JSONL entries to a file next to the target output directory). Call at the beginning of a workflow so get_session_log isolates this target.',
      {
        label: z
          .string()
          .optional()
          .describe('Optional target or workflow label (e.g. "M101_Broadband_LRGB")'),
        mirrorPath: z
          .string()
          .optional()
          .describe(
            'Optional path to mirror this run JSONL log (e.g. "<outputDir>/M101.invocations.jsonl")'
          ),
        resume: z
          .boolean()
          .default(false)
          .describe(
            'Load prior entries from resumeFromPath or an existing mirrorPath into the new run so multi-day sessions keep a single continuous log'
          ),
        resumeFromPath: z
          .string()
          .optional()
          .describe(
            'Optional existing JSONL log file to resume from (defaults to mirrorPath when resume=true)'
          ),
      },
      async ({ label, mirrorPath, resume, resumeFromPath }) => {
        if (mirrorPath && mirrorPath.trim().length > 0) {
          const check = assertPathAllowed(mirrorPath.trim(), {
            extraAllowedDirs: [join(bridge.getConfig().bridgeDir, 'logs')],
            label: 'start_log_run mirrorPath',
          });

          if (!check.ok) {
            return errText(check.error);
          }
        }

        try {
          const info = await logger.startRun(label, mirrorPath, { resume, resumeFromPath });

          return okJson({ ...info });
        } catch (err) {
          return errText(getErrorMessage(err));
        }
      }
    );

    server.tool(
      'get_session_log',
      'Retrieve exact recorded MCP tool invocations (tool names, full validated parameters, timings, status, and result summaries) for traceability and generating replayable <output_stem>.history.md sidecars.',
      {
        scope: z
          .enum(['current_run', 'all_session'])
          .default('current_run')
          .describe('Return entries from the active run or the entire MCP session'),
        mutatingOnly: z
          .boolean()
          .default(false)
          .describe(
            'When true, include only mutating/workflow tools and omit read-only inspections'
          ),
        includeErrors: z
          .boolean()
          .default(true)
          .describe('Include failed tool invocations in the returned entries'),
        sinceSeq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Return only entries with sequence number strictly greater than this value'),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Optional maximum number of most recent matching entries to return'),
        format: z
          .enum(['json', 'markdown'])
          .default('json')
          .describe('Output format: structured JSON or a Markdown replay draft'),
        exportPath: z
          .string()
          .optional()
          .describe(
            'Optional file path to write the filtered log (JSONL if ending in .jsonl, otherwise matching format)'
          ),
        logPath: z
          .string()
          .optional()
          .describe(
            'Optional path to an existing JSONL log file on disk to read instead of the in-memory session'
          ),
      },
      async ({
        scope,
        mutatingOnly,
        includeErrors,
        sinceSeq,
        limit,
        format,
        exportPath,
        logPath,
      }) => {
        if (exportPath && exportPath.trim().length > 0) {
          const check = assertPathAllowed(exportPath.trim(), {
            extraAllowedDirs: [join(bridge.getConfig().bridgeDir, 'logs')],
            label: 'get_session_log exportPath',
          });

          if (!check.ok) {
            return errText(check.error);
          }
        }

        try {
          const trimmedLogPath = logPath?.trim() ?? '';
          const isExternalFile = trimmedLogPath.length > 0;
          const filter = {
            scope,
            mutatingOnly,
            includeErrors,
            sinceSeq,
            limit,
          };
          const entries = isExternalFile
            ? await logger.getEntriesFromFile(trimmedLogPath, filter)
            : await logger.getEntries(filter);
          const priorEntries =
            isExternalFile && format === 'markdown'
              ? await readInvocationLogFile(trimmedLogPath)
              : undefined;
          const run = logger.getRunInfo();

          let exportedPath: string | undefined;

          if (exportPath && exportPath.trim().length > 0) {
            const trimmed = exportPath.trim();
            const fileFormat = trimmed.toLowerCase().endsWith('.jsonl')
              ? 'jsonl'
              : format === 'markdown'
                ? 'markdown'
                : 'json';
            exportedPath = await logger.exportLog(trimmed, entries, fileFormat, priorEntries);
          }

          if (format === 'markdown') {
            const draft = logger.formatMarkdownDraft(entries, priorEntries);
            const prefix = exportedPath ? `Exported Markdown log to \`${exportedPath}\`.\n\n` : '';

            return okText(`${prefix}${draft}`);
          }

          return okJson({
            run,
            ...(isExternalFile ? { logPath: trimmedLogPath } : {}),
            ...(exportedPath ? { exportedPath } : {}),
            count: entries.length,
            entries,
          });
        } catch (err) {
          return errText(getErrorMessage(err));
        }
      }
    );
  }
}
