import { delimiter, posix, resolve, win32 } from 'node:path';

import { expandHome } from './platform.js';

export interface AssertPathAllowedOptions {
  env?: NodeJS.ProcessEnv;
  extraAllowedDirs?: string[];
  label?: string;
}

export type PathAllowedResult = { ok: true; resolvedPath: string } | { ok: false; error: string };

export function isRunScriptDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PIXINSIGHT_DISABLE_RUN_SCRIPT?.trim().toLowerCase() ?? '';

  return raw === '1' || raw === 'true';
}

export function parseAllowedDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.PIXINSIGHT_ALLOWED_DIRS;

  if (!raw) {
    return [];
  }

  return raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => resolve(expandHome(entry)));
}

export function isPathInsideDir(
  targetPath: string,
  rootDir: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const pathApi = platform === 'win32' ? win32 : posix;
  const resolvedTarget = pathApi.resolve(targetPath);
  const resolvedRoot = pathApi.resolve(rootDir);
  const normTarget = platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const normRoot = platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const rel = pathApi.relative(normRoot, normTarget);

  return rel === '' || (!rel.startsWith('..') && !pathApi.isAbsolute(rel));
}

export function assertPathAllowed(
  targetPath: string,
  options?: AssertPathAllowedOptions
): PathAllowedResult {
  const resolvedPath = resolve(expandHome(targetPath));
  const allowedDirs = parseAllowedDirs(options?.env);

  if (allowedDirs.length === 0) {
    return { ok: true, resolvedPath };
  }

  const extraDirs = (options?.extraAllowedDirs ?? []).map((dir) => resolve(expandHome(dir)));
  const candidates = [...allowedDirs, ...extraDirs];

  for (const dir of candidates) {
    if (isPathInsideDir(resolvedPath, dir)) {
      return { ok: true, resolvedPath };
    }
  }

  const label = options?.label ?? 'Target';

  return {
    ok: false,
    error: `${label} path '${targetPath}' is outside PIXINSIGHT_ALLOWED_DIRS.`,
  };
}
