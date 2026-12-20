import { parseSaveFileOrBundle } from './saveBundle';
import type { StorageBackend } from './storage';

export interface SaveEmulatorLike {
  has_backup(): boolean;
  is_backup_dirty(): boolean;
  clear_backup_dirty(): void;
  import_backup(data: Uint8Array): void;
  export_backup(): Uint8Array | undefined;
  skip_bios(): void;
  free(): void;
}

export interface SaveOverwriteContext {
  romId: string;
  romTitle: string;
  incomingFileName: string;
  incomingSizeBytes: number;
  existingSaveBytes: Uint8Array;
  existingSaveUpdatedAt: number;
}

export interface LibrarySaveImportResult {
  ok: true;
  romTitle: string;
  normalizedBytes: Uint8Array;
  updatedAt: number;
  overwritten: boolean;
  backupCreated: boolean;
  previousSaveBytes: Uint8Array | null;
  restoredScreenshot: boolean;
}

export interface SaveImportFailure {
  ok: false;
  error: string;
  cancelled?: boolean;
}

export interface ActiveGameSaveImportResult<TEmu extends SaveEmulatorLike> {
  ok: true;
  emulator: TEmu;
  normalizedBytes: Uint8Array;
  updatedAt: number;
  restoredScreenshot: boolean;
  backupCreated: boolean;
}

function formatImportError(err: unknown, fileName: string, byteLength: number): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw.replace(/^Error:\s*/i, '').trim() || 'incompatible save file';
  const lowerName = fileName.toLowerCase();

  if (lowerName.endsWith('.savestate')) {
    return `Cannot import "${fileName}" as a .sav battery save (${cleaned}). Use Save States for .savestate files.`;
  }
  if (lowerName.endsWith('.gba') || lowerName.endsWith('.zip')) {
    return `Cannot import "${fileName}" as a .sav file: selected file looks like a ROM, not a battery save (${cleaned}).`;
  }
  if (byteLength === 0) {
    return `Cannot import "${fileName || 'file'}": file is empty (0 bytes).`;
  }
  return `Cannot import "${fileName || '.sav'}": ${cleaned}`;
}

/**
 * Validates and normalizes a `.sav` file (or RustBoyAdvance save-bundle `.zip`)
 * against the target ROM's cartridge backup media BEFORE writing anything to IndexedDB.
 *
 * Safety guarantees:
 * 1. On validation failure, any existing save in storage remains 100% untouched.
 * 2. When an existing save would be overwritten:
 *    - Calls `confirmOverwrite` (if provided) and aborts without touching storage if declined.
 *    - Automatically persists a restorable pre-overwrite backup record in `saveBackups`.
 *    - Rolls back to the existing save bytes if persisting the new save fails.
 * 3. Preserves raw `.sav` bytes unmodified; if a save bundle includes a valid `screenshot.png`,
 *    restores it into the `saveMetadata` sidecar store.
 */
export async function importSaveForLibraryRom(params: {
  storage: StorageBackend;
  romId: string | null;
  fileName: string;
  saveBytes: Uint8Array;
  validateAndNormalizeBackup: (romBytes: Uint8Array, saveBytes: Uint8Array) => Uint8Array;
  confirmOverwrite?: (ctx: SaveOverwriteContext) => Promise<boolean> | boolean;
}): Promise<LibrarySaveImportResult | SaveImportFailure> {
  const { storage, romId, fileName, saveBytes, validateAndNormalizeBackup, confirmOverwrite } =
    params;

  if (!romId) {
    return { ok: false, error: 'No ROM selected for .sav import.' };
  }

  const rom = await storage.getRom(romId);
  if (!rom) {
    return { ok: false, error: 'Selected ROM was not found in your library.' };
  }

  if (saveBytes.byteLength === 0) {
    return { ok: false, error: formatImportError('save file is empty', fileName, 0) };
  }

  let parsed;
  try {
    parsed = await parseSaveFileOrBundle(fileName, saveBytes);
  } catch (err) {
    return { ok: false, error: formatImportError(err, fileName, saveBytes.byteLength) };
  }

  if (parsed.saveBytes.byteLength === 0) {
    return { ok: false, error: formatImportError('save file is empty', parsed.saveFileName, 0) };
  }

  let normalizedBytes: Uint8Array;
  try {
    normalizedBytes = validateAndNormalizeBackup(new Uint8Array(rom.bytes), parsed.saveBytes);
  } catch (err) {
    return {
      ok: false,
      error: formatImportError(err, parsed.saveFileName, parsed.saveBytes.byteLength),
    };
  }

  const existingSave = await storage.getSave(rom.id);
  const existingBytes = existingSave ? new Uint8Array(existingSave.bytes).slice() : null;
  let backupCreated = false;

  if (existingSave && existingBytes) {
    if (confirmOverwrite) {
      const confirmed = await confirmOverwrite({
        romId: rom.id,
        romTitle: rom.title,
        incomingFileName: fileName,
        incomingSizeBytes: normalizedBytes.byteLength,
        existingSaveBytes: existingBytes,
        existingSaveUpdatedAt: existingSave.updatedAt,
      });
      if (!confirmed) {
        return {
          ok: false,
          cancelled: true,
          error: `Cancelled overwriting existing save for "${rom.title}".`,
        };
      }
    }

    try {
      await storage.putSaveBackup(rom.id, existingBytes, fileName);
      backupCreated = true;
    } catch (err) {
      return {
        ok: false,
        error: `Could not create safety backup of existing save before overwrite: ${String(err)}`,
      };
    }
  }

  let record;
  try {
    record = await storage.putSave(rom.id, normalizedBytes);
  } catch (err) {
    // Attempt automatic rollback if we had an existing save
    if (existingBytes) {
      try {
        await storage.putSave(rom.id, existingBytes);
      } catch {
        // Backup remains in saveBackups store
      }
    }
    return {
      ok: false,
      error: `Failed to store imported .sav in browser storage (existing save preserved): ${String(err)}`,
    };
  }

  let restoredScreenshot = false;
  try {
    if (parsed.screenshotPng && parsed.screenshotWidth && parsed.screenshotHeight) {
      await storage.putSaveMetadata(
        rom.id,
        parsed.screenshotPng,
        parsed.screenshotWidth,
        parsed.screenshotHeight,
        parsed.screenshotUpdatedAt ?? record.updatedAt,
      );
      restoredScreenshot = true;
    } else {
      // Plain .sav import has no screenshot: remove stale thumbnail from any earlier save
      await storage.deleteSaveMetadata(rom.id);
    }
  } catch {
    // Sidecar thumbnail failure must never fail or roll back a valid .sav import
  }

  return {
    ok: true,
    romTitle: rom.title,
    normalizedBytes,
    updatedAt: record.updatedAt,
    overwritten: existingSave !== null,
    backupCreated,
    previousSaveBytes: existingBytes,
    restoredScreenshot,
  };
}

/**
 * Restores the automatic pre-overwrite backup `.sav` for a ROM back into active storage.
 */
export async function restorePreOverwriteSaveBackup(
  storage: StorageBackend,
  romId: string,
): Promise<{ ok: true; bytes: Uint8Array; updatedAt: number } | { ok: false; error: string }> {
  const backup = await storage.getSaveBackup(romId);
  if (!backup) {
    return { ok: false, error: 'No pre-overwrite save backup found for this game.' };
  }
  const bytes = new Uint8Array(backup.bytes).slice();
  try {
    const rec = await storage.putSave(romId, bytes);
    await storage.deleteSaveBackup(romId);
    await storage.deleteSaveMetadata(romId);
    return { ok: true, bytes, updatedAt: rec.updatedAt };
  } catch (err) {
    return { ok: false, error: `Failed to restore previous save backup: ${String(err)}` };
  }
}

/**
 * Validates a `.sav` file (or save-bundle `.zip`) inside a fresh cold-boot Emulator instance
 * BEFORE touching IndexedDB or the currently running Emulator.
 *
 * On failure: frees the candidate Emulator and leaves both the running Emulator and
 * IndexedDB completely untouched.
 *
 * On success: creates a pre-overwrite backup if an existing save exists, persists the canonical
 * normalized bytes to IndexedDB, and returns the new cold-boot Emulator (with backup pre-loaded
 * and `is_backup_dirty() === false`) so the caller can swap out the old Emulator WITHOUT flushing
 * stale RAM over the import.
 */
export async function importSaveIntoActiveGame<TEmu extends SaveEmulatorLike>(params: {
  storage: StorageBackend;
  romId: string | null;
  fileName: string;
  saveBytes: Uint8Array;
  skipBios: boolean;
  createEmulator: (biosBytes: Uint8Array, romBytes: Uint8Array) => TEmu;
  confirmOverwrite?: (ctx: SaveOverwriteContext) => Promise<boolean> | boolean;
}): Promise<ActiveGameSaveImportResult<TEmu> | SaveImportFailure> {
  const { storage, romId, fileName, saveBytes, skipBios, createEmulator, confirmOverwrite } =
    params;

  if (!romId) {
    return { ok: false, error: 'No active game loaded. Select a ROM first.' };
  }

  if (saveBytes.byteLength === 0) {
    return { ok: false, error: formatImportError('save file is empty', fileName, 0) };
  }

  let parsed;
  try {
    parsed = await parseSaveFileOrBundle(fileName, saveBytes);
  } catch (err) {
    return { ok: false, error: formatImportError(err, fileName, saveBytes.byteLength) };
  }

  const [bios, rom] = await Promise.all([storage.getBios(), storage.getRom(romId)]);
  if (!bios) {
    return { ok: false, error: 'GBA BIOS is missing from storage; cannot reload game with .sav.' };
  }
  if (!rom) {
    return { ok: false, error: 'Active ROM was not found in storage; cannot reload game with .sav.' };
  }

  let candidate: TEmu | null = null;
  try {
    candidate = createEmulator(new Uint8Array(bios.bytes), new Uint8Array(rom.bytes));

    if (!candidate.has_backup()) {
      throw new Error('cartridge has no detected backup save memory (SRAM/Flash/EEPROM)');
    }

    candidate.import_backup(parsed.saveBytes);
    const exported = candidate.export_backup();
    if (!exported || exported.byteLength === 0) {
      throw new Error('emulator did not produce backup bytes after import');
    }

    const normalizedBytes = new Uint8Array(exported.byteLength);
    normalizedBytes.set(exported);

    if (skipBios) {
      candidate.skip_bios();
    }
    candidate.clear_backup_dirty();

    const existingSave = await storage.getSave(rom.id);
    const existingBytes = existingSave ? new Uint8Array(existingSave.bytes).slice() : null;
    let backupCreated = false;

    if (existingSave && existingBytes) {
      if (confirmOverwrite) {
        const confirmed = await confirmOverwrite({
          romId: rom.id,
          romTitle: rom.title,
          incomingFileName: fileName,
          incomingSizeBytes: normalizedBytes.byteLength,
          existingSaveBytes: existingBytes,
          existingSaveUpdatedAt: existingSave.updatedAt,
        });
        if (!confirmed) {
          candidate.free();
          candidate = null;
          return {
            ok: false,
            cancelled: true,
            error: `Cancelled overwriting existing save for "${rom.title}".`,
          };
        }
      }
      await storage.putSaveBackup(rom.id, existingBytes, fileName);
      backupCreated = true;
    }

    const record = await storage.putSave(rom.id, normalizedBytes);

    let restoredScreenshot = false;
    try {
      if (parsed.screenshotPng && parsed.screenshotWidth && parsed.screenshotHeight) {
        await storage.putSaveMetadata(
          rom.id,
          parsed.screenshotPng,
          parsed.screenshotWidth,
          parsed.screenshotHeight,
          parsed.screenshotUpdatedAt ?? record.updatedAt,
        );
        restoredScreenshot = true;
      } else {
        await storage.deleteSaveMetadata(rom.id);
      }
    } catch {
      // Sidecar screenshot failure must never block save import
    }

    const readyEmulator = candidate;
    candidate = null;

    return {
      ok: true,
      emulator: readyEmulator,
      normalizedBytes,
      updatedAt: record.updatedAt,
      restoredScreenshot,
      backupCreated,
    };
  } catch (err) {
    if (candidate) {
      candidate.free();
    }
    return {
      ok: false,
      error: formatImportError(err, parsed.saveFileName, parsed.saveBytes.byteLength),
    };
  }
}
