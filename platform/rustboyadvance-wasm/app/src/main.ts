import './styles.css';

import initWasm, {
  Emulator,
  extract_rom,
  init as initWasmLogging,
  parse_rom_header,
  validate_and_normalize_backup,
} from '../../pkg/rustboyadvance_wasm.js';
import wasmUrl from '../../pkg/rustboyadvance_wasm_bg.wasm?url';

import { AudioEngine } from './audioEngine';
import { FramePacer } from './framePacer';
import {
  createDefaultGamepadConfig,
  createXboxPlayStationPreset,
  formatGamepadButton,
  GamepadManager,
  remapGamepadButton,
} from './gamepad';
import {
  ALL_GBA_KEYS,
  type GbaKeyName,
  sanitizeDpadMask,
} from './gbaKeys';
import { KeyboardControls } from './keyboardControls';
import {
  buildSaveFileName,
  computeRomId,
  formatBytes,
  sanitizeGameCode,
  sanitizeRomTitle,
  validateBiosBytes,
  validateRomOrZipBytes,
} from './romUtils';
import { importSaveForLibraryRom, importSaveIntoActiveGame } from './saveImport';
import {
  type AppSettings,
  createDefaultSettings,
  IndexedDbStorage,
  MemoryStorage,
  type RomMetadata,
  type StorageBackend,
  type TouchControlsMode,
  triggerBinaryDownload,
} from './storage';
import { TouchControls } from './touchControls';

const AUTOSAVE_INTERVAL_MS = 1500;

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required DOM element: #${id}`);
  return el as T;
}

function isIosSafariBrowserTab(): boolean {
  const ua = navigator.userAgent || '';
  const isIos =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return isIos && !standalone;
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  const buf = await file.arrayBuffer();
  return new Uint8Array(buf);
}

class RustBoyAdvanceApp {
  private storage: StorageBackend;
  private settings: AppSettings = createDefaultSettings();
  private audio = new AudioEngine();
  private gamepad = new GamepadManager();
  private pacer = new FramePacer();
  private touchControls: TouchControls;
  private keyboardControls: KeyboardControls;

  private wasmReady = false;
  private emulator: Emulator | null = null;
  private activeRomId: string | null = null;
  private activeRomTitle = '';
  private activeRomCode = '';

  private rafId: number | null = null;
  private paused = false;
  private pausedBeforeModal = false;
  private fastForward = false;
  private lastAutoSaveCheck = 0;
  private lastSaveTime: number | null = null;
  private saveErrorMessage: string | null = null;
  private remappingKey: GbaKeyName | null = null;
  private pendingImportSaveRomId: string | null = null;
  private toastTimer: number | null = null;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;

  constructor() {
    this.storage = typeof indexedDB !== 'undefined' ? new IndexedDbStorage() : new MemoryStorage();
    this.canvas = byId<HTMLCanvasElement>('gba-screen');
    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Could not acquire 2D canvas context');
    this.ctx = ctx;

    this.touchControls = new TouchControls(byId('touch-controls'), {
      onUserGesture: () => {
        void this.audio.unlockFromUserGesture();
        this.gamepad.poll();
      },
    });

    this.keyboardControls = new KeyboardControls(window, {
      isActive: () => this.emulator !== null && byId('settings-modal').hidden,
      onUserGesture: () => {
        void this.audio.unlockFromUserGesture();
      },
      onTogglePause: () => {
        this.setPaused(!this.paused);
      },
      onToggleFastForward: () => {
        this.fastForward = !this.fastForward;
        this.updateFastForwardButton();
      },
    });
  }

  async start(): Promise<void> {
    this.bindUiEvents();
    this.registerServiceWorker();
    this.setupIosInstallBanner();

    try {
      await this.storage.migrateFromLegacyLocalStorage();
      this.settings = await this.storage.getSettings();
    } catch {
      this.storage = new MemoryStorage();
      this.settings = createDefaultSettings();
      this.showToast('IndexedDB unavailable; using temporary session storage.', 'error');
    }

    this.applySettingsToRuntime();
    this.syncSettingsForm();
    await this.refreshBiosUi();
    await this.refreshLibraryUi();

    try {
      await initWasm({ module_or_path: wasmUrl });
      initWasmLogging();
      this.wasmReady = true;
    } catch (err) {
      this.showToast(`Failed to initialize WebAssembly: ${String(err)}`, 'error');
    }

    // Start lightweight background gamepad polling in library view too so the controller
    // indicator updates immediately when the user presses a button on a Bluetooth gamepad.
    this.startGamepadWatcher();
  }

  private registerServiceWorker(): void {
    if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js', { scope: './' })
        .catch(() => {
          // Ignore SW registration failure on unsupported/private contexts.
        });
    });
  }

  private setupIosInstallBanner(): void {
    const banner = byId('ios-install-banner');
    const dismissed = localStorage.getItem('rba.iosInstallDismissed') === '1';
    if (isIosSafariBrowserTab() && !dismissed) {
      banner.hidden = false;
    }
    byId('dismiss-ios-banner').addEventListener('click', () => {
      banner.hidden = true;
      try {
        localStorage.setItem('rba.iosInstallDismissed', '1');
      } catch {
        // Ignore storage errors
      }
    });
  }

  private startGamepadWatcher(): void {
    this.gamepad.onStatusChange((status) => {
      this.updateGamepadPills(status.connected, status.primaryName);
      this.updateTouchControlsVisibility();
      this.updateSettingsGamepadStatus();
    });

    const tickWatcher = () => {
      if (!this.emulator || this.paused || this.gamepad.isCapturing()) {
        this.gamepad.poll();
      }
      requestAnimationFrame(tickWatcher);
    };
    requestAnimationFrame(tickWatcher);
  }

  private showToast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    const toast = byId('toast');
    toast.textContent = message;
    toast.className = 'toast';
    if (kind === 'error') toast.classList.add('toast--error');
    if (kind === 'success') toast.classList.add('toast--success');
    toast.hidden = false;
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(
      () => {
        toast.hidden = true;
      },
      kind === 'error' ? 6000 : 3400,
    );
  }

  private releaseAllInputs(): void {
    this.keyboardControls.clearAll();
    this.touchControls.clearAll();
    if (this.emulator) {
      this.emulator.set_pressed_keys(0);
    }
  }

  private applySettingsToRuntime(): void {
    this.audio.setVolume(this.settings.volume);
    this.audio.setMuted(this.settings.muted);
    this.gamepad.setConfig(this.settings.gamepad);
    this.updateTouchControlsVisibility();
    this.updateFastForwardButton();
  }

  private async persistSettings(): Promise<void> {
    try {
      await this.storage.saveSettings(this.settings);
    } catch {
      // Non-fatal
    }
  }

  private updateTouchControlsVisibility(): void {
    const stage = byId('play-stage');
    const mode: TouchControlsMode = this.settings.touchControlsMode;
    const padConnected = this.gamepad.getStatus().connected;
    const hideControls = mode === 'hidden' || (mode === 'auto' && padConnected);
    stage.classList.toggle('play-stage--controls-hidden', hideControls);
    if (hideControls) {
      this.touchControls.clearAll();
    }
  }

  private updateGamepadPills(connected: boolean, name: string | null): void {
    const shortName = name ? name.split('(')[0].trim().slice(0, 18) || 'Gamepad' : 'No Pad';
    for (const pillId of ['lib-gamepad-pill', 'hud-gamepad-pill']) {
      const pill = byId(pillId);
      pill.classList.toggle('status-pill--connected', connected);
      pill.classList.toggle('status-pill--muted', !connected);
      const textEl = pill.querySelector('.pill-text');
      if (textEl) {
        textEl.textContent = connected ? shortName : pillId.startsWith('lib') ? 'No Pad' : 'Pad';
      }
      pill.title = connected && name ? `Connected: ${name}` : 'No Bluetooth gamepad connected';
    }
  }

  private updateFastForwardButton(): void {
    const btn = byId<HTMLButtonElement>('btn-fast-forward');
    btn.setAttribute('aria-pressed', String(this.fastForward));
    btn.textContent = this.fastForward ? `${this.settings.fastForwardSpeed}x` : '1x';
  }

  private async refreshBiosUi(): Promise<void> {
    const bios = await this.storage.getBios();
    const badge = byId('bios-badge');
    const missingBody = byId('bios-missing-body');
    const readyBody = byId('bios-ready-body');
    const subtitle = byId('bios-subtitle');

    if (!bios) {
      badge.textContent = 'Required';
      badge.className = 'badge badge--warn';
      missingBody.hidden = false;
      readyBody.hidden = true;
      subtitle.textContent = 'Required once. Stored privately on this device.';
      return;
    }

    badge.textContent = 'Ready';
    badge.className = 'badge badge--ok';
    missingBody.hidden = true;
    readyBody.hidden = false;
    subtitle.textContent = 'BIOS saved in IndexedDB.';
    byId('bios-name').textContent = `${bios.name} (${formatBytes(bios.size)})`;
    byId('bios-hash-note').textContent = bios.isOfficialHash
      ? 'Verified official GBA BIOS SHA-256'
      : 'Custom / open-source BIOS loaded';
  }

  private async refreshLibraryUi(): Promise<void> {
    const roms = await this.storage.listRoms();
    const listEl = byId<HTMLUListElement>('rom-list');
    const emptyEl = byId('rom-empty-state');

    if (roms.length === 0) {
      listEl.hidden = true;
      emptyEl.hidden = false;
      listEl.innerHTML = '';
      return;
    }

    emptyEl.hidden = true;
    listEl.hidden = false;
    listEl.innerHTML = '';

    for (const rom of roms) {
      const li = document.createElement('li');
      li.className = 'rom-item';

      const info = document.createElement('div');
      info.className = 'rom-info';

      const titleRow = document.createElement('div');
      titleRow.className = 'rom-title-row';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'rom-title';
      titleSpan.textContent = rom.title;
      titleRow.appendChild(titleSpan);

      const codeSpan = document.createElement('span');
      codeSpan.className = 'rom-code mono';
      codeSpan.textContent = rom.gameCode;
      titleRow.appendChild(codeSpan);

      if (rom.hasSave) {
        const saveBadge = document.createElement('span');
        saveBadge.className = 'badge badge--ok';
        saveBadge.textContent = 'Saved';
        titleRow.appendChild(saveBadge);
      }

      const sub = document.createElement('div');
      sub.className = 'rom-sub';
      const playedLabel =
        rom.lastPlayedAt > 0 ? `Played ${formatRelativeTime(rom.lastPlayedAt)}` : 'Not played yet';
      sub.textContent = `${formatBytes(rom.size)} · ${playedLabel}`;

      info.appendChild(titleRow);
      info.appendChild(sub);

      const actions = document.createElement('div');
      actions.className = 'rom-actions';

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'btn btn--primary btn--sm';
      playBtn.textContent = 'Play';
      playBtn.addEventListener('click', () => {
        void this.launchRom(rom.id);
      });
      actions.appendChild(playBtn);

      if (rom.hasSave) {
        const exportBtn = document.createElement('button');
        exportBtn.type = 'button';
        exportBtn.className = 'btn btn--secondary btn--sm';
        exportBtn.textContent = 'Export .sav';
        exportBtn.addEventListener('click', () => {
          void this.exportRomSaveFromLibrary(rom);
        });
        actions.appendChild(exportBtn);
      }

      const importSavBtn = document.createElement('button');
      importSavBtn.type = 'button';
      importSavBtn.className = 'btn btn--secondary btn--sm';
      importSavBtn.textContent = 'Import .sav';
      importSavBtn.addEventListener('click', () => {
        this.pendingImportSaveRomId = rom.id;
        byId<HTMLInputElement>('library-import-sav-input').click();
      });
      actions.appendChild(importSavBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn--danger btn--sm';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', () => {
        if (window.confirm(`Delete "${rom.title}" and its saved data from this device?`)) {
          void this.deleteRom(rom.id);
        }
      });
      actions.appendChild(delBtn);

      li.appendChild(info);
      li.appendChild(actions);
      listEl.appendChild(li);
    }
  }

  private async handleBiosSelected(file: File | undefined): Promise<void> {
    if (!file) return;
    try {
      const bytes = await readFileBytes(file);
      const check = validateBiosBytes(bytes);
      if (!check.valid) {
        this.showToast(check.error ?? 'Invalid BIOS file.', 'error');
        return;
      }
      await this.storage.saveBios(bytes, file.name);
      await this.refreshBiosUi();
      this.showToast('GBA BIOS saved to IndexedDB.', 'success');
    } catch (err) {
      this.showToast(`Failed to load BIOS: ${String(err)}`, 'error');
    }
  }

  private async handleRomFilesSelected(files: FileList | File[]): Promise<void> {
    if (!this.wasmReady) {
      this.showToast('WebAssembly module is still loading. Try again in a moment.', 'error');
      return;
    }
    const list = Array.from(files);
    if (list.length === 0) return;

    let added = 0;
    for (const file of list) {
      try {
        const rawBytes = await readFileBytes(file);
        const validation = validateRomOrZipBytes(rawBytes, file.name);
        if (!validation.valid) {
          this.showToast(validation.error ?? `Invalid file: ${file.name}`, 'error');
          continue;
        }

        // Extract .gba from .zip inside WASM once on import so playback starts instantaneously.
        const romBytes = extract_rom(rawBytes);
        const info = parse_rom_header(romBytes);
        const title = sanitizeRomTitle(info.get_game_title(), file.name);
        const gameCode = sanitizeGameCode(info.get_game_code());
        info.free();

        const id = computeRomId(gameCode, romBytes);
        const now = Date.now();
        await this.storage.saveRom({
          id,
          title,
          gameCode,
          fileName: file.name,
          bytes: romBytes,
          size: romBytes.byteLength,
          addedAt: now,
          lastPlayedAt: 0,
        });
        added += 1;
      } catch (err) {
        this.showToast(`Could not import "${file.name}": ${String(err)}`, 'error');
      }
    }

    if (added > 0) {
      await this.refreshLibraryUi();
      this.showToast(
        added === 1 ? 'ROM added to your library.' : `${added} ROMs added to your library.`,
        'success',
      );
    }
  }

  private async launchRom(romId: string): Promise<void> {
    // Unlock audio synchronously inside the user tap/click gesture for iOS Safari.
    const audioUnlockPromise = this.audio.unlockFromUserGesture();

    if (!this.wasmReady) {
      this.showToast('WebAssembly is not ready yet.', 'error');
      return;
    }

    const bios = await this.storage.getBios();
    if (!bios) {
      this.showToast('Please select your 16 KB GBA BIOS first.', 'error');
      return;
    }

    const rom = await this.storage.getRom(romId);
    if (!rom) {
      this.showToast('ROM not found in library.', 'error');
      return;
    }

    await audioUnlockPromise;
    await this.stopEmulator(true);

    try {
      const biosBytes = new Uint8Array(bios.bytes);
      const romBytes = new Uint8Array(rom.bytes);
      const emu = new Emulator(biosBytes, romBytes, this.audio.getSampleRate());

      const existingSave = await this.storage.getSave(rom.id);
      this.saveErrorMessage = null;
      if (existingSave) {
        if (!emu.has_backup()) {
          this.lastSaveTime = null;
          this.saveErrorMessage =
            'Saved .sav could not be loaded: this ROM has no detected backup save memory.';
          this.showToast(this.saveErrorMessage, 'error');
        } else {
          try {
            emu.import_backup(new Uint8Array(existingSave.bytes));
            this.lastSaveTime = existingSave.updatedAt;
          } catch (err) {
            this.lastSaveTime = null;
            this.saveErrorMessage = `Saved .sav could not be loaded: ${String(err)}`;
            this.showToast(this.saveErrorMessage, 'error');
          }
        }
      } else {
        this.lastSaveTime = null;
      }

      if (this.settings.skipBios) {
        emu.skip_bios();
      }

      this.emulator = emu;
      this.activeRomId = rom.id;
      this.activeRomTitle = rom.title;
      this.activeRomCode = rom.gameCode;
      this.paused = false;
      this.fastForward = false;
      this.releaseAllInputs();
      this.pacer.reset();
      this.audio.clearBuffer();

      await this.storage.touchRomLastPlayed(rom.id);
      this.enterPlayerView();
      this.startEmulationLoop();
    } catch (err) {
      this.showToast(`Failed to start ROM: ${String(err)}`, 'error');
    }
  }

  private enterPlayerView(): void {
    byId('library-view').hidden = true;
    byId('player-view').hidden = false;
    byId('hud-game-title').textContent = this.activeRomTitle;
    byId('pause-overlay').hidden = true;
    byId('btn-pause').setAttribute('aria-pressed', 'false');
    byId('btn-pause').textContent = 'Pause';
    this.updateFastForwardButton();
    this.updateTouchControlsVisibility();
    this.updateSaveStatusText();
  }

  private async exitToLibrary(): Promise<void> {
    await this.stopEmulator(true);
    byId('player-view').hidden = true;
    byId('library-view').hidden = false;
    await this.refreshLibraryUi();
  }

  private async stopEmulator(flushSave: boolean): Promise<void> {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    if (flushSave) {
      this.flushDirtyBackupSync();
    }

    this.audio.clearBuffer();
    this.releaseAllInputs();
    if (this.emulator) {
      this.emulator.free();
      this.emulator = null;
    }
    this.activeRomId = null;
    this.saveErrorMessage = null;
  }

  private startEmulationLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
    }
    this.lastAutoSaveCheck = performance.now();

    const loop = (timestamp: number) => {
      if (!this.emulator) return;

      const padMask = this.gamepad.poll();
      const touchMask = this.touchControls.getMask();
      const keyboardMask = this.keyboardControls.getMask();
      const combinedMask = sanitizeDpadMask(keyboardMask | touchMask | padMask);

      if (!this.paused) {
        this.emulator.set_pressed_keys(combinedMask);

        const speed = this.fastForward ? this.settings.fastForwardSpeed : 1;
        const frames = this.pacer.tick(timestamp, speed);

        if (frames > 0) {
          for (let i = 0; i < frames; i++) {
            this.emulator.step_frame();
            if (this.fastForward && i < frames - 1) {
              // Drop intermediate fast-forward audio chunks so latency stays tight.
              this.emulator.discard_audio_samples();
            } else if (this.audio.getState() === 'running') {
              const samples = this.emulator.collect_audio_samples();
              this.audio.pushSamples(samples);
            } else {
              this.emulator.discard_audio_samples();
            }
          }
          this.emulator.render_frame(this.ctx);
        }

        const fps = this.pacer.getFps();
        byId('hud-fps').textContent = fps > 0 ? `${fps} FPS` : '-- FPS';

        if (timestamp - this.lastAutoSaveCheck >= AUTOSAVE_INTERVAL_MS) {
          this.lastAutoSaveCheck = timestamp;
          this.flushDirtyBackupSync();
        }
      }

      this.rafId = requestAnimationFrame(loop);
    };

    this.rafId = requestAnimationFrame(loop);
  }

  /**
   * Synchronously starts persisting dirty cartridge backup RAM to IndexedDB so
   * pagehide / visibilitychange hooks on iOS Safari complete before suspension.
   */
  private flushDirtyBackupSync(force = false): void {
    if (!this.emulator || !this.activeRomId || !this.emulator.has_backup()) return;
    if (!force && !this.emulator.is_backup_dirty()) return;

    const bytes = this.emulator.export_backup();
    if (!bytes) return;
    this.emulator.clear_backup_dirty();
    const romId = this.activeRomId;
    this.lastSaveTime = Date.now();
    this.updateSaveStatusText();

    void this.storage.putSave(romId, bytes).catch(() => {
      // Best-effort persistence
    });
  }

  private setPaused(paused: boolean, reason = 'Paused'): void {
    if (!this.emulator) return;
    this.paused = paused;
    const pauseBtn = byId<HTMLButtonElement>('btn-pause');
    const overlay = byId('pause-overlay');
    pauseBtn.setAttribute('aria-pressed', String(paused));
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    byId('pause-overlay-title').textContent = reason;
    overlay.hidden = !paused;

    if (paused) {
      this.flushDirtyBackupSync();
      this.releaseAllInputs();
      void this.audio.suspend();
    } else {
      this.pacer.reset();
      void this.audio.unlockFromUserGesture();
    }
  }

  private updateSaveStatusText(): void {
    const el = byId('save-status-text');
    if (!this.emulator) return;
    if (this.saveErrorMessage) {
      el.classList.add('text-error');
      el.classList.remove('muted');
      el.textContent = this.saveErrorMessage;
      return;
    }
    el.classList.remove('text-error');
    el.classList.add('muted');
    if (!this.emulator.has_backup()) {
      el.textContent = 'This ROM has no detected SRAM/Flash/EEPROM backup memory.';
      return;
    }
    el.textContent = this.lastSaveTime
      ? `Auto-saved to IndexedDB (${formatRelativeTime(this.lastSaveTime)}). Export .sav to keep an offline backup.`
      : 'Cartridge backup active. Saves automatically to IndexedDB when you save in-game.';
  }

  private async exportCurrentSave(): Promise<void> {
    if (!this.emulator || !this.activeRomId) return;
    if (!this.emulator.has_backup()) {
      this.showToast('This cartridge has no backup save memory.', 'error');
      return;
    }
    const bytes = this.emulator.export_backup();
    if (!bytes) return;
    await this.storage.putSave(this.activeRomId, bytes);
    this.emulator.clear_backup_dirty();
    const fileName = buildSaveFileName(this.activeRomTitle, this.activeRomCode);
    triggerBinaryDownload(bytes, fileName);
    this.showToast(`Exported ${fileName}`, 'success');
  }

  private async exportRomSaveFromLibrary(rom: RomMetadata): Promise<void> {
    const save = await this.storage.getSave(rom.id);
    if (!save) {
      this.showToast('No saved data found for this game.', 'error');
      return;
    }
    const fileName = buildSaveFileName(rom.title, rom.gameCode);
    triggerBinaryDownload(new Uint8Array(save.bytes), fileName);
    this.showToast(`Exported ${fileName}`, 'success');
  }

  private async importSaveIntoCurrentGame(file: File | undefined): Promise<void> {
    if (!file) return;
    if (!this.emulator || !this.activeRomId) {
      this.showToast('No active game loaded. Start a ROM before importing a .sav.', 'error');
      return;
    }

    let bytes: Uint8Array;
    try {
      bytes = await readFileBytes(file);
    } catch (err) {
      const msg = `Could not read "${file.name}": ${String(err)}`;
      this.saveErrorMessage = msg;
      this.updateSaveStatusText();
      this.showToast(msg, 'error');
      return;
    }

    const result = await importSaveIntoActiveGame({
      storage: this.storage,
      romId: this.activeRomId,
      fileName: file.name,
      saveBytes: bytes,
      skipBios: this.settings.skipBios,
      createEmulator: (biosBytes, romBytes) =>
        new Emulator(biosBytes, romBytes, this.audio.getSampleRate()),
    });

    if (!result.ok) {
      this.saveErrorMessage = result.error;
      this.updateSaveStatusText();
      this.showToast(result.error, 'error');
      return;
    }

    // Swap in the freshly cold-booted emulator WITHOUT flushing the old emulator's
    // dirty backup, so stale RAM cannot overwrite the newly imported save.
    const previousEmulator = this.emulator;
    this.emulator = result.emulator;
    previousEmulator.free();

    this.lastSaveTime = result.updatedAt;
    this.saveErrorMessage = null;
    this.pacer.reset();
    this.audio.clearBuffer();
    this.releaseAllInputs();
    this.updateSaveStatusText();
    this.pausedBeforeModal = false;
    this.closeSettingsModal();
    this.showToast('Imported .sav and restarted game.', 'success');
  }

  private async importSaveIntoLibraryRom(romId: string | null, file: File | undefined): Promise<void> {
    if (!file) return;
    if (!this.wasmReady) {
      this.showToast('WebAssembly module is still loading. Try again in a moment.', 'error');
      return;
    }

    let bytes: Uint8Array;
    try {
      bytes = await readFileBytes(file);
    } catch (err) {
      this.showToast(`Could not read "${file.name}": ${String(err)}`, 'error');
      return;
    }

    const result = await importSaveForLibraryRom({
      storage: this.storage,
      romId,
      fileName: file.name,
      saveBytes: bytes,
      validateAndNormalizeBackup: (romBytes, saveBytes) =>
        validate_and_normalize_backup(romBytes, saveBytes),
    });

    if (!result.ok) {
      this.showToast(result.error, 'error');
      return;
    }

    await this.refreshLibraryUi();
    this.showToast(`Imported .sav for ${result.romTitle}.`, 'success');
  }

  private async deleteRom(romId: string): Promise<void> {
    await this.storage.deleteRom(romId);
    await this.refreshLibraryUi();
    this.showToast('ROM deleted from library.');
  }

  private async refreshSaveStatesUi(): Promise<void> {
    if (!this.activeRomId) return;
    const states = await this.storage.listSaveStates(this.activeRomId);
    const map = new Map(states.map((s) => [s.slot, s.updatedAt]));
    for (const slot of [1, 2, 3]) {
      const timeEl = document.querySelector<HTMLElement>(`[data-slot-time="${slot}"]`);
      const loadBtn = document.querySelector<HTMLButtonElement>(`[data-load-slot="${slot}"]`);
      const ts = map.get(slot);
      if (timeEl) timeEl.textContent = ts ? `Saved ${formatRelativeTime(ts)}` : 'Empty';
      if (loadBtn) loadBtn.disabled = !ts;
    }
  }

  private async saveToSlot(slot: number): Promise<void> {
    if (!this.emulator || !this.activeRomId) return;
    try {
      const stateBytes = this.emulator.save_state();
      const backupBytes = this.emulator.export_backup() ?? null;
      await this.storage.putSaveState(this.activeRomId, slot, stateBytes, backupBytes);
      await this.refreshSaveStatesUi();
      this.showToast(`Saved to Slot ${slot}.`, 'success');
    } catch (err) {
      this.showToast(`Failed to save state: ${String(err)}`, 'error');
    }
  }

  private async loadFromSlot(slot: number): Promise<void> {
    if (!this.emulator || !this.activeRomId) return;
    try {
      const rec = await this.storage.getSaveState(this.activeRomId, slot);
      if (!rec) return;
      const stateBytes = new Uint8Array(rec.stateBytes);
      const backupBytes = rec.backupBytes ? new Uint8Array(rec.backupBytes) : null;
      this.emulator.restore_state(stateBytes, backupBytes);
      if (backupBytes) {
        await this.storage.putSave(this.activeRomId, backupBytes);
      }
      this.audio.clearBuffer();
      this.showToast(`Loaded Slot ${slot}.`, 'success');
      this.closeSettingsModal();
    } catch (err) {
      this.showToast(`Failed to load state: ${String(err)}`, 'error');
    }
  }

  private openSettingsModal(): void {
    const inGame = this.emulator !== null;
    if (inGame) {
      this.pausedBeforeModal = this.paused;
      if (!this.paused) {
        this.setPaused(true, 'Menu Open');
      } else {
        this.releaseAllInputs();
      }
      this.flushDirtyBackupSync();
    }

    byId('settings-game-section').hidden = !inGame;
    if (inGame) {
      this.updateSaveStatusText();
      void this.refreshSaveStatesUi();
    }

    this.syncSettingsForm();
    this.updateSettingsGamepadStatus();
    this.renderGamepadMappings();
    byId('settings-modal').hidden = false;
  }

  private closeSettingsModal(): void {
    this.gamepad.cancelButtonCapture();
    this.remappingKey = null;
    byId('settings-modal').hidden = true;
    if (this.emulator && !this.pausedBeforeModal) {
      this.setPaused(false);
    }
  }

  private syncSettingsForm(): void {
    byId<HTMLSelectElement>('setting-touch-mode').value = this.settings.touchControlsMode;
    byId<HTMLInputElement>('setting-skip-bios').checked = this.settings.skipBios;
    byId<HTMLSelectElement>('setting-ff-speed').value = String(this.settings.fastForwardSpeed);
    byId<HTMLInputElement>('setting-muted').checked = this.settings.muted;
    const volPct = Math.round(this.settings.volume * 100);
    byId<HTMLInputElement>('setting-volume').value = String(volPct);
    byId('setting-volume-label').textContent = `${volPct}%`;
    const dzPct = Math.round(this.settings.gamepad.deadzone * 100);
    byId<HTMLInputElement>('setting-deadzone').value = String(dzPct);
    byId('setting-deadzone-label').textContent = this.settings.gamepad.deadzone.toFixed(2);
  }

  private updateSettingsGamepadStatus(): void {
    const status = this.gamepad.getStatus();
    const el = byId('settings-gamepad-status');
    el.textContent = status.connected
      ? `Connected (${status.count}): ${status.primaryName}`
      : 'No controller detected. Pair via iOS Bluetooth settings and press any button.';
  }

  private renderGamepadMappings(): void {
    const container = byId('gamepad-mapping-list');
    container.innerHTML = '';

    // Highlight quick Select alt chips
    const selectBindings = this.settings.gamepad.bindings.Select;
    document.querySelectorAll<HTMLButtonElement>('[data-select-alt]').forEach((chip) => {
      const idx = Number(chip.dataset.selectAlt);
      chip.classList.toggle('is-selected', selectBindings.includes(idx));
    });

    for (const key of ALL_GBA_KEYS) {
      const row = document.createElement('div');
      row.className = 'mapping-row';

      const left = document.createElement('div');
      const nameEl = document.createElement('div');
      nameEl.className = 'mapping-key';
      nameEl.textContent = key;

      const bindEl = document.createElement('div');
      bindEl.className = 'mapping-binding';
      const buttons = this.settings.gamepad.bindings[key];
      bindEl.textContent =
        buttons.length > 0 ? buttons.map((b) => formatGamepadButton(b)).join(' / ') : 'Unbound';

      left.appendChild(nameEl);
      left.appendChild(bindEl);

      const btn = document.createElement('button');
      btn.type = 'button';
      const isListening = this.remappingKey === key;
      btn.className = `btn btn--secondary btn--sm ${isListening ? 'mapping-btn--listening' : ''}`;
      btn.textContent = isListening ? 'Press Button…' : 'Remap';
      btn.addEventListener('click', () => {
        if (this.remappingKey === key) {
          this.remappingKey = null;
          this.gamepad.cancelButtonCapture();
          this.renderGamepadMappings();
          return;
        }
        this.remappingKey = key;
        this.renderGamepadMappings();
        this.gamepad.startButtonCapture((buttonIndex) => {
          this.remappingKey = null;
          this.settings = {
            ...this.settings,
            gamepad: remapGamepadButton(this.settings.gamepad, key, buttonIndex),
          };
          this.applySettingsToRuntime();
          void this.persistSettings();
          this.gamepad.pulseHaptics();
          this.renderGamepadMappings();
          this.showToast(`Mapped ${key} -> ${formatGamepadButton(buttonIndex)}`, 'success');
        });
      });

      row.appendChild(left);
      row.appendChild(btn);
      container.appendChild(row);
    }
  }

  private bindUiEvents(): void {
    // Audio state banner
    this.audio.onStateChange((state) => {
      const unlockBtn = byId('btn-audio-unlock');
      unlockBtn.hidden = state !== 'suspended';
    });

    byId('btn-audio-unlock').addEventListener('click', () => {
      void this.audio.unlockFromUserGesture();
    });

    // BIOS inputs
    for (const id of ['bios-file-input', 'bios-replace-input']) {
      const input = byId<HTMLInputElement>(id);
      input.addEventListener('change', () => {
        void this.handleBiosSelected(input.files?.[0]);
        input.value = '';
      });
    }

    // ROM input
    const romInput = byId<HTMLInputElement>('rom-file-input');
    romInput.addEventListener('change', () => {
      if (romInput.files) {
        void this.handleRomFilesSelected(romInput.files);
      }
      romInput.value = '';
    });

    // Drag-and-drop ROMs on library card
    const dropCard = byId('rom-library-card');
    ['dragenter', 'dragover'].forEach((ev) => {
      dropCard.addEventListener(ev, (e) => {
        e.preventDefault();
        dropCard.classList.add('drop-active');
      });
    });
    ['dragleave', 'drop'].forEach((ev) => {
      dropCard.addEventListener(ev, (e) => {
        e.preventDefault();
        dropCard.classList.remove('drop-active');
      });
    });
    dropCard.addEventListener('drop', (e) => {
      const files = (e as DragEvent).dataTransfer?.files;
      if (files && files.length > 0) {
        void this.handleRomFilesSelected(files);
      }
    });

    // Library .sav import input
    const libSavInput = byId<HTMLInputElement>('library-import-sav-input');
    libSavInput.addEventListener('change', () => {
      const targetId = this.pendingImportSaveRomId;
      this.pendingImportSaveRomId = null;
      const selectedFile = libSavInput.files?.[0];
      libSavInput.value = '';
      if (selectedFile) {
        void this.importSaveIntoLibraryRom(targetId, selectedFile);
      }
    });

    // Player HUD buttons
    byId('btn-back-library').addEventListener('click', () => {
      void this.exitToLibrary();
    });

    byId('btn-pause').addEventListener('click', () => {
      this.setPaused(!this.paused);
    });

    byId('btn-resume-overlay').addEventListener('click', () => {
      void this.audio.unlockFromUserGesture();
      this.setPaused(false);
    });

    byId('btn-fast-forward').addEventListener('click', () => {
      void this.audio.unlockFromUserGesture();
      this.fastForward = !this.fastForward;
      this.updateFastForwardButton();
    });

    byId('lib-settings-btn').addEventListener('click', () => this.openSettingsModal());
    byId('btn-player-settings').addEventListener('click', () => this.openSettingsModal());
    byId('btn-close-settings').addEventListener('click', () => this.closeSettingsModal());
    byId('settings-modal').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        this.closeSettingsModal();
      }
    });

    // In-game save actions
    byId('btn-export-sav').addEventListener('click', () => {
      void this.exportCurrentSave();
    });

    const importSavInput = byId<HTMLInputElement>('import-sav-input');
    importSavInput.addEventListener('change', () => {
      const selectedFile = importSavInput.files?.[0];
      importSavInput.value = '';
      if (selectedFile) {
        void this.importSaveIntoCurrentGame(selectedFile);
      }
    });

    byId('btn-soft-reset').addEventListener('click', () => {
      if (!this.emulator) return;
      this.flushDirtyBackupSync();
      this.releaseAllInputs();
      this.emulator.soft_reset();
      if (this.settings.skipBios) {
        this.emulator.skip_bios();
      }
      this.audio.clearBuffer();
      this.closeSettingsModal();
      this.showToast('Emulator reset.');
    });

    // Save state slots
    document.querySelectorAll<HTMLButtonElement>('[data-save-slot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void this.saveToSlot(Number(btn.dataset.saveSlot));
      });
    });
    document.querySelectorAll<HTMLButtonElement>('[data-load-slot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void this.loadFromSlot(Number(btn.dataset.loadSlot));
      });
    });

    // Settings controls
    byId<HTMLSelectElement>('setting-touch-mode').addEventListener('change', (e) => {
      this.settings.touchControlsMode = (e.target as HTMLSelectElement).value as TouchControlsMode;
      this.applySettingsToRuntime();
      void this.persistSettings();
    });

    byId<HTMLInputElement>('setting-skip-bios').addEventListener('change', (e) => {
      this.settings.skipBios = (e.target as HTMLInputElement).checked;
      void this.persistSettings();
    });

    byId<HTMLSelectElement>('setting-ff-speed').addEventListener('change', (e) => {
      this.settings.fastForwardSpeed = Number((e.target as HTMLSelectElement).value);
      this.updateFastForwardButton();
      void this.persistSettings();
    });

    byId<HTMLInputElement>('setting-muted').addEventListener('change', (e) => {
      this.settings.muted = (e.target as HTMLInputElement).checked;
      this.applySettingsToRuntime();
      void this.persistSettings();
    });

    byId<HTMLInputElement>('setting-volume').addEventListener('input', (e) => {
      const pct = Number((e.target as HTMLInputElement).value);
      this.settings.volume = pct / 100;
      byId('setting-volume-label').textContent = `${pct}%`;
      this.applySettingsToRuntime();
      void this.persistSettings();
    });

    byId<HTMLInputElement>('setting-deadzone').addEventListener('input', (e) => {
      const dz = Number((e.target as HTMLInputElement).value) / 100;
      this.settings.gamepad = { ...this.settings.gamepad, deadzone: dz };
      byId('setting-deadzone-label').textContent = dz.toFixed(2);
      this.applySettingsToRuntime();
      void this.persistSettings();
    });

    // Gamepad presets & quick Select alternate toggle
    byId('btn-rescan-gamepad').addEventListener('click', () => {
      this.gamepad.poll();
      this.updateSettingsGamepadStatus();
      const status = this.gamepad.getStatus();
      this.showToast(
        status.connected
          ? `Detected ${status.primaryName}`
          : 'No controller found yet. Press any button on your controller.',
      );
    });

    byId('btn-preset-gba').addEventListener('click', () => {
      this.settings.gamepad = {
        ...this.settings.gamepad,
        bindings: createDefaultGamepadConfig().bindings,
      };
      this.applySettingsToRuntime();
      void this.persistSettings();
      this.renderGamepadMappings();
      this.showToast('Applied GBA layout (East = A, South = B).', 'success');
    });

    byId('btn-preset-xbox').addEventListener('click', () => {
      this.settings.gamepad = {
        ...this.settings.gamepad,
        bindings: createXboxPlayStationPreset(),
      };
      this.applySettingsToRuntime();
      void this.persistSettings();
      this.renderGamepadMappings();
      this.showToast('Applied Xbox/PlayStation layout (South = A, West = B).', 'success');
    });

    byId('btn-reset-gamepad').addEventListener('click', () => {
      this.settings.gamepad = createDefaultGamepadConfig();
      this.applySettingsToRuntime();
      void this.persistSettings();
      this.syncSettingsForm();
      this.renderGamepadMappings();
      this.showToast('Gamepad mapping reset to defaults.');
    });

    document.querySelectorAll<HTMLButtonElement>('[data-select-alt]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const idx = Number(chip.dataset.selectAlt);
        const current = this.settings.gamepad.bindings.Select;
        const nextSelect = current.includes(idx)
          ? current.filter((b) => b !== idx)
          : [...current, idx];
        // Always keep at least one binding for Select
        const finalSelect = nextSelect.length > 0 ? nextSelect : [8];
        this.settings.gamepad = {
          ...this.settings.gamepad,
          bindings: {
            ...this.settings.gamepad.bindings,
            Select: finalSelect,
          },
        };
        this.applySettingsToRuntime();
        void this.persistSettings();
        this.renderGamepadMappings();
      });
    });

    // iOS Safari / standalone PWA lifecycle & gamepad recovery hooks
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.flushDirtyBackupSync();
        this.releaseAllInputs();
        void this.audio.suspend();
      } else {
        this.pacer.reset();
        this.gamepad.poll();
        if (this.emulator && !this.paused) {
          void this.audio.resume();
        }
      }
    });

    window.addEventListener('pagehide', () => {
      this.flushDirtyBackupSync();
      this.releaseAllInputs();
      void this.audio.suspend();
    });

    window.addEventListener('blur', () => {
      this.releaseAllInputs();
    });

    window.addEventListener('orientationchange', () => {
      this.releaseAllInputs();
    });

    window.addEventListener('focus', () => {
      this.pacer.reset();
      this.gamepad.poll();
    });

    window.addEventListener('gamepadconnected', () => {
      this.gamepad.poll();
    });

    window.addEventListener('gamepaddisconnected', () => {
      this.gamepad.poll();
    });

    // Any user tap anywhere on the player view recovers audio + re-polls iOS gamepads.
    byId('player-view').addEventListener(
      'touchend',
      () => {
        if (this.audio.getState() === 'suspended') {
          void this.audio.unlockFromUserGesture();
        }
        this.gamepad.poll();
      },
      { passive: true },
    );
  }
}

const app = new RustBoyAdvanceApp();
void app.start();
