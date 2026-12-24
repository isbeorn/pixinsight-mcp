import { AsyncLocalStorage } from 'node:async_hooks';

export interface McpNotification {
  method: string;
  params?: Record<string, unknown>;
}

export interface McpRequestContext {
  toolName: string;
  signal?: AbortSignal;
  progressToken?: string | number;
  progressScope?: { current: number; total: number };
  sendNotification?: (notification: McpNotification) => Promise<void>;
}

const requestContextStorage = new AsyncLocalStorage<McpRequestContext>();

export function runWithRequestContext<T>(ctx: McpRequestContext, fn: () => Promise<T>): Promise<T> {
  return requestContextStorage.run(ctx, fn);
}

export function getRequestContext(): McpRequestContext | undefined {
  return requestContextStorage.getStore();
}

export function setProgressScope(current: number, total: number): void {
  const ctx = requestContextStorage.getStore();

  if (!ctx) {
    return;
  }

  ctx.progressScope = { current, total };
}

export function clearProgressScope(): void {
  const ctx = requestContextStorage.getStore();

  if (!ctx) {
    return;
  }

  delete ctx.progressScope;
}

export async function emitProgress(
  progress: number,
  total?: number,
  message?: string
): Promise<void> {
  const ctx = requestContextStorage.getStore();

  if (!ctx || ctx.progressToken === undefined || !ctx.sendNotification) {
    return;
  }

  const params: Record<string, unknown> = {
    progressToken: ctx.progressToken,
    progress,
    ...(total !== undefined ? { total } : {}),
    ...(message ? { message } : {}),
  };

  try {
    await ctx.sendNotification({
      method: 'notifications/progress',
      params,
    });
  } catch {
    // Progress notification failures must never abort tool execution.
  }
}

export async function emitHeartbeatProgress(
  elapsedSec: number,
  timeoutSec: number,
  message: string
): Promise<void> {
  const ctx = requestContextStorage.getStore();

  if (ctx?.progressScope) {
    await emitProgress(ctx.progressScope.current, ctx.progressScope.total, message);

    return;
  }

  await emitProgress(elapsedSec, timeoutSec, message);
}
