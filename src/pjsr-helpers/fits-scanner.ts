import { open } from 'node:fs/promises';
import { basename, dirname, extname } from 'node:path';

import type { ScannedFrame } from '../types.js';

const FITS_BLOCK_BYTES = 2880;
const FITS_HEADER_BLOCKS = 6;
const FITS_HEADER_READ_BYTES = FITS_BLOCK_BYTES * FITS_HEADER_BLOCKS;
const FITS_CARD_BYTES = 80;
const FITS_KEY_LENGTH = 8;
const FITS_VALUE_START = 10;

const XISF_HEADER_READ_BYTES = 65_536;
const XISF_SIGNATURE_BYTES = 8;
const XISF_XML_LENGTH_OFFSET = 8;
const XISF_HEADER_PREFIX_BYTES = 16;
const MIN_QUOTED_LENGTH = 2;
const HOURS_TO_DEG = 15;
const ARCMIN_PER_DEG = 60;
const ARCSEC_PER_DEG = 3600;
const MAX_RA_DEG = 360;
const MAX_ABS_DEC_DEG = 90;

function parseSexagesimalCoord(raw: string | undefined, isRaHours: boolean): number | null {
  if (!raw) {
    return null;
  }

  const trimmed = raw.trim();
  const numeric = Number(trimmed);

  if (Number.isFinite(numeric)) {
    return numeric;
  }

  const match = trimmed.match(
    /^([+-]?)(\d+(?:\.\d+)?)[\s:h°d]+(\d+(?:\.\d+)?)(?:[\s:m']+(\d+(?:\.\d+)?))?/i
  );

  if (!match) {
    return null;
  }

  const sign = match[1] === '-' ? -1 : 1;
  const part1 = Number(match[2]);
  const part2 = Number(match[3]);
  const part3 = match[4] ? Number(match[4]) : 0;

  if (!Number.isFinite(part1) || !Number.isFinite(part2) || !Number.isFinite(part3)) {
    return null;
  }

  const base = part1 + part2 / ARCMIN_PER_DEG + part3 / ARCSEC_PER_DEG;
  const value = sign * (isRaHours ? base * HOURS_TO_DEG : base);

  return Number.isFinite(value) ? value : null;
}

function parseRaDeg(headers: Record<string, string>): number | null {
  const direct = parseOptionalNumber(headers['RA'] || headers['CRVAL1']);

  if (direct !== null && direct >= 0 && direct <= MAX_RA_DEG) {
    return direct;
  }

  const objRa = parseSexagesimalCoord(headers['OBJCTRA'], true);

  if (objRa !== null && objRa >= 0 && objRa <= MAX_RA_DEG) {
    return objRa;
  }

  return null;
}

function parseDecDeg(headers: Record<string, string>): number | null {
  const direct = parseOptionalNumber(headers['DEC'] || headers['CRVAL2']);

  if (direct !== null && Math.abs(direct) <= MAX_ABS_DEC_DEG) {
    return direct;
  }

  const objDec = parseSexagesimalCoord(headers['OBJCTDEC'], false);

  if (objDec !== null && Math.abs(objDec) <= MAX_ABS_DEC_DEG) {
    return objDec;
  }

  return null;
}

export async function readQuickAstroHeaders(filePath: string): Promise<Record<string, string>> {
  const ext = extname(filePath).toLowerCase();
  const headers: Record<string, string> = {};

  if (ext === '.fits' || ext === '.fit' || ext === '.fts') {
    const fileHandle = await open(filePath, 'r');

    try {
      const buffer = Buffer.alloc(FITS_HEADER_READ_BYTES);
      const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, 0);
      const text = buffer.subarray(0, bytesRead).toString('latin1');

      for (let offset = 0; offset + FITS_CARD_BYTES <= text.length; offset += FITS_CARD_BYTES) {
        const card = text.slice(offset, offset + FITS_CARD_BYTES);
        const key = card.slice(0, FITS_KEY_LENGTH).trim();

        if (key === 'END') {
          break;
        }

        if (!key || card.slice(FITS_KEY_LENGTH, FITS_VALUE_START) !== '= ') {
          continue;
        }

        let value = card.slice(FITS_VALUE_START).trim();

        if (value.startsWith("'")) {
          const endQuote = value.indexOf("'", 1);
          value = endQuote > 0 ? value.slice(1, endQuote).trim() : value.slice(1).trim();
        } else {
          const slashIdx = value.indexOf('/');

          if (slashIdx >= 0) {
            value = value.slice(0, slashIdx).trim();
          }
        }

        headers[key.toUpperCase()] = value;
      }
    } finally {
      await fileHandle.close();
    }

    return headers;
  }

  if (ext === '.xisf') {
    const fileHandle = await open(filePath, 'r');

    try {
      const buffer = Buffer.alloc(XISF_HEADER_READ_BYTES);
      const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, 0);

      if (
        bytesRead >= XISF_HEADER_PREFIX_BYTES &&
        buffer.subarray(0, XISF_SIGNATURE_BYTES).toString('ascii') === 'XISF0100'
      ) {
        const xmlLen = buffer.readUInt32LE(XISF_XML_LENGTH_OFFSET);
        const xmlEnd = Math.min(bytesRead, XISF_HEADER_PREFIX_BYTES + xmlLen);
        const xml = buffer.subarray(XISF_HEADER_PREFIX_BYTES, xmlEnd).toString('utf-8');

        const geomMatch = xml.match(/<Image[^>]*geometry="(\d+):(\d+):(\d+)"/i);

        if (geomMatch) {
          headers['NAXIS1'] = geomMatch[1];
          headers['NAXIS2'] = geomMatch[2];
          headers['NAXIS3'] = geomMatch[3];
        }

        const kwRegex = /<FITSKeyword\s+name="([^"]+)"\s+value="([^"]*)"/gi;
        let match: RegExpExecArray | null;

        while ((match = kwRegex.exec(xml)) !== null) {
          const key = match[1].toUpperCase();
          let value = match[2].trim();

          if (value.startsWith("'") && value.endsWith("'") && value.length >= MIN_QUOTED_LENGTH) {
            value = value.slice(1, -1).trim();
          }

          headers[key] = value;
        }
      }
    } finally {
      await fileHandle.close();
    }
  }

  return headers;
}

function normalizeFrameType(
  rawHeader: string | undefined,
  filePath: string
): ScannedFrame['frameType'] {
  const combined =
    `${rawHeader ?? ''} ${basename(filePath)} ${basename(dirname(filePath))}`.toLowerCase();

  if (/superbias|\bbias\b|\bzero\b|\boffset\b/.test(combined)) {
    return 'bias';
  }

  if (/\bdarkflat\b|\bflatdark\b/.test(combined)) {
    return 'dark';
  }

  if (/\bdark\b/.test(combined)) {
    return 'dark';
  }

  if (/\bflat\b/.test(combined)) {
    return 'flat';
  }

  if (/\blight\b|\bscience\b|\bobject\b/.test(combined)) {
    return 'light';
  }

  return 'unknown';
}

function normalizeFilter(rawFilter: string | undefined, filePath: string): string {
  const source = (rawFilter || '').trim();
  const text = (source || `${basename(dirname(filePath))} ${basename(filePath)}`).toUpperCase();

  if (/\b(SII|S2|SULFUR)\b/.test(text)) {
    return 'SII';
  }

  if (/\b(OIII|O3|OXYGEN)\b/.test(text)) {
    return 'OIII';
  }

  if (/\b(HA|H-ALPHA|HALPHA|H_ALPHA)\b/.test(text)) {
    return 'Ha';
  }

  if (/\b(LUM|LUMINANCE)\b/.test(text) || source.toUpperCase() === 'L') {
    return 'L';
  }

  if (/\bRED\b/.test(text) || source.toUpperCase() === 'R') {
    return 'R';
  }

  if (/\bGREEN\b/.test(text) || source.toUpperCase() === 'G') {
    return 'G';
  }

  if (/\bBLUE\b/.test(text) || source.toUpperCase() === 'B') {
    return 'B';
  }

  if (source) {
    return source;
  }

  return 'OSC';
}

function parseOptionalNumber(val: string | undefined): number | null {
  if (!val) {
    return null;
  }

  const parsed = Number(val);

  return Number.isFinite(parsed) ? parsed : null;
}

function parseExposureFromFilename(fileName: string): number | null {
  const match = fileName.match(/(?:^|[_\-\s])(\d+(?:\.\d+)?)s(?:[_\-\s.]|$)/i);

  if (!match) {
    return null;
  }

  const parsed = Number(match[1]);

  return Number.isFinite(parsed) ? parsed : null;
}

export async function scanAstroFrame(filePath: string): Promise<ScannedFrame> {
  const headers = await readQuickAstroHeaders(filePath);
  const frameType = normalizeFrameType(headers['IMAGETYP'] || headers['FRAME'], filePath);
  const bayerPattern = headers['BAYERPAT'] || headers['COLORTYP'] || null;
  const rawFilter = headers['FILTER'] || headers['FILTER1'];
  const filter = bayerPattern && !rawFilter ? 'OSC' : normalizeFilter(rawFilter, filePath);
  const fileName = basename(filePath);
  const exposureSec =
    parseOptionalNumber(headers['EXPTIME'] || headers['EXPOSURE']) ??
    parseExposureFromFilename(fileName);

  return {
    filePath,
    fileName,
    frameType,
    filter,
    exposureSec,
    sensorTempC: parseOptionalNumber(headers['CCD-TEMP'] || headers['SET-TEMP']),
    binning: parseOptionalNumber(headers['XBINNING'] || headers['BINNING']),
    bayerPattern,
    objectName: headers['OBJECT'] || null,
    width: parseOptionalNumber(headers['NAXIS1']),
    height: parseOptionalNumber(headers['NAXIS2']),
    raDeg: parseRaDeg(headers),
    decDeg: parseDecDeg(headers),
    focalLengthMm: parseOptionalNumber(headers['FOCALLEN']),
    pixelSizeUm: parseOptionalNumber(headers['XPIXSZ'] || headers['PIXSIZE1']),
    dateObs: headers['DATE-OBS'] || null,
  };
}
