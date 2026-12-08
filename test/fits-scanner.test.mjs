import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readQuickAstroHeaders } from "../build/pjsr-helpers/fits-scanner.js";
import { scanRawDataset } from "../build/tools/preprocessing.js";

function makeFitsCard(key, value) {
  const k = key.padEnd(8, " ").slice(0, 8);
  const valStr = typeof value === "string" ? `'${value}'` : String(value);
  return `${k}= ${valStr}`.padEnd(80, " ").slice(0, 80);
}

function makeSyntheticFits(cards) {
  const body = [...cards, "END".padEnd(80, " ")].join("");
  const paddedLen = Math.ceil(body.length / 2880) * 2880;
  return Buffer.from(body.padEnd(paddedLen, " "), "latin1");
}

function makeSyntheticXisf(xmlBody) {
  const xmlBuf = Buffer.from(xmlBody, "utf-8");
  const header = Buffer.alloc(16);
  header.write("XISF0100", 0, "ascii");
  header.writeUInt32LE(xmlBuf.length, 8);
  header.writeUInt32LE(0, 12);
  return Buffer.concat([header, xmlBuf]);
}

test("readQuickAstroHeaders parses FITS and XISF headers accurately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-fits-test-"));
  try {
    const fitsPath = join(dir, "light_001.fits");
    await writeFile(
      fitsPath,
      makeSyntheticFits([
        makeFitsCard("IMAGETYP", "LIGHT"),
        makeFitsCard("FILTER", "Ha"),
        makeFitsCard("EXPTIME", 300),
        makeFitsCard("OBJECT", "NGC 7000"),
        makeFitsCard("NAXIS1", 6248),
        makeFitsCard("NAXIS2", 4176),
      ])
    );

    const h1 = await readQuickAstroHeaders(fitsPath);
    assert.equal(h1.IMAGETYP, "LIGHT");
    assert.equal(h1.FILTER, "Ha");
    assert.equal(h1.EXPTIME, "300");
    assert.equal(h1.OBJECT, "NGC 7000");

    const xisfPath = join(dir, "osc_001.xisf");
    await writeFile(
      xisfPath,
      makeSyntheticXisf(
        `<?xml version="1.0"?><xisf><Image geometry="3008:3008:1"><FITSKeyword name="IMAGETYP" value="'Light Frame'"/><FITSKeyword name="BAYERPAT" value="'RGGB'"/><FITSKeyword name="EXPTIME" value="120"/></Image></xisf>`
      )
    );

    const h2 = await readQuickAstroHeaders(xisfPath);
    assert.equal(h2.IMAGETYP, "Light Frame");
    assert.equal(h2.BAYERPAT, "RGGB");
    assert.equal(h2.NAXIS1, "3008");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scanRawDataset groups lights, flats, darks, and biases and warns on missing flats", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-scan-test-"));
  try {
    await mkdir(join(dir, "Lights"));
    await mkdir(join(dir, "Darks"));
    await mkdir(join(dir, "Flats"));

    await writeFile(
      join(dir, "Lights", "m31_R_01.fits"),
      makeSyntheticFits([
        makeFitsCard("IMAGETYP", "LIGHT"),
        makeFitsCard("FILTER", "Red"),
        makeFitsCard("OBJECT", "M31"),
      ])
    );
    await writeFile(
      join(dir, "Lights", "m31_L_01.fits"),
      makeSyntheticFits([
        makeFitsCard("IMAGETYP", "LIGHT"),
        makeFitsCard("FILTER", "Lum"),
        makeFitsCard("OBJECT", "M31"),
      ])
    );
    await writeFile(
      join(dir, "Darks", "dark_01.fits"),
      makeSyntheticFits([makeFitsCard("IMAGETYP", "DARK")])
    );
    await writeFile(
      join(dir, "Flats", "flat_R_01.fits"),
      makeSyntheticFits([
        makeFitsCard("IMAGETYP", "FLAT"),
        makeFitsCard("FILTER", "Red"),
      ])
    );

    const summary = await scanRawDataset(dir, true);
    assert.equal(summary.totalFiles, 4);
    assert.equal(summary.countsByType.light, 2);
    assert.equal(summary.countsByType.dark, 1);
    assert.equal(summary.countsByType.flat, 1);
    assert.equal(summary.lightsByFilter.R.length, 1);
    assert.equal(summary.lightsByFilter.L.length, 1);
    assert.equal(summary.flatsByFilter.R.length, 1);
    assert.ok(summary.warnings.some((w) => w.includes("filter 'L'")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
