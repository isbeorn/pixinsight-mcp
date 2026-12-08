import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient, buildOnDemandArgs } from "../build/bridge/client.js";

function startMockWatcher(bridgeDir, handler) {
  const cmdDir = join(bridgeDir, "commands");
  const resDir = join(bridgeDir, "results");
  let stopped = false;

  const timer = setInterval(async () => {
    if (stopped) return;
    try {
      const files = await readdir(cmdDir);
      for (const f of files) {
        if (!f.endsWith(".json")) continue;
        const full = join(cmdDir, f);
        const cmd = JSON.parse(await readFile(full, "utf-8"));
        const res = await handler(cmd);
        await writeFile(join(resDir, `${cmd.id}.json`), JSON.stringify(res), "utf-8");
        await unlink(full).catch(() => {});
      }
    } catch {
      // Directory not ready or already cleaned
    }
  }, 25);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

test("BridgeClient performs atomic round-trip IPC with mock watcher", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-bridge-test-"));
  const bridge = new BridgeClient({
    mode: "watcher",
    bridgeDir: join(base, "bridge"),
    previewsDir: join(base, "previews"),
    pollIntervalMs: 25,
    defaultTimeoutMs: 5000,
  });
  await bridge.ensureDirectories();

  const stop = startMockWatcher(join(base, "bridge"), async (cmd) => {
    if (cmd.tool === "list_open_images") {
      return {
        id: cmd.id,
        timestamp: new Date().toISOString(),
        status: "success",
        process: cmd.process,
        duration_ms: 5,
        outputs: {
          images: [
            {
              id: "M31_master",
              filePath: "D:/Astro/M31.xisf",
              width: 3000,
              height: 2000,
              channels: 3,
              isColor: true,
              bitDepth: 32,
              hasMask: false,
              maskId: null,
            },
          ],
        },
      };
    }
    return {
      id: cmd.id,
      timestamp: new Date().toISOString(),
      status: "success",
      process: cmd.process,
      duration_ms: 5,
      outputs: { consoleOutput: JSON.stringify({ echoedCode: cmd.parameters.code }) },
    };
  });

  try {
    const ping = await bridge.ping(3000);
    assert.equal(ping.alive, true);
    assert.equal(ping.imageCount, 1);

    const { parsed } = await bridge.executePjsr("var p = 'D:\\Astro\\test.xisf';");
    assert.equal(parsed.echoedCode, "var p = 'D:/Astro/test.xisf';");
  } finally {
    stop();
    await rm(base, { recursive: true, force: true });
  }
});

test("BridgeClient reports pause hint when watcher is paused", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-bridge-pause-"));
  const bridgeDir = join(base, "bridge");
  const bridge = new BridgeClient({
    mode: "watcher",
    bridgeDir,
    previewsDir: join(base, "previews"),
    pollIntervalMs: 25,
    defaultTimeoutMs: 200,
  });
  await bridge.ensureDirectories();
  await writeFile(join(bridgeDir, "pause"), "", "utf-8");

  try {
    const res = await bridge.sendCommand("list_open_images", "__internal__", {}, {
      timeoutMs: 150,
      checkProcessAlive: false,
    });
    assert.equal(res.status, "error");
    assert.match(res.error.message, /paused/i);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("buildOnDemandArgs builds -x flags with optional slot and forward slashes", () => {
  assert.deepEqual(buildOnDemandArgs("D:\\Projects\\pixinsight-mcp\\pjsr\\runner.js"), [
    "--no-focus-stealing",
    "-x=D:/Projects/pixinsight-mcp/pjsr/runner.js",
  ]);
  assert.deepEqual(buildOnDemandArgs("D:\\Projects\\pixinsight-mcp\\pjsr\\runner.js", 2), [
    "--no-focus-stealing",
    "-x=2:D:/Projects/pixinsight-mcp/pjsr/runner.js",
  ]);
});
