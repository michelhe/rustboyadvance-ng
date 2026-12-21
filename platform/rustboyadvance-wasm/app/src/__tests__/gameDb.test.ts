import { describe, expect, it } from 'vitest';
import {
  buildLibretroCoverCandidates,
  getGameDbCatalogSize,
  getGbaRegionFromGameCode,
  lookupGameByCode,
  normalizeGameCode,
  sanitizeLibretroName,
} from '../gameDb';
import { GAME_DB_CATALOG_ROWS } from '../gameDbCatalog';

describe('bundled GBA GameDB catalog & lookup', () => {
  it('ships a compact curated catalog with unique 4-char codes and zero 3-char prefix collisions', () => {
    const count = getGameDbCatalogSize();
    expect(count).toBeGreaterThanOrEqual(150);
    expect(count).toBeLessThanOrEqual(320);

    const codes = new Set<string>();
    const prefixes = new Set<string>();
    for (const [code, title, year, genre, players, desc, libretroName] of GAME_DB_CATALOG_ROWS) {
      expect(code).toMatch(/^[A-Z0-9]{4}$/);
      expect(codes.has(code)).toBe(false);
      codes.add(code);

      const prefix = code.slice(0, 3);
      expect(prefixes.has(prefix)).toBe(false);
      prefixes.add(prefix);

      expect(title.trim().length).toBeGreaterThan(0);
      expect(year).toBeGreaterThanOrEqual(2001);
      expect(year).toBeLessThanOrEqual(2008);
      expect(genre.trim().length).toBeGreaterThan(0);
      expect(players.trim().length).toBeGreaterThan(0);
      expect(desc.trim().length).toBeGreaterThan(15);
      expect(libretroName).toBe(sanitizeLibretroName(libretroName));
    }
  });

  it('resolves exact 4-character game codes including case/whitespace/NUL normalization', () => {
    const exact = lookupGameByCode('bpee\0 ');
    expect(exact).not.toBeNull();
    expect(exact?.matchType).toBe('exact');
    expect(exact?.requestedCode).toBe('BPEE');
    expect(exact?.region).toBe('USA');
    expect(exact?.entry.title).toBe('Pokémon Emerald Version');
    expect(exact?.entry.year).toBe(2005);
    expect(exact?.entry.libretroName).toBe('Pokemon - Emerald Version (USA, Europe)');

    const jpOnly = lookupGameByCode('A3UJ');
    expect(jpOnly?.matchType).toBe('exact');
    expect(jpOnly?.region).toBe('Japan');
    expect(jpOnly?.entry.title).toBe('Mother 3');
  });

  it('falls back cleanly to 3-character title code for regional variants', () => {
    const euEmerald = lookupGameByCode('BPEP');
    expect(euEmerald).not.toBeNull();
    expect(euEmerald?.matchType).toBe('regional-fallback');
    expect(euEmerald?.requestedCode).toBe('BPEP');
    expect(euEmerald?.region).toBe('Europe');
    expect(euEmerald?.entry.gameCode).toBe('BPEE');
    expect(euEmerald?.entry.title).toBe('Pokémon Emerald Version');

    const jpMetroid = lookupGameByCode('AMTJ');
    expect(jpMetroid?.matchType).toBe('regional-fallback');
    expect(jpMetroid?.region).toBe('Japan');
    expect(jpMetroid?.entry.title).toBe('Metroid Fusion');

    const euFireEmblem = lookupGameByCode('AE7X');
    expect(euFireEmblem?.matchType).toBe('regional-fallback');
    expect(euFireEmblem?.region).toBe('Europe');
    expect(euFireEmblem?.entry.title).toBe('Fire Emblem');
  });

  it('returns null for unknown or invalid game codes', () => {
    expect(lookupGameByCode('ZZZZ')).toBeNull();
    expect(lookupGameByCode('----')).toBeNull();
    expect(lookupGameByCode('')).toBeNull();
    expect(lookupGameByCode('ABC')).toBeNull();
    expect(normalizeGameCode('amte\0')).toBe('AMTE');
    expect(normalizeGameCode('??!!')).toBe('');
  });

  it('maps GBA 4th-character region codes accurately', () => {
    expect(getGbaRegionFromGameCode('AMTE')).toBe('USA');
    expect(getGbaRegionFromGameCode('AMTP')).toBe('Europe');
    expect(getGbaRegionFromGameCode('AMTJ')).toBe('Japan');
    expect(getGbaRegionFromGameCode('AGSF')).toBe('France');
    expect(getGbaRegionFromGameCode('AGSD')).toBe('Germany');
    expect(getGbaRegionFromGameCode('AGSS')).toBe('Spain');
    expect(getGbaRegionFromGameCode('AGSI')).toBe('Italy');
    expect(getGbaRegionFromGameCode('----')).toBeNull();
  });

  it('applies libretro filename sanitization replacing &*/:`<>?\\|" with underscores', () => {
    expect(sanitizeLibretroName('Mario & Luigi - Superstar Saga (USA)')).toBe(
      'Mario _ Luigi - Superstar Saga (USA)',
    );
    expect(sanitizeLibretroName('Test: A/B*C`D<E>F?G\\H|I"J')).toBe(
      'Test_ A_B_C_D_E_F_G_H_I_J',
    );
  });

  it('builds sanitized cover candidates for catalog matches and unknown-game header fallbacks', () => {
    const known = buildLibretroCoverCandidates({ gameCode: 'A88E' });
    expect(known[0]).toBe('Mario _ Luigi - Superstar Saga (USA)');

    const unknownUsa = buildLibretroCoverCandidates({
      gameCode: 'Q99E',
      headerTitle: 'ASTRO_QUEST',
    });
    expect(unknownUsa[0]).toBe('Astro Quest (USA)');
    expect(unknownUsa).toContain('Astro Quest (USA, Europe)');

    const unknownJp = buildLibretroCoverCandidates({
      gameCode: 'Q99J',
      headerTitle: 'STAR BLADE',
    });
    expect(unknownJp[0]).toBe('Star Blade (Japan)');

    // Generic or empty header title produces no spurious candidates
    expect(
      buildLibretroCoverCandidates({ gameCode: '----', headerTitle: 'Untitled GBA ROM' }),
    ).toEqual([]);
  });
});
