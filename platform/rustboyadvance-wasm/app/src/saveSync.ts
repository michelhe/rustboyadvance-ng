import { encodeRgb24ToPng } from './pngEncoder';
import type { StorageBackend } from './storage';

export const GBA_SCREEN_WIDTH = 240;
export const GBA_SCREEN_HEIGHT = 160;
const GBA_RGB24_BYTE_LENGTH = GBA_SCREEN_WIDTH * GBA_SCREEN_HEIGHT * 3;

export function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface SaveSyncEmulatorLike {
  has_backup(): boolean;
  is_backup_dirty(): boolean;
  clear_backup_dirty(): void;
  export_backup(): Uint8Array | undefined;
  get_framebuffer_rgb24?(): Uint8Array;
}

export interface SaveRollbackResult {
  action: 'none' | 'restored' | 'deleted';
  updatedAt: number | null;
}

/**
 * Serializes cartridge `.sav` IndexedDB persistence and keeps IndexedDB 100% consistent
 * with in-memory backup RAM across gameplay rewinds.
 *
 * Contract:
 * 1. During rewind scrubbing, auto-save is paused so transient frames never touch IndexedDB.
 * 2. When rewind commits, the emulator's in-memory backup RAM has already been rolled back
 *    to the exact restored frame (discarding any in-game saves from the abandoned future).
 * 3. `syncAfterRewindCommit()` compares the restored backup bytes against the last bytes
 *    persisted in IndexedDB:
 *    - If IndexedDB contains a save written during the abandoned future and the game had
 *      no pre-existing `.sav` on launch (restored bytes match initial blank cartridge RAM),
 *      the abandoned IndexedDB save record is deleted.
 *    - Otherwise, if restored bytes differ from what IndexedDB holds, the restored `.sav`
 *      is written to IndexedDB immediately.
 * 4. All IndexedDB writes and deletes run through a sequential promise queue so an earlier
 *    in-flight auto-save can never overwrite a later rewind rollback.
 */
export class SaveRollbackCoordinator {
  private readonly storage: StorageBackend;
  private activeRomId: string | null = null;
  private hadInitialSaveOnLaunch = false;
  private initialBackupBytes: Uint8Array | null = null;
  private lastPersistedBytes: Uint8Array | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(storage: StorageBackend) {
    this.storage = storage;
  }

  /**
   * Initializes tracking for a newly launched or cold-restarted ROM session.
   */
  beginSession(
    romId: string,
    existingPersistedSave: Uint8Array | null,
    initialEmulatorBackup: Uint8Array | null,
  ): void {
    this.activeRomId = romId;
    this.hadInitialSaveOnLaunch = existingPersistedSave !== null;
    this.initialBackupBytes = initialEmulatorBackup ? initialEmulatorBackup.slice() : null;
    this.lastPersistedBytes = existingPersistedSave ? existingPersistedSave.slice() : null;
  }

  /**
   * Clears active session tracking (e.g. on exit to library).
   */
  endSession(): void {
    this.activeRomId = null;
    this.hadInitialSaveOnLaunch = false;
    this.initialBackupBytes = null;
    this.lastPersistedBytes = null;
  }

  /**
   * Records an explicit external write (e.g. manual Save State load or .sav export).
   */
  recordPersistedBytes(bytes: Uint8Array): void {
    this.lastPersistedBytes = bytes.slice();
  }

  private captureFramebufferSafe(emulator: SaveSyncEmulatorLike): Uint8Array | null {
    if (typeof emulator.get_framebuffer_rgb24 !== 'function') {
      return null;
    }
    try {
      const rgb = emulator.get_framebuffer_rgb24();
      if (rgb && rgb.byteLength === GBA_RGB24_BYTE_LENGTH) {
        return rgb.slice();
      }
    } catch {
      // Best-effort thumbnail capture; never interrupt save persistence
    }
    return null;
  }

  private async persistThumbnailBestEffort(
    romId: string,
    rgb24: Uint8Array | null,
    updatedAt: number,
  ): Promise<void> {
    if (!rgb24) return;
    try {
      const png = await encodeRgb24ToPng(rgb24, GBA_SCREEN_WIDTH, GBA_SCREEN_HEIGHT);
      await this.storage.putSaveMetadata(
        romId,
        png,
        GBA_SCREEN_WIDTH,
        GBA_SCREEN_HEIGHT,
        updatedAt,
      );
    } catch {
      // Best-effort sidecar thumbnail; never fail or corrupt raw .sav
    }
  }

  /**
   * Queues a serialized IndexedDB write when cartridge backup RAM is dirty (normal auto-save).
   * Captures a bounded 240x160 PNG sidecar thumbnail ONLY when `.sav` actually persists.
   * Returns timestamp if a write was queued, or null if skipped.
   */
  flushDirtySync(
    emulator: SaveSyncEmulatorLike,
    force = false,
  ): { queued: boolean; timestamp: number | null; done: Promise<void> } {
    if (!this.activeRomId || !emulator.has_backup()) {
      return { queued: false, timestamp: null, done: this.writeQueue };
    }
    if (!force && !emulator.is_backup_dirty()) {
      return { queued: false, timestamp: null, done: this.writeQueue };
    }

    const bytes = emulator.export_backup();
    if (!bytes) {
      return { queued: false, timestamp: null, done: this.writeQueue };
    }

    emulator.clear_backup_dirty();
    const copy = bytes.slice();
    const rgb24 = this.captureFramebufferSafe(emulator);
    const romId = this.activeRomId;
    const ts = Date.now();
    this.lastPersistedBytes = copy;

    this.writeQueue = this.writeQueue.then(async () => {
      try {
        await this.storage.putSave(romId, copy);
      } catch {
        // Best-effort persistence
        return;
      }
      await this.persistThumbnailBestEffort(romId, rgb24, ts);
    });

    return { queued: true, timestamp: ts, done: this.writeQueue };
  }

  /**
   * Synchronizes IndexedDB `.sav` immediately after committing a gameplay rewind so any
   * in-game save flushed during the abandoned future is rolled back deterministically.
   */
  syncAfterRewindCommit(
    emulator: SaveSyncEmulatorLike,
  ): { result: SaveRollbackResult; done: Promise<void> } {
    if (!this.activeRomId || !emulator.has_backup()) {
      return { result: { action: 'none', updatedAt: null }, done: this.writeQueue };
    }

    const restored = emulator.export_backup();
    if (!restored) {
      return { result: { action: 'none', updatedAt: null }, done: this.writeQueue };
    }

    // If IndexedDB never received a save (and wasn't seeded on launch), nothing in IDB to roll back.
    if (this.lastPersistedBytes === null) {
      return { result: { action: 'none', updatedAt: null }, done: this.writeQueue };
    }

    // If IndexedDB already matches the restored backup byte-for-byte, no write needed.
    if (bytesEqual(restored, this.lastPersistedBytes)) {
      return { result: { action: 'none', updatedAt: null }, done: this.writeQueue };
    }

    const romId = this.activeRomId;

    // Case 1: Fresh game (no save existed before launch) rewound past its first-ever save
    // back to clean blank cartridge RAM -> delete the abandoned future save from IndexedDB.
    if (
      !this.hadInitialSaveOnLaunch &&
      this.initialBackupBytes !== null &&
      bytesEqual(restored, this.initialBackupBytes)
    ) {
      this.lastPersistedBytes = null;
      emulator.clear_backup_dirty();
      this.writeQueue = this.writeQueue.then(async () => {
        try {
          await this.storage.deleteSave(romId);
        } catch {
          // Best-effort rollback
        }
      });
      return { result: { action: 'deleted', updatedAt: null }, done: this.writeQueue };
    }

    // Case 2: Overwrite IndexedDB with the exact restored backup bytes from the rewind target.
    const copy = restored.slice();
    const rgb24 = this.captureFramebufferSafe(emulator);
    const ts = Date.now();
    this.lastPersistedBytes = copy;
    emulator.clear_backup_dirty();

    this.writeQueue = this.writeQueue.then(async () => {
      try {
        await this.storage.putSave(romId, copy);
      } catch {
        // Best-effort rollback
        return;
      }
      await this.persistThumbnailBestEffort(romId, rgb24, ts);
    });

    return { result: { action: 'restored', updatedAt: ts }, done: this.writeQueue };
  }

  /**
   * Awaits all queued IndexedDB save operations (useful on teardown and in tests).
   */
  waitForPendingWrites(): Promise<void> {
    return this.writeQueue;
  }
}
