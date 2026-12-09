import { existsSync } from 'node:fs';
import { open, readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { MarsCoverageResult, MarsDatabaseInfo } from '../types.js';

const XMARS_HEADER_MAX_BYTES = 2 * 1024 * 1024;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export interface MarsTile {
  filter: string;
  centerRaDeg: number;
  centerDecDeg: number;
  searchRadiusDeg: number;
}

export interface ParsedXmarsHeader extends MarsDatabaseInfo {
  tiles: MarsTile[];
}

export interface PixInsightDatabaseSettings {
  settingsFile: string | null;
  marsDatabases: MarsDatabaseInfo[];
  gaiaDr3SpFiles: string[];
  gaiaDr3Files: string[];
}

function getPleiadesSettingsDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');

    return join(appData, 'Pleiades');
  }

  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Pleiades');
  }

  return join(homedir(), '.config', 'Pleiades');
}

export async function findPixInsightSettingsFiles(dir?: string): Promise<string[]> {
  const targetDir = dir ?? getPleiadesSettingsDir();

  if (!existsSync(targetDir)) {
    return [];
  }

  try {
    const entries = await readdir(targetDir);
    const matches = entries
      .filter((name) => /^core-\d+-pxi\.settings$/i.test(name))
      .sort((a, b) => a.localeCompare(b));

    return matches.map((name) => join(targetDir, name));
  } catch {
    return [];
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function parsePixInsightSettingsXml(xml: string): {
  marsPaths: string[];
  gaiaDr3SpPaths: string[];
  gaiaDr3Paths: string[];
} {
  const marsSet = new Set<string>();
  const dr3SpSet = new Set<string>();
  const dr3Set = new Set<string>();

  const record = (key: string, rawValue: string): void => {
    const value = decodeXmlEntities(rawValue).trim();

    if (!value) {
      return;
    }

    if (/MARSDatabaseFilePath\d+$/i.test(key)) {
      marsSet.add(value);
    } else if (/DR3SPDatabaseFilePath\d+$/i.test(key)) {
      dr3SpSet.add(value);
    } else if (/DR3DatabaseFilePath\d+$/i.test(key)) {
      dr3Set.add(value);
    }
  };

  // PixInsight 1.9.x XSDT format: <v k="MARSDatabaseFilePath000" t="s">D:/Astro/...</v>
  const xsdtRegex = /<v\b[^>]*\bk="([^"]+)"[^>]*\bt="s"[^>]*>([^<]*)<\/v>/gi;
  let match: RegExpExecArray | null;

  while ((match = xsdtRegex.exec(xml)) !== null) {
    record(match[1], match[2]);
  }

  // Fallback for legacy flat XML format: <setting id="..." value="..."/>
  const tagRegex = /<setting\b[^>]*>/gi;
  const idRegex = /\bid="([^"]+)"/i;
  const valRegex = /\bvalue="([^"]*)"/i;

  while ((match = tagRegex.exec(xml)) !== null) {
    const tag = match[0];
    const idMatch = idRegex.exec(tag);
    const valMatch = valRegex.exec(tag);

    if (idMatch && valMatch) {
      record(idMatch[1], valMatch[1]);
    }
  }

  return {
    marsPaths: Array.from(marsSet),
    gaiaDr3SpPaths: Array.from(dr3SpSet),
    gaiaDr3Paths: Array.from(dr3Set),
  };
}

export function parseXmarsHeaderXml(xml: string): MarsTile[] {
  const tiles: MarsTile[] = [];
  const groupRegex = /<Group\b[^>]*\bfilter="([^"]+)"[^>]*>([\s\S]*?)(?=<Group\b|<\/xmars>|$)/gi;
  const tileRegex =
    /centerRA="([0-9.eE+-]+)"[^>]*centerDec="([0-9.eE+-]+)"[^>]*searchRadius="([0-9.eE+-]+)"/gi;

  let groupMatch: RegExpExecArray | null;

  while ((groupMatch = groupRegex.exec(xml)) !== null) {
    const filter = groupMatch[1];
    const body = groupMatch[2];
    tileRegex.lastIndex = 0;

    let tileMatch: RegExpExecArray | null;

    while ((tileMatch = tileRegex.exec(body)) !== null) {
      const centerRaDeg = Number(tileMatch[1]);
      const centerDecDeg = Number(tileMatch[2]);
      const searchRadiusDeg = Number(tileMatch[3]);

      if (
        Number.isFinite(centerRaDeg) &&
        Number.isFinite(centerDecDeg) &&
        Number.isFinite(searchRadiusDeg)
      ) {
        tiles.push({ filter, centerRaDeg, centerDecDeg, searchRadiusDeg });
      }
    }
  }

  return tiles;
}

export async function inspectXmarsDatabase(filePath: string): Promise<ParsedXmarsHeader> {
  if (!existsSync(filePath)) {
    return { path: filePath, exists: false, tileCount: 0, filters: [], tiles: [] };
  }

  let fh: Awaited<ReturnType<typeof open>> | null = null;

  try {
    fh = await open(filePath, 'r');
    const buf = Buffer.alloc(XMARS_HEADER_MAX_BYTES);
    const { bytesRead } = await fh.read(buf, 0, XMARS_HEADER_MAX_BYTES, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const start = text.indexOf('<xmars');
    const end = text.indexOf('</xmars>');

    if (start < 0 || end < 0 || end <= start) {
      return { path: filePath, exists: true, tileCount: 0, filters: [], tiles: [] };
    }

    const xml = text.slice(start, end + '</xmars>'.length);
    const tiles = parseXmarsHeaderXml(xml);
    const filters = Array.from(new Set(tiles.map((t) => t.filter))).sort((a, b) =>
      a.localeCompare(b)
    );

    return {
      path: filePath,
      exists: true,
      tileCount: tiles.length,
      filters,
      tiles,
    };
  } catch {
    return { path: filePath, exists: true, tileCount: 0, filters: [], tiles: [] };
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

export function angularSeparationDeg(
  ra1Deg: number,
  dec1Deg: number,
  ra2Deg: number,
  dec2Deg: number
): number {
  const a1 = ra1Deg * DEG_TO_RAD;
  const d1 = dec1Deg * DEG_TO_RAD;
  const a2 = ra2Deg * DEG_TO_RAD;
  const d2 = dec2Deg * DEG_TO_RAD;
  const cosSep = Math.max(
    -1,
    Math.min(1, Math.sin(d1) * Math.sin(d2) + Math.cos(d1) * Math.cos(d2) * Math.cos(a1 - a2))
  );

  return Math.acos(cosSep) * RAD_TO_DEG;
}

export async function readPixInsightDatabaseSettings(
  settingsDir?: string
): Promise<PixInsightDatabaseSettings> {
  const files = await findPixInsightSettingsFiles(settingsDir);

  if (files.length === 0) {
    return {
      settingsFile: null,
      marsDatabases: [],
      gaiaDr3SpFiles: [],
      gaiaDr3Files: [],
    };
  }

  const marsPathSet = new Set<string>();
  const dr3SpSet = new Set<string>();
  const dr3Set = new Set<string>();

  for (const file of files) {
    try {
      const xml = await readFile(file, 'utf8');
      const parsed = parsePixInsightSettingsXml(xml);

      for (const p of parsed.marsPaths) {
        marsPathSet.add(p);
      }

      for (const p of parsed.gaiaDr3SpPaths) {
        dr3SpSet.add(p);
      }

      for (const p of parsed.gaiaDr3Paths) {
        dr3Set.add(p);
      }
    } catch {
      // Ignore unreadable settings files
    }
  }

  const marsDatabases: MarsDatabaseInfo[] = [];

  for (const dbPath of marsPathSet) {
    const parsed = await inspectXmarsDatabase(dbPath);
    marsDatabases.push({
      path: parsed.path,
      exists: parsed.exists,
      tileCount: parsed.tileCount,
      filters: parsed.filters,
    });
  }

  const gaiaDr3SpFiles = Array.from(dr3SpSet).filter((p) => existsSync(p));
  const gaiaDr3Files = Array.from(dr3Set).filter((p) => existsSync(p));

  return {
    settingsFile: files[0],
    marsDatabases,
    gaiaDr3SpFiles,
    gaiaDr3Files,
  };
}

export async function checkMarsCoverage(
  raDeg: number,
  decDeg: number,
  explicitDbPaths?: string[],
  settingsDir?: string
): Promise<MarsCoverageResult> {
  let dbPaths: string[];

  if (explicitDbPaths && explicitDbPaths.length > 0) {
    dbPaths = explicitDbPaths.filter((p) => existsSync(p));
  } else {
    const settings = await readPixInsightDatabaseSettings(settingsDir);
    dbPaths = settings.marsDatabases.filter((db) => db.exists).map((db) => db.path);
  }

  const tileCountsByFilter: Record<string, number> = {};
  let nearestTileDeg: number | null = null;

  for (const dbPath of dbPaths) {
    const parsed = await inspectXmarsDatabase(dbPath);

    for (const tile of parsed.tiles) {
      const sep = angularSeparationDeg(raDeg, decDeg, tile.centerRaDeg, tile.centerDecDeg);

      if (nearestTileDeg === null || sep < nearestTileDeg) {
        nearestTileDeg = Number(sep.toFixed(2));
      }

      if (sep <= tile.searchRadiusDeg) {
        tileCountsByFilter[tile.filter] = (tileCountsByFilter[tile.filter] ?? 0) + 1;
      }
    }
  }

  const matchingFilters = Object.keys(tileCountsByFilter).sort((a, b) => a.localeCompare(b));

  return {
    covered: matchingFilters.length > 0,
    matchingFilters,
    tileCountsByFilter,
    nearestTileDeg,
    databasePaths: dbPaths,
  };
}
