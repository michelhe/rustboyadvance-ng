import { describe, expect, it } from 'vitest';
import {
  createDefaultSettings,
  MemoryStorage,
  normalizeSettings,
  parseLegacyBiosLocalStorage,
} from '../storage';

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

  it('persists and normalizes rewindEnabled, rewindSpeed, and gamepad rewindButtons settings', async () => {
    const defaults = createDefaultSettings();
    expect(defaults.rewindEnabled).toBe(true);
    expect(defaults.rewindSpeed).toBe(2);
    expect(defaults.gamepad.rewindButtons).toEqual([7]);

    // Invalid/out-of-range values fall back safely
    const normalized = normalizeSettings({ rewindEnabled: false, rewindSpeed: 99 });
    expect(normalized.rewindEnabled).toBe(false);
    expect(normalized.rewindSpeed).toBe(2);

    const storage = new MemoryStorage();
    await storage.saveSettings({
      ...defaults,
      rewindEnabled: false,
      rewindSpeed: 4,
    });
    const loaded = await storage.getSettings();
    expect(loaded.rewindEnabled).toBe(false);
    expect(loaded.rewindSpeed).toBe(4);
  });
});
