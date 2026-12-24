import {
  DEFAULT_DISPLAY_COLOR_PROFILE,
  type DisplayColorProfile,
  normalizeDisplayColorProfile,
} from './colorProfile';
import {
  DEFAULT_FAST_FORWARD_SPEED,
  type FastForwardSpeed,
  normalizeFastForwardSpeed,
} from './fastForwardController';
import {
  createDefaultGamepadConfig,
  type GamepadConfig,
  normalizeGamepadConfig,
} from './gamepad';
import {
  DEFAULT_REWIND_VISUAL_EFFECT,
  normalizeRewindVisualEffect,
} from './rewindVisualEffect';
import { OFFICIAL_BIOS_SHA256, sha256Hex } from './romUtils';

const DB_NAME = 'rustboyadvance-pwa';
const DB_VERSION = 3;

const STORE_BIOS = 'bios';
const STORE_ROMS = 'roms';
const STORE_SAVES = 'saves';
const STORE_SAVE_METADATA = 'saveMetadata';
const STORE_SAVE_BACKUPS = 'saveBackups';
const STORE_SAVESTATES = 'savestates';
const STORE_SETTINGS = 'settings';
const STORE_GAME_METADATA = 'gameMetadata';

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
  sha256?: string | null;
  addedAt: number;
  lastPlayedAt: number;
}

export interface RomMetadata {
  id: string;
  title: string;
  gameCode: string;
  fileName: string;
  size: number;
  sha256: string | null;
  addedAt: number;
  lastPlayedAt: number;
  hasSave: boolean;
  saveUpdatedAt: number | null;
  saveScreenshotPng: Uint8Array | null;
  saveScreenshotWidth: number | null;
  saveScreenshotHeight: number | null;
  saveScreenshotUpdatedAt: number | null;
  hasPreOverwriteBackup: boolean;
  preOverwriteBackupAt: number | null;
  coverArtBytes: Uint8Array | null;
  coverArtMimeType: string | null;
  gameMetadataFetchedAt: number | null;
}

export interface GameMetadataRecord {
  romId: string;
  gameCode: string;
  title: string;
  year: number | null;
  genre: string | null;
  players: string | null;
  description: string | null;
  source: 'bundled' | 'header';
  coverArtBytes: Uint8Array | null;
  coverArtMimeType: string | null;
  coverArtUrl: string | null;
  fetchedAt: number;
}

export interface SaveRecord {
  romId: string;
  bytes: ArrayBuffer;
  updatedAt: number;
}

export interface SaveMetadataRecord {
  romId: string;
  screenshotPng: Uint8Array;
  width: number;
  height: number;
  updatedAt: number;
}

export interface SaveBackupRecord {
  romId: string;
  bytes: ArrayBuffer;
  backedUpAt: number;
  replacedByFileName: string;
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
  fastForwardSpeed: FastForwardSpeed;
  volume: number;
  muted: boolean;
  gamepad: GamepadConfig;
  replayBufferCapMb: number;
  rewindEnabled: boolean;
  rewindSpeed: number;
  rewindVisualEffect: boolean;
  displayColorProfile: DisplayColorProfile;
}

export function createDefaultSettings(): AppSettings {
  return {
    skipBios: true,
    touchControlsMode: 'auto',
    fastForwardSpeed: DEFAULT_FAST_FORWARD_SPEED,
    volume: 1.0,
    muted: false,
    gamepad: createDefaultGamepadConfig(),
    replayBufferCapMb: 32,
    rewindEnabled: true,
    rewindSpeed: 2,
    rewindVisualEffect: DEFAULT_REWIND_VISUAL_EFFECT,
    displayColorProfile: DEFAULT_DISPLAY_COLOR_PROFILE,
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
    fastForwardSpeed: normalizeFastForwardSpeed(raw.fastForwardSpeed),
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
    rewindVisualEffect: normalizeRewindVisualEffect(raw.rewindVisualEffect),
    displayColorProfile: normalizeDisplayColorProfile(raw.displayColorProfile),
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

  getSaveMetadata(romId: string): Promise<SaveMetadataRecord | null>;
  putSaveMetadata(
    romId: string,
    screenshotPng: Uint8Array,
    width: number,
    height: number,
    updatedAt?: number,
  ): Promise<SaveMetadataRecord>;
  deleteSaveMetadata(romId: string): Promise<void>;

  getSaveBackup(romId: string): Promise<SaveBackupRecord | null>;
  putSaveBackup(
    romId: string,
    bytes: Uint8Array,
    replacedByFileName: string,
    backedUpAt?: number,
  ): Promise<SaveBackupRecord>;
  deleteSaveBackup(romId: string): Promise<void>;

  getGameMetadata(romId: string): Promise<GameMetadataRecord | null>;
  putGameMetadata(record: GameMetadataRecord): Promise<GameMetadataRecord>;
  deleteGameMetadata(romId: string): Promise<void>;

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

interface StoredSaveMetadataRecord {
  romId: string;
  screenshotPng: Uint8Array | ArrayBuffer;
  width: number;
  height: number;
  updatedAt: number;
}

function normalizeSaveMetadataRecord(
  raw: StoredSaveMetadataRecord | undefined | null,
): SaveMetadataRecord | null {
  if (!raw) return null;
  const png =
    raw.screenshotPng instanceof Uint8Array
      ? new Uint8Array(raw.screenshotPng)
      : new Uint8Array(raw.screenshotPng);
  return {
    romId: raw.romId,
    screenshotPng: png,
    width: raw.width,
    height: raw.height,
    updatedAt: raw.updatedAt,
  };
}

interface StoredGameMetadataRecord {
  romId: string;
  gameCode: string;
  title: string;
  year: number | null;
  genre: string | null;
  players: string | null;
  description: string | null;
  source: 'bundled' | 'header';
  coverArtBytes: Uint8Array | ArrayBuffer | null;
  coverArtMimeType: string | null;
  coverArtUrl: string | null;
  fetchedAt: number;
}

function normalizeGameMetadataRecord(
  raw: StoredGameMetadataRecord | undefined | null,
): GameMetadataRecord | null {
  if (!raw) return null;
  const coverBytes =
    raw.coverArtBytes === null || raw.coverArtBytes === undefined
      ? null
      : raw.coverArtBytes instanceof Uint8Array
        ? new Uint8Array(raw.coverArtBytes)
        : new Uint8Array(raw.coverArtBytes);
  return {
    romId: raw.romId,
    gameCode: raw.gameCode,
    title: raw.title,
    year: typeof raw.year === 'number' && Number.isFinite(raw.year) ? raw.year : null,
    genre: raw.genre ?? null,
    players: raw.players ?? null,
    description: raw.description ?? null,
    source: raw.source === 'bundled' ? 'bundled' : 'header',
    coverArtBytes: coverBytes,
    coverArtMimeType: raw.coverArtMimeType ?? null,
    coverArtUrl: raw.coverArtUrl ?? null,
    fetchedAt: raw.fetchedAt,
  };
}

export class IndexedDbStorage implements StorageBackend {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly factory: IDBFactory;
  private readonly dbName: string;

  constructor(factory?: IDBFactory, dbName = DB_NAME) {
    this.factory = factory ?? indexedDB;
    this.dbName = dbName;
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const request = this.factory.open(this.dbName, DB_VERSION);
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
        if (!db.objectStoreNames.contains(STORE_SAVE_METADATA)) {
          db.createObjectStore(STORE_SAVE_METADATA, { keyPath: 'romId' });
        }
        if (!db.objectStoreNames.contains(STORE_SAVE_BACKUPS)) {
          db.createObjectStore(STORE_SAVE_BACKUPS, { keyPath: 'romId' });
        }
        if (!db.objectStoreNames.contains(STORE_SAVESTATES)) {
          db.createObjectStore(STORE_SAVESTATES, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
          db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_GAME_METADATA)) {
          db.createObjectStore(STORE_GAME_METADATA, { keyPath: 'romId' });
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
    const tx = db.transaction(
      [STORE_ROMS, STORE_SAVES, STORE_SAVE_METADATA, STORE_SAVE_BACKUPS, STORE_GAME_METADATA],
      'readonly',
    );
    const roms = await idbRequest<RomRecord[]>(tx.objectStore(STORE_ROMS).getAll());
    const saves = await idbRequest<SaveRecord[]>(tx.objectStore(STORE_SAVES).getAll());
    const metas = await idbRequest<StoredSaveMetadataRecord[]>(
      tx.objectStore(STORE_SAVE_METADATA).getAll(),
    );
    const backups = await idbRequest<SaveBackupRecord[]>(
      tx.objectStore(STORE_SAVE_BACKUPS).getAll(),
    );
    const gameMetas = await idbRequest<StoredGameMetadataRecord[]>(
      tx.objectStore(STORE_GAME_METADATA).getAll(),
    );

    const saveMap = new Map<string, number>();
    for (const save of saves) {
      saveMap.set(save.romId, save.updatedAt);
    }
    const metaMap = new Map<string, SaveMetadataRecord>();
    for (const rawMeta of metas) {
      const normalized = normalizeSaveMetadataRecord(rawMeta);
      if (normalized) metaMap.set(normalized.romId, normalized);
    }
    const backupMap = new Map<string, number>();
    for (const backup of backups) {
      backupMap.set(backup.romId, backup.backedUpAt);
    }
    const gameMetaMap = new Map<string, GameMetadataRecord>();
    for (const rawGameMeta of gameMetas) {
      const normalized = normalizeGameMetadataRecord(rawGameMeta);
      if (normalized) gameMetaMap.set(normalized.romId, normalized);
    }

    return roms
      .map((rom) => {
        const meta = metaMap.get(rom.id);
        const gameMeta = gameMetaMap.get(rom.id);
        return {
          id: rom.id,
          title: rom.title,
          gameCode: rom.gameCode,
          fileName: rom.fileName,
          size: rom.size,
          sha256: rom.sha256 ?? null,
          addedAt: rom.addedAt,
          lastPlayedAt: rom.lastPlayedAt,
          hasSave: saveMap.has(rom.id),
          saveUpdatedAt: saveMap.get(rom.id) ?? null,
          saveScreenshotPng: meta?.screenshotPng ?? null,
          saveScreenshotWidth: meta?.width ?? null,
          saveScreenshotHeight: meta?.height ?? null,
          saveScreenshotUpdatedAt: meta?.updatedAt ?? null,
          hasPreOverwriteBackup: backupMap.has(rom.id),
          preOverwriteBackupAt: backupMap.get(rom.id) ?? null,
          coverArtBytes: gameMeta?.coverArtBytes ?? null,
          coverArtMimeType: gameMeta?.coverArtMimeType ?? null,
          gameMetadataFetchedAt: gameMeta?.fetchedAt ?? null,
        };
      })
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
    const tx = db.transaction(
      [
        STORE_ROMS,
        STORE_SAVES,
        STORE_SAVE_METADATA,
        STORE_SAVE_BACKUPS,
        STORE_SAVESTATES,
        STORE_GAME_METADATA,
      ],
      'readwrite',
    );
    tx.objectStore(STORE_ROMS).delete(id);
    tx.objectStore(STORE_SAVES).delete(id);
    tx.objectStore(STORE_SAVE_METADATA).delete(id);
    tx.objectStore(STORE_SAVE_BACKUPS).delete(id);
    tx.objectStore(STORE_GAME_METADATA).delete(id);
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
    const tx = db.transaction([STORE_SAVES, STORE_SAVE_METADATA], 'readwrite');
    tx.objectStore(STORE_SAVES).delete(romId);
    tx.objectStore(STORE_SAVE_METADATA).delete(romId);
    await idbTransactionDone(tx);
  }

  async getSaveMetadata(romId: string): Promise<SaveMetadataRecord | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_SAVE_METADATA, 'readonly');
    const record = await idbRequest<StoredSaveMetadataRecord | undefined>(
      tx.objectStore(STORE_SAVE_METADATA).get(romId),
    );
    return normalizeSaveMetadataRecord(record);
  }

  async putSaveMetadata(
    romId: string,
    screenshotPng: Uint8Array,
    width: number,
    height: number,
    updatedAt = Date.now(),
  ): Promise<SaveMetadataRecord> {
    const copy = new Uint8Array(screenshotPng.byteLength);
    copy.set(screenshotPng);
    const record: SaveMetadataRecord = {
      romId,
      screenshotPng: copy,
      width,
      height,
      updatedAt,
    };
    const db = await this.open();
    const tx = db.transaction(STORE_SAVE_METADATA, 'readwrite');
    tx.objectStore(STORE_SAVE_METADATA).put(record);
    await idbTransactionDone(tx);
    return record;
  }

  async deleteSaveMetadata(romId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_SAVE_METADATA, 'readwrite');
    tx.objectStore(STORE_SAVE_METADATA).delete(romId);
    await idbTransactionDone(tx);
  }

  async getSaveBackup(romId: string): Promise<SaveBackupRecord | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_SAVE_BACKUPS, 'readonly');
    const record = await idbRequest<SaveBackupRecord | undefined>(
      tx.objectStore(STORE_SAVE_BACKUPS).get(romId),
    );
    return record ?? null;
  }

  async putSaveBackup(
    romId: string,
    bytes: Uint8Array,
    replacedByFileName: string,
    backedUpAt = Date.now(),
  ): Promise<SaveBackupRecord> {
    const record: SaveBackupRecord = {
      romId,
      bytes: uint8ToArrayBuffer(bytes),
      backedUpAt,
      replacedByFileName,
    };
    const db = await this.open();
    const tx = db.transaction(STORE_SAVE_BACKUPS, 'readwrite');
    tx.objectStore(STORE_SAVE_BACKUPS).put(record);
    await idbTransactionDone(tx);
    return record;
  }

  async deleteSaveBackup(romId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_SAVE_BACKUPS, 'readwrite');
    tx.objectStore(STORE_SAVE_BACKUPS).delete(romId);
    await idbTransactionDone(tx);
  }

  async getGameMetadata(romId: string): Promise<GameMetadataRecord | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_GAME_METADATA, 'readonly');
    const record = await idbRequest<StoredGameMetadataRecord | undefined>(
      tx.objectStore(STORE_GAME_METADATA).get(romId),
    );
    return normalizeGameMetadataRecord(record);
  }

  async putGameMetadata(record: GameMetadataRecord): Promise<GameMetadataRecord> {
    const coverCopy =
      record.coverArtBytes !== null ? new Uint8Array(record.coverArtBytes) : null;
    const stored: GameMetadataRecord = {
      ...record,
      coverArtBytes: coverCopy,
    };
    const db = await this.open();
    const tx = db.transaction(STORE_GAME_METADATA, 'readwrite');
    tx.objectStore(STORE_GAME_METADATA).put(stored);
    await idbTransactionDone(tx);
    return {
      ...stored,
      coverArtBytes: coverCopy !== null ? new Uint8Array(coverCopy) : null,
    };
  }

  async deleteGameMetadata(romId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_GAME_METADATA, 'readwrite');
    tx.objectStore(STORE_GAME_METADATA).delete(romId);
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
  private saveMetadata = new Map<string, SaveMetadataRecord>();
  private saveBackups = new Map<string, SaveBackupRecord>();
  private gameMetadata = new Map<string, GameMetadataRecord>();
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
      .map((rom) => {
        const meta = this.saveMetadata.get(rom.id);
        const backup = this.saveBackups.get(rom.id);
        const gameMeta = this.gameMetadata.get(rom.id);
        return {
          id: rom.id,
          title: rom.title,
          gameCode: rom.gameCode,
          fileName: rom.fileName,
          size: rom.size,
          sha256: rom.sha256 ?? null,
          addedAt: rom.addedAt,
          lastPlayedAt: rom.lastPlayedAt,
          hasSave: this.saves.has(rom.id),
          saveUpdatedAt: this.saves.get(rom.id)?.updatedAt ?? null,
          saveScreenshotPng: meta ? new Uint8Array(meta.screenshotPng) : null,
          saveScreenshotWidth: meta?.width ?? null,
          saveScreenshotHeight: meta?.height ?? null,
          saveScreenshotUpdatedAt: meta?.updatedAt ?? null,
          hasPreOverwriteBackup: backup !== undefined,
          preOverwriteBackupAt: backup?.backedUpAt ?? null,
          coverArtBytes: gameMeta?.coverArtBytes ? new Uint8Array(gameMeta.coverArtBytes) : null,
          coverArtMimeType: gameMeta?.coverArtMimeType ?? null,
          gameMetadataFetchedAt: gameMeta?.fetchedAt ?? null,
        };
      })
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
    this.saveMetadata.delete(id);
    this.saveBackups.delete(id);
    this.gameMetadata.delete(id);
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
    this.saveMetadata.delete(romId);
  }

  async getSaveMetadata(romId: string): Promise<SaveMetadataRecord | null> {
    const rec = this.saveMetadata.get(romId);
    if (!rec) return null;
    return {
      ...rec,
      screenshotPng: new Uint8Array(rec.screenshotPng),
    };
  }

  async putSaveMetadata(
    romId: string,
    screenshotPng: Uint8Array,
    width: number,
    height: number,
    updatedAt = Date.now(),
  ): Promise<SaveMetadataRecord> {
    const copy = new Uint8Array(screenshotPng.byteLength);
    copy.set(screenshotPng);
    const rec: SaveMetadataRecord = {
      romId,
      screenshotPng: copy,
      width,
      height,
      updatedAt,
    };
    this.saveMetadata.set(romId, rec);
    return { ...rec, screenshotPng: new Uint8Array(copy) };
  }

  async deleteSaveMetadata(romId: string): Promise<void> {
    this.saveMetadata.delete(romId);
  }

  async getSaveBackup(romId: string): Promise<SaveBackupRecord | null> {
    return this.saveBackups.get(romId) ?? null;
  }

  async putSaveBackup(
    romId: string,
    bytes: Uint8Array,
    replacedByFileName: string,
    backedUpAt = Date.now(),
  ): Promise<SaveBackupRecord> {
    const rec: SaveBackupRecord = {
      romId,
      bytes: uint8ToArrayBuffer(bytes),
      backedUpAt,
      replacedByFileName,
    };
    this.saveBackups.set(romId, rec);
    return rec;
  }

  async deleteSaveBackup(romId: string): Promise<void> {
    this.saveBackups.delete(romId);
  }

  async getGameMetadata(romId: string): Promise<GameMetadataRecord | null> {
    const rec = this.gameMetadata.get(romId);
    if (!rec) return null;
    return {
      ...rec,
      coverArtBytes: rec.coverArtBytes ? new Uint8Array(rec.coverArtBytes) : null,
    };
  }

  async putGameMetadata(record: GameMetadataRecord): Promise<GameMetadataRecord> {
    const copy: GameMetadataRecord = {
      ...record,
      coverArtBytes: record.coverArtBytes ? new Uint8Array(record.coverArtBytes) : null,
    };
    this.gameMetadata.set(record.romId, copy);
    return {
      ...copy,
      coverArtBytes: copy.coverArtBytes ? new Uint8Array(copy.coverArtBytes) : null,
    };
  }

  async deleteGameMetadata(romId: string): Promise<void> {
    this.gameMetadata.delete(romId);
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
