import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  angularSeparationDeg,
  checkMarsCoverage,
  parsePixInsightSettingsXml,
  parseXmarsHeaderXml,
} from '../build/bridge/pixinsight-settings.js';

test('parsePixInsightSettingsXml extracts MARS and Gaia database paths from XSDT XML', () => {
  const xml = `
    <xsdt version="1.0">
      <i k="ModuleData">
        <i k="MultiscaleProcessing">
          <v k="MARSDatabaseFilePath000" t="s">D:/Astro/MARS-DR2-1.0.3-s08.xmars</v>
        </i>
        <i k="Gaia">
          <v k="DR3SPDatabaseFilePath00" t="s">C:/Gaia/gdr3sp-1.0.0-s-01.xpsd</v>
          <v k="DR3SPDatabaseFilePath01" t="s">C:/Gaia/gdr3sp-1.0.0-s-02.xpsd</v>
          <v k="DR3DatabaseFilePath00" t="s">C:/Gaia/gdr3-1.0.0-01.xpsd</v>
        </i>
      </i>
    </xsdt>
  `;

  const parsed = parsePixInsightSettingsXml(xml);
  assert.deepEqual(parsed.marsPaths, ['D:/Astro/MARS-DR2-1.0.3-s08.xmars']);
  assert.deepEqual(parsed.gaiaDr3SpPaths, [
    'C:/Gaia/gdr3sp-1.0.0-s-01.xpsd',
    'C:/Gaia/gdr3sp-1.0.0-s-02.xpsd',
  ]);
  assert.deepEqual(parsed.gaiaDr3Paths, ['C:/Gaia/gdr3-1.0.0-01.xpsd']);
});

test('parseXmarsHeaderXml and checkMarsCoverage accurately match covered vs uncovered targets', async () => {
  const xmarsHeader = `XMARS010\0\0<xmars version="1.0">
    <Group filter="R">
      <Image centerRA="211.5" centerDec="54.8" searchRadius="6.5"/>
    </Group>
    <Group filter="G">
      <Image centerRA="211.5" centerDec="54.8" searchRadius="6.5"/>
    </Group>
    <Group filter="B">
      <Image centerRA="211.5" centerDec="54.8" searchRadius="6.5"/>
    </Group>
    <Group filter="Ha">
      <Image centerRA="304.0" centerDec="43.5" searchRadius="5.0"/>
    </Group>
  </xmars>BINARYDATA`;

  const tiles = parseXmarsHeaderXml(xmarsHeader);
  assert.equal(tiles.length, 4);
  assert.ok(angularSeparationDeg(210.8, 54.35, 211.5, 54.8) < 1.0);

  const dir = await mkdtemp(join(tmpdir(), 'pi-xmars-test-'));
  const xmarsPath = join(dir, 'test.xmars');
  await writeFile(xmarsPath, xmarsHeader, 'utf8');

  try {
    // M101 should match R, G, B
    const m101 = await checkMarsCoverage(210.802, 54.349, [xmarsPath]);
    assert.equal(m101.covered, true);
    assert.deepEqual(m101.matchingFilters, ['B', 'G', 'R']);
    assert.ok(m101.nearestTileDeg !== null && m101.nearestTileDeg < 1.0);

    // Helix Nebula (Dec -20.84) should not be covered
    const helix = await checkMarsCoverage(337.41, -20.837, [xmarsPath]);
    assert.equal(helix.covered, false);
    assert.deepEqual(helix.matchingFilters, []);
    assert.ok(helix.nearestTileDeg !== null && helix.nearestTileDeg > 50);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
