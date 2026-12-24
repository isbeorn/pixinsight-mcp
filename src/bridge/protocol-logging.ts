import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { type InvocationLogger, sanitizeArgs } from './invocation-log.js';

export type ProtocolLogLevel = 'debug' | 'info' | 'notice' | 'warning' | 'error';

const MCP_ERROR_PREFIX_PATTERN = /^MCP error -?\d+:\s*/;

const VALIDATION_ERROR_PATTERNS: readonly RegExp[] = [
  /^Input validation error:/,
  /^Tool .+ (not found|disabled)/,
  /^Invalid arguments for tool /,
];

interface CallToolContentItem {
  type?: unknown;
  text?: unknown;
}

interface CallToolResultLike {
  isError?: unknown;
  content?: unknown;
}

interface CallToolRequestLike {
  params?: {
    name?: unknown;
    arguments?: unknown;
  };
}

type RequestHandlerFn = (request: unknown, extra: unknown) => unknown;

function extractFirstErrorText(result: unknown): string | null {
  if (!result || typeof result !== 'object') {
    return null;
  }

  const record = result as CallToolResultLike;

  if (record.isError !== true) {
    return null;
  }

  if (!Array.isArray(record.content) || record.content.length === 0) {
    return null;
  }

  const firstItem = record.content[0];

  if (!firstItem || typeof firstItem !== 'object') {
    return null;
  }

  const item = firstItem as CallToolContentItem;

  if (item.type !== 'text' || typeof item.text !== 'string') {
    return null;
  }

  return item.text;
}

function isValidationOrLookupError(errorText: string): boolean {
  // McpError.message prepends "MCP error <code>: " around the SDK validation message.
  const normalized = errorText.replace(MCP_ERROR_PREFIX_PATTERN, '');

  return VALIDATION_ERROR_PATTERNS.some((pattern) => pattern.test(normalized));
}

function extractToolName(request: unknown): string {
  if (!request || typeof request !== 'object') {
    return 'unknown_tool';
  }

  const requestLike = request as CallToolRequestLike;
  const name = requestLike.params?.name;

  if (typeof name === 'string' && name.length > 0) {
    return name;
  }

  return 'unknown_tool';
}

function extractRawArgs(request: unknown): unknown {
  if (!request || typeof request !== 'object') {
    return undefined;
  }

  const requestLike = request as CallToolRequestLike;

  return requestLike.params?.arguments;
}

export async function sendProtocolLog(
  server: McpServer,
  level: ProtocolLogLevel,
  loggerName: string,
  data: unknown
): Promise<void> {
  if (!server.isConnected()) {
    return;
  }

  try {
    await server.sendLoggingMessage({
      level,
      logger: loggerName,
      data,
    });
  } catch {
    // Protocol logging is best-effort and must never break tool execution.
  }
}

export function attachValidationErrorLogging(server: McpServer, logger: InvocationLogger): void {
  const underlyingServer = server.server;
  const originalSetRequestHandler = underlyingServer.setRequestHandler.bind(underlyingServer);

  const wrappedSetRequestHandler = (requestSchema: unknown, handler: RequestHandlerFn): unknown => {
    if (requestSchema !== CallToolRequestSchema) {
      return Reflect.apply(originalSetRequestHandler, underlyingServer, [requestSchema, handler]);
    }

    const wrappedHandler: RequestHandlerFn = async (request: unknown, extra: unknown) => {
      const startedMs = Date.now();
      const startedAt = new Date(startedMs).toISOString();
      const result = await Promise.resolve(handler(request, extra));
      const errorText = extractFirstErrorText(result);

      // Only log failures raised by McpServer before wrapToolCallback runs.
      if (errorText !== null && isValidationOrLookupError(errorText)) {
        const finishedMs = Date.now();

        await logger.record({
          tool: extractToolName(request),
          startedAt,
          finishedAt: new Date(finishedMs).toISOString(),
          durationMs: finishedMs - startedMs,
          args: sanitizeArgs(extractRawArgs(request)),
          status: 'error',
          error: errorText,
        });
      }

      return result;
    };

    return Reflect.apply(originalSetRequestHandler, underlyingServer, [
      requestSchema,
      wrappedHandler,
    ]);
  };

  underlyingServer.setRequestHandler =
    wrappedSetRequestHandler as typeof underlyingServer.setRequestHandler;
}

export function installGracefulShutdown(
  server: McpServer,
  logger: InvocationLogger,
  onExit?: (code: number) => void
): () => void {
  let shuttingDown = false;

  const handleSignal = (): void => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;

    const finish = async (): Promise<void> => {
      try {
        await logger.flush();
      } catch {
        // Proceed with closing the server even if log flushing fails.
      }

      await server.close().catch(() => {});

      if (onExit) {
        onExit(0);
      } else {
        process.exit(0);
      }
    };

    void finish();
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  return (): void => {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
  };
}
