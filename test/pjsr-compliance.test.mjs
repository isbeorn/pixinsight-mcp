import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BridgeClient } from '../build/bridge/client.js';
import {
  pjsrCopyAstrometry,
  pjsrRequireView,
  pjsrSafeOpenWindow,
  pjsrUndoNoSwapExpr,
} from '../build/pjsr-helpers/builders.js';
import {
  buildLrgbCombineCode,
  execBxt,
  execColorSaturation,
  execCrop,
  execGradientRemoval,
  execLinearFit,
  execNxt,
  execResample,
  execStretch,
} from '../build/tools/processing.js';
import { execCleanStarColor } from '../build/tools/masks-and-stars.js';
import {
  runAlignMasters,
  runDrizzleIntegrate,
  runLocalNormalize,
} from '../build/tools/preprocessing.js';
import { resolveSaveFormatHints } from '../build/tools/workspace.js';

function startCapturingWatcher(bridgeDir, capturedScripts) {
  const cmdDir = join(bridgeDir, 'commands');
  const resDir = join(bridgeDir, 'results');
  let stopped = false;

  const timer = setInterval(async () => {
    if (stopped) {
      return;
    }

    try {
      const files = await readdir(cmdDir);

      for (const file of files) {
        if (!file.endsWith('.json')) {
          continue;
        }

        const full = join(cmdDir, file);
        const cmd = JSON.parse(await readFile(full, 'utf-8'));

        if (cmd.parameters?.code) {
          capturedScripts.push(cmd.parameters.code);
        }

        const res = {
          id: cmd.id,
          timestamp: new Date().toISOString(),
          status: 'success',
          process: cmd.process,
          duration_ms: 2,
          outputs: { consoleOutput: 'OK' },
        };
        await writeFile(join(resDir, `${cmd.id}.json`), JSON.stringify(res), 'utf-8');
        await unlink(full).catch(() => {});
      }
    } catch {
      // Ignore concurrent cleanup.
    }
  }, 20);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

test('PJSR helpers enforce V8 null safety, File.exists guards, and UndoFlag enum', () => {
  const viewSnippet = pjsrRequireView('v', 'M31');
  assert.ok(viewSnippet.includes('!v || v.isNull'), 'Must guard against V8 null return from View.viewById');

  const openSnippet = pjsrSafeOpenWindow('w', "'D:/Astro/M31.xisf'", "'M31'");
  assert.ok(openSnippet.includes('File.exists('), 'Must check File.exists before ImageWindow.open under V8');

  const undoExpr = pjsrUndoNoSwapExpr();
  assert.ok(undoExpr.includes('UndoFlag.NoSwapFile'));
  assert.ok(!undoExpr.includes('UndoFlag_NoSwapFile'));

  const astroSnippet = pjsrCopyAstrometry('dst', 'src');
  assert.ok(astroSnippet.includes('regenerateAstrometricSolution'));
});

test('LRGB combine writes into a copy when outputViewId is set', () => {
  const weights = { lightnessWeight: 0.48, saturationWeight: 0.45 };

  const copyCode = buildLrgbCombineCode({
    lViewId: 'M33_L',
    rgbViewId: 'M33_RGB',
    outputViewId: 'M33_LRGB',
    ...weights,
  });
  assert.ok(copyCode.includes("ImageWindow.windowById('M33_LRGB')"), 'Must refuse an existing output ID');
  assert.ok(copyCode.includes('outW.mainView.image.assign(srcImg)'), 'Must copy RGB pixels into the output window');
  assert.ok(copyCode.includes('copyAstrometricSolution'), 'Must keep the plate solution on the output view');
  assert.ok(copyCode.includes('P.executeOn(targetV)'));
  assert.ok(copyCode.includes('targetV = outW.mainView'), 'LRGBCombination must run on the copy, not on rgbViewId');
  assert.ok(copyCode.includes('P.mL = 0.48'));
  assert.ok(copyCode.includes('P.mc = 0.45'));

  const inPlaceCode = buildLrgbCombineCode({ lViewId: 'M33_L', rgbViewId: 'M33_RGB', ...weights });
  assert.ok(!inPlaceCode.includes('new ImageWindow'), 'Without outputViewId the combine stays in place');

  const sameIdCode = buildLrgbCombineCode({
    lViewId: 'M33_L',
    rgbViewId: 'M33_RGB',
    outputViewId: 'M33_RGB',
    ...weights,
  });
  assert.ok(!sameIdCode.includes('new ImageWindow'), 'outputViewId equal to rgbViewId means in place');
});

test('execBxt and execGradientRemoval emit verified PI 1.9.5+ PJSR properties', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pi-pjsr-verify-'));
  const bridge = new BridgeClient({
    mode: 'watcher',
    bridgeDir: join(base, 'bridge'),
    previewsDir: join(base, 'previews'),
    pollIntervalMs: 20,
    defaultTimeoutMs: 5000,
  });
  await bridge.ensureDirectories();

  const scripts = [];
  const stop = startCapturingWatcher(join(base, 'bridge'), scripts);

  try {
    await execBxt(bridge, {
      viewId: 'M31_RGB',
      correctOnly: true,
      sharpenStars: 0.3,
      sharpenNonstellar: 0.5,
      adjustStarHalos: -0.1,
    });

    await execGradientRemoval(bridge, {
      viewId: 'M31_RGB',
      method: 'abe',
      polyDegree: 2,
      correction: 'subtract',
    });

    assert.equal(scripts.length, 2);

    const bxtCode = scripts[0];
    assert.ok(bxtCode.includes('P.correct_only = true'));
    assert.ok(bxtCode.includes('P.sharpen_stars = 0.3'));
    assert.ok(bxtCode.includes('P.sharpen_nonstellar = 0.5'));
    assert.ok(bxtCode.includes('P.auto_nonstellar_psf = true'));
    assert.ok(!bxtCode.includes('correctOnly'), 'Must match verified PI 1.9.6 snake_case BXT properties');

    const abeCode = scripts[1];
    assert.ok(abeCode.includes('P.targetCorrection = 1'), 'ABE must use numeric targetCorrection=1 for PI 1.9.x compatibility');
    assert.ok(abeCode.includes('P.replaceTarget = true'));
  } finally {
    stop();
    await rm(base, { recursive: true, force: true });
  }
});

test('narrowband upgrade tools emit verified PI 1.9.6 PJSR properties', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pi-pjsr-nb-'));
  const bridge = new BridgeClient({
    mode: 'watcher',
    bridgeDir: join(base, 'bridge'),
    previewsDir: join(base, 'previews'),
    pollIntervalMs: 20,
    defaultTimeoutMs: 5000,
  });
  await bridge.ensureDirectories();

  const scripts = [];
  const stop = startCapturingWatcher(join(base, 'bridge'), scripts);

  try {
    await execResample(bridge, {
      viewId: 'Ha_2x',
      method: 'integer_downsample',
      factor: 2,
      downsamplingMode: 'Average',
    });

    await execCrop(bridge, {
      viewIds: ['Ha_2x', 'OIII_2x'],
      marginPx: 32,
    });

    await execLinearFit(bridge, {
      referenceViewId: 'Ha_1x',
      targetViewId: 'OIII_1x',
    });

    await execColorSaturation(bridge, {
      viewId: 'Helix_SHO',
      points: [
        [0, 0],
        [0.55, 0.35],
        [1, 0],
      ],
    });

    await execNxt(bridge, {
      viewId: 'Helix_SHO',
      enableColorSeparation: true,
      enableFrequencySeparation: true,
      denoiseColorHighFreq: 0.9,
      denoiseColorLowFreq: 0.85,
      denoiseIntensityHighFreq: 0.55,
      denoiseIntensityLowFreq: 0.25,
      frequencyScale: 5.0,
    });

    await execCleanStarColor(bridge, {
      viewId: 'Helix_stars',
      scnrAmount: 0.85,
    });

    await execGradientRemoval(bridge, {
      viewId: 'Helix_SHO',
      method: 'dbe',
      dbeSmoothing: 0.85,
      dbeSampleRadius: 60,
    });

    const dummyReg = join(base, 'frame1_r.xisf');
    const dummyXdrz = join(base, 'frame1_r.xdrz');
    await writeFile(dummyReg, 'xisf', 'utf-8');
    await writeFile(dummyXdrz, 'xdrz', 'utf-8');

    await runLocalNormalize(bridge, {
      referenceFile: dummyReg,
      inputFiles: [dummyReg],
      outputDir: join(base, 'ln'),
      scale: 1024,
    });

    await runDrizzleIntegrate(bridge, {
      drizzleFiles: [dummyXdrz],
      masterOutputPath: join(base, 'master_drizzle2x.xisf'),
      scale: 2.0,
      dropShrink: 0.9,
    });

    await runAlignMasters(bridge, {
      referenceFile: dummyReg,
      targetFiles: [dummyReg],
      outputDir: join(base, 'aligned_masters'),
      distortionCorrection: true,
    });

    assert.equal(scripts.length, 10);
    assert.ok(scripts[0].includes('new IntegerResample'));
    assert.ok(scripts[0].includes('P.zoomFactor = -2'));
    assert.ok(scripts[0].includes('IntegerResample.Average'));

    assert.ok(scripts[1].includes('new Crop'));
    assert.ok(scripts[1].includes('P.leftMargin = -32'));
    assert.ok(scripts[1].includes('Crop.AbsolutePixels'));

    assert.ok(scripts[2].includes('new LinearFit'));
    assert.ok(scripts[2].includes('P.referenceViewId = refV.id'));

    assert.ok(scripts[3].includes('new ColorSaturation'));
    assert.ok(scripts[3].includes('ColorSaturation.AkimaSubsplines'));

    assert.ok(scripts[4].includes('P.enable_color_separation = true'));
    assert.ok(scripts[4].includes('P.enable_frequency_separation = true'));
    assert.ok(scripts[4].includes('P.denoise_intensity_low_freq = 0.25'));
    assert.ok(scripts[4].includes('P.denoise_color_low_freq = 0.85'));

    assert.ok(scripts[5].includes('new Invert'));
    assert.ok(scripts[5].includes('SCNR.Green'));
    assert.ok(scripts[5].includes('v.window.maskEnabled = false'));

    assert.ok(scripts[6].includes('new DynamicBackgroundExtraction'));
    assert.ok(scripts[6].includes('P.targetCorrection = 1'));
    assert.ok(scripts[6].includes('P.smoothing = 0.85'));

    assert.ok(scripts[7].includes('new LocalNormalization'));
    assert.ok(scripts[7].includes('P.generateNormalizationData = true'));

    assert.ok(scripts[8].includes('new DrizzleIntegration'));
    assert.ok(scripts[8].includes('P.scale = 2'));
    assert.ok(scripts[8].includes('P.dropShrink = 0.9'));

    assert.ok(scripts[9].includes('new StarAlignment'));
    assert.ok(scripts[9].includes('P.distortionCorrection = true'));
    assert.ok(scripts[9].includes('P.referenceIsFile = true'));
  } finally {
    stop();
    await rm(base, { recursive: true, force: true });
  }
});

test('MARS MGC and ArcsinhStretch emit verified PI 1.9.6 PJSR properties', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pi-pjsr-mars-'));
  const bridge = new BridgeClient({
    mode: 'watcher',
    bridgeDir: join(base, 'bridge'),
    previewsDir: join(base, 'previews'),
    pollIntervalMs: 20,
    defaultTimeoutMs: 5000,
  });
  await bridge.ensureDirectories();

  const scripts = [];
  const stop = startCapturingWatcher(join(base, 'bridge'), scripts);

  try {
    await execGradientRemoval(bridge, {
      viewId: 'M101_RGB',
      method: 'mgc',
      marsDatabaseFiles: ['D:\\Astro\\MARS-DR2-1.0.3-s08.xmars'],
      scale: 384,
      mgcEdgeCorrection: true,
    });

    await execStretch(bridge, {
      viewId: 'M101_RGB',
      method: 'arcsinh',
      arcsinhFactor: 6,
      shadowsClipping: 0.0002,
    });

    assert.equal(scripts.length, 2);

    const mgcCode = scripts[0];
    assert.ok(mgcCode.includes('new MultiscaleGradientCorrection'));
    assert.ok(mgcCode.includes('P.useMARSDatabase = true'));
    assert.ok(mgcCode.includes("P.marsDatabaseFiles = [[true, 'D:/Astro/MARS-DR2-1.0.3-s08.xmars']]"));
    assert.ok(mgcCode.includes('P.gradientScale = 384'));
    assert.ok(mgcCode.includes('P.edgeCorrection = true'));
    assert.ok(mgcCode.includes('P.isValid === false'));

    const arcsinhCode = scripts[1];
    assert.ok(arcsinhCode.includes('new ArcsinhStretch'));
    assert.ok(arcsinhCode.includes('P.stretch = 6'));
    assert.ok(arcsinhCode.includes('P.blackPoint = 0.0002'));
    assert.ok(arcsinhCode.includes('P.protectHighlights = true'));
    assert.ok(!arcsinhCode.includes('stretchFactor'), 'PI 1.9.6 ArcsinhStretch uses P.stretch');
  } finally {
    stop();
    await rm(base, { recursive: true, force: true });
  }
});

test('resolveSaveFormatHints applies lossless zstd+sh compression to XISF by default and skips PNG/JPG', () => {
  assert.equal(resolveSaveFormatHints('D:/Astro/Final.xisf'), 'compression-codec zstd+sh');
  assert.equal(resolveSaveFormatHints('D:/Astro/Final.XISF', 'lz4+sh'), 'compression-codec lz4+sh');
  assert.equal(resolveSaveFormatHints('D:/Astro/Final.xisf', 'none'), '');
  assert.equal(resolveSaveFormatHints('D:/Astro/Final.png'), '');
  assert.equal(resolveSaveFormatHints('D:/Astro/Final.jpg'), '');
  assert.equal(
    resolveSaveFormatHints('D:/Astro/Final.xisf', 'none', 'compression-codec zlib+sh'),
    'compression-codec zlib+sh'
  );
});

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..');

test('mcp-core.jsh resolves PIXINSIGHT_BRIDGE_DIR safely, writes atomically, and cleans up in finally', async () => {
  const coreSource = await readFile(join(REPO_ROOT, 'pjsr', 'mcp-core.jsh'), 'utf-8');

  assert.match(coreSource, /function resolveBridgeDir\(\)/);
  assert.match(
    coreSource,
    /typeof System !== "undefined" && typeof System\.getEnvironmentVariable === "function"/
  );
  assert.match(coreSource, /System\.getEnvironmentVariable\(\s*"PIXINSIGHT_BRIDGE_DIR"\s*\)/);
  assert.match(coreSource, /var BRIDGE_DIR = resolveBridgeDir\(\);/);

  assert.match(coreSource, /function writeAtomicTextFile\(\s*path,\s*text\s*\)/);
  assert.match(coreSource, /File\.move\(\s*tmpPath,\s*path\s*\)/);
  assert.match(coreSource, /writeAtomicTextFile\(\s*BRIDGE_DIR \+ "\/watcher-state\.json"/);
  assert.match(coreSource, /writeAtomicTextFile\(\s*BRIDGE_DIR \+ "\/executing\.json"/);
  assert.match(coreSource, /writeAtomicTextFile\(\s*resultPath,/);

  const processNextStart = coreSource.indexOf('function processNextCommand()');
  assert.ok(processNextStart >= 0, 'processNextCommand() must exist in mcp-core.jsh');
  const nextFnStart = coreSource.indexOf('function runOneShot()', processNextStart);
  const processNextBody = coreSource.slice(
    processNextStart,
    nextFnStart > processNextStart ? nextFnStart : coreSource.length
  );
  const finallyIdx = processNextBody.indexOf('} finally {');
  assert.ok(finallyIdx >= 0, 'processNextCommand() must have a finally block');
  const finallySection = processNextBody.slice(finallyIdx);
  assert.ok(
    finallySection.includes('deleteFile( BRIDGE_DIR + "/executing.json" )'),
    'finally block must delete executing.json'
  );
  assert.ok(
    finallySection.includes('deleteFile( filePath )'),
    'finally block must delete the command file'
  );
});

test('pixinsight-mcp-watcher.js clears stale executing.json on startup', async () => {
  const watcherSource = await readFile(
    join(REPO_ROOT, 'pjsr', 'pixinsight-mcp-watcher.js'),
    'utf-8'
  );

  const runWatcherStart = watcherSource.indexOf('function runWatcher()');
  assert.ok(runWatcherStart >= 0, 'runWatcher() must exist in pixinsight-mcp-watcher.js');
  const loopStart = watcherSource.indexOf('for ( ;; )', runWatcherStart);
  assert.ok(loopStart > runWatcherStart, 'runWatcher() must enter a main loop');
  const startupSection = watcherSource.slice(runWatcherStart, loopStart);

  assert.ok(
    startupSection.includes('deleteFile( BRIDGE_DIR + "/executing.json" )'),
    'runWatcher() must delete stale executing.json before entering the polling loop'
  );
});
