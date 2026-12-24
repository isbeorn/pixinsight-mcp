import { AsyncLocalStorage } from 'node:async_hooks';

export type McpLogLevel = 'debug' | 'info' | 'notice' | 'warning' | 'error';

export interface McpNotification {
  method: string;
  params?: Record<string, unknown>;
}

export interface McpRequestContext {
  toolName: string;
  signal?: AbortSignal;
  progressToken?: string | number;
  sendNotification?: (notification: McpNotification) => Promise<void>;
}

const requestContextStorage = new AsyncLocalStorage<McpRequestContext>();

export function runWithRequestContext<T>(ctx: McpRequestContext, fn: () => Promise<T>): Promise<T> {
  return requestContextStorage.run(ctx, fn);
}

export function getRequestContext(): McpRequestContext | undefined {
  return requestContextStorage.getStore();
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

export async function emitServerLog(
  level: McpLogLevel,
  data: unknown,
  loggerName?: string
): Promise<void> {
  const ctx = requestContextStorage.getStore();

  if (!ctx || !ctx.sendNotification) {
    return;
  }

  const params: Record<string, unknown> = {
    level,
    data,
    ...(loggerName ? { logger: loggerName } : {}),
  };

  try {
    await ctx.sendNotification({
      method: 'notifications/message',
      params,
    });
  } catch {
    // Log notification failures must never abort tool execution.
  }
}
