import './styles.css';

import initWasm, {
  ColorProfile,
  Emulator,
  extract_rom,
  init as initWasmLogging,
  parse_rom_header,
  validate_and_normalize_backup,
} from '../../pkg/rustboyadvance_wasm.js';
import wasmUrl from '../../pkg/rustboyadvance_wasm_bg.wasm?url';

import { AudioEngine } from './audioEngine';
import { type DisplayColorProfile, normalizeDisplayColorProfile } from './colorProfile';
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
  matchSaveToLibraryRoms,
  type SaveMatchResult,
} from './libraryImportHelpers';
import {
  buildLibrarySearchFields,
  filterAndRankLibraryItems,
} from './librarySearch';
import {
  BiosCardController,
  type BiosUiState,
  buildLibraryOverflowItems,
  computeOverflowMenuPosition,
  formatGamepadPillLabel,
  type LibraryCardDisplay,
  type LibraryOverflowActionId,
  LibraryOverflowMenuController,
  resolveLibraryCardDisplay,
} from './libraryUi';
import {
  type EmulationStepTarget,
  FastForwardController,
  type FastForwardStatus,
  parseFastForwardSpeedSelectValue,
  stepEmulationTick,
} from './fastForwardController';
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
  remapGamepadFastForwardButton,
  remapGamepadRewindButton,
} from './gamepad';
import {
  ALL_GBA_KEYS,
  type GbaKeyName,
  sanitizeDpadMask,
} from './gbaKeys';
import { CoverArtFetcher } from './gameCoverFetcher';
import { lookupGameByCode } from './gameDb';
import {
  GameMetadataController,
  type GameMetadataViewState,
} from './gameMetadataController';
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
  RewindVisualEffectController,
  type RewindVisualResetReason,
} from './rewindVisualEffect';
import {
  type BackgroundSuspendReason,
  type ForegroundResumeReason,
  RuntimeLifecycleController,
} from './runtimeLifecycle';
import {
  buildSaveFileName,
  formatBytes,
  sha256Hex,
  validateBiosBytes,
} from './romUtils';
import {
  buildSaveBundleFileName,
  buildSaveBundleZip,
  type ParsedSaveInput,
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
const WASM_COLOR_PROFILES: Record<DisplayColorProfile, ColorProfile> = {
  raw: ColorProfile.Raw,
  'agb-001': ColorProfile.Agb001,
  'ags-101': ColorProfile.Ags101,
};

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

interface PendingBatchSave {
  fileName: string;
  rawBytes: Uint8Array;
  parsed: ParsedSaveInput;
  match: SaveMatchResult;
  selectedRomId: string;
  overwriteConfirmed: boolean;
}

interface BatchImportSummaryEntry {
  kind: 'ok' | 'duplicate' | 'error';
  message: string;
  restoreRomId?: string;
  restoreRomTitle?: string;
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  try {
    const buf = await file.arrayBuffer();
    return new Uint8Array(buf);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Browser could not read "${file.name}" (${detail}). If selected from Google Drive or iCloud Drive on iOS, download it locally in the Files app first and try again.`,
    );
  }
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
  private rewindVisualEffect: RewindVisualEffectController;
  private rgb565Renderer: Rgb565CanvasRenderer | null = null;
  private saveSync: SaveRollbackCoordinator;
  private fullscreen: FullscreenController;
  private gamepadCombo = new GamepadFullscreenComboDetector();
  private videoRecorder: CanvasVideoRecorder;
  private lifecycle: RuntimeLifecycleController;
  private swUpdater: ServiceWorkerUpdater | null = null;
  private checkingUpdate = false;
  private libraryThumbUrls: string[] = [];
  private allLibraryRoms: RomMetadata[] = [];
  private librarySearchQuery = '';
  private biosCard = new BiosCardController();
  private overflowMenu = new LibraryOverflowMenuController();
  private overflowMenuAnchorBtn: HTMLButtonElement | null = null;
  private coverArtFetcher = new CoverArtFetcher();
  private gameMetadataController: GameMetadataController;

  // Batch save import modal state (multi-file .sav / save-bundle .zip matching & overwrite confirmation)
  private pendingBatchSaves: PendingBatchSave[] = [];
  private batchSummaryEntries: BatchImportSummaryEntry[] = [];
  private batchAvailableRoms: RomMetadata[] = [];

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

  private layoutRafId: number | null = null;
  private paused = false;
  private pausedBeforeModal = false;
  private fastForward: FastForwardController;
  private stepTarget: EmulationStepTarget | null = null;
  private lastAutoSaveCheck = 0;
  private lastScrubUiUpdateMs = 0;
  private lastSaveTime: number | null = null;
  private saveErrorMessage: string | null = null;
  private remappingKey: GbaKeyName | 'Rewind' | 'FastForward' | null = null;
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
    this.gameMetadataController = this.createGameMetadataController(this.storage);
    this.canvas = byId<HTMLCanvasElement>('gba-screen');
    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Could not acquire 2D canvas context');
    this.ctx = ctx;

    this.rewindVisualEffect = new RewindVisualEffectController(
      {
        bezel: byId('screen-bezel'),
        canvas: this.canvas,
        overlay: byId('rewind-effect-overlay'),
      },
      {
        rewindEnabled: this.settings.rewindEnabled,
        effectEnabled: this.settings.rewindVisualEffect,
      },
    );

    this.debugLog.installConsoleCapture();
    this.installGlobalCrashHandlers();

    this.videoRecorder = new CanvasVideoRecorder(this.canvas);

    this.audio.onRawStateTransition((prev, next) => {
      this.debugLog.logLifecycle(`audio_state: ${prev} -> ${next}`);
    });

    this.lifecycle = new RuntimeLifecycleController({
      doc: document,
      win: window,
      callbacks: {
        onEmulationTick: (timestamp) => this.runEmulationFrame(timestamp),
        onGamepadPollTick: () => this.runPausedGamepadPollTick(),
        onGamepadPollOnce: () => {
          this.gamepad.poll();
        },
        onBackgroundSuspend: (reason) => this.handleBackgroundSuspend(reason),
        onForegroundResume: (reason, resumedToRunning) =>
          this.handleForegroundResume(reason, resumedToRunning),
        onRunStateChange: () => {
          this.syncAudioUnlockBanner();
        },
        isRewinding: () => Boolean(this.rewind?.isActive()),
        isGamepadConnected: () => this.gamepad.getStatus().connected,
        isGamepadCapturing: () => this.gamepad.isCapturing(),
        getAudioStateLabel: () => this.audio.getRawContextState(),
        logLifecycle: (message) => this.debugLog.logLifecycle(message),
      },
    });

    this.fastForward = new FastForwardController({
      speed: this.settings.fastForwardSpeed,
      onStatusChange: (status, prevActive) => {
        this.onFastForwardStatusChange(status, prevActive);
      },
    });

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
          this.fastForward.setSource('gamepad', false);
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
      onFastForwardChange: (held) => {
        this.fastForward.setSource('touch', held);
      },
    });

    this.keyboardControls = new KeyboardControls(window, {
      isActive: () =>
        this.emulator !== null &&
        byId('settings-modal').hidden &&
        byId('batch-save-modal').hidden &&
        byId('save-overwrite-modal').hidden &&
        byId('game-metadata-modal').hidden,
      onUserGesture: () => {
        void this.audio.unlockFromUserGesture();
      },
      onTogglePause: () => {
        if (this.rewind?.isActive()) return;
        this.setPaused(!this.paused);
      },
      onToggleFastForward: () => {
        if (this.rewind?.isActive()) return;
        this.fastForward.toggleSource('keyboardToggle');
      },
      onFastForwardHoldChange: (held) => {
        this.fastForward.setSource('keyboardHold', held);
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
      this.gameMetadataController.dispose();
      this.gameMetadataController = this.createGameMetadataController(this.storage);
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

    // Event-driven lifecycle & gamepad management (0 Hz when idle or backgrounded).
    this.bindGamepadStatusListener();
    this.lifecycle.attach();
    if (document.visibilityState === 'visible') {
      this.gamepad.poll();
    }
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

  private bindGamepadStatusListener(): void {
    this.gamepad.onStatusChange((status) => {
      if (!status.connected) {
        // Exit gamepad-driven rewind & fast-forward cleanly and ensure zero stuck inputs on disconnect.
        this.setRewindSource('gamepad', false);
        this.fastForward.setSource('gamepad', false);
        this.releaseAllInputs();
        if (!this.rewind?.isActive()) {
          this.rewindVisualEffect.reset('gamepad-disconnect');
        }
      }
      this.updateGamepadPills(status.connected, status.primaryName);
      this.updateTouchControlsVisibility();
      this.updateSettingsGamepadStatus();
      this.updateFullscreenConditions();
      this.lifecycle.notifyGamepadStateChange();
      this.debugLog.logLifecycle(
        status.connected
          ? `Gamepad connected: ${status.primaryName ?? 'Controller'}`
          : 'Gamepad disconnected',
      );
    });
  }

  private runPausedGamepadPollTick(): void {
    if (this.gamepad.isCapturing()) {
      this.gamepad.poll();
      return;
    }
    if (!this.emulator || !this.paused) return;

    this.gamepad.poll();
    const modalHidden =
      byId('settings-modal').hidden &&
      byId('batch-save-modal').hidden &&
      byId('save-overwrite-modal').hidden &&
      byId('game-metadata-modal').hidden;
    if (!modalHidden) return;

    if (this.gamepadCombo.poll(this.gamepad.getConnectedPads(), this.settings.gamepad)) {
      if (this.fullscreen.getState().active) {
        void this.fullscreen.exit('user');
      } else if (this.fullscreen.getState().eligible) {
        void this.fullscreen.enter();
      }
    }

    const padRewindHeld = this.settings.rewindEnabled && this.gamepad.isRewindHeld();
    if (padRewindHeld) {
      this.setRewindSource('gamepad', true);
    }
  }

  private clearToastTimer(): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
  }

  private cancelLayoutRaf(): void {
    if (this.layoutRafId !== null) {
      cancelAnimationFrame(this.layoutRafId);
      this.layoutRafId = null;
    }
  }

  private syncAudioUnlockBanner(): void {
    const unlockBtn = byId('btn-audio-unlock');
    const audioState = this.audio.getState();
    const needsUnlock = audioState === 'suspended' || audioState === 'interrupted';
    const isActivelyRunning = this.lifecycle.getRunState() === 'running';
    unlockBtn.hidden = !(isActivelyRunning && needsUnlock);
  }

  private handleBackgroundSuspend(reason: BackgroundSuspendReason): void {
    const visualReason: RewindVisualResetReason =
      reason === 'visibilitychange:hidden' ? 'visibility-hidden' : reason;

    this.cancelLayoutRaf();
    this.clearToastTimer();
    this.fullscreen.cancelAutoHideTimer();

    if (this.gamepad.isCapturing()) {
      this.gamepad.cancelButtonCapture();
      if (this.remappingKey !== null) {
        this.remappingKey = null;
        this.renderGamepadMappings();
      }
    }

    if (this.rewind?.isActive()) {
      this.commitRewind();
    }
    this.rewindVisualEffect.reset(visualReason);
    this.fastForward.clearAll();
    this.releaseAllInputs();
    this.flushDirtyBackupSync();

    if (this.videoRecorder.isRecording()) {
      this.debugLog.logLifecycle(`Stopping active video recording on background suspend (${reason})`);
      void this.videoRecorder.stopAndCollect().then(() => {
        this.updateVideoRecorderUi();
      });
      this.updateVideoRecorderUi();
    }

    void this.audio.suspend();
    this.syncAudioUnlockBanner();
  }

  private handleForegroundResume(
    _reason: ForegroundResumeReason,
    resumedToRunning: boolean,
  ): void {
    this.pacer.reset();
    this.lastAutoSaveCheck = performance.now();

    if (resumedToRunning && this.emulator && !this.paused) {
      void this.audio.resume().then(() => {
        this.syncAudioUnlockBanner();
      });
    }

    const fsState = this.fullscreen.getState();
    if (fsState.active && fsState.overlayVisible && byId('settings-modal').hidden) {
      this.fullscreen.resetOverlayTimer();
    }

    this.syncAudioUnlockBanner();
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
    this.fastForward.clearHoldSources();
    if (this.emulator) {
      this.emulator.set_pressed_keys(0);
    }
  }

  private applyColorProfile(emu: Emulator): void {
    emu.set_color_profile(WASM_COLOR_PROFILES[this.settings.displayColorProfile]);
    this.rgb565Renderer = new Rgb565CanvasRenderer(emu.get_color_lut());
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
        renderRgb565: (pixels) => this.rgb565Renderer?.render(pixels, this.ctx),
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
    this.fastForward.setContext({ rewinding: true });
    this.rewindVisualEffect.sync({
      rewindEnabled: this.settings.rewindEnabled,
      effectEnabled: this.settings.rewindVisualEffect,
      rewinding: true,
    });
    if (this.emulator) {
      this.emulator.set_pressed_keys(0);
      this.emulator.discard_audio_samples();
    }
    if (this.paused) {
      // Temporarily hide pause overlay so the player sees the rewound frames clearly.
      byId('pause-overlay').hidden = true;
    }
    this.lifecycle.notifyRewindActiveChange();
  }

  private commitRewind(): void {
    if (!this.rewind || !this.rewind.isActive()) {
      this.resetRewindSources();
      this.rewindVisualEffect.reset('commit');
      this.fastForward.setContext({ rewinding: false });
      this.audio.setRewindMuted(false);
      this.updateRewindUi();
      return;
    }

    const result = this.rewind.commitAndExit();
    this.resetRewindSources();
    this.rewindVisualEffect.reset('commit');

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

    // Update FF context BEFORE releasing rewind mute so if LT/F is still held,
    // AudioEngine transitions seamlessly without an audible unmute/remute blip.
    this.fastForward.setContext({ rewinding: false });
    this.audio.setRewindMuted(false);
    this.pacer.reset();

    if (result?.wasPausedBeforeRewind && this.paused) {
      byId('pause-overlay').hidden = false;
    }

    this.updateRewindUi();
    this.updateDebugReplayStatusText();
    this.lifecycle.notifyRewindActiveChange();
  }

  private abortRewind(): void {
    this.rewind?.abort();
    this.resetRewindSources();
    this.rewindVisualEffect.reset('abort');
    this.fastForward.setContext({ rewinding: false });
    this.audio.setRewindMuted(false);
    if (this.fullscreen.getState().active && byId('settings-modal').hidden) {
      this.fullscreen.setOverlayPinned(false);
    }
    this.updateRewindUi();
    this.lifecycle.notifyRewindActiveChange();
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
      this.rewindVisualEffect.sync({
        rewindEnabled: enabled,
        effectEnabled: this.settings.rewindVisualEffect,
        rewinding: false,
      });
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
    this.rewindVisualEffect.sync({
      rewindEnabled: enabled,
      effectEnabled: this.settings.rewindVisualEffect,
      rewinding: status.active,
    });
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
    this.rewindVisualEffect.sync({
      rewindEnabled: this.settings.rewindEnabled,
      effectEnabled: this.settings.rewindVisualEffect,
      rewinding: Boolean(this.rewind?.isActive()),
    });
    this.fastForward.setSpeed(this.settings.fastForwardSpeed);
    this.updateTouchControlsVisibility();
    this.updateFastForwardUi();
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

    this.cancelLayoutRaf();
    if (!this.lifecycle.isBackgroundSuspended()) {
      this.layoutRafId = requestAnimationFrame(() => {
        this.layoutRafId = null;
        this.updateFullscreenCanvasLayout();
      });
    }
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
    const lc = this.lifecycle.getStats();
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
      lifecycle: {
        runState: lc.runState,
        suspendCount: lc.suspendCount,
        resumeCount: lc.resumeCount,
        lastSuspendReason: lc.lastSuspendReason,
        lastResumeReason: lc.lastResumeReason,
        audioState: this.audio.getRawContextState(),
      },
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
      this.cancelLayoutRaf();
      this.clearToastTimer();
      this.lifecycle.markCrashed();
      this.abortRewind();
      this.rewindVisualEffect.reset('crash');
      this.videoRecorder.abort();
      this.fastForward.clearAll();
      this.fastForward.setContext({ inGame: false, paused: true, rewinding: false });
      this.audio.setFastForwardMuted(false);
      this.paused = true;
      this.releaseAllInputs();
      void this.audio.suspend();
      void this.fullscreen.exit('exit-game');
      this.updateVideoRecorderUi();
      this.syncAudioUnlockBanner();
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
    for (const pillId of ['lib-gamepad-pill', 'hud-gamepad-pill']) {
      const pill = byId(pillId);
      const variant = pillId.startsWith('lib') ? 'library' : 'hud';
      pill.classList.toggle('status-pill--connected', connected);
      pill.classList.toggle('status-pill--muted', !connected);
      const textEl = pill.querySelector('.pill-text');
      if (textEl) {
        textEl.textContent = formatGamepadPillLabel(connected, name, variant);
      }
      pill.title = connected && name ? `Connected: ${name}` : 'No Bluetooth gamepad connected';
    }
  }

  private onFastForwardStatusChange(status: FastForwardStatus, prevActive: boolean): void {
    if (status.active !== prevActive) {
      if (status.active) {
        this.audio.setFastForwardMuted(true);
        this.emulator?.discard_audio_samples();
      } else {
        this.emulator?.discard_audio_samples();
        this.audio.setFastForwardMuted(false);
        if (!status.context.rewinding) {
          this.pacer.resetAccumulator();
        }
      }
    }
    this.updateFastForwardUi(status);
  }

  private updateFastForwardUi(statusOverride?: FastForwardStatus): void {
    const status = statusOverride ?? this.fastForward.getStatus();
    const btn = byId<HTMLButtonElement>('btn-fast-forward');
    const isPressed = status.active || this.fastForward.isToggleActive();
    btn.setAttribute('aria-pressed', String(isPressed));
    btn.textContent = isPressed ? status.badgeText : '1x';

    const pill = byId('ff-status-pill');
    // Only show the FF badge while fast-forward is actively running (automatically
    // hidden when Rewind is active, paused, modal is open, or in library).
    pill.hidden = !status.active;
    if (status.active) {
      pill.textContent = status.pillText;
    }
  }

  private async refreshBiosUi(): Promise<void> {
    const bios = await this.storage.getBios();
    const state = this.biosCard.setBios(bios);
    this.renderBiosUi(state);
  }

  private renderBiosUi(state: BiosUiState): void {
    const card = byId('bios-card');
    const missingPanel = byId('bios-missing-panel');
    const readyPanel = byId('bios-ready-panel');
    const toggleBtn = byId<HTMLButtonElement>('bios-collapse-toggle');
    const readyDrawer = byId('bios-ready-body');

    byId('settings-bios-status').textContent = state.settingsSummary;
    byId('settings-bios-btn-label').textContent = state.settingsActionLabel;

    if (state.mode === 'missing') {
      card.classList.remove('bios-card--ready');
      missingPanel.hidden = false;
      readyPanel.hidden = true;
      const badge = byId('bios-badge');
      badge.textContent = state.badgeText;
      badge.className = 'badge badge--warn';
      byId('bios-subtitle').textContent = 'Required once. Stored privately on this device.';
      return;
    }

    card.classList.add('bios-card--ready');
    missingPanel.hidden = true;
    readyPanel.hidden = false;
    toggleBtn.setAttribute('aria-expanded', String(state.expanded));
    readyDrawer.hidden = !state.expanded;

    byId('bios-compact-size').textContent = state.sizeLabel;
    const verifiedBadge = byId('bios-compact-verified');
    verifiedBadge.textContent = state.verifiedLabel;
    verifiedBadge.className =
      state.verifiedLabel === 'Verified'
        ? 'badge badge--ok badge--xs'
        : 'badge badge--warn badge--xs';
    byId('bios-name').textContent = state.fileNameLabel;
    byId('bios-hash-note').textContent = state.hashNote;
  }

  private closeCardOverflowMenu(restoreFocus = false): void {
    const anchor = this.overflowMenuAnchorBtn;
    const wasOpen = this.overflowMenu.close();
    const menuEl = byId('rom-overflow-menu');
    menuEl.hidden = true;
    menuEl.innerHTML = '';
    if (anchor) {
      anchor.setAttribute('aria-expanded', 'false');
      this.overflowMenuAnchorBtn = null;
      if (restoreFocus && wasOpen) {
        anchor.focus();
      }
    }
  }

  private executeCardOverflowAction(
    rom: RomMetadata,
    display: LibraryCardDisplay,
    actionId: LibraryOverflowActionId,
  ): void {
    switch (actionId) {
      case 'export-sav':
        void this.exportRomSaveFromLibrary(rom);
        break;
      case 'export-bundle':
        void this.exportRomSaveBundleFromLibrary(rom);
        break;
      case 'import-sav':
        this.pendingImportSaveRomId = rom.id;
        byId<HTMLInputElement>('library-import-sav-input').click();
        break;
      case 'restore-backup':
        void this.restoreBackupForRom(rom.id, display.primaryTitle);
        break;
      case 'delete':
        if (window.confirm(`Delete "${display.primaryTitle}" and its saved data from this device?`)) {
          void this.deleteRom(rom.id);
        }
        break;
    }
  }

  private toggleCardOverflowMenu(
    rom: RomMetadata,
    display: LibraryCardDisplay,
    anchorBtn: HTMLButtonElement,
  ): void {
    const alreadyOpenForRom = this.overflowMenu.isOpen(rom.id);
    this.closeCardOverflowMenu(false);
    if (alreadyOpenForRom) {
      return;
    }

    this.overflowMenu.open(rom.id);
    this.overflowMenuAnchorBtn = anchorBtn;
    anchorBtn.setAttribute('aria-expanded', 'true');

    const menuEl = byId('rom-overflow-menu');
    menuEl.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'rom-overflow-menu-header';
    header.textContent = display.primaryTitle;
    menuEl.appendChild(header);

    const restoreTitle = rom.preOverwriteBackupAt
      ? `Restore backup saved ${formatShortTimestamp(rom.preOverwriteBackupAt)}`
      : 'Restore previous .sav backup';
    const items = buildLibraryOverflowItems(rom, restoreTitle);

    for (const item of items) {
      if (item.danger) {
        const divider = document.createElement('div');
        divider.className = 'rom-overflow-divider';
        divider.setAttribute('role', 'separator');
        menuEl.appendChild(divider);
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = item.danger
        ? 'rom-overflow-item rom-overflow-item--danger'
        : 'rom-overflow-item';
      btn.setAttribute('role', 'menuitem');
      btn.textContent = item.label;
      if (item.title) btn.title = item.title;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.overflowMenu.selectAction(rom.id, item.id, (_id, actionId) => {
          this.closeCardOverflowMenu(false);
          this.executeCardOverflowAction(rom, display, actionId);
        });
      });
      menuEl.appendChild(btn);
    }

    menuEl.style.visibility = 'hidden';
    menuEl.hidden = false;
    const menuWidth = menuEl.offsetWidth || 210;
    const menuHeight = menuEl.offsetHeight || 200;

    const pos = computeOverflowMenuPosition(
      anchorBtn.getBoundingClientRect(),
      { width: menuWidth, height: menuHeight },
      {
        width: window.visualViewport?.width ?? window.innerWidth,
        height: window.visualViewport?.height ?? window.innerHeight,
      },
    );
    menuEl.style.top = `${pos.top}px`;
    menuEl.style.left = `${pos.left}px`;
    menuEl.style.visibility = '';
  }

  private clearLibrarySearch(focusInput = false): void {
    this.librarySearchQuery = '';
    const input = byId<HTMLInputElement>('rom-search-input');
    input.value = '';
    this.renderLibraryList();
    if (focusInput) {
      input.focus();
    }
  }

  private revokeLibraryThumbUrls(): void {
    for (const url of this.libraryThumbUrls) {
      URL.revokeObjectURL(url);
    }
    this.libraryThumbUrls = [];
  }

  private async refreshLibraryUi(): Promise<void> {
    this.allLibraryRoms = await this.storage.listRoms();
    this.renderLibraryList();
  }

  private renderLibraryList(): void {
    this.closeCardOverflowMenu(false);
    this.revokeLibraryThumbUrls();

    const roms = this.allLibraryRoms;
    const listEl = byId<HTMLUListElement>('rom-list');
    const emptyEl = byId('rom-empty-state');
    const searchEmptyEl = byId('rom-search-empty');
    const searchBarEl = byId('rom-search-bar');
    const hintEl = byId('rom-library-hint');
    const countBadge = byId('rom-count-badge');
    const searchCountEl = byId('rom-search-count');
    const searchClearBtn = byId('rom-search-clear');

    const query = this.librarySearchQuery.trim();
    searchClearBtn.hidden = this.librarySearchQuery.length === 0;

    if (roms.length === 0) {
      listEl.hidden = true;
      searchBarEl.hidden = true;
      searchEmptyEl.hidden = true;
      hintEl.hidden = true;
      countBadge.hidden = true;
      searchCountEl.hidden = true;
      emptyEl.hidden = false;
      listEl.innerHTML = '';
      return;
    }

    emptyEl.hidden = true;
    searchBarEl.hidden = false;
    hintEl.hidden = false;
    countBadge.hidden = false;

    const lookupCache = new Map<string, ReturnType<typeof lookupGameByCode>>();
    const getLookup = (gameCode: string) => {
      if (!lookupCache.has(gameCode)) {
        lookupCache.set(gameCode, lookupGameByCode(gameCode));
      }
      return lookupCache.get(gameCode) ?? null;
    };

    const matches = filterAndRankLibraryItems(roms, query, (rom) =>
      buildLibrarySearchFields(rom, getLookup(rom.gameCode)),
    );

    if (query.length > 0) {
      countBadge.textContent = `${matches.length} / ${roms.length}`;
      searchCountEl.textContent = `${matches.length} of ${roms.length}`;
      searchCountEl.hidden = false;
    } else {
      countBadge.textContent = String(roms.length);
      countBadge.title = `${roms.length} ${roms.length === 1 ? 'game' : 'games'}`;
      searchCountEl.hidden = true;
    }

    if (matches.length === 0) {
      listEl.hidden = true;
      listEl.innerHTML = '';
      byId('rom-search-empty-title').textContent = `No games match "${query}"`;
      searchEmptyEl.hidden = false;
      return;
    }

    searchEmptyEl.hidden = true;
    listEl.hidden = false;
    listEl.innerHTML = '';

    for (const { item: rom } of matches) {
      const lookup = getLookup(rom.gameCode);
      const display = resolveLibraryCardDisplay(rom, lookup);

      const li = document.createElement('li');
      li.className = 'rom-item';
      li.dataset.romId = rom.id;

      const cardMain = document.createElement('div');
      cardMain.className = 'rom-card-main';

      // Cover art (PR #263, 1:1 square frame — zero letterboxing) + save screenshot (PR #254, 3:2 exact aspect)
      const hasSaveScreenshot = Boolean(rom.saveScreenshotPng && rom.saveScreenshotPng.byteLength > 0);
      const hasCachedCover = Boolean(rom.coverArtBytes && rom.coverArtBytes.byteLength > 0);

      let saveScreenshotUrl: string | null = null;
      if (hasSaveScreenshot && rom.saveScreenshotPng) {
        const copy = new Uint8Array(rom.saveScreenshotPng.byteLength);
        copy.set(rom.saveScreenshotPng);
        saveScreenshotUrl = URL.createObjectURL(new Blob([copy], { type: 'image/png' }));
        this.libraryThumbUrls.push(saveScreenshotUrl);
      }

      const media = document.createElement('div');
      media.className = 'rom-media';

      if (hasCachedCover && rom.coverArtBytes) {
        const thumbBtn = document.createElement('button');
        thumbBtn.type = 'button';
        thumbBtn.className = 'rom-thumb rom-thumb--cover';
        thumbBtn.title = `View game info for ${display.primaryTitle}`;
        thumbBtn.setAttribute('aria-label', `View game info for ${display.primaryTitle}`);
        thumbBtn.addEventListener('click', () => {
          void this.openGameMetadataModal(rom);
        });
        const coverCopy = new Uint8Array(rom.coverArtBytes.byteLength);
        coverCopy.set(rom.coverArtBytes);
        const coverUrl = URL.createObjectURL(
          new Blob([coverCopy], { type: rom.coverArtMimeType || 'image/png' }),
        );
        this.libraryThumbUrls.push(coverUrl);
        const img = document.createElement('img');
        img.className = 'rom-thumb-img rom-thumb-img--cover';
        img.src = coverUrl;
        img.alt = `Cover art for ${display.primaryTitle}`;
        img.width = 72;
        img.height = 72;
        thumbBtn.appendChild(img);
        media.appendChild(thumbBtn);
      } else if (saveScreenshotUrl) {
        const thumb = document.createElement('div');
        thumb.className = 'rom-thumb';
        const img = document.createElement('img');
        img.className = 'rom-thumb-img';
        img.src = saveScreenshotUrl;
        img.alt = `Latest save preview for ${display.primaryTitle}`;
        img.width = 90;
        img.height = 60;
        thumb.appendChild(img);
        media.appendChild(thumb);
      } else {
        const thumb = document.createElement('div');
        thumb.className = 'rom-thumb rom-thumb--placeholder';
        thumb.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = 'rom-thumb-cart-label mono';
        label.textContent = display.gameCode;
        const subLabel = document.createElement('span');
        subLabel.className = 'rom-thumb-cart-sub';
        subLabel.textContent = rom.hasSave ? 'Saved' : 'GBA';
        thumb.appendChild(label);
        thumb.appendChild(subLabel);
        media.appendChild(thumb);
      }
      cardMain.appendChild(media);

      const info = document.createElement('div');
      info.className = 'rom-info';

      const titleRow = document.createElement('div');
      titleRow.className = 'rom-title-row';

      const titleHeading = document.createElement('h3');
      titleHeading.className = 'rom-title';
      titleHeading.textContent = display.primaryTitle;
      titleRow.appendChild(titleHeading);
      info.appendChild(titleRow);

      // Secondary row: gameCode + raw ROM header title (when catalog title is primary) + genre · year
      const metaRow = document.createElement('div');
      metaRow.className = 'rom-meta-row';

      const codeSpan = document.createElement('span');
      codeSpan.className = 'rom-code mono';
      codeSpan.textContent = display.gameCode;
      metaRow.appendChild(codeSpan);

      if (display.secondaryRomTitle) {
        const headerSub = document.createElement('span');
        headerSub.className = 'rom-header-sub mono';
        headerSub.textContent = display.secondaryRomTitle;
        metaRow.appendChild(headerSub);
      }

      if (display.genre || display.year) {
        const dbMeta = document.createElement('span');
        dbMeta.className = 'rom-gamedb-meta';
        dbMeta.textContent = [display.genre, display.year ? String(display.year) : null]
          .filter(Boolean)
          .join(' · ');
        metaRow.appendChild(dbMeta);
      }
      info.appendChild(metaRow);

      // Tertiary info: file size · last played + saved pill
      const subRow = document.createElement('div');
      subRow.className = 'rom-sub-row';

      const sub = document.createElement('span');
      sub.className = 'rom-sub';
      const playedLabel =
        rom.lastPlayedAt > 0 ? `Played ${formatRelativeTime(rom.lastPlayedAt)}` : 'Not played yet';
      sub.textContent = `${formatBytes(rom.size)} · ${playedLabel}`;
      subRow.appendChild(sub);

      if (rom.hasSave) {
        const saveBadge = document.createElement('span');
        saveBadge.className = 'badge badge--ok badge--xs';
        saveBadge.textContent = 'Saved';
        subRow.appendChild(saveBadge);
      }
      info.appendChild(subRow);

      // Save strip: when cover art is primary AND a save screenshot exists, show the crisp 3:2 live save preview alongside save time
      if ((hasCachedCover && saveScreenshotUrl) || (rom.hasSave && rom.saveUpdatedAt)) {
        const saveStrip = document.createElement('div');
        saveStrip.className = 'rom-save-strip';

        if (hasCachedCover && saveScreenshotUrl) {
          const pip = document.createElement('img');
          pip.className = 'rom-save-pip';
          pip.src = saveScreenshotUrl;
          pip.alt = `Latest save frame for ${display.primaryTitle}`;
          pip.width = 45;
          pip.height = 30;
          saveStrip.appendChild(pip);
        }

        if (rom.hasSave && rom.saveUpdatedAt) {
          const saveMeta = document.createElement('span');
          saveMeta.className = 'rom-save-meta';
          saveMeta.textContent = `Save ${formatRelativeTime(rom.saveUpdatedAt)} · ${formatShortTimestamp(rom.saveUpdatedAt)}`;
          saveStrip.appendChild(saveMeta);
        }

        info.appendChild(saveStrip);
      }

      cardMain.appendChild(info);
      li.appendChild(cardMain);

      // Compact, thumb-friendly primary action row (Play + Info + ⋯ overflow menu)
      const actions = document.createElement('div');
      actions.className = 'rom-actions';

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'btn btn--primary rom-action-play';
      playBtn.textContent = 'Play';
      playBtn.addEventListener('click', () => {
        this.closeCardOverflowMenu(false);
        void this.launchRom(rom.id);
      });
      actions.appendChild(playBtn);

      const infoBtn = document.createElement('button');
      infoBtn.type = 'button';
      infoBtn.className = 'btn btn--secondary rom-action-info';
      infoBtn.textContent = 'Info';
      infoBtn.title = 'Game details & offline-cached cover art';
      infoBtn.setAttribute('aria-label', `Game info and cover art for ${display.primaryTitle}`);
      infoBtn.addEventListener('click', () => {
        this.closeCardOverflowMenu(false);
        void this.openGameMetadataModal(rom);
      });
      actions.appendChild(infoBtn);

      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'btn btn--secondary rom-action-more';
      moreBtn.textContent = '⋯';
      moreBtn.title = `More actions for ${display.primaryTitle}`;
      moreBtn.setAttribute('aria-label', `More actions for ${display.primaryTitle}`);
      moreBtn.setAttribute('aria-haspopup', 'menu');
      moreBtn.setAttribute('aria-expanded', 'false');
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleCardOverflowMenu(rom, display, moreBtn);
      });
      actions.appendChild(moreBtn);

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

    const payloads: Array<{ name: string; bytes: Uint8Array; mimeType?: string }> = [];
    const readErrors: Array<{ fileName: string; error: string }> = [];
    for (const file of list) {
      try {
        const rawBytes = await readFileBytes(file);
        payloads.push({ name: file.name, bytes: rawBytes, mimeType: file.type });
      } catch (err) {
        readErrors.push({
          fileName: file.name,
          error: err instanceof Error ? err.message : `Could not read "${file.name}": ${String(err)}`,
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
    // iOS Files / iCloud Drive / Google Drive / SMB shares or drag-and-drop), open the
    // save target verification & overwrite confirmation modal.
    if (batch.stagedSaves.length > 0) {
      const summary: BatchImportSummaryEntry[] = [];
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

      this.batchSummaryEntries = summary;
      this.batchAvailableRoms = await this.storage.listRoms();
      this.pendingBatchSaves = batch.stagedSaves.map((entry) => {
        const match = matchSaveToLibraryRoms(
          {
            fileName: entry.parsed.saveFileName || entry.fileName,
            bundleMeta: entry.parsed.meta,
          },
          this.batchAvailableRoms,
        );
        return {
          fileName: entry.fileName,
          rawBytes: entry.rawBytes,
          parsed: entry.parsed,
          match,
          selectedRomId: match.bestRomId ?? '',
          overwriteConfirmed: false,
        };
      });

      this.setBatchSaveError(null);
      this.renderBatchSaveReviewPanel();
      this.setBatchSaveModalPanel('review');
      byId('batch-save-modal').hidden = false;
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
    await this.stopEmulator(true, { suspendAudio: false });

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

      this.applyColorProfile(emu);
      this.emulator = emu;
      this.stepTarget = this.createStepTarget(emu);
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
      this.rewindVisualEffect.reset('stop');
      this.gamepadCombo.reset();
      this.paused = false;
      this.fastForward.clearAll();
      this.fastForward.setContext({
        inGame: true,
        paused: false,
        modalOpen: !byId('settings-modal').hidden,
        rewinding: false,
      });
      this.releaseAllInputs();
      this.pacer.reset();
      this.audio.setRewindMuted(false);
      this.audio.setFastForwardMuted(false);
      this.audio.clearBuffer();

      void sha256Hex(romBytes).then((digest) => {
        if (this.activeRomId === rom.id) {
          this.activeRomSha256 = digest;
        }
      });

      this.debugLog.logLifecycle(`Launched ROM "${rom.title}" (${rom.gameCode})`);

      await this.storage.touchRomLastPlayed(rom.id);
      this.enterPlayerView();
      this.lastAutoSaveCheck = performance.now();
      this.lifecycle.setInGame(true, 'launch');
      if (this.lifecycle.getRunState() !== 'running') {
        void this.audio.suspend();
      }
      this.syncAudioUnlockBanner();
    } catch (err) {
      void this.audio.suspend();
      this.showToast(`Failed to start ROM: ${String(err)}`, 'error');
    }
  }

  private createStepTarget(emu: Emulator): EmulationStepTarget {
    return {
      setPressedKeys: (mask) => emu.set_pressed_keys(mask),
      stepFrame: () => emu.step_frame(),
      renderFrame: () => {
        emu.render_frame(this.ctx);
      },
      saveState: () => emu.save_state(),
      getFramebufferRgb24: () => emu.get_framebuffer_rgb24(),
      collectAudioSamples: () => emu.collect_audio_samples(),
      discardAudioSamples: () => emu.discard_audio_samples(),
    };
  }

  private enterPlayerView(): void {
    byId('library-view').hidden = true;
    byId('player-view').hidden = false;
    byId('hud-game-title').textContent = this.activeRomTitle;
    byId('pause-overlay').hidden = true;
    byId('crash-overlay').hidden = true;
    byId('btn-pause').setAttribute('aria-pressed', 'false');
    byId('btn-pause').textContent = 'Pause';
    this.updateFastForwardUi();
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

  private async stopEmulator(
    flushSave: boolean,
    options: { suspendAudio?: boolean } = {},
  ): Promise<void> {
    const suspendAudio = options.suspendAudio ?? true;
    this.cancelLayoutRaf();
    this.clearToastTimer();
    this.lifecycle.setInGame(false, 'exit-to-library');

    if (this.rewind?.isActive()) {
      this.commitRewind();
    } else {
      this.abortRewind();
    }
    this.rewindVisualEffect.reset('stop');

    this.videoRecorder.abort();
    await this.fullscreen.exit('exit-game');

    if (flushSave) {
      this.flushDirtyBackupSync();
    }
    await this.saveSync.waitForPendingWrites();
    this.saveSync.endSession();

    this.paused = false;
    this.fastForward.clearAll();
    this.fastForward.setContext({ inGame: false, paused: false, rewinding: false });
    this.audio.setRewindMuted(false);
    this.audio.setFastForwardMuted(false);
    this.audio.clearBuffer();
    if (suspendAudio) {
      await this.audio.suspend();
    }
    this.releaseAllInputs();
    if (this.emulator) {
      this.emulator.free();
      this.emulator = null;
    }
    this.stepTarget = null;
    this.rewind = null;
    this.activeRomId = null;
    this.activeRomSha256 = null;
    this.activeRomSizeBytes = 0;
    this.saveErrorMessage = null;
    this.updateFastForwardUi();
    this.updateRewindUi();
    this.updateVideoRecorderUi();
    this.updateDebugReplayStatusText();
    this.syncAudioUnlockBanner();
  }

  private runEmulationFrame(timestamp: number): void {
    if (!this.emulator) return;

    const padMask = this.gamepad.poll();
    const modalHidden =
      byId('settings-modal').hidden &&
      byId('batch-save-modal').hidden &&
      byId('save-overwrite-modal').hidden &&
      byId('game-metadata-modal').hidden;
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

    // Poll gamepad hold-to-rewind (R2/RT) and hold-to-fast-forward (L2/LT).
    // Both exit cleanly when disconnected, when no pad holds the button, or when a modal opens.
    const padRewindHeld =
      modalHidden && this.settings.rewindEnabled && this.gamepad.isRewindHeld();
    this.setRewindSource('gamepad', padRewindHeld);

    const padFastForwardHeld = modalHidden && this.gamepad.isFastForwardHeld();
    this.fastForward.setSource('gamepad', padFastForwardHeld);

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
    } else if (!this.paused && this.stepTarget) {
      const ffStatus = this.fastForward.getStatus();
      try {
        stepEmulationTick({
          emulator: this.stepTarget,
          replayBuffer: this.replayBuffer,
          pacer: this.pacer,
          timestampMs: timestamp,
          pressedMask: combinedMask,
          fastForwardActive: ffStatus.active,
          fastForwardSpeed: ffStatus.speed,
          audioRunning: this.audio.getState() === 'running',
          pushAudioSamples: (samples) => this.audio.pushSamples(samples),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : undefined;
        this.handleCrash('emulator-error', msg, stack);
        return;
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

  private setPaused(
    paused: boolean,
    reason = 'Paused',
    source: 'user' | 'modal' = 'user',
  ): void {
    if (!this.emulator) return;
    if (paused && this.rewind?.isActive()) {
      this.commitRewind();
    }
    if (paused) {
      this.rewindVisualEffect.reset('pause');
    }
    this.paused = paused;
    const pauseBtn = byId<HTMLButtonElement>('btn-pause');
    const overlay = byId('pause-overlay');
    pauseBtn.setAttribute('aria-pressed', String(paused));
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    byId('pause-overlay-title').textContent = reason;
    overlay.hidden = !paused;

    if (paused) {
      this.fastForward.clearHoldSources();
      this.fastForward.setContext({ paused: true });
      this.flushDirtyBackupSync();
      this.releaseAllInputs();
      void this.audio.suspend();
    } else {
      this.pacer.reset();
      this.lastAutoSaveCheck = performance.now();
      this.fastForward.setContext({ paused: false });
      void this.audio.unlockFromUserGesture().then(() => {
        this.syncAudioUnlockBanner();
      });
    }

    if (source === 'user') {
      this.lifecycle.setUserPaused(paused, paused ? 'user-pause' : 'user-resume');
    }
    this.syncAudioUnlockBanner();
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
    this.rewindVisualEffect.reset('import-save');
    const previousEmulator = this.emulator;
    this.emulator = result.emulator;
    this.applyColorProfile(this.emulator);
    this.stepTarget = this.createStepTarget(this.emulator);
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
    this.lifecycle.setUserPaused(false, 'user-resume');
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

  private createGameMetadataController(storage: StorageBackend): GameMetadataController {
    return new GameMetadataController({
      storage,
      fetcher: this.coverArtFetcher,
      onStateChange: (state) => {
        this.renderGameMetadataModal(state);
      },
      onCacheUpdated: () => {
        void this.refreshLibraryUi();
      },
    });
  }

  private async openGameMetadataModal(rom: RomMetadata): Promise<void> {
    if (this.emulator) {
      this.releaseAllInputs();
      this.fastForward.setContext({ modalOpen: true });
      this.lifecycle.setModalOpen(true);
    }
    byId('game-metadata-modal').hidden = false;
    await this.gameMetadataController.openForRom({
      id: rom.id,
      title: rom.title,
      gameCode: rom.gameCode,
    });
  }

  private closeGameMetadataModal(): void {
    this.gameMetadataController.close();
    byId('game-metadata-modal').hidden = true;
    if (this.emulator && byId('settings-modal').hidden) {
      this.fastForward.setContext({ modalOpen: false });
      this.lifecycle.setModalOpen(false);
    }
  }

  private renderGameMetadataModal(state: GameMetadataViewState): void {
    const modal = byId('game-metadata-modal');
    if (!state.open) {
      modal.hidden = true;
      return;
    }
    modal.hidden = false;

    byId('game-meta-title').textContent = state.title || state.headerTitle || 'Game Info';
    byId('game-meta-code').textContent = state.gameCode;

    const regionEl = byId('game-meta-region');
    if (state.region) {
      regionEl.textContent =
        state.matchType === 'regional-fallback'
          ? `${state.region} (regional match)`
          : state.region;
      regionEl.hidden = false;
    } else {
      regionEl.textContent = '';
      regionEl.hidden = true;
    }

    byId('game-meta-offline-badge').hidden = !state.coverCachedOffline;

    byId('game-meta-year').textContent = state.year !== null ? String(state.year) : 'Unknown';
    byId('game-meta-genre').textContent = state.genre ?? 'Unknown';
    byId('game-meta-players').textContent = state.players ?? 'Unknown';
    byId('game-meta-header-title').textContent = state.headerTitle || '—';

    const descEl = byId('game-meta-description');
    if (state.description) {
      descEl.textContent = state.description;
      descEl.classList.remove('muted');
    } else {
      descEl.textContent =
        'This title is not in the bundled GBA GameDB catalog. Showing local cartridge header details.';
      descEl.classList.add('muted');
    }

    const skeletonEl = byId('game-meta-cover-skeleton');
    const coverImg = byId<HTMLImageElement>('game-meta-cover-img');
    const placeholderEl = byId('game-meta-cover-placeholder');
    const placeholderCode = byId('game-meta-placeholder-code');
    const placeholderLabel = byId('game-meta-placeholder-label');

    const hasImage = Boolean(state.coverObjectUrl);
    if (hasImage && state.coverObjectUrl) {
      skeletonEl.hidden = true;
      placeholderEl.hidden = true;
      coverImg.src = state.coverObjectUrl;
      coverImg.alt = `Box art for ${state.title}`;
      coverImg.hidden = false;
    } else if (state.coverState === 'loading') {
      coverImg.hidden = true;
      coverImg.removeAttribute('src');
      placeholderEl.hidden = true;
      skeletonEl.hidden = false;
    } else {
      coverImg.hidden = true;
      coverImg.removeAttribute('src');
      skeletonEl.hidden = true;
      placeholderCode.textContent = state.gameCode || 'GBA';
      placeholderLabel.textContent =
        state.coverState === 'offline' ? 'Offline' : 'Cover unavailable';
      placeholderEl.hidden = false;
    }

    const statusEl = byId('game-meta-status');
    statusEl.className = 'game-meta-status small';
    if (state.statusMessage && state.coverState !== 'cached') {
      statusEl.textContent = state.statusMessage;
      if (state.coverState === 'offline' || state.coverState === 'not-found') {
        statusEl.classList.add('game-meta-status--warn');
      } else if (state.coverState === 'error') {
        statusEl.classList.add('game-meta-status--error');
      }
      statusEl.hidden = false;
    } else if (
      state.statusMessage &&
      state.coverState === 'cached' &&
      state.statusMessage !== 'Saved offline on this device.'
    ) {
      statusEl.textContent = state.statusMessage;
      statusEl.classList.add('game-meta-status--warn');
      statusEl.hidden = false;
    } else {
      statusEl.textContent = '';
      statusEl.hidden = true;
    }

    const cachedTimeEl = byId('game-meta-cached-time');
    cachedTimeEl.textContent =
      state.coverCachedOffline && state.fetchedAt
        ? `Cached ${formatShortTimestamp(state.fetchedAt)}`
        : '';

    const retryBtn = byId<HTMLButtonElement>('btn-retry-game-meta');
    retryBtn.hidden = !state.canRetry && !state.busy;
    retryBtn.disabled = state.busy;
    retryBtn.textContent = state.busy
      ? 'Loading…'
      : state.coverCachedOffline
        ? 'Refresh Cover'
        : 'Retry';
  }

  private async deleteRom(romId: string): Promise<void> {
    if (this.gameMetadataController.getState().romId === romId) {
      this.closeGameMetadataModal();
    }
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
      this.rewindVisualEffect.reset('load-state');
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
    this.rewindVisualEffect.reset('menu');
    this.fastForward.clearHoldSources();
    this.fastForward.setContext({ modalOpen: true });
    this.fullscreen.setOverlayPinned(true);
    const inGame = this.emulator !== null;
    if (inGame) {
      this.pausedBeforeModal = this.paused;
      if (!this.paused) {
        this.setPaused(true, 'Menu Open', 'modal');
      } else {
        this.releaseAllInputs();
      }
      this.flushDirtyBackupSync();
    }
    this.lifecycle.setModalOpen(true);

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
    this.fastForward.setContext({ modalOpen: false });
    this.fullscreen.setOverlayPinned(false);
    if (this.emulator && !this.pausedBeforeModal) {
      this.setPaused(false, 'Paused', 'modal');
    }
    this.lifecycle.setModalOpen(false);
    this.lifecycle.notifyGamepadStateChange();
  }

  private syncSettingsForm(): void {
    byId<HTMLSelectElement>('setting-color-profile').value = this.settings.displayColorProfile;
    byId<HTMLSelectElement>('setting-touch-mode').value = this.settings.touchControlsMode;
    byId<HTMLInputElement>('setting-skip-bios').checked = this.settings.skipBios;
    byId<HTMLSelectElement>('setting-ff-speed').value = String(this.settings.fastForwardSpeed);
    byId<HTMLInputElement>('setting-rewind-enabled').checked = this.settings.rewindEnabled;
    byId<HTMLSelectElement>('setting-rewind-speed').value = String(this.settings.rewindSpeed);
    byId<HTMLSelectElement>('setting-rewind-speed').disabled = !this.settings.rewindEnabled;
    const rewindVisualEl = byId<HTMLInputElement>('setting-rewind-visual-effect');
    rewindVisualEl.checked = this.settings.rewindVisualEffect;
    rewindVisualEl.disabled = !this.settings.rewindEnabled;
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

  // ==================== BATCH SAVE IMPORT MODAL ====================

  private closeBatchSaveModal(): void {
    this.pendingBatchSaves = [];
    this.batchSummaryEntries = [];
    this.setBatchSaveError(null);
    byId("batch-save-modal").hidden = true;
  }

  private setBatchSaveError(message: string | null): void {
    const box = byId("batch-save-error-box");
    if (!message) {
      box.hidden = true;
      box.textContent = "";
      return;
    }
    box.textContent = message;
    box.hidden = false;
  }

  private setBatchSaveModalPanel(panel: "review" | "summary"): void {
    byId("batch-save-review-panel").hidden = panel !== "review";
    byId("batch-save-summary-panel").hidden = panel !== "summary";
  }

  private renderBatchSaveReviewPanel(): void {
    const container = byId("batch-save-review-list");
    container.innerHTML = "";

    const romById = new Map(this.batchAvailableRoms.map((r) => [r.id, r]));

    this.pendingBatchSaves.forEach((pending) => {
      const card = document.createElement("div");
      card.className = "save-review-card";

      const header = document.createElement("div");
      header.className = "save-review-card-header";

      const title = document.createElement("strong");
      title.className = "small";
      title.textContent = `${pending.fileName} (${formatBytes(pending.parsed.saveBytes.byteLength)})`;

      const badge = document.createElement("span");
      if (pending.match.status === "matched") {
        badge.className = "badge badge--ok";
        badge.textContent = "Matched";
      } else if (pending.match.status === "ambiguous") {
        badge.className = "badge badge--warn";
        badge.textContent = "Ambiguous — pick game";
      } else {
        badge.className = "badge badge--warn";
        badge.textContent = "Unmatched — pick game";
      }

      header.appendChild(title);
      header.appendChild(badge);
      card.appendChild(header);

      const reason = document.createElement("div");
      reason.className = "muted small";
      const shotNote = pending.parsed.screenshotPng ? " · includes save screenshot" : "";
      reason.textContent = `${pending.match.reason}${shotNote}`;
      card.appendChild(reason);

      const select = document.createElement("select");
      select.className = "save-target-select";
      select.setAttribute("aria-label", `Target game for ${pending.fileName}`);

      const skipOpt = document.createElement("option");
      skipOpt.value = "";
      skipOpt.textContent =
        this.batchAvailableRoms.length === 0
          ? "-- No ROMs in library (skip) --"
          : "-- Select target game (or skip) --";
      select.appendChild(skipOpt);

      // Put top match candidates first, then remaining ROMs
      const prioritizedIds = new Set(pending.match.candidates.map((c) => c.rom.id));
      const orderedRoms = [
        ...pending.match.candidates.map((c) => c.rom),
        ...this.batchAvailableRoms.filter((r) => !prioritizedIds.has(r.id)),
      ];

      for (const rom of orderedRoms) {
        const opt = document.createElement("option");
        opt.value = rom.id;
        opt.textContent = `${rom.title} [${rom.gameCode}]${rom.hasSave ? " (has existing save)" : ""}`;
        select.appendChild(opt);
      }
      select.value = pending.selectedRomId;

      const overwriteContainer = document.createElement("div");
      const renderOverwriteWarning = () => {
        overwriteContainer.innerHTML = "";
        const chosenRom = romById.get(pending.selectedRomId);
        if (!chosenRom || !chosenRom.hasSave) return;

        const box = document.createElement("div");
        box.className = "save-overwrite-box";

        const warnText = document.createElement("div");
        const tsText = chosenRom.saveUpdatedAt
          ? formatShortTimestamp(chosenRom.saveUpdatedAt)
          : "unknown time";
        warnText.textContent = `Warning: "${chosenRom.title}" already has a save (updated ${tsText}). An automatic backup will be stored locally before overwriting.`;
        box.appendChild(warnText);

        const actionsRow = document.createElement("div");
        actionsRow.className = "row-actions";
        const downloadExistingBtn = document.createElement("button");
        downloadExistingBtn.type = "button";
        downloadExistingBtn.className = "btn btn--secondary btn--sm";
        downloadExistingBtn.textContent = "Download Existing .sav";
        downloadExistingBtn.addEventListener("click", () => {
          void this.exportRomSaveFromLibrary(chosenRom);
        });
        actionsRow.appendChild(downloadExistingBtn);
        box.appendChild(actionsRow);

        const confirmLabel = document.createElement("label");
        confirmLabel.className = "save-overwrite-confirm-label";
        const confirmCheck = document.createElement("input");
        confirmCheck.type = "checkbox";
        confirmCheck.checked = pending.overwriteConfirmed;
        confirmCheck.addEventListener("change", () => {
          pending.overwriteConfirmed = confirmCheck.checked;
        });
        const labelSpan = document.createElement("span");
        labelSpan.textContent = `Confirm overwriting existing save for "${chosenRom.title}"`;
        confirmLabel.appendChild(confirmCheck);
        confirmLabel.appendChild(labelSpan);
        box.appendChild(confirmLabel);

        overwriteContainer.appendChild(box);
      };

      select.addEventListener("change", () => {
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

  private async confirmBatchSaveImports(): Promise<void> {
    const romById = new Map(this.batchAvailableRoms.map((r) => [r.id, r]));

    // Require explicit confirmation checkbox for any selected target that already has a save
    for (const pending of this.pendingBatchSaves) {
      if (!pending.selectedRomId) continue;
      const rom = romById.get(pending.selectedRomId);
      if (rom?.hasSave && !pending.overwriteConfirmed) {
        this.setBatchSaveError(
          `Please tick "Confirm overwriting existing save for ${rom.title}" (or unselect it) before importing.`,
        );
        return;
      }
    }

    this.setBatchSaveError(null);

    for (const pending of this.pendingBatchSaves) {
      if (!pending.selectedRomId) {
        this.batchSummaryEntries.push({
          kind: "duplicate",
          message: `Skipped save "${pending.fileName}" (no target game selected).`,
        });
        continue;
      }

      const targetRomId = pending.selectedRomId;
      const res = await importSaveForLibraryRom({
        storage: this.storage,
        romId: targetRomId,
        fileName: pending.fileName,
        saveBytes: pending.rawBytes,
        validateAndNormalizeBackup: (romBytes, saveBytes) =>
          validate_and_normalize_backup(romBytes, saveBytes),
        confirmOverwrite: () => pending.overwriteConfirmed,
      });

      if (res.ok) {
        const notes: string[] = [];
        if (res.restoredScreenshot) notes.push("screenshot restored");
        if (res.backupCreated) notes.push("previous save backed up");
        const suffix = notes.length > 0 ? ` (${notes.join(", ")})` : "";
        this.batchSummaryEntries.push({
          kind: "ok",
          message: `Imported save "${pending.fileName}" into "${res.romTitle}"${suffix}`,
          restoreRomId: res.backupCreated ? targetRomId : undefined,
          restoreRomTitle: res.backupCreated ? res.romTitle : undefined,
        });
      } else {
        this.batchSummaryEntries.push({
          kind: "error",
          message: res.error,
        });
      }
    }

    this.pendingBatchSaves = [];
    await this.refreshLibraryUi();
    this.renderBatchSaveSummaryPanel();
    this.setBatchSaveModalPanel("summary");
  }

  private renderBatchSaveSummaryPanel(): void {
    const listEl = byId<HTMLUListElement>("batch-save-summary-list");
    listEl.innerHTML = "";

    if (this.batchSummaryEntries.length === 0) {
      const li = document.createElement("li");
      li.className = "import-summary-item";
      li.textContent = "No files were imported.";
      listEl.appendChild(li);
      return;
    }

    for (const entry of this.batchSummaryEntries) {
      const li = document.createElement("li");
      li.className = `import-summary-item import-summary-item--${entry.kind}`;

      const msg = document.createElement("span");
      msg.textContent = entry.message;
      li.appendChild(msg);

      if (entry.restoreRomId && entry.restoreRomTitle) {
        const romId = entry.restoreRomId;
        const romTitle = entry.restoreRomTitle;
        const undoBtn = document.createElement("button");
        undoBtn.type = "button";
        undoBtn.className = "btn btn--ghost btn--sm";
        undoBtn.textContent = "Undo / Restore Prev .sav";
        undoBtn.addEventListener("click", async () => {
          const restored = await restorePreOverwriteSaveBackup(this.storage, romId);
          if (!restored.ok) {
            this.showToast(restored.error, "error");
            return;
          }
          undoBtn.disabled = true;
          undoBtn.textContent = "Restored";
          await this.refreshLibraryUi();
          this.showToast(`Restored previous .sav for ${romTitle}.`, "success");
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
          this.lifecycle.notifyGamepadStateChange();
          this.renderGamepadMappings();
          return;
        }
        this.remappingKey = key;
        this.renderGamepadMappings();
        this.gamepad.startButtonCapture((buttonIndex) => {
          this.remappingKey = null;
          this.lifecycle.notifyGamepadStateChange();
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
        this.lifecycle.notifyGamepadStateChange();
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
        this.lifecycle.notifyGamepadStateChange();
        this.renderGamepadMappings();
        return;
      }
      this.remappingKey = 'Rewind';
      this.renderGamepadMappings();
      this.gamepad.startButtonCapture((buttonIndex) => {
        this.remappingKey = null;
        this.lifecycle.notifyGamepadStateChange();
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
      this.lifecycle.notifyGamepadStateChange();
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

    // Dedicated Hold-to-Fast-Forward gamepad mapping row (default LT/L2 = button 6)
    const ffRow = document.createElement('div');
    ffRow.className = 'mapping-row';

    const ffLeft = document.createElement('div');
    const ffName = document.createElement('div');
    ffName.className = 'mapping-key';
    ffName.textContent = 'Fast-Forward (Hold)';

    const ffBind = document.createElement('div');
    ffBind.className = 'mapping-binding';
    const ffButtons = this.settings.gamepad.fastForwardButtons;
    ffBind.textContent =
      ffButtons.length > 0
        ? ffButtons.map((b) => formatGamepadButton(b)).join(' / ')
        : 'Unbound';

    ffLeft.appendChild(ffName);
    ffLeft.appendChild(ffBind);

    const ffActions = document.createElement('div');
    ffActions.className = 'row-actions';

    const ffBtn = document.createElement('button');
    ffBtn.type = 'button';
    const isListeningFf = this.remappingKey === 'FastForward';
    ffBtn.className = `btn btn--secondary btn--sm ${isListeningFf ? 'mapping-btn--listening' : ''}`;
    ffBtn.textContent = isListeningFf ? 'Press Button…' : 'Remap';
    ffBtn.addEventListener('click', () => {
      if (this.remappingKey === 'FastForward') {
        this.remappingKey = null;
        this.gamepad.cancelButtonCapture();
        this.lifecycle.notifyGamepadStateChange();
        this.renderGamepadMappings();
        return;
      }
      this.remappingKey = 'FastForward';
      this.renderGamepadMappings();
      this.gamepad.startButtonCapture((buttonIndex) => {
        this.remappingKey = null;
        this.lifecycle.notifyGamepadStateChange();
        this.settings = {
          ...this.settings,
          gamepad: remapGamepadFastForwardButton(this.settings.gamepad, buttonIndex),
        };
        this.applySettingsToRuntime();
        void this.persistSettings();
        this.gamepad.pulseHaptics();
        this.renderGamepadMappings();
        this.showToast(`Mapped Fast-Forward -> ${formatGamepadButton(buttonIndex)}`, 'success');
      });
      this.lifecycle.notifyGamepadStateChange();
    });

    const ffClearBtn = document.createElement('button');
    ffClearBtn.type = 'button';
    ffClearBtn.className = 'btn btn--ghost btn--sm';
    ffClearBtn.textContent = 'Clear';
    ffClearBtn.disabled = ffButtons.length === 0;
    ffClearBtn.addEventListener('click', () => {
      this.settings = {
        ...this.settings,
        gamepad: remapGamepadFastForwardButton(this.settings.gamepad, null),
      };
      this.applySettingsToRuntime();
      void this.persistSettings();
      this.renderGamepadMappings();
      this.showToast('Cleared gamepad Fast-Forward button.');
    });

    ffActions.appendChild(ffBtn);
    ffActions.appendChild(ffClearBtn);
    ffRow.appendChild(ffLeft);
    ffRow.appendChild(ffActions);
    container.appendChild(ffRow);
  }

  private bindUiEvents(): void {
    // Audio state banner (only shown while actively playing and audio needs a gesture unlock)
    this.audio.onStateChange(() => {
      this.syncAudioUnlockBanner();
    });

    byId('btn-audio-unlock').addEventListener('click', () => {
      void this.audio.unlockFromUserGesture().then(() => {
        this.syncAudioUnlockBanner();
      });
    });

    byId('sw-update-banner').addEventListener('click', () => {
      this.reloadForUpdate();
    });

    byId('btn-check-update').addEventListener('click', () => {
      void this.checkForAppUpdate();
    });

    // BIOS collapse toggle & file inputs — reset input.value ONLY after async read finishes so iOS FileProvider handles stay alive
    byId('bios-collapse-toggle').addEventListener('click', () => {
      this.renderBiosUi(this.biosCard.toggleExpanded());
    });

    for (const id of ['bios-file-input', 'bios-replace-input', 'settings-bios-file-input']) {
      const input = byId<HTMLInputElement>(id);
      input.addEventListener('change', () => {
        const selected = input.files?.[0];
        void this.handleBiosSelected(selected).finally(() => {
          input.value = '';
        });
      });
    }

    // Library fuzzy search controls
    const romSearchInput = byId<HTMLInputElement>('rom-search-input');
    romSearchInput.addEventListener('input', () => {
      this.librarySearchQuery = romSearchInput.value;
      this.renderLibraryList();
    });
    romSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.librarySearchQuery.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        this.clearLibrarySearch(true);
      }
    });
    byId('rom-search-clear').addEventListener('click', () => {
      this.clearLibrarySearch(true);
    });
    byId('btn-clear-rom-search').addEventListener('click', () => {
      this.clearLibrarySearch(true);
    });

    // Close card overflow menu on outside tap/click or viewport scroll/resize
    document.addEventListener('pointerdown', (e) => {
      if (!this.overflowMenu.isOpen()) return;
      const target = e.target as Node | null;
      const menuEl = byId('rom-overflow-menu');
      const inside =
        (target !== null && menuEl.contains(target)) ||
        (target !== null && this.overflowMenuAnchorBtn?.contains(target) === true);
      if (this.overflowMenu.handleOutsideInteraction(inside)) {
        this.closeCardOverflowMenu(false);
      }
    });
    window.addEventListener(
      'scroll',
      () => {
        if (this.overflowMenu.isOpen()) {
          this.closeCardOverflowMenu(false);
        }
      },
      { passive: true },
    );

    // Batch save import modal controls
    byId('btn-close-batch-save-modal').addEventListener('click', () => this.closeBatchSaveModal());
    byId('btn-batch-save-done').addEventListener('click', () => this.closeBatchSaveModal());
    byId('batch-save-modal').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        this.closeBatchSaveModal();
      }
    });
    byId('btn-batch-confirm-saves').addEventListener('click', () => {
      void this.confirmBatchSaveImports();
    });
    byId('btn-batch-skip-saves').addEventListener('click', () => {
      for (const pending of this.pendingBatchSaves) {
        this.batchSummaryEntries.push({
          kind: 'duplicate',
          message: `Skipped save "${pending.fileName}".`,
        });
      }
      this.pendingBatchSaves = [];
      this.renderBatchSaveSummaryPanel();
      this.setBatchSaveModalPanel('summary');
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

    // GameDB metadata & cover art modal
    byId('btn-close-game-meta').addEventListener('click', () => this.closeGameMetadataModal());
    byId('btn-close-game-meta-footer').addEventListener('click', () =>
      this.closeGameMetadataModal(),
    );
    byId('btn-retry-game-meta').addEventListener('click', () => {
      void this.gameMetadataController.retryOrRefresh();
    });
    byId('game-metadata-modal').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        this.closeGameMetadataModal();
      }
    });

    // ROM input (multi-select; works with iOS Files picker across iCloud Drive, Google Drive & SMB shares)
    // Reset input.value in finally AFTER async read completes so iOS Safari keeps FileProvider handles valid.
    const romInput = byId<HTMLInputElement>('rom-file-input');
    romInput.addEventListener('change', () => {
      const selected = romInput.files ? Array.from(romInput.files) : [];
      if (selected.length === 0) return;
      void this.handleRomFilesSelected(selected, 'rom-or-save').finally(() => {
        romInput.value = '';
      });
    });

    // Batch Save Import input (multi-select .sav / save-bundle .zip via native Files picker)
    const batchSavInput = byId<HTMLInputElement>('library-batch-import-sav-input');
    batchSavInput.addEventListener('change', () => {
      const selected = batchSavInput.files ? Array.from(batchSavInput.files) : [];
      if (selected.length === 0) return;
      void this.handleRomFilesSelected(selected, 'save-only').finally(() => {
        batchSavInput.value = '';
      });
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
      if (!selectedFile) {
        libSavInput.value = '';
        return;
      }
      void this.importSaveIntoLibraryRom(targetId, selectedFile).finally(() => {
        libSavInput.value = '';
      });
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
    hudRewindBtn.addEventListener('touchend', () => endHudRewind(), { passive: true });
    hudRewindBtn.addEventListener('touchcancel', () => endHudRewind(), { passive: true });
    window.addEventListener('pointerup', (e) => endHudRewind(e.pointerId));
    window.addEventListener('pointercancel', (e) => endHudRewind(e.pointerId));
    window.addEventListener(
      'touchcancel',
      () => {
        endHudRewind();
        this.finishScrubBarDrag();
      },
      { passive: true },
    );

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
    scrubber.addEventListener(
      'touchend',
      () => {
        this.finishScrubBarDrag();
      },
      { passive: true },
    );
    scrubber.addEventListener(
      'touchcancel',
      () => {
        this.finishScrubBarDrag();
      },
      { passive: true },
    );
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

    // Escape closes active card overflow menu, modals, or exits fullscreen (and native fullscreenchange syncs state)
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.overflowMenu.isOpen()) {
        e.preventDefault();
        this.closeCardOverflowMenu(true);
        return;
      }
      if (!byId('game-metadata-modal').hidden) {
        e.preventDefault();
        this.closeGameMetadataModal();
        return;
      }
      if (!byId('save-overwrite-modal').hidden) {
        e.preventDefault();
        this.finishLocalSaveOverwriteModal(false);
        return;
      }
      if (!byId('batch-save-modal').hidden) {
        e.preventDefault();
        this.closeBatchSaveModal();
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
      if (this.overflowMenu.isOpen()) {
        this.closeCardOverflowMenu(false);
      }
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
      if (this.rewind?.isActive()) return;
      this.fastForward.toggleSource('hudButton');
    });

    byId('lib-settings-btn').addEventListener('click', () => {
      this.closeCardOverflowMenu(false);
      this.openSettingsModal();
    });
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
      if (!selectedFile) {
        importSavInput.value = '';
        return;
      }
      void this.importSaveIntoCurrentGame(selectedFile).finally(() => {
        importSavInput.value = '';
      });
    });

    byId('btn-soft-reset').addEventListener('click', () => {
      if (!this.emulator) return;
      this.abortRewind();
      this.rewindVisualEffect.reset('soft-reset');
      this.fastForward.clearAll();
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

    byId<HTMLSelectElement>('setting-color-profile').addEventListener('change', (e) => {
      this.settings.displayColorProfile = normalizeDisplayColorProfile(
        (e.target as HTMLSelectElement).value,
      );
      // The game is paused behind this menu, so redraw its current frame. A crashed emulator
      // can no longer be called.
      if (this.emulator && this.lifecycle.getRunState() !== 'crashed') {
        this.applyColorProfile(this.emulator);
        this.emulator.render_frame(this.ctx);
      }
      void this.persistSettings();
    });

    byId<HTMLInputElement>('setting-skip-bios').addEventListener('change', (e) => {
      this.settings.skipBios = (e.target as HTMLInputElement).checked;
      void this.persistSettings();
    });

    byId<HTMLSelectElement>('setting-ff-speed').addEventListener('change', (e) => {
      this.settings.fastForwardSpeed = parseFastForwardSpeedSelectValue(
        (e.target as HTMLSelectElement).value,
      );
      this.fastForward.setSpeed(this.settings.fastForwardSpeed);
      void this.persistSettings();
    });

    byId<HTMLInputElement>('setting-rewind-enabled').addEventListener('change', (e) => {
      this.settings.rewindEnabled = (e.target as HTMLInputElement).checked;
      byId<HTMLSelectElement>('setting-rewind-speed').disabled = !this.settings.rewindEnabled;
      byId<HTMLInputElement>('setting-rewind-visual-effect').disabled = !this.settings.rewindEnabled;
      this.applySettingsToRuntime();
      this.updateDebugReplayStatusText();
      void this.persistSettings();
    });

    byId<HTMLSelectElement>('setting-rewind-speed').addEventListener('change', (e) => {
      this.settings.rewindSpeed = Number((e.target as HTMLSelectElement).value);
      this.applySettingsToRuntime();
      void this.persistSettings();
    });

    byId<HTMLInputElement>('setting-rewind-visual-effect').addEventListener('change', (e) => {
      this.settings.rewindVisualEffect = (e.target as HTMLInputElement).checked;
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
          fastForwardButtons: this.settings.gamepad.fastForwardButtons.filter(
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

    // Orientation change cleanup (background/foreground & gamepad connect/disconnect
    // lifecycle hooks are owned by RuntimeLifecycleController).
    window.addEventListener('orientationchange', () => {
      this.clearPointerRewindSources();
      if (this.rewind?.isActive()) {
        this.commitRewind();
      }
      this.rewindVisualEffect.reset('orientationchange');
      this.releaseAllInputs();
      this.updateFullscreenConditions();
    });

    // Any user tap anywhere on the player view recovers audio (including iOS 'interrupted')
    // and re-polls iOS gamepads.
    byId('player-view').addEventListener(
      'touchend',
      () => {
        if (this.lifecycle.getRunState() === 'running' && this.audio.needsUserGestureToResume()) {
          void this.audio.unlockFromUserGesture().then(() => {
            this.syncAudioUnlockBanner();
          });
        }
        this.gamepad.poll();
      },
      { passive: true },
    );
  }
}

const app = new RustBoyAdvanceApp();
void app.start();
