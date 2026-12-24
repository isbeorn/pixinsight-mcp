import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultPixInsightPath,
  escapePjsrString,
  normalizeWinPathsInCode,
  toPjsrPath,
} from "../build/bridge/platform.js";
import { jsPath, jsStr, pjsrCapabilitiesSnippet } from "../build/pjsr-helpers/builders.js";

test("toPjsrPath converts Windows backslashes to forward slashes", () => {
  assert.equal(
    toPjsrPath("D:\\Astro\\M31\\Lights\\frame_001.fits"),
    "D:/Astro/M31/Lights/frame_001.fits"
  );
});

test("escapePjsrString escapes quotes, backslashes, and newlines", () => {
  assert.equal(escapePjsrString("O'Brien\\n1\n2"), "O\\'Brien\\\\n1\\n2");
});

test("normalizeWinPathsInCode rewrites Windows drive paths inside PJSR code", () => {
  const input = `var p = 'D:\\Astro\\NewTarget\\test_01.xisf'; var q = "C:\\\\Data\\\\flat.fit";`;
  const normalized = normalizeWinPathsInCode(input);
  assert.equal(
    normalized,
    `var p = 'D:/Astro/NewTarget/test_01.xisf'; var q = "C:/Data/flat.fit";`
  );
});

test("normalizeWinPathsInCode leaves Unix paths untouched", () => {
  const input = `var p = '/Users/astro/M31/master.xisf';`;
  assert.equal(normalizeWinPathsInCode(input), input);
});

test("builders produce valid quoted literals and capability probes", () => {
  assert.equal(jsPath("D:\\Data\\M42.xisf"), "'D:/Data/M42.xisf'");
  assert.equal(jsStr("M42's core"), "'M42\\'s core'");
  const capCode = pjsrCapabilitiesSnippet();
  assert.ok(capCode.includes("BlurXTerminator"));
  assert.ok(capCode.includes("NoiseXTerminator"));
  assert.ok(capCode.includes("StarNet2"));
  assert.ok(capCode.includes("recommendedStarWorkflow"));
});

test("defaultPixInsightPath prefers PIXINSIGHT_BIN over PIXINSIGHT_EXE", () => {
  const originalBin = process.env.PIXINSIGHT_BIN;
  const originalExe = process.env.PIXINSIGHT_EXE;

  try {
    process.env.PIXINSIGHT_BIN = "  /custom/bin/PixInsight  ";
    process.env.PIXINSIGHT_EXE = "/custom/exe/PixInsight";

    assert.equal(defaultPixInsightPath(), "/custom/bin/PixInsight");
  } finally {
    if (originalBin === undefined) {
      delete process.env.PIXINSIGHT_BIN;
    } else {
      process.env.PIXINSIGHT_BIN = originalBin;
    }

    if (originalExe === undefined) {
      delete process.env.PIXINSIGHT_EXE;
    } else {
      process.env.PIXINSIGHT_EXE = originalExe;
    }
  }
});

test("defaultPixInsightPath falls back to PIXINSIGHT_EXE when PIXINSIGHT_BIN is unset or blank", () => {
  const originalBin = process.env.PIXINSIGHT_BIN;
  const originalExe = process.env.PIXINSIGHT_EXE;

  try {
    delete process.env.PIXINSIGHT_BIN;
    process.env.PIXINSIGHT_EXE = "  /custom/exe/PixInsight  ";

    assert.equal(defaultPixInsightPath(), "/custom/exe/PixInsight");

    process.env.PIXINSIGHT_BIN = "   ";

    assert.equal(defaultPixInsightPath(), "/custom/exe/PixInsight");
  } finally {
    if (originalBin === undefined) {
      delete process.env.PIXINSIGHT_BIN;
    } else {
      process.env.PIXINSIGHT_BIN = originalBin;
    }

    if (originalExe === undefined) {
      delete process.env.PIXINSIGHT_EXE;
    } else {
      process.env.PIXINSIGHT_EXE = originalExe;
    }
  }
});

test("defaultPixInsightPath returns OS default when neither env var is set", () => {
  const originalBin = process.env.PIXINSIGHT_BIN;
  const originalExe = process.env.PIXINSIGHT_EXE;

  try {
    delete process.env.PIXINSIGHT_BIN;
    delete process.env.PIXINSIGHT_EXE;

    const expectedDefault =
      process.platform === "win32"
        ? "C:/Program Files/PixInsight/bin/PixInsight.exe"
        : process.platform === "linux"
          ? "/opt/PixInsight/bin/PixInsight"
          : "/Applications/PixInsight/PixInsight.app/Contents/MacOS/PixInsight";

    assert.equal(defaultPixInsightPath(), expectedDefault);
  } finally {
    if (originalBin === undefined) {
      delete process.env.PIXINSIGHT_BIN;
    } else {
      process.env.PIXINSIGHT_BIN = originalBin;
    }

    if (originalExe === undefined) {
      delete process.env.PIXINSIGHT_EXE;
    } else {
      process.env.PIXINSIGHT_EXE = originalExe;
    }
  }
});
