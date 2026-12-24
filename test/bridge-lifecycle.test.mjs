import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BridgeClient } from "../build/bridge/client.js";
import {
  clearProgressScope,
  runWithRequestContext,
  setProgressScope,
} from "../build/bridge/request-context.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("BridgeClient serializes concurrent watcher-mode commands sequentially", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-lifecycle-queue-"));
  const bridgeDir = join(base, "bridge");
  const cmdDir = join(bridgeDir, "commands");
  const resDir = join(bridgeDir, "results");

  const bridge = new BridgeClient({
    mode: "watcher",
    bridgeDir,
    previewsDir: join(base, "previews"),
    pollIntervalMs: 15,
    defaultTimeoutMs: 5000,
  });
  await bridge.ensureDirectories();

  let active = 0;
  let maxActive = 0;
  let maxFiles = 0;
  const order = [];
  let processing = false;
  let stopped = false;

  const timer = setInterval(async () => {
    if (stopped || processing) {
      return;
    }

    processing = true;

    try {
      const files = (await readdir(cmdDir)).filter((f) => f.endsWith(".json"));

      if (files.length > maxFiles) {
        maxFiles = files.length;
      }

      if (files.length === 0) {
        return;
      }

      const full = join(cmdDir, files[0]);
      const cmd = JSON.parse(await readFile(full, "utf-8"));

      active++;

      if (active > maxActive) {
        maxActive = active;
      }

      order.push(`start:${cmd.parameters.seq}`);
      await sleep(75);
      order.push(`end:${cmd.parameters.seq}`);

      const res = {
        id: cmd.id,
        timestamp: new Date().toISOString(),
        status: "success",
        process: cmd.process,
        duration_ms: 75,
        outputs: { seq: cmd.parameters.seq },
      };

      await writeFile(join(resDir, `${cmd.id}.json`), JSON.stringify(res), "utf-8");
      await unlink(full).catch(() => {});
      active--;
    } catch {
      // Directory may be cleaning up at test end.
    } finally {
      processing = false;
    }
  }, 15);

  try {
    const [first, second] = await Promise.all([
      bridge.sendCommand("run_script", "__script__", { seq: 1 }, { checkProcessAlive: false }),
      bridge.sendCommand("run_script", "__script__", { seq: 2 }, { checkProcessAlive: false }),
    ]);

    assert.equal(first.status, "success");
    assert.equal(second.status, "success");
    assert.equal(maxFiles, 1);
    assert.equal(maxActive, 1);
    assert.deepEqual(order, ["start:1", "end:1", "start:2", "end:2"]);
  } finally {
    stopped = true;
    clearInterval(timer);
    await rm(base, { recursive: true, force: true });
  }
});
test("BridgeClient cancels command on AbortSignal and removes unread command file", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-lifecycle-abort-"));
  const bridgeDir = join(base, "bridge");
  const cmdDir = join(bridgeDir, "commands");

  const bridge = new BridgeClient({
    mode: "watcher",
    bridgeDir,
    previewsDir: join(base, "previews"),
    pollIntervalMs: 15,
    defaultTimeoutMs: 5000,
  });
  await bridge.ensureDirectories();

  try {
    const preAborted = new AbortController();
    preAborted.abort();
    const immediate = await bridge.sendCommand(
      "run_script",
      "__script__",
      { code: "1;" },
      { signal: preAborted.signal, checkProcessAlive: false }
    );
    assert.equal(immediate.status, "error");
    assert.equal(immediate.process, "cancelled");
    assert.equal(immediate.error.type, "Cancelled");
    assert.equal((await readdir(cmdDir)).length, 0);

    const controller = new AbortController();
    const pending = bridge.sendCommand(
      "run_script",
      "__script__",
      { code: "2;" },
      { signal: controller.signal, timeoutMs: 3000, checkProcessAlive: false }
    );

    await sleep(50);
    assert.equal((await readdir(cmdDir)).length, 1);

    controller.abort();
    const cancelled = await pending;

    assert.equal(cancelled.status, "error");
    assert.equal(cancelled.process, "cancelled");
    assert.equal(cancelled.error.type, "Cancelled");
    assert.equal((await readdir(cmdDir)).length, 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("BridgeClient deletes unread command file on timeout", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-lifecycle-timeout-"));
  const bridgeDir = join(base, "bridge");
  const cmdDir = join(bridgeDir, "commands");

  const bridge = new BridgeClient({
    mode: "watcher",
    bridgeDir,
    previewsDir: join(base, "previews"),
    pollIntervalMs: 15,
    defaultTimeoutMs: 120,
  });
  await bridge.ensureDirectories();

  try {
    const res = await bridge.sendCommand(
      "list_open_images",
      "__internal__",
      {},
      { timeoutMs: 120, checkProcessAlive: false }
    );

    assert.equal(res.status, "error");
    assert.equal(res.process, "timeout");
    assert.equal(res.error.type, "Timeout");
    assert.equal(existsSync(join(cmdDir, `${res.id}.json`)), false);
    assert.equal((await readdir(cmdDir)).length, 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("BridgeClient emits periodic progress heartbeats during waitForResult", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-lifecycle-progress-"));
  const bridgeDir = join(base, "bridge");
  const cmdDir = join(bridgeDir, "commands");
  const resDir = join(bridgeDir, "results");

  const bridge = new BridgeClient({
    mode: "watcher",
    bridgeDir,
    previewsDir: join(base, "previews"),
    pollIntervalMs: 15,
    progressIntervalMs: 40,
    defaultTimeoutMs: 5000,
  });
  await bridge.ensureDirectories();

  const executing = {
    id: "busy-1",
    tool: "run_bxt",
    process: "BlurXTerminator",
    startedAt: "2026-12-24T03:00:00.000Z",
  };
  await writeFile(join(bridgeDir, "executing.json"), JSON.stringify(executing), "utf-8");

  let stopped = false;
  let responded = false;
  const timer = setInterval(async () => {
    if (stopped || responded) {
      return;
    }

    try {
      const files = (await readdir(cmdDir)).filter((f) => f.endsWith(".json"));

      if (files.length === 0) {
        return;
      }

      responded = true;
      const full = join(cmdDir, files[0]);
      const cmd = JSON.parse(await readFile(full, "utf-8"));
      await sleep(170);
      await writeFile(
        join(resDir, `${cmd.id}.json`),
        JSON.stringify({
          id: cmd.id,
          timestamp: new Date().toISOString(),
          status: "success",
          process: cmd.process,
          duration_ms: 170,
          outputs: { consoleOutput: "ok" },
        }),
        "utf-8"
      );
      await unlink(full).catch(() => {});
    } catch {
      // Ignore cleanup races.
    }
  }, 15);

  const notifications = [];

  try {
    const res = await runWithRequestContext(
      {
        toolName: "test_heartbeat",
        progressToken: "tok-1",
        sendNotification: async (notification) => {
          notifications.push(notification);
        },
      },
      async () =>
        bridge.sendCommand(
          "run_script",
          "__script__",
          { code: "true;" },
          { timeoutMs: 2000, checkProcessAlive: false }
        )
    );

    assert.equal(res.status, "success");
    assert.ok(
      notifications.length >= 2,
      `Expected at least 2 progress heartbeats, got ${notifications.length}`
    );

    for (const note of notifications) {
      assert.equal(note.method, "notifications/progress");
      assert.equal(note.params.progressToken, "tok-1");
      assert.equal(typeof note.params.progress, "number");
      assert.equal(note.params.total, 2);
      assert.match(note.params.message, /run_bxt/);
    }
  } finally {
    stopped = true;
    clearInterval(timer);
    await rm(base, { recursive: true, force: true });
  }
});
test("BridgeClient getExecutingCommand and ping surface executing.json on alive and timeout paths", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-lifecycle-executing-"));
  const bridgeDir = join(base, "bridge");
  const cmdDir = join(bridgeDir, "commands");
  const resDir = join(bridgeDir, "results");

  const bridge = new BridgeClient({
    mode: "watcher",
    bridgeDir,
    previewsDir: join(base, "previews"),
    pollIntervalMs: 15,
    defaultTimeoutMs: 500,
  });
  await bridge.ensureDirectories();

  try {
    assert.equal(await bridge.getExecutingCommand(), null);

    await writeFile(join(bridgeDir, "executing.json"), "{not-valid-json", "utf-8");
    assert.equal(await bridge.getExecutingCommand(), null);

    const executing = {
      id: "exec-42",
      tool: "align_and_integrate",
      process: "ImageIntegration",
      startedAt: "2026-12-24T03:15:00.000Z",
      codeHead: null,
    };
    await writeFile(join(bridgeDir, "executing.json"), JSON.stringify(executing), "utf-8");
    assert.deepEqual(await bridge.getExecutingCommand(), executing);

    // Timeout path includes busy detail and executing info.
    const timeoutPing = await bridge.ping(120);
    assert.equal(timeoutPing.alive, false);
    assert.deepEqual(timeoutPing.executing, executing);
    assert.match(timeoutPing.error, /align_and_integrate/);
    assert.match(timeoutPing.error, /2026-12-24T03:15:00\.000Z/);

    // Alive path also surfaces executing info.
    let stopped = false;
    const timer = setInterval(async () => {
      if (stopped) {
        return;
      }

      try {
        const files = (await readdir(cmdDir)).filter((f) => f.endsWith(".json"));

        for (const f of files) {
          const full = join(cmdDir, f);
          const cmd = JSON.parse(await readFile(full, "utf-8"));
          await writeFile(
            join(resDir, `${cmd.id}.json`),
            JSON.stringify({
              id: cmd.id,
              timestamp: new Date().toISOString(),
              status: "success",
              process: cmd.process,
              duration_ms: 5,
              outputs: { images: [] },
            }),
            "utf-8"
          );
          await unlink(full).catch(() => {});
        }
      } catch {
        // Ignore cleanup races.
      }
    }, 15);

    try {
      const alivePing = await bridge.ping(1000);
      assert.equal(alivePing.alive, true);
      assert.equal(alivePing.imageCount, 0);
      assert.deepEqual(alivePing.executing, executing);
    } finally {
      stopped = true;
      clearInterval(timer);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("BridgeClient ping reports busy immediately without queueing behind active command", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-lifecycle-busy-ping-"));
  const bridgeDir = join(base, "bridge");
  const cmdDir = join(bridgeDir, "commands");
  const resDir = join(bridgeDir, "results");

  const bridge = new BridgeClient({
    mode: "watcher",
    bridgeDir,
    previewsDir: join(base, "previews"),
    pollIntervalMs: 15,
    defaultTimeoutMs: 5000,
  });
  await bridge.ensureDirectories();

  let stopped = false;
  let processing = false;
  const timer = setInterval(async () => {
    if (stopped || processing) {
      return;
    }

    processing = true;

    try {
      const files = (await readdir(cmdDir)).filter((f) => f.endsWith(".json"));

      if (files.length === 0) {
        return;
      }

      const full = join(cmdDir, files[0]);
      const cmd = JSON.parse(await readFile(full, "utf-8"));
      const delayMs = cmd.tool === "run_script" ? 400 : 10;
      await sleep(delayMs);

      const outputs = cmd.tool === "list_open_images" ? { images: [] } : { consoleOutput: "done" };
      await writeFile(
        join(resDir, `${cmd.id}.json`),
        JSON.stringify({
          id: cmd.id,
          timestamp: new Date().toISOString(),
          status: "success",
          process: cmd.process,
          duration_ms: delayMs,
          outputs,
        }),
        "utf-8"
      );
      await unlink(full).catch(() => {});
    } catch {
      // Ignore cleanup races.
    } finally {
      processing = false;
    }
  }, 15);

  try {
    assert.equal(bridge.isBusy(), false);
    assert.equal(bridge.getActiveCommand(), null);

    const slowCommand = bridge.sendCommand(
      "run_script",
      "__script__",
      { code: "System.msleep(400);" },
      { timeoutMs: 3000, checkProcessAlive: false }
    );

    const waitDeadline = Date.now() + 1000;

    while (!bridge.isBusy() && Date.now() < waitDeadline) {
      await sleep(10);
    }

    assert.equal(bridge.isBusy(), true);
    assert.equal(bridge.getActiveCommand()?.tool, "run_script");

    const pingStart = Date.now();
    const busyPing = await bridge.ping(3000);
    const pingElapsedMs = Date.now() - pingStart;

    assert.ok(
      pingElapsedMs < 150,
      `Expected busy ping to return in <150ms, took ${pingElapsedMs}ms`
    );
    assert.equal(busyPing.alive, true);
    assert.equal(busyPing.busy, true);
    assert.equal(busyPing.executing?.tool, "run_script");
    assert.equal(busyPing.imageCount, undefined);

    const slowResult = await slowCommand;
    assert.equal(slowResult.status, "success");
    assert.equal(bridge.isBusy(), false);
    assert.equal(bridge.getActiveCommand(), null);

    const idlePing = await bridge.ping(3000);
    assert.equal(idlePing.alive, true);
    assert.equal(idlePing.busy, false);
    assert.equal(idlePing.imageCount, 0);
  } finally {
    stopped = true;
    clearInterval(timer);
    await rm(base, { recursive: true, force: true });
  }
});

test("BridgeClient heartbeats preserve active progressScope and revert after clearProgressScope", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-lifecycle-progress-scope-"));
  const bridgeDir = join(base, "bridge");
  const cmdDir = join(bridgeDir, "commands");
  const resDir = join(bridgeDir, "results");

  const bridge = new BridgeClient({
    mode: "watcher",
    bridgeDir,
    previewsDir: join(base, "previews"),
    pollIntervalMs: 15,
    progressIntervalMs: 40,
    defaultTimeoutMs: 5000,
  });
  await bridge.ensureDirectories();

  let stopped = false;
  const respondedIds = new Set();
  const timer = setInterval(async () => {
    if (stopped) {
      return;
    }

    try {
      const files = (await readdir(cmdDir)).filter((f) => f.endsWith(".json"));

      for (const file of files) {
        const full = join(cmdDir, file);
        const cmd = JSON.parse(await readFile(full, "utf-8"));

        if (respondedIds.has(cmd.id)) {
          continue;
        }

        respondedIds.add(cmd.id);
        await sleep(170);
        await writeFile(
          join(resDir, `${cmd.id}.json`),
          JSON.stringify({
            id: cmd.id,
            timestamp: new Date().toISOString(),
            status: "success",
            process: cmd.process,
            duration_ms: 170,
            outputs: { consoleOutput: "ok" },
          }),
          "utf-8"
        );
        await unlink(full).catch(() => {});
      }
    } catch {
      // Ignore cleanup races.
    }
  }, 15);

  const scopedNotifications = [];
  const unscopedNotifications = [];
  let activeNotifications = scopedNotifications;

  try {
    await runWithRequestContext(
      {
        toolName: "test_progress_scope",
        progressToken: "tok-scope",
        sendNotification: async (notification) => {
          activeNotifications.push(notification);
        },
      },
      async () => {
        setProgressScope(2, 7);
        const scopedRes = await bridge.sendCommand(
          "run_script",
          "__script__",
          { code: "true;" },
          { timeoutMs: 4000, checkProcessAlive: false }
        );
        assert.equal(scopedRes.status, "success");

        clearProgressScope();
        activeNotifications = unscopedNotifications;
        const clearedRes = await bridge.sendCommand(
          "run_script",
          "__script__",
          { code: "true;" },
          { timeoutMs: 4000, checkProcessAlive: false }
        );
        assert.equal(clearedRes.status, "success");
      }
    );

    assert.ok(
      scopedNotifications.length >= 2,
      `Expected at least 2 scoped heartbeats, got ${scopedNotifications.length}`
    );

    for (const note of scopedNotifications) {
      assert.equal(note.method, "notifications/progress");
      assert.equal(note.params.progressToken, "tok-scope");
      assert.equal(note.params.progress, 2);
      assert.equal(note.params.total, 7);
      assert.match(note.params.message, /elapsed/);
    }

    assert.ok(
      unscopedNotifications.length >= 2,
      `Expected at least 2 unscoped heartbeats, got ${unscopedNotifications.length}`
    );

    for (const note of unscopedNotifications) {
      assert.equal(note.method, "notifications/progress");
      assert.equal(note.params.progressToken, "tok-scope");
      assert.equal(typeof note.params.progress, "number");
      assert.equal(note.params.total, 4);
      assert.notEqual(note.params.progress, 2);
      assert.match(note.params.message, /elapsed/);
    }
  } finally {
    stopped = true;
    clearInterval(timer);
    await rm(base, { recursive: true, force: true });
  }
});
