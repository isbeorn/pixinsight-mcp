import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_LOG_MAX_AGE_DAYS,
  DEFAULT_LOG_MAX_FILES,
  DEFAULT_PREVIEW_MAX_AGE_DAYS,
  DEFAULT_PREVIEW_MAX_FILES,
  MS_PER_DAY,
  pruneBridgeStorage,
  pruneDirectory,
  resolveRetentionConfig,
} from "../build/bridge/retention.js";

async function writeAgedFile(filePath, ageMs, nowMs, content = "x") {
  await writeFile(filePath, content, "utf-8");
  const timestamp = new Date(nowMs - ageMs);
  await utimes(filePath, timestamp, timestamp);
}

test("resolveRetentionConfig uses defaults, accepts 0 to disable, and ignores invalid values", () => {
  const defaults = resolveRetentionConfig({});
  assert.deepEqual(defaults, {
    previewMaxAgeDays: DEFAULT_PREVIEW_MAX_AGE_DAYS,
    previewMaxFiles: DEFAULT_PREVIEW_MAX_FILES,
    logMaxAgeDays: DEFAULT_LOG_MAX_AGE_DAYS,
    logMaxFiles: DEFAULT_LOG_MAX_FILES,
  });

  const disabled = resolveRetentionConfig({
    PIXINSIGHT_PREVIEW_MAX_AGE_DAYS: "0",
    PIXINSIGHT_PREVIEW_MAX_FILES: "0",
    PIXINSIGHT_LOG_MAX_AGE_DAYS: " 0 ",
    PIXINSIGHT_LOG_MAX_FILES: "0",
  });
  assert.deepEqual(disabled, {
    previewMaxAgeDays: 0,
    previewMaxFiles: 0,
    logMaxAgeDays: 0,
    logMaxFiles: 0,
  });

  const custom = resolveRetentionConfig({
    PIXINSIGHT_PREVIEW_MAX_AGE_DAYS: "14",
    PIXINSIGHT_PREVIEW_MAX_FILES: "50",
    PIXINSIGHT_LOG_MAX_AGE_DAYS: "90",
    PIXINSIGHT_LOG_MAX_FILES: "25",
  });
  assert.deepEqual(custom, {
    previewMaxAgeDays: 14,
    previewMaxFiles: 50,
    logMaxAgeDays: 90,
    logMaxFiles: 25,
  });

  const invalid = resolveRetentionConfig({
    PIXINSIGHT_PREVIEW_MAX_AGE_DAYS: "-5",
    PIXINSIGHT_PREVIEW_MAX_FILES: "12.5",
    PIXINSIGHT_LOG_MAX_AGE_DAYS: "30d",
    PIXINSIGHT_LOG_MAX_FILES: "   ",
  });
  assert.deepEqual(invalid, {
    previewMaxAgeDays: DEFAULT_PREVIEW_MAX_AGE_DAYS,
    previewMaxFiles: DEFAULT_PREVIEW_MAX_FILES,
    logMaxAgeDays: DEFAULT_LOG_MAX_AGE_DAYS,
    logMaxFiles: DEFAULT_LOG_MAX_FILES,
  });
});

test("pruneDirectory returns zeros when directory does not exist", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-retention-missing-"));

  try {
    const result = await pruneDirectory(join(tempDir, "nonexistent"), {
      extensions: [".jpg"],
      maxAgeMs: MS_PER_DAY,
      maxFiles: 10,
    });
    assert.deepEqual(result, { deleted: 0, remaining: 0 });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("pruneDirectory deletes files older than maxAgeMs and keeps recent files", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-retention-age-"));
  const nowMs = Date.now();

  try {
    await writeAgedFile(join(tempDir, "old.jpg"), 10 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(tempDir, "old-upper.PNG"), 8 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(tempDir, "recent.jpeg"), 2 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(tempDir, "fresh.jpg"), 1000, nowMs);

    const result = await pruneDirectory(tempDir, {
      extensions: [".jpg", ".jpeg", ".png"],
      maxAgeMs: 7 * MS_PER_DAY,
      maxFiles: 0,
      nowMs,
    });

    assert.deepEqual(result, { deleted: 2, remaining: 2 });
    const files = (await readdir(tempDir)).sort();
    assert.deepEqual(files, ["fresh.jpg", "recent.jpeg"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("pruneDirectory deletes oldest matching files beyond maxFiles", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-retention-count-"));
  const nowMs = Date.now();

  try {
    await writeAgedFile(join(tempDir, "p1.jpg"), 5 * 60_000, nowMs);
    await writeAgedFile(join(tempDir, "p2.jpg"), 4 * 60_000, nowMs);
    await writeAgedFile(join(tempDir, "p3.jpg"), 3 * 60_000, nowMs);
    await writeAgedFile(join(tempDir, "p4.jpg"), 2 * 60_000, nowMs);
    await writeAgedFile(join(tempDir, "p5.jpg"), 1 * 60_000, nowMs);

    const result = await pruneDirectory(tempDir, {
      extensions: [".jpg"],
      maxAgeMs: 0,
      maxFiles: 2,
      nowMs,
    });

    assert.deepEqual(result, { deleted: 3, remaining: 2 });
    const files = (await readdir(tempDir)).sort();
    assert.deepEqual(files, ["p4.jpg", "p5.jpg"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("pruneDirectory ignores unrelated extensions", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-retention-ext-"));
  const nowMs = Date.now();

  try {
    await writeAgedFile(join(tempDir, "old.jpg"), 30 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(tempDir, "notes.txt"), 30 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(tempDir, "state.json"), 30 * MS_PER_DAY, nowMs);

    const result = await pruneDirectory(tempDir, {
      extensions: [".jpg", ".jpeg", ".png"],
      maxAgeMs: 7 * MS_PER_DAY,
      maxFiles: 1,
      nowMs,
    });

    assert.deepEqual(result, { deleted: 1, remaining: 0 });
    const files = (await readdir(tempDir)).sort();
    assert.deepEqual(files, ["notes.txt", "state.json"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("pruneBridgeStorage protects activeSessionLogPath and latest-session.json", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-retention-bridge-"));
  const previewsDir = join(tempDir, "previews");
  const logsDir = join(tempDir, "logs");
  const nowMs = Date.now();

  try {
    await mkdir(previewsDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });

    const activeLogPath = join(logsDir, "session-active.jsonl");
    await writeAgedFile(activeLogPath, 60 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(logsDir, "latest-session.json"), 60 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(logsDir, "session-old-1.jsonl"), 60 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(logsDir, "session-old-2.jsonl"), 2 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(logsDir, "session-recent.jsonl"), 1 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(logsDir, "README.txt"), 60 * MS_PER_DAY, nowMs);

    await writeAgedFile(join(previewsDir, "old.png"), 10 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(previewsDir, "recent.jpg"), 1 * MS_PER_DAY, nowMs);
    await writeAgedFile(join(previewsDir, "keep.txt"), 10 * MS_PER_DAY, nowMs);

    const result = await pruneBridgeStorage({
      previewsDir,
      logsDir,
      activeSessionLogPath: activeLogPath,
      config: {
        previewMaxAgeDays: 7,
        previewMaxFiles: 10,
        logMaxAgeDays: 30,
        logMaxFiles: 1,
      },
    });

    assert.deepEqual(result, {
      previews: { deleted: 1, remaining: 1 },
      logs: { deleted: 2, remaining: 1 },
    });

    const remainingPreviews = (await readdir(previewsDir)).sort();
    assert.deepEqual(remainingPreviews, ["keep.txt", "recent.jpg"]);

    const remainingLogs = (await readdir(logsDir)).sort();
    assert.deepEqual(remainingLogs, [
      "README.txt",
      "latest-session.json",
      "session-active.jsonl",
      "session-recent.jsonl",
    ]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
