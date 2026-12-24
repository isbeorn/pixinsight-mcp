import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  InvocationLogger,
  classifyTool,
  readInvocationLogFile,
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

test("InvocationLogger resumes runs from mirrorPath without duplicating lines and preserves mask tracking", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-invlog-resume-"));
  const logsDir = join(tempDir, "logs");
  const mirrorPath = join(tempDir, "target", "M31.invocations.jsonl");

  try {
    const firstLogger = new InvocationLogger(logsDir, { sessionId: "session-day1" });
    await firstLogger.startRun("M31_Day1", mirrorPath);

    await firstLogger.record({
      tool: "set_mask",
      startedAt: "2026-12-24T01:00:00.000Z",
      finishedAt: "2026-12-24T01:00:00.050Z",
      durationMs: 50,
      args: { targetViewId: "M31_L", action: "apply", maskViewId: "StarMask", inverted: true },
      status: "ok",
      resultSummary: "Applied inverted StarMask to M31_L",
    });

    await firstLogger.record({
      tool: "run_bxt",
      startedAt: "2026-12-24T01:01:00.000Z",
      finishedAt: "2026-12-24T01:01:05.000Z",
      durationMs: 5000,
      args: { viewId: "M31_L", correctOnly: true },
      status: "ok",
      resultSummary: "Ran BlurXTerminator",
    });

    const secondLogger = new InvocationLogger(logsDir, { sessionId: "session-day2" });
    const resumedInfo = await secondLogger.startRun("M31_Day2", mirrorPath, { resume: true });
    assert.equal(resumedInfo.resumedCount, 2);
    assert.equal(resumedInfo.entryCount, 2);
    assert.equal(resumedInfo.runEntryCount, 2);

    const newEntry = await secondLogger.record({
      tool: "apply_curves",
      startedAt: "2026-12-25T01:00:00.000Z",
      finishedAt: "2026-12-25T01:00:00.400Z",
      durationMs: 400,
      args: { viewId: "M31_L", channel: "luminance" },
      status: "ok",
      resultSummary: "Applied CurvesTransformation",
    });
    assert.equal(newEntry.seq, 3);

    const allEntries = await secondLogger.getEntries({ scope: "current_run" });
    assert.deepEqual(
      allEntries.map((entry) => entry.seq),
      [1, 2, 3]
    );
    assert.equal(allEntries[0].sessionId, "session-day1");
    assert.equal(allEntries[2].sessionId, "session-day2");
    assert.equal(allEntries[0].runId, resumedInfo.runId);
    assert.equal(allEntries[0].runLabel, "M31_Day2");

    const mirrorLines = (await readFile(mirrorPath, "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(mirrorLines.length, 3);
    assert.deepEqual(
      mirrorLines.map((line) => line.tool),
      ["set_mask", "run_bxt", "apply_curves"]
    );

    const day2Slice = await secondLogger.getEntries({ scope: "current_run", sinceSeq: 2 });
    const md = secondLogger.formatMarkdownDraft(day2Slice);
    assert.ok(md.includes("- **Active Mask (tracked):** StarMask (inverted)"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("readInvocationLogFile and getEntriesFromFile handle missing/malformed lines without affecting active session", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-invlog-file-"));
  const logsDir = join(tempDir, "logs");
  const historyPath = join(tempDir, "history.jsonl");
  const missingPath = join(tempDir, "does-not-exist.jsonl");

  try {
    assert.deepEqual(await readInvocationLogFile(missingPath), []);

    const validMaskEntry = {
      seq: 1,
      id: "hist-1",
      sessionId: "old-session",
      runId: "run-9",
      runLabel: "NGC7000",
      tool: "set_mask",
      category: "mutating",
      startedAt: "2026-12-20T01:00:00.000Z",
      finishedAt: "2026-12-20T01:00:00.050Z",
      durationMs: 50,
      args: { targetViewId: "NGC7000_H", action: "apply", maskViewId: "OldMask", inverted: false },
      status: "ok",
      resultSummary: "Applied OldMask",
    };
    const validStretchEntry = {
      seq: 2,
      id: "hist-2",
      sessionId: "old-session",
      runId: "run-9",
      runLabel: "NGC7000",
      tool: "stretch_image",
      category: "mutating",
      startedAt: "2026-12-20T01:01:00.000Z",
      finishedAt: "2026-12-20T01:01:00.500Z",
      durationMs: 500,
      args: { viewId: "NGC7000_H", method: "ghs" },
      status: "ok",
      resultSummary: "Stretched NGC7000_H",
    };

    const jsonlContent = [
      JSON.stringify(validMaskEntry),
      "{malformed json line",
      JSON.stringify({ tool: 123, startedAt: "2026-12-20T01:00:30.000Z", status: "ok", args: {} }),
      JSON.stringify({ tool: "bad_args", startedAt: "2026-12-20T01:00:40.000Z", status: "ok", args: [] }),
      JSON.stringify(validStretchEntry),
      "",
    ].join("\n");
    await writeFile(historyPath, jsonlContent, "utf-8");

    const logger = new InvocationLogger(logsDir, { sessionId: "active-session" });
    await logger.record({
      tool: "set_mask",
      startedAt: "2026-12-24T02:00:00.000Z",
      finishedAt: "2026-12-24T02:00:00.050Z",
      durationMs: 50,
      args: {
        targetViewId: "NGC7000_H",
        action: "apply",
        maskViewId: "ActiveSessionMask",
        inverted: false,
      },
      status: "ok",
      resultSummary: "Applied ActiveSessionMask",
    });

    const loadedAll = await logger.getEntriesFromFile(historyPath);
    assert.equal(loadedAll.length, 2);
    assert.deepEqual(
      loadedAll.map((entry) => entry.id),
      ["hist-1", "hist-2"]
    );
    assert.equal(logger.getRunInfo().entryCount, 1);

    const loadedSlice = await logger.getEntriesFromFile(historyPath, { sinceSeq: 1 });
    assert.equal(loadedSlice.length, 1);

    const mdWithEmptyPrior = logger.formatMarkdownDraft(loadedSlice, []);
    assert.ok(mdWithEmptyPrior.includes("- **Active Mask (tracked):** none"));
    assert.ok(!mdWithEmptyPrior.includes("ActiveSessionMask"));

    const mdWithFilePrior = logger.formatMarkdownDraft(loadedSlice, loadedAll);
    assert.ok(mdWithFilePrior.includes("- **Active Mask (tracked):** OldMask"));
    assert.ok(!mdWithFilePrior.includes("ActiveSessionMask"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
