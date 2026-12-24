import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  assertPathAllowed,
  isPathInsideDir,
  isRunScriptDisabled,
  parseAllowedDirs,
} from "../build/bridge/security.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

test("isRunScriptDisabled accepts 1 and true case-insensitively and ignores other values", () => {
  assert.equal(isRunScriptDisabled({}), false);
  assert.equal(isRunScriptDisabled({ PIXINSIGHT_DISABLE_RUN_SCRIPT: "" }), false);
  assert.equal(isRunScriptDisabled({ PIXINSIGHT_DISABLE_RUN_SCRIPT: "0" }), false);
  assert.equal(isRunScriptDisabled({ PIXINSIGHT_DISABLE_RUN_SCRIPT: "false" }), false);
  assert.equal(isRunScriptDisabled({ PIXINSIGHT_DISABLE_RUN_SCRIPT: "yes" }), false);
  assert.equal(isRunScriptDisabled({ PIXINSIGHT_DISABLE_RUN_SCRIPT: "1" }), true);
  assert.equal(isRunScriptDisabled({ PIXINSIGHT_DISABLE_RUN_SCRIPT: " 1 " }), true);
  assert.equal(isRunScriptDisabled({ PIXINSIGHT_DISABLE_RUN_SCRIPT: "true" }), true);
  assert.equal(isRunScriptDisabled({ PIXINSIGHT_DISABLE_RUN_SCRIPT: "TRUE" }), true);
  assert.equal(isRunScriptDisabled({ PIXINSIGHT_DISABLE_RUN_SCRIPT: "  True  " }), true);
});

test("parseAllowedDirs splits by platform delimiter, trims empties, expands home, and resolves", () => {
  assert.deepEqual(parseAllowedDirs({}), []);
  assert.deepEqual(parseAllowedDirs({ PIXINSIGHT_ALLOWED_DIRS: "" }), []);
  assert.deepEqual(parseAllowedDirs({ PIXINSIGHT_ALLOWED_DIRS: `  ${delimiter}  ` }), []);

  const firstDir = join(tmpdir(), "pi-allow-a");
  const relativeDir = "relative-output";
  const raw = ` ${firstDir} ${delimiter}${delimiter} ~/astro-data ${delimiter} ${relativeDir} `;
  const parsed = parseAllowedDirs({ PIXINSIGHT_ALLOWED_DIRS: raw });

  assert.deepEqual(parsed, [
    resolve(firstDir),
    resolve(join(homedir(), "astro-data")),
    resolve(relativeDir),
  ]);
});

test("isPathInsideDir allows exact root and nested subdirs while blocking traversal and sibling prefixes", () => {
  assert.equal(isPathInsideDir("/allowed", "/allowed", "linux"), true);
  assert.equal(isPathInsideDir("/allowed/", "/allowed", "linux"), true);
  assert.equal(isPathInsideDir("/allowed/sub/file.xisf", "/allowed", "linux"), true);
  assert.equal(isPathInsideDir("/allowed/../outside/file.xisf", "/allowed", "linux"), false);
  assert.equal(isPathInsideDir("/allowed/sub/../../outside", "/allowed", "linux"), false);
  assert.equal(isPathInsideDir("/allowed-other/file.xisf", "/allowed", "linux"), false);
  assert.equal(isPathInsideDir("/allowed", "/allowed/sub", "linux"), false);

  assert.equal(isPathInsideDir("C:\\Allowed\\Sub\\img.fits", "c:\\allowed", "win32"), true);
  assert.equal(isPathInsideDir("C:\\ALLOWED", "c:\\allowed\\", "win32"), true);
  assert.equal(
    isPathInsideDir("C:\\Allowed\\..\\Outside\\img.fits", "C:\\Allowed", "win32"),
    false
  );
  assert.equal(
    isPathInsideDir("C:\\Allowed-Other\\img.fits", "C:\\Allowed", "win32"),
    false
  );
  assert.equal(isPathInsideDir("D:\\Allowed\\img.fits", "C:\\Allowed", "win32"), false);
});

test("assertPathAllowed is unrestricted when unset and honors extraAllowedDirs when set", () => {
  const unrestricted = assertPathAllowed("~/anywhere/output.xisf", { env: {} });
  assert.equal(unrestricted.ok, true);
  if (unrestricted.ok) {
    assert.equal(unrestricted.resolvedPath, resolve(join(homedir(), "anywhere", "output.xisf")));
  }

  const allowedRoot = resolve(join(tmpdir(), "pi-sec-allowed"));
  const extraRoot = resolve(join(tmpdir(), "pi-sec-extra"));
  const blockedPath = join(tmpdir(), "pi-sec-blocked", "out.xisf");
  const env = { PIXINSIGHT_ALLOWED_DIRS: allowedRoot };

  const inside = assertPathAllowed(join(allowedRoot, "M31", "out.xisf"), {
    env,
    label: "save_image",
  });
  assert.equal(inside.ok, true);

  const inExtra = assertPathAllowed(join(extraRoot, "preview.jpg"), {
    env,
    extraAllowedDirs: [extraRoot],
    label: "export_preview outputPath",
  });
  assert.equal(inExtra.ok, true);

  const traversal = assertPathAllowed(join(allowedRoot, "..", "pi-sec-blocked", "out.xisf"), {
    env,
    label: "save_image",
  });
  assert.equal(traversal.ok, false);
  if (!traversal.ok) {
    assert.ok(traversal.error.includes("save_image path"));
    assert.ok(traversal.error.includes("PIXINSIGHT_ALLOWED_DIRS"));
  }

  const outside = assertPathAllowed(blockedPath, {
    env,
    label: "save_image",
  });
  assert.equal(outside.ok, false);
  if (!outside.ok) {
    assert.equal(outside.error, `save_image path '${blockedPath}' is outside PIXINSIGHT_ALLOWED_DIRS.`);
  }
});

test("MCP stdio server enforces PIXINSIGHT_DISABLE_RUN_SCRIPT and PIXINSIGHT_ALLOWED_DIRS", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-mcp-sec-e2e-"));
  const allowedDir = join(tempDir, "allowed");
  const disallowedDir = join(tempDir, "disallowed");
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
      PIXINSIGHT_DISABLE_RUN_SCRIPT: "true",
      PIXINSIGHT_ALLOWED_DIRS: allowedDir,
    },
  });

  const client = new Client(
    { name: "pixinsight-mcp-security-test-client", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);

    const scriptRes = await client.callTool({
      name: "run_script",
      arguments: { code: "return 'should not run';" },
    });
    assert.equal(scriptRes.isError, true);
    assert.ok((scriptRes.content?.[0]?.text ?? "").includes("PIXINSIGHT_DISABLE_RUN_SCRIPT"));

    const blockedMirrorPath = join(disallowedDir, "run.jsonl");
    const blockedLogRes = await client.callTool({
      name: "start_log_run",
      arguments: { label: "blocked_run", mirrorPath: blockedMirrorPath },
    });
    assert.equal(blockedLogRes.isError, true);
    assert.ok((blockedLogRes.content?.[0]?.text ?? "").includes("PIXINSIGHT_ALLOWED_DIRS"));

    const allowedMirrorPath = join(allowedDir, "run.jsonl");
    const allowedLogRes = await client.callTool({
      name: "start_log_run",
      arguments: { label: "allowed_run", mirrorPath: allowedMirrorPath },
    });
    assert.notEqual(allowedLogRes.isError, true);
    const runInfo = JSON.parse(allowedLogRes.content?.[0]?.text ?? "{}");
    assert.equal(runInfo.mirrorPath, allowedMirrorPath);

    const bridgeLogMirrorPath = join(bridgeDir, "logs", "custom.jsonl");
    const bridgeLogRes = await client.callTool({
      name: "start_log_run",
      arguments: { label: "bridge_logs_run", mirrorPath: bridgeLogMirrorPath },
    });
    assert.notEqual(bridgeLogRes.isError, true);

    const blockedSaveRes = await client.callTool({
      name: "save_image",
      arguments: {
        viewId: "M31",
        filePath: join(disallowedDir, "M31.xisf"),
      },
    });
    assert.equal(blockedSaveRes.isError, true);
    assert.ok((blockedSaveRes.content?.[0]?.text ?? "").includes("PIXINSIGHT_ALLOWED_DIRS"));

    const blockedExportRes = await client.callTool({
      name: "get_session_log",
      arguments: {
        scope: "current_run",
        format: "json",
        exportPath: join(disallowedDir, "export.json"),
      },
    });
    assert.equal(blockedExportRes.isError, true);
    assert.ok((blockedExportRes.content?.[0]?.text ?? "").includes("PIXINSIGHT_ALLOWED_DIRS"));

    const blockedPreviewRes = await client.callTool({
      name: "export_preview",
      arguments: {
        viewId: "M31",
        outputPath: join(disallowedDir, "preview.jpg"),
      },
    });
    assert.equal(blockedPreviewRes.isError, true);
    assert.ok((blockedPreviewRes.content?.[0]?.text ?? "").includes("PIXINSIGHT_ALLOWED_DIRS"));
  } finally {
    await client.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
