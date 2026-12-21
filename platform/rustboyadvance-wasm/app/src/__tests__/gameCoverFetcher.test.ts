import { describe, expect, it, vi } from 'vitest';
import {
  buildLibretroCoverUrl,
  CoverArtFetcher,
  hasValidImageMagicBytes,
  LIBRETRO_BOXART_FALLBACK_BASE_URL,
  LIBRETRO_BOXART_PRIMARY_BASE_URL,
  parseAllowedImageMimeType,
} from '../gameCoverFetcher';

const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const VALID_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);

function makeResponse(
  status: number,
  body: Uint8Array | string,
  headers: Record<string, string> = {},
): Response {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Response(copy.buffer, { status, headers });
}

describe('CoverArtFetcher (on-demand, CORS, privacy, validation)', () => {
  it('makes ZERO network requests until fetchCoverArt is explicitly called', () => {
    const fetchMock = vi.fn<typeof fetch>();
    const fetcher = new CoverArtFetcher({ fetchImpl: fetchMock });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetcher.isFetchInFlight('AMTE-1')).toBe(false);
  });

  it('constructs sanitized libretro URLs using only gameCode/title with strict privacy flags', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      makeResponse(200, VALID_PNG, {
        'content-type': 'image/png',
        'content-length': String(VALID_PNG.byteLength),
      }),
    );

    const fetcher = new CoverArtFetcher({ fetchImpl: fetchMock });
    const result = await fetcher.fetchCoverArt({
      romId: 'A88E-deadbeef',
      gameCode: 'A88E',
      headerTitle: 'MARIO&LUIGI',
    });

    expect(result.status).toBe('ok');
    expect(result.mimeType).toBe('image/png');
    expect(result.bytes).toEqual(VALID_PNG);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [calledUrl, init] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe(
      buildLibretroCoverUrl(
        LIBRETRO_BOXART_PRIMARY_BASE_URL,
        'Mario _ Luigi - Superstar Saga (USA)',
      ),
    );
    // Strict privacy: never leaks romId or credentials
    expect(String(calledUrl)).not.toContain('deadbeef');
    expect(init?.mode).toBe('cors');
    expect(init?.credentials).toBe('omit');
    expect(init?.method).toBe('GET');
  });

  it('validates image MIME types, magic bytes, and size limits', async () => {
    expect(parseAllowedImageMimeType('image/png; charset=binary')).toBe('image/png');
    expect(parseAllowedImageMimeType('image/jpeg')).toBe('image/jpeg');
    expect(parseAllowedImageMimeType('image/svg+xml')).toBeNull();
    expect(parseAllowedImageMimeType('text/html')).toBeNull();
    expect(hasValidImageMagicBytes(VALID_PNG)).toBe(true);
    expect(hasValidImageMagicBytes(VALID_JPEG)).toBe(true);
    expect(hasValidImageMagicBytes(new TextEncoder().encode('<html>404</html>'))).toBe(false);

    // Rejects non-image content-type
    const htmlFetcher = new CoverArtFetcher({
      fetchImpl: vi.fn<typeof fetch>(async () =>
        makeResponse(200, '<html>nope</html>', { 'content-type': 'text/html' }),
      ),
    });
    const htmlRes = await htmlFetcher.fetchCoverArt({ romId: 'r1', gameCode: 'AMTE' });
    expect(htmlRes.status).toBe('invalid-image');

    // Rejects corrupt payload with image/png header
    const corruptFetcher = new CoverArtFetcher({
      fetchImpl: vi.fn<typeof fetch>(async () =>
        makeResponse(200, 'not-really-a-png-file', { 'content-type': 'image/png' }),
      ),
    });
    const corruptRes = await corruptFetcher.fetchCoverArt({ romId: 'r2', gameCode: 'AMTE' });
    expect(corruptRes.status).toBe('invalid-image');

    // Rejects oversized response via content-length cap
    const bigFetcher = new CoverArtFetcher({
      maxBytes: 1024,
      fetchImpl: vi.fn<typeof fetch>(async () =>
        makeResponse(200, VALID_PNG, {
          'content-type': 'image/png',
          'content-length': '5000000',
        }),
      ),
    });
    const bigRes = await bigFetcher.fetchCoverArt({ romId: 'r3', gameCode: 'AMTE' });
    expect(bigRes.status).toBe('too-large');
  });

  it('returns offline immediately with zero fetch calls when navigator is offline', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const fetcher = new CoverArtFetcher({
      fetchImpl: fetchMock,
      isOnline: () => false,
    });
    const result = await fetcher.fetchCoverArt({ romId: 'AMTE-1', gameCode: 'AMTE' });
    expect(result.status).toBe('offline');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns not-found cleanly on 404 without wasting mirror fallback calls', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      makeResponse(404, 'Not Found', { 'content-type': 'text/plain' }),
    );
    const fetcher = new CoverArtFetcher({ fetchImpl: fetchMock });
    const result = await fetcher.fetchCoverArt({
      romId: 'Q99E-1',
      gameCode: 'Q99E',
      headerTitle: 'OBSCURE GAME',
    });

    expect(result.status).toBe('not-found');
    // Every request went only to the primary endpoint, never the fallback mirror for 404s
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    for (const [url] of fetchMock.mock.calls) {
      expect(String(url).startsWith(LIBRETRO_BOXART_PRIMARY_BASE_URL)).toBe(true);
    }
  });

  it('falls back to the CORS CDN mirror on transient primary network failure', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).startsWith(LIBRETRO_BOXART_PRIMARY_BASE_URL)) {
        throw new TypeError('Failed to fetch');
      }
      return makeResponse(200, VALID_PNG, { 'content-type': 'image/png' });
    });

    const fetcher = new CoverArtFetcher({ fetchImpl: fetchMock });
    const result = await fetcher.fetchCoverArt({ romId: 'AMTE-1', gameCode: 'AMTE' });

    expect(result.status).toBe('ok');
    expect(result.url?.startsWith(LIBRETRO_BOXART_FALLBACK_BASE_URL)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('aborts hung requests via AbortController timeout', async () => {
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const fetcher = new CoverArtFetcher({
      fetchImpl: fetchMock,
      timeoutMs: 25,
      fallbackBaseUrl: null,
    });
    const result = await fetcher.fetchCoverArt({ romId: 'AMTE-timeout', gameCode: 'AMTE' });
    expect(result.status).toBe('timeout');
  });

  it('deduplicates concurrent in-flight fetches for the same romId', async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const fetcher = new CoverArtFetcher({ fetchImpl: fetchMock });
    const p1 = fetcher.fetchCoverArt({ romId: 'BPEE-1', gameCode: 'BPEE' });
    const p2 = fetcher.fetchCoverArt({ romId: 'BPEE-1', gameCode: 'BPEE' });
    expect(fetcher.isFetchInFlight('BPEE-1')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(makeResponse(200, VALID_PNG, { 'content-type': 'image/png' }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('ok');
    expect(r2.status).toBe('ok');
    expect(fetcher.isFetchInFlight('BPEE-1')).toBe(false);
  });
});
