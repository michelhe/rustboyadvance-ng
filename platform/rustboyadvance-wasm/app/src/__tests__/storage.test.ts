import { describe, expect, it } from 'vitest';
import {
  createDefaultSettings,
  IndexedDbStorage,
  MemoryStorage,
  normalizeSettings,
  parseLegacyBiosLocalStorage,
} from '../storage';

/**
 * Minimal in-memory IDBFactory mock that models schema version upgrades (`onupgradeneeded`),
 * object store creation, and transactions so we can test v1 -> v2 IndexedDB upgrades deterministically.
 */
function createMockIdbFactory(initialVersion = 0) {
  let currentVersion = initialVersion;
  const stores = new Map<string, { keyPath: string; data: Map<string, unknown> }>();

  const makeStoreNames = () =>
    ({
      contains: (name: string) => stores.has(name),
    }) as unknown as DOMStringList;

  const makeReq = <T>(compute: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as null | ((ev: Event) => void),
      onerror: null as null | ((ev: Event) => void),
    };
    queueMicrotask(() => {
      try {
        req.result = compute();
        req.onsuccess?.(new Event('success'));
      } catch (err) {
        req.error = err as DOMException;
        req.onerror?.(new Event('error'));
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const db = {
    get objectStoreNames() {
      return makeStoreNames();
    },
    createObjectStore(name: string, opts: { keyPath: string }) {
      if (!stores.has(name)) {
        stores.set(name, { keyPath: opts.keyPath, data: new Map() });
      }
      return {} as IDBObjectStore;
    },
    transaction(storeNames: string | string[]) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const tx = {
        oncomplete: null as null | ((ev: Event) => void),
        onerror: null as null | ((ev: Event) => void),
        onabort: null as null | ((ev: Event) => void),
        error: null,
        objectStore(name: string) {
          if (!names.includes(name) || !stores.has(name)) {
            throw new Error(`Missing object store: ${name}`);
          }
          const store = stores.get(name)!;
          return {
            get: (key: string) => makeReq(() => store.data.get(key)),
            getAll: () => makeReq(() => Array.from(store.data.values())),
            put: (value: Record<string, unknown>) =>
              makeReq(() => {
                const key = String(value[store.keyPath]);
                store.data.set(key, value);
                return key;
              }),
            delete: (key: string) =>
              makeReq(() => {
                store.data.delete(key);
                return undefined;
              }),
          };
        },
      };
      // Complete transaction after queued store microtasks finish
      setTimeout(() => {
        tx.oncomplete?.(new Event('complete'));
      }, 0);
      return tx as unknown as IDBTransaction;
    },
  } as unknown as IDBDatabase;

  const factory = {
    open(_name: string, version?: number) {
      const targetVersion = version ?? 1;
      const req = {
        result: db,
        error: null,
        onupgradeneeded: null as null | ((ev: IDBVersionChangeEvent) => void),
        onsuccess: null as null | ((ev: Event) => void),
        onerror: null as null | ((ev: Event) => void),
      };
      queueMicrotask(() => {
        if (targetVersion > currentVersion) {
          currentVersion = targetVersion;
          req.onupgradeneeded?.({} as IDBVersionChangeEvent);
        }
        req.onsuccess?.(new Event('success'));
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return { factory, stores, getVersion: () => currentVersion };
}

describe('storage & legacy migration helpers', () => {
  it('migrates legacy localStorage biosCached and skipBios into storage', async () => {
    const legacyMap = new Map<string, string>();
    const biosArray = Array.from({ length: 16384 }, (_, i) => i & 0xff);
    legacyMap.set('biosCached', JSON.stringify(biosArray));
    legacyMap.set('skipBios', 'false');

    const fakeLocalStorage = {
      getItem: (k: string) => legacyMap.get(k) ?? null,
      removeItem: (k: string) => {
        legacyMap.delete(k);
      },
    };

    const storage = new MemoryStorage();
    const migrated = await storage.migrateFromLegacyLocalStorage(fakeLocalStorage);
    expect(migrated).toBe(true);
    expect(legacyMap.has('biosCached')).toBe(false);
    expect(legacyMap.has('skipBios')).toBe(false);

    const bios = await storage.getBios();
    expect(bios).not.toBeNull();
    expect(bios?.size).toBe(16384);
    expect(new Uint8Array(bios!.bytes)[42]).toBe(42);

    const settings = await storage.getSettings();
    expect(settings.skipBios).toBe(false);
  });

  it('rejects malformed or wrong-size legacy BIOS entries', () => {
    expect(parseLegacyBiosLocalStorage(null)).toBeNull();
    expect(parseLegacyBiosLocalStorage('not-json')).toBeNull();
    expect(parseLegacyBiosLocalStorage('[1,2,3]')).toBeNull();
  });

  it('persists ROM library, saves, and save states with backup snapshots', async () => {
    const storage = new MemoryStorage();
    await storage.saveRom({
      id: 'BPEE-1234',
      title: 'POKEMON EMER',
      gameCode: 'BPEE',
      fileName: 'emerald.gba',
      bytes: new Uint8Array([1, 2, 3, 4]),
      size: 4,
      addedAt: 100,
      lastPlayedAt: 200,
    });

    await storage.putSave('BPEE-1234', new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    await storage.putSaveState(
      'BPEE-1234',
      1,
      new Uint8Array([9, 8, 7]),
      new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    );

    const roms = await storage.listRoms();
    expect(roms).toHaveLength(1);
    expect(roms[0].hasSave).toBe(true);

    const save = await storage.getSave('BPEE-1234');
    expect(Array.from(new Uint8Array(save!.bytes))).toEqual([0xde, 0xad, 0xbe, 0xef]);

    const state = await storage.getSaveState('BPEE-1234', 1);
    expect(Array.from(new Uint8Array(state!.stateBytes))).toEqual([9, 8, 7]);
    expect(Array.from(new Uint8Array(state!.backupBytes!))).toEqual([0xde, 0xad, 0xbe, 0xef]);

    await storage.deleteRom('BPEE-1234');
    expect(await storage.listRoms()).toHaveLength(0);
    expect(await storage.getSave('BPEE-1234')).toBeNull();
    expect(await storage.getSaveState('BPEE-1234', 1)).toBeNull();
  });

  it('persists and normalizes rewindEnabled, rewindSpeed, rewindVisualEffect, and gamepad rewindButtons settings', async () => {
    const defaults = createDefaultSettings();
    expect(defaults.rewindEnabled).toBe(true);
    expect(defaults.rewindSpeed).toBe(2);
    expect(defaults.rewindVisualEffect).toBe(true);
    expect(defaults.gamepad.rewindButtons).toEqual([7]);

    // Missing rewindVisualEffect in legacy stored settings defaults to true
    expect(normalizeSettings({}).rewindVisualEffect).toBe(true);
    expect(normalizeSettings({ rewindEnabled: true }).rewindVisualEffect).toBe(true);

    // Invalid/out-of-range values fall back safely
    const normalized = normalizeSettings({
      rewindEnabled: false,
      rewindSpeed: 99,
      rewindVisualEffect: 'no' as unknown as boolean,
    });
    expect(normalized.rewindEnabled).toBe(false);
    expect(normalized.rewindSpeed).toBe(2);
    expect(normalized.rewindVisualEffect).toBe(true);

    // Explicit false and true values are preserved
    expect(normalizeSettings({ rewindVisualEffect: false }).rewindVisualEffect).toBe(false);
    expect(normalizeSettings({ rewindVisualEffect: true }).rewindVisualEffect).toBe(true);

    const storage = new MemoryStorage();
    await storage.saveSettings({
      ...defaults,
      rewindEnabled: false,
      rewindSpeed: 4,
      rewindVisualEffect: false,
    });
    const loadedFalse = await storage.getSettings();
    expect(loadedFalse.rewindEnabled).toBe(false);
    expect(loadedFalse.rewindSpeed).toBe(4);
    expect(loadedFalse.rewindVisualEffect).toBe(false);

    await storage.saveSettings({
      ...defaults,
      rewindVisualEffect: true,
    });
    const loadedTrue = await storage.getSettings();
    expect(loadedTrue.rewindVisualEffect).toBe(true);
  });

  it('persists displayColorProfile and falls back to raw for legacy or invalid settings', async () => {
    const defaults = createDefaultSettings();
    expect(defaults.displayColorProfile).toBe('raw');
    expect(normalizeSettings({ volume: 0.5 }).displayColorProfile).toBe('raw');
    expect(
      normalizeSettings({ displayColorProfile: 'sepia' as unknown as 'raw' }).displayColorProfile,
    ).toBe('raw');

    const storage = new MemoryStorage();
    for (const displayColorProfile of ['agb-001', 'ags-101', 'raw'] as const) {
      await storage.saveSettings({ ...defaults, displayColorProfile });
      expect((await storage.getSettings()).displayColorProfile).toBe(displayColorProfile);
    }
  });

  it('defaults fastForwardSpeed to 3, preserves saved 2/4/unlimited, normalizes invalid values, and migrates legacy gamepad Select [8, 6]', async () => {
    const defaults = createDefaultSettings();
    expect(defaults.fastForwardSpeed).toBe(3);
    expect(defaults.gamepad.fastForwardButtons).toEqual([6]);
    expect(defaults.gamepad.bindings.Select).toEqual([8, 3]);

    // Preserves previously saved 2, 3, 4, and 'unlimited'
    expect(normalizeSettings({ fastForwardSpeed: 2 }).fastForwardSpeed).toBe(2);
    expect(normalizeSettings({ fastForwardSpeed: 3 }).fastForwardSpeed).toBe(3);
    expect(normalizeSettings({ fastForwardSpeed: 4 }).fastForwardSpeed).toBe(4);
    expect(normalizeSettings({ fastForwardSpeed: 'unlimited' }).fastForwardSpeed).toBe('unlimited');

    // Invalid / out-of-range values fall back safely to default 3
    expect(normalizeSettings({ fastForwardSpeed: 1 as unknown as 2 }).fastForwardSpeed).toBe(3);
    expect(normalizeSettings({ fastForwardSpeed: 10 as unknown as 2 }).fastForwardSpeed).toBe(3);
    expect(normalizeSettings({ fastForwardSpeed: 'turbo' as unknown as 2 }).fastForwardSpeed).toBe(3);

    // Persisting and loading 'unlimited' round-trips cleanly
    const storage = new MemoryStorage();
    await storage.saveSettings({
      ...defaults,
      fastForwardSpeed: 'unlimited',
    });
    const loaded = await storage.getSettings();
    expect(loaded.fastForwardSpeed).toBe('unlimited');

    // Legacy settings object with Select [8, 6] and no fastForwardButtons migrates on normalize
    const legacyNormalized = normalizeSettings({
      fastForwardSpeed: 2,
      gamepad: {
        deadzone: 0.3,
        rewindButtons: [7],
        bindings: {
          ...defaults.gamepad.bindings,
          Select: [8, 6],
        },
      } as unknown as typeof defaults.gamepad,
    });
    expect(legacyNormalized.fastForwardSpeed).toBe(2);
    expect(legacyNormalized.gamepad.bindings.Select).toEqual([8, 3]);
    expect(legacyNormalized.gamepad.fastForwardButtons).toEqual([6]);
  });

  it('non-destructively upgrades IndexedDB v1 -> v2 and supports saveMetadata & saveBackups CRUD', async () => {
    const mockIdb = createMockIdbFactory(1);
    // Pre-populate v1 stores as if an existing user already had ROMs and raw .sav bytes stored
    const existingRawSav = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
    mockIdb.stores.set('bios', { keyPath: 'key', data: new Map() });
    mockIdb.stores.set('roms', {
      keyPath: 'id',
      data: new Map([
        [
          'BPEE-0001',
          {
            id: 'BPEE-0001',
            title: 'POKEMON EMER',
            gameCode: 'BPEE',
            fileName: 'emerald.gba',
            bytes: new Uint8Array([1, 2, 3, 4]).buffer,
            size: 4,
            addedAt: 100,
            lastPlayedAt: 200,
          },
        ],
      ]),
    });
    mockIdb.stores.set('saves', {
      keyPath: 'romId',
      data: new Map([
        [
          'BPEE-0001',
          {
            romId: 'BPEE-0001',
            bytes: existingRawSav.slice().buffer,
            updatedAt: 5000,
          },
        ],
      ]),
    });
    mockIdb.stores.set('savestates', { keyPath: 'key', data: new Map() });
    mockIdb.stores.set('settings', { keyPath: 'key', data: new Map() });

    const idbStorage = new IndexedDbStorage(mockIdb.factory, 'test-upgrade-db');

    // Opening triggers v1 -> v3 upgrade without touching existing saves
    const saveBefore = await idbStorage.getSave('BPEE-0001');
    expect(mockIdb.getVersion()).toBe(3);
    expect(mockIdb.stores.has('saveMetadata')).toBe(true);
    expect(mockIdb.stores.has('saveBackups')).toBe(true);
    expect(mockIdb.stores.has('gameMetadata')).toBe(true);
    expect(new Uint8Array(saveBefore!.bytes)).toEqual(existingRawSav);

    // Sidecar save screenshot metadata CRUD
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7]);
    await idbStorage.putSaveMetadata('BPEE-0001', pngBytes, 240, 160, 6000);
    const loadedMeta = await idbStorage.getSaveMetadata('BPEE-0001');
    expect(loadedMeta?.width).toBe(240);
    expect(loadedMeta?.height).toBe(160);
    expect(loadedMeta?.updatedAt).toBe(6000);
    expect(loadedMeta?.screenshotPng).toEqual(pngBytes);

    // Pre-overwrite backup CRUD
    await idbStorage.putSaveBackup('BPEE-0001', existingRawSav, 'new_emerald.sav', 7000);
    const backup = await idbStorage.getSaveBackup('BPEE-0001');
    expect(new Uint8Array(backup!.bytes)).toEqual(existingRawSav);
    expect(backup?.replacedByFileName).toBe('new_emerald.sav');

    // listRoms surfaces sidecar screenshot + backup flags cleanly
    const roms = await idbStorage.listRoms();
    expect(roms).toHaveLength(1);
    expect(roms[0].hasSave).toBe(true);
    expect(roms[0].saveScreenshotPng).toEqual(pngBytes);
    expect(roms[0].hasPreOverwriteBackup).toBe(true);

    // Raw .sav bytes remain 100% untouched
    const saveAfter = await idbStorage.getSave('BPEE-0001');
    expect(new Uint8Array(saveAfter!.bytes)).toEqual(existingRawSav);

    // Deleting save cleans up sidecar screenshot metadata too
    await idbStorage.deleteSave('BPEE-0001');
    expect(await idbStorage.getSave('BPEE-0001')).toBeNull();
    expect(await idbStorage.getSaveMetadata('BPEE-0001')).toBeNull();

    // Deleting ROM cleans up remaining backup record too
    await idbStorage.deleteRom('BPEE-0001');
    expect(await idbStorage.getSaveBackup('BPEE-0001')).toBeNull();
  });

  it('non-destructively upgrades IndexedDB v2 -> v3, round-trips offline gameMetadata cache, and cleans up on deleteRom', async () => {
    const mockIdb = createMockIdbFactory(2);
    const existingRawSav = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
    const existingScreenshot = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    mockIdb.stores.set('bios', { keyPath: 'key', data: new Map() });
    mockIdb.stores.set('roms', {
      keyPath: 'id',
      data: new Map([
        [
          'AMTE-9999',
          {
            id: 'AMTE-9999',
            title: 'METROID4USA',
            gameCode: 'AMTE',
            fileName: 'fusion.gba',
            bytes: new Uint8Array([4, 3, 2, 1]).buffer,
            size: 4,
            addedAt: 1000,
            lastPlayedAt: 2000,
          },
        ],
      ]),
    });
    mockIdb.stores.set('saves', {
      keyPath: 'romId',
      data: new Map([
        [
          'AMTE-9999',
          {
            romId: 'AMTE-9999',
            bytes: existingRawSav.slice().buffer,
            updatedAt: 3000,
          },
        ],
      ]),
    });
    mockIdb.stores.set('saveMetadata', {
      keyPath: 'romId',
      data: new Map([
        [
          'AMTE-9999',
          {
            romId: 'AMTE-9999',
            screenshotPng: existingScreenshot.slice(),
            width: 240,
            height: 160,
            updatedAt: 3500,
          },
        ],
      ]),
    });
    mockIdb.stores.set('saveBackups', { keyPath: 'romId', data: new Map() });
    mockIdb.stores.set('savestates', { keyPath: 'key', data: new Map() });
    mockIdb.stores.set('settings', { keyPath: 'key', data: new Map() });

    const idbStorage = new IndexedDbStorage(mockIdb.factory, 'test-upgrade-v2-v3');

    // First open upgrades v2 -> v3 while preserving all v2 stores untouched
    const romsBefore = await idbStorage.listRoms();
    expect(mockIdb.getVersion()).toBe(3);
    expect(mockIdb.stores.has('gameMetadata')).toBe(true);
    expect(romsBefore).toHaveLength(1);
    expect(romsBefore[0].hasSave).toBe(true);
    expect(romsBefore[0].saveScreenshotPng).toEqual(existingScreenshot);
    expect(romsBefore[0].coverArtBytes).toBeNull();
    expect(romsBefore[0].coverArtMimeType).toBeNull();

    // Cache cover art & metadata snapshot offline
    const coverPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 42, 43, 44, 45]);
    await idbStorage.putGameMetadata({
      romId: 'AMTE-9999',
      gameCode: 'AMTE',
      title: 'Metroid Fusion',
      year: 2002,
      genre: 'Action-Adventure',
      players: '1',
      description: 'Side-scrolling sci-fi adventure.',
      source: 'bundled',
      coverArtBytes: coverPng,
      coverArtMimeType: 'image/png',
      coverArtUrl: 'https://example.invalid/Metroid%20Fusion%20(USA).png',
      fetchedAt: 9000,
    });

    const cached = await idbStorage.getGameMetadata('AMTE-9999');
    expect(cached).not.toBeNull();
    expect(cached?.title).toBe('Metroid Fusion');
    expect(cached?.year).toBe(2002);
    expect(cached?.coverArtMimeType).toBe('image/png');
    expect(cached?.coverArtBytes).toEqual(coverPng);
    expect(cached?.fetchedAt).toBe(9000);

    // listRoms surfaces both PR #254 save screenshot AND cached cover art cleanly
    const romsAfter = await idbStorage.listRoms();
    expect(romsAfter[0].saveScreenshotPng).toEqual(existingScreenshot);
    expect(romsAfter[0].coverArtBytes).toEqual(coverPng);
    expect(romsAfter[0].coverArtMimeType).toBe('image/png');
    expect(romsAfter[0].gameMetadataFetchedAt).toBe(9000);

    // Existing raw .sav bytes remain 100% untouched
    const saveAfter = await idbStorage.getSave('AMTE-9999');
    expect(new Uint8Array(saveAfter!.bytes)).toEqual(existingRawSav);

    // Deleting the ROM removes the sidecar gameMetadata cache entry too
    await idbStorage.deleteRom('AMTE-9999');
    expect(await idbStorage.getGameMetadata('AMTE-9999')).toBeNull();
    expect(await idbStorage.listRoms()).toHaveLength(0);
  });

  it('MemoryStorage persists gameMetadata and removes it on deleteRom', async () => {
    const storage = new MemoryStorage();
    await storage.saveRom({
      id: 'BZME-0001',
      title: 'ZELDA MINISH',
      gameCode: 'BZME',
      fileName: 'minish.gba',
      bytes: new Uint8Array([1, 2, 3, 4]),
      size: 4,
      addedAt: 100,
      lastPlayedAt: 200,
    });

    const coverBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 5, 6]);
    await storage.putGameMetadata({
      romId: 'BZME-0001',
      gameCode: 'BZME',
      title: 'The Legend of Zelda: The Minish Cap',
      year: 2005,
      genre: 'Action-Adventure',
      players: '1',
      description: 'Top-down adventure.',
      source: 'bundled',
      coverArtBytes: coverBytes,
      coverArtMimeType: 'image/png',
      coverArtUrl: null,
      fetchedAt: 12345,
    });

    const roms = await storage.listRoms();
    expect(roms[0].coverArtBytes).toEqual(coverBytes);
    expect(roms[0].coverArtMimeType).toBe('image/png');

    await storage.deleteRom('BZME-0001');
    expect(await storage.getGameMetadata('BZME-0001')).toBeNull();
  });
});
