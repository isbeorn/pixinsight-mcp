import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const FILTERS_DATABASE = 'filters.xspd';
const WHITE_REFERENCES_DATABASE = 'white-references.xspd';
const MAX_SUGGESTIONS = 8;
const MIN_SUGGESTION_TOKEN_LENGTH = 3;

export type SpectrumKind = 'filter' | 'whiteReference';

export interface SpectrumEntry {
  name: string;
  data: string;
}

const ELEMENT_BY_KIND: Record<SpectrumKind, string> = {
  filter: 'Filter',
  whiteReference: 'WhiteRef',
};

const DATABASE_BY_KIND: Record<SpectrumKind, string> = {
  filter: FILTERS_DATABASE,
  whiteReference: WHITE_REFERENCES_DATABASE,
};

const cache = new Map<string, Map<string, SpectrumEntry>>();

function decodeXmlAttribute(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Locates PixInsight's spectrum database folder (`library/`, next to `bin/`).
 * PIXINSIGHT_LIBRARY_DIR overrides the guess for non-standard installs.
 */
export function resolvePixInsightLibraryDir(pixinsightPath: string): string | null {
  const candidates = [
    process.env.PIXINSIGHT_LIBRARY_DIR,
    join(dirname(dirname(pixinsightPath)), 'library'),
    join(dirname(pixinsightPath), 'library'),
    join(dirname(dirname(dirname(pixinsightPath))), 'library'),
  ];

  for (const candidate of candidates) {
    if (candidate && existsSync(join(candidate, FILTERS_DATABASE))) {
      return candidate;
    }
  }

  return null;
}

export function parseSpectrumDatabase(xml: string, kind: SpectrumKind): Map<string, SpectrumEntry> {
  const element = ELEMENT_BY_KIND[kind];
  const entries = new Map<string, SpectrumEntry>();
  const tagPattern = new RegExp(`<${element}\\s[^>]*>`, 'g');

  for (const match of xml.matchAll(tagPattern)) {
    const tag = match[0];
    const name = /\sname="([^"]*)"/.exec(tag);
    const data = /\sdata="([^"]*)"/.exec(tag);

    if (name && data) {
      const decodedName = decodeXmlAttribute(name[1]);

      entries.set(decodedName.toLowerCase(), { name: decodedName, data: data[1] });
    }
  }

  return entries;
}

async function loadDatabase(
  libraryDir: string,
  kind: SpectrumKind
): Promise<Map<string, SpectrumEntry>> {
  const path = join(libraryDir, DATABASE_BY_KIND[kind]);
  const cached = cache.get(path);

  if (cached) {
    return cached;
  }

  const entries = parseSpectrumDatabase(await readFile(path, 'utf-8'), kind);

  cache.set(path, entries);

  return entries;
}

function suggestNames(entries: Map<string, SpectrumEntry>, requested: string): string[] {
  const tokens = requested
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= MIN_SUGGESTION_TOKEN_LENGTH);

  return [...entries.values()]
    .map((e) => e.name)
    .filter((name) => tokens.some((t) => name.toLowerCase().includes(t)))
    .slice(0, MAX_SUGGESTIONS);
}

/**
 * Resolves a filter, QE or white-reference name to the CSV curve PixInsight
 * expects. SPCC/SPFC ignore a bare *Name parameter and keep their default
 * curve data, so the data must be sent along with the name.
 */
export async function resolveSpectrum(
  pixinsightPath: string,
  kind: SpectrumKind,
  name: string
): Promise<SpectrumEntry> {
  const libraryDir = resolvePixInsightLibraryDir(pixinsightPath);

  if (!libraryDir) {
    throw new Error(
      `PixInsight spectrum databases not found near ${pixinsightPath}. Set PIXINSIGHT_LIBRARY_DIR to the folder holding ${FILTERS_DATABASE}.`
    );
  }

  const entries = await loadDatabase(libraryDir, kind);
  const entry = entries.get(name.toLowerCase());

  if (!entry) {
    const suggestions = suggestNames(entries, name);
    const hint = suggestions.length > 0 ? ` Similar names: ${suggestions.join(', ')}.` : '';

    throw new Error(`Unknown ${kind} curve "${name}" in ${DATABASE_BY_KIND[kind]}.${hint}`);
  }

  return entry;
}
