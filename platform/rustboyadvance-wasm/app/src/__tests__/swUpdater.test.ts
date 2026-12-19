import { describe, expect, it, vi } from 'vitest';
import { buildServiceWorkerSource } from '../swTemplate';
import {
  DEFAULT_UPDATE_CHECK_THROTTLE_MS,
  type DocumentVisibilityLike,
  formatBuildStamp,
  type ServiceWorkerContainerLike,
  type ServiceWorkerRegistrationLike,
  ServiceWorkerUpdater,
  type WindowLifecycleLike,
} from '../swUpdater';

interface MockEnv {
  sw: ServiceWorkerContainerLike;
  doc: DocumentVisibilityLike;
  win: WindowLifecycleLike;
  reg: ServiceWorkerRegistrationLike;
  registerMock: ReturnType<typeof vi.fn>;
  updateMock: ReturnType<typeof vi.fn>;
  setController: (ctrl: unknown | null) => void;
  setVisibility: (state: 'visible' | 'hidden') => void;
  emitControllerChange: () => void;
  emitVisibilityChange: () => void;
  emitFocus: () => void;
  emitLoad: () => void;
  advanceTime: (ms: number) => void;
  now: () => number;
}

function createMockEnv(opts: {
  initialController?: unknown | null;
  readyState?: string;
  initialTime?: number;
} = {}): MockEnv {
  let controller: unknown | null =
    opts.initialController === undefined ? { state: 'activated' } : opts.initialController;
  let visibilityState: 'visible' | 'hidden' = 'visible';
  let currentTime = opts.initialTime ?? 1000;

  const swListeners = new Set<() => void>();
  const visListeners = new Set<() => void>();
  const focusListeners = new Set<() => void>();
  const loadListeners = new Set<() => void>();

  const updateMock = vi.fn(async () => undefined);
  const reg: ServiceWorkerRegistrationLike = {
    installing: null,
    waiting: null,
    update: updateMock,
  };
  const registerMock = vi.fn(async () => reg);

  const sw: ServiceWorkerContainerLike = {
    get controller() {
      return controller;
    },
    register: registerMock,
    addEventListener(_type, listener) {
      swListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      swListeners.delete(listener);
    },
  };

  const doc: DocumentVisibilityLike = {
    readyState: opts.readyState ?? 'complete',
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(_type, listener) {
      visListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      visListeners.delete(listener);
    },
  };

  const win: WindowLifecycleLike = {
    addEventListener(type, listener) {
      if (type === 'focus') focusListeners.add(listener);
      if (type === 'load') loadListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'focus') focusListeners.delete(listener);
      if (type === 'load') loadListeners.delete(listener);
    },
  };

  return {
    sw,
    doc,
    win,
    reg,
    registerMock,
    updateMock,
    setController(ctrl) {
      controller = ctrl;
    },
    setVisibility(state) {
      visibilityState = state;
    },
    emitControllerChange() {
      for (const fn of [...swListeners]) fn();
    },
    emitVisibilityChange() {
      for (const fn of [...visListeners]) fn();
    },
    emitFocus() {
      for (const fn of [...focusListeners]) fn();
    },
    emitLoad() {
      for (const fn of [...loadListeners]) {
        loadListeners.delete(fn);
        fn();
      }
    },
    advanceTime(ms) {
      currentTime += ms;
    },
    now: () => currentTime,
  };
}

describe('ServiceWorkerUpdater', () => {
  it('registers ./sw.js with scope ./ and updateViaCache: none', async () => {
    const env = createMockEnv({ readyState: 'loading' });
    const updater = new ServiceWorkerUpdater({
      serviceWorker: env.sw,
      doc: env.doc,
      win: env.win,
      now: env.now,
      isPlaying: () => false,
      onReload: vi.fn(),
      onUpdateReady: vi.fn(),
    });

    updater.start();
    expect(env.registerMock).not.toHaveBeenCalled();

    env.emitLoad();
    await Promise.resolve();

    expect(env.registerMock).toHaveBeenCalledTimes(1);
    expect(env.registerMock).toHaveBeenCalledWith('./sw.js', {
      scope: './',
      updateViaCache: 'none',
    });
    updater.destroy();
  });

  it('throttles visibilitychange and focus update checks and ignores hidden state', async () => {
    const env = createMockEnv({ readyState: 'complete' });
    const updater = new ServiceWorkerUpdater({
      serviceWorker: env.sw,
      doc: env.doc,
      win: env.win,
      now: env.now,
      isPlaying: () => false,
      onReload: vi.fn(),
      onUpdateReady: vi.fn(),
    });

    updater.start();
    await Promise.resolve();
    expect(env.registerMock).toHaveBeenCalledTimes(1);
    expect(env.updateMock).not.toHaveBeenCalled();

    // Within throttle window: visibilitychange and focus do not trigger reg.update()
    env.advanceTime(DEFAULT_UPDATE_CHECK_THROTTLE_MS - 1);
    env.emitVisibilityChange();
    env.emitFocus();
    await Promise.resolve();
    expect(env.updateMock).not.toHaveBeenCalled();

    // Hidden visibilitychange after throttle window must not trigger reg.update()
    env.advanceTime(1);
    env.setVisibility('hidden');
    env.emitVisibilityChange();
    await Promise.resolve();
    expect(env.updateMock).not.toHaveBeenCalled();

    // Visible visibilitychange after throttle window triggers reg.update() once
    env.setVisibility('visible');
    env.emitVisibilityChange();
    await Promise.resolve();
    expect(env.updateMock).toHaveBeenCalledTimes(1);

    // Immediate focus right after visibilitychange is throttled
    env.emitFocus();
    await Promise.resolve();
    expect(env.updateMock).toHaveBeenCalledTimes(1);

    // After another throttle interval, focus triggers reg.update()
    env.advanceTime(DEFAULT_UPDATE_CHECK_THROTTLE_MS);
    env.emitFocus();
    await Promise.resolve();
    await Promise.resolve();
    expect(env.updateMock).toHaveBeenCalledTimes(2);

    // Manual forced check bypasses throttle
    const status = await updater.checkForUpdate({ force: true });
    expect(status).toBe('up-to-date');
    expect(env.updateMock).toHaveBeenCalledTimes(3);

    updater.destroy();
  });

  it('does not reload on first-ever SW install, then auto-reloads on subsequent update when idle', async () => {
    const env = createMockEnv({ initialController: null });
    const onReload = vi.fn();
    const onUpdateReady = vi.fn();

    const updater = new ServiceWorkerUpdater({
      serviceWorker: env.sw,
      doc: env.doc,
      win: env.win,
      now: env.now,
      isPlaying: () => false,
      onReload,
      onUpdateReady,
    });

    updater.start();
    await Promise.resolve();

    // First-ever SW install claims the page -> must NOT reload or prompt
    env.setController({ state: 'activated', version: 1 });
    env.emitControllerChange();
    expect(onReload).not.toHaveBeenCalled();
    expect(onUpdateReady).not.toHaveBeenCalled();
    expect(updater.isUpdateReady()).toBe(false);

    // Subsequent SW update while idle -> reloads smoothly once (guarded against loops)
    env.setController({ state: 'activated', version: 2 });
    env.emitControllerChange();
    env.emitControllerChange();
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onUpdateReady).not.toHaveBeenCalled();
    expect(updater.isUpdateReady()).toBe(true);

    updater.destroy();
  });

  it('prompts without reloading when actively playing, then reloads on applyPendingUpdate()', async () => {
    const env = createMockEnv({ initialController: { state: 'activated', version: 1 } });
    let playing = true;
    const onReload = vi.fn();
    const onUpdateReady = vi.fn();

    const updater = new ServiceWorkerUpdater({
      serviceWorker: env.sw,
      doc: env.doc,
      win: env.win,
      now: env.now,
      isPlaying: () => playing,
      onReload,
      onUpdateReady,
    });

    updater.start();
    await Promise.resolve();

    env.setController({ state: 'activated', version: 2 });
    env.emitControllerChange();

    expect(onReload).not.toHaveBeenCalled();
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
    expect(updater.isUpdateReady()).toBe(true);
    expect(await updater.checkForUpdate({ force: true })).toBe('update-ready');

    // User taps the reload banner -> triggers reload once
    expect(updater.applyPendingUpdate()).toBe(true);
    expect(updater.applyPendingUpdate()).toBe(false);
    expect(onReload).toHaveBeenCalledTimes(1);

    playing = false;
    updater.destroy();
  });

  it('reports update-found and error statuses cleanly without throwing', async () => {
    const env = createMockEnv();
    const onError = vi.fn();
    const updater = new ServiceWorkerUpdater({
      serviceWorker: env.sw,
      doc: env.doc,
      win: env.win,
      now: env.now,
      isPlaying: () => false,
      onReload: vi.fn(),
      onUpdateReady: vi.fn(),
      onError,
    });

    updater.start();
    await Promise.resolve();

    env.reg.installing = { state: 'installing' };
    expect(await updater.checkForUpdate({ force: true })).toBe('update-found');

    env.reg.installing = null;
    env.updateMock.mockRejectedValueOnce(new Error('offline'));
    expect(await updater.checkForUpdate({ force: true })).toBe('error');
    expect(onError).toHaveBeenCalledTimes(1);

    updater.destroy();
  });

  it('formats build stamp consistently', () => {
    expect(formatBuildStamp('0.2.0', 'bd5e94e')).toBe('Build v0.2.0 (bd5e94e)');
    expect(formatBuildStamp('0.2.0', '')).toBe('Build v0.2.0');
  });
});

describe('buildServiceWorkerSource', () => {
  it('generates sw.js with cache: no-cache for navigation and offline index.html fallback', async () => {
    const swCode = buildServiceWorkerSource('rba-pwa-abc123', ['./', './index.html']);

    expect(swCode).toContain("fetch(request, { cache: 'no-cache' })");
    expect(swCode).toContain("{ cache: 'no-cache' }");
    expect(swCode).toContain("caches.match(new URL('./index.html', self.registration.scope).href)");

    // Execute generated SW code against a lightweight mock ServiceWorkerGlobalScope
    const listeners = new Map<string, (event: unknown) => void>();
    const cachePut = vi.fn(async () => undefined);
    const cacheMatch = vi.fn(async (key: unknown) => {
      if (key === 'https://example.test/app/index.html') {
        return { ok: true, body: 'cached-index' };
      }
      return undefined;
    });
    const fetchCalls: Array<{ request: unknown; init: RequestInit | undefined }> = [];
    let fetchShouldFail = false;

    const mockSelf = {
      location: { origin: 'https://example.test' },
      registration: { scope: 'https://example.test/app/' },
      skipWaiting: vi.fn(async () => undefined),
      clients: { claim: vi.fn(async () => undefined) },
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
    };
    const mockCaches = {
      open: vi.fn(async () => ({ put: cachePut, addAll: vi.fn(async () => undefined) })),
      match: cacheMatch,
      keys: vi.fn(async () => []),
      delete: vi.fn(async () => true),
    };
    const mockFetch = vi.fn(async (request: unknown, init?: RequestInit) => {
      fetchCalls.push({ request, init });
      if (fetchShouldFail) throw new Error('offline');
      return {
        ok: true,
        body: 'fresh-index',
        clone: () => ({ ok: true, body: 'fresh-index-copy' }),
      };
    });

    const evalSw = new Function('self', 'caches', 'fetch', swCode) as (
      s: unknown,
      c: unknown,
      f: unknown,
    ) => void;
    evalSw(mockSelf, mockCaches, mockFetch);

    const fetchHandler = listeners.get('fetch');
    expect(fetchHandler).toBeDefined();

    // Online navigation uses cache: 'no-cache'
    let onlinePromise: Promise<unknown> | undefined;
    fetchHandler!({
      request: {
        method: 'GET',
        url: 'https://example.test/app/',
        mode: 'navigate',
      },
      respondWith(p: Promise<unknown>) {
        onlinePromise = p;
      },
    });
    const onlineResp = (await onlinePromise) as { body: string };
    expect(onlineResp.body).toBe('fresh-index');
    expect(fetchCalls[0]?.init).toEqual({ cache: 'no-cache' });

    // Offline navigation falls back to cached ./index.html
    fetchShouldFail = true;
    let offlinePromise: Promise<unknown> | undefined;
    fetchHandler!({
      request: {
        method: 'GET',
        url: 'https://example.test/app/',
        mode: 'navigate',
      },
      respondWith(p: Promise<unknown>) {
        offlinePromise = p;
      },
    });
    const offlineResp = (await offlinePromise) as { body: string };
    expect(offlineResp.body).toBe('cached-index');
  });
});
