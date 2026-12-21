import {
  buildLibretroCoverCandidates,
  type GameDbLookupResult,
  normalizeGameCode,
} from './gameDb';

/**
 * Verified CORS-enabled (`access-control-allow-origin: *`, `cross-origin-resource-policy: cross-origin`)
 * public endpoints serving `libretro-thumbnails/Nintendo_-_Game_Boy_Advance` Named_Boxarts PNGs.
 */
export const LIBRETRO_BOXART_PRIMARY_BASE_URL =
  'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Game_Boy_Advance/master/Named_Boxarts/';

export const LIBRETRO_BOXART_FALLBACK_BASE_URL =
  'https://cdn.jsdelivr.net/gh/libretro-thumbnails/Nintendo_-_Game_Boy_Advance@master/Named_Boxarts/';

export const MAX_COVER_ART_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
export const DEFAULT_COVER_FETCH_TIMEOUT_MS = 10_000;

export interface CoverArtFetchRequest {
  romId: string;
  gameCode: string;
  headerTitle?: string | null;
  lookup?: GameDbLookupResult | null;
}

export type CoverArtFetchStatus =
  | 'ok'
  | 'not-found'
  | 'offline'
  | 'timeout'
  | 'invalid-image'
  | 'too-large'
  | 'error';

export interface CoverArtFetchResult {
  status: CoverArtFetchStatus;
  bytes: Uint8Array | null;
  mimeType: string | null;
  url: string | null;
  error?: string;
}

export interface CoverArtFetcherOptions {
  fetchImpl?: typeof fetch;
  isOnline?: () => boolean;
  timeoutMs?: number;
  maxBytes?: number;
  primaryBaseUrl?: string;
  fallbackBaseUrl?: string | null;
}

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function parseAllowedImageMimeType(contentType: string | null): string | null {
  if (!contentType) return null;
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime.startsWith('image/')) return null;
  // Reject SVG or unsupported image types to avoid scriptable payloads.
  return ALLOWED_IMAGE_MIMES.has(mime) ? mime : null;
}

export function hasValidImageMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return true;
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true;
  }
  return false;
}

export function buildLibretroCoverUrl(baseUrl: string, sanitizedStem: string): string {
  const prefix = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return `${prefix}${encodeURIComponent(`${sanitizedStem}.png`)}`;
}

type SingleAttemptResult =
  | { kind: 'ok'; bytes: Uint8Array; mimeType: string; url: string }
  | { kind: 'not-found' }
  | { kind: 'invalid-image'; error: string }
  | { kind: 'too-large'; error: string }
  | { kind: 'timeout'; error: string }
  | { kind: 'network-error'; error: string };

/**
 * On-demand cover art fetcher with strict privacy (gameCode/title only),
 * AbortController timeout, image MIME/size/magic-byte validation, mirror fallback
 * on transient transport failures, and per-ROM in-flight request deduplication.
 *
 * Performs ZERO network requests unless `fetchCoverArt()` is explicitly called.
 */
export class CoverArtFetcher {
  private readonly fetchImpl: typeof fetch;
  private readonly isOnline: () => boolean;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly primaryBaseUrl: string;
  private readonly fallbackBaseUrl: string | null;
  private readonly inFlight = new Map<string, Promise<CoverArtFetchResult>>();

  constructor(options: CoverArtFetcherOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.isOnline =
      options.isOnline ??
      (() => (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : true));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COVER_FETCH_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? MAX_COVER_ART_BYTES;
    this.primaryBaseUrl = options.primaryBaseUrl ?? LIBRETRO_BOXART_PRIMARY_BASE_URL;
    this.fallbackBaseUrl =
      options.fallbackBaseUrl === undefined
        ? LIBRETRO_BOXART_FALLBACK_BASE_URL
        : options.fallbackBaseUrl;
  }

  isFetchInFlight(romId: string): boolean {
    return this.inFlight.has(romId);
  }

  fetchCoverArt(request: CoverArtFetchRequest): Promise<CoverArtFetchResult> {
    const existing = this.inFlight.get(request.romId);
    if (existing) {
      return existing;
    }

    const promise = this.executeFetch(request).finally(() => {
      if (this.inFlight.get(request.romId) === promise) {
        this.inFlight.delete(request.romId);
      }
    });
    this.inFlight.set(request.romId, promise);
    return promise;
  }

  private async executeFetch(request: CoverArtFetchRequest): Promise<CoverArtFetchResult> {
    if (!this.isOnline()) {
      return {
        status: 'offline',
        bytes: null,
        mimeType: null,
        url: null,
        error: 'Device is offline.',
      };
    }

    const candidates = buildLibretroCoverCandidates({
      gameCode: normalizeGameCode(request.gameCode),
      headerTitle: request.headerTitle,
      lookup: request.lookup,
    });

    if (candidates.length === 0) {
      return {
        status: 'not-found',
        bytes: null,
        mimeType: null,
        url: null,
        error: 'No searchable title or game code available for cover art lookup.',
      };
    }

    let lastFailure: CoverArtFetchResult | null = null;

    for (const stem of candidates) {
      const primaryUrl = buildLibretroCoverUrl(this.primaryBaseUrl, stem);
      let attempt = await this.fetchSingleUrl(primaryUrl);

      // Only fall back to the mirror CDN on transient transport/timeout/5xx errors, never on 404.
      if (
        (attempt.kind === 'network-error' || attempt.kind === 'timeout') &&
        this.fallbackBaseUrl &&
        this.isOnline()
      ) {
        const fallbackUrl = buildLibretroCoverUrl(this.fallbackBaseUrl, stem);
        attempt = await this.fetchSingleUrl(fallbackUrl);
      }

      if (attempt.kind === 'ok') {
        return {
          status: 'ok',
          bytes: attempt.bytes,
          mimeType: attempt.mimeType,
          url: attempt.url,
        };
      }

      if (attempt.kind === 'not-found') {
        continue;
      }

      if (attempt.kind === 'too-large') {
        return {
          status: 'too-large',
          bytes: null,
          mimeType: null,
          url: null,
          error: attempt.error,
        };
      }

      if (attempt.kind === 'invalid-image') {
        return {
          status: 'invalid-image',
          bytes: null,
          mimeType: null,
          url: null,
          error: attempt.error,
        };
      }

      if (attempt.kind === 'timeout') {
        lastFailure = {
          status: 'timeout',
          bytes: null,
          mimeType: null,
          url: null,
          error: attempt.error,
        };
        break;
      }

      lastFailure = {
        status: this.isOnline() ? 'error' : 'offline',
        bytes: null,
        mimeType: null,
        url: null,
        error: attempt.error,
      };
      break;
    }

    if (lastFailure) {
      return lastFailure;
    }

    return {
      status: 'not-found',
      bytes: null,
      mimeType: null,
      url: null,
      error: 'No matching box art found in libretro-thumbnails.',
    };
  }

  private async fetchSingleUrl(url: string): Promise<SingleAttemptResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        signal: controller.signal,
      });

      if (response.status === 404) {
        return { kind: 'not-found' };
      }

      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) {
          return {
            kind: 'network-error',
            error: `Cover art server returned HTTP ${response.status}.`,
          };
        }
        return { kind: 'not-found' };
      }

      const mimeType = parseAllowedImageMimeType(response.headers.get('content-type'));
      if (!mimeType) {
        return {
          kind: 'invalid-image',
          error: 'Cover art response did not have a supported image content-type.',
        };
      }

      const contentLengthRaw = response.headers.get('content-length');
      if (contentLengthRaw) {
        const declaredLength = Number.parseInt(contentLengthRaw, 10);
        if (Number.isFinite(declaredLength) && declaredLength > this.maxBytes) {
          return {
            kind: 'too-large',
            error: `Cover art exceeds the ${Math.round(this.maxBytes / (1024 * 1024))} MB safety limit.`,
          };
        }
      }

      const buf = await response.arrayBuffer();
      const bytes = new Uint8Array(buf);
      if (bytes.byteLength === 0) {
        return {
          kind: 'invalid-image',
          error: 'Cover art response body was empty.',
        };
      }
      if (bytes.byteLength > this.maxBytes) {
        return {
          kind: 'too-large',
          error: `Cover art exceeds the ${Math.round(this.maxBytes / (1024 * 1024))} MB safety limit.`,
        };
      }
      if (!hasValidImageMagicBytes(bytes)) {
        return {
          kind: 'invalid-image',
          error: 'Cover art payload is not a valid image file.',
        };
      }

      return { kind: 'ok', bytes, mimeType, url };
    } catch (err) {
      if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
        return {
          kind: 'timeout',
          error: 'Cover art request timed out.',
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        kind: 'network-error',
        error: message || 'Network error while fetching cover art.',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
