import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { BridgeClient } from '../bridge/client.js';
import type { InvocationLogger } from '../bridge/invocation-log.js';

const SESSION_LOG_URI = 'pixinsight://session/log';
const SESSION_HISTORY_DRAFT_URI = 'pixinsight://session/history-draft';
const BRIDGE_STATUS_URI = 'pixinsight://bridge/status';
const WORKSPACE_IMAGES_URI = 'pixinsight://workspace/images';

const JSON_MIME_TYPE = 'application/json';
const MARKDOWN_MIME_TYPE = 'text/markdown';
const JSON_INDENT_SPACES = 2;

const WATCHER_STATE_FILE = 'watcher-state.json';

async function readJsonFileOrNull(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(path, 'utf-8');
    const parsed: unknown = JSON.parse(raw);

    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }

    return null;
  } catch {
    return null;
  }
}

export function registerResources(
  server: McpServer,
  bridge: BridgeClient,
  logger: InvocationLogger
): void {
  server.registerResource(
    'session_log',
    SESSION_LOG_URI,
    {
      title: 'Current Session Log',
      description:
        'Structured JSON log of MCP tool invocations recorded during the active processing run.',
      mimeType: JSON_MIME_TYPE,
    },
    async (uri) => {
      const entries = await logger.getEntries({ scope: 'current_run' });
      const payload = {
        run: logger.getRunInfo(),
        count: entries.length,
        entries,
      };

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: JSON_MIME_TYPE,
            text: JSON.stringify(payload, null, JSON_INDENT_SPACES),
          },
        ],
      };
    }
  );

  server.registerResource(
    'session_history_draft',
    SESSION_HISTORY_DRAFT_URI,
    {
      title: 'Session History Markdown Draft',
      description:
        'Markdown replay draft generated from MCP tool invocations in the active processing run.',
      mimeType: MARKDOWN_MIME_TYPE,
    },
    async (uri) => {
      const entries = await logger.getEntries({ scope: 'current_run' });
      const markdown = logger.formatMarkdownDraft(entries);

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: MARKDOWN_MIME_TYPE,
            text: markdown,
          },
        ],
      };
    }
  );

  server.registerResource(
    'bridge_status',
    BRIDGE_STATUS_URI,
    {
      title: 'Bridge Status',
      description:
        'Current PixInsight MCP bridge configuration, watcher state and active execution state.',
      mimeType: JSON_MIME_TYPE,
    },
    async (uri) => {
      const config = bridge.getConfig();
      const [watcherState, executing] = await Promise.all([
        readJsonFileOrNull(join(config.bridgeDir, WATCHER_STATE_FILE)),
        bridge.getExecutingCommand(),
      ]);
      const payload = {
        config,
        watcherState,
        executing,
      };

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: JSON_MIME_TYPE,
            text: JSON.stringify(payload, null, JSON_INDENT_SPACES),
          },
        ],
      };
    }
  );

  server.registerResource(
    'workspace_images',
    WORKSPACE_IMAGES_URI,
    {
      title: 'Open Workspace Images',
      description: 'List of image windows currently open in the PixInsight workspace.',
      mimeType: JSON_MIME_TYPE,
    },
    async (uri) => {
      const images = await bridge.listOpenImages();
      const payload = {
        count: images.length,
        images,
      };

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: JSON_MIME_TYPE,
            text: JSON.stringify(payload, null, JSON_INDENT_SPACES),
          },
        ],
      };
    }
  );
}
