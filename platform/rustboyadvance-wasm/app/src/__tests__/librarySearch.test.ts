import { describe, expect, it } from 'vitest';
import {
  buildLibrarySearchFields,
  filterAndRankLibraryItems,
  normalizeSearchText,
  scoreLibraryItem,
} from '../librarySearch';

interface SampleRom {
  id: string;
  title: string;
  gameCode: string;
  customMeta?: {
    metadataTitle?: string | null;
    genre?: string | null;
  };
}

const SAMPLE_LIBRARY: SampleRom[] = [
  {
    id: 'azje',
    title: 'DRAGONBLSSWU',
    gameCode: 'AZJE',
    customMeta: {
      metadataTitle: 'Dragon Ball Z: Supersonic Warriors',
      genre: 'Fighting',
    },
  },
  {
    id: 'bpee',
    title: 'POKEMON EMER',
    gameCode: 'BPEE',
    customMeta: {
      metadataTitle: 'Pokémon Emerald Version',
      genre: 'RPG',
    },
  },
  {
    id: 'amte',
    title: 'METROID4USA',
    gameCode: 'AMTE',
    customMeta: {
      metadataTitle: 'Metroid Fusion',
      genre: 'Action-Adventure',
    },
  },
  {
    id: 'bzm',
    title: 'ZELDA MINISH',
    gameCode: 'BZME',
    customMeta: {
      metadataTitle: 'The Legend of Zelda: The Minish Cap',
      genre: 'Action-Adventure',
    },
  },
  {
    id: 'homebrew',
    title: 'PIXEL RACER DX',
    gameCode: 'HBRW',
    customMeta: {
      metadataTitle: null,
      genre: null,
    },
  },
];

function searchSample(query: string) {
  return filterAndRankLibraryItems(SAMPLE_LIBRARY, query, (rom) => ({
    metadataTitle: rom.customMeta?.metadataTitle ?? null,
    romTitle: rom.title,
    gameCode: rom.gameCode,
    genre: rom.customMeta?.genre ?? null,
  }));
}

describe('librarySearch', () => {
  it('normalizes diacritics, punctuation, and casing cleanly', () => {
    expect(normalizeSearchText('Pokémon: Emerald Version!')).toBe('pokemon emerald version');
    expect(normalizeSearchText('  Action-Adventure  ')).toBe('action adventure');
    expect(normalizeSearchText('')).toBe('');
    expect(normalizeSearchText(null)).toBe('');
  });

  it('matches word-boundary queries, acronyms, genres, game codes, and subsequences', () => {
    expect(searchSample('supersonic')[0]?.item.id).toBe('azje');
    expect(searchSample('dbz')[0]?.item.id).toBe('azje');
    expect(searchSample('fight')[0]?.item.id).toBe('azje');
    expect(searchSample('azje')[0]?.item.id).toBe('azje');
    expect(searchSample('pkmn')[0]?.item.id).toBe('bpee');
    expect(searchSample('pokemon')[0]?.item.id).toBe('bpee');
    expect(searchSample('dragonblsswu')[0]?.item.id).toBe('azje');
    expect(searchSample('pixel racer')[0]?.item.id).toBe('homebrew');
  });

  it('supports typo-tolerant fuzzy queries including adjacent transpositions', () => {
    expect(searchSample('supersonik')[0]?.item.id).toBe('azje');
    expect(searchSample('metorid')[0]?.item.id).toBe('amte');
    expect(searchSample('emrald')[0]?.item.id).toBe('bpee');
    expect(searchSample('fghting')[0]?.item.id).toBe('azje');
  });

  it('supports multi-term queries across different fields', () => {
    const matches = searchSample('dbz fight');
    expect(matches.map((m) => m.item.id)).toEqual(['azje']);

    const rpgPokemon = searchSample('pkmn rpg');
    expect(rpgPokemon.map((m) => m.item.id)).toEqual(['bpee']);
  });

  it('ranks exact > prefix > word-boundary > substring > acronym > subsequence > typo', () => {
    const exact = scoreLibraryItem('metroid', { metadataTitle: 'Metroid' });
    const prefix = scoreLibraryItem('metroid', { metadataTitle: 'Metroid Fusion' });
    const wordBoundary = scoreLibraryItem('metroid', { metadataTitle: 'Super Metroid Advance' });
    const substring = scoreLibraryItem('metroid', { metadataTitle: 'XMetroidX' });
    const acronym = scoreLibraryItem('dbz', { metadataTitle: 'Dragon Ball Z: Supersonic Warriors' });
    const subseq = scoreLibraryItem('pkmn', { metadataTitle: 'Pokémon Emerald Version' });
    const typo = scoreLibraryItem('metorid', { metadataTitle: 'Metroid Fusion' });

    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(wordBoundary);
    expect(wordBoundary).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(acronym);
    expect(acronym).toBeGreaterThan(subseq);
    expect(subseq).toBeGreaterThan(typo);
    expect(typo).toBeGreaterThan(0);
  });

  it('returns all items in original order when query is empty or cleared, and empty array on no match', () => {
    expect(searchSample('').map((m) => m.item.id)).toEqual(SAMPLE_LIBRARY.map((r) => r.id));
    expect(searchSample('   ').map((m) => m.item.id)).toEqual(SAMPLE_LIBRARY.map((r) => r.id));
    expect(searchSample('zzzznonexistent999')).toEqual([]);
  });

  it('hydrates search fields from bundled GameDB via buildLibrarySearchFields', () => {
    const fields = buildLibrarySearchFields({ title: 'METROID4USA', gameCode: 'AMTE' });
    expect(fields.metadataTitle).toBe('Metroid Fusion');
    expect(fields.genre).toBe('Action-Adventure');
    expect(fields.romTitle).toBe('METROID4USA');
    expect(fields.gameCode).toBe('AMTE');

    const unknownFields = buildLibrarySearchFields({ title: 'HOMEBREW', gameCode: 'Q99Z' });
    expect(unknownFields.metadataTitle).toBeNull();
    expect(unknownFields.genre).toBeNull();
    expect(unknownFields.romTitle).toBe('HOMEBREW');
  });
});
