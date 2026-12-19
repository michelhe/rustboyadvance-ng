import {
  createDefaultGamepadConfig,
  type GamepadConfig,
  normalizeGamepadConfig,
} from './gamepad';
import { OFFICIAL_BIOS_SHA256, sha256Hex } from './romUtils';

const DB_NAME = 'rustboyadvance-pwa';
const DB_VERSION = 1;

const STORE_BIOS = 'bios';
const STORE_ROMS = 'roms';
const STORE_SAVES = 'saves';
const STORE_SAVESTATES = 'savestates';
const STORE_SETTINGS = 'settings';

export type TouchControlsMode = 'auto' | 'always' | 'hidden';

export interface BiosRecord {
  key: 'primary';
  bytes: ArrayBuffer;
  name: string;
  size: number;
  isOfficialHash: boolean;
  updatedAt: number;
}

export interface RomRecord {
  id: string;
  title: string;
  gameCode: string;
  fileName: string;
  bytes: ArrayBuffer;
  size: number;
  addedAt: number;
  lastPlayedAt: number;
}

export interface RomMetadata {
  id: string;
  title: string;
  gameCode: string;
  fileName: string;
  size: number;
  addedAt: number;
  lastPlayedAt: number;
  hasSave: boolean;
  saveUpdatedAt: number | null;
}

export interface SaveRecord {
  romId: string;
  bytes: ArrayBuffer;
  updatedAt: number;
}

export interface SaveStateRecord {
  key: string;
  romId: string;
  slot: number;
  stateBytes: ArrayBuffer;
  backupBytes: ArrayBuffer | null;
  updatedAt: number;
}

export interface AppSettings {
  skipBios: boolean;
  touchControlsMode: TouchControlsMode;
  fastForwardSpeed: number;
  volume: number;
  muted: boolean;
  gamepad: GamepadConfig;
  replayBufferCapMb: number;
  rewindEnabled: boolean;
  rewindSpeed: number;
}

export function createDefaultSettings(): AppSettings {
  return {
    skipBios: true,
    touchControlsMode: 'auto',
    fastForwardSpeed: 2,
    volume: 1.0,
    muted: false,
    gamepad: createDefaultGamepadConfig(),
    replayBufferCapMb: 32,
    rewindEnabled: true,
    rewindSpeed: 2,
  };
}

export function normalizeSettings(raw?: Partial<AppSettings> | null): AppSettings {
  const defaults = createDefaultSettings();
  if (!raw) return defaults;
  const rawBudget = raw.replayBufferCapMb;
  const replayBufferCapMb =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget)
      ? Math.max(8, Math.min(64, Math.round(rawBudget)))
      : defaults.replayBufferCapMb;
  const rewindSpeed =
    typeof raw.rewindSpeed === 'number' &&
    Number.isFinite(raw.rewindSpeed) &&
    raw.rewindSpeed >= 2 &&
    raw.rewindSpeed <= 4
      ? Math.floor(raw.rewindSpeed)
      : defaults.rewindSpeed;
  return {
    skipBios: typeof raw.skipBios === 'boolean' ? raw.skipBios : defaults.skipBios,
    touchControlsMode:
      raw.touchControlsMode === 'auto' ||
      raw.touchControlsMode === 'always' ||
      raw.touchControlsMode === 'hidden'
        ? raw.touchControlsMode
        : defaults.touchControlsMode,
    fastForwardSpeed:
      typeof raw.fastForwardSpeed === 'number' &&
      raw.fastForwardSpeed >= 2 &&
      raw.fastForwardSpeed <= 4
        ? Math.floor(raw.fastForwardSpeed)
        : defaults.fastForwardSpeed,
    volume:
      typeof raw.volume === 'number' && Number.isFinite(raw.volume)
        ? Math.max(0, Math.min(1, raw.volume))
        : defaults.volume,
    muted: typeof raw.muted === 'boolean' ? raw.muted : defaults.muted,
    gamepad: normalizeGamepadConfig(raw.gamepad),
    replayBufferCapMb,
    rewindEnabled:
      typeof raw.rewindEnabled === 'boolean' ? raw.rewindEnabled : defaults.rewindEnabled,
    rewindSpeed,
  };
}

export function uint8ToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/**
 * Parses legacy localStorage BIOS JSON array (`localStorage.getItem("biosCached")`)
 * from the previous webpack version of RustBoyAdvance WASM.
 */
export function parseLegacyBiosLocalStorage(raw: string | null): Uint8Array | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 16384) {
      return null;
    }
    const bytes = new Uint8Array(parsed.length);
    for (let i = 0; i < parsed.length; i++) {
      const v = parsed[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) return null;
      bytes[i] = v & 0xff;
    }
    return bytes;
  } catch {
    return null;
  }
}

export interface StorageBackend {
  getBios(): Promise<BiosRecord | null>;
  saveBios(bytes: Uint8Array, name: string): Promise<BiosRecord>;
  deleteBios(): Promise<void>;

  listRoms(): Promise<RomMetadata[]>;
  getRom(id: string): Promise<RomRecord | null>;
  saveRom(rom: Omit<RomRecord, 'bytes'> & { bytes: Uint8Array }): Promise<void>;
  touchRomLastPlayed(id: string, timestamp?: number): Promise<void>;
  deleteRom(id: string): Promise<void>;

  getSave(romId: string): Promise<SaveRecord | null>;
  putSave(romId: string, bytes: Uint8Array): Promise<SaveRecord>;
  deleteSave(romId: string): Promise<void>;

  listSaveStates(romId: string): Promise<Array<{ slot: number; updatedAt: number }>>;
  getSaveState(romId: string, slot: number): Promise<SaveStateRecord | null>;
  putSaveState(
    romId: string,
    slot: number,
    stateBytes: Uint8Array,
    backupBytes: Uint8Array | null,
  ): Promise<SaveStateRecord>;

  getSettings(): Promise<AppSettings>;
  saveSettings(settings: AppSettings): Promise<void>;
  migrateFromLegacyLocalStorage(storage?: Pick<Storage, 'getItem' | 'removeItem'>): Promise<boolean>;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export class IndexedDbStorage implements StorageBackend {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly factory: IDBFactory;

  constructor(factory?: IDBFactory) {
    this.factory = factory ?? indexedDB;
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const request = this.factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_BIOS)) {
          db.createObjectStore(STORE_BIOS, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_ROMS)) {
          db.createObjectStore(STORE_ROMS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_SAVES)) {
          db.createObjectStore(STORE_SAVES, { keyPath: 'romId' });
        }
        if (!db.objectStoreNames.contains(STORE_SAVESTATES)) {
          db.createObjectStore(STORE_SAVESTATES, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
          db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
    });
    return this.dbPromise;
  }

  async getBios(): Promise<BiosRecord | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_BIOS, 'readonly');
    const record = await idbRequest<BiosRecord | undefined>(
      tx.objectStore(STORE_BIOS).get('primary'),
    );
    return record ?? null;
  }

  async saveBios(bytes: Uint8Array, name: string): Promise<BiosRecord> {
    const hash = await sha256Hex(bytes);
    const record: BiosRecord = {
      key: 'primary',
      bytes: uint8ToArrayBuffer(bytes),
      name,
      size: bytes.byteLength,
      isOfficialHash: hash === OFFICIAL_BIOS_SHA256,
      updatedAt: Date.now(),
    };
    const db = await this.open();
    const tx = db.transaction(STORE_BIOS, 'readwrite');
    tx.objectStore(STORE_BIOS).put(record);
    await idbTransactionDone(tx);
    return record;
  }

  async deleteBios(): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_BIOS, 'readwrite');
    tx.objectStore(STORE_BIOS).delete('primary');
    await idbTransactionDone(tx);
  }

  async listRoms(): Promise<RomMetadata[]> {
    const db = await this.open();
    const tx = db.transaction([STORE_ROMS, STORE_SAVES], 'readonly');
    const roms = await idbRequest<RomRecord[]>(tx.objectStore(STORE_ROMS).getAll());
    const saves = await idbRequest<SaveRecord[]>(tx.objectStore(STORE_SAVES).getAll());
    const saveMap = new Map<string, number>();
    for (const save of saves) {
      saveMap.set(save.romId, save.updatedAt);
    }

    return roms
      .map((rom) => ({
        id: rom.id,
        title: rom.title,
        gameCode: rom.gameCode,
        fileName: rom.fileName,
        size: rom.size,
        addedAt: rom.addedAt,
        lastPlayedAt: rom.lastPlayedAt,
        hasSave: saveMap.has(rom.id),
        saveUpdatedAt: saveMap.get(rom.id) ?? null,
      }))
      .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt || b.addedAt - a.addedAt);
  }

  async getRom(id: string): Promise<RomRecord | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_ROMS, 'readonly');
    const record = await idbRequest<RomRecord | undefined>(tx.objectStore(STORE_ROMS).get(id));
    return record ?? null;
  }

  async saveRom(rom: Omit<RomRecord, 'bytes'> & { bytes: Uint8Array }): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_ROMS, 'readwrite');
    const record: RomRecord = {
      ...rom,
      bytes: uint8ToArrayBuffer(rom.bytes),
    };
    tx.objectStore(STORE_ROMS).put(record);
    await idbTransactionDone(tx);
  }

  async touchRomLastPlayed(id: string, timestamp = Date.now()): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_ROMS, 'readwrite');
    const store = tx.objectStore(STORE_ROMS);
    const existing = await idbRequest<RomRecord | undefined>(store.get(id));
    if (existing) {
      existing.lastPlayedAt = timestamp;
      store.put(existing);
    }
    await idbTransactionDone(tx);
  }

  async deleteRom(id: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([STORE_ROMS, STORE_SAVES, STORE_SAVESTATES], 'readwrite');
    tx.objectStore(STORE_ROMS).delete(id);
    tx.objectStore(STORE_SAVES).delete(id);
    const stateStore = tx.objectStore(STORE_SAVESTATES);
    for (const slot of [1, 2, 3]) {
      stateStore.delete(`${id}:slot${slot}`);
    }
    await idbTransactionDone(tx);
  }

  async getSave(romId: string): Promise<SaveRecord | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_SAVES, 'readonly');
    const record = await idbRequest<SaveRecord | undefined>(tx.objectStore(STORE_SAVES).get(romId));
    return record ?? null;
  }

  async putSave(romId: string, bytes: Uint8Array): Promise<SaveRecord> {
    const record: SaveRecord = {
      romId,
      bytes: uint8ToArrayBuffer(bytes),
      updatedAt: Date.now(),
    };
    const db = await this.open();
    const tx = db.transaction(STORE_SAVES, 'readwrite');
    tx.objectStore(STORE_SAVES).put(record);
    await idbTransactionDone(tx);
    return record;
  }

  async deleteSave(romId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_SAVES, 'readwrite');
    tx.objectStore(STORE_SAVES).delete(romId);
    await idbTransactionDone(tx);
  }

  async listSaveStates(romId: string): Promise<Array<{ slot: number; updatedAt: number }>> {
    const db = await this.open();
    const tx = db.transaction(STORE_SAVESTATES, 'readonly');
    const store = tx.objectStore(STORE_SAVESTATES);
    const results: Array<{ slot: number; updatedAt: number }> = [];
    for (const slot of [1, 2, 3]) {
      const rec = await idbRequest<SaveStateRecord | undefined>(store.get(`${romId}:slot${slot}`));
      if (rec) {
        results.push({ slot, updatedAt: rec.updatedAt });
      }
    }
    return results;
  }

  async getSaveState(romId: string, slot: number): Promise<SaveStateRecord | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_SAVESTATES, 'readonly');
    const rec = await idbRequest<SaveStateRecord | undefined>(
      tx.objectStore(STORE_SAVESTATES).get(`${romId}:slot${slot}`),
    );
    return rec ?? null;
  }

  async putSaveState(
    romId: string,
    slot: number,
    stateBytes: Uint8Array,
    backupBytes: Uint8Array | null,
  ): Promise<SaveStateRecord> {
    const record: SaveStateRecord = {
      key: `${romId}:slot${slot}`,
      romId,
      slot,
      stateBytes: uint8ToArrayBuffer(stateBytes),
      backupBytes: backupBytes ? uint8ToArrayBuffer(backupBytes) : null,
      updatedAt: Date.now(),
    };
    const db = await this.open();
    const tx = db.transaction(STORE_SAVESTATES, 'readwrite');
    tx.objectStore(STORE_SAVESTATES).put(record);
    await idbTransactionDone(tx);
    return record;
  }

  async getSettings(): Promise<AppSettings> {
    const db = await this.open();
    const tx = db.transaction(STORE_SETTINGS, 'readonly');
    const record = await idbRequest<{ key: string; value: Partial<AppSettings> } | undefined>(
      tx.objectStore(STORE_SETTINGS).get('prefs'),
    );
    return normalizeSettings(record?.value);
  }

  async saveSettings(settings: AppSettings): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_SETTINGS, 'readwrite');
    tx.objectStore(STORE_SETTINGS).put({ key: 'prefs', value: settings });
    await idbTransactionDone(tx);
  }

  async migrateFromLegacyLocalStorage(
    storage: Pick<Storage, 'getItem' | 'removeItem'> = window.localStorage,
  ): Promise<boolean> {
    let migrated = false;
    try {
      const existingBios = await this.getBios();
      const legacyBiosRaw = storage.getItem('biosCached');
      if (!existingBios && legacyBiosRaw) {
        const legacyBytes = parseLegacyBiosLocalStorage(legacyBiosRaw);
        if (legacyBytes) {
          await this.saveBios(legacyBytes, 'gba_bios.bin (migrated)');
          storage.removeItem('biosCached');
          migrated = true;
        }
      }

      const legacySkipBios = storage.getItem('skipBios');
      if (legacySkipBios !== null) {
        const currentSettings = await this.getSettings();
        const parsed = JSON.parse(legacySkipBios);
        if (typeof parsed === 'boolean') {
          await this.saveSettings({ ...currentSettings, skipBios: parsed });
          storage.removeItem('skipBios');
          migrated = true;
        }
      }
    } catch {
      // Ignore storage migration errors in restricted contexts.
    }
    return migrated;
  }
}

/**
 * In-memory StorageBackend for unit tests and private-mode fallback when IndexedDB fails.
 */
export class MemoryStorage implements StorageBackend {
  private bios: BiosRecord | null = null;
  private roms = new Map<string, RomRecord>();
  private saves = new Map<string, SaveRecord>();
  private saveStates = new Map<string, SaveStateRecord>();
  private settings: AppSettings = createDefaultSettings();

  async getBios(): Promise<BiosRecord | null> {
    return this.bios;
  }

  async saveBios(bytes: Uint8Array, name: string): Promise<BiosRecord> {
    const hash = await sha256Hex(bytes);
    this.bios = {
      key: 'primary',
      bytes: uint8ToArrayBuffer(bytes),
      name,
      size: bytes.byteLength,
      isOfficialHash: hash === OFFICIAL_BIOS_SHA256,
      updatedAt: Date.now(),
    };
    return this.bios;
  }

  async deleteBios(): Promise<void> {
    this.bios = null;
  }

  async listRoms(): Promise<RomMetadata[]> {
    return Array.from(this.roms.values())
      .map((rom) => ({
        id: rom.id,
        title: rom.title,
        gameCode: rom.gameCode,
        fileName: rom.fileName,
        size: rom.size,
        addedAt: rom.addedAt,
        lastPlayedAt: rom.lastPlayedAt,
        hasSave: this.saves.has(rom.id),
        saveUpdatedAt: this.saves.get(rom.id)?.updatedAt ?? null,
      }))
      .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt || b.addedAt - a.addedAt);
  }

  async getRom(id: string): Promise<RomRecord | null> {
    return this.roms.get(id) ?? null;
  }

  async saveRom(rom: Omit<RomRecord, 'bytes'> & { bytes: Uint8Array }): Promise<void> {
    this.roms.set(rom.id, { ...rom, bytes: uint8ToArrayBuffer(rom.bytes) });
  }

  async touchRomLastPlayed(id: string, timestamp = Date.now()): Promise<void> {
    const rom = this.roms.get(id);
    if (rom) rom.lastPlayedAt = timestamp;
  }

  async deleteRom(id: string): Promise<void> {
    this.roms.delete(id);
    this.saves.delete(id);
    for (const slot of [1, 2, 3]) {
      this.saveStates.delete(`${id}:slot${slot}`);
    }
  }

  async getSave(romId: string): Promise<SaveRecord | null> {
    return this.saves.get(romId) ?? null;
  }

  async putSave(romId: string, bytes: Uint8Array): Promise<SaveRecord> {
    const rec: SaveRecord = {
      romId,
      bytes: uint8ToArrayBuffer(bytes),
      updatedAt: Date.now(),
    };
    this.saves.set(romId, rec);
    return rec;
  }

  async deleteSave(romId: string): Promise<void> {
    this.saves.delete(romId);
  }

  async listSaveStates(romId: string): Promise<Array<{ slot: number; updatedAt: number }>> {
    const list: Array<{ slot: number; updatedAt: number }> = [];
    for (const slot of [1, 2, 3]) {
      const rec = this.saveStates.get(`${romId}:slot${slot}`);
      if (rec) list.push({ slot, updatedAt: rec.updatedAt });
    }
    return list;
  }

  async getSaveState(romId: string, slot: number): Promise<SaveStateRecord | null> {
    return this.saveStates.get(`${romId}:slot${slot}`) ?? null;
  }

  async putSaveState(
    romId: string,
    slot: number,
    stateBytes: Uint8Array,
    backupBytes: Uint8Array | null,
  ): Promise<SaveStateRecord> {
    const rec: SaveStateRecord = {
      key: `${romId}:slot${slot}`,
      romId,
      slot,
      stateBytes: uint8ToArrayBuffer(stateBytes),
      backupBytes: backupBytes ? uint8ToArrayBuffer(backupBytes) : null,
      updatedAt: Date.now(),
    };
    this.saveStates.set(rec.key, rec);
    return rec;
  }

  async getSettings(): Promise<AppSettings> {
    return this.settings;
  }

  async saveSettings(settings: AppSettings): Promise<void> {
    this.settings = normalizeSettings(settings);
  }

  async migrateFromLegacyLocalStorage(
    storage: Pick<Storage, 'getItem' | 'removeItem'>,
  ): Promise<boolean> {
    let migrated = false;
    const legacyBiosRaw = storage.getItem('biosCached');
    if (!this.bios && legacyBiosRaw) {
      const bytes = parseLegacyBiosLocalStorage(legacyBiosRaw);
      if (bytes) {
        await this.saveBios(bytes, 'gba_bios.bin (migrated)');
        storage.removeItem('biosCached');
        migrated = true;
      }
    }
    const legacySkip = storage.getItem('skipBios');
    if (legacySkip !== null) {
      try {
        const parsed = JSON.parse(legacySkip);
        if (typeof parsed === 'boolean') {
          this.settings = { ...this.settings, skipBios: parsed };
          storage.removeItem('skipBios');
          migrated = true;
        }
      } catch {
        // ignore invalid JSON
      }
    }
    return migrated;
  }
}

export function triggerBinaryDownload(
  bytes: Uint8Array,
  fileName: string,
  mimeType = 'application/octet-stream',
): void {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const blob = new Blob([copy], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 1500);
}
