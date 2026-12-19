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

export interface LibrarySaveImportResult {
  ok: true;
  romTitle: string;
  normalizedBytes: Uint8Array;
}

export interface SaveImportFailure {
  ok: false;
  error: string;
}

export interface ActiveGameSaveImportResult<TEmu extends SaveEmulatorLike> {
  ok: true;
  emulator: TEmu;
  normalizedBytes: Uint8Array;
  updatedAt: number;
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
 * Validates and normalizes a `.sav` file against the target ROM's cartridge backup
 * media BEFORE writing anything to IndexedDB. On failure, any existing save in storage
 * remains completely untouched.
 */
export async function importSaveForLibraryRom(params: {
  storage: StorageBackend;
  romId: string | null;
  fileName: string;
  saveBytes: Uint8Array;
  validateAndNormalizeBackup: (romBytes: Uint8Array, saveBytes: Uint8Array) => Uint8Array;
}): Promise<LibrarySaveImportResult | SaveImportFailure> {
  const { storage, romId, fileName, saveBytes, validateAndNormalizeBackup } = params;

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

  let normalizedBytes: Uint8Array;
  try {
    normalizedBytes = validateAndNormalizeBackup(new Uint8Array(rom.bytes), saveBytes);
  } catch (err) {
    return { ok: false, error: formatImportError(err, fileName, saveBytes.byteLength) };
  }

  try {
    await storage.putSave(rom.id, normalizedBytes);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to store imported .sav in browser storage: ${String(err)}`,
    };
  }

  return {
    ok: true,
    romTitle: rom.title,
    normalizedBytes,
  };
}

/**
 * Validates a `.sav` file inside a fresh cold-boot Emulator instance BEFORE touching
 * IndexedDB or the currently running Emulator.
 *
 * On failure: frees the candidate Emulator and leaves both the running Emulator and
 * IndexedDB completely untouched.
 *
 * On success: persists the canonical normalized bytes to IndexedDB and returns the new
 * cold-boot Emulator (with backup pre-loaded and `is_backup_dirty() === false`) so the
 * caller can swap out the old Emulator WITHOUT flushing stale RAM over the import.
 */
export async function importSaveIntoActiveGame<TEmu extends SaveEmulatorLike>(params: {
  storage: StorageBackend;
  romId: string | null;
  fileName: string;
  saveBytes: Uint8Array;
  skipBios: boolean;
  createEmulator: (biosBytes: Uint8Array, romBytes: Uint8Array) => TEmu;
}): Promise<ActiveGameSaveImportResult<TEmu> | SaveImportFailure> {
  const { storage, romId, fileName, saveBytes, skipBios, createEmulator } = params;

  if (!romId) {
    return { ok: false, error: 'No active game loaded. Select a ROM first.' };
  }

  if (saveBytes.byteLength === 0) {
    return { ok: false, error: formatImportError('save file is empty', fileName, 0) };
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

    candidate.import_backup(saveBytes);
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

    const record = await storage.putSave(rom.id, normalizedBytes);
    const readyEmulator = candidate;
    candidate = null;

    return {
      ok: true,
      emulator: readyEmulator,
      normalizedBytes,
      updatedAt: record.updatedAt,
    };
  } catch (err) {
    if (candidate) {
      candidate.free();
    }
    return { ok: false, error: formatImportError(err, fileName, saveBytes.byteLength) };
  }
}
