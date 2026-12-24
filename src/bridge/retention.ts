import { existsSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

export const DEFAULT_PREVIEW_MAX_AGE_DAYS = 7;
export const DEFAULT_PREVIEW_MAX_FILES = 200;
export const DEFAULT_LOG_MAX_AGE_DAYS = 30;
export const DEFAULT_LOG_MAX_FILES = 100;
export const MS_PER_DAY = 86_400_000;

const PREVIEW_EXTENSIONS = ['.jpg', '.jpeg', '.png'] as const;
const LOG_EXTENSIONS = ['.jsonl'] as const;
const LATEST_SESSION_FILENAME = 'latest-session.json';
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;

export interface RetentionConfig {
  previewMaxAgeDays: number;
  previewMaxFiles: number;
  logMaxAgeDays: number;
  logMaxFiles: number;
}

export interface PruneDirectoryOptions {
  extensions: readonly string[];
  maxAgeMs: number;
  maxFiles: number;
  protectNames?: readonly string[];
  nowMs?: number;
}

export interface PruneDirectoryResult {
  deleted: number;
  remaining: number;
}

export interface PruneStorageResult {
  previews: PruneDirectoryResult;
  logs: PruneDirectoryResult;
}

interface CandidateFile {
  name: string;
  fullPath: string;
  mtimeMs: number;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }

  const trimmed = raw.trim();

  if (!NON_NEGATIVE_INT_PATTERN.test(trimmed)) {
    return fallback;
  }

  const parsed = Number.parseInt(trimmed, 10);

  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return fallback;
  }

  return parsed;
}

export function resolveRetentionConfig(env: NodeJS.ProcessEnv = process.env): RetentionConfig {
  return {
    previewMaxAgeDays: parseNonNegativeInt(
      env.PIXINSIGHT_PREVIEW_MAX_AGE_DAYS,
      DEFAULT_PREVIEW_MAX_AGE_DAYS
    ),
    previewMaxFiles: parseNonNegativeInt(
      env.PIXINSIGHT_PREVIEW_MAX_FILES,
      DEFAULT_PREVIEW_MAX_FILES
    ),
    logMaxAgeDays: parseNonNegativeInt(env.PIXINSIGHT_LOG_MAX_AGE_DAYS, DEFAULT_LOG_MAX_AGE_DAYS),
    logMaxFiles: parseNonNegativeInt(env.PIXINSIGHT_LOG_MAX_FILES, DEFAULT_LOG_MAX_FILES),
  };
}

export async function pruneDirectory(
  dir: string,
  options: PruneDirectoryOptions
): Promise<PruneDirectoryResult> {
  if (!existsSync(dir)) {
    return { deleted: 0, remaining: 0 };
  }

  let fileNames: string[];

  try {
    fileNames = await readdir(dir);
  } catch {
    return { deleted: 0, remaining: 0 };
  }

  const allowedExtensions = new Set(options.extensions.map((ext) => ext.toLowerCase()));
  const protectedNames = new Set(options.protectNames ?? []);
  const nowMs = options.nowMs ?? Date.now();
  const ageCutoffMs = options.maxAgeMs > 0 ? nowMs - options.maxAgeMs : null;

  let deleted = 0;
  const remainingCandidates: CandidateFile[] = [];

  for (const name of fileNames) {
    if (protectedNames.has(name)) {
      continue;
    }

    if (!allowedExtensions.has(extname(name).toLowerCase())) {
      continue;
    }

    const fullPath = join(dir, name);
    let fileMtimeMs: number;

    try {
      const info = await stat(fullPath);

      if (!info.isFile()) {
        continue;
      }

      fileMtimeMs = info.mtimeMs;
    } catch {
      // Ignore files removed concurrently.
      continue;
    }

    if (ageCutoffMs !== null && fileMtimeMs < ageCutoffMs) {
      try {
        await unlink(fullPath);
        deleted++;
      } catch {
        // Ignore files removed or locked concurrently.
      }

      continue;
    }

    remainingCandidates.push({
      name,
      fullPath,
      mtimeMs: fileMtimeMs,
    });
  }

  if (options.maxFiles > 0 && remainingCandidates.length > options.maxFiles) {
    remainingCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

    const excessCount = remainingCandidates.length - options.maxFiles;
    const toDelete = remainingCandidates.slice(0, excessCount);
    const kept = remainingCandidates.slice(excessCount);

    for (const candidate of toDelete) {
      try {
        await unlink(candidate.fullPath);
        deleted++;
      } catch {
        // Ignore files removed or locked concurrently.
      }
    }

    return {
      deleted,
      remaining: kept.length,
    };
  }

  return {
    deleted,
    remaining: remainingCandidates.length,
  };
}

export async function pruneBridgeStorage(params: {
  previewsDir: string;
  logsDir: string;
  activeSessionLogPath?: string;
  config?: RetentionConfig;
}): Promise<PruneStorageResult> {
  const config = params.config ?? resolveRetentionConfig();
  const protectedLogNames = [LATEST_SESSION_FILENAME];

  if (params.activeSessionLogPath) {
    protectedLogNames.push(basename(params.activeSessionLogPath));
  }

  const previews = await pruneDirectory(params.previewsDir, {
    extensions: PREVIEW_EXTENSIONS,
    maxAgeMs: config.previewMaxAgeDays * MS_PER_DAY,
    maxFiles: config.previewMaxFiles,
  });

  const logs = await pruneDirectory(params.logsDir, {
    extensions: LOG_EXTENSIONS,
    maxAgeMs: config.logMaxAgeDays * MS_PER_DAY,
    maxFiles: config.logMaxFiles,
    protectNames: protectedLogNames,
  });

  return {
    previews,
    logs,
  };
}
