import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  installGracefulShutdown,
  sendProtocolLog,
} from '../build/bridge/protocol-logging.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

test('sendProtocolLog is a no-op when disconnected and forwards when connected', async () => {
  const sent = [];
  const disconnectedServer = {
    isConnected: () => false,
    sendLoggingMessage: async (params) => {
      sent.push(params);
    },
  };

  await sendProtocolLog(disconnectedServer, 'warning', 'plate_solve', { msg: 'ignored' });
  assert.equal(sent.length, 0);

  const connectedServer = {
    isConnected: () => true,
    sendLoggingMessage: async (params) => {
      sent.push(params);
    },
  };

  await sendProtocolLog(connectedServer, 'warning', 'plate_solve', { msg: 'forwarded' });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    level: 'warning',
    logger: 'plate_solve',
    data: { msg: 'forwarded' },
  });

  const throwingServer = {
    isConnected: () => true,
    sendLoggingMessage: async () => {
      throw new Error('transport closed');
    },
  };

  await assert.doesNotReject(() =>
    sendProtocolLog(throwingServer, 'error', 'test', 'should not throw')
  );
});

test('installGracefulShutdown flushes, closes, exits once, and uninstall removes listeners', async () => {
  const sigintBefore = process.listenerCount('SIGINT');
  const sigtermBefore = process.listenerCount('SIGTERM');

  let flushCount = 0;
  let closeCount = 0;
  const exitCodes = [];

  const mockLogger = {
    flush: async () => {
      flushCount += 1;
    },
  };
  const mockServer = {
    close: async () => {
      closeCount += 1;
    },
  };

  const uninstall = installGracefulShutdown(mockServer, mockLogger, (code) => {
    exitCodes.push(code);
  });

  assert.equal(process.listenerCount('SIGINT'), sigintBefore + 1);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore + 1);

  try {
    process.emit('SIGINT', 'SIGINT');
    process.emit('SIGTERM', 'SIGTERM');

    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 50);
    });

    assert.equal(flushCount, 1);
    assert.equal(closeCount, 1);
    assert.deepEqual(exitCodes, [0]);
  } finally {
    uninstall();
  }

  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);
});

test('MCP stdio server logs validation errors and unknown tool calls without double-logging', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'pi-mcp-protocol-log-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(repoRoot, 'build', 'index.js')],
    env: {
      ...process.env,
      PIXINSIGHT_BRIDGE_MODE: 'watcher',
      PIXINSIGHT_BRIDGE_DIR: join(tempDir, 'bridge'),
      PIXINSIGHT_PREVIEWS_DIR: join(tempDir, 'previews'),
    },
  });

  const client = new Client(
    { name: 'pixinsight-mcp-protocol-log-test', version: '1.0.0' },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);

    const serverCapabilities = client.getServerCapabilities();
    assert.ok(serverCapabilities?.logging, 'Expected server to advertise logging capability');

    // 1. Invalid arguments for get_image_statistics (missing required viewId)
    const invalidRes = await client.callTool({
      name: 'get_image_statistics',
      arguments: {},
    });
    assert.equal(invalidRes.isError, true);

    // 2. Valid offline tool call (should log exactly once)
    const planRes = await client.callTool({
      name: 'plan_batch_pipeline',
      arguments: {
        targetName: 'NGC7000',
        workflow: 'SHO',
        outputDir: join(tempDir, 'out'),
        stopAfter: 'linear',
        starMode: 'auto',
      },
    });
    assert.notEqual(planRes.isError, true);

    // 3. Unknown tool name (should log error entry)
    const unknownRes = await client.callTool({
      name: 'does_not_exist_tool',
      arguments: { foo: 'bar' },
    });
    assert.equal(unknownRes.isError, true);

    // Verify via get_session_log
    const logRes = await client.callTool({
      name: 'get_session_log',
      arguments: {
        scope: 'all_session',
        format: 'json',
      },
    });
    const parsed = JSON.parse(logRes.content?.[0]?.text ?? '{}');
    const entries = parsed.entries ?? [];

    const statsEntries = entries.filter((entry) => entry.tool === 'get_image_statistics');
    assert.equal(statsEntries.length, 1);
    assert.equal(statsEntries[0].status, 'error');
    assert.match(statsEntries[0].error ?? '', /^(?:MCP error -32602:\s*)?Input validation error:/);

    const planEntries = entries.filter((entry) => entry.tool === 'plan_batch_pipeline');
    assert.equal(planEntries.length, 1);
    assert.equal(planEntries[0].status, 'ok');

    const unknownEntries = entries.filter((entry) => entry.tool === 'does_not_exist_tool');
    assert.equal(unknownEntries.length, 1);
    assert.equal(unknownEntries[0].status, 'error');
    assert.match(
      unknownEntries[0].error ?? '',
      /^(?:MCP error -32602:\s*)?Tool does_not_exist_tool not found/
    );
    assert.deepEqual(unknownEntries[0].args, { foo: 'bar' });

    assert.equal(entries.length, 3);
  } finally {
    await client.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
