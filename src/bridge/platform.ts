import { execSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PROCESS_CHECK_TIMEOUT_MS = 10_000;
const KB_PER_MB = 1024;
const HOME_PREFIX_LENGTH = 2;

export function expandHome(filePath: string): string {
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return join(homedir(), filePath.slice(HOME_PREFIX_LENGTH));
  }

  return filePath;
}

export function toPjsrPath(filePath: string): string {
  return String(filePath).replace(/\\/g, '/');
}

export function escapePjsrString(value: string): string {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

export function normalizeWinPathsInCode(code: string): string {
  const text = String(code);

  if (!/[A-Za-z]:\\/.test(text)) {
    return text;
  }

  return text.replace(
    /(^|[^A-Za-z0-9_])([A-Za-z]):((?:\\{1,2}[^\\'"`\r\n]*)+)/g,
    (_match, prefix: string, drive: string, rest: string) =>
      `${prefix}${drive}:${rest.replace(/\\{1,2}/g, '/')}`
  );
}

export function defaultPixInsightPath(): string {
  const override = process.env.PIXINSIGHT_BIN?.trim() || process.env.PIXINSIGHT_EXE?.trim();

  if (override) {
    return override;
  }

  if (process.platform === 'win32') {
    return 'C:/Program Files/PixInsight/bin/PixInsight.exe';
  }

  if (process.platform === 'linux') {
    return '/opt/PixInsight/bin/PixInsight';
  }

  return '/Applications/PixInsight/PixInsight.app/Contents/MacOS/PixInsight';
}

export function isPixInsightProcessAlive(): boolean | null {
  try {
    if (process.platform === 'win32') {
      const output = execSync('tasklist /FI "IMAGENAME eq PixInsight.exe" /NH', {
        timeout: PROCESS_CHECK_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString();

      return /PixInsight\.exe/i.test(output);
    }

    if (process.platform === 'darwin' || process.platform === 'linux') {
      execSync('pgrep -x PixInsight', {
        timeout: PROCESS_CHECK_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      return true;
    }
  } catch (err: unknown) {
    const errorInfo = err as { code?: string; signal?: string };

    if (errorInfo && (errorInfo.code === 'ETIMEDOUT' || errorInfo.signal === 'SIGTERM')) {
      return null;
    }

    return false;
  }

  return null;
}

export function getPixInsightMemoryMB(): number | null {
  try {
    if (process.platform === 'win32') {
      const output = execSync('tasklist /FI "IMAGENAME eq PixInsight.exe" /FO CSV /NH', {
        timeout: PROCESS_CHECK_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString();

      let kb = 0;

      for (const line of output.split(/\r?\n/)) {
        const match = line.match(/"PixInsight\.exe".*"([\d.,\s\u00a0]+)\s*K"/i);

        if (match) {
          kb += parseInt(match[1].replace(/[^\d]/g, ''), 10) || 0;
        }
      }

      return kb > 0 ? Math.round(kb / KB_PER_MB) : null;
    }

    if (process.platform === 'darwin' || process.platform === 'linux') {
      const output = execSync('ps -axo rss=,comm=', {
        timeout: PROCESS_CHECK_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString();

      let kb = 0;

      for (const line of output.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.*)$/);

        if (match && /PixInsight$/i.test(match[2].trim())) {
          kb += parseInt(match[1], 10) || 0;
        }
      }

      return kb > 0 ? Math.round(kb / KB_PER_MB) : null;
    }
  } catch {
    return null;
  }

  return null;
}
