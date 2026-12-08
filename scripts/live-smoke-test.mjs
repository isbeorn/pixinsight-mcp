#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { BridgeClient } from '../build/bridge/client.js';
import { pjsrCapabilitiesSnippet } from '../build/pjsr-helpers/builders.js';
import { renderPreviewImage } from '../build/tools/inspection.js';

const KEY_PROCESSES = [
  'BlurXTerminator',
  'NoiseXTerminator',
  'GradientCorrection',
  'AutomaticBackgroundExtractor',
  'SpectrophotometricColorCalibration',
  'GeneralizedHyperbolicStretch',
  'LocalHistogramEqualization',
  'HDRMultiscaleTransform',
  'LRGBCombination',
  'ImageCalibration',
  'CosmeticCorrection',
  'Debayer',
  'SubframeSelector',
  'StarAlignment',
  'ImageIntegration',
  'StarMask',
  'RangeSelection',
];

async function main() {
  const bridge = new BridgeClient();

  console.log(`1. Pinging PixInsight (mode=${bridge.getConfig().mode})...`);
  const ping = await bridge.ping(10_000);

  if (!ping.alive) {
    console.error('FAIL: PixInsight did not respond:', ping.error);
    process.exit(1);
  }

  console.log('   OK:', JSON.stringify(ping.watcherState ?? {}));

  console.log('2. Probing installed capabilities...');
  const { parsed: caps } = await bridge.executePjsr(pjsrCapabilitiesSnippet(), {
    useSolverRunner: true,
  });
  console.log('   PixInsight:', caps?.pixinsightVersion, '| V8:', caps?.v8Version);
  console.log('   ImageSolver:', caps?.hasImageSolver);
  console.log('   Recommended star workflow:', caps?.recommendedStarWorkflow);
  console.log(
    '   Key modules:',
    JSON.stringify({
      BXT: caps?.processes?.BlurXTerminator,
      NXT: caps?.processes?.NoiseXTerminator,
      StarNet2: caps?.processes?.StarNet2,
      SXT: caps?.processes?.StarXTerminator,
      GHS: caps?.processes?.GeneralizedHyperbolicStretch,
      GC: caps?.processes?.GradientCorrection,
      MGC: caps?.processes?.MultiscaleGradientCorrection,
    })
  );

  console.log('3. Inspecting real PJSR process schemas (describe_process)...');
  for (const proc of KEY_PROCESSES) {
    if (!caps?.processes?.[proc]) {
      console.log(`   - ${proc}: not installed (skipped)`);
      continue;
    }

    const res = await bridge.sendCommand('describe_process', '__internal__', { process: proc });

    if (res.status === 'error') {
      console.error(`   FAIL describing ${proc}: ${res.error.message}`);
      continue;
    }

    const constCount = Object.keys(res.outputs?.constants ?? {}).length;
    const paramLines = String(res.outputs?.parameters ?? '')
      .split('\n')
      .filter((l) => l.startsWith('P.')).length;
    console.log(`   - ${proc}: OK (${constCount} constants, ${paramLines} parameter lines)`);
  }

  console.log('4. Running non-destructive synthetic window round-trip (stats + preview + mask-safe close)...');
  const testId = '__mcp_smoke_test';
  await bridge.executePjsr(`
    (function() {
      var w = new ImageWindow(256, 256, 3, 32, true, true, '${testId}');
      w.mainView.beginProcess(typeof UndoFlag !== 'undefined' ? UndoFlag.NoSwapFile : 0);
      w.mainView.image.fill(0.05);
      w.mainView.endProcess();
      w.show();
      return 'CREATED';
    })();
  `);

  const statsRes = await bridge.sendCommand('get_image_statistics', '__internal__', {
    viewId: testId,
  });

  if (statsRes.status !== 'success') {
    throw new Error(`get_image_statistics failed: ${JSON.stringify(statsRes)}`);
  }

  const previewPath = join(bridge.getPreviewsDir(), `${testId}_preview.jpg`);
  const preview = await renderPreviewImage(bridge, {
    viewId: testId,
    autoStretch: true,
    linkedStretch: true,
    shadowsClipping: -2.8,
    targetBackground: 0.25,
    region: 'full',
    maxDimension: 256,
    format: 'jpg',
    outputPath: previewPath,
  });

  if (!existsSync(preview.filePath)) {
    throw new Error(`Preview file was not created at ${preview.filePath}`);
  }

  await bridge.safeCloseView(testId);
  await unlink(preview.filePath).catch(() => {});

  console.log('   OK: synthetic image, stats, stretched preview, and mask-safe close all passed.');
  console.log('\nLive smoke test PASSED.');
}

main().catch((err) => {
  console.error('Live smoke test FAILED:', err);
  process.exit(1);
});
