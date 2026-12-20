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
import {
  importRomWithDeduplication,
  matchSaveToLibraryRoms,
  type SaveMatchResult,
} from './driveImportHelpers';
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
  remapGamepadRewindButton,
} from './gamepad';
import {
  ALL_GBA_KEYS,
  type GbaKeyName,
  sanitizeDpadMask,
} from './gbaKeys';
import {
  downloadDriveFile,
  DriveApiError,
  type DriveFileItem,
  fetchDriveAccountInfo,
  isImportableDriveItem,
  listDriveFiles,
} from './googleDriveApi';
import { GoogleDriveAuthClient } from './googleDriveAuth';
import {
  getRecommendedAuthorizedOrigins,
  resolveGoogleDriveClientId,
  validateGoogleClientId,
} from './googleDriveConfig';
import { KeyboardControls } from './keyboardControls';
import { type LocalImportMode, processLocalFilesBatch } from './localFileImport';
import { encodeRgb24ToPng } from './pngEncoder';
import { RollingReplayBuffer } from './replayBuffer';
import {
  RewindController,
  type RewindStatus,
  Rgb565CanvasRenderer,
} from './rewindController';
import {
  buildSaveFileName,
  formatBytes,
  sha256Hex,
  validateBiosBytes,
} from './romUtils';
import {
  buildSaveBundleFileName,
  buildSaveBundleZip,
  inspectZipContentKind,
  type ParsedSaveInput,
  parseSaveFileOrBundle,
} from './saveBundle';
import {
  importSaveForLibraryRom,
  importSaveIntoActiveGame,
  restorePreOverwriteSaveBackup,
  type SaveOverwriteContext,
} from './saveImport';
import { GBA_SCREEN_HEIGHT, GBA_SCREEN_WIDTH, SaveRollbackCoordinator } from './saveSync';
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

function formatShortTimestamp(ts: number): string {
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
  }
}

interface PendingDriveSave {
  driveFile: DriveFileItem;
  rawBytes: Uint8Array;
  parsed: ParsedSaveInput;
  match: SaveMatchResult;
  selectedRomId: string;
  overwriteConfirmed: boolean;
}

interface DriveSummaryEntry {
  kind: 'ok' | 'duplicate' | 'error';
  message: string;
  restoreRomId?: string;
  restoreRomTitle?: string;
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
  private rewind: RewindController | null = null;
  private rgb565Renderer = new Rgb565CanvasRenderer();
  private saveSync: SaveRollbackCoordinator;
  private fullscreen: FullscreenController;
  private gamepadCombo = new GamepadFullscreenComboDetector();
  private videoRecorder: CanvasVideoRecorder;
  private swUpdater: ServiceWorkerUpdater | null = null;
  private checkingUpdate = false;
  private driveAuth: GoogleDriveAuthClient;
  private libraryThumbUrls: string[] = [];

  // Google Drive modal & browser state
  private driveModalMode: 'drive' | 'local-saves' = 'drive';
  private driveFolderStack: Array<{ id: string; name: string }> = [{ id: 'root', name: 'My Drive' }];
  private driveSearchQuery = '';
  private driveItems: DriveFileItem[] = [];
  private driveNextPageToken: string | null = null;
  private driveSelectedItems = new Map<string, DriveFileItem>();
  private driveLoading = false;
  private driveImportAbort: AbortController | null = null;
  private drivePendingSaves: PendingDriveSave[] = [];
  private driveSummaryEntries: DriveSummaryEntry[] = [];
  private driveAvailableRoms: RomMetadata[] = [];

  // Local save overwrite confirmation modal resolver
  private pendingOverwriteResolver: ((confirmed: boolean) => void) | null = null;
  private pendingOverwriteContext: SaveOverwriteContext | null = null;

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
  private lastScrubUiUpdateMs = 0;
  private lastSaveTime: number | null = null;
  private saveErrorMessage: string | null = null;
  private remappingKey: GbaKeyName | 'Rewind' | null = null;
  private pendingImportSaveRomId: string | null = null;
  private toastTimer: number | null = null;
  private hudRewindPointerId: number | null = null;
  private rewindSources = {
    touch: false,
    keyboard: false,
    gamepad: false,
    hudButton: false,
    scrub: false,
  };

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;

  constructor() {
    this.storage = typeof indexedDB !== 'undefined' ? new IndexedDbStorage() : new MemoryStorage();
    this.saveSync = new SaveRollbackCoordinator(this.storage);
    this.driveAuth = new GoogleDriveAuthClient({
      isStandalonePwa: () => isStandalonePwa(),
    });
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
        this.clearPointerRewindSources();
        if (reason === 'gamepad-disconnect') {
          this.setRewindSource('gamepad', false);
        }
        this.releaseAllInputs();
        this.debugLog.logLifecycle(`Fullscreen exited (${reason})`);
      },
    });

    this.touchControls = new TouchControls(byId('touch-controls'), {
      onUserGesture: () => {
        void this.audio.unlockFromUserGesture();
        this.gamepad.poll();
      },
      onRewindChange: (held) => {
        this.setRewindSource('touch', held);
      },
    });

    this.keyboardControls = new KeyboardControls(window, {
      isActive: () =>
        this.emulator !== null &&
        byId('settings-modal').hidden &&
        byId('drive-modal').hidden &&
        byId('save-overwrite-modal').hidden,
      onUserGesture: () => {
        void this.audio.unlockFromUserGesture();
      },
      onTogglePause: () => {
        if (this.rewind?.isActive()) return;
        this.setPaused(!this.paused);
      },
      onToggleFastForward: () => {
        this.fastForward = !this.fastForward;
        this.updateFastForwardButton();
      },
      onRewindChange: (held) => {
        this.setRewindSource('keyboard', held);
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
      this.saveSync = new SaveRollbackCoordinator(this.storage);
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
      if (!status.connected) {
        // Exit gamepad-driven rewind cleanly and ensure zero stuck inputs on disconnect.
        this.setRewindSource('gamepad', false);
        this.releaseAllInputs();
      }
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
    this.clearPointerRewindSources();
    if (this.emulator) {
      this.emulator.set_pressed_keys(0);
    }
  }

  private createRewindController(emu: Emulator): RewindController {
    return new RewindController(
      this.replayBuffer,
      {
        restoreSnapshot: (stateBytes) => emu.restore_snapshot(stateBytes),
        stepFrameHeadless: (mask) => emu.step_frame_headless(mask),
        stepFramesHeadless: (inputs) => emu.step_frames_headless(inputs),
        saveState: () => emu.save_state(),
        captureFrameRgb565: () => emu.get_framebuffer_rgb565(),
        renderCurrentFrame: () => {
          emu.render_frame(this.ctx);
        },
        discardAudioSamples: () => emu.discard_audio_samples(),
      },
      {
        speed: this.settings.rewindSpeed,
        renderRgb565: (pixels) => this.rgb565Renderer.render(pixels, this.ctx),
      },
    );
  }

  private isAnyRewindSourceHeld(): boolean {
    const s = this.rewindSources;
    return s.touch || s.keyboard || s.gamepad || s.hudButton || s.scrub;
  }

  private clearPointerRewindSources(): void {
    const hadHud = this.rewindSources.hudButton;
    const hadScrub = this.rewindSources.scrub;
    this.hudRewindPointerId = null;
    if (hadHud) {
      this.setRewindSource('hudButton', false);
    }
    if (hadScrub) {
      this.finishScrubBarDrag();
    }
  }

  private setRewindSource(
    source: 'touch' | 'keyboard' | 'gamepad' | 'hudButton' | 'scrub',
    held: boolean,
  ): void {
    if (this.rewindSources[source] === held) return;

    if (held) {
      if (
        !this.settings.rewindEnabled ||
        !this.emulator ||
        !this.rewind ||
        !byId('settings-modal').hidden
      ) {
        return;
      }
      this.rewindSources[source] = true;
      if (source !== 'scrub' && !this.rewind.isActive()) {
        const started = this.rewind.beginHold(this.paused);
        if (!started) {
          this.rewindSources[source] = false;
          this.updateRewindUi();
          return;
        }
        this.onRewindEntered();
      }
      this.updateRewindUi();
      return;
    }

    this.rewindSources[source] = false;
    if (!this.isAnyRewindSourceHeld() && this.rewind?.isActive()) {
      this.commitRewind();
    } else {
      this.updateRewindUi();
    }
  }

  private onRewindEntered(): void {
    this.audio.setRewindMuted(true);
    if (this.emulator) {
      this.emulator.set_pressed_keys(0);
      this.emulator.discard_audio_samples();
    }
    if (this.paused) {
      // Temporarily hide pause overlay so the player sees the rewound frames clearly.
      byId('pause-overlay').hidden = true;
    }
  }

  private commitRewind(): void {
    if (!this.rewind || !this.rewind.isActive()) {
      this.resetRewindSources();
      this.audio.setRewindMuted(false);
      this.updateRewindUi();
      return;
    }

    const result = this.rewind.commitAndExit();
    this.resetRewindSources();

    if (this.fullscreen.getState().active && byId('settings-modal').hidden) {
      this.fullscreen.setOverlayPinned(false);
    }

    if (this.emulator) {
      this.emulator.discard_audio_samples();
      const { result: saveResult } = this.saveSync.syncAfterRewindCommit(this.emulator);
      if (saveResult.action === 'restored') {
        this.lastSaveTime = saveResult.updatedAt;
        this.updateSaveStatusText();
      } else if (saveResult.action === 'deleted') {
        this.lastSaveTime = null;
        this.updateSaveStatusText();
      }
    }

    this.audio.setRewindMuted(false);
    this.pacer.reset();

    if (result?.wasPausedBeforeRewind && this.paused) {
      byId('pause-overlay').hidden = false;
    }

    this.updateRewindUi();
    this.updateDebugReplayStatusText();
  }

  private abortRewind(): void {
    this.rewind?.abort();
    this.resetRewindSources();
    this.audio.setRewindMuted(false);
    if (this.fullscreen.getState().active && byId('settings-modal').hidden) {
      this.fullscreen.setOverlayPinned(false);
    }
    this.updateRewindUi();
  }

  private resetRewindSources(): void {
    this.hudRewindPointerId = null;
    this.rewindSources.touch = false;
    this.rewindSources.keyboard = false;
    this.rewindSources.gamepad = false;
    this.rewindSources.hudButton = false;
    this.rewindSources.scrub = false;
  }

  private finishScrubBarDrag(): void {
    if (!this.rewindSources.scrub) return;
    this.rewindSources.scrub = false;
    const scrubber = byId<HTMLInputElement>('rewind-scrubber');
    scrubber.blur();
    if (this.fullscreen.getState().active && byId('settings-modal').hidden) {
      this.fullscreen.setOverlayPinned(false);
      this.fullscreen.resetOverlayTimer();
    }
    if (!this.isAnyRewindSourceHeld() && this.rewind?.isActive()) {
      this.commitRewind();
    } else {
      this.updateRewindUi();
    }
  }

  private updateRewindUi(statusOverride?: RewindStatus): void {
    const scrubBar = byId('rewind-scrub-bar');
    const touchRewindBtn = byId<HTMLButtonElement>('btn-touch-rewind');
    const hudRewindBtn = byId<HTMLButtonElement>('btn-hud-rewind');
    const scrubber = byId<HTMLInputElement>('rewind-scrubber');
    const boundEl = byId('rewind-window-start');
    const timeEl = byId('rewind-time-label');
    const statusPill = byId('rewind-status-pill');

    const enabled = this.settings.rewindEnabled;
    scrubBar.hidden = !enabled;
    touchRewindBtn.hidden = !enabled;

    if (!enabled || !this.emulator || !this.rewind) {
      statusPill.hidden = true;
      hudRewindBtn.disabled = true;
      hudRewindBtn.setAttribute('aria-pressed', 'false');
      hudRewindBtn.classList.remove('is-active');
      scrubber.disabled = true;
      boundEl.textContent = '-0.0s';
      timeEl.textContent = 'Live';
      return;
    }

    const status = statusOverride ?? this.rewind.getStatus();
    const canRewind = status.anchorEndFrame > status.startFrame;

    hudRewindBtn.disabled = !canRewind;
    hudRewindBtn.setAttribute('aria-pressed', String(status.active));
    hudRewindBtn.classList.toggle('is-active', status.active);

    scrubber.disabled = !canRewind;
    scrubber.min = String(status.startFrame);
    scrubber.max = String(status.anchorEndFrame);
    if (!this.rewindSources.scrub) {
      scrubber.value = String(status.currentFrame);
    }

    boundEl.textContent = `-${status.windowSeconds.toFixed(1)}s`;
    if (status.active) {
      const rel = `-${status.relativeSeconds.toFixed(1)}s`;
      timeEl.textContent = status.clampedAtStart ? `START` : rel;
      statusPill.hidden = false;
      statusPill.classList.toggle('rewind-status-pill--clamped', status.clampedAtStart);
      if (status.clampedAtStart) {
        statusPill.textContent = `\u21BA START (${rel})`;
      } else if (status.mode === 'scrubbing') {
        statusPill.textContent = `\u21BA SCRUB \u00B7 ${rel}`;
      } else {
        statusPill.textContent = `\u21BA REW ${status.speed}x \u00B7 ${rel}`;
      }
    } else {
      timeEl.textContent = 'Live';
      statusPill.hidden = true;
      statusPill.classList.remove('rewind-status-pill--clamped');
    }
  }

  private applySettingsToRuntime(): void {
    this.audio.setVolume(this.settings.volume);
    this.audio.setMuted(this.settings.muted);
    this.gamepad.setConfig(this.settings.gamepad);
    if (!this.settings.rewindEnabled && this.rewind?.isActive()) {
      this.commitRewind();
    }
    this.replayBuffer.setRewindOptimized(this.settings.rewindEnabled);
    this.replayBuffer.setMaxBytes(this.settings.replayBufferCapMb * 1024 * 1024);
    this.rewind?.setSpeed(this.settings.rewindSpeed);
    this.updateTouchControlsVisibility();
    this.updateFastForwardButton();
    this.updateRewindUi();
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
      this.abortRewind();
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

  private revokeLibraryThumbUrls(): void {
    for (const url of this.libraryThumbUrls) {
      URL.revokeObjectURL(url);
    }
    this.libraryThumbUrls = [];
  }

  private async refreshLibraryUi(): Promise<void> {
    this.revokeLibraryThumbUrls();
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

      // Save screenshot thumbnail or tasteful GBA cartridge fallback artwork
      const thumb = document.createElement('div');
      if (rom.saveScreenshotPng && rom.saveScreenshotPng.byteLength > 0) {
        thumb.className = 'rom-thumb';
        const copy = new Uint8Array(rom.saveScreenshotPng.byteLength);
        copy.set(rom.saveScreenshotPng);
        const blobUrl = URL.createObjectURL(new Blob([copy], { type: 'image/png' }));
        this.libraryThumbUrls.push(blobUrl);
        const img = document.createElement('img');
        img.className = 'rom-thumb-img';
        img.src = blobUrl;
        img.alt = `Latest save preview for ${rom.title}`;
        img.width = 96;
        img.height = 64;
        thumb.appendChild(img);
      } else {
        thumb.className = 'rom-thumb rom-thumb--placeholder';
        thumb.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = 'rom-thumb-cart-label mono';
        label.textContent = rom.gameCode || 'GBA';
        const subLabel = document.createElement('span');
        subLabel.className = 'rom-thumb-cart-sub';
        subLabel.textContent = rom.hasSave ? 'Saved' : 'No Save';
        thumb.appendChild(label);
        thumb.appendChild(subLabel);
      }
      li.appendChild(thumb);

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

      if (rom.hasSave && rom.saveUpdatedAt) {
        const saveMeta = document.createElement('div');
        saveMeta.className = 'rom-save-meta';
        saveMeta.textContent = `Save updated ${formatRelativeTime(rom.saveUpdatedAt)} (${formatShortTimestamp(rom.saveUpdatedAt)})`;
        info.appendChild(saveMeta);
      }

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

        const exportBundleBtn = document.createElement('button');
        exportBundleBtn.type = 'button';
        exportBundleBtn.className = 'btn btn--secondary btn--sm';
        exportBundleBtn.textContent = 'Bundle (.zip)';
        exportBundleBtn.title = 'Export .sav + save-meta.json + screenshot.png bundle';
        exportBundleBtn.addEventListener('click', () => {
          void this.exportRomSaveBundleFromLibrary(rom);
        });
        actions.appendChild(exportBundleBtn);
      }

      const importSavBtn = document.createElement('button');
      importSavBtn.type = 'button';
      importSavBtn.className = 'btn btn--secondary btn--sm';
      importSavBtn.textContent = 'Import .sav';
      importSavBtn.title = 'Import raw .sav or save bundle .zip';
      importSavBtn.addEventListener('click', () => {
        this.pendingImportSaveRomId = rom.id;
        byId<HTMLInputElement>('library-import-sav-input').click();
      });
      actions.appendChild(importSavBtn);

      if (rom.hasPreOverwriteBackup) {
        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'btn btn--ghost btn--sm';
        restoreBtn.textContent = 'Restore Prev .sav';
        restoreBtn.title = rom.preOverwriteBackupAt
          ? `Restore backup saved ${formatShortTimestamp(rom.preOverwriteBackupAt)}`
          : 'Restore previous .sav backup';
        restoreBtn.addEventListener('click', () => {
          void this.restoreBackupForRom(rom.id, rom.title);
        });
        actions.appendChild(restoreBtn);
      }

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

  private async handleRomFilesSelected(
    files: FileList | File[],
    mode: LocalImportMode = 'rom-or-save',
  ): Promise<void> {
    if (!this.wasmReady) {
      this.showToast('WebAssembly module is still loading. Try again in a moment.', 'error');
      return;
    }
    const list = Array.from(files);
    if (list.length === 0) return;

    const payloads: Array<{ name: string; bytes: Uint8Array }> = [];
    const readErrors: Array<{ fileName: string; error: string }> = [];
    for (const file of list) {
      try {
        const rawBytes = await readFileBytes(file);
        payloads.push({ name: file.name, bytes: rawBytes });
      } catch (err) {
        readErrors.push({
          fileName: file.name,
          error: `Could not read "${file.name}": ${String(err)}`,
        });
      }
    }

    const batch = await processLocalFilesBatch({
      storage: this.storage,
      files: payloads,
      mode,
      extractRom: (bytes) => extract_rom(bytes),
      parseRomHeader: (romBytes) => {
        const info = parse_rom_header(romBytes);
        try {
          return {
            gameTitle: info.get_game_title(),
            gameCode: info.get_game_code(),
          };
        } finally {
          info.free();
        }
      },
    });

    const allErrors = [...readErrors, ...batch.errors];
    const addedRoms = batch.romOutcomes.filter((o) => o.status === 'imported');
    const duplicateRoms = batch.romOutcomes.filter((o) => o.status === 'duplicate');

    if (addedRoms.length > 0) {
      await this.refreshLibraryUi();
    }

    // If any .sav or save-bundle .zip files were selected (e.g. multi-file import from
    // iOS Files / Google Drive / iCloud Drive or drag-and-drop), open our save target
    // verification & overwrite confirmation panel.
    if (batch.stagedSaves.length > 0) {
      const summary: DriveSummaryEntry[] = [];
      for (const r of addedRoms) {
        summary.push({
          kind: 'ok',
          message: `Imported ROM "${r.title}" (${r.gameCode}) from ${r.fileName}`,
        });
      }
      for (const d of duplicateRoms) {
        summary.push({
          kind: 'duplicate',
          message: `Skipped duplicate ROM "${d.fileName}" — already in library as "${d.existingTitle}"`,
        });
      }
      for (const e of allErrors) {
        summary.push({ kind: 'error', message: e.error });
      }

      this.driveModalMode = 'local-saves';
      this.driveSummaryEntries = summary;
      this.driveAvailableRoms = await this.storage.listRoms();
      this.drivePendingSaves = batch.stagedSaves.map((entry, idx) => {
        const match = matchSaveToLibraryRoms(
          {
            fileName: entry.parsed.saveFileName || entry.fileName,
            bundleMeta: entry.parsed.meta,
          },
          this.driveAvailableRoms,
        );
        return {
          driveFile: {
            id: `local-${idx}`,
            name: entry.fileName,
            mimeType: 'application/octet-stream',
            size: entry.rawBytes.byteLength,
            modifiedTime: null,
            category: 'save-sav',
          },
          rawBytes: entry.rawBytes,
          parsed: entry.parsed,
          match,
          selectedRomId: match.bestRomId ?? '',
          overwriteConfirmed: false,
        };
      });

      this.setDriveError(null);
      byId('drive-modal-title').textContent = 'Import Saves';
      byId('drive-connection-subtitle').textContent =
        'Match each save to its game · Existing saves are backed up automatically';
      byId('drive-privacy-bar').hidden = true;
      byId('btn-drive-browse-more').hidden = true;
      this.renderDriveSaveReviewPanel();
      this.setDriveActivePanel('save-review');
      byId('drive-modal').hidden = false;
      return;
    }

    for (const err of allErrors) {
      this.showToast(err.error, 'error');
    }

    if (addedRoms.length > 0) {
      const dupSuffix =
        duplicateRoms.length > 0 ? ` (${duplicateRoms.length} duplicate skipped)` : '';
      this.showToast(
        (addedRoms.length === 1
          ? 'ROM added to your library.'
          : `${addedRoms.length} ROMs added to your library.`) + dupSuffix,
        'success',
      );
    } else if (duplicateRoms.length > 0 && allErrors.length === 0) {
      this.showToast(
        duplicateRoms.length === 1
          ? 'Skipped duplicate ROM (already in your library).'
          : `Skipped ${duplicateRoms.length} duplicate ROMs (already in your library).`,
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
      let loadedExistingSaveBytes: Uint8Array | null = null;
      this.saveErrorMessage = null;
      if (existingSave) {
        if (!emu.has_backup()) {
          this.lastSaveTime = null;
          this.saveErrorMessage =
            'Saved .sav could not be loaded: this ROM has no detected backup save memory.';
          this.showToast(this.saveErrorMessage, 'error');
        } else {
          try {
            const existingBytes = new Uint8Array(existingSave.bytes);
            emu.import_backup(existingBytes);
            loadedExistingSaveBytes = emu.export_backup() ?? existingBytes;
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
      this.replayBuffer.setRewindOptimized(this.settings.rewindEnabled);
      this.rewind = this.createRewindController(emu);
      this.saveSync.beginSession(
        rom.id,
        loadedExistingSaveBytes,
        emu.has_backup() ? (emu.export_backup() ?? null) : null,
      );
      this.resetRewindSources();
      this.gamepadCombo.reset();
      this.paused = false;
      this.fastForward = false;
      this.releaseAllInputs();
      this.pacer.reset();
      this.audio.setRewindMuted(false);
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
    this.updateRewindUi();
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

    if (this.rewind?.isActive()) {
      this.commitRewind();
    } else {
      this.abortRewind();
    }

    this.videoRecorder.abort();
    await this.fullscreen.exit('exit-game');

    if (flushSave) {
      this.flushDirtyBackupSync();
    }
    await this.saveSync.waitForPendingWrites();
    this.saveSync.endSession();

    this.audio.setRewindMuted(false);
    this.audio.clearBuffer();
    this.releaseAllInputs();
    if (this.emulator) {
      this.emulator.free();
      this.emulator = null;
    }
    this.rewind = null;
    this.activeRomId = null;
    this.activeRomSha256 = null;
    this.activeRomSizeBytes = 0;
    this.saveErrorMessage = null;
    this.updateRewindUi();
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
      const modalHidden = byId('settings-modal').hidden;
      if (
        modalHidden &&
        this.gamepadCombo.poll(this.gamepad.getConnectedPads(), this.settings.gamepad)
      ) {
        if (this.fullscreen.getState().active) {
          void this.fullscreen.exit('user');
        } else if (this.fullscreen.getState().eligible) {
          void this.fullscreen.enter();
        }
      }

      // Poll gamepad hold-to-rewind button (exits cleanly if disconnected or modal opens).
      const padRewindHeld =
        modalHidden && this.settings.rewindEnabled && this.gamepad.isRewindHeld();
      this.setRewindSource('gamepad', padRewindHeld);

      const touchMask = this.touchControls.getMask();
      const keyboardMask = this.keyboardControls.getMask();
      const combinedMask = sanitizeDpadMask(keyboardMask | touchMask | padMask);

      if (this.rewind?.isActive()) {
        try {
          const status = this.rewind.tick();
          this.updateRewindUi(status);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const stack = err instanceof Error ? err.stack : undefined;
          this.handleCrash('emulator-error', msg, stack);
          return;
        }
      } else if (!this.paused) {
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

        if (timestamp - this.lastScrubUiUpdateMs >= 200) {
          this.lastScrubUiUpdateMs = timestamp;
          this.updateRewindUi();
        }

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
   * Skipped during active rewind scrubbing so transient frames never touch IndexedDB.
   */
  private flushDirtyBackupSync(force = false): void {
    if (!this.emulator || !this.activeRomId || this.rewind?.isActive()) return;
    const { queued, timestamp } = this.saveSync.flushDirtySync(this.emulator, force);
    if (queued && timestamp !== null) {
      this.lastSaveTime = timestamp;
      this.updateSaveStatusText();
    }
  }

  private setPaused(paused: boolean, reason = 'Paused'): void {
    if (!this.emulator) return;
    if (paused && this.rewind?.isActive()) {
      this.commitRewind();
    }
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

  private async captureActiveSaveThumbnailBestEffort(romId: string, updatedAt = Date.now()): Promise<void> {
    if (!this.emulator) return;
    try {
      const rgb = this.emulator.get_framebuffer_rgb24();
      if (rgb.byteLength === GBA_SCREEN_WIDTH * GBA_SCREEN_HEIGHT * 3) {
        const png = await encodeRgb24ToPng(rgb, GBA_SCREEN_WIDTH, GBA_SCREEN_HEIGHT);
        await this.storage.putSaveMetadata(
          romId,
          png,
          GBA_SCREEN_WIDTH,
          GBA_SCREEN_HEIGHT,
          updatedAt,
        );
      }
    } catch {
      // Best-effort thumbnail update; never interfere with .sav operations
    }
  }

  private confirmLocalSaveOverwrite(ctx: SaveOverwriteContext): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (this.pendingOverwriteResolver) {
        this.pendingOverwriteResolver(false);
      }
      this.pendingOverwriteResolver = resolve;
      this.pendingOverwriteContext = ctx;

      const msgEl = byId('save-overwrite-message');
      msgEl.textContent =
        `"${ctx.romTitle}" already has a save (${formatBytes(ctx.existingSaveBytes.byteLength)}, updated ${formatShortTimestamp(ctx.existingSaveUpdatedAt)}). ` +
        `Replace it with "${ctx.incomingFileName}" (${formatBytes(ctx.incomingSizeBytes)})?`;
      byId('save-overwrite-modal').hidden = false;
    });
  }

  private finishLocalSaveOverwriteModal(confirmed: boolean): void {
    byId('save-overwrite-modal').hidden = true;
    const resolver = this.pendingOverwriteResolver;
    this.pendingOverwriteResolver = null;
    this.pendingOverwriteContext = null;
    resolver?.(confirmed);
  }

  private async exportCurrentSave(): Promise<void> {
    if (!this.emulator || !this.activeRomId) return;
    if (!this.emulator.has_backup()) {
      this.showToast('This cartridge has no backup save memory.', 'error');
      return;
    }
    const bytes = this.emulator.export_backup();
    if (!bytes) return;
    const record = await this.storage.putSave(this.activeRomId, bytes);
    this.saveSync.recordPersistedBytes(bytes);
    this.emulator.clear_backup_dirty();
    void this.captureActiveSaveThumbnailBestEffort(this.activeRomId, record.updatedAt);
    const fileName = buildSaveFileName(this.activeRomTitle, this.activeRomCode);
    triggerBinaryDownload(bytes, fileName);
    this.showToast(`Exported ${fileName}`, 'success');
  }

  private async exportCurrentSaveBundle(): Promise<void> {
    if (!this.emulator || !this.activeRomId) return;
    if (!this.emulator.has_backup()) {
      this.showToast('This cartridge has no backup save memory.', 'error');
      return;
    }
    const bytes = this.emulator.export_backup();
    if (!bytes) return;
    const record = await this.storage.putSave(this.activeRomId, bytes);
    this.saveSync.recordPersistedBytes(bytes);
    this.emulator.clear_backup_dirty();
    await this.captureActiveSaveThumbnailBestEffort(this.activeRomId, record.updatedAt);
    const meta = await this.storage.getSaveMetadata(this.activeRomId);
    const zipBytes = await buildSaveBundleZip({
      romId: this.activeRomId,
      romTitle: this.activeRomTitle,
      gameCode: this.activeRomCode,
      romSha256: this.activeRomSha256,
      saveBytes: bytes,
      saveUpdatedAt: record.updatedAt,
      screenshotPng: meta?.screenshotPng ?? null,
      screenshotWidth: meta?.width ?? null,
      screenshotHeight: meta?.height ?? null,
      screenshotUpdatedAt: meta?.updatedAt ?? null,
    });
    const fileName = buildSaveBundleFileName(this.activeRomTitle, this.activeRomCode);
    triggerBinaryDownload(zipBytes, fileName, 'application/zip');
    this.showToast(`Exported save bundle ${fileName}`, 'success');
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

  private async exportRomSaveBundleFromLibrary(rom: RomMetadata): Promise<void> {
    const save = await this.storage.getSave(rom.id);
    if (!save) {
      this.showToast('No saved data found for this game.', 'error');
      return;
    }
    const meta = await this.storage.getSaveMetadata(rom.id);
    const zipBytes = await buildSaveBundleZip({
      romId: rom.id,
      romTitle: rom.title,
      gameCode: rom.gameCode,
      romSha256: rom.sha256,
      saveBytes: new Uint8Array(save.bytes),
      saveUpdatedAt: save.updatedAt,
      screenshotPng: meta?.screenshotPng ?? null,
      screenshotWidth: meta?.width ?? null,
      screenshotHeight: meta?.height ?? null,
      screenshotUpdatedAt: meta?.updatedAt ?? null,
    });
    const fileName = buildSaveBundleFileName(rom.title, rom.gameCode);
    triggerBinaryDownload(zipBytes, fileName, 'application/zip');
    this.showToast(`Exported save bundle ${fileName}`, 'success');
  }

  private async restoreBackupForRom(romId: string, romTitle: string): Promise<void> {
    if (!window.confirm(`Restore the previous pre-overwrite .sav backup for "${romTitle}"?`)) {
      return;
    }
    const res = await restorePreOverwriteSaveBackup(this.storage, romId);
    if (!res.ok) {
      this.showToast(res.error, 'error');
      return;
    }
    await this.refreshLibraryUi();
    this.showToast(`Restored previous .sav backup for ${romTitle}.`, 'success');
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
      confirmOverwrite: (ctx) => this.confirmLocalSaveOverwrite(ctx),
    });

    if (!result.ok) {
      if (!result.cancelled) {
        this.saveErrorMessage = result.error;
        this.updateSaveStatusText();
        this.showToast(result.error, 'error');
      } else {
        this.showToast(result.error);
      }
      return;
    }

    // Swap in the freshly cold-booted emulator WITHOUT flushing the old emulator's
    // dirty backup, so stale RAM cannot overwrite the newly imported save.
    this.abortRewind();
    const previousEmulator = this.emulator;
    this.emulator = result.emulator;
    previousEmulator.free();

    this.lastSaveTime = result.updatedAt;
    this.saveErrorMessage = null;
    this.replayBuffer.reset();
    this.rewind = this.createRewindController(this.emulator);
    const importedBackup = this.emulator.has_backup() ? (this.emulator.export_backup() ?? null) : null;
    this.saveSync.beginSession(this.activeRomId, importedBackup, importedBackup);
    this.pacer.reset();
    this.audio.setRewindMuted(false);
    this.audio.clearBuffer();
    this.releaseAllInputs();
    this.updateSaveStatusText();
    this.updateRewindUi();
    this.pausedBeforeModal = false;
    this.closeSettingsModal();
    this.debugLog.logLifecycle('Imported .sav and cold-restarted emulator');
    this.showToast(
      result.backupCreated
        ? 'Imported save (previous .sav backed up) and restarted game.'
        : 'Imported save and restarted game.',
      'success',
    );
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
      confirmOverwrite: (ctx) => this.confirmLocalSaveOverwrite(ctx),
    });

    if (!result.ok) {
      this.showToast(result.error, result.cancelled ? 'info' : 'error');
      return;
    }

    await this.refreshLibraryUi();
    const extras: string[] = [];
    if (result.restoredScreenshot) extras.push('screenshot restored');
    if (result.backupCreated) extras.push('previous save backed up');
    const suffix = extras.length > 0 ? ` (${extras.join(', ')})` : '';
    this.showToast(`Imported save for ${result.romTitle}${suffix}.`, 'success');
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
        const savedRec = await this.storage.putSave(this.activeRomId, backupBytes);
        this.saveSync.recordPersistedBytes(backupBytes);
        void this.captureActiveSaveThumbnailBestEffort(this.activeRomId, savedRec.updatedAt);
      }
      this.abortRewind();
      this.replayBuffer.reset();
      this.audio.clearBuffer();
      this.updateRewindUi();
      this.debugLog.logLifecycle(`Loaded save state Slot ${slot}`);
      this.showToast(`Loaded Slot ${slot}.`, 'success');
      this.closeSettingsModal();
    } catch (err) {
      this.showToast(`Failed to load state: ${String(err)}`, 'error');
    }
  }

  private openSettingsModal(): void {
    if (this.rewind?.isActive()) {
      this.commitRewind();
    }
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
    byId<HTMLInputElement>('setting-rewind-enabled').checked = this.settings.rewindEnabled;
    byId<HTMLSelectElement>('setting-rewind-speed').value = String(this.settings.rewindSpeed);
    byId<HTMLSelectElement>('setting-rewind-speed').disabled = !this.settings.rewindEnabled;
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
    this.updateDriveSettingsUi();
  }

  private getResolvedGoogleClientId() {
    return resolveGoogleDriveClientId({
      settingsClientId: this.settings.googleDriveClientId,
      envClientId: import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '',
    });
  }

  private updateDriveSettingsUi(): void {
    const resolved = this.getResolvedGoogleClientId();
    const authState = this.driveAuth.getState();

    const input = byId<HTMLInputElement>('setting-google-client-id');
    input.value = this.settings.googleDriveClientId;

    const badge = byId('settings-drive-status-badge');
    const note = byId('settings-google-client-id-note');
    const disconnectBtn = byId<HTMLButtonElement>('btn-settings-drive-disconnect');

    if (authState.connected) {
      badge.textContent = 'Connected';
      badge.className = 'badge badge--ok';
    } else if (resolved.clientId) {
      badge.textContent = 'Configured';
      badge.className = 'badge badge--ok';
    } else {
      badge.textContent = 'Not Configured';
      badge.className = 'badge badge--warn';
    }

    if (resolved.warning) {
      note.textContent = resolved.warning;
      note.className = 'text-error small';
    } else if (resolved.source === 'settings' && resolved.clientId) {
      note.textContent = authState.connected && authState.email
        ? `Using Settings override · Connected as ${authState.email}`
        : 'Using Settings override Client ID (stored locally in IndexedDB).';
      note.className = 'muted small';
    } else if (resolved.source === 'env' && resolved.clientId) {
      note.textContent = authState.connected && authState.email
        ? `Using build-time VITE_GOOGLE_CLIENT_ID · Connected as ${authState.email}`
        : 'Using build-time VITE_GOOGLE_CLIENT_ID. Paste above only if you want to override it.';
      note.className = 'muted small';
    } else {
      note.textContent =
        'No Client ID configured yet. Paste a Google Web OAuth Client ID or set VITE_GOOGLE_CLIENT_ID in repository variables.';
      note.className = 'muted small';
    }

    disconnectBtn.hidden = !authState.connected;
  }

  private async saveGoogleClientIdSetting(rawValue: string): Promise<boolean> {
    const trimmed = rawValue.trim();
    if (trimmed.length > 0) {
      const check = validateGoogleClientId(trimmed);
      if (!check.valid) {
        this.showToast(check.warning ?? 'Invalid Google OAuth Client ID.', 'error');
        return false;
      }
    }

    const previous = this.settings.googleDriveClientId;
    this.settings = { ...this.settings, googleDriveClientId: trimmed };
    await this.persistSettings();

    if (previous !== trimmed && this.driveAuth.isConnected()) {
      await this.driveAuth.disconnect();
    }

    this.updateDriveSettingsUi();
    if (!byId('drive-modal').hidden) {
      this.renderDriveModalChrome();
    }
    this.showToast(
      trimmed ? 'Saved Google OAuth Client ID.' : 'Cleared Settings Google Client ID override.',
      'success',
    );
    return true;
  }

  // ==================== GOOGLE DRIVE IMPORT MODAL ====================

  private openDriveModal(): void {
    this.driveModalMode = 'drive';
    byId('drive-modal-title').textContent = 'Import from Google Drive';
    byId('drive-connection-subtitle').textContent =
      'Read-only access · Files stay strictly on this device';
    byId('drive-privacy-bar').hidden = false;
    byId('btn-drive-browse-more').hidden = false;
    this.setDriveError(null);
    this.drivePendingSaves = [];
    this.driveSummaryEntries = [];
    this.renderDriveSetupOrigins();
    this.renderDriveModalChrome();
    byId('drive-modal').hidden = false;

    if (this.driveAuth.isConnected()) {
      void this.loadDriveCurrentView();
    }
  }

  private closeDriveModal(): void {
    if (this.driveImportAbort) {
      this.driveImportAbort.abort();
      this.driveImportAbort = null;
    }
    byId('drive-modal').hidden = true;
  }

  private renderDriveSetupOrigins(): void {
    const container = byId('drive-setup-origins');
    container.innerHTML = '';
    const origins = getRecommendedAuthorizedOrigins(window.location.origin);
    for (const origin of origins) {
      const chip = document.createElement('span');
      chip.className = 'drive-origin-chip';
      chip.textContent = origin;
      container.appendChild(chip);
    }
  }

  private setDriveError(message: string | null): void {
    const box = byId('drive-error-box');
    if (!message) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.textContent = message;
    box.hidden = false;
  }

  private setDriveActivePanel(
    panel: 'setup' | 'disconnected' | 'browser' | 'progress' | 'save-review' | 'summary',
  ): void {
    byId('drive-setup-panel').hidden = panel !== 'setup';
    byId('drive-browser-panel').hidden = panel !== 'browser';
    byId('drive-progress-panel').hidden = panel !== 'progress';
    byId('drive-save-review-panel').hidden = panel !== 'save-review';
    byId('drive-summary-panel').hidden = panel !== 'summary';
    byId('drive-selection-footer').hidden = panel !== 'browser';
  }

  private renderDriveModalChrome(): void {
    const resolved = this.getResolvedGoogleClientId();
    const authState = this.driveAuth.getState();

    const statusPill = byId('drive-status-pill');
    const statusText = byId('drive-status-text');
    const connectBtn = byId<HTMLButtonElement>('btn-drive-connect');
    const switchBtn = byId<HTMLButtonElement>('btn-drive-switch-account');
    const disconnectBtn = byId<HTMLButtonElement>('btn-drive-disconnect');

    statusPill.classList.toggle('status-pill--connected', authState.connected);
    statusPill.classList.toggle('status-pill--muted', !authState.connected);

    if (authState.connected) {
      statusText.textContent = authState.email
        ? `Connected: ${authState.email}`
        : authState.displayName
          ? `Connected: ${authState.displayName}`
          : 'Connected (read-only)';
      connectBtn.hidden = true;
      switchBtn.hidden = false;
      disconnectBtn.hidden = false;
      this.setDriveActivePanel('browser');
      this.updateDriveSelectionFooter();
    } else if (!resolved.clientId) {
      statusText.textContent = 'Client ID not configured';
      connectBtn.hidden = true;
      switchBtn.hidden = true;
      disconnectBtn.hidden = true;
      if (resolved.warning) {
        this.setDriveError(resolved.warning);
      }
      byId<HTMLInputElement>('drive-setup-client-id-input').value =
        this.settings.googleDriveClientId;
      this.setDriveActivePanel('setup');
    } else {
      statusText.textContent = authState.email
        ? `Signed out (${authState.email})`
        : 'Not connected';
      connectBtn.hidden = false;
      connectBtn.disabled = false;
      switchBtn.hidden = true;
      disconnectBtn.hidden = true;
      this.setDriveActivePanel('disconnected');
    }

    this.updateDriveSettingsUi();
  }

  private async connectGoogleDrive(forceAccountChooser = false): Promise<void> {
    const resolved = this.getResolvedGoogleClientId();
    if (!resolved.clientId) {
      this.renderDriveModalChrome();
      return;
    }

    this.setDriveError(null);
    const connectBtn = byId<HTMLButtonElement>('btn-drive-connect');
    const switchBtn = byId<HTMLButtonElement>('btn-drive-switch-account');
    connectBtn.disabled = true;
    switchBtn.disabled = true;

    try {
      const token = await this.driveAuth.connect(resolved.clientId, {
        interactive: true,
        forceAccountChooser,
      });

      // Fetch non-sensitive user email/displayName using the same read-only Drive scope
      try {
        const profile = await fetchDriveAccountInfo({ accessToken: token });
        this.driveAuth.setAccountProfile(profile);
      } catch {
        // Non-fatal: browsing still works even if about endpoint fails
      }

      this.driveFolderStack = [{ id: 'root', name: 'My Drive' }];
      this.driveSearchQuery = '';
      byId<HTMLInputElement>('drive-search-input').value = '';
      byId('btn-drive-clear-search').hidden = true;
      this.driveSelectedItems.clear();
      this.renderDriveModalChrome();
      await this.loadDriveCurrentView();
      this.showToast('Connected to Google Drive (read-only).', 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setDriveError(msg);
      this.renderDriveModalChrome();
    } finally {
      connectBtn.disabled = false;
      switchBtn.disabled = false;
    }
  }

  private async disconnectGoogleDrive(): Promise<void> {
    await this.driveAuth.disconnect();
    this.driveItems = [];
    this.driveNextPageToken = null;
    this.driveSelectedItems.clear();
    this.drivePendingSaves = [];
    this.driveSummaryEntries = [];
    this.driveFolderStack = [{ id: 'root', name: 'My Drive' }];
    this.driveSearchQuery = '';
    this.setDriveError(null);
    this.renderDriveModalChrome();
    this.showToast('Disconnected from Google Drive.');
  }

  private async loadDriveCurrentView(append = false): Promise<void> {
    const token = this.driveAuth.getAccessToken();
    if (!token) {
      this.renderDriveModalChrome();
      this.setDriveError('Google Drive session expired. Tap Connect Google Drive to continue.');
      return;
    }
    if (this.driveLoading) return;

    this.driveLoading = true;
    this.setDriveError(null);
    byId('drive-loading').hidden = false;
    byId('drive-empty').hidden = true;
    if (!append) {
      this.driveItems = [];
      this.driveNextPageToken = null;
      byId('drive-file-list').innerHTML = '';
    }

    const currentFolder = this.driveFolderStack[this.driveFolderStack.length - 1] ?? {
      id: 'root',
      name: 'My Drive',
    };
    this.renderDriveBreadcrumbs();

    try {
      const result = await listDriveFiles({
        accessToken: token,
        folderId: currentFolder.id,
        searchQuery: this.driveSearchQuery,
        pageToken: append ? this.driveNextPageToken : null,
      });

      this.driveItems = append ? [...this.driveItems, ...result.items] : result.items;
      this.driveNextPageToken = result.nextPageToken;
      this.renderDriveFileList();
    } catch (err) {
      if (err instanceof DriveApiError && err.isAuthError) {
        this.driveAuth.invalidateToken();
        this.renderDriveModalChrome();
        this.setDriveError(
          'Google Drive authorization expired or was revoked. Tap Connect Google Drive to sign in again.',
        );
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.setDriveError(msg);
      }
    } finally {
      this.driveLoading = false;
      byId('drive-loading').hidden = true;
    }
  }

  private renderDriveBreadcrumbs(): void {
    const nav = byId('drive-breadcrumbs');
    nav.innerHTML = '';
    const backBtn = byId<HTMLButtonElement>('btn-drive-back');

    if (this.driveSearchQuery) {
      backBtn.disabled = false;
      const span = document.createElement('span');
      span.className = 'muted';
      span.textContent = `Search results for "${this.driveSearchQuery}"`;
      nav.appendChild(span);
      return;
    }

    backBtn.disabled = this.driveFolderStack.length <= 1;
    this.driveFolderStack.forEach((crumb, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'drive-crumb-sep';
        sep.textContent = '/';
        nav.appendChild(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'drive-crumb-btn';
      btn.textContent = crumb.name;
      const isCurrent = idx === this.driveFolderStack.length - 1;
      if (isCurrent) {
        btn.setAttribute('aria-current', 'location');
      } else {
        btn.addEventListener('click', () => {
          this.driveFolderStack = this.driveFolderStack.slice(0, idx + 1);
          void this.loadDriveCurrentView();
        });
      }
      nav.appendChild(btn);
    });
  }

  private renderDriveFileList(): void {
    const listEl = byId<HTMLUListElement>('drive-file-list');
    const emptyEl = byId('drive-empty');
    const loadMoreRow = byId('drive-load-more-row');
    listEl.innerHTML = '';

    if (this.driveItems.length === 0) {
      emptyEl.hidden = false;
      loadMoreRow.hidden = true;
      return;
    }

    emptyEl.hidden = true;
    loadMoreRow.hidden = !this.driveNextPageToken;

    for (const item of this.driveItems) {
      const li = document.createElement('li');
      const isSelected = this.driveSelectedItems.has(item.id);
      li.className = `drive-file-row ${isSelected ? 'is-selected' : ''}`;

      if (item.category === 'folder') {
        const tag = document.createElement('span');
        tag.className = 'drive-type-tag drive-type-tag--folder';
        tag.textContent = 'Folder';

        const meta = document.createElement('div');
        meta.className = 'drive-file-meta';
        const nameEl = document.createElement('span');
        nameEl.className = 'drive-file-name';
        nameEl.textContent = item.name;
        meta.appendChild(nameEl);

        li.appendChild(tag);
        li.appendChild(meta);
        li.addEventListener('click', () => {
          this.driveSearchQuery = '';
          byId<HTMLInputElement>('drive-search-input').value = '';
          byId('btn-drive-clear-search').hidden = true;
          this.driveFolderStack.push({ id: item.id, name: item.name });
          void this.loadDriveCurrentView();
        });
      } else if (isImportableDriveItem(item)) {
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'drive-file-check';
        checkbox.checked = isSelected;
        checkbox.setAttribute('aria-label', `Select ${item.name}`);

        const tag = document.createElement('span');
        if (item.category === 'rom-gba') {
          tag.className = 'drive-type-tag drive-type-tag--rom';
          tag.textContent = 'ROM';
        } else if (item.category === 'save-sav') {
          tag.className = 'drive-type-tag drive-type-tag--save';
          tag.textContent = 'SAV';
        } else {
          tag.className = 'drive-type-tag drive-type-tag--zip';
          tag.textContent = 'ZIP';
        }

        const meta = document.createElement('div');
        meta.className = 'drive-file-meta';
        const nameEl = document.createElement('span');
        nameEl.className = 'drive-file-name';
        nameEl.textContent = item.name;
        const subEl = document.createElement('span');
        subEl.className = 'drive-file-sub';
        const sizeLabel = item.size !== null ? formatBytes(item.size) : 'Unknown size';
        const dateLabel = item.modifiedTime
          ? ` · Modified ${formatShortTimestamp(Date.parse(item.modifiedTime))}`
          : '';
        subEl.textContent = `${sizeLabel}${dateLabel}`;
        meta.appendChild(nameEl);
        meta.appendChild(subEl);

        const toggleSelection = () => {
          if (this.driveSelectedItems.has(item.id)) {
            this.driveSelectedItems.delete(item.id);
          } else {
            this.driveSelectedItems.set(item.id, item);
          }
          const nowSelected = this.driveSelectedItems.has(item.id);
          checkbox.checked = nowSelected;
          li.classList.toggle('is-selected', nowSelected);
          this.updateDriveSelectionFooter();
        };

        checkbox.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleSelection();
        });
        li.addEventListener('click', () => {
          toggleSelection();
        });

        li.appendChild(checkbox);
        li.appendChild(tag);
        li.appendChild(meta);
      }

      listEl.appendChild(li);
    }

    this.updateDriveSelectionFooter();
  }

  private updateDriveSelectionFooter(): void {
    const count = this.driveSelectedItems.size;
    byId('drive-selection-count').textContent =
      count === 1 ? '1 file selected' : `${count} files selected`;
    byId<HTMLButtonElement>('btn-drive-clear-selection').disabled = count === 0;
    const importBtn = byId<HTMLButtonElement>('btn-drive-import-selected');
    importBtn.disabled = count === 0;
    importBtn.textContent = count > 0 ? `Import Selected (${count})` : 'Import Selected';
  }

  private updateDriveProgressUi(
    fileIndex: number,
    totalFiles: number,
    fileName: string,
    loadedBytes: number,
    totalBytes: number | null,
    percent: number | null,
  ): void {
    byId('drive-progress-title').textContent = `Importing ${fileIndex} of ${totalFiles}: ${fileName}`;
    const sizeText = totalBytes
      ? `${formatBytes(loadedBytes)} / ${formatBytes(totalBytes)}${percent !== null ? ` (${percent}%)` : ''}`
      : `${formatBytes(loadedBytes)} downloaded`;
    byId('drive-progress-detail').textContent = sizeText;
    const clampedPct = percent !== null ? Math.max(0, Math.min(100, percent)) : 30;
    byId('drive-progress-fill').style.width = `${clampedPct}%`;
    byId('drive-progress-track').setAttribute('aria-valuenow', String(clampedPct));
  }

  private async importSelectedDriveItems(): Promise<void> {
    if (!this.wasmReady) {
      this.setDriveError('WebAssembly module is still loading. Try again in a moment.');
      return;
    }
    const token = this.driveAuth.getAccessToken();
    if (!token) {
      this.renderDriveModalChrome();
      this.setDriveError('Google Drive session expired. Tap Connect Google Drive to continue.');
      return;
    }

    const selected = Array.from(this.driveSelectedItems.values());
    if (selected.length === 0) return;

    // Order ROMs/ZIPs before .sav files so any ROMs imported in this batch are available
    // when matching .sav files right afterward.
    const ordered = [...selected].sort((a, b) => {
      const rank = (cat: DriveFileItem['category']) =>
        cat === 'rom-gba' ? 0 : cat === 'archive-zip' ? 1 : 2;
      return rank(a.category) - rank(b.category);
    });

    this.setDriveError(null);
    this.driveSummaryEntries = [];
    this.drivePendingSaves = [];
    const abort = new AbortController();
    this.driveImportAbort = abort;
    this.setDriveActivePanel('progress');

    const downloadedSaves: Array<{
      driveFile: DriveFileItem;
      rawBytes: Uint8Array;
      parsed: ParsedSaveInput;
    }> = [];

    try {
      for (let i = 0; i < ordered.length; i++) {
        if (abort.signal.aborted) break;
        const item = ordered[i];
        this.updateDriveProgressUi(i + 1, ordered.length, item.name, 0, item.size, 0);

        let bytes: Uint8Array;
        try {
          bytes = await downloadDriveFile({
            accessToken: token,
            fileId: item.id,
            expectedSizeBytes: item.size,
            signal: abort.signal,
            onProgress: (p) => {
              this.updateDriveProgressUi(
                i + 1,
                ordered.length,
                item.name,
                p.loadedBytes,
                p.totalBytes,
                p.percent,
              );
            },
          });
        } catch (err) {
          if (abort.signal.aborted) {
            this.driveSummaryEntries.push({
              kind: 'error',
              message: `Import cancelled during "${item.name}".`,
            });
            break;
          }
          if (err instanceof DriveApiError && err.isAuthError) {
            this.driveAuth.invalidateToken();
            this.setDriveError('Google Drive session expired during download. Reconnect and retry.');
            this.renderDriveModalChrome();
            return;
          }
          this.driveSummaryEntries.push({
            kind: 'error',
            message: `Download failed for "${item.name}": ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }

        // Yield briefly to keep UI responsive between large 32 MB ROMs
        await new Promise((resolve) => setTimeout(resolve, 0));

        let treatAsSave = item.category === 'save-sav';
        if (item.category === 'archive-zip') {
          const zipKind = await inspectZipContentKind(bytes);
          if (zipKind === 'save-bundle') {
            treatAsSave = true;
          }
        }

        if (treatAsSave) {
          try {
            const parsed = await parseSaveFileOrBundle(item.name, bytes);
            downloadedSaves.push({ driveFile: item, rawBytes: bytes, parsed });
          } catch (err) {
            this.driveSummaryEntries.push({
              kind: 'error',
              message: `Could not read save "${item.name}": ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          continue;
        }

        // ROM import (.gba or zipped .gba) with SHA-256 / ROM ID deduplication
        const outcome = await importRomWithDeduplication({
          storage: this.storage,
          fileName: item.name,
          rawBytes: bytes,
          extractRom: (raw) => extract_rom(raw),
          parseRomHeader: (romBytes) => {
            const info = parse_rom_header(romBytes);
            try {
              return {
                gameTitle: info.get_game_title(),
                gameCode: info.get_game_code(),
              };
            } finally {
              info.free();
            }
          },
        });

        if (outcome.status === 'imported') {
          this.driveSummaryEntries.push({
            kind: 'ok',
            message: `Imported ROM "${outcome.title}" (${outcome.gameCode}) from ${item.name}`,
          });
        } else if (outcome.status === 'duplicate') {
          this.driveSummaryEntries.push({
            kind: 'duplicate',
            message: `Skipped duplicate ROM "${item.name}" — already in library as "${outcome.existingTitle}"`,
          });
        } else {
          this.driveSummaryEntries.push({
            kind: 'error',
            message: outcome.error ?? `Failed to import ROM "${item.name}"`,
          });
        }
      }
    } finally {
      this.driveImportAbort = null;
    }

    this.driveSelectedItems.clear();
    await this.refreshLibraryUi();

    if (downloadedSaves.length > 0) {
      this.driveAvailableRoms = await this.storage.listRoms();
      this.drivePendingSaves = downloadedSaves.map((entry) => {
        const match = matchSaveToLibraryRoms(
          {
            fileName: entry.parsed.saveFileName || entry.driveFile.name,
            bundleMeta: entry.parsed.meta,
          },
          this.driveAvailableRoms,
        );
        return {
          driveFile: entry.driveFile,
          rawBytes: entry.rawBytes,
          parsed: entry.parsed,
          match,
          selectedRomId: match.bestRomId ?? '',
          overwriteConfirmed: false,
        };
      });
      this.renderDriveSaveReviewPanel();
      this.setDriveActivePanel('save-review');
      return;
    }

    this.renderDriveSummaryPanel();
    this.setDriveActivePanel('summary');
  }

  private renderDriveSaveReviewPanel(): void {
    const container = byId('drive-save-review-list');
    container.innerHTML = '';

    const romById = new Map(this.driveAvailableRoms.map((r) => [r.id, r]));

    this.drivePendingSaves.forEach((pending) => {
      const card = document.createElement('div');
      card.className = 'drive-save-card';

      const header = document.createElement('div');
      header.className = 'drive-save-card-header';

      const title = document.createElement('strong');
      title.className = 'small';
      title.textContent = `${pending.driveFile.name} (${formatBytes(pending.parsed.saveBytes.byteLength)})`;

      const badge = document.createElement('span');
      if (pending.match.status === 'matched') {
        badge.className = 'badge badge--ok';
        badge.textContent = 'Matched';
      } else if (pending.match.status === 'ambiguous') {
        badge.className = 'badge badge--warn';
        badge.textContent = 'Ambiguous — pick game';
      } else {
        badge.className = 'badge badge--warn';
        badge.textContent = 'Unmatched — pick game';
      }

      header.appendChild(title);
      header.appendChild(badge);
      card.appendChild(header);

      const reason = document.createElement('div');
      reason.className = 'muted small';
      const shotNote = pending.parsed.screenshotPng ? ' · includes save screenshot' : '';
      reason.textContent = `${pending.match.reason}${shotNote}`;
      card.appendChild(reason);

      const select = document.createElement('select');
      select.className = 'drive-save-select';
      select.setAttribute('aria-label', `Target game for ${pending.driveFile.name}`);

      const skipOpt = document.createElement('option');
      skipOpt.value = '';
      skipOpt.textContent =
        this.driveAvailableRoms.length === 0
          ? '-- No ROMs in library (skip) --'
          : '-- Select target game (or skip) --';
      select.appendChild(skipOpt);

      // Put top match candidates first, then remaining ROMs
      const prioritizedIds = new Set(pending.match.candidates.map((c) => c.rom.id));
      const orderedRoms = [
        ...pending.match.candidates.map((c) => c.rom),
        ...this.driveAvailableRoms.filter((r) => !prioritizedIds.has(r.id)),
      ];

      for (const rom of orderedRoms) {
        const opt = document.createElement('option');
        opt.value = rom.id;
        opt.textContent = `${rom.title} [${rom.gameCode}]${rom.hasSave ? ' (has existing save)' : ''}`;
        select.appendChild(opt);
      }
      select.value = pending.selectedRomId;

      const overwriteContainer = document.createElement('div');
      const renderOverwriteWarning = () => {
        overwriteContainer.innerHTML = '';
        const chosenRom = romById.get(pending.selectedRomId);
        if (!chosenRom || !chosenRom.hasSave) return;

        const box = document.createElement('div');
        box.className = 'drive-overwrite-box';

        const warnText = document.createElement('div');
        const tsText = chosenRom.saveUpdatedAt
          ? formatShortTimestamp(chosenRom.saveUpdatedAt)
          : 'unknown time';
        warnText.textContent = `Warning: "${chosenRom.title}" already has a save (updated ${tsText}). An automatic backup will be stored locally before overwriting.`;
        box.appendChild(warnText);

        const actionsRow = document.createElement('div');
        actionsRow.className = 'row-actions';
        const downloadExistingBtn = document.createElement('button');
        downloadExistingBtn.type = 'button';
        downloadExistingBtn.className = 'btn btn--secondary btn--sm';
        downloadExistingBtn.textContent = 'Download Existing .sav';
        downloadExistingBtn.addEventListener('click', () => {
          void this.exportRomSaveFromLibrary(chosenRom);
        });
        actionsRow.appendChild(downloadExistingBtn);
        box.appendChild(actionsRow);

        const confirmLabel = document.createElement('label');
        confirmLabel.className = 'drive-overwrite-confirm-label';
        const confirmCheck = document.createElement('input');
        confirmCheck.type = 'checkbox';
        confirmCheck.checked = pending.overwriteConfirmed;
        confirmCheck.addEventListener('change', () => {
          pending.overwriteConfirmed = confirmCheck.checked;
        });
        const labelSpan = document.createElement('span');
        labelSpan.textContent = `Confirm overwriting existing save for "${chosenRom.title}"`;
        confirmLabel.appendChild(confirmCheck);
        confirmLabel.appendChild(labelSpan);
        box.appendChild(confirmLabel);

        overwriteContainer.appendChild(box);
      };

      select.addEventListener('change', () => {
        pending.selectedRomId = select.value;
        pending.overwriteConfirmed = false;
        renderOverwriteWarning();
      });

      card.appendChild(select);
      renderOverwriteWarning();
      card.appendChild(overwriteContainer);
      container.appendChild(card);
    });
  }

  private async confirmDriveSaveImports(): Promise<void> {
    const romById = new Map(this.driveAvailableRoms.map((r) => [r.id, r]));

    // Require explicit confirmation checkbox for any selected target that already has a save
    for (const pending of this.drivePendingSaves) {
      if (!pending.selectedRomId) continue;
      const rom = romById.get(pending.selectedRomId);
      if (rom?.hasSave && !pending.overwriteConfirmed) {
        this.setDriveError(
          `Please tick "Confirm overwriting existing save for ${rom.title}" (or unselect it) before importing.`,
        );
        return;
      }
    }

    this.setDriveError(null);

    for (const pending of this.drivePendingSaves) {
      if (!pending.selectedRomId) {
        this.driveSummaryEntries.push({
          kind: 'duplicate',
          message: `Skipped save "${pending.driveFile.name}" (no target game selected).`,
        });
        continue;
      }

      const targetRomId = pending.selectedRomId;
      const res = await importSaveForLibraryRom({
        storage: this.storage,
        romId: targetRomId,
        fileName: pending.driveFile.name,
        saveBytes: pending.rawBytes,
        validateAndNormalizeBackup: (romBytes, saveBytes) =>
          validate_and_normalize_backup(romBytes, saveBytes),
        // Confirmation was already checked explicitly in the review panel above
        confirmOverwrite: () => pending.overwriteConfirmed,
      });

      if (res.ok) {
        const notes: string[] = [];
        if (res.restoredScreenshot) notes.push('screenshot restored');
        if (res.backupCreated) notes.push('previous save backed up');
        const suffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';
        this.driveSummaryEntries.push({
          kind: 'ok',
          message: `Imported save "${pending.driveFile.name}" into "${res.romTitle}"${suffix}`,
          restoreRomId: res.backupCreated ? targetRomId : undefined,
          restoreRomTitle: res.backupCreated ? res.romTitle : undefined,
        });
      } else {
        this.driveSummaryEntries.push({
          kind: 'error',
          message: res.error,
        });
      }
    }

    this.drivePendingSaves = [];
    await this.refreshLibraryUi();
    this.renderDriveSummaryPanel();
    this.setDriveActivePanel('summary');
  }

  private renderDriveSummaryPanel(): void {
    const listEl = byId<HTMLUListElement>('drive-summary-list');
    listEl.innerHTML = '';

    if (this.driveSummaryEntries.length === 0) {
      const li = document.createElement('li');
      li.className = 'drive-summary-item';
      li.textContent = 'No files were imported.';
      listEl.appendChild(li);
      return;
    }

    for (const entry of this.driveSummaryEntries) {
      const li = document.createElement('li');
      li.className = `drive-summary-item drive-summary-item--${entry.kind}`;

      const msg = document.createElement('span');
      msg.textContent = entry.message;
      li.appendChild(msg);

      if (entry.restoreRomId && entry.restoreRomTitle) {
        const romId = entry.restoreRomId;
        const romTitle = entry.restoreRomTitle;
        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'btn btn--ghost btn--sm';
        undoBtn.textContent = 'Undo / Restore Prev .sav';
        undoBtn.addEventListener('click', async () => {
          const restored = await restorePreOverwriteSaveBackup(this.storage, romId);
          if (!restored.ok) {
            this.showToast(restored.error, 'error');
            return;
          }
          undoBtn.disabled = true;
          undoBtn.textContent = 'Restored';
          await this.refreshLibraryUi();
          this.showToast(`Restored previous .sav for ${romTitle}.`, 'success');
        });
        li.appendChild(undoBtn);
      }

      listEl.appendChild(li);
    }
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

    // Dedicated Hold-to-Rewind gamepad mapping row (non-conflicting with GBA keys)
    const rewRow = document.createElement('div');
    rewRow.className = 'mapping-row';

    const rewLeft = document.createElement('div');
    const rewName = document.createElement('div');
    rewName.className = 'mapping-key';
    rewName.textContent = 'Rewind (Hold)';

    const rewBind = document.createElement('div');
    rewBind.className = 'mapping-binding';
    const rewButtons = this.settings.gamepad.rewindButtons;
    rewBind.textContent =
      rewButtons.length > 0
        ? rewButtons.map((b) => formatGamepadButton(b)).join(' / ')
        : 'Unbound';

    rewLeft.appendChild(rewName);
    rewLeft.appendChild(rewBind);

    const rewActions = document.createElement('div');
    rewActions.className = 'row-actions';

    const rewBtn = document.createElement('button');
    rewBtn.type = 'button';
    const isListeningRew = this.remappingKey === 'Rewind';
    rewBtn.className = `btn btn--secondary btn--sm ${isListeningRew ? 'mapping-btn--listening' : ''}`;
    rewBtn.textContent = isListeningRew ? 'Press Button…' : 'Remap';
    rewBtn.addEventListener('click', () => {
      if (this.remappingKey === 'Rewind') {
        this.remappingKey = null;
        this.gamepad.cancelButtonCapture();
        this.renderGamepadMappings();
        return;
      }
      this.remappingKey = 'Rewind';
      this.renderGamepadMappings();
      this.gamepad.startButtonCapture((buttonIndex) => {
        this.remappingKey = null;
        this.settings = {
          ...this.settings,
          gamepad: remapGamepadRewindButton(this.settings.gamepad, buttonIndex),
        };
        this.applySettingsToRuntime();
        void this.persistSettings();
        this.gamepad.pulseHaptics();
        this.renderGamepadMappings();
        this.showToast(`Mapped Rewind -> ${formatGamepadButton(buttonIndex)}`, 'success');
      });
    });

    const rewClearBtn = document.createElement('button');
    rewClearBtn.type = 'button';
    rewClearBtn.className = 'btn btn--ghost btn--sm';
    rewClearBtn.textContent = 'Clear';
    rewClearBtn.disabled = rewButtons.length === 0;
    rewClearBtn.addEventListener('click', () => {
      this.settings = {
        ...this.settings,
        gamepad: remapGamepadRewindButton(this.settings.gamepad, null),
      };
      this.applySettingsToRuntime();
      void this.persistSettings();
      this.renderGamepadMappings();
      this.showToast('Cleared gamepad Rewind button.');
    });

    rewActions.appendChild(rewBtn);
    rewActions.appendChild(rewClearBtn);
    rewRow.appendChild(rewLeft);
    rewRow.appendChild(rewActions);
    container.appendChild(rewRow);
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

    // Google Drive import button on Library screen
    byId('btn-open-drive-import').addEventListener('click', () => {
      this.openDriveModal();
    });

    // Google Drive modal controls
    byId('btn-close-drive-modal').addEventListener('click', () => this.closeDriveModal());
    byId('btn-drive-done').addEventListener('click', () => this.closeDriveModal());
    byId('drive-modal').addEventListener('click', (e) => {
      if (e.target === e.currentTarget && !this.driveImportAbort) {
        this.closeDriveModal();
      }
    });

    byId('btn-drive-connect').addEventListener('click', () => {
      void this.connectGoogleDrive(false);
    });
    byId('btn-drive-switch-account').addEventListener('click', () => {
      void this.connectGoogleDrive(true);
    });
    byId('btn-drive-disconnect').addEventListener('click', () => {
      void this.disconnectGoogleDrive();
    });
    byId('btn-drive-setup-save').addEventListener('click', () => {
      const input = byId<HTMLInputElement>('drive-setup-client-id-input');
      void this.saveGoogleClientIdSetting(input.value);
    });

    byId<HTMLFormElement>('drive-search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const q = byId<HTMLInputElement>('drive-search-input').value.trim();
      this.driveSearchQuery = q;
      byId('btn-drive-clear-search').hidden = q.length === 0;
      void this.loadDriveCurrentView();
    });
    byId('btn-drive-clear-search').addEventListener('click', () => {
      this.driveSearchQuery = '';
      byId<HTMLInputElement>('drive-search-input').value = '';
      byId('btn-drive-clear-search').hidden = true;
      void this.loadDriveCurrentView();
    });
    byId('btn-drive-back').addEventListener('click', () => {
      if (this.driveSearchQuery) {
        this.driveSearchQuery = '';
        byId<HTMLInputElement>('drive-search-input').value = '';
        byId('btn-drive-clear-search').hidden = true;
        void this.loadDriveCurrentView();
        return;
      }
      if (this.driveFolderStack.length > 1) {
        this.driveFolderStack.pop();
        void this.loadDriveCurrentView();
      }
    });
    byId('btn-drive-refresh').addEventListener('click', () => {
      void this.loadDriveCurrentView();
    });
    byId('btn-drive-load-more').addEventListener('click', () => {
      void this.loadDriveCurrentView(true);
    });
    byId('btn-drive-clear-selection').addEventListener('click', () => {
      this.driveSelectedItems.clear();
      this.renderDriveFileList();
    });
    byId('btn-drive-import-selected').addEventListener('click', () => {
      void this.importSelectedDriveItems();
    });
    byId('btn-drive-cancel-import').addEventListener('click', () => {
      this.driveImportAbort?.abort();
    });
    byId('btn-drive-confirm-saves').addEventListener('click', () => {
      void this.confirmDriveSaveImports();
    });
    byId('btn-drive-skip-saves').addEventListener('click', () => {
      for (const pending of this.drivePendingSaves) {
        this.driveSummaryEntries.push({
          kind: 'duplicate',
          message: `Skipped save "${pending.driveFile.name}".`,
        });
      }
      this.drivePendingSaves = [];
      this.renderDriveSummaryPanel();
      this.setDriveActivePanel('summary');
    });
    byId('btn-drive-browse-more').addEventListener('click', () => {
      if (this.driveModalMode !== 'drive') {
        this.closeDriveModal();
        return;
      }
      this.setDriveError(null);
      this.renderDriveModalChrome();
      if (this.driveAuth.isConnected()) {
        void this.loadDriveCurrentView();
      }
    });

    // Settings Google Drive OAuth Client ID controls
    byId('btn-save-google-client-id').addEventListener('click', () => {
      const input = byId<HTMLInputElement>('setting-google-client-id');
      void this.saveGoogleClientIdSetting(input.value);
    });
    byId('btn-clear-google-client-id').addEventListener('click', () => {
      void this.saveGoogleClientIdSetting('');
    });
    byId('btn-settings-drive-disconnect').addEventListener('click', () => {
      void this.disconnectGoogleDrive();
    });

    // Local save overwrite confirmation modal
    byId('btn-save-overwrite-download').addEventListener('click', () => {
      const ctx = this.pendingOverwriteContext;
      if (!ctx) return;
      const safeName = buildSaveFileName(ctx.romTitle, 'backup');
      triggerBinaryDownload(ctx.existingSaveBytes, safeName);
      this.showToast(`Downloaded backup ${safeName}`, 'success');
    });
    byId('btn-save-overwrite-cancel').addEventListener('click', () => {
      this.finishLocalSaveOverwriteModal(false);
    });
    byId('btn-save-overwrite-confirm').addEventListener('click', () => {
      this.finishLocalSaveOverwriteModal(true);
    });
    byId('save-overwrite-modal').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        this.finishLocalSaveOverwriteModal(false);
      }
    });

    // ROM input (multi-select; also accepts .sav / save-bundle .zip via native iOS Files / Drive / iCloud)
    const romInput = byId<HTMLInputElement>('rom-file-input');
    romInput.addEventListener('change', () => {
      if (romInput.files) {
        void this.handleRomFilesSelected(romInput.files, 'rom-or-save');
      }
      romInput.value = '';
    });

    // Batch Save Import input (multi-select .sav / save-bundle .zip via native iOS Files / Drive / iCloud)
    const batchSavInput = byId<HTMLInputElement>('library-batch-import-sav-input');
    batchSavInput.addEventListener('change', () => {
      if (batchSavInput.files) {
        void this.handleRomFilesSelected(batchSavInput.files, 'save-only');
      }
      batchSavInput.value = '';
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

    // HUD Hold-to-Rewind button (mouse/touch/fullscreen overlay)
    const hudRewindBtn = byId<HTMLButtonElement>('btn-hud-rewind');
    hudRewindBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      void this.audio.unlockFromUserGesture();
      if (this.fullscreen.getState().active) {
        this.fullscreen.setOverlayPinned(true);
        this.fullscreen.resetOverlayTimer();
      }
      this.hudRewindPointerId = e.pointerId;
      try {
        hudRewindBtn.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore
      }
      this.setRewindSource('hudButton', true);
    });
    const endHudRewind = (pointerId?: number) => {
      if (pointerId !== undefined && this.hudRewindPointerId !== null && pointerId !== this.hudRewindPointerId) {
        return;
      }
      if (this.rewindSources.hudButton) {
        this.hudRewindPointerId = null;
        this.setRewindSource('hudButton', false);
        hudRewindBtn.blur();
        if (this.fullscreen.getState().active && byId('settings-modal').hidden) {
          this.fullscreen.setOverlayPinned(false);
          this.fullscreen.resetOverlayTimer();
        }
      }
    };
    hudRewindBtn.addEventListener('lostpointercapture', (e) => endHudRewind(e.pointerId));
    window.addEventListener('pointerup', (e) => endHudRewind(e.pointerId));
    window.addEventListener('pointercancel', (e) => endHudRewind(e.pointerId));

    // Compact Scrub Bar (drag-to-seek across full rolling buffer window)
    const scrubber = byId<HTMLInputElement>('rewind-scrubber');
    scrubber.addEventListener('pointerdown', () => {
      void this.audio.unlockFromUserGesture();
      if (this.fullscreen.getState().active) {
        this.fullscreen.setOverlayPinned(true);
        this.fullscreen.resetOverlayTimer();
      }
    });
    scrubber.addEventListener('input', () => {
      if (
        !this.settings.rewindEnabled ||
        !this.emulator ||
        !this.rewind ||
        !byId('settings-modal').hidden
      ) {
        return;
      }
      if (this.fullscreen.getState().active) {
        this.fullscreen.setOverlayPinned(true);
        this.fullscreen.resetOverlayTimer();
      }
      const wasActive = this.rewind.isActive();
      const targetFrame = Number(scrubber.value);
      this.rewindSources.scrub = true;
      const started = this.rewind.scrubToFrame(targetFrame, this.paused);
      if (!started) {
        this.rewindSources.scrub = false;
        return;
      }
      if (!wasActive) {
        this.onRewindEntered();
      }
      this.updateRewindUi();
    });
    scrubber.addEventListener('change', () => {
      this.finishScrubBarDrag();
    });
    scrubber.addEventListener('pointerup', () => {
      this.finishScrubBarDrag();
    });
    scrubber.addEventListener('pointercancel', () => {
      this.finishScrubBarDrag();
    });
    scrubber.addEventListener('blur', () => {
      this.finishScrubBarDrag();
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

    // Escape closes active modals or exits fullscreen (and native fullscreenchange syncs state)
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!byId('save-overwrite-modal').hidden) {
        e.preventDefault();
        this.finishLocalSaveOverwriteModal(false);
        return;
      }
      if (!byId('drive-modal').hidden) {
        if (!this.driveImportAbort) {
          e.preventDefault();
          this.closeDriveModal();
        }
        return;
      }
      if (byId('settings-modal').hidden) {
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

    byId('btn-export-save-bundle').addEventListener('click', () => {
      void this.exportCurrentSaveBundle();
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
      this.abortRewind();
      this.flushDirtyBackupSync();
      this.releaseAllInputs();
      this.emulator.soft_reset();
      if (this.settings.skipBios) {
        this.emulator.skip_bios();
      }
      this.replayBuffer.reset();
      this.audio.clearBuffer();
      this.updateRewindUi();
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

    byId<HTMLInputElement>('setting-rewind-enabled').addEventListener('change', (e) => {
      this.settings.rewindEnabled = (e.target as HTMLInputElement).checked;
      byId<HTMLSelectElement>('setting-rewind-speed').disabled = !this.settings.rewindEnabled;
      this.applySettingsToRuntime();
      this.updateDebugReplayStatusText();
      void this.persistSettings();
    });

    byId<HTMLSelectElement>('setting-rewind-speed').addEventListener('change', (e) => {
      this.settings.rewindSpeed = Number((e.target as HTMLSelectElement).value);
      this.applySettingsToRuntime();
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
          rewindButtons: this.settings.gamepad.rewindButtons.filter(
            (b) => !finalSelect.includes(b),
          ),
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
        if (this.rewind?.isActive()) {
          this.commitRewind();
        }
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
      if (this.rewind?.isActive()) {
        this.commitRewind();
      }
      this.flushDirtyBackupSync();
      this.releaseAllInputs();
      void this.audio.suspend();
    });

    window.addEventListener('blur', () => {
      if (this.rewind?.isActive()) {
        this.commitRewind();
      }
      this.releaseAllInputs();
    });

    window.addEventListener('orientationchange', () => {
      this.clearPointerRewindSources();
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
