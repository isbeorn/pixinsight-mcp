#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { join } from 'node:path';
import { z } from 'zod';

import { BridgeClient } from './bridge/client.js';
import { InvocationLogger, attachInvocationLogging } from './bridge/invocation-log.js';
import {
  attachValidationErrorLogging,
  installGracefulShutdown,
} from './bridge/protocol-logging.js';
import { pruneBridgeStorage } from './bridge/retention.js';
import { attachToolAnnotations } from './tools/annotations.js';
import { registerBatchTools } from './tools/batch.js';
import { registerInspectionTools } from './tools/inspection.js';
import { registerMaskAndStarTools } from './tools/masks-and-stars.js';
import { registerMosaicTools } from './tools/mosaic.js';
import { registerPreprocessingTools } from './tools/preprocessing.js';
import { registerProcessingTools } from './tools/processing.js';
import { registerResources } from './tools/resources.js';
import { registerWorkspaceTools } from './tools/workspace.js';

export function createPixInsightServer(
  bridge?: BridgeClient,
  logger?: InvocationLogger
): {
  server: McpServer;
  bridge: BridgeClient;
  logger: InvocationLogger;
} {
  const client = bridge ?? new BridgeClient();
  const invocationLogger =
    logger ?? new InvocationLogger(join(client.getConfig().bridgeDir, 'logs'));
  const server = new McpServer(
    {
      name: 'pixinsight-mcp',
      version: '1.0.0',
    },
    {
      capabilities: {
        logging: {},
      },
    }
  );

  attachValidationErrorLogging(server, invocationLogger);
  attachInvocationLogging(server, invocationLogger);
  attachToolAnnotations(server);

  // Register all tool modules
  registerWorkspaceTools(server, client, invocationLogger);
  registerInspectionTools(server, client);
  registerMaskAndStarTools(server, client);
  registerPreprocessingTools(server, client);
  registerProcessingTools(server, client);
  registerMosaicTools(server, client);
  registerBatchTools(server, client);
  registerResources(server, client, invocationLogger);

  // Register client-agnostic workflow prompts (Claude, Antigravity, Codex)
  server.prompt(
    'pixinsight_assist',
    'Step-by-step interactive astrophotography processing guide with capability checks, rollback clones, and visual preview verification.',
    {
      target: z.string().optional().describe('Optional target name or open view ID'),
      goal: z
        .string()
        .optional()
        .describe("Optional aesthetic goal (e.g. 'natural star colors, low noise')"),
    },
    ({ target, goal }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Assist me step by step in PixInsight${target ? ` on ${target}` : ''}.` +
              (goal ? ` Goal: ${goal}.` : '') +
              `\n\nFollow these rules:\n` +
              `1. Call ping_pixinsight, get_capabilities, and list_open_images first.\n` +
              `2. Never assume StarXTerminator is installed; use capabilities (StarNet2 if present, otherwise native StarMask).\n` +
              `3. Call get_image_statistics and export_preview before suggesting each edit.\n` +
              `4. Clone the working view (clone_image) before destructive steps so we can roll back with restore_clone.\n` +
              `5. Pause after each major step, show the preview, and wait for my confirmation before continuing.`,
          },
        },
      ],
    })
  );

  server.prompt(
    'pixinsight_batch',
    'End-to-end batch processing guide starting from raw subframes or stacked masters with dry-run approval and checkpoints.',
    {
      rawDir: z.string().optional().describe('Folder containing raw subframes'),
      outputDir: z.string().optional().describe('Output folder for checkpoints and masters'),
      workflow: z
        .enum(['OSC', 'LRGB', 'HaLRGB', 'SHO', 'HOO'])
        .optional()
        .describe('Data workflow'),
    },
    ({ rawDir, outputDir, workflow }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Run a checkpointed PixInsight batch pipeline` +
              (workflow ? ` (${workflow})` : '') +
              (rawDir ? ` from ${rawDir}` : '') +
              (outputDir ? ` into ${outputDir}` : '') +
              `.\n\nFollow these rules:\n` +
              `1. Run plan_batch_pipeline first (dry run) and show me the detected frame counts, capabilities, and warnings.\n` +
              `2. Ask me to confirm stopAfter ('stack', 'linear', or 'stretched') before calling run_batch_pipeline.\n` +
              `3. After run_batch_pipeline finishes, inspect the generated preview and offer to continue step-by-step.`,
          },
        },
      ],
    })
  );

  return { server, bridge: client, logger: invocationLogger };
}

async function main(): Promise<void> {
  const { server, bridge, logger } = createPixInsightServer();
  await bridge.ensureDirectories();
  await bridge.cleanStaleFiles();

  const pruned = await pruneBridgeStorage({
    previewsDir: bridge.getPreviewsDir(),
    logsDir: join(bridge.getConfig().bridgeDir, 'logs'),
    activeSessionLogPath: logger.getSessionLogPath(),
  });

  if (pruned.previews.deleted > 0 || pruned.logs.deleted > 0) {
    console.error(
      `Pruned storage: ${pruned.previews.deleted} preview(s), ${pruned.logs.deleted} log(s)`
    );
  }

  installGracefulShutdown(server, logger);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error('PixInsight MCP Server v1.0.0 started (stdio transport)');
  console.error(`Bridge directory: ${bridge.getConfig().bridgeDir}`);
  console.error(`Invocation log: ${logger.getSessionLogPath()}`);
}

// Run only when executed directly as CLI entry point (not when imported by tests).
const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:'));

if (isDirectRun) {
  main().catch((err) => {
    console.error('Fatal error starting PixInsight MCP server:', err);
    process.exit(1);
  });
}
