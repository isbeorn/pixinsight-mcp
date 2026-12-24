import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

test("MCP stdio server exposes ToolAnnotations for every registered tool", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-mcp-annotations-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(repoRoot, "build", "index.js")],
    env: {
      ...process.env,
      PIXINSIGHT_BRIDGE_MODE: "watcher",
      PIXINSIGHT_BRIDGE_DIR: join(tempDir, "bridge"),
      PIXINSIGHT_PREVIEWS_DIR: join(tempDir, "previews"),
    },
  });

  const client = new Client(
    { name: "pixinsight-mcp-annotations-test", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);

    const { TOOL_ANNOTATIONS } = await import("../build/tools/annotations.js");
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    assert.equal(tools.length, 54, "Expected all 54 tools to be registered");

    for (const tool of tools) {
      assert.ok(tool.annotations, `Tool '${tool.name}' is missing annotations`);
      assert.ok(
        Object.prototype.hasOwnProperty.call(TOOL_ANNOTATIONS, tool.name),
        `Tool '${tool.name}' is missing from TOOL_ANNOTATIONS`
      );
      assert.equal(
        typeof tool.annotations.title,
        "string",
        `Tool '${tool.name}' should have a string title annotation`
      );
      assert.ok(
        tool.annotations.title.length > 0,
        `Tool '${tool.name}' should have a non-empty title annotation`
      );
      assert.deepEqual(
        tool.annotations,
        TOOL_ANNOTATIONS[tool.name],
        `Tool '${tool.name}' annotations mismatch TOOL_ANNOTATIONS`
      );
    }

    for (const key of Object.keys(TOOL_ANNOTATIONS)) {
      assert.ok(byName.has(key), `Stale TOOL_ANNOTATIONS key '${key}' is not registered`);
    }

    // Spot-check read-only and idempotent
    for (const name of ["ping_pixinsight", "get_capabilities", "plan_batch_pipeline", "get_session_log"]) {
      const annotations = byName.get(name)?.annotations;
      assert.equal(annotations?.readOnlyHint, true, `${name} readOnlyHint`);
      assert.equal(annotations?.destructiveHint, false, `${name} destructiveHint`);
      assert.equal(annotations?.idempotentHint, true, `${name} idempotentHint`);
      assert.equal(annotations?.openWorldHint, false, `${name} openWorldHint`);
    }

    // Spot-check read-only non-idempotent
    const exportPreview = byName.get("export_preview")?.annotations;
    assert.equal(exportPreview?.readOnlyHint, true);
    assert.equal(exportPreview?.destructiveHint, false);
    assert.equal(exportPreview?.idempotentHint, false);
    assert.equal(exportPreview?.openWorldHint, false);

    // Spot-check read-only open-world
    const analyzeMosaic = byName.get("analyze_mosaic_composition")?.annotations;
    assert.equal(analyzeMosaic?.readOnlyHint, true);
    assert.equal(analyzeMosaic?.destructiveHint, false);
    assert.equal(analyzeMosaic?.idempotentHint, true);
    assert.equal(analyzeMosaic?.openWorldHint, true);

    // Spot-check open-world mutating
    for (const name of ["plate_solve", "flux_calibrate", "color_calibrate"]) {
      const annotations = byName.get(name)?.annotations;
      assert.equal(annotations?.readOnlyHint, false, `${name} readOnlyHint`);
      assert.equal(annotations?.destructiveHint, false, `${name} destructiveHint`);
      assert.equal(annotations?.idempotentHint, false, `${name} idempotentHint`);
      assert.equal(annotations?.openWorldHint, true, `${name} openWorldHint`);
    }

    // Spot-check destructive mutating
    for (const name of ["close_image", "purge_undo", "restore_clone", "save_image", "run_script", "run_pixelmath"]) {
      const annotations = byName.get(name)?.annotations;
      assert.equal(annotations?.readOnlyHint, false, `${name} readOnlyHint`);
      assert.equal(annotations?.destructiveHint, true, `${name} destructiveHint`);
      assert.equal(annotations?.idempotentHint, false, `${name} idempotentHint`);
      assert.equal(annotations?.openWorldHint, false, `${name} openWorldHint`);
    }

    // Spot-check non-destructive local mutating
    for (const name of ["open_image", "clone_image", "stretch_image", "run_batch_pipeline", "start_log_run"]) {
      const annotations = byName.get(name)?.annotations;
      assert.equal(annotations?.readOnlyHint, false, `${name} readOnlyHint`);
      assert.equal(annotations?.destructiveHint, false, `${name} destructiveHint`);
      assert.equal(annotations?.idempotentHint, false, `${name} idempotentHint`);
      assert.equal(annotations?.openWorldHint, false, `${name} openWorldHint`);
    }
  } finally {
    await client.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
