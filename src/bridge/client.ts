import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  BridgeCommand,
  BridgeConfig,
  BridgeMode,
  BridgeResult,
  BridgeResultSuccess,
  ExecutingCommandInfo,
  OpenImageInfo,
} from '../types.js';
import {
  defaultPixInsightPath,
  escapePjsrString,
  expandHome,
  isPixInsightProcessAlive,
  normalizeWinPathsInCode,
  toPjsrPath,
} from './platform.js';
import { emitHeartbeatProgress, getRequestContext } from './request-context.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, '..', '..');

const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_PROGRESS_INTERVAL_MS = 5000;
const MS_PER_SECOND = 1000;
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_BATCH_TIMEOUT_MS = 3_600_000;
const DEFAULT_STALE_MAX_AGE_MS = 5 * 60_000;
const DEFAULT_PING_TIMEOUT_MS = 10_000;
const COMMAND_LOG_HISTORY_LIMIT = 30;
const CODE_HEAD_PREVIEW_CHARS = 600;
const CRASH_CONFIRM_ATTEMPTS = 3;
const CRASH_CONFIRM_DELAY_MS = 1500;
const LIVENESS_POLL_STRIDE = 100;
const FILE_FLUSH_RETRY_MS = 50;

function resolveDefaultBridgeMode(): BridgeMode {
  return process.env.PIXINSIGHT_BRIDGE_MODE === 'watcher' ? 'watcher' : 'ondemand';
}

function resolveDefaultSlot(): number | undefined {
  const raw = process.env.PIXINSIGHT_SLOT;

  if (!raw) {
    return undefined;
  }

  const parsed = Number.parseInt(raw, 10);

  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export const DEFAULT_BRIDGE_CONFIG: BridgeConfig = {
  mode: resolveDefaultBridgeMode(),
  bridgeDir: process.env.PIXINSIGHT_BRIDGE_DIR || '~/.pixinsight-mcp/bridge',
  previewsDir: process.env.PIXINSIGHT_PREVIEWS_DIR || '~/.pixinsight-mcp/previews',
  pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
  batchTimeoutMs: DEFAULT_BATCH_TIMEOUT_MS,
  progressIntervalMs: DEFAULT_PROGRESS_INTERVAL_MS,
  pixinsightPath: defaultPixInsightPath(),
  slot: resolveDefaultSlot(),
  runnerScriptPath: join(REPO_ROOT, 'pjsr', 'pixinsight-mcp-runner.js'),
  solverRunnerScriptPath: join(REPO_ROOT, 'pjsr', 'pixinsight-mcp-solver-runner.js'),
  mosaicRunnerScriptPath: join(REPO_ROOT, 'pjsr', 'pixinsight-mcp-mosaic-runner.js'),
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export class PixInsightBridgeError extends Error {
  public readonly isCrash: boolean;

  constructor(message: string, isCrash = false) {
    super(message);
    this.name = 'PixInsightBridgeError';
    this.isCrash = isCrash;
  }
}

export interface SendCommandOptions {
  executeMethod?: 'executeGlobal' | 'executeOn';
  targetView?: string | null;
  timeoutMs?: number;
  checkProcessAlive?: boolean;
  useSolverRunner?: boolean;
  useMosaicRunner?: boolean;
  signal?: AbortSignal;
}

export interface ExecutePjsrOptions {
  timeoutMs?: number;
  useSolverRunner?: boolean;
  useMosaicRunner?: boolean;
  signal?: AbortSignal;
}

export function buildOnDemandArgs(scriptPath: string, slot?: number): string[] {
  const normalizedScript = toPjsrPath(scriptPath);
  const executeTarget = slot ? `${slot}:${normalizedScript}` : normalizedScript;

  return ['--no-focus-stealing', `-x=${executeTarget}`];
}

export class BridgeClient {
  private readonly config: BridgeConfig;
  private readonly bridgeDir: string;
  private readonly commandsDir: string;
  private readonly resultsDir: string;
  private readonly logsDir: string;
  private readonly previewsDir: string;
  private commandQueue: Promise<unknown> = Promise.resolve();
  private activeCommand: ExecutingCommandInfo | null = null;

  constructor(config?: Partial<BridgeConfig>) {
    this.config = { ...DEFAULT_BRIDGE_CONFIG, ...config };
    this.bridgeDir = expandHome(this.config.bridgeDir);
    this.previewsDir = expandHome(this.config.previewsDir);
    this.commandsDir = join(this.bridgeDir, 'commands');
    this.resultsDir = join(this.bridgeDir, 'results');
    this.logsDir = join(this.bridgeDir, 'logs');
  }

  getConfig(): BridgeConfig {
    return {
      ...this.config,
      bridgeDir: this.bridgeDir,
      previewsDir: this.previewsDir,
    };
  }

  getPreviewsDir(): string {
    return this.previewsDir;
  }

  getActiveCommand(): ExecutingCommandInfo | null {
    return this.activeCommand ? { ...this.activeCommand } : null;
  }

  isBusy(): boolean {
    return this.activeCommand !== null;
  }

  async ensureDirectories(): Promise<void> {
    await mkdir(this.commandsDir, { recursive: true });
    await mkdir(this.resultsDir, { recursive: true });
    await mkdir(this.logsDir, { recursive: true });
    await mkdir(this.previewsDir, { recursive: true });
  }

  async cleanStaleFiles(maxAgeMs = DEFAULT_STALE_MAX_AGE_MS): Promise<number> {
    let cleaned = 0;
    const cutoff = Date.now() - maxAgeMs;

    for (const dir of [this.commandsDir, this.resultsDir]) {
      if (!existsSync(dir)) {
        continue;
      }

      const files = await readdir(dir);

      for (const file of files) {
        if (!file.endsWith('.json') && !file.endsWith('.tmp')) {
          continue;
        }

        const fullPath = join(dir, file);

        try {
          const info = await stat(fullPath);

          if (info.mtimeMs < cutoff) {
            await unlink(fullPath);
            cleaned++;
          }
        } catch {
          // Ignore files removed concurrently by PixInsight.
        }
      }
    }

    return cleaned;
  }

  private async recordCommandForensics(command: BridgeCommand): Promise<void> {
    try {
      const codeVal =
        typeof command.parameters?.code === 'string' ? command.parameters.code : undefined;

      const entry = {
        id: command.id,
        timestamp: command.timestamp,
        mode: this.config.mode,
        tool: command.tool,
        process: command.process,
        targetView: command.targetView ?? null,
        paramKeys: Object.keys(command.parameters ?? {}),
        codeHead: codeVal ? codeVal.slice(0, CODE_HEAD_PREVIEW_CHARS) : undefined,
      };

      await writeFile(
        join(this.bridgeDir, 'last-command.json'),
        JSON.stringify(entry, null, 2),
        'utf-8'
      );

      const logPath = join(this.bridgeDir, 'command-log.jsonl');
      let lines: string[] = [];

      if (existsSync(logPath)) {
        const raw = await readFile(logPath, 'utf-8');
        lines = raw.split('\n').filter(Boolean);
      }

      lines.push(JSON.stringify(entry));
      await writeFile(logPath, `${lines.slice(-COMMAND_LOG_HISTORY_LIMIT).join('\n')}\n`, 'utf-8');
    } catch {
      // Forensics logging must never abort command execution.
    }
  }

  private async isConfirmedDead(): Promise<boolean> {
    for (let attempt = 0; attempt < CRASH_CONFIRM_ATTEMPTS; attempt++) {
      const alive = isPixInsightProcessAlive();

      if (alive !== false) {
        return false;
      }

      await sleep(CRASH_CONFIRM_DELAY_MS);
    }

    return true;
  }

  private triggerOnDemandRunner(
    useSolverRunner: boolean,
    useMosaicRunner = false
  ): { ok: boolean; error?: string } {
    const alive = isPixInsightProcessAlive();

    if (alive === false) {
      return {
        ok: false,
        error:
          'PixInsight is not running. Open PixInsight first (no watcher script is needed in on-demand mode).',
      };
    }

    const scriptPath = useMosaicRunner
      ? this.config.mosaicRunnerScriptPath
      : useSolverRunner
        ? this.config.solverRunnerScriptPath
        : this.config.runnerScriptPath;

    if (!scriptPath || !existsSync(scriptPath)) {
      return {
        ok: false,
        error: `PixInsight runner script not found at ${scriptPath ?? '(unset)'}.`,
      };
    }

    const args = buildOnDemandArgs(scriptPath, this.config.slot);

    try {
      const child = spawn(this.config.pixinsightPath, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();

      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);

      return {
        ok: false,
        error: `Failed to invoke PixInsight IPC (${this.config.pixinsightPath}): ${msg}`,
      };
    }
  }

  async getExecutingCommand(): Promise<ExecutingCommandInfo | null> {
    const executingPath = join(this.bridgeDir, 'executing.json');

    if (!existsSync(executingPath)) {
      return null;
    }

    try {
      const raw = await readFile(executingPath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }

      const record = parsed as Record<string, unknown>;

      if (
        typeof record.id !== 'string' ||
        typeof record.tool !== 'string' ||
        typeof record.startedAt !== 'string'
      ) {
        return null;
      }

      return {
        id: record.id,
        tool: record.tool,
        process: typeof record.process === 'string' ? record.process : null,
        startedAt: record.startedAt,
        ...(record.codeHead === null || typeof record.codeHead === 'string'
          ? { codeHead: record.codeHead }
          : {}),
      };
    } catch {
      return null;
    }
  }

  async sendCommand(
    tool: string,
    processName: string,
    parameters: Record<string, unknown>,
    options?: SendCommandOptions
  ): Promise<BridgeResult> {
    const task = async (): Promise<BridgeResult> =>
      this.sendCommandNow(tool, processName, parameters, options);

    const queued = this.commandQueue.then(task, task);
    this.commandQueue = queued.then(
      () => undefined,
      () => undefined
    );

    return queued;
  }

  private async sendCommandNow(
    tool: string,
    processName: string,
    parameters: Record<string, unknown>,
    options?: SendCommandOptions
  ): Promise<BridgeResult> {
    const id = randomUUID();
    const signal = options?.signal ?? getRequestContext()?.signal;

    if (signal?.aborted) {
      return {
        id,
        timestamp: new Date().toISOString(),
        status: 'error',
        process: 'cancelled',
        duration_ms: 0,
        error: {
          message: 'Command cancelled by client.',
          type: 'Cancelled',
        },
      };
    }

    await this.ensureDirectories();

    const normalizedParams: Record<string, unknown> = { ...parameters };

    if (typeof normalizedParams.code === 'string') {
      normalizedParams.code = normalizeWinPathsInCode(normalizedParams.code);
    }

    const runner: BridgeCommand['runner'] = options?.useMosaicRunner
      ? 'mosaic'
      : options?.useSolverRunner
        ? 'solver'
        : 'default';

    const command: BridgeCommand = {
      id,
      timestamp: new Date().toISOString(),
      tool,
      process: processName,
      parameters: normalizedParams,
      executeMethod: options?.executeMethod ?? 'executeGlobal',
      targetView: options?.targetView ?? null,
      runner,
    };

    await this.recordCommandForensics(command);

    this.activeCommand = {
      id,
      tool,
      process: processName,
      startedAt: command.timestamp,
      codeHead:
        typeof normalizedParams.code === 'string'
          ? normalizedParams.code.slice(0, CODE_HEAD_PREVIEW_CHARS)
          : null,
    };

    const tmpPath = join(this.commandsDir, `${id}.json.tmp`);
    const finalPath = join(this.commandsDir, `${id}.json`);

    try {
      // Atomic write prevents PixInsight from reading a partial JSON file.
      await writeFile(tmpPath, JSON.stringify(command, null, 2), 'utf-8');
      await rename(tmpPath, finalPath);

      if (this.config.mode === 'ondemand') {
        const triggered = this.triggerOnDemandRunner(
          Boolean(options?.useSolverRunner),
          Boolean(options?.useMosaicRunner)
        );

        if (!triggered.ok) {
          await unlink(finalPath).catch(() => {});

          return {
            id,
            timestamp: new Date().toISOString(),
            status: 'error',
            process: 'ipc_launch',
            duration_ms: 0,
            error: {
              message: triggered.error || 'Failed to trigger PixInsight runner.',
              type: 'PixInsightNotRunning',
            },
          };
        }
      }

      const timeoutMs = options?.timeoutMs ?? this.config.defaultTimeoutMs;
      const checkAlive = options?.checkProcessAlive ?? true;

      return await this.waitForResult(id, timeoutMs, checkAlive, signal);
    } finally {
      this.activeCommand = null;
    }
  }

  private async waitForResult(
    id: string,
    timeoutMs: number,
    checkAlive: boolean,
    signal?: AbortSignal
  ): Promise<BridgeResult> {
    const commandPath = join(this.commandsDir, `${id}.json`);
    const resultPath = join(this.resultsDir, `${id}.json`);
    const startTime = Date.now();
    const progressIntervalMs = this.config.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
    let lastProgressAt = startTime;
    let polls = 0;

    const maybeEmitHeartbeat = async (): Promise<void> => {
      const now = Date.now();

      if (now - lastProgressAt < progressIntervalMs) {
        return;
      }

      lastProgressAt = now;
      const executing = await this.getExecutingCommand();
      const elapsedSec = Math.round((lastProgressAt - startTime) / MS_PER_SECOND);
      const totalSec = Math.round(timeoutMs / MS_PER_SECOND);
      const message = executing
        ? `Waiting for PixInsight (${executing.tool} executing, ${elapsedSec}s elapsed)`
        : `Waiting for PixInsight (${elapsedSec}s elapsed)`;

      await emitHeartbeatProgress(elapsedSec, totalSec, message);
    };

    while (Date.now() - startTime < timeoutMs) {
      if (signal?.aborted) {
        await unlink(commandPath).catch(() => {});

        return {
          id,
          timestamp: new Date().toISOString(),
          status: 'error',
          process: 'cancelled',
          duration_ms: Date.now() - startTime,
          error: {
            message: 'Command cancelled by client.',
            type: 'Cancelled',
          },
        };
      }

      if (existsSync(resultPath)) {
        try {
          const raw = await readFile(resultPath, 'utf-8');
          const parsed = JSON.parse(raw) as BridgeResult;

          if (parsed.status === 'running') {
            await maybeEmitHeartbeat();
            await sleep(this.config.pollIntervalMs);
            polls++;
            continue;
          }

          try {
            await unlink(resultPath);
          } catch {
            // Ignore cleanup failure if already removed.
          }

          return parsed;
        } catch {
          // Result file may still be flushing on Windows.
          await sleep(FILE_FLUSH_RETRY_MS);
          continue;
        }
      }

      await maybeEmitHeartbeat();
      polls++;

      if (checkAlive && polls % LIVENESS_POLL_STRIDE === 0) {
        if (await this.isConfirmedDead()) {
          return {
            id,
            timestamp: new Date().toISOString(),
            status: 'error',
            process: 'crash',
            duration_ms: Date.now() - startTime,
            error: {
              message: 'PixInsight process is no longer running. Restart PixInsight and try again.',
              type: 'PixInsightCrash',
            },
          };
        }
      }

      await sleep(this.config.pollIntervalMs);
    }

    await unlink(commandPath).catch(() => {});

    const paused = existsSync(join(this.bridgeDir, 'pause'));
    const executing = await this.getExecutingCommand();
    const busyDetail = executing
      ? ` PixInsight appears busy executing '${executing.tool}' (started ${executing.startedAt}).`
      : '';
    const hint =
      this.config.mode === 'ondemand'
        ? 'Confirm PixInsight is open and not busy with another running process or modal dialog.'
        : paused
          ? 'The watcher is currently paused (delete ~/.pixinsight-mcp/bridge/pause or run mcp-resume.bat).'
          : 'Confirm PixInsight is open and pjsr/pixinsight-mcp-watcher.js is running.';

    return {
      id,
      timestamp: new Date().toISOString(),
      status: 'error',
      process: 'timeout',
      duration_ms: Date.now() - startTime,
      error: {
        message: `Command timed out after ${timeoutMs}ms. ${hint}${busyDetail}`,
        type: 'Timeout',
      },
    };
  }

  async executePjsr<T = Record<string, unknown>>(
    code: string,
    timeoutOrOptions?: number | ExecutePjsrOptions
  ): Promise<{ raw: BridgeResultSuccess; consoleOutput: string; parsed?: T }> {
    const opts: ExecutePjsrOptions =
      typeof timeoutOrOptions === 'number'
        ? { timeoutMs: timeoutOrOptions }
        : (timeoutOrOptions ?? {});

    const result = await this.sendCommand(
      'run_script',
      '__script__',
      { code },
      {
        timeoutMs: opts.timeoutMs,
        useSolverRunner: opts.useSolverRunner,
        useMosaicRunner: opts.useMosaicRunner,
        signal: opts.signal,
      }
    );

    if (result.status === 'error') {
      throw new PixInsightBridgeError(
        result.error.message,
        result.error.type === 'PixInsightCrash'
      );
    }

    if (result.status !== 'success') {
      throw new PixInsightBridgeError(`Unexpected bridge status: ${result.status}`);
    }

    const consoleOutput = String(result.outputs?.consoleOutput ?? '');
    let parsed: T | undefined;

    try {
      parsed = JSON.parse(consoleOutput) as T;
    } catch {
      parsed = undefined;
    }

    return { raw: result, consoleOutput, parsed };
  }

  async listOpenImages(): Promise<OpenImageInfo[]> {
    const result = await this.sendCommand('list_open_images', '__internal__', {});

    if (result.status === 'error') {
      throw new PixInsightBridgeError(result.error.message);
    }

    if (result.status !== 'success') {
      return [];
    }

    return (result.outputs?.images ?? []) as OpenImageInfo[];
  }

  private async readWatcherState(): Promise<Record<string, unknown> | undefined> {
    const stateFile = join(this.bridgeDir, 'watcher-state.json');

    if (!existsSync(stateFile)) {
      return undefined;
    }

    try {
      return JSON.parse(await readFile(stateFile, 'utf-8')) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }

  async ping(timeoutMs = DEFAULT_PING_TIMEOUT_MS): Promise<{
    alive: boolean;
    busy?: boolean;
    mode: BridgeMode;
    watcherState?: Record<string, unknown>;
    executing?: ExecutingCommandInfo | null;
    imageCount?: number;
    error?: string;
  }> {
    if (this.activeCommand !== null) {
      const active = this.activeCommand;
      const watcherState = await this.readWatcherState();
      const executing = (await this.getExecutingCommand()) ?? active;

      return {
        alive: true,
        busy: true,
        mode: this.config.mode,
        watcherState,
        executing,
      };
    }

    const result = await this.sendCommand(
      'list_open_images',
      '__internal__',
      {},
      { timeoutMs, checkProcessAlive: false }
    );

    const watcherState = await this.readWatcherState();
    const executing = await this.getExecutingCommand();

    if (result.status === 'error') {
      return {
        alive: false,
        busy: Boolean(executing),
        mode: this.config.mode,
        watcherState,
        ...(executing ? { executing } : {}),
        error: result.error.message,
      };
    }

    if (result.status !== 'success') {
      return {
        alive: false,
        busy: Boolean(executing),
        mode: this.config.mode,
        watcherState,
        ...(executing ? { executing } : {}),
        error: `Unexpected status: ${result.status}`,
      };
    }

    const images = (result.outputs?.images ?? []) as OpenImageInfo[];

    return {
      alive: true,
      busy: false,
      mode: this.config.mode,
      watcherState,
      ...(executing ? { executing } : {}),
      imageCount: images.length,
    };
  }

  async safeCloseView(viewId: string): Promise<string> {
    const escaped = escapePjsrString(viewId);
    const code = `
      (function() {
        var w = ImageWindow.windowById('${escaped}');
        if (w.isNull) {
          throw new Error('Image window not found: ${escaped}');
        }
        var targetId = w.mainView.id;
        var ws = ImageWindow.windows;
        for (var i = 0; i < ws.length; ++i) {
          try {
            var mk = ws[i].mask;
            if (mk && !mk.isNull && mk.mainView.id === targetId) {
              ws[i].removeMask();
            }
          } catch (e) {}
        }
        try { w.purge(); } catch (e) {}
        try { w.hide(); } catch (e) {}
        CoreApplication.processEvents();
        System.msleep(100);
        w.forceClose();
        CoreApplication.processEvents();
        return 'Closed ' + targetId;
      })();
    `;
    const { consoleOutput } = await this.executePjsr(code);

    return consoleOutput;
  }
}
