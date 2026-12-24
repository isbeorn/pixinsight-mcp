import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  InvocationLogger,
  classifyTool,
  summarizeToolResult,
} from "../build/bridge/invocation-log.js";

test("classifyTool distinguishes mutating, read-only, and meta tools", () => {
  assert.equal(classifyTool("stretch_image"), "mutating");
  assert.equal(classifyTool("run_script"), "mutating");
  assert.equal(classifyTool("set_mask"), "mutating");
  assert.equal(classifyTool("get_image_statistics"), "read_only");
  assert.equal(classifyTool("export_preview"), "read_only");
  assert.equal(classifyTool("start_log_run"), "meta");
  assert.equal(classifyTool("get_session_log"), "meta");
});

test("summarizeToolResult strips image payloads, handles errors, and truncates long text", () => {
  const withImage = summarizeToolResult({
    content: [
      { type: "text", text: "Preview saved to /tmp/p.jpg" },
      { type: "image", data: "AAAA".repeat(5000), mimeType: "image/jpeg" },
    ],
  });
  assert.equal(withImage.status, "ok");
  assert.equal(withImage.resultSummary, "Preview saved to /tmp/p.jpg\n[image: image/jpeg]");

  const errResult = summarizeToolResult({
    isError: true,
    content: [{ type: "text", text: "Error: Image not found: M101" }],
  });
  assert.equal(errResult.status, "error");
  assert.equal(errResult.error, "Image not found: M101");

  const longResult = summarizeToolResult({
    content: [{ type: "text", text: "x".repeat(2500) }],
  });
  assert.equal(longResult.status, "ok");
  assert.ok(longResult.resultSummary.endsWith("... [truncated]"));
  assert.ok(longResult.resultSummary.length < 1300);
});

test("InvocationLogger persists JSONL, mirrors runs, filters entries, and tracks masks/rollbacks in Markdown", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-invlog-"));
  const logsDir = join(tempDir, "logs");
  const mirrorPath = join(tempDir, "target", "M101.invocations.jsonl");

  try {
    const logger = new InvocationLogger(logsDir, { sessionId: "test-session" });

    await logger.record({
      tool: "ping_pixinsight",
      startedAt: "2026-12-24T01:00:00.000Z",
      finishedAt: "2026-12-24T01:00:00.100Z",
      durationMs: 100,
      args: {},
      status: "ok",
      resultSummary: "PixInsight bridge is alive",
    });

    const runInfo = await logger.startRun("M101_LRGB", mirrorPath);
    assert.equal(runInfo.runId, "run-2");
    assert.equal(runInfo.runLabel, "M101_LRGB");

    await logger.record({
      tool: "set_mask",
      startedAt: "2026-12-24T01:01:00.000Z",
      finishedAt: "2026-12-24T01:01:00.050Z",
      durationMs: 50,
      args: { targetViewId: "M101_RGB", action: "apply", maskViewId: "RangeMask", inverted: false },
      status: "ok",
      resultSummary: "Applied mask RangeMask to M101_RGB",
    });

    await logger.record({
      tool: "apply_curves",
      startedAt: "2026-12-24T01:02:00.000Z",
      finishedAt: "2026-12-24T01:02:00.400Z",
      durationMs: 400,
      args: {
        viewId: "M101_RGB",
        channel: "saturation",
        points: [
          [0, 0],
          [0.5, 0.62],
          [1, 1],
        ],
      },
      status: "ok",
      resultSummary: "Applied CurvesTransformation",
    });

    await logger.record({
      tool: "restore_clone",
      startedAt: "2026-12-24T01:03:00.000Z",
      finishedAt: "2026-12-24T01:03:00.200Z",
      durationMs: 200,
      args: { targetViewId: "M101_RGB", cloneViewId: "M101_RGB_bak" },
      status: "ok",
      resultSummary: "Restored M101_RGB from M101_RGB_bak",
    });

    await logger.record({
      tool: "run_script",
      startedAt: "2026-12-24T01:04:00.000Z",
      finishedAt: "2026-12-24T01:04:00.300Z",
      durationMs: 300,
      args: { code: "var x = 42;\nx;", timeoutMs: 10000 },
      status: "error",
      error: "Synthetic test error",
    });

    const mutatingOk = await logger.getEntries({
      scope: "current_run",
      mutatingOnly: true,
      includeErrors: false,
    });
    assert.equal(mutatingOk.length, 3);

    const allCurrent = await logger.getEntries({ scope: "current_run" });
    assert.equal(allCurrent.length, 4);

    // Slice after set_mask should still track RangeMask as active in Markdown draft
    const sliced = await logger.getEntries({ scope: "current_run", sinceSeq: 2 });
    const md = logger.formatMarkdownDraft(sliced);
    assert.ok(md.includes("- **Active Mask (tracked):** RangeMask"));
    assert.ok(md.includes("Target later restored via `restore_clone` (M101_RGB at #4)"));
    assert.ok(md.includes("```javascript\nvar x = 42;\nx;\n```"));
    assert.ok(md.includes("[ERROR]"));

    // Verify latest-session.json and mirrored JSONL file
    const latestPointer = JSON.parse(await readFile(join(logsDir, "latest-session.json"), "utf-8"));
    assert.equal(latestPointer.sessionId, "test-session");
    assert.equal(latestPointer.runId, "run-2");
    assert.equal(latestPointer.entryCount, 5);

    const mirrorLines = (await readFile(mirrorPath, "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(mirrorLines.length, 4);

    // Verify exportLog formats
    const jsonlOut = await logger.exportLog(join(tempDir, "out.jsonl"), mutatingOk, "jsonl");
    const jsonlLines = (await readFile(jsonlOut, "utf-8")).trim().split("\n");
    assert.equal(jsonlLines.length, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
