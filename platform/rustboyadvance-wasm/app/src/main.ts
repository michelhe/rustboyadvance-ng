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
import {
  buildDebugInfoZip,
  buildDebugZipFileName,
  type CapturedDebugSnapshot,
  captureEmulatorDumpsBestEffort,
  type DebugEnvironmentInfo,
  type DebugRomMetadata,
} from './debugBundle';
import { type CrashMetadata, DebugLogRing } from './debugLog';
import { FramePacer } from './framePacer';
import {
  computeGbaCanvasRect,
  createDomFullscreenAdapter,
  FullscreenController,
  type FullscreenState,
  GamepadFullscreenComboDetector,
} from './fullscreenController';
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
import { RollingReplayBuffer } from './replayBuffer';
import {
  buildSaveFileName,
  computeRomId,
  formatBytes,
  sanitizeGameCode,
  sanitizeRomTitle,
  sha256Hex,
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
import { formatBuildStamp, ServiceWorkerUpdater } from './swUpdater';
import { TouchControls } from './touchControls';
import { CanvasVideoRecorder } from './videoRecorder';

const AUTOSAVE_INTERVAL_MS = 1500;
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.2.0';
const APP_GIT_SHA = typeof __GIT_SHA__ !== 'undefined' ? __GIT_SHA__ : 'dev';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required DOM element: #${id}`);
  return el as T;
}

function isIosDevice(): boolean {
  const ua = navigator.userAgent || '';
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function isStandalonePwa(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function isIosSafariBrowserTab(): boolean {
  return isIosDevice() && !isStandalonePwa();
}

function isLandscapeViewport(): boolean {
  const w = window.visualViewport?.width ?? window.innerWidth;
  const h = window.visualViewport?.height ?? window.innerHeight;
  return w > h;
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
  private debugLog = new DebugLogRing(500);
  private replayBuffer = new RollingReplayBuffer();
  private fullscreen: FullscreenController;
  private gamepadCombo = new GamepadFullscreenComboDetector();
  private videoRecorder: CanvasVideoRecorder;
  private swUpdater: ServiceWorkerUpdater | null = null;
  private checkingUpdate = false;

  private wasmReady = false;
  private emulator: Emulator | null = null;
  private activeRomId: string | null = null;
  private activeRomTitle = '';
  private activeRomCode = '';
  private activeRomSha256: string | null = null;
  private activeRomSizeBytes = 0;
  private sessionStartedAtIso = new Date().toISOString();
  private lastCrashSnapshot: CapturedDebugSnapshot | null = null;
  private downloadingDebug = false;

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

    this.debugLog.installConsoleCapture();
    this.installGlobalCrashHandlers();

    this.videoRecorder = new CanvasVideoRecorder(this.canvas);

    this.fullscreen = new FullscreenController({
      adapter: createDomFullscreenAdapter(document, byId('player-view')),
      isIosDevice: isIosDevice(),
      onStateChange: (state) => {
        this.applyFullscreenUi(state);
      },
      onExitCleanup: (reason) => {
        this.releaseAllInputs();
        this.debugLog.logLifecycle(`Fullscreen exited (${reason})`);
      },
    });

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

  private installGlobalCrashHandlers(): void {
    const win = window as Window & { __rbaOnWasmPanic?: (msg: string) => void };
    win.__rbaOnWasmPanic = (msg: string) => {
      this.handleCrash('wasm-panic', msg);
    };

    window.addEventListener('error', (event) => {
      const msg = event.message || String(event.error || 'Unhandled window error');
      const stack = event.error instanceof Error ? event.error.stack : undefined;
      this.handleCrash('window-error', msg, stack);
    });

    window.addEventListener('unhandledrejection', (event) => {
      const reason = event.reason;
      const msg = reason instanceof Error ? reason.message : String(reason);
      const stack = reason instanceof Error ? reason.stack : undefined;
      this.handleCrash('unhandled-rejection', msg, stack);
    });
  }

  async start(): Promise<void> {
    this.bindUiEvents();
    byId('settings-build-stamp').textContent = formatBuildStamp(APP_VERSION, APP_GIT_SHA);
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
    this.swUpdater = new ServiceWorkerUpdater({
      serviceWorker: navigator.serviceWorker,
      doc: document,
      win: window,
      isPlaying: () => this.emulator !== null && !this.paused,
      onReload: () => {
        this.flushDirtyBackupSync();
        window.location.reload();
      },
      onUpdateReady: () => {
        this.showUpdateReadyUi();
      },
    });
    this.swUpdater.start();
  }

  private showUpdateReadyUi(): void {
    byId('sw-update-banner').hidden = false;
    const statusEl = byId('settings-update-status');
    statusEl.textContent = 'New version ready.';
    statusEl.hidden = false;
    const checkBtn = byId<HTMLButtonElement>('btn-check-update');
    checkBtn.disabled = false;
    checkBtn.textContent = 'Reload to update';
    checkBtn.className = 'btn btn--primary btn--sm';
  }

  private reloadForUpdate(): void {
    this.flushDirtyBackupSync();
    if (this.swUpdater) {
      this.swUpdater.applyPendingUpdate();
    } else {
      window.location.reload();
    }
  }

  private async checkForAppUpdate(): Promise<void> {
    if (this.swUpdater?.isUpdateReady()) {
      this.reloadForUpdate();
      return;
    }
    const statusEl = byId('settings-update-status');
    const checkBtn = byId<HTMLButtonElement>('btn-check-update');
    if (!this.swUpdater) {
      statusEl.textContent = 'Updates unavailable in this mode.';
      statusEl.hidden = false;
      return;
    }
    if (this.checkingUpdate) return;
    this.checkingUpdate = true;
    checkBtn.disabled = true;
    checkBtn.textContent = 'Checking...';
    statusEl.textContent = 'Checking for updates...';
    statusEl.hidden = false;

    try {
      const result = await this.swUpdater.checkForUpdate({ force: true });
      if (this.swUpdater.isUpdateReady() || result === 'update-ready') {
        this.showUpdateReadyUi();
        return;
      }
      if (result === 'update-found') {
        statusEl.textContent = 'Update found. Installing...';
      } else if (result === 'up-to-date') {
        statusEl.textContent = 'Up to date.';
      } else if (result === 'unsupported') {
        statusEl.textContent = 'Updates unavailable in this mode.';
      } else {
        statusEl.textContent = 'Offline or update check failed.';
      }
    } finally {
      this.checkingUpdate = false;
      if (!this.swUpdater?.isUpdateReady()) {
        checkBtn.disabled = false;
        checkBtn.textContent = 'Check for update';
      }
    }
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
      this.updateFullscreenConditions();
      this.debugLog.logLifecycle(
        status.connected
          ? `Gamepad connected: ${status.primaryName ?? 'Controller'}`
          : 'Gamepad disconnected',
      );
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
    this.replayBuffer.setMaxBytes(this.settings.replayBufferCapMb * 1024 * 1024);
    this.updateTouchControlsVisibility();
    this.updateFastForwardButton();
    this.updateVideoRecorderUi();
  }

  private updateFullscreenConditions(): void {
    this.fullscreen.updateConditions({
      inGame: this.emulator !== null && !byId('player-view').hidden,
      isLandscape: isLandscapeViewport(),
      gamepadConnected: this.gamepad.getStatus().connected,
    });
    if (this.fullscreen.getState().active) {
      this.updateFullscreenCanvasLayout();
    }
  }

  private updateFullscreenCanvasLayout(): void {
    const bezel = byId('screen-bezel');
    if (!this.fullscreen.getState().active) {
      bezel.style.width = '';
      bezel.style.height = '';
      return;
    }
    const stage = byId('screen-stage');
    const availW = stage.clientWidth || window.visualViewport?.width || window.innerWidth;
    const availH = stage.clientHeight || window.visualViewport?.height || window.innerHeight;
    const rect = computeGbaCanvasRect(availW, availH, window.devicePixelRatio || 1);
    bezel.style.width = `${rect.widthCss}px`;
    bezel.style.height = `${rect.heightCss}px`;
  }

  private applyFullscreenUi(state: FullscreenState): void {
    const playerView = byId('player-view');
    const fsBtn = byId<HTMLButtonElement>('btn-fullscreen');
    const iosHint = byId('fullscreen-ios-hint');

    fsBtn.hidden = !(state.eligible || state.active);
    fsBtn.textContent = state.active ? 'Exit Fullscreen' : 'Fullscreen';
    fsBtn.setAttribute('aria-pressed', String(state.active));

    playerView.classList.toggle('player-view--fullscreen', state.active);
    playerView.classList.toggle(
      'player-view--fullscreen-overlay-visible',
      state.active && state.overlayVisible,
    );
    document.documentElement.classList.toggle('fullscreen-scroll-lock', state.active);
    document.body.classList.toggle('fullscreen-scroll-lock', state.active);

    iosHint.hidden = !(
      state.active &&
      state.overlayVisible &&
      state.platformMode === 'ios-immersive' &&
      !isStandalonePwa()
    );

    requestAnimationFrame(() => {
      this.updateFullscreenCanvasLayout();
    });
  }

  private collectDebugEnvironment(): DebugEnvironmentInfo {
    const fsState = this.fullscreen.getState();
    return {
      emulatorVersion: APP_VERSION,
      gitSha: APP_GIT_SHA,
      userAgent: navigator.userAgent || '',
      platform: navigator.platform || '',
      viewportWidth: Math.round(window.visualViewport?.width ?? window.innerWidth),
      viewportHeight: Math.round(window.visualViewport?.height ?? window.innerHeight),
      devicePixelRatio: window.devicePixelRatio || 1,
      orientation: isLandscapeViewport() ? 'landscape' : 'portrait',
      standalonePwa: isStandalonePwa(),
      fullscreenActive: fsState.active,
      fullscreenPlatformMode: fsState.platformMode,
      gamepads: this.gamepad.getConnectedGamepadIds(),
      sessionStartedAtIso: this.sessionStartedAtIso,
    };
  }

  private getActiveRomMetadata(): DebugRomMetadata | null {
    if (!this.activeRomId) return null;
    return {
      title: this.activeRomTitle,
      gameCode: this.activeRomCode,
      sha256: this.activeRomSha256,
      sizeBytes: this.activeRomSizeBytes,
    };
  }

  private captureCurrentDebugSnapshot(crashOverride: CrashMetadata | null = null): CapturedDebugSnapshot {
    return {
      capturedAtIso: new Date().toISOString(),
      rom: this.getActiveRomMetadata(),
      env: this.collectDebugEnvironment(),
      replayStats: this.replayBuffer.getStats(),
      keyframes: [...this.replayBuffer.getKeyframes()],
      inputLog: this.replayBuffer.exportInputLog(),
      screenshots: [...this.replayBuffer.getScreenshots()],
      dumps: captureEmulatorDumpsBestEffort(this.emulator),
      logs: this.debugLog.getEntries(),
      crash: crashOverride ?? this.debugLog.getLastCrash(),
    };
  }

  private handleCrash(
    kind: CrashMetadata['kind'],
    message: string,
    stack?: string,
  ): void {
    const crash: CrashMetadata = {
      kind,
      message,
      stack,
      frameIndex: this.emulator ? this.replayBuffer.getCurrentFrameIndex() : null,
      timestampIso: new Date().toISOString(),
    };
    this.debugLog.recordCrash(crash);

    // Best-effort capture immediately so user can still download after panic/crash.
    this.lastCrashSnapshot = this.captureCurrentDebugSnapshot(crash);

    if (this.emulator && (kind === 'wasm-panic' || kind === 'emulator-error')) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this.paused = true;
      this.releaseAllInputs();
      void this.audio.suspend();
      void this.fullscreen.exit('exit-game');
      byId('crash-overlay-message').textContent = `${message.slice(0, 180)} — Debug replay bundle ready to download.`;
      byId('crash-overlay').hidden = false;
    }
    this.updateDebugReplayStatusText();
  }

  private updateDebugReplayStatusText(): void {
    const el = byId('debug-replay-status');
    const downloadBtn = byId<HTMLButtonElement>('btn-download-debug');
    const stats = this.replayBuffer.getStats();
    const hasCrash = this.lastCrashSnapshot !== null;
    const hasData = this.emulator !== null || hasCrash || stats.keyframeCount > 0;
    downloadBtn.disabled = !hasData || this.downloadingDebug;

    if (hasCrash && !this.emulator) {
      el.textContent = `Crash debug bundle captured (${stats.windowSeconds.toFixed(1)}s replay, ${stats.keyframeCount} keyframes). Ready to download.`;
      return;
    }
    if (!this.emulator) {
      el.textContent = 'Rolling replay buffer starts automatically when a game is running.';
      return;
    }
    const avgMs = stats.snapshotSamples > 0 ? ` · avg snapshot ${stats.avgSnapshotMs.toFixed(1)}ms` : '';
    el.textContent = `Recording: ${stats.windowSeconds.toFixed(1)}s (${stats.windowFrames} frames) · ${stats.keyframeCount} keyframes · ${formatBytes(stats.estimatedBytes)} / ${formatBytes(stats.maxBytes)}${avgMs}`;
  }

  private async downloadDebugInfo(): Promise<void> {
    if (this.downloadingDebug) return;
    const snapshot =
      this.emulator !== null
        ? this.captureCurrentDebugSnapshot()
        : this.lastCrashSnapshot;
    if (!snapshot) {
      this.showToast('Start a game first to capture debug replay info.', 'error');
      return;
    }

    this.downloadingDebug = true;
    this.updateDebugReplayStatusText();
    try {
      const zipBytes = await buildDebugInfoZip(snapshot);
      const fileName = buildDebugZipFileName(snapshot.rom);
      triggerBinaryDownload(zipBytes, fileName, 'application/zip');
      this.showToast(`Downloaded ${fileName} (${formatBytes(zipBytes.byteLength)})`, 'success');
    } catch (err) {
      this.showToast(`Failed to build debug bundle: ${String(err)}`, 'error');
    } finally {
      this.downloadingDebug = false;
      this.updateDebugReplayStatusText();
    }
  }

  private updateVideoRecorderUi(): void {
    const toggleBtn = byId<HTMLButtonElement>('btn-toggle-video-record');
    const downloadBtn = byId<HTMLButtonElement>('btn-download-video');
    const statusEl = byId('video-record-status');
    const caps = this.videoRecorder.getCapabilities();
    const inGame = this.emulator !== null;

    if (!caps.supported) {
      toggleBtn.disabled = true;
      toggleBtn.textContent = 'Video Unsupported';
      downloadBtn.hidden = true;
      statusEl.hidden = false;
      statusEl.textContent = caps.reason ?? 'Video recording is unsupported in this browser.';
      return;
    }

    const recording = this.videoRecorder.isRecording();
    toggleBtn.disabled = !inGame;
    toggleBtn.textContent = recording ? 'Stop Recording' : 'Start Recording';
    downloadBtn.hidden = !recording;
    if (recording) {
      const sec = Math.round(this.videoRecorder.getElapsedMs() / 1000);
      statusEl.hidden = false;
      statusEl.textContent = `Recording video (${caps.extension.toUpperCase()}) · ${sec}s`;
    } else {
      statusEl.hidden = true;
      statusEl.textContent = '';
    }
  }

  private async toggleVideoRecording(): Promise<void> {
    if (!this.emulator) {
      this.showToast('Start a game before recording video.', 'error');
      return;
    }
    if (this.videoRecorder.isRecording()) {
      await this.downloadVideoRecording();
      return;
    }
    const res = this.videoRecorder.start(60);
    if (!res.ok) {
      this.showToast(res.error, 'error');
    } else {
      this.debugLog.logLifecycle('Started canvas video recording');
      this.showToast('Video recording started.', 'success');
    }
    this.updateVideoRecorderUi();
  }

  private async downloadVideoRecording(): Promise<void> {
    const clip = await this.videoRecorder.stopAndCollect();
    this.updateVideoRecorderUi();
    if (!clip || clip.blob.size === 0) {
      this.showToast('No video frames were captured.', 'error');
      return;
    }
    const bytes = new Uint8Array(await clip.blob.arrayBuffer());
    const safeCode = (this.activeRomCode || 'clip').replace(/[^A-Za-z0-9_-]+/g, '') || 'clip';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `rustboyadvance-${safeCode}-${stamp}.${clip.extension}`;
    triggerBinaryDownload(bytes, fileName, clip.mimeType);
    this.debugLog.logLifecycle(`Downloaded video recording ${fileName} (${bytes.byteLength} bytes)`);
    this.showToast(`Downloaded ${fileName}`, 'success');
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
      this.activeRomSizeBytes = romBytes.byteLength;
      this.activeRomSha256 = null;
      this.sessionStartedAtIso = new Date().toISOString();
      this.lastCrashSnapshot = null;
      this.debugLog.clearCrash();
      this.replayBuffer.reset();
      this.gamepadCombo.reset();
      this.paused = false;
      this.fastForward = false;
      this.releaseAllInputs();
      this.pacer.reset();
      this.audio.clearBuffer();

      void sha256Hex(romBytes).then((digest) => {
        if (this.activeRomId === rom.id) {
          this.activeRomSha256 = digest;
        }
      });

      this.debugLog.logLifecycle(`Launched ROM "${rom.title}" (${rom.gameCode})`);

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
    byId('crash-overlay').hidden = true;
    byId('btn-pause').setAttribute('aria-pressed', 'false');
    byId('btn-pause').textContent = 'Pause';
    this.updateFastForwardButton();
    this.updateTouchControlsVisibility();
    this.updateSaveStatusText();
    this.updateFullscreenConditions();
    this.updateVideoRecorderUi();
    this.updateDebugReplayStatusText();
  }

  private async exitToLibrary(): Promise<void> {
    await this.fullscreen.exit('exit-game');
    await this.stopEmulator(true);
    byId('player-view').hidden = true;
    byId('library-view').hidden = false;
    this.updateFullscreenConditions();
    await this.refreshLibraryUi();
  }

  private async stopEmulator(flushSave: boolean): Promise<void> {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    this.videoRecorder.abort();
    await this.fullscreen.exit('exit-game');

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
    this.activeRomSha256 = null;
    this.activeRomSizeBytes = 0;
    this.saveErrorMessage = null;
    this.updateVideoRecorderUi();
    this.updateDebugReplayStatusText();
  }

  private startEmulationLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
    }
    this.lastAutoSaveCheck = performance.now();

    const loop = (timestamp: number) => {
      if (!this.emulator) return;

      const padMask = this.gamepad.poll();
      if (
        byId('settings-modal').hidden &&
        this.gamepadCombo.poll(this.gamepad.getConnectedPads(), this.settings.gamepad)
      ) {
        if (this.fullscreen.getState().active) {
          void this.fullscreen.exit('user');
        } else if (this.fullscreen.getState().eligible) {
          void this.fullscreen.enter();
        }
      }

      const touchMask = this.touchControls.getMask();
      const keyboardMask = this.keyboardControls.getMask();
      const combinedMask = sanitizeDpadMask(keyboardMask | touchMask | padMask);

      if (!this.paused) {
        this.emulator.set_pressed_keys(combinedMask);

        const speed = this.fastForward ? this.settings.fastForwardSpeed : 1;
        const frames = this.pacer.tick(timestamp, speed);

        if (frames > 0) {
          try {
            for (let i = 0; i < frames; i++) {
              if (this.replayBuffer.shouldCaptureKeyframe()) {
                const t0 = performance.now();
                const stateBytes = this.emulator.save_state();
                this.replayBuffer.recordKeyframe(stateBytes, performance.now() - t0);
              }
              this.replayBuffer.recordFrameInput(combinedMask);
              this.emulator.step_frame();
              if (this.replayBuffer.shouldCaptureScreenshot()) {
                this.replayBuffer.recordScreenshot(this.emulator.get_framebuffer_rgb24());
              }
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
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const stack = err instanceof Error ? err.stack : undefined;
            this.handleCrash('emulator-error', msg, stack);
            return;
          }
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
    this.replayBuffer.reset();
    this.pacer.reset();
    this.audio.clearBuffer();
    this.releaseAllInputs();
    this.updateSaveStatusText();
    this.pausedBeforeModal = false;
    this.closeSettingsModal();
    this.debugLog.logLifecycle('Imported .sav and cold-restarted emulator');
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
      this.replayBuffer.reset();
      this.audio.clearBuffer();
      this.debugLog.logLifecycle(`Loaded save state Slot ${slot}`);
      this.showToast(`Loaded Slot ${slot}.`, 'success');
      this.closeSettingsModal();
    } catch (err) {
      this.showToast(`Failed to load state: ${String(err)}`, 'error');
    }
  }

  private openSettingsModal(): void {
    this.fullscreen.setOverlayPinned(true);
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
    this.updateDebugReplayStatusText();
    this.updateVideoRecorderUi();
    this.renderGamepadMappings();
    byId('settings-modal').hidden = false;
  }

  private closeSettingsModal(): void {
    this.gamepad.cancelButtonCapture();
    this.remappingKey = null;
    byId('settings-modal').hidden = true;
    this.fullscreen.setOverlayPinned(false);
    if (this.emulator && !this.pausedBeforeModal) {
      this.setPaused(false);
    }
  }

  private syncSettingsForm(): void {
    byId<HTMLSelectElement>('setting-touch-mode').value = this.settings.touchControlsMode;
    byId<HTMLInputElement>('setting-skip-bios').checked = this.settings.skipBios;
    byId<HTMLSelectElement>('setting-ff-speed').value = String(this.settings.fastForwardSpeed);
    byId<HTMLSelectElement>('setting-replay-budget-mb').value = String(
      this.settings.replayBufferCapMb,
    );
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

    byId('sw-update-banner').addEventListener('click', () => {
      this.reloadForUpdate();
    });

    byId('btn-check-update').addEventListener('click', () => {
      void this.checkForAppUpdate();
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

    byId('btn-fullscreen').addEventListener('click', (e) => {
      (e.currentTarget as HTMLButtonElement).blur();
      void this.audio.unlockFromUserGesture();
      if (this.fullscreen.getState().active) {
        void this.fullscreen.exit('user');
      } else {
        void this.fullscreen.enter().then((entered) => {
          if (entered) {
            this.debugLog.logLifecycle(
              `Entered fullscreen (${this.fullscreen.getState().platformMode})`,
            );
          }
        });
      }
    });

    // Fullscreen tap overlay: tapping canvas/stage reveals floating HUD for 5s without shifting canvas or stealing focus
    const onFullscreenStageTap = () => {
      if (this.fullscreen.getState().active) {
        this.fullscreen.handleUserTap();
      }
    };
    byId('play-stage').addEventListener('pointerdown', onFullscreenStageTap, { passive: true });

    // Any touch/click inside the floating HUD resets the 5s auto-hide timer
    const playerHud = byId('player-hud');
    playerHud.addEventListener(
      'pointerdown',
      () => {
        if (this.fullscreen.getState().active) {
          this.fullscreen.resetOverlayTimer();
        }
      },
      { passive: true },
    );
    playerHud.addEventListener('click', (e) => {
      if (this.fullscreen.getState().active) {
        this.fullscreen.resetOverlayTimer();
        if (e.target instanceof HTMLButtonElement) {
          e.target.blur();
        }
      }
    });

    // Crash recovery overlay actions
    byId('btn-crash-download-debug').addEventListener('click', () => {
      void this.downloadDebugInfo();
    });
    byId('btn-crash-back-library').addEventListener('click', () => {
      void this.exitToLibrary();
    });

    // Debug & Replay section controls
    byId('btn-download-debug').addEventListener('click', () => {
      void this.downloadDebugInfo();
    });
    byId('btn-toggle-video-record').addEventListener('click', () => {
      void this.toggleVideoRecording();
    });
    byId('btn-download-video').addEventListener('click', () => {
      void this.downloadVideoRecording();
    });
    byId<HTMLSelectElement>('setting-replay-budget-mb').addEventListener('change', (e) => {
      this.settings.replayBufferCapMb = Number((e.target as HTMLSelectElement).value);
      this.applySettingsToRuntime();
      this.updateDebugReplayStatusText();
      void this.persistSettings();
    });

    // Escape exits fullscreen (and native fullscreenchange syncs state)
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && byId('settings-modal').hidden) {
        if (this.fullscreen.handleEscapeKey()) {
          e.preventDefault();
        }
      }
    });
    const onNativeFsChange = () => {
      this.fullscreen.handleNativeFullscreenChange();
      this.updateFullscreenCanvasLayout();
    };
    document.addEventListener('fullscreenchange', onNativeFsChange);
    document.addEventListener('webkitfullscreenchange', onNativeFsChange);

    // Viewport resize & orientation tracking for landscape+gamepad fullscreen gating & integer scaling
    const onViewportChange = () => {
      this.updateFullscreenConditions();
    };
    window.addEventListener('resize', onViewportChange);
    window.visualViewport?.addEventListener('resize', onViewportChange);
    window.matchMedia?.('(orientation: landscape)').addEventListener?.('change', onViewportChange);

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
      this.replayBuffer.reset();
      this.audio.clearBuffer();
      this.closeSettingsModal();
      this.debugLog.logLifecycle('Emulator soft reset');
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
      this.updateFullscreenConditions();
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
