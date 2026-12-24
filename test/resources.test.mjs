import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const EXPECTED_RESOURCE_URIS = [
  "pixinsight://session/log",
  "pixinsight://session/history-draft",
  "pixinsight://bridge/status",
  "pixinsight://workspace/images",
];

test("MCP server lists and serves read-only resources", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-mcp-resources-"));
  const bridgeDir = join(tempDir, "bridge");
  const previewsDir = join(tempDir, "previews");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(repoRoot, "build", "index.js")],
    env: {
      ...process.env,
      PIXINSIGHT_BRIDGE_MODE: "watcher",
      PIXINSIGHT_BRIDGE_DIR: bridgeDir,
      PIXINSIGHT_PREVIEWS_DIR: previewsDir,
    },
  });

  const client = new Client(
    { name: "pixinsight-mcp-resources-test", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);

    const { resources } = await client.listResources();
    const uris = new Set(resources.map((resource) => resource.uri));

    for (const expectedUri of EXPECTED_RESOURCE_URIS) {
      assert.ok(uris.has(expectedUri), `Expected resource '${expectedUri}' to be listed`);
    }

    await client.callTool({
      name: "plan_batch_pipeline",
      arguments: {
        targetName: "M42",
        workflow: "OSC",
        outputDir: join(tempDir, "out"),
        stopAfter: "linear",
        starMode: "auto",
      },
    });

    const logResult = await client.readResource({ uri: "pixinsight://session/log" });
    assert.equal(logResult.contents.length, 1);
    assert.equal(logResult.contents[0].mimeType, "application/json");
    const logPayload = JSON.parse(logResult.contents[0].text);
    assert.equal(logPayload.count, 1);
    assert.equal(logPayload.entries.length, 1);
    assert.equal(logPayload.entries[0].tool, "plan_batch_pipeline");
    assert.equal(logPayload.entries[0].args.targetName, "M42");
    assert.equal(logPayload.run.runEntryCount, 1);

    const draftResult = await client.readResource({ uri: "pixinsight://session/history-draft" });
    assert.equal(draftResult.contents.length, 1);
    assert.equal(draftResult.contents[0].mimeType, "text/markdown");
    const draftText = draftResult.contents[0].text;
    assert.ok(draftText.includes("# MCP Tool Invocation Log"));
    assert.ok(draftText.includes("`plan_batch_pipeline`"));
    assert.ok(draftText.includes('"targetName": "M42"'));

    const missingBridgeResult = await client.readResource({ uri: "pixinsight://bridge/status" });
    assert.equal(missingBridgeResult.contents.length, 1);
    assert.equal(missingBridgeResult.contents[0].mimeType, "application/json");
    const missingBridgePayload = JSON.parse(missingBridgeResult.contents[0].text);
    assert.equal(missingBridgePayload.config.bridgeDir, bridgeDir);
    assert.equal(missingBridgePayload.config.previewsDir, previewsDir);
    assert.equal(missingBridgePayload.watcherState, null);
    assert.equal(missingBridgePayload.executing, null);

    await mkdir(bridgeDir, { recursive: true });
    await writeFile(
      join(bridgeDir, "watcher-state.json"),
      JSON.stringify({ status: "idle", processed: 3 }),
      "utf-8"
    );
    await writeFile(join(bridgeDir, "executing.json"), "{not-valid-json", "utf-8");

    const populatedBridgeResult = await client.readResource({ uri: "pixinsight://bridge/status" });
    const populatedBridgePayload = JSON.parse(populatedBridgeResult.contents[0].text);
    assert.deepEqual(populatedBridgePayload.watcherState, { status: "idle", processed: 3 });
    assert.equal(populatedBridgePayload.executing, null);
  } finally {
    await client.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
