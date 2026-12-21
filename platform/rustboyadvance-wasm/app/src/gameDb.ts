import { GAME_DB_CATALOG_ROWS, type GameDbCatalogRow } from './gameDbCatalog';

export interface GameDbEntry {
  gameCode: string;
  title: string;
  year: number;
  genre: string;
  players: string;
  description: string;
  libretroName?: string;
}

export type GameDbMatchType = 'exact' | 'regional-fallback';

export interface GameDbLookupResult {
  entry: GameDbEntry;
  matchType: GameDbMatchType;
  requestedCode: string;
  region: string | null;
}

const REGION_BY_CODE_CHAR: Readonly<Record<string, string>> = {
  E: 'USA',
  P: 'Europe',
  J: 'Japan',
  F: 'France',
  D: 'Germany',
  S: 'Spain',
  I: 'Italy',
  H: 'Netherlands',
  K: 'Korea',
  C: 'China',
  U: 'Australia',
  W: 'World',
  X: 'Europe',
  Y: 'Europe',
  Z: 'Europe',
};

const REGION_TAG_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  E: ['(USA)', '(USA, Europe)', '(USA, Australia)', '(World)'],
  P: ['(Europe)', '(USA, Europe)', '(Europe) (En,Fr,De,Es,It)', '(World)'],
  X: ['(Europe)', '(Europe) (En,Fr,De,Es,It)', '(USA, Europe)'],
  Y: ['(Europe)', '(Europe) (En,Fr,De,Es,It)', '(USA, Europe)'],
  Z: ['(Europe)', '(Europe) (En,Fr,De,Es,It)', '(USA, Europe)'],
  J: ['(Japan)', '(World)'],
  F: ['(France)', '(Europe)', '(Europe) (En,Fr,De,Es,It)'],
  D: ['(Germany)', '(Europe)', '(Europe) (En,Fr,De,Es,It)'],
  S: ['(Spain)', '(Europe)', '(Europe) (En,Fr,De,Es,It)'],
  I: ['(Italy)', '(Europe)', '(Europe) (En,Fr,De,Es,It)'],
  H: ['(Netherlands)', '(Europe)'],
  K: ['(Korea)', '(World)'],
  C: ['(China)', '(World)'],
  U: ['(Australia)', '(USA, Australia)', '(Europe)'],
  W: ['(World)', '(USA, Europe)'],
};

const DEFAULT_REGION_TAGS: readonly string[] = ['(USA)', '(USA, Europe)', '(Europe)', '(Japan)'];

let exactIndex: Map<string, GameDbEntry> | null = null;
let prefixIndex: Map<string, GameDbEntry> | null = null;

function hydrateRow(row: GameDbCatalogRow): GameDbEntry {
  const [gameCode, title, year, genre, players, description, libretroName] = row;
  return {
    gameCode,
    title,
    year,
    genre,
    players,
    description,
    libretroName: libretroName || undefined,
  };
}

function ensureIndexes(): { exact: Map<string, GameDbEntry>; prefix: Map<string, GameDbEntry> } {
  if (exactIndex && prefixIndex) {
    return { exact: exactIndex, prefix: prefixIndex };
  }
  const exact = new Map<string, GameDbEntry>();
  const prefix = new Map<string, GameDbEntry>();
  for (const row of GAME_DB_CATALOG_ROWS) {
    const entry = hydrateRow(row);
    exact.set(entry.gameCode, entry);
    const key3 = entry.gameCode.slice(0, 3);
    if (!prefix.has(key3)) {
      prefix.set(key3, entry);
    }
  }
  exactIndex = exact;
  prefixIndex = prefix;
  return { exact, prefix };
}

/**
 * Normalizes a 4-character GBA cartridge header game code (e.g., "bpee " -> "BPEE").
 * Returns an empty string when the input is not a valid 4-character alphanumeric code.
 */
export function normalizeGameCode(raw: string | null | undefined): string {
  if (!raw) return '';
  const cleaned = raw.replace(/\0/g, '').trim().toUpperCase();
  return /^[A-Z0-9]{4}$/.test(cleaned) ? cleaned : '';
}

/**
 * Derives a human-readable release region from the 4th character of a GBA game code.
 */
export function getGbaRegionFromGameCode(gameCode: string | null | undefined): string | null {
  const code = normalizeGameCode(gameCode);
  if (!code) return null;
  return REGION_BY_CODE_CHAR[code[3]] ?? null;
}

/**
 * Applies the libretro-thumbnails filename sanitization rule, replacing
 * characters disallowed in No-Intro thumbnail filenames (&, *, /, :, `, <, >, ?, \, |, ") with `_`.
 */
export function sanitizeLibretroName(name: string): string {
  return name.replace(/[&*/:`<>?\\|"]/g, '_').trim();
}

/**
 * Looks up a GBA game in the bundled offline GameDB catalog.
 * Attempts an exact 4-character gameCode match first, then falls back to the
 * 3-character title prefix so regional variants (e.g. BPEP / BPEJ -> BPEE) resolve cleanly.
 */
export function lookupGameByCode(gameCode: string | null | undefined): GameDbLookupResult | null {
  const code = normalizeGameCode(gameCode);
  if (!code) return null;
  const { exact, prefix } = ensureIndexes();
  const region = REGION_BY_CODE_CHAR[code[3]] ?? null;

  const exactMatch = exact.get(code);
  if (exactMatch) {
    return {
      entry: exactMatch,
      matchType: 'exact',
      requestedCode: code,
      region,
    };
  }

  // Regional fallback: match 3-character title code when the 4th character is a valid region letter.
  if (region !== null) {
    const fallbackMatch = prefix.get(code.slice(0, 3));
    if (fallbackMatch) {
      return {
        entry: fallbackMatch,
        matchType: 'regional-fallback',
        requestedCode: code,
        region,
      };
    }
  }

  return null;
}

export function getGameDbCatalogSize(): number {
  return GAME_DB_CATALOG_ROWS.length;
}

function toTitleCase(input: string): string {
  return input
    .toLowerCase()
    .replace(/\b([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function cleanHeaderTitleForLookup(rawTitle: string | null | undefined): string {
  if (!rawTitle) return '';
  const cleaned = rawTitle
    .replace(/\0/g, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 2) return '';
  if (/^untitled gba rom$/i.test(cleaned)) return '';
  return cleaned;
}

/**
 * Builds ordered, sanitized libretro-thumbnails boxart filename stems (without `.png`).
 * Strictly uses only `gameCode` and catalog/ROM header title — never file paths, ROM bytes,
 * save data, or SHA-256 hashes.
 */
export function buildLibretroCoverCandidates(input: {
  gameCode: string;
  headerTitle?: string | null;
  lookup?: GameDbLookupResult | null;
}): string[] {
  const code = normalizeGameCode(input.gameCode);
  const lookup = input.lookup !== undefined ? input.lookup : lookupGameByCode(code);
  const candidates: string[] = [];
  const add = (stem: string) => {
    const sanitized = sanitizeLibretroName(stem);
    if (sanitized && !candidates.includes(sanitized)) {
      candidates.push(sanitized);
    }
  };

  if (lookup) {
    if (lookup.entry.libretroName) {
      add(lookup.entry.libretroName);
    }
    const region = lookup.region ?? 'USA';
    add(`${lookup.entry.title} (${region})`);
    if (region !== 'USA') {
      add(`${lookup.entry.title} (USA)`);
    }
    return candidates;
  }

  // Best-effort fallback for games not in the bundled catalog:
  // use only the cleaned ROM header title + region derived from the 4th char of gameCode.
  const cleanedHeader = cleanHeaderTitleForLookup(input.headerTitle);
  if (!cleanedHeader) return candidates;

  const regionTags = (code ? REGION_TAG_CANDIDATES[code[3]] : undefined) ?? DEFAULT_REGION_TAGS;
  const titleVariants: string[] = [];
  const isAllUpper = cleanedHeader === cleanedHeader.toUpperCase() && /[A-Z]/.test(cleanedHeader);
  if (isAllUpper) {
    titleVariants.push(toTitleCase(cleanedHeader));
  }
  titleVariants.push(cleanedHeader);

  const uniqueTitleVariants = Array.from(new Set(titleVariants));
  for (const variant of uniqueTitleVariants) {
    for (const tag of regionTags) {
      add(`${variant} ${tag}`);
      if (candidates.length >= 6) {
        return candidates;
      }
    }
  }

  return candidates;
}
