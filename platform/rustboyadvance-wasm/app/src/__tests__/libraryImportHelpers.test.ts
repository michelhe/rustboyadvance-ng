import { describe, expect, it } from 'vitest';
import {
  importRomWithDeduplication,
  matchSaveToLibraryRoms,
  normalizeMatchKey,
} from '../libraryImportHelpers';
import { GBA_HEADER_FIXED_VALUE, GBA_HEADER_FIXED_VALUE_OFFSET } from '../romUtils';
import { MemoryStorage, type RomMetadata } from '../storage';

function makeValidGbaRom(seed: number, size = 1024): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytes[i] = (i * 31 + seed) & 0xff;
  }
  bytes[GBA_HEADER_FIXED_VALUE_OFFSET] = GBA_HEADER_FIXED_VALUE;
  return bytes;
}

function makeRomMeta(overrides: Partial<RomMetadata>): RomMetadata {
  return {
    id: 'TEST-0001',
    title: 'TEST GAME',
    gameCode: 'TEST',
    fileName: 'Test Game (USA).gba',
    size: 4 * 1024 * 1024,
    sha256: null,
    addedAt: 1000,
    lastPlayedAt: 2000,
    hasSave: false,
    saveUpdatedAt: null,
    saveScreenshotPng: null,
    saveScreenshotWidth: null,
    saveScreenshotHeight: null,
    saveScreenshotUpdatedAt: null,
    hasPreOverwriteBackup: false,
    preOverwriteBackupAt: null,
    coverArtBytes: null,
    coverArtMimeType: null,
    gameMetadataFetchedAt: null,
    ...overrides,
  };
}

describe('ROM deduplication & .sav library matching', () => {
  it('imports a valid ROM once and skips duplicates by ROM ID or SHA-256 without overwriting', async () => {
    const storage = new MemoryStorage();
    const romBytes = makeValidGbaRom(42, 2048);

    const first = await importRomWithDeduplication({
      storage,
      fileName: 'Pokemon Emerald (USA).gba',
      rawBytes: romBytes,
      extractRom: (b) => b,
      parseRomHeader: () => ({ gameTitle: 'POKEMON EMER', gameCode: 'BPEE' }),
      now: 12345,
    });
    expect(first.status).toBe('imported');
    expect(first.title).toBe('POKEMON EMER');
    expect(first.sha256).toBeTruthy();

    // Update lastPlayedAt so we can verify duplicate import does not clobber metadata
    await storage.touchRomLastPlayed(first.romId!, 99999);

    // Re-importing the same ROM under a different filename is detected as a duplicate
    const second = await importRomWithDeduplication({
      storage,
      fileName: 'emerald_copy_from_files.gba',
      rawBytes: romBytes.slice(),
      extractRom: (b) => b,
      parseRomHeader: () => ({ gameTitle: 'POKEMON EMER', gameCode: 'BPEE' }),
      now: 55555,
    });
    expect(second.status).toBe('duplicate');
    expect(second.existingTitle).toBe('POKEMON EMER');

    const stored = await storage.getRom(first.romId!);
    expect(stored?.lastPlayedAt).toBe(99999);
    expect(stored?.fileName).toBe('Pokemon Emerald (USA).gba');

    // A genuinely different ROM imports cleanly
    const otherBytes = makeValidGbaRom(99, 2048);
    const third = await importRomWithDeduplication({
      storage,
      fileName: 'Metroid Fusion.gba',
      rawBytes: otherBytes,
      extractRom: (b) => b,
      parseRomHeader: () => ({ gameTitle: 'METROID4USA', gameCode: 'AMTE' }),
    });
    expect(third.status).toBe('imported');
    expect(await storage.listRoms()).toHaveLength(2);
  });

  it('deduplicates against legacy ROM records that had no stored sha256 field', async () => {
    const storage = new MemoryStorage();
    const romBytes = makeValidGbaRom(7, 1024);

    // Seed legacy record with a different ID and sha256 = undefined
    await storage.saveRom({
      id: 'LEGACY-ID',
      title: 'LEGACY ROM',
      gameCode: 'LGCY',
      fileName: 'legacy.gba',
      bytes: romBytes,
      size: romBytes.byteLength,
      addedAt: 100,
      lastPlayedAt: 500,
    });

    const dup = await importRomWithDeduplication({
      storage,
      fileName: 'reimported.gba',
      rawBytes: romBytes.slice(),
      extractRom: (b) => b,
      parseRomHeader: () => ({ gameTitle: 'DIFFERENT', gameCode: 'DIFF' }),
    });
    expect(dup.status).toBe('duplicate');
    expect(dup.existingTitle).toBe('LEGACY ROM');
  });

  it('matches .sav files by exact hash, exact stem, normalized filename/title, ambiguous ties, and unmatched', () => {
    const roms: RomMetadata[] = [
      makeRomMeta({
        id: 'BPEE-1111',
        title: 'POKEMON EMER',
        gameCode: 'BPEE',
        fileName: 'Pokemon - Emerald Version (USA, Europe).gba',
        sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
      makeRomMeta({
        id: 'AMTE-2222',
        title: 'METROID4USA',
        gameCode: 'AMTE',
        fileName: 'Metroid Fusion (USA).gba',
        sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      }),
    ];

    // 1. Exact SHA-256 hash from save-meta.json wins even if filename is completely renamed
    const byHash = matchSaveToLibraryRoms(
      {
        fileName: 'backup_2026_final.sav',
        bundleMeta: {
          romSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      },
      roms,
    );
    expect(byHash.status).toBe('matched');
    expect(byHash.bestRomId).toBe('BPEE-1111');
    expect(byHash.confidence).toBe('exact-hash');

    // 2. Exact filename stem
    const byExactStem = matchSaveToLibraryRoms(
      { fileName: 'Metroid Fusion (USA).sav' },
      roms,
    );
    expect(byExactStem.status).toBe('matched');
    expect(byExactStem.bestRomId).toBe('AMTE-2222');
    expect(byExactStem.confidence).toBe('exact-stem');

    // 3. Normalized filename stem (ignores region tags, underscores, hyphens)
    const byNormalized = matchSaveToLibraryRoms(
      { fileName: 'metroid_fusion.sav' },
      roms,
    );
    expect(byNormalized.status).toBe('matched');
    expect(byNormalized.bestRomId).toBe('AMTE-2222');
    expect(byNormalized.confidence).toBe('normalized');

    // 4. Truncated GBA header title match ("POKEMON_EMER.sav" -> "POKEMON EMER")
    const byTitle = matchSaveToLibraryRoms({ fileName: 'POKEMON_EMER.sav' }, roms);
    expect(byTitle.status).toBe('matched');
    expect(byTitle.bestRomId).toBe('BPEE-1111');

    // 5. Ambiguous match when two ROM variants normalize identically
    const ambiguousRoms: RomMetadata[] = [
      makeRomMeta({
        id: 'BPEE-USA',
        title: 'POKEMON EMER',
        gameCode: 'BPEE',
        fileName: 'Pokemon Emerald (USA).gba',
      }),
      makeRomMeta({
        id: 'BPEE-EUR',
        title: 'POKEMON EMER',
        gameCode: 'BPEE',
        fileName: 'Pokemon Emerald (Europe).gba',
      }),
    ];
    const ambig = matchSaveToLibraryRoms({ fileName: 'pokemon_emerald.sav' }, ambiguousRoms);
    expect(ambig.status).toBe('ambiguous');
    expect(ambig.bestRomId).toBeNull();
    expect(ambig.candidates).toHaveLength(2);

    // 6. Completely unrelated save -> unmatched
    const unmatched = matchSaveToLibraryRoms({ fileName: 'golden_sun_the_lost_age.sav' }, roms);
    expect(unmatched.status).toBe('unmatched');
    expect(unmatched.bestRomId).toBeNull();
  });

  it('normalizes extensions and region tags cleanly', () => {
    expect(normalizeMatchKey('Pokemon - Emerald (USA) [!]_save.zip')).toBe('pokemon emerald');
    expect(normalizeMatchKey('folder/Advance_Wars_2.gba.sav')).toBe('advance wars 2');
  });
});
