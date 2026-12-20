import {
  computeRomId,
  sanitizeGameCode,
  sanitizeRomTitle,
  sha256Hex,
  validateRomOrZipBytes,
} from './romUtils';
import { bytesEqual } from './saveSync';
import type { RomMetadata, StorageBackend } from './storage';

export interface SaveMatchBundleMeta {
  romId?: string;
  romTitle?: string;
  gameCode?: string;
  romSha256?: string | null;
}

export interface SaveMatchInput {
  fileName: string;
  bundleMeta?: SaveMatchBundleMeta | null;
}

export type SaveMatchConfidence =
  | 'exact-hash'
  | 'exact-id'
  | 'exact-stem'
  | 'normalized'
  | 'fuzzy';

export interface SaveMatchOption {
  rom: RomMetadata;
  score: number;
  confidence: SaveMatchConfidence;
  reason: string;
}

export interface SaveMatchResult {
  status: 'matched' | 'ambiguous' | 'unmatched';
  bestRomId: string | null;
  confidence: SaveMatchConfidence | null;
  reason: string;
  candidates: SaveMatchOption[];
}

export interface RomImportOutcome {
  status: 'imported' | 'duplicate' | 'error';
  fileName: string;
  romId?: string;
  title?: string;
  gameCode?: string;
  sha256?: string | null;
  existingTitle?: string;
  error?: string;
}

export function stripKnownExtensions(name: string): string {
  let out = name.trim();
  // Strip path prefix if present
  const slash = Math.max(out.lastIndexOf('/'), out.lastIndexOf('\\'));
  if (slash >= 0) {
    out = out.slice(slash + 1);
  }
  out = out.replace(/_save\.zip$/i, '');
  out = out.replace(/\.(gba|sav|zip)$/i, '');
  // Handle double extensions like `game.gba.zip` or `game.gba.sav`
  out = out.replace(/\.(gba|sav)$/i, '');
  return out.trim();
}

export function normalizeMatchKey(raw: string): string {
  return stripKnownExtensions(raw)
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .toLowerCase();
}

function compactKey(normalized: string): string {
  return normalized.replace(/\s+/g, '');
}

function tokenize(normalized: string): string[] {
  return normalized.split(/\s+/).filter((t) => t.length >= 2);
}

function hasWordToken(normalized: string, token: string): boolean {
  if (!token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`, 'i').test(normalized);
}

function scoreRomForSave(input: SaveMatchInput, rom: RomMetadata): SaveMatchOption | null {
  const meta = input.bundleMeta ?? null;
  const rawStem = stripKnownExtensions(input.fileName).toLowerCase();
  const romFileStem = stripKnownExtensions(rom.fileName).toLowerCase();

  const saveNorm = normalizeMatchKey(input.fileName);
  const saveCompact = compactKey(saveNorm);
  const romFileNorm = normalizeMatchKey(rom.fileName);
  const romFileCompact = compactKey(romFileNorm);
  const romTitleNorm = normalizeMatchKey(rom.title);
  const romTitleCompact = compactKey(romTitleNorm);
  const metaTitleNorm = meta?.romTitle ? normalizeMatchKey(meta.romTitle) : '';

  const romCode = (rom.gameCode || '').trim().toUpperCase();
  const hasRealGameCode = romCode.length === 4 && romCode !== '----';

  // 1. Exact SHA-256 hash match from save-meta.json
  if (
    meta?.romSha256 &&
    rom.sha256 &&
    meta.romSha256.trim().toLowerCase() === rom.sha256.trim().toLowerCase()
  ) {
    return {
      rom,
      score: 1000,
      confidence: 'exact-hash',
      reason: 'Exact ROM SHA-256 hash match',
    };
  }

  // 2. Exact ROM ID match from save-meta.json
  if (meta?.romId && meta.romId === rom.id) {
    return {
      rom,
      score: 950,
      confidence: 'exact-id',
      reason: 'Exact ROM ID match',
    };
  }

  // 3. Exact filename stem match (case-insensitive)
  if (rawStem.length > 0 && rawStem === romFileStem) {
    return {
      rom,
      score: 900,
      confidence: 'exact-stem',
      reason: 'Exact filename match',
    };
  }

  // 4. Normalized filename stem match (ignores region tags, underscores, hyphens)
  if (saveNorm.length > 0 && saveNorm === romFileNorm) {
    return {
      rom,
      score: 820,
      confidence: 'normalized',
      reason: 'Normalized filename match',
    };
  }

  // 5. Normalized title match against filename or bundle metadata title
  if (saveNorm.length > 0 && romTitleNorm.length > 0 && saveNorm === romTitleNorm) {
    return {
      rom,
      score: 760,
      confidence: 'normalized',
      reason: 'ROM title match',
    };
  }
  if (metaTitleNorm.length > 0 && romTitleNorm.length > 0 && metaTitleNorm === romTitleNorm) {
    return {
      rom,
      score: 750,
      confidence: 'normalized',
      reason: 'Save metadata title match',
    };
  }

  // 6. Exact 4-char GBA game code in bundle metadata
  if (hasRealGameCode && meta?.gameCode && meta.gameCode.trim().toUpperCase() === romCode) {
    return {
      rom,
      score: 700,
      confidence: 'normalized',
      reason: `Game code match (${romCode})`,
    };
  }

  // 7. Compact normalized match (handles missing spaces, e.g. pokemonemerald vs pokemon emerald)
  if (
    saveCompact.length >= 5 &&
    ((romFileCompact.length >= 5 && saveCompact === romFileCompact) ||
      (romTitleCompact.length >= 5 && saveCompact === romTitleCompact))
  ) {
    return {
      rom,
      score: 680,
      confidence: 'normalized',
      reason: 'Normalized title/filename match',
    };
  }

  // 8. 4-char GBA game code token inside save filename
  if (hasRealGameCode && hasWordToken(saveNorm, romCode)) {
    return {
      rom,
      score: 640,
      confidence: 'fuzzy',
      reason: `Filename contains game code (${romCode})`,
    };
  }

  // 9. Prefix / substring match (handles 12-char truncated GBA header titles like "POKEMON EMER"
  //    against "pokemon_emerald.sav" or vice versa)
  if (saveCompact.length >= 5) {
    const candidatesToCompare = [romFileCompact, romTitleCompact].filter((c) => c.length >= 5);
    for (const target of candidatesToCompare) {
      if (target.startsWith(saveCompact) || saveCompact.startsWith(target)) {
        const shorter = Math.min(target.length, saveCompact.length);
        const longer = Math.max(target.length, saveCompact.length);
        const ratio = shorter / longer;
        if (ratio >= 0.55) {
          return {
            rom,
            score: Math.round(560 + ratio * 60),
            confidence: 'fuzzy',
            reason: 'Partial title/filename match',
          };
        }
      }
    }
  }

  // 10. High token overlap (e.g. "Pokemon Emerald" vs "Pokemon - Emerald Version")
  const saveTokens = tokenize(saveNorm);
  const romTokens = tokenize(romFileNorm || romTitleNorm);
  if (saveTokens.length >= 2 && romTokens.length >= 2) {
    const romSet = new Set(romTokens);
    let shared = 0;
    for (const tok of saveTokens) {
      if (romSet.has(tok)) shared += 1;
    }
    const recall = shared / saveTokens.length;
    const precision = shared / romTokens.length;
    if (shared >= 2 && recall >= 0.75 && precision >= 0.5) {
      return {
        rom,
        score: Math.round(550 + Math.min(recall, precision) * 50),
        confidence: 'fuzzy',
        reason: 'Shared title words',
      };
    }
  }

  return null;
}

/**
 * Matches a `.sav` file (or save-bundle `.zip`) against the user's ROM library.
 * Surfaces `ambiguous` when multiple ROMs tie closely so the user explicitly confirms,
 * and `unmatched` when no ROM meets the confidence threshold.
 */
export function matchSaveToLibraryRoms(
  input: SaveMatchInput,
  roms: ReadonlyArray<RomMetadata>,
): SaveMatchResult {
  if (roms.length === 0) {
    return {
      status: 'unmatched',
      bestRomId: null,
      confidence: null,
      reason: 'Your library has no ROMs yet. Import the game ROM first.',
      candidates: [],
    };
  }

  const scored: SaveMatchOption[] = [];
  for (const rom of roms) {
    const option = scoreRomForSave(input, rom);
    if (option) {
      scored.push(option);
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.rom.lastPlayedAt - a.rom.lastPlayedAt ||
      a.rom.title.localeCompare(b.rom.title),
  );

  if (scored.length === 0) {
    return {
      status: 'unmatched',
      bestRomId: null,
      confidence: null,
      reason: 'No automatic match found — choose a target game below.',
      candidates: [],
    };
  }

  const top = scored[0];
  const runnerUp = scored[1];

  const isExactUnique =
    (top.confidence === 'exact-hash' || top.confidence === 'exact-id') &&
    (!runnerUp || runnerUp.score < top.score);

  if (!isExactUnique && runnerUp && top.score - runnerUp.score <= 40) {
    return {
      status: 'ambiguous',
      bestRomId: null,
      confidence: top.confidence,
      reason: `Multiple games match "${input.fileName}" (${top.rom.title}, ${runnerUp.rom.title}). Please select the target game.`,
      candidates: scored,
    };
  }

  return {
    status: 'matched',
    bestRomId: top.rom.id,
    confidence: top.confidence,
    reason: top.reason,
    candidates: scored,
  };
}

/**
 * Validates, extracts (if `.zip`), parses header, deduplicates by ROM ID and SHA-256,
 * and stores a ROM in `StorageBackend`. Existing identical ROMs are cleanly skipped
 * without overwriting their play history or saves.
 */
export async function importRomWithDeduplication(params: {
  storage: StorageBackend;
  fileName: string;
  rawBytes: Uint8Array;
  extractRom: (rawBytes: Uint8Array) => Uint8Array;
  parseRomHeader: (romBytes: Uint8Array) => { gameTitle: string; gameCode: string };
  now?: number;
}): Promise<RomImportOutcome> {
  const { storage, fileName, rawBytes, extractRom, parseRomHeader } = params;

  const validation = validateRomOrZipBytes(rawBytes, fileName);
  if (!validation.valid) {
    return {
      status: 'error',
      fileName,
      error: validation.error ?? `Invalid ROM file: ${fileName}`,
    };
  }

  let romBytes: Uint8Array;
  let title: string;
  let gameCode: string;
  try {
    romBytes = extractRom(rawBytes);
    const header = parseRomHeader(romBytes);
    title = sanitizeRomTitle(header.gameTitle, fileName);
    gameCode = sanitizeGameCode(header.gameCode);
  } catch (err) {
    return {
      status: 'error',
      fileName,
      error: `Could not parse ROM "${fileName}": ${String(err)}`,
    };
  }

  const id = computeRomId(gameCode, romBytes);
  const digest = await sha256Hex(romBytes);

  // 1. Check exact ROM ID match first
  const existingById = await storage.getRom(id);
  if (existingById) {
    const existingBytes = new Uint8Array(existingById.bytes);
    const sameContent =
      (digest && existingById.sha256 && digest === existingById.sha256) ||
      bytesEqual(existingBytes, romBytes);
    if (sameContent) {
      return {
        status: 'duplicate',
        fileName,
        romId: existingById.id,
        title,
        gameCode,
        sha256: digest,
        existingTitle: existingById.title,
      };
    }
  }

  // 2. Check SHA-256 across library (handles legacy records without stored sha256 or ID differences)
  if (digest) {
    const existingList = await storage.listRoms();
    for (const meta of existingList) {
      if (meta.sha256 && meta.sha256 === digest) {
        return {
          status: 'duplicate',
          fileName,
          romId: meta.id,
          title,
          gameCode,
          sha256: digest,
          existingTitle: meta.title,
        };
      }
      if (!meta.sha256 && meta.size === romBytes.byteLength) {
        const full = await storage.getRom(meta.id);
        if (full) {
          const existingDigest = await sha256Hex(new Uint8Array(full.bytes));
          if (existingDigest && existingDigest === digest) {
            return {
              status: 'duplicate',
              fileName,
              romId: meta.id,
              title,
              gameCode,
              sha256: digest,
              existingTitle: meta.title,
            };
          }
        }
      }
    }
  }

  const addedAt = params.now ?? Date.now();
  await storage.saveRom({
    id,
    title,
    gameCode,
    fileName,
    bytes: romBytes,
    size: romBytes.byteLength,
    sha256: digest,
    addedAt,
    lastPlayedAt: 0,
  });

  return {
    status: 'imported',
    fileName,
    romId: id,
    title,
    gameCode,
    sha256: digest,
  };
}
