import { describe, expect, it, vi } from 'vitest';
import { CoverArtFetcher } from '../gameCoverFetcher';
import {
  GameMetadataController,
  type GameMetadataViewState,
} from '../gameMetadataController';
import { MemoryStorage } from '../storage';

const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const VALID_PNG_2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 1, 1, 1]);

function makePngResponse(bytes: Uint8Array = VALID_PNG): Response {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Response(copy.buffer, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  });
}

describe('GameMetadataController (on-demand fetch, offline cache, ObjectURL cleanup)', () => {
  it('shows bundled GameDB metadata immediately, fetches cover once, caches offline, and reopens with zero fetch calls', async () => {
    const storage = new MemoryStorage();
    await storage.saveRom({
      id: 'AMTE-1',
      title: 'METROID4USA',
      gameCode: 'AMTE',
      fileName: 'fusion.gba',
      bytes: new Uint8Array([1, 2, 3, 4]),
      size: 4,
      addedAt: 100,
      lastPlayedAt: 200,
    });

    let online = true;
    const fetchMock = vi.fn<typeof fetch>(async () => makePngResponse(VALID_PNG));
    const fetcher = new CoverArtFetcher({
      fetchImpl: fetchMock,
      isOnline: () => online,
    });

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const transitions: GameMetadataViewState[] = [];
    const onCacheUpdated = vi.fn<(romId: string) => void>();

    const controller = new GameMetadataController({
      storage,
      fetcher,
      now: () => 50000,
      createObjectUrl: () => {
        const url = `blob:mock-${createdUrls.length + 1}`;
        createdUrls.push(url);
        return url;
      },
      revokeObjectUrl: (url) => {
        revokedUrls.push(url);
      },
      onStateChange: (s) => transitions.push(s),
      onCacheUpdated,
    });

    // Zero network requests before the user taps the metadata button
    expect(fetchMock).not.toHaveBeenCalled();

    // 1. First tap -> shows bundled metadata immediately while loading, then fetches once & caches
    const finalState = await controller.openForRom({
      id: 'AMTE-1',
      title: 'METROID4USA',
      gameCode: 'AMTE',
    });

    expect(transitions[0].title).toBe('Metroid Fusion');
    expect(transitions[0].year).toBe(2002);
    expect(transitions[0].coverState).toBe('loading');
    expect(finalState.coverState).toBe('fetched');
    expect(finalState.coverCachedOffline).toBe(true);
    expect(finalState.coverObjectUrl).toBe('blob:mock-1');
    expect(finalState.fetchedAt).toBe(50000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onCacheUpdated).toHaveBeenCalledWith('AMTE-1');

    // Closing revokes the ObjectURL cleanly
    controller.close();
    expect(revokedUrls).toEqual(['blob:mock-1']);
    expect(controller.getState().open).toBe(false);

    // 2. Go offline and reopen -> reads from IndexedDB with ZERO network calls!
    online = false;
    const cachedState = await controller.openForRom({
      id: 'AMTE-1',
      title: 'METROID4USA',
      gameCode: 'AMTE',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1); // still 1 — zero new fetches!
    expect(cachedState.coverState).toBe('cached');
    expect(cachedState.coverCachedOffline).toBe(true);
    expect(cachedState.coverObjectUrl).toBe('blob:mock-2');
    expect(cachedState.title).toBe('Metroid Fusion');

    // 3. Explicit Refresh while offline preserves the cached cover image gracefully
    const offlineRefreshState = await controller.retryOrRefresh();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(offlineRefreshState?.coverState).toBe('cached');
    expect(offlineRefreshState?.coverObjectUrl).toBe('blob:mock-2');
    expect(offlineRefreshState?.statusMessage).toContain('Offline');

    // 4. Back online -> explicit Refresh replaces cover and revokes previous ObjectURL
    online = true;
    fetchMock.mockImplementationOnce(async () => makePngResponse(VALID_PNG_2));
    const refreshedState = await controller.retryOrRefresh();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshedState?.coverObjectUrl).toBe('blob:mock-3');
    expect(revokedUrls).toEqual(['blob:mock-1', 'blob:mock-2']);

    controller.dispose();
    expect(revokedUrls).toEqual(['blob:mock-1', 'blob:mock-2', 'blob:mock-3']);
  });

  it('handles offline uncached ROM gracefully by displaying bundled info and friendly offline note', async () => {
    const storage = new MemoryStorage();
    const fetchMock = vi.fn<typeof fetch>();
    const fetcher = new CoverArtFetcher({
      fetchImpl: fetchMock,
      isOnline: () => false,
    });
    const controller = new GameMetadataController({
      storage,
      fetcher,
      createObjectUrl: () => 'blob:unused',
      revokeObjectUrl: vi.fn(),
    });

    const state = await controller.openForRom({
      id: 'BPEP-1',
      title: 'POKEMON EMER',
      gameCode: 'BPEP',
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.title).toBe('Pokémon Emerald Version');
    expect(state.matchType).toBe('regional-fallback');
    expect(state.region).toBe('Europe');
    expect(state.coverState).toBe('offline');
    expect(state.coverObjectUrl).toBeNull();
    expect(state.canRetry).toBe(true);
    expect(state.statusMessage).toContain('offline');
  });

  it('handles unknown games and 404 not-found cleanly with Retry support', async () => {
    const storage = new MemoryStorage();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('Not Found', { status: 404 }));
    const fetcher = new CoverArtFetcher({ fetchImpl: fetchMock });
    const controller = new GameMetadataController({
      storage,
      fetcher,
      createObjectUrl: () => 'blob:retry-1',
      revokeObjectUrl: vi.fn(),
    });

    const state = await controller.openForRom({
      id: 'Q99E-1',
      title: 'HOMEBREW DEMO',
      gameCode: 'Q99E',
    });

    expect(state.matchType).toBe('none');
    expect(state.title).toBe('HOMEBREW DEMO');
    expect(state.region).toBe('USA');
    expect(state.year).toBeNull();
    expect(state.coverState).toBe('not-found');
    expect(state.canRetry).toBe(true);

    // Retry triggers a fresh on-demand fetch and succeeds when image becomes available
    fetchMock.mockImplementationOnce(async () => makePngResponse(VALID_PNG));
    const retried = await controller.retryOrRefresh();
    expect(retried?.coverState).toBe('fetched');
    expect(retried?.coverObjectUrl).toBe('blob:retry-1');
  });

  it('does not leak an ObjectURL if the modal closes while an on-demand fetch is in flight', async () => {
    const storage = new MemoryStorage();
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const fetcher = new CoverArtFetcher({ fetchImpl: fetchMock });
    const createObjectUrl = vi.fn(() => 'blob:should-not-be-created');
    const revokeObjectUrl = vi.fn();

    const controller = new GameMetadataController({
      storage,
      fetcher,
      createObjectUrl,
      revokeObjectUrl,
    });

    const openPromise = controller.openForRom({
      id: 'AMTE-race',
      title: 'METROID4USA',
      gameCode: 'AMTE',
    });

    // Wait a tick for storage check to finish and fetch to start
    await new Promise((r) => setTimeout(r, 0));
    controller.close();

    // Now the in-flight fetch completes
    resolveFetch(makePngResponse(VALID_PNG));
    await openPromise;

    // Cover is still persisted to IndexedDB for future offline use, but zero ObjectURLs leaked
    const cached = await storage.getGameMetadata('AMTE-race');
    expect(cached?.coverArtBytes).toEqual(VALID_PNG);
    expect(createObjectUrl).not.toHaveBeenCalled();
  });
});
