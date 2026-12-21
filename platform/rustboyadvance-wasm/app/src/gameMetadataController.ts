import { type CoverArtFetcher } from './gameCoverFetcher';
import {
  getGbaRegionFromGameCode,
  lookupGameByCode,
  normalizeGameCode,
} from './gameDb';
import { type GameMetadataRecord, type StorageBackend } from './storage';

export type GameMetadataCoverState =
  | 'loading'
  | 'cached'
  | 'fetched'
  | 'offline'
  | 'not-found'
  | 'error';

export interface GameMetadataRomSummary {
  id: string;
  title: string;
  gameCode: string;
}

export interface GameMetadataViewState {
  open: boolean;
  romId: string | null;
  headerTitle: string;
  gameCode: string;
  region: string | null;
  matchType: 'exact' | 'regional-fallback' | 'none';
  title: string;
  year: number | null;
  genre: string | null;
  players: string | null;
  description: string | null;
  coverState: GameMetadataCoverState;
  coverObjectUrl: string | null;
  coverCachedOffline: boolean;
  fetchedAt: number | null;
  statusMessage: string | null;
  canRetry: boolean;
  busy: boolean;
}

export interface GameMetadataControllerOptions {
  storage: Pick<StorageBackend, 'getGameMetadata' | 'putGameMetadata'>;
  fetcher: CoverArtFetcher;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
  now?: () => number;
  onStateChange?: (state: GameMetadataViewState) => void;
  onCacheUpdated?: (romId: string) => void;
}

function createInitialState(): GameMetadataViewState {
  return {
    open: false,
    romId: null,
    headerTitle: '',
    gameCode: '----',
    region: null,
    matchType: 'none',
    title: '',
    year: null,
    genre: null,
    players: null,
    description: null,
    coverState: 'loading',
    coverObjectUrl: null,
    coverCachedOffline: false,
    fetchedAt: null,
    statusMessage: null,
    canRetry: false,
    busy: false,
  };
}

/**
 * Coordinates the per-game GameDB metadata sheet:
 * - Resolves bundled offline catalog metadata immediately from `gameCode`.
 * - Reads cached cover art from IndexedDB with ZERO network calls when present.
 * - Fetches cover art strictly on demand (first open when uncached, or explicit retry/refresh).
 * - Revokes Blob ObjectURLs cleanly on close, refresh, or ROM switch to prevent iOS Safari leaks.
 */
export class GameMetadataController {
  private readonly storage: Pick<StorageBackend, 'getGameMetadata' | 'putGameMetadata'>;
  private readonly fetcher: CoverArtFetcher;
  private readonly createObjectUrl: (blob: Blob) => string;
  private readonly revokeObjectUrl: (url: string) => void;
  private readonly now: () => number;
  private readonly onStateChange?: (state: GameMetadataViewState) => void;
  private readonly onCacheUpdated?: (romId: string) => void;

  private state: GameMetadataViewState = createInitialState();
  private activeRom: GameMetadataRomSummary | null = null;
  private activeObjectUrl: string | null = null;
  private openToken = 0;

  constructor(options: GameMetadataControllerOptions) {
    this.storage = options.storage;
    this.fetcher = options.fetcher;
    this.createObjectUrl = options.createObjectUrl ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectUrl = options.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
    this.now = options.now ?? (() => Date.now());
    this.onStateChange = options.onStateChange;
    this.onCacheUpdated = options.onCacheUpdated;
  }

  getState(): GameMetadataViewState {
    return { ...this.state };
  }

  private replaceObjectUrl(bytes: Uint8Array | null, mimeType: string | null): string | null {
    if (this.activeObjectUrl) {
      this.revokeObjectUrl(this.activeObjectUrl);
      this.activeObjectUrl = null;
    }
    if (!bytes || bytes.byteLength === 0) {
      return null;
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = this.createObjectUrl(new Blob([copy], { type: mimeType || 'image/png' }));
    this.activeObjectUrl = url;
    return url;
  }

  private emit(next: GameMetadataViewState): GameMetadataViewState {
    this.state = next;
    this.onStateChange?.({ ...next });
    return { ...next };
  }

  async openForRom(rom: GameMetadataRomSummary): Promise<GameMetadataViewState> {
    const token = ++this.openToken;
    this.activeRom = { ...rom };
    this.replaceObjectUrl(null, null);

    const normalizedCode = normalizeGameCode(rom.gameCode);
    const lookup = lookupGameByCode(normalizedCode);
    const region = lookup?.region ?? getGbaRegionFromGameCode(normalizedCode);

    const baseMetadata = {
      open: true,
      romId: rom.id,
      headerTitle: rom.title,
      gameCode: normalizedCode || rom.gameCode || '----',
      region,
      matchType: lookup ? lookup.matchType : ('none' as const),
      title: lookup ? lookup.entry.title : rom.title,
      year: lookup ? lookup.entry.year : null,
      genre: lookup ? lookup.entry.genre : null,
      players: lookup ? lookup.entry.players : null,
      description: lookup ? lookup.entry.description : null,
    };

    // Check IndexedDB cache first — zero network requests if cover art is already cached!
    let cached: GameMetadataRecord | null = null;
    try {
      cached = await this.storage.getGameMetadata(rom.id);
    } catch {
      cached = null;
    }

    if (token !== this.openToken) {
      return this.getState();
    }

    if (cached && cached.coverArtBytes && cached.coverArtBytes.byteLength > 0) {
      const url = this.replaceObjectUrl(cached.coverArtBytes, cached.coverArtMimeType);
      return this.emit({
        ...baseMetadata,
        coverState: 'cached',
        coverObjectUrl: url,
        coverCachedOffline: true,
        fetchedAt: cached.fetchedAt,
        statusMessage: 'Saved offline on this device.',
        canRetry: true,
        busy: false,
      });
    }

    // Show bundled GameDB metadata immediately while fetching cover art on demand.
    this.emit({
      ...baseMetadata,
      coverState: 'loading',
      coverObjectUrl: null,
      coverCachedOffline: false,
      fetchedAt: cached?.fetchedAt ?? null,
      statusMessage: 'Fetching cover art…',
      canRetry: false,
      busy: true,
    });

    return this.fetchAndPersistCover(rom, baseMetadata, lookup, token, false);
  }

  async retryOrRefresh(): Promise<GameMetadataViewState | null> {
    if (!this.state.open || !this.activeRom) {
      return null;
    }
    const rom = { ...this.activeRom };
    const token = ++this.openToken;
    const normalizedCode = normalizeGameCode(rom.gameCode);
    const lookup = lookupGameByCode(normalizedCode);
    const region = lookup?.region ?? getGbaRegionFromGameCode(normalizedCode);

    const hadCachedCover = this.state.coverCachedOffline && this.state.coverObjectUrl !== null;

    const baseMetadata = {
      open: true,
      romId: rom.id,
      headerTitle: rom.title,
      gameCode: normalizedCode || rom.gameCode || '----',
      region,
      matchType: lookup ? lookup.matchType : ('none' as const),
      title: lookup ? lookup.entry.title : rom.title,
      year: lookup ? lookup.entry.year : null,
      genre: lookup ? lookup.entry.genre : null,
      players: lookup ? lookup.entry.players : null,
      description: lookup ? lookup.entry.description : null,
    };

    this.emit({
      ...this.state,
      ...baseMetadata,
      coverState: hadCachedCover ? this.state.coverState : 'loading',
      statusMessage: hadCachedCover ? 'Refreshing cover art…' : 'Fetching cover art…',
      canRetry: false,
      busy: true,
    });

    return this.fetchAndPersistCover(rom, baseMetadata, lookup, token, hadCachedCover);
  }

  private async fetchAndPersistCover(
    rom: GameMetadataRomSummary,
    baseMetadata: Pick<
      GameMetadataViewState,
      | 'open'
      | 'romId'
      | 'headerTitle'
      | 'gameCode'
      | 'region'
      | 'matchType'
      | 'title'
      | 'year'
      | 'genre'
      | 'players'
      | 'description'
    >,
    lookup: ReturnType<typeof lookupGameByCode>,
    token: number,
    preserveExistingCoverOnFailure: boolean,
  ): Promise<GameMetadataViewState> {
    const result = await this.fetcher.fetchCoverArt({
      romId: rom.id,
      gameCode: rom.gameCode,
      headerTitle: rom.title,
      lookup,
    });

    if (result.status === 'ok' && result.bytes && result.mimeType) {
      const fetchedAt = this.now();
      const record: GameMetadataRecord = {
        romId: rom.id,
        gameCode: baseMetadata.gameCode,
        title: baseMetadata.title,
        year: baseMetadata.year,
        genre: baseMetadata.genre,
        players: baseMetadata.players,
        description: baseMetadata.description,
        source: lookup ? 'bundled' : 'header',
        coverArtBytes: result.bytes,
        coverArtMimeType: result.mimeType,
        coverArtUrl: result.url,
        fetchedAt,
      };
      try {
        await this.storage.putGameMetadata(record);
        this.onCacheUpdated?.(rom.id);
      } catch {
        // Non-fatal: still display the fetched image in the open modal if storage quota fails.
      }

      if (token !== this.openToken) {
        return this.getState();
      }

      const url = this.replaceObjectUrl(result.bytes, result.mimeType);
      return this.emit({
        ...baseMetadata,
        coverState: 'fetched',
        coverObjectUrl: url,
        coverCachedOffline: true,
        fetchedAt,
        statusMessage: 'Cover art cached for offline viewing.',
        canRetry: true,
        busy: false,
      });
    }

    if (token !== this.openToken) {
      return this.getState();
    }

    if (preserveExistingCoverOnFailure && this.state.coverObjectUrl) {
      const note =
        result.status === 'offline'
          ? 'Offline — kept your cached cover art.'
          : result.error || 'Could not refresh cover art; kept cached image.';
      return this.emit({
        ...this.state,
        ...baseMetadata,
        coverState: 'cached',
        statusMessage: note,
        canRetry: true,
        busy: false,
      });
    }

    if (result.status === 'offline') {
      return this.emit({
        ...baseMetadata,
        coverState: 'offline',
        coverObjectUrl: null,
        coverCachedOffline: false,
        fetchedAt: null,
        statusMessage: lookup
          ? 'You appear to be offline. Bundled game info is shown; tap Retry when online to fetch cover art.'
          : 'You appear to be offline. Local ROM header info is shown; tap Retry when online to fetch cover art.',
        canRetry: true,
        busy: false,
      });
    }

    if (result.status === 'not-found') {
      return this.emit({
        ...baseMetadata,
        coverState: 'not-found',
        coverObjectUrl: null,
        coverCachedOffline: false,
        fetchedAt: null,
        statusMessage: lookup
          ? 'Cover art was not found in libretro-thumbnails for this game.'
          : 'This game is not in the bundled catalog and no matching cover art was found.',
        canRetry: true,
        busy: false,
      });
    }

    return this.emit({
      ...baseMetadata,
      coverState: 'error',
      coverObjectUrl: null,
      coverCachedOffline: false,
      fetchedAt: null,
      statusMessage: result.error || 'Failed to load cover art. Tap Retry to try again.',
      canRetry: true,
      busy: false,
    });
  }

  close(): void {
    this.openToken++;
    this.activeRom = null;
    this.replaceObjectUrl(null, null);
    if (this.state.open) {
      this.emit(createInitialState());
    }
  }

  dispose(): void {
    this.close();
  }
}
