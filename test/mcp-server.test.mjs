import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

test("MCP stdio server lists expected tools, prompts, and runs dry-run batch planner", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-mcp-e2e-"));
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
    { name: "pixinsight-mcp-test-client", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);

    const { tools } = await client.listTools();
    const names = new Set(tools.map((t) => t.name));

    const expectedTools = [
      "ping_pixinsight",
      "get_capabilities",
      "describe_process",
      "list_open_images",
      "open_image",
      "save_image",
      "clone_image",
      "restore_clone",
      "close_image",
      "purge_undo",
      "run_script",
      "start_log_run",
      "get_session_log",
      "get_image_statistics",
      "export_preview",
      "check_bayer_pattern",
      "inspect_fits_headers",
      "scan_raw_dataset",
      "integrate_calibration_master",
      "calibrate_frames",
      "cosmetic_correction",
      "debayer_frames",
      "measure_subframes",
      "local_normalize",
      "align_and_integrate",
      "align_masters",
      "drizzle_integrate",
      "remove_gradient",
      "plate_solve",
      "flux_calibrate",
      "color_calibrate",
      "run_bxt",
      "run_nxt",
      "resample_image",
      "crop_image",
      "linear_fit",
      "color_saturation",
      "stretch_image",
      "apply_curves",
      "remove_green_cast",
      "combine_channels",
      "enhance_detail",
      "run_pixelmath",
      "create_mask",
      "set_mask",
      "extract_stars",
      "blend_stars",
      "clean_star_color",
      "scan_mosaic_dataset",
      "analyze_mosaic_composition",
      "stitch_mosaic",
      "plan_batch_pipeline",
      "run_batch_pipeline",
      "get_batch_status",
    ];

    for (const toolName of expectedTools) {
      assert.ok(names.has(toolName), `Expected tool '${toolName}' to be registered`);
    }

    const { prompts } = await client.listPrompts();
    const promptNames = new Set(prompts.map((p) => p.name));
    assert.ok(promptNames.has("pixinsight_assist"));
    assert.ok(promptNames.has("pixinsight_batch"));

    // Run plan_batch_pipeline offline dry run
    const planRes = await client.callTool({
      name: "plan_batch_pipeline",
      arguments: {
        targetName: "M31",
        workflow: "OSC",
        outputDir: join(tempDir, "out"),
        stopAfter: "linear",
        starMode: "auto",
      },
    });
    const text = planRes.content?.[0]?.text ?? "";
    const parsed = JSON.parse(text);
    assert.equal(parsed.targetName, "M31");
    assert.equal(parsed.workflow, "OSC");
    assert.equal(parsed.resolvedStarWorkflow, "starmask");
    assert.ok(Array.isArray(parsed.warnings));
    assert.deepEqual(planRes.structuredContent, parsed);

    // Verify invocation logging via start_log_run and get_session_log
    const mirrorPath = join(tempDir, "out", "M101.invocations.jsonl");
    const runStartRes = await client.callTool({
      name: "start_log_run",
      arguments: {
        label: "M101_Broadband",
        mirrorPath,
      },
    });
    const runInfo = JSON.parse(runStartRes.content?.[0]?.text ?? "{}");
    assert.equal(runInfo.runLabel, "M101_Broadband");
    assert.equal(runInfo.mirrorPath, mirrorPath);

    await client.callTool({
      name: "plan_batch_pipeline",
      arguments: {
        targetName: "M101",
        workflow: "LRGB",
        outputDir: join(tempDir, "out-m101"),
        stopAfter: "stretched",
        starMode: "auto",
      },
    });

    const currentLogRes = await client.callTool({
      name: "get_session_log",
      arguments: {
        scope: "current_run",
        format: "json",
      },
    });
    const currentLog = JSON.parse(currentLogRes.content?.[0]?.text ?? "{}");
    assert.equal(currentLog.run.runLabel, "M101_Broadband");
    assert.equal(currentLog.entries.length, 2);
    assert.equal(currentLog.entries[0].tool, "start_log_run");
    assert.equal(currentLog.entries[1].tool, "plan_batch_pipeline");
    assert.equal(currentLog.entries[1].args.targetName, "M101");
    assert.equal(currentLog.entries[1].args.workflow, "LRGB");
    assert.equal(currentLog.entries[1].status, "ok");
    assert.deepEqual(currentLogRes.structuredContent, currentLog);

    // Verify JSONL persisted to both session log and mirrored run file
    const sessionLines = (await readFile(currentLog.run.sessionLogPath, "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(sessionLines.length, 3);
    assert.equal(sessionLines[0].args.targetName, "M31");

    const mirrorLines = (await readFile(mirrorPath, "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(mirrorLines.length, 2);
    assert.equal(mirrorLines[1].args.targetName, "M101");

    // Export Markdown draft covering the entire session
    const mdExportPath = join(tempDir, "out", "session-draft.md");
    const mdRes = await client.callTool({
      name: "get_session_log",
      arguments: {
        scope: "all_session",
        format: "markdown",
        exportPath: mdExportPath,
      },
    });
    const mdText = mdRes.content?.[0]?.text ?? "";
    assert.ok(mdText.includes("Exported Markdown log to"));
    assert.ok(mdText.includes("`plan_batch_pipeline`"));
    const exportedMd = await readFile(mdExportPath, "utf-8");
    assert.ok(exportedMd.includes('"targetName": "M31"'));
    assert.ok(exportedMd.includes('"targetName": "M101"'));
  } finally {
    await client.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
