import { describe, expect, it, vi } from 'vitest';
import { encodeRgb24ToPng } from '../pngEncoder';
import { buildSaveBundleZip } from '../saveBundle';
import {
  importSaveForLibraryRom,
  importSaveIntoActiveGame,
  restorePreOverwriteSaveBackup,
  type SaveEmulatorLike,
} from '../saveImport';
import { MemoryStorage } from '../storage';

class MockEmulator implements SaveEmulatorLike {
  backup: Uint8Array | null;
  dirty = false;
  skippedBios = false;
  freed = false;
  private readonly expectedSize: number;

  constructor(options: { hasBackup: boolean; expectedSize?: number }) {
    this.expectedSize = options.expectedSize ?? 32 * 1024;
    this.backup = options.hasBackup ? new Uint8Array(this.expectedSize).fill(0xff) : null;
  }

  has_backup(): boolean {
    return this.backup !== null;
  }

  is_backup_dirty(): boolean {
    return this.dirty;
  }

  clear_backup_dirty(): void {
    this.dirty = false;
  }

  import_backup(data: Uint8Array): void {
    if (!this.backup) {
      throw new Error('cartridge has no detected backup save memory (SRAM/Flash/EEPROM)');
    }
    if (data.byteLength === this.expectedSize) {
      this.backup = new Uint8Array(data);
      this.dirty = false;
      return;
    }
    if (data.byteLength === this.expectedSize + 16) {
      // Strip 16-byte legacy RTC footer
      this.backup = new Uint8Array(data.subarray(0, this.expectedSize));
      this.dirty = false;
      return;
    }
    throw new Error(
      `invalid Flash 128 KB save size: ${data.byteLength} bytes (expected ${this.expectedSize} bytes)`,
    );
  }

  export_backup(): Uint8Array | undefined {
    return this.backup ? new Uint8Array(this.backup) : undefined;
  }

  skip_bios(): void {
    this.skippedBios = true;
  }

  free(): void {
    this.freed = true;
  }
}

async function seedStorageWithRomAndSave() {
  const storage = new MemoryStorage();
  await storage.saveBios(new Uint8Array(16384).fill(0x11), 'gba_bios.bin');
  await storage.saveRom({
    id: 'BPEE-12345678',
    title: 'POKEMON EMER',
    gameCode: 'BPEE',
    fileName: 'emerald.gba',
    bytes: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
    size: 4,
    addedAt: 100,
    lastPlayedAt: 200,
  });
  const existingSave = new Uint8Array(128 * 1024).fill(0x55);
  existingSave[0] = 0xaa;
  existingSave[1] = 0xbb;
  await storage.putSave('BPEE-12345678', existingSave);
  return { storage, existingSave };
}

describe('.sav import validation, normalization, and no-overwrite guarantees', () => {
  it('library import normalizes compatible legacy .sav (e.g. +16B RTC footer) and writes canonical bytes', async () => {
    const { storage } = await seedStorageWithRomAndSave();
    const legacySaveWithRtc = new Uint8Array(128 * 1024 + 16).fill(0x22);
    legacySaveWithRtc[0] = 0xde;
    legacySaveWithRtc[1] = 0xad;
    legacySaveWithRtc.set(new Uint8Array(16).fill(0x99), 128 * 1024);

    const result = await importSaveForLibraryRom({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'emerald_old_x86_64.sav',
      saveBytes: legacySaveWithRtc,
      validateAndNormalizeBackup: (_rom, save) => {
        expect(save.byteLength).toBe(128 * 1024 + 16);
        return save.slice(0, 128 * 1024);
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.romTitle).toBe('POKEMON EMER');
    expect(result.normalizedBytes.byteLength).toBe(128 * 1024);

    const stored = await storage.getSave('BPEE-12345678');
    expect(stored).not.toBeNull();
    const storedBytes = new Uint8Array(stored!.bytes);
    expect(storedBytes.byteLength).toBe(128 * 1024);
    expect(storedBytes[0]).toBe(0xde);
    expect(storedBytes[1]).toBe(0xad);
  });

  it('library import fails loudly on incompatible/corrupt/empty .sav and NEVER overwrites existing save', async () => {
    const { storage, existingSave } = await seedStorageWithRomAndSave();

    // 1. Empty file
    const emptyRes = await importSaveForLibraryRom({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'empty.sav',
      saveBytes: new Uint8Array(0),
      validateAndNormalizeBackup: () => {
        throw new Error('should not be called');
      },
    });
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.error).toContain('empty');

    // 2. Wrong size (64 KB into 128 KB Flash)
    const mismatchRes = await importSaveForLibraryRom({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'wrong_size.sav',
      saveBytes: new Uint8Array(64 * 1024),
      validateAndNormalizeBackup: () => {
        throw new Error('invalid Flash 128 KB save size: 65536 bytes (expected 131072 bytes)');
      },
    });
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) {
      expect(mismatchRes.error).toContain('65536');
      expect(mismatchRes.error).toContain('131072');
    }

    // 3. Desktop .savestate file imported as .sav
    const stateRes = await importSaveForLibraryRom({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'emerald.savestate',
      saveBytes: new Uint8Array(350 * 1024),
      validateAndNormalizeBackup: () => {
        throw new Error('invalid Flash 128 KB save size: 358400 bytes (expected 131072 bytes)');
      },
    });
    expect(stateRes.ok).toBe(false);
    if (!stateRes.ok) expect(stateRes.error).toContain('Save States');

    // 4. No ROM selected
    const noRomRes = await importSaveForLibraryRom({
      storage,
      romId: null,
      fileName: 'valid.sav',
      saveBytes: new Uint8Array(128 * 1024),
      validateAndNormalizeBackup: () => new Uint8Array(128 * 1024),
    });
    expect(noRomRes.ok).toBe(false);
    if (!noRomRes.ok) expect(noRomRes.error).toContain('No ROM selected');

    // Existing IndexedDB save must be 100% untouched byte-for-byte
    const stored = await storage.getSave('BPEE-12345678');
    expect(new Uint8Array(stored!.bytes)).toEqual(existingSave);
  });

  it('in-game import cold-boots fresh emulator with imported legacy .sav without clobbering', async () => {
    const { storage } = await seedStorageWithRomAndSave();

    const importedLegacy = new Uint8Array(128 * 1024 + 16).fill(0x77);
    importedLegacy[0] = 0xca;
    importedLegacy[1] = 0xfe;

    const result = await importSaveIntoActiveGame({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'x86_64_emerald.sav',
      saveBytes: importedLegacy,
      skipBios: true,
      createEmulator: () => new MockEmulator({ hasBackup: true, expectedSize: 128 * 1024 }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Fresh emulator has imported bytes loaded, BIOS skipped, and dirty flag cleared (no clobber)
    expect(result.emulator.freed).toBe(false);
    expect(result.emulator.skippedBios).toBe(true);
    expect(result.emulator.is_backup_dirty()).toBe(false);
    const liveBackup = result.emulator.export_backup()!;
    expect(liveBackup.byteLength).toBe(128 * 1024);
    expect(liveBackup[0]).toBe(0xca);
    expect(liveBackup[1]).toBe(0xfe);

    // Storage has the canonical normalized bytes
    const stored = await storage.getSave('BPEE-12345678');
    expect(new Uint8Array(stored!.bytes)).toEqual(liveBackup);
  });

  it('in-game import fails loudly on bad .sav, frees candidate emulator, and leaves existing save intact', async () => {
    const { storage, existingSave } = await seedStorageWithRomAndSave();
    const candidates: MockEmulator[] = [];

    const badRes = await importSaveIntoActiveGame({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'corrupt.sav',
      saveBytes: new Uint8Array(1024),
      skipBios: true,
      createEmulator: () => {
        const emu = new MockEmulator({ hasBackup: true, expectedSize: 128 * 1024 });
        candidates.push(emu);
        return emu;
      },
    });

    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error).toContain('1024');
      expect(badRes.error).toContain('131072');
    }
    expect(candidates).toHaveLength(1);
    expect(candidates[0].freed).toBe(true);

    // Existing save in storage must be 100% intact
    const stored = await storage.getSave('BPEE-12345678');
    expect(new Uint8Array(stored!.bytes)).toEqual(existingSave);
  });

  it('in-game import fails loudly when ROM has no backup media and frees candidate emulator', async () => {
    const { storage, existingSave } = await seedStorageWithRomAndSave();
    const candidates: MockEmulator[] = [];
    const putSaveSpy = vi.spyOn(storage, 'putSave');

    const res = await importSaveIntoActiveGame({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'test.sav',
      saveBytes: new Uint8Array(32 * 1024),
      skipBios: false,
      createEmulator: () => {
        const emu = new MockEmulator({ hasBackup: false });
        candidates.push(emu);
        return emu;
      },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('no detected backup save memory');
    expect(candidates[0].freed).toBe(true);
    expect(putSaveSpy).not.toHaveBeenCalled();

    const stored = await storage.getSave('BPEE-12345678');
    expect(new Uint8Array(stored!.bytes)).toEqual(existingSave);
  });

  it('prompts before overwriting an existing save, creates a restorable backup, and respects cancellation', async () => {
    const { storage, existingSave } = await seedStorageWithRomAndSave();
    const newSave = new Uint8Array(128 * 1024).fill(0x33);
    newSave[0] = 0xbe;
    newSave[1] = 0xef;

    // 1. User declines overwrite -> existing save untouched and no backup created
    const cancelRes = await importSaveForLibraryRom({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'replacement.sav',
      saveBytes: newSave,
      validateAndNormalizeBackup: (_rom, save) => save,
      confirmOverwrite: (ctx) => {
        expect(ctx.romTitle).toBe('POKEMON EMER');
        expect(ctx.existingSaveBytes).toEqual(existingSave);
        return false;
      },
    });
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) expect(cancelRes.cancelled).toBe(true);
    expect(new Uint8Array((await storage.getSave('BPEE-12345678'))!.bytes)).toEqual(existingSave);
    expect(await storage.getSaveBackup('BPEE-12345678')).toBeNull();

    // 2. User confirms overwrite -> backup stored automatically, new save written, and backup is restorable
    const okRes = await importSaveForLibraryRom({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'replacement.sav',
      saveBytes: newSave,
      validateAndNormalizeBackup: (_rom, save) => save,
      confirmOverwrite: () => true,
    });
    expect(okRes.ok).toBe(true);
    if (!okRes.ok) return;
    expect(okRes.overwritten).toBe(true);
    expect(okRes.backupCreated).toBe(true);
    expect(new Uint8Array((await storage.getSave('BPEE-12345678'))!.bytes)).toEqual(newSave);

    const backup = await storage.getSaveBackup('BPEE-12345678');
    expect(backup).not.toBeNull();
    expect(new Uint8Array(backup!.bytes)).toEqual(existingSave);

    // 3. Restoring pre-overwrite backup brings back exact original bytes
    const restored = await restorePreOverwriteSaveBackup(storage, 'BPEE-12345678');
    expect(restored.ok).toBe(true);
    expect(new Uint8Array((await storage.getSave('BPEE-12345678'))!.bytes)).toEqual(existingSave);
    expect(await storage.getSaveBackup('BPEE-12345678')).toBeNull();
  });

  it('rolls back existing save and reports loud error if storage.putSave fails during overwrite', async () => {
    const { storage, existingSave } = await seedStorageWithRomAndSave();
    const newSave = new Uint8Array(128 * 1024).fill(0x77);
    const realPutSave = storage.putSave.bind(storage);
    let attempts = 0;

    storage.putSave = async (romId, bytes) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('QuotaExceededError');
      }
      return realPutSave(romId, bytes);
    };

    const failRes = await importSaveForLibraryRom({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'incoming.sav',
      saveBytes: newSave,
      validateAndNormalizeBackup: (_rom, save) => save,
      confirmOverwrite: () => true,
    });
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) expect(failRes.error).toContain('QuotaExceededError');

    // Rollback + pre-overwrite backup both preserve the original save
    expect(new Uint8Array((await storage.getSave('BPEE-12345678'))!.bytes)).toEqual(existingSave);
    const backup = await storage.getSaveBackup('BPEE-12345678');
    expect(new Uint8Array(backup!.bytes)).toEqual(existingSave);
  });

  it('imports a save-bundle .zip restoring both .sav bytes and screenshot sidecar metadata', async () => {
    const { storage } = await seedStorageWithRomAndSave();
    const bundledSav = new Uint8Array(128 * 1024).fill(0x42);
    const rgb = new Uint8Array(240 * 160 * 3).fill(0x88);
    const png = await encodeRgb24ToPng(rgb, 240, 160);

    const zipBytes = await buildSaveBundleZip({
      romId: 'BPEE-12345678',
      romTitle: 'POKEMON EMER',
      gameCode: 'BPEE',
      saveBytes: bundledSav,
      saveUpdatedAt: 1700001234000,
      screenshotPng: png,
      screenshotWidth: 240,
      screenshotHeight: 160,
    });

    const res = await importSaveForLibraryRom({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'POKEMON_EMER_save.zip',
      saveBytes: zipBytes,
      validateAndNormalizeBackup: (_rom, save) => save,
      confirmOverwrite: () => true,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.restoredScreenshot).toBe(true);
    expect(new Uint8Array((await storage.getSave('BPEE-12345678'))!.bytes)).toEqual(bundledSav);
    const meta = await storage.getSaveMetadata('BPEE-12345678');
    expect(meta?.screenshotPng).toEqual(png);
    expect(meta?.width).toBe(240);
    expect(meta?.height).toBe(160);

    // Subsequent plain .sav import clears stale screenshot sidecar cleanly
    const plainRes = await importSaveForLibraryRom({
      storage,
      romId: 'BPEE-12345678',
      fileName: 'plain_emerald.sav',
      saveBytes: new Uint8Array(128 * 1024).fill(0x11),
      validateAndNormalizeBackup: (_rom, save) => save,
      confirmOverwrite: () => true,
    });
    expect(plainRes.ok).toBe(true);
    if (plainRes.ok) expect(plainRes.restoredScreenshot).toBe(false);
    expect(await storage.getSaveMetadata('BPEE-12345678')).toBeNull();
  });
});
