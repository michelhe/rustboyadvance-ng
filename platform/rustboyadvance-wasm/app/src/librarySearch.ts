import { type GameDbLookupResult, lookupGameByCode } from './gameDb';
import { type RomMetadata } from './storage';

export interface LibrarySearchFields {
  metadataTitle?: string | null;
  romTitle?: string | null;
  gameCode?: string | null;
  genre?: string | null;
}

export interface LibrarySearchMatch<T> {
  item: T;
  score: number;
}

/**
 * Normalizes text for case-insensitive, diacritic-insensitive search matching.
 * Example: "Pokémon: Emerald Version" -> "pokemon emerald version".
 */
export function normalizeSearchText(input: string | null | undefined): string {
  if (!input) return '';
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Optimal string alignment (Damerau-Levenshtein) distance with an early-exit cap.
 * Treats adjacent character transpositions (e.g. "metorid" <-> "metroid") as 1 edit.
 */
function damerauLevenshteinBounded(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;

  let prevPrev = new Uint16Array(n + 1);
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);

  for (let j = 0; j <= n; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);

    for (let j = 1; j <= n; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = prev[j] + 1; // deletion
      const ins = curr[j - 1] + 1; // insertion
      if (ins < val) val = ins;
      const sub = prev[j - 1] + cost; // substitution
      if (sub < val) val = sub;

      if (
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === cb
      ) {
        const trans = prevPrev[j - 2] + 1;
        if (trans < val) val = trans;
      }

      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }

    if (rowMin > maxDist) return maxDist + 1;

    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n];
}

/**
 * Checks whether `query` is an ordered subsequence of `target` and returns
 * a quality score in [350, 420], or 0 when no meaningful subsequence exists.
 */
function scoreSubsequence(query: string, words: readonly string[], compactTarget: string): number {
  if (query.length < 2 || query.length > compactTarget.length) return 0;

  // 1. Prefer an ordered subsequence inside a single word (e.g. "pkmn" in "pokemon").
  let bestWordScore = 0;
  for (const word of words) {
    if (query.length > word.length) continue;
    let qi = 0;
    let firstIdx = -1;
    let lastIdx = -1;
    let consecutive = 0;
    let prevMatchIdx = -2;

    for (let wi = 0; wi < word.length && qi < query.length; wi++) {
      if (word[wi] === query[qi]) {
        if (firstIdx === -1) firstIdx = wi;
        lastIdx = wi;
        if (wi === prevMatchIdx + 1) consecutive++;
        prevMatchIdx = wi;
        qi++;
      }
    }

    if (qi === query.length) {
      const span = lastIdx - firstIdx + 1;
      const density = query.length / span;
      // Reject ultra-sparse single-word matches unless query starts the word
      if (firstIdx === 0 || density >= 0.45) {
        const startBonus = firstIdx === 0 ? 28 : 0;
        const densityBonus = Math.round(density * 26);
        const consecBonus = Math.min(16, consecutive * 4);
        const score = Math.min(420, 355 + startBonus + densityBonus + consecBonus);
        if (score > bestWordScore) bestWordScore = score;
      }
    }
  }
  if (bestWordScore > 0) return bestWordScore;

  // 2. Cross-word subsequence (e.g. "pkmne" in "pokemon emerald", "dbzsw" in "dragon ball z ...").
  // Build word-start lookup over the compact string.
  const wordStartFlags = new Uint8Array(compactTarget.length);
  let cursor = 0;
  for (const w of words) {
    if (cursor < compactTarget.length) {
      wordStartFlags[cursor] = 1;
    }
    cursor += w.length;
  }

  let qi = 0;
  let firstIdx = -1;
  let lastIdx = -1;
  let wordStartHits = 0;
  let consecutive = 0;
  let prevMatchIdx = -2;

  for (let ti = 0; ti < compactTarget.length && qi < query.length; ti++) {
    if (compactTarget[ti] === query[qi]) {
      if (firstIdx === -1) firstIdx = ti;
      lastIdx = ti;
      if (wordStartFlags[ti] === 1) wordStartHits++;
      if (ti === prevMatchIdx + 1) consecutive++;
      prevMatchIdx = ti;
      qi++;
    }
  }

  if (qi !== query.length) return 0;

  const span = lastIdx - firstIdx + 1;
  const density = query.length / span;
  const anchored = wordStartHits >= 2 || (wordStartHits >= 1 && consecutive >= 1);
  if (!anchored && density < 0.5) return 0;
  if (span > Math.max(query.length * 4, 12) && wordStartHits < Math.ceil(query.length * 0.6)) {
    return 0;
  }

  const score =
    350 +
    Math.min(25, wordStartHits * 8) +
    Math.min(20, consecutive * 5) +
    Math.round(density * 20);
  return Math.min(415, score);
}

/**
 * Scores a normalized single-token or multi-word query against one normalized field value.
 *
 * Non-overlapping tier bands (before gentle field weights of 0.98..1.06):
 * - Exact match:            1000
 * - Full-field prefix:       840..880
 * - Word-boundary match:     700..760
 * - Substring match:         580..620
 * - Word-initials / acronym: 480..520
 * - Ordered subsequence:     350..420
 * - Typo-tolerant edit dist: 200..290
 */
function scoreNormalizedQueryAgainstField(normalizedQuery: string, normalizedField: string): number {
  if (!normalizedQuery || !normalizedField) return 0;

  const compactQuery = normalizedQuery.replace(/\s+/g, '');
  const compactField = normalizedField.replace(/\s+/g, '');
  if (!compactQuery || !compactField) return 0;

  // Tier 1: Exact match
  if (normalizedField === normalizedQuery || compactField === compactQuery) {
    return 1000;
  }

  // Tier 2: Full-field prefix match
  if (normalizedField.startsWith(normalizedQuery) || compactField.startsWith(compactQuery)) {
    const coverage = Math.min(1, compactQuery.length / compactField.length);
    return 840 + Math.round(coverage * 40);
  }

  const words = normalizedField.split(' ').filter(Boolean);

  // Tier 3: Word-boundary exact word or word-prefix match (e.g. "supersonic" in "Dragon Ball Z: Supersonic Warriors")
  let bestWordBoundary = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === normalizedQuery) {
      const posBonus = Math.max(0, 12 - i * 2);
      bestWordBoundary = Math.max(bestWordBoundary, 748 + posBonus);
    } else if (word.startsWith(normalizedQuery)) {
      const coverage = Math.min(1, normalizedQuery.length / word.length);
      const posBonus = Math.max(0, 8 - i * 2);
      bestWordBoundary = Math.max(bestWordBoundary, 700 + Math.round(coverage * 34) + posBonus);
    }
  }
  // Also allow multi-word query starting at any word boundary (e.g. "supersonic warriors")
  if (normalizedQuery.includes(' ')) {
    const idx = normalizedField.indexOf(` ${normalizedQuery}`);
    if (idx !== -1) {
      const coverage = Math.min(1, normalizedQuery.length / normalizedField.length);
      bestWordBoundary = Math.max(bestWordBoundary, 720 + Math.round(coverage * 30));
    }
  }
  if (bestWordBoundary > 0) return bestWordBoundary;

  // Tier 4: Substring match anywhere in normalized or compact field
  const subIdx = normalizedField.indexOf(normalizedQuery);
  const compactSubIdx = subIdx === -1 ? compactField.indexOf(compactQuery) : subIdx;
  if (compactSubIdx !== -1) {
    const coverage = Math.min(1, compactQuery.length / compactField.length);
    const earlyBonus = Math.max(0, 15 - Math.floor(compactSubIdx / 2));
    return 580 + Math.round(coverage * 25) + earlyBonus;
  }

  // Tier 5: Acronym / word-initials match (e.g. "dbz" -> "Dragon Ball Z: Supersonic Warriors")
  if (words.length >= 2 && compactQuery.length >= 2 && !normalizedQuery.includes(' ')) {
    const initials = words.map((w) => w[0]).join('');
    if (initials === compactQuery) return 520;
    if (initials.startsWith(compactQuery)) return 505;
    if (initials.includes(compactQuery)) return 485;
  }

  // Tier 6: Ordered subsequence match (e.g. "pkmn" -> "Pokémon Emerald Version")
  if (!normalizedQuery.includes(' ')) {
    const subseqScore = scoreSubsequence(compactQuery, words, compactField);
    if (subseqScore > 0) return subseqScore;
  }

  // Tier 7: Typo-tolerant Damerau-Levenshtein match on words (and word prefixes)
  if (!normalizedQuery.includes(' ') && compactQuery.length >= 4) {
    const maxDist = compactQuery.length >= 7 ? 2 : 1;
    let bestDist = maxDist + 1;
    let bestWordLenDiff = 99;

    for (const word of words) {
      if (word.length < 3) continue;
      // Full word distance
      const dFull = damerauLevenshteinBounded(compactQuery, word, maxDist);
      if (dFull < bestDist || (dFull === bestDist && Math.abs(word.length - compactQuery.length) < bestWordLenDiff)) {
        bestDist = dFull;
        bestWordLenDiff = Math.abs(word.length - compactQuery.length);
      }

      // Prefix distance for partial typo'd words (e.g. "suprson" vs "supersonic")
      if (word.length > compactQuery.length) {
        const prefixSlice = word.slice(0, compactQuery.length);
        const dPrefix = damerauLevenshteinBounded(compactQuery, prefixSlice, maxDist);
        if (dPrefix < bestDist) {
          bestDist = dPrefix;
          bestWordLenDiff = word.length - compactQuery.length;
        }
      }
    }

    // Also allow typo match against compact single-token header titles (e.g. "dragonblsswu")
    if (words.length === 1 && compactField.length >= 4 && compactField.length <= 20) {
      const sliceLen = Math.min(compactField.length, compactQuery.length + 1);
      const dCompact = damerauLevenshteinBounded(compactQuery, compactField.slice(0, sliceLen), maxDist);
      if (dCompact < bestDist) {
        bestDist = dCompact;
        bestWordLenDiff = Math.abs(compactField.length - compactQuery.length);
      }
    }

    if (bestDist <= maxDist) {
      const base = bestDist === 1 ? 275 : 220;
      const lenPenalty = Math.min(18, bestWordLenDiff * 2);
      return Math.max(200, base - lenPenalty);
    }
  }

  return 0;
}

const FIELD_WEIGHTS: ReadonlyArray<{ key: keyof LibrarySearchFields; weight: number }> = [
  { key: 'metadataTitle', weight: 1.06 },
  { key: 'gameCode', weight: 1.04 },
  { key: 'romTitle', weight: 1.0 },
  { key: 'genre', weight: 0.98 },
];

function scoreSingleQueryAcrossFields(
  normalizedQuery: string,
  normalizedFields: ReadonlyArray<{ value: string; weight: number }>,
): number {
  let best = 0;
  for (const field of normalizedFields) {
    if (!field.value) continue;
    const raw = scoreNormalizedQueryAgainstField(normalizedQuery, field.value);
    if (raw > 0) {
      const weighted = Math.round(raw * field.weight);
      if (weighted > best) best = weighted;
    }
  }
  return best;
}

/**
 * Computes a relevance score for a library item against a user search query.
 * Returns 0 when the item does not match; higher scores indicate stronger matches.
 * Empty / whitespace-only queries return 1 so callers can treat them as matching everything.
 */
export function scoreLibraryItem(query: string, fields: LibrarySearchFields): number {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return 1;

  const normalizedFields: Array<{ value: string; weight: number }> = [];
  for (const { key, weight } of FIELD_WEIGHTS) {
    const val = normalizeSearchText(fields[key]);
    if (val) {
      normalizedFields.push({ value: val, weight });
    }
  }
  if (normalizedFields.length === 0) return 0;

  // First try matching the full normalized query directly (handles exact/prefix phrases best).
  const fullPhraseScore = scoreSingleQueryAcrossFields(normalizedQuery, normalizedFields);

  const tokens = normalizedQuery.split(' ').filter(Boolean);
  if (tokens.length <= 1) {
    return fullPhraseScore;
  }

  // Multi-term query (e.g. "dbz fight" or "pokemon rpg"): every token must match at least one field.
  let tokenScoreSum = 0;
  for (const token of tokens) {
    const tokenScore = scoreSingleQueryAcrossFields(token, normalizedFields);
    if (tokenScore === 0) {
      // Allow full phrase match if compact concatenation matched (e.g. "dragon ball" -> "dragonblsswu")
      return fullPhraseScore;
    }
    tokenScoreSum += tokenScore;
  }

  const avgTokenScore = Math.round(tokenScoreSum / tokens.length);
  return Math.max(fullPhraseScore, avgTokenScore);
}

/**
 * Extracts normalized search fields for a ROM using bundled GameDB metadata when available.
 */
export function buildLibrarySearchFields(
  rom: Pick<RomMetadata, 'title' | 'gameCode'>,
  lookup?: GameDbLookupResult | null,
): LibrarySearchFields {
  const resolvedLookup = lookup !== undefined ? lookup : lookupGameByCode(rom.gameCode);
  return {
    metadataTitle: resolvedLookup?.entry.title ?? null,
    romTitle: rom.title,
    gameCode: rom.gameCode,
    genre: resolvedLookup?.entry.genre ?? null,
  };
}

/**
 * Filters and ranks library items by fuzzy search relevance while preserving
 * the original input order as a deterministic tie-breaker.
 */
export function filterAndRankLibraryItems<T>(
  items: readonly T[],
  query: string,
  getFields: (item: T) => LibrarySearchFields,
): LibrarySearchMatch<T>[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) {
    return items.map((item) => ({ item, score: 1 }));
  }

  const scored: Array<{ item: T; score: number; index: number }> = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const score = scoreLibraryItem(normalizedQuery, getFields(item));
    if (score > 0) {
      scored.push({ item, score, index });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(({ item, score }) => ({ item, score }));
}
