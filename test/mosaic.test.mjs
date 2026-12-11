import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildAnalyzeMosaicCompositionCode,
  buildAstrometricRegistrationCode,
  buildGradientMergeMosaicCode,
  computeMosaicLayoutMetrics,
  scanMosaicDataset,
} from '../build/tools/mosaic.js';

function makeMinimalFitsHeader(keywords) {
  const cards = [];

  for (const [key, val] of Object.entries(keywords)) {
    const paddedKey = key.toUpperCase().padEnd(8, ' ');
    let rendered;

    if (typeof val === 'number') {
      rendered = String(val).padStart(20, ' ');
    } else {
      rendered = `'${String(val)}'`;
    }

    cards.push(`${paddedKey}= ${rendered}`.padEnd(80, ' '));
  }

  cards.push('END'.padEnd(80, ' '));
  const raw = cards.join('');
  const padLen = (2880 - (raw.length % 2880)) % 2880;

  return Buffer.from(raw + ' '.repeat(padLen), 'latin1');
}

test('scanMosaicDataset groups panels, per-panel flats, shared bias, and ranks centered references', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-mosaic-scan-'));

  try {
    await writeFile(
      join(root, 'MASTER_BIAS.fits'),
      makeMinimalFitsHeader({ IMAGETYP: 'BIAS', NAXIS1: 6000, NAXIS2: 4000 })
    );

    const p1Ha = join(root, 'Panel1', 'LIGHT', 'Ha');
    const p1Oiii = join(root, 'Panel1', 'LIGHT', 'Oiii');
    const p1Flat = join(root, 'Panel1', 'FLAT', 'Ha');
    const p2Ha = join(root, 'Panel2', 'LIGHT', 'Ha');
    await mkdir(p1Ha, { recursive: true });
    await mkdir(p1Oiii, { recursive: true });
    await mkdir(p1Flat, { recursive: true });
    await mkdir(p2Ha, { recursive: true });

    // Panel1: 3 Ha lights with different offsets from median (312.50, 32.10)
    await writeFile(
      join(p1Ha, 'p1_ha_edge.fits'),
      makeMinimalFitsHeader({
        IMAGETYP: 'LIGHT',
        FILTER: 'Ha',
        OBJECT: 'Veil P1',
        NAXIS1: 6224,
        NAXIS2: 4168,
        RA: 312.56,
        DEC: 32.14,
        FOCALLEN: 540,
        XPIXSZ: 3.76,
        EXPTIME: 180,
      })
    );
    await writeFile(
      join(p1Ha, 'p1_ha_center.fits'),
      makeMinimalFitsHeader({
        IMAGETYP: 'LIGHT',
        FILTER: 'Ha',
        OBJECT: 'Veil P1',
        NAXIS1: 6224,
        NAXIS2: 4168,
        RA: 312.5,
        DEC: 32.1,
        FOCALLEN: 540,
        XPIXSZ: 3.76,
        EXPTIME: 180,
      })
    );
    await writeFile(
      join(p1Oiii, 'p1_oiii_001.fits'),
      makeMinimalFitsHeader({
        IMAGETYP: 'LIGHT',
        FILTER: 'OIII',
        OBJECT: 'Veil P1',
        NAXIS1: 6224,
        NAXIS2: 4168,
        RA: 312.49,
        DEC: 32.09,
        FOCALLEN: 540,
        XPIXSZ: 3.76,
        EXPTIME: 180,
      })
    );
    await writeFile(
      join(p1Flat, 'p1_flat_ha.fits'),
      makeMinimalFitsHeader({ IMAGETYP: 'FLAT', FILTER: 'Ha', NAXIS1: 6224, NAXIS2: 4168 })
    );
    await writeFile(
      join(p2Ha, 'p2_ha_001.fits'),
      makeMinimalFitsHeader({
        IMAGETYP: 'LIGHT',
        FILTER: 'Ha',
        OBJECT: 'Veil P2',
        NAXIS1: 6224,
        NAXIS2: 4168,
        RA: 311.2,
        DEC: 30.2,
        FOCALLEN: 540,
        XPIXSZ: 3.76,
        EXPTIME: 180,
      })
    );

    const summary = await scanMosaicDataset(root);
    assert.equal(summary.panelCount, 2);
    assert.equal(summary.biases.length, 1);
    assert.equal(summary.darks.length, 0);
    assert.ok(summary.warnings.some((w) => w.includes('No dark frames')));

    const panel1 = summary.panels.find((p) => p.panelId === 'Panel1');
    assert.ok(panel1);
    assert.equal(panel1.referenceFilter, 'Ha');
    assert.equal(panel1.lightCountsByFilter.Ha, 2);
    assert.equal(panel1.lightCountsByFilter.OIII, 1);
    assert.equal(panel1.flatCountsByFilter.Ha, 1);
    assert.equal(panel1.centeredReferenceCandidates[0].fileName, 'p1_ha_center.fits');
    assert.ok(
      panel1.centeredReferenceCandidates[0].offsetFromMedianPx <
        panel1.centeredReferenceCandidates[1].offsetFromMedianPx
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('computeMosaicLayoutMetrics verifies connected 2x2 overlaps and flags disconnected gaps', () => {
  const makePanel = (panelId, raCenter, decCenter, halfW, halfH, hasDist = true) => ({
    panelId,
    filePath: `D:/tmp/${panelId}.xisf`,
    width: 4000,
    height: 4000,
    raDeg: raCenter,
    decDeg: decCenter,
    pixelScaleArcsec: 1.8,
    rotationDeg: 0,
    hasDistortionModel: hasDist,
    corners: [
      { raDeg: raCenter - halfW, decDeg: decCenter + halfH },
      { raDeg: raCenter + halfW, decDeg: decCenter + halfH },
      { raDeg: raCenter + halfW, decDeg: decCenter - halfH },
      { raDeg: raCenter - halfW, decDeg: decCenter - halfH },
    ],
  });

  // 2x2 panels with 2.0 deg x 2.0 deg FOV and 1.6 deg spacing -> 20% overlap (0.4 deg = 800 px)
  const report = computeMosaicLayoutMetrics([
    makePanel('P1', 100.0, 0.0, 1.0, 1.0),
    makePanel('P2', 101.6, 0.0, 1.0, 1.0),
    makePanel('P3', 100.0, 1.6, 1.0, 1.0),
    makePanel('P4', 101.6, 1.6, 1.0, 1.0),
  ]);

  assert.equal(report.connected, true);
  assert.equal(report.components.length, 1);
  assert.ok(report.minAdjacentOverlapPct >= 18 && report.minAdjacentOverlapPct <= 22);
  assert.ok(report.minAdjacentOverlapPx >= 750 && report.minAdjacentOverlapPx <= 850);
  assert.ok(report.recommendedMaxCropPx >= 180 && report.recommendedMaxCropPx <= 220);
  assert.equal(report.warnings.length, 0);

  // Disconnected gap case
  const gapReport = computeMosaicLayoutMetrics([
    makePanel('P1', 100.0, 0.0, 1.0, 1.0),
    makePanel('P2', 105.0, 0.0, 1.0, 1.0, false),
  ]);
  assert.equal(gapReport.connected, false);
  assert.equal(gapReport.components.length, 2);
  assert.ok(gapReport.warnings.some((w) => w.includes('gap')));
  assert.ok(gapReport.warnings.some((w) => w.includes('distortion model')));

  // Meridian-flipped panel (180 deg offset) should report tiny modulo-180 rotation spread
  const pFlip1 = { ...makePanel('P1', 100.0, 0.0, 1.0, 1.0), rotationDeg: -60.4 };
  const pFlip2 = { ...makePanel('P2', 101.6, 0.0, 1.0, 1.0), rotationDeg: 120.3 };
  const flipReport = computeMosaicLayoutMetrics([pFlip1, pFlip2]);
  assert.ok(
    flipReport.rotationSpreadDeg < 1.5,
    `Expected meridian-flip spread < 1.5 deg, got ${flipReport.rotationSpreadDeg}`
  );
});

test('mosaic PJSR builders enforce V8 guards, distortion splines, and AstrometricRegistration options', () => {
  const analyzeCode = buildAnalyzeMosaicCompositionCode([
    { panelId: 'Panel1', filePath: 'D:/tmp/p1.xisf' },
    { panelId: 'Panel2', filePath: 'D:/tmp/p2.xisf' },
  ]);
  assert.ok(analyzeCode.includes('File.exists('));
  assert.ok(analyzeCode.includes('solver.solverCfg.distortionCorrection = true'));
  assert.ok(analyzeCode.includes('imageToCelestial'));

  const arCode = buildAstrometricRegistrationCode({
    inputFiles: [
      { filePath: 'D:/tmp/p1_ha.xisf', filter: 'Ha' },
      { filePath: 'D:/tmp/p2_ha.xisf', filter: 'Ha' },
    ],
    projectDir: 'D:/tmp/Veil_Out/Veil',
    solutionReferencePath: 'D:/tmp/Veil_Out/ref_mosaic.xisf',
    rotationMode: 'mean',
    seamStars: 'separation',
    frameGradientCorrection: 'mars',
    mosaicGradientCorrection: true,
    edgeCorrection: true,
  });
  assert.ok(arCode.includes('AstrometricRegistrationProcess'));
  assert.ok(arCode.includes('RegistrationMode.MosaicFrames'));
  assert.ok(arCode.includes('MosaicStars.Separation'));
  assert.ok(arCode.includes('config.frameGradientCorrection = true'));
  assert.ok(arCode.includes('config.mosaicGradientCorrection = true'));
  assert.ok(arCode.includes('config.edgeCorrection = true'));
  assert.ok(arCode.includes('Veil.arproject'));
  assert.ok(arCode.includes('solutionReferenceItem'));

  const gmmCode = buildGradientMergeMosaicCode({
    inputFiles: ['D:/tmp/t1.xisf', 'D:/tmp/t2.xisf'],
    outputPath: 'D:/tmp/out.xisf',
    combination: 'Overlay',
    shrinkRadius: 2,
    featherRadius: 25,
  });
  assert.ok(gmmCode.includes('new GradientMergeMosaic'));
  assert.ok(gmmCode.includes('GradientMergeMosaic.Overlay'));
  assert.ok(gmmCode.includes('P.featherRadius = 25'));
});
