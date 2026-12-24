import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type {
  LogRunInfo,
  SessionLogFilter,
  ToolInvocationCategory,
  ToolInvocationRecord,
  ToolInvocationStatus,
} from '../types.js';
import { expandHome } from './platform.js';
import { type McpNotification, runWithRequestContext } from './request-context.js';

const MAX_RESULT_SUMMARY_CHARS = 1200;
const SESSION_ID_UUID_CHARS = 8;

const READ_ONLY_TOOLS = new Set<string>([
  'ping_pixinsight',
  'get_capabilities',
  'describe_process',
  'list_open_images',
  'get_image_statistics',
  'export_preview',
  'check_bayer_pattern',
  'inspect_fits_headers',
  'scan_raw_dataset',
  'measure_subframes',
  'scan_mosaic_dataset',
  'analyze_mosaic_composition',
  'plan_batch_pipeline',
  'get_batch_status',
]);

const META_TOOLS = new Set<string>(['start_log_run', 'get_session_log']);

// Querying the log should not append recursive entries to itself.
const UNLOGGED_TOOLS = new Set<string>(['get_session_log']);

const TOOL_TO_PROCESS_HINT: Record<string, string> = {
  integrate_calibration_master: 'ImageIntegration',
  calibrate_frames: 'ImageCalibration',
  cosmetic_correction: 'CosmeticCorrection',
  debayer_frames: 'Debayer',
  measure_subframes: 'SubframeSelector',
  local_normalize: 'LocalNormalization',
  align_and_integrate: 'StarAlignment + ImageIntegration',
  align_masters: 'StarAlignment',
  drizzle_integrate: 'DrizzleIntegration',
  stitch_mosaic: 'AstrometricRegistration / GradientMergeMosaic',
  remove_gradient: 'GradientCorrection / MultiscaleGradientCorrection / ABE / DBE',
  plate_solve: 'ImageSolver',
  flux_calibrate: 'SpectrophotometricFluxCalibration',
  color_calibrate:
    'SpectrophotometricColorCalibration / BackgroundNeutralization / ColorCalibration',
  run_bxt: 'BlurXTerminator',
  run_nxt: 'NoiseXTerminator',
  resample_image: 'IntegerResample / Resample',
  crop_image: 'DynamicCrop',
  linear_fit: 'LinearFit',
  color_saturation: 'ColorSaturation',
  stretch_image: 'GeneralizedHyperbolicStretch / HistogramTransformation / ArcsinhStretch',
  apply_curves: 'CurvesTransformation',
  remove_green_cast: 'SCNR',
  combine_channels: 'ChannelCombination / LRGBCombination / PixelMath',
  enhance_detail: 'HDRMultiscaleTransform / LocalHistogramEqualization',
  run_pixelmath: 'PixelMath',
  create_mask: 'RangeSelection / StarMask / Luminance / Clone',
  set_mask: 'ImageWindow Mask Control',
  extract_stars: 'StarNet2 / StarXTerminator / StarMask',
  blend_stars: 'PixelMath (Star Reblend)',
  clean_star_color: 'SCNR + CurvesTransformation (Star Color)',
  run_script: 'Custom PJSR Script',
};

interface McpContentItem {
  type?: unknown;
  text?: unknown;
  mimeType?: unknown;
}

interface McpToolResultLike {
  content?: unknown;
  isError?: unknown;
}

interface ActiveMaskState {
  maskViewId: string;
  inverted: boolean;
}

function buildSessionId(): string {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').replace('Z', 'Z');
  const shortUuid = randomUUID().slice(0, SESSION_ID_UUID_CHARS);

  return `${stamp}-${shortUuid}`;
}

export function classifyTool(toolName: string): ToolInvocationCategory {
  if (META_TOOLS.has(toolName)) {
    return 'meta';
  }

  if (READ_ONLY_TOOLS.has(toolName)) {
    return 'read_only';
  }

  return 'mutating';
}

export function sanitizeArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {};
  }

  try {
    const cloned = JSON.parse(JSON.stringify(args)) as unknown;

    if (cloned && typeof cloned === 'object' && !Array.isArray(cloned)) {
      return cloned as Record<string, unknown>;
    }

    return {};
  } catch {
    return { _unserializable: String(args) };
  }
}

export function summarizeToolResult(result: unknown): {
  status: ToolInvocationStatus;
  error?: string;
  resultSummary?: string;
} {
  if (!result || typeof result !== 'object') {
    return { status: 'ok' };
  }

  const record = result as McpToolResultLike;
  const isError = record.isError === true;
  const parts: string[] = [];

  if (Array.isArray(record.content)) {
    for (const rawItem of record.content) {
      if (!rawItem || typeof rawItem !== 'object') {
        continue;
      }

      const item = rawItem as McpContentItem;

      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item.type === 'image') {
        const mime = typeof item.mimeType === 'string' ? item.mimeType : 'image';
        parts.push(`[image: ${mime}]`);
      } else if (typeof item.type === 'string') {
        parts.push(`[${item.type}]`);
      }
    }
  }

  const joined = parts.join('\n').trim();
  const truncated =
    joined.length > MAX_RESULT_SUMMARY_CHARS
      ? `${joined.slice(0, MAX_RESULT_SUMMARY_CHARS)}... [truncated]`
      : joined;

  if (isError) {
    const cleanError = truncated.replace(/^Error:\s*/i, '') || 'Tool returned isError=true';

    return {
      status: 'error',
      error: cleanError,
    };
  }

  return {
    status: 'ok',
    resultSummary: truncated.length > 0 ? truncated : undefined,
  };
}

function extractTargetViews(args: Record<string, unknown>): string[] {
  const views: string[] = [];
  const singleKeys = [
    'viewId',
    'targetViewId',
    'sourceViewId',
    'starlessViewId',
    'starsViewId',
    'outputViewId',
    'redViewId',
    'greenViewId',
    'blueViewId',
    'lumViewId',
    'haViewId',
    'oiiiViewId',
    'siiViewId',
    'referenceViewId',
  ];

  for (const key of singleKeys) {
    const val = args[key];

    if (typeof val === 'string' && val.length > 0 && !views.includes(val)) {
      views.push(val);
    }
  }

  const listKeys = ['viewIds', 'targetViewIds'];

  for (const key of listKeys) {
    const val = args[key];

    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.length > 0 && !views.includes(item)) {
          views.push(item);
        }
      }
    }
  }

  return views;
}

function updateMaskTracker(
  tracker: Map<string, ActiveMaskState>,
  entry: ToolInvocationRecord
): void {
  if (entry.status !== 'ok') {
    return;
  }

  if (entry.tool === 'set_mask') {
    const targetViewId = typeof entry.args.targetViewId === 'string' ? entry.args.targetViewId : '';
    const action = typeof entry.args.action === 'string' ? entry.args.action : '';

    if (!targetViewId) {
      return;
    }

    if (action === 'apply') {
      const maskViewId = typeof entry.args.maskViewId === 'string' ? entry.args.maskViewId : '';

      if (maskViewId) {
        tracker.set(targetViewId, {
          maskViewId,
          inverted: entry.args.inverted === true,
        });
      }
    } else if (action === 'remove') {
      tracker.delete(targetViewId);
    } else if (action === 'invert') {
      const existing = tracker.get(targetViewId);

      if (existing) {
        tracker.set(targetViewId, {
          maskViewId: existing.maskViewId,
          inverted: !existing.inverted,
        });
      }
    }

    return;
  }

  if (entry.tool === 'close_image') {
    const viewId = typeof entry.args.viewId === 'string' ? entry.args.viewId : '';

    if (!viewId) {
      return;
    }

    tracker.delete(viewId);

    for (const [targetId, state] of tracker.entries()) {
      if (state.maskViewId === viewId) {
        tracker.delete(targetId);
      }
    }
  }
}

function describeActiveMask(tracker: Map<string, ActiveMaskState>, targetViews: string[]): string {
  const active: string[] = [];

  for (const viewId of targetViews) {
    const state = tracker.get(viewId);

    if (state) {
      const suffix = state.inverted ? ' (inverted)' : '';
      active.push(
        targetViews.length > 1
          ? `${viewId}: ${state.maskViewId}${suffix}`
          : `${state.maskViewId}${suffix}`
      );
    }
  }

  return active.length > 0 ? active.join(', ') : 'none';
}

function formatArgsMarkdown(tool: string, args: Record<string, unknown>): string[] {
  const lines: string[] = [];

  if (tool === 'run_script' && typeof args.code === 'string') {
    const rest: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(args)) {
      if (key !== 'code') {
        rest[key] = value;
      }
    }

    if (Object.keys(rest).length > 0) {
      lines.push('- **Parameters:**');
      lines.push('```json');
      lines.push(JSON.stringify(rest, null, 2));
      lines.push('```');
    }

    lines.push('- **PJSR Script:**');
    lines.push('```javascript');
    lines.push(args.code.trimEnd());
    lines.push('```');

    return lines;
  }

  if (Object.keys(args).length === 0) {
    lines.push('- **Parameters:** `{}`');

    return lines;
  }

  lines.push('- **Parameters:**');
  lines.push('```json');
  lines.push(JSON.stringify(args, null, 2));
  lines.push('```');

  return lines;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEnoentError(err: unknown): boolean {
  return err !== null && typeof err === 'object' && 'code' in err && err.code === 'ENOENT';
}

function parseInvocationLogLine(line: string, fallbackSeq: number): ToolInvocationRecord | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) {
    return null;
  }

  if (typeof parsed.tool !== 'string' || parsed.tool.length === 0) {
    return null;
  }

  if (typeof parsed.startedAt !== 'string' || parsed.startedAt.length === 0) {
    return null;
  }

  if (parsed.status !== 'ok' && parsed.status !== 'error') {
    return null;
  }

  if (!isPlainObject(parsed.args)) {
    return null;
  }

  const category: ToolInvocationCategory =
    parsed.category === 'mutating' || parsed.category === 'read_only' || parsed.category === 'meta'
      ? parsed.category
      : classifyTool(parsed.tool);
  const seq =
    typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : fallbackSeq;
  const durationMs =
    typeof parsed.durationMs === 'number' && Number.isFinite(parsed.durationMs)
      ? parsed.durationMs
      : 0;

  return {
    seq,
    id: typeof parsed.id === 'string' ? parsed.id : randomUUID(),
    sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : '',
    runId: typeof parsed.runId === 'string' ? parsed.runId : 'run-1',
    runLabel: typeof parsed.runLabel === 'string' ? parsed.runLabel : null,
    tool: parsed.tool,
    category,
    startedAt: parsed.startedAt,
    finishedAt: typeof parsed.finishedAt === 'string' ? parsed.finishedAt : parsed.startedAt,
    durationMs,
    args: parsed.args,
    status: parsed.status,
    ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
    ...(typeof parsed.resultSummary === 'string' ? { resultSummary: parsed.resultSummary } : {}),
  };
}

export async function readInvocationLogFile(filePath: string): Promise<ToolInvocationRecord[]> {
  const resolvedPath = expandHome(filePath);

  let raw: string;

  try {
    raw = await readFile(resolvedPath, 'utf-8');
  } catch (err) {
    if (isEnoentError(err)) {
      return [];
    }

    throw err;
  }

  const records: ToolInvocationRecord[] = [];
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      continue;
    }

    const parsed = parseInvocationLogLine(trimmed, records.length + 1);

    if (parsed) {
      records.push(parsed);
    }
  }

  return records;
}

export class InvocationLogger {
  private readonly logsDir: string;
  private readonly sessionId: string;
  private readonly sessionLogPath: string;
  private readonly latestPointerPath: string;
  private readonly entries: ToolInvocationRecord[] = [];
  private writeQueue: Promise<void> = Promise.resolve();
  private seq = 0;
  private runCounter = 1;
  private currentRunId = 'run-1';
  private currentRunLabel: string | null = null;
  private mirrorPath: string | null = null;

  constructor(logsDir: string, options?: { sessionId?: string }) {
    this.logsDir = expandHome(logsDir);
    this.sessionId = options?.sessionId ?? buildSessionId();
    this.sessionLogPath = join(this.logsDir, `session-${this.sessionId}.jsonl`);
    this.latestPointerPath = join(this.logsDir, 'latest-session.json');
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getSessionLogPath(): string {
    return this.sessionLogPath;
  }

  getRunInfo(): LogRunInfo {
    const runEntryCount = this.entries.filter((entry) => entry.runId === this.currentRunId).length;

    return {
      sessionId: this.sessionId,
      sessionLogPath: this.sessionLogPath,
      runId: this.currentRunId,
      runLabel: this.currentRunLabel,
      mirrorPath: this.mirrorPath,
      entryCount: this.entries.length,
      runEntryCount,
    };
  }

  async startRun(
    label?: string,
    mirrorPath?: string,
    options?: { resume?: boolean; resumeFromPath?: string }
  ): Promise<LogRunInfo & { resumedCount?: number }> {
    const nextRunLabel = label && label.trim().length > 0 ? label.trim() : null;
    const nextMirrorPath =
      mirrorPath && mirrorPath.trim().length > 0 ? expandHome(mirrorPath.trim()) : null;

    let resumedEntries: ToolInvocationRecord[] = [];

    if (options?.resume === true) {
      await this.flush();

      const explicitSource = options.resumeFromPath?.trim() ?? '';
      const sourcePath = explicitSource.length > 0 ? expandHome(explicitSource) : nextMirrorPath;

      if (sourcePath) {
        resumedEntries = await readInvocationLogFile(sourcePath);
      }
    }

    this.runCounter++;
    this.currentRunId = `run-${this.runCounter}`;
    this.currentRunLabel = nextRunLabel;
    this.mirrorPath = nextMirrorPath;

    // Adopt prior entries in memory only so mirroring does not duplicate existing lines on disk.
    for (const loaded of resumedEntries) {
      this.seq++;
      this.entries.push({
        ...loaded,
        seq: this.seq,
        runId: this.currentRunId,
        runLabel: this.currentRunLabel ?? loaded.runLabel,
      });
    }

    if (this.mirrorPath) {
      await mkdir(dirname(this.mirrorPath), { recursive: true });
    }

    await this.persistLatestPointer();

    const resumedCount = resumedEntries.length;

    return {
      ...this.getRunInfo(),
      ...(resumedCount > 0 ? { resumedCount } : {}),
    };
  }

  async record(input: {
    tool: string;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    args: Record<string, unknown>;
    status: ToolInvocationStatus;
    error?: string;
    resultSummary?: string;
  }): Promise<ToolInvocationRecord> {
    this.seq++;

    const entry: ToolInvocationRecord = {
      seq: this.seq,
      id: randomUUID(),
      sessionId: this.sessionId,
      runId: this.currentRunId,
      runLabel: this.currentRunLabel,
      tool: input.tool,
      category: classifyTool(input.tool),
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      durationMs: input.durationMs,
      args: input.args,
      status: input.status,
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.resultSummary !== undefined ? { resultSummary: input.resultSummary } : {}),
    };

    this.entries.push(entry);

    const mirrorTarget = this.mirrorPath;
    const serialized = `${JSON.stringify(entry)}\n`;

    this.enqueueWrite(async () => {
      await mkdir(this.logsDir, { recursive: true });
      await appendFile(this.sessionLogPath, serialized, 'utf-8');

      if (mirrorTarget) {
        await mkdir(dirname(mirrorTarget), { recursive: true });
        await appendFile(mirrorTarget, serialized, 'utf-8');
      }

      await this.writeLatestPointerFile();
    });

    await this.flush();

    return entry;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  static filterEntries(
    records: ToolInvocationRecord[],
    filter?: SessionLogFilter,
    currentRunId?: string
  ): ToolInvocationRecord[] {
    const scope = filter?.scope ?? 'current_run';
    const mutatingOnly = filter?.mutatingOnly ?? false;
    const includeErrors = filter?.includeErrors ?? true;
    const sinceSeq = filter?.sinceSeq ?? 0;

    let filtered = records.filter((entry) => {
      if (scope === 'current_run' && currentRunId !== undefined && entry.runId !== currentRunId) {
        return false;
      }

      if (mutatingOnly && entry.category !== 'mutating') {
        return false;
      }

      if (!includeErrors && entry.status === 'error') {
        return false;
      }

      if (entry.seq <= sinceSeq) {
        return false;
      }

      return true;
    });

    if (filter?.limit !== undefined && filter.limit > 0 && filtered.length > filter.limit) {
      filtered = filtered.slice(-filter.limit);
    }

    return filtered;
  }

  async getEntries(filter?: SessionLogFilter): Promise<ToolInvocationRecord[]> {
    await this.flush();

    return InvocationLogger.filterEntries(this.entries, filter, this.currentRunId);
  }

  async getEntriesFromFile(
    logPath: string,
    filter?: SessionLogFilter
  ): Promise<ToolInvocationRecord[]> {
    const records = await readInvocationLogFile(logPath);

    return InvocationLogger.filterEntries(records, filter);
  }

  formatMarkdownDraft(
    entries: ToolInvocationRecord[],
    priorEntries?: ToolInvocationRecord[]
  ): string {
    const info = this.getRunInfo();
    const lines: string[] = [
      '# MCP Tool Invocation Log',
      '',
      `- **Session ID:** \`${info.sessionId}\``,
      `- **Run ID:** \`${info.runId}\`${info.runLabel ? ` (${info.runLabel})` : ''}`,
      `- **Session Log File:** \`${info.sessionLogPath}\``,
    ];

    if (info.mirrorPath) {
      lines.push(`- **Mirrored Log File:** \`${info.mirrorPath}\``);
    }

    lines.push(`- **Entries Shown:** ${entries.length}`);

    if (entries.length === 0) {
      lines.push('', '_No matching tool invocations recorded._');

      return `${lines.join('\n')}\n`;
    }

    lines.push(
      `- **Time Range:** ${entries[0].startedAt} to ${entries[entries.length - 1].finishedAt}`,
      ''
    );

    const maskTracker = new Map<string, ActiveMaskState>();
    const rollbackSeqs = new Map<string, number[]>();
    const firstSeq = entries[0].seq;

    const maskSource = priorEntries ?? this.entries;

    for (const prior of maskSource) {
      if (prior.seq >= firstSeq) {
        break;
      }

      updateMaskTracker(maskTracker, prior);
    }

    for (const entry of entries) {
      if (entry.tool === 'restore_clone' && entry.status === 'ok') {
        const target = typeof entry.args.targetViewId === 'string' ? entry.args.targetViewId : '';

        if (target) {
          const list = rollbackSeqs.get(target) ?? [];
          list.push(entry.seq);
          rollbackSeqs.set(target, list);
        }
      }
    }

    let stepNumber = 0;

    for (const entry of entries) {
      stepNumber++;
      const processHint = TOOL_TO_PROCESS_HINT[entry.tool];
      const headingProcess = processHint ? ` (${processHint})` : '';
      const statusBadge = entry.status === 'error' ? ' [ERROR]' : '';
      const targetViews = extractTargetViews(entry.args);
      const maskBefore = describeActiveMask(maskTracker, targetViews);

      lines.push(`## Step ${stepNumber}: \`${entry.tool}\`${headingProcess}${statusBadge}`);
      lines.push(
        `- **Seq:** #${entry.seq} | **Category:** \`${entry.category}\` | **Time:** ${entry.startedAt} (${entry.durationMs} ms)`
      );

      if (targetViews.length > 0) {
        lines.push(`- **Target View(s):** ${targetViews.map((v) => `\`${v}\``).join(', ')}`);
        lines.push(`- **Active Mask (tracked):** ${maskBefore}`);

        const laterRollbacks = targetViews.flatMap((v) =>
          (rollbackSeqs.get(v) ?? [])
            .filter((rSeq) => rSeq > entry.seq)
            .map((rSeq) => `${v} at #${rSeq}`)
        );

        if (
          laterRollbacks.length > 0 &&
          entry.category === 'mutating' &&
          entry.tool !== 'clone_image'
        ) {
          lines.push(
            `- **Rollback Note:** Target later restored via \`restore_clone\` (${laterRollbacks.join(', ')}); verify whether this step belongs in the final replay sequence.`
          );
        }
      }

      lines.push(...formatArgsMarkdown(entry.tool, entry.args));

      if (entry.status === 'error' && entry.error) {
        lines.push(`- **Error:** ${entry.error}`);
      } else if (entry.resultSummary) {
        const oneLine = entry.resultSummary.replace(/\r?\n/g, ' | ');
        lines.push(`- **Result:** ${oneLine}`);
      }

      lines.push('');
      updateMaskTracker(maskTracker, entry);
    }

    return `${lines.join('\n')}\n`;
  }

  async exportLog(
    outputPath: string,
    entries: ToolInvocationRecord[],
    format: 'json' | 'jsonl' | 'markdown',
    priorEntries?: ToolInvocationRecord[]
  ): Promise<string> {
    const resolvedPath = expandHome(outputPath);
    await mkdir(dirname(resolvedPath), { recursive: true });

    let content: string;

    if (format === 'markdown') {
      content = this.formatMarkdownDraft(entries, priorEntries);
    } else if (format === 'jsonl') {
      content =
        entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length > 0 ? '\n' : '');
    } else {
      content = `${JSON.stringify({ run: this.getRunInfo(), entries }, null, 2)}\n`;
    }

    await writeFile(resolvedPath, content, 'utf-8');

    return resolvedPath;
  }

  private enqueueWrite(op: () => Promise<void>): void {
    const next = this.writeQueue.then(op, op);
    this.writeQueue = next.catch(() => {
      // Invocation logging must never break MCP tool execution.
    });
  }

  private async persistLatestPointer(): Promise<void> {
    this.enqueueWrite(async () => {
      await mkdir(this.logsDir, { recursive: true });
      await this.writeLatestPointerFile();
    });
    await this.flush();
  }

  private async writeLatestPointerFile(): Promise<void> {
    const payload = {
      ...this.getRunInfo(),
      updatedAt: new Date().toISOString(),
    };
    await writeFile(this.latestPointerPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  }
}

type UnknownToolCallback = (...callArgs: unknown[]) => unknown;

interface McpRequestExtraLike {
  signal?: AbortSignal;
  _meta?: {
    progressToken?: string | number;
  };
  sendNotification?: (notification: McpNotification) => Promise<void>;
}

function extractRequestExtra(raw: unknown): McpRequestExtraLike {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  const record = raw as Record<string, unknown>;
  const signal = record.signal instanceof AbortSignal ? record.signal : undefined;

  let progressToken: string | number | undefined;

  if (record._meta && typeof record._meta === 'object' && !Array.isArray(record._meta)) {
    const meta = record._meta as Record<string, unknown>;

    if (typeof meta.progressToken === 'string' || typeof meta.progressToken === 'number') {
      progressToken = meta.progressToken;
    }
  }

  const sendNotification =
    typeof record.sendNotification === 'function'
      ? (record.sendNotification as (notification: McpNotification) => Promise<void>)
      : undefined;

  return {
    signal,
    ...(progressToken !== undefined ? { _meta: { progressToken } } : {}),
    sendNotification,
  };
}

function wrapToolCallback(
  toolName: string,
  callback: UnknownToolCallback,
  logger: InvocationLogger
): UnknownToolCallback {
  if (UNLOGGED_TOOLS.has(toolName)) {
    return callback;
  }

  return async (...callArgs: unknown[]): Promise<unknown> => {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    // McpServer passes (args, extra) when a schema is defined and (extra) otherwise.
    const rawArgs = callArgs.length >= 2 ? callArgs[0] : {};
    const rawExtra = callArgs.length >= 2 ? callArgs[1] : callArgs[0];
    const sanitizedArgs = sanitizeArgs(rawArgs);
    const extra = extractRequestExtra(rawExtra);

    return runWithRequestContext(
      {
        toolName,
        signal: extra.signal,
        progressToken: extra._meta?.progressToken,
        sendNotification: extra.sendNotification,
      },
      async () => {
        try {
          const result = await Promise.resolve(callback(...callArgs));
          const finishedMs = Date.now();
          const summary = summarizeToolResult(result);

          await logger.record({
            tool: toolName,
            startedAt,
            finishedAt: new Date(finishedMs).toISOString(),
            durationMs: finishedMs - startedMs,
            args: sanitizedArgs,
            status: summary.status,
            error: summary.error,
            resultSummary: summary.resultSummary,
          });

          return result;
        } catch (err) {
          const finishedMs = Date.now();
          const message = err instanceof Error ? err.message : String(err);

          await logger.record({
            tool: toolName,
            startedAt,
            finishedAt: new Date(finishedMs).toISOString(),
            durationMs: finishedMs - startedMs,
            args: sanitizedArgs,
            status: 'error',
            error: message,
          });

          throw err;
        }
      }
    );
  };
}

export function attachInvocationLogging(server: McpServer, logger: InvocationLogger): void {
  const originalTool = server.tool.bind(server);

  const wrappedTool = (name: string, ...rest: unknown[]): ReturnType<McpServer['tool']> => {
    if (rest.length > 0 && typeof rest[rest.length - 1] === 'function') {
      const originalCallback = rest[rest.length - 1] as UnknownToolCallback;
      const wrappedArgs = [
        name,
        ...rest.slice(0, -1),
        wrapToolCallback(name, originalCallback, logger),
      ];

      return Reflect.apply(originalTool, server, wrappedArgs) as ReturnType<McpServer['tool']>;
    }

    return Reflect.apply(originalTool, server, [name, ...rest]) as ReturnType<McpServer['tool']>;
  };

  server.tool = wrappedTool as McpServer['tool'];
}
