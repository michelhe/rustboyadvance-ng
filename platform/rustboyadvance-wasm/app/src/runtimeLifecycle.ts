export type RuntimeRunState =
  | 'idle'
  | 'running'
  | 'paused'
  | 'background_suspended'
  | 'crashed';

export type BackgroundSuspendReason =
  | 'visibilitychange:hidden'
  | 'pagehide'
  | 'freeze'
  | 'blur'
  | 'beforeunload';

export type ForegroundResumeReason =
  | 'visibilitychange:visible'
  | 'pageshow'
  | 'resume'
  | 'focus';

export type LifecycleTransitionReason =
  | BackgroundSuspendReason
  | ForegroundResumeReason
  | 'launch'
  | 'exit-to-library'
  | 'user-pause'
  | 'user-resume'
  | 'modal-open'
  | 'modal-close'
  | 'crash'
  | 'rewind-start'
  | 'rewind-end';

export interface RuntimeLifecycleStats {
  runState: RuntimeRunState;
  suspendCount: number;
  resumeCount: number;
  lastSuspendReason: BackgroundSuspendReason | null;
  lastResumeReason: ForegroundResumeReason | null;
  emulationRafActive: boolean;
  gamepadWatcherActive: boolean;
  gamepadWatcherIntervalMs: number | null;
  emulationTicks: number;
}

export interface LifecycleDocumentLike {
  readonly visibilityState: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface LifecycleWindowLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface RuntimeLifecycleCallbacks {
  /** Called on each emulation or active-rewind rAF frame. */
  onEmulationTick: (timestampMs: number) => void;
  /** Called on bounded low-power gamepad polling ticks (paused with gamepad, or Settings remap capture). */
  onGamepadPollTick: () => void;
  /** Called once on foreground return or gamepad connect/disconnect events. */
  onGamepadPollOnce?: () => void;
  /**
   * Called immediately on backgrounding (`visibilitychange:hidden`, `pagehide`, `freeze`, `blur`, `beforeunload`).
   * Must commit active rewind, reset rewind visual effect, clear FF & inputs, flush dirty `.sav`,
   * stop active video recording, cancel auxiliary timers, and suspend audio.
   */
  onBackgroundSuspend: (reason: BackgroundSuspendReason) => void;
  /**
   * Called when returning to foreground (`visibilitychange:visible`, `pageshow`, `resume`, `focus`)
   * BEFORE the next rAF is scheduled so FramePacer can reset with zero catch-up burst.
   */
  onForegroundResume: (reason: ForegroundResumeReason, resumedToRunning: boolean) => void;
  /** Called whenever the derived `RuntimeRunState` changes. */
  onRunStateChange?: (
    next: RuntimeRunState,
    prev: RuntimeRunState,
    reason: LifecycleTransitionReason,
  ) => void;
  /** Returns true while gameplay rewind / scrub-bar seeking is actively running. */
  isRewinding: () => boolean;
  /** Returns true when at least one Bluetooth/USB gamepad is currently connected. */
  isGamepadConnected: () => boolean;
  /** Returns true while Settings is actively capturing the next gamepad button press for remapping. */
  isGamepadCapturing: () => boolean;
  /** Returns current audio state label for structured lifecycle diagnostics. */
  getAudioStateLabel?: () => string;
  /** Optional diagnostic logger (e.g. `DebugLogRing.logLifecycle`). */
  logLifecycle?: (message: string) => void;
}

export interface RuntimeLifecycleOptions {
  doc: LifecycleDocumentLike;
  win: LifecycleWindowLike;
  callbacks: RuntimeLifecycleCallbacks;
  requestAnimationFrame?: (cb: (ts: number) => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  setInterval?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (id: ReturnType<typeof setInterval>) => void;
  /** Bounded low-power gamepad check interval while paused in-game with a gamepad connected (default: 100ms / 10 Hz). */
  pausedGamepadPollMs?: number;
  /** Bounded gamepad check interval while actively listening for button remap in Settings (default: 50ms / 20 Hz). */
  captureGamepadPollMs?: number;
}

export const DEFAULT_PAUSED_GAMEPAD_POLL_MS = 100; // 10 Hz only while foregrounded & paused in-game with a gamepad
export const DEFAULT_CAPTURE_GAMEPAD_POLL_MS = 50; // 20 Hz only while actively listening for remap input

/**
 * Coordinates the emulator's explicit run-state machine (`idle`, `running`, `paused`,
 * `background_suspended`, `crashed`) and owns all recurring scheduling (emulation rAF
 * and bounded on-demand gamepad polling).
 *
 * Power / thermal guarantees:
 * - Zero `requestAnimationFrame` callbacks scheduled while `idle`, `paused` (unless actively rewinding),
 *   `background_suspended`, or `crashed`.
 * - Zero `setInterval` timers running while `background_suspended`, on the Library screen (`idle`,
 *   unless actively capturing a button remap in Settings), in `crashed`, or while `paused` with no
 *   gamepad connected.
 * - Preserves user pause and Settings modal state across background/foreground round-trips so
 *   returning to the foreground never unexpectedly unpauses a manually paused game.
 */
export class RuntimeLifecycleController {
  private readonly doc: LifecycleDocumentLike;
  private readonly win: LifecycleWindowLike;
  private readonly callbacks: RuntimeLifecycleCallbacks;
  private readonly rafFn: (cb: (ts: number) => void) => number;
  private readonly cancelRafFn: (id: number) => void;
  private readonly setIntervalFn: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (id: ReturnType<typeof setInterval>) => void;
  private readonly pausedGamepadPollMs: number;
  private readonly captureGamepadPollMs: number;

  private attached = false;
  private inGame = false;
  private userPaused = false;
  private modalOpen = false;
  private crashed = false;
  private backgroundSuspended = false;
  private runState: RuntimeRunState = 'idle';

  private emulationRafId: number | null = null;
  private gamepadTimerId: ReturnType<typeof setInterval> | null = null;
  private gamepadTimerIntervalMs: number | null = null;

  private suspendCount = 0;
  private resumeCount = 0;
  private lastSuspendReason: BackgroundSuspendReason | null = null;
  private lastResumeReason: ForegroundResumeReason | null = null;
  private emulationTicks = 0;

  constructor(options: RuntimeLifecycleOptions) {
    this.doc = options.doc;
    this.win = options.win;
    this.callbacks = options.callbacks;
    this.rafFn = options.requestAnimationFrame ?? ((cb) => requestAnimationFrame(cb));
    this.cancelRafFn = options.cancelAnimationFrame ?? ((id) => cancelAnimationFrame(id));
    this.setIntervalFn = options.setInterval ?? ((cb, ms) => setInterval(cb, ms));
    this.clearIntervalFn = options.clearInterval ?? ((id) => clearInterval(id));
    this.pausedGamepadPollMs = Math.max(
      16,
      options.pausedGamepadPollMs ?? DEFAULT_PAUSED_GAMEPAD_POLL_MS,
    );
    this.captureGamepadPollMs = Math.max(
      16,
      options.captureGamepadPollMs ?? DEFAULT_CAPTURE_GAMEPAD_POLL_MS,
    );
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;

    this.doc.addEventListener('visibilitychange', this.handleVisibilityChange);
    this.doc.addEventListener('freeze', this.handleFreeze);
    this.doc.addEventListener('resume', this.handleResume);

    this.win.addEventListener('pagehide', this.handlePageHide);
    this.win.addEventListener('pageshow', this.handlePageShow);
    this.win.addEventListener('blur', this.handleBlur);
    this.win.addEventListener('focus', this.handleFocus);
    this.win.addEventListener('beforeunload', this.handleBeforeUnload);
    this.win.addEventListener('gamepadconnected', this.handleGamepadConnected);
    this.win.addEventListener('gamepaddisconnected', this.handleGamepadDisconnected);

    if (this.doc.visibilityState === 'hidden') {
      this.backgroundSuspended = true;
      this.runState = this.computeRunState();
    }
  }

  destroy(): void {
    if (this.attached) {
      this.attached = false;
      this.doc.removeEventListener('visibilitychange', this.handleVisibilityChange);
      this.doc.removeEventListener('freeze', this.handleFreeze);
      this.doc.removeEventListener('resume', this.handleResume);

      this.win.removeEventListener('pagehide', this.handlePageHide);
      this.win.removeEventListener('pageshow', this.handlePageShow);
      this.win.removeEventListener('blur', this.handleBlur);
      this.win.removeEventListener('focus', this.handleFocus);
      this.win.removeEventListener('beforeunload', this.handleBeforeUnload);
      this.win.removeEventListener('gamepadconnected', this.handleGamepadConnected);
      this.win.removeEventListener('gamepaddisconnected', this.handleGamepadDisconnected);
    }

    this.cancelEmulationRaf();
    this.cancelGamepadWatcher();
  }

  getRunState(): RuntimeRunState {
    return this.runState;
  }

  isBackgroundSuspended(): boolean {
    return this.backgroundSuspended;
  }

  isUserPaused(): boolean {
    return this.userPaused;
  }

  isModalOpen(): boolean {
    return this.modalOpen;
  }

  isEmulationRafActive(): boolean {
    return this.emulationRafId !== null;
  }

  isGamepadWatcherActive(): boolean {
    return this.gamepadTimerId !== null;
  }

  getStats(): RuntimeLifecycleStats {
    return {
      runState: this.runState,
      suspendCount: this.suspendCount,
      resumeCount: this.resumeCount,
      lastSuspendReason: this.lastSuspendReason,
      lastResumeReason: this.lastResumeReason,
      emulationRafActive: this.emulationRafId !== null,
      gamepadWatcherActive: this.gamepadTimerId !== null,
      gamepadWatcherIntervalMs: this.gamepadTimerIntervalMs,
      emulationTicks: this.emulationTicks,
    };
  }

  /**
   * Transitions into active gameplay (after ROM launch) or back to Library (`idle`).
   */
  setInGame(inGame: boolean, reason?: LifecycleTransitionReason): void {
    this.inGame = inGame;
    this.crashed = false;
    this.userPaused = false;
    if (inGame && this.doc.visibilityState === 'hidden') {
      this.backgroundSuspended = true;
    }
    this.transitionState(reason ?? (inGame ? 'launch' : 'exit-to-library'));
  }

  /**
   * Sets explicit user-initiated pause state (Pause button / Space key).
   */
  setUserPaused(paused: boolean, reason?: LifecycleTransitionReason): void {
    if (!this.inGame || this.crashed) {
      this.userPaused = paused;
      this.syncLoops();
      return;
    }
    this.userPaused = paused;
    this.transitionState(reason ?? (paused ? 'user-pause' : 'user-resume'));
  }

  /**
   * Tracks Settings modal open/closed state independently of `userPaused` so closing
   * Settings restores running playback ONLY if the game was not manually paused before.
   */
  setModalOpen(open: boolean): void {
    if (this.modalOpen === open) {
      this.syncLoops();
      return;
    }
    this.modalOpen = open;
    this.transitionState(open ? 'modal-open' : 'modal-close');
  }

  /**
   * Permanently halts emulation and timers for the crashed session until the user
   * exits to Library or launches a new ROM.
   */
  markCrashed(): void {
    this.crashed = true;
    this.userPaused = true;
    this.cancelEmulationRaf();
    this.cancelGamepadWatcher();
    this.transitionState('crash');
  }

  /**
   * Call when rewind starts or ends so rAF is scheduled on demand while paused
   * and cancelled immediately once rewind finishes.
   */
  notifyRewindActiveChange(): void {
    this.syncLoops();
  }

  /**
   * Call when gamepad connection or Settings remap capture state changes so
   * low-power polling starts/stops immediately.
   */
  notifyGamepadStateChange(): void {
    this.syncLoops();
  }

  suspendForBackground(reason: BackgroundSuspendReason): void {
    const prevState = this.runState;
    const wasSuspended = this.backgroundSuspended;
    this.backgroundSuspended = true;
    this.lastSuspendReason = reason;

    const rafCancelled = this.cancelEmulationRaf();
    const watcherCancelled = this.cancelGamepadWatcher();

    this.callbacks.onBackgroundSuspend(reason);

    const nextState = this.computeRunState();
    this.runState = nextState;

    if (!wasSuspended) {
      this.suspendCount += 1;
    }

    if (nextState !== prevState) {
      const audioLabel = this.callbacks.getAudioStateLabel?.() ?? 'unknown';
      this.callbacks.logLifecycle?.(
        `run_state: ${prevState} -> ${nextState} (reason=${reason}, rafCancelled=${rafCancelled}, watcherCancelled=${watcherCancelled}, audio=${audioLabel})`,
      );
      this.callbacks.onRunStateChange?.(nextState, prevState, reason);
    }
  }

  resumeFromBackground(reason: ForegroundResumeReason): void {
    if (this.doc.visibilityState !== 'visible') {
      return;
    }

    if (!this.backgroundSuspended) {
      this.callbacks.onGamepadPollOnce?.();
      this.syncLoops();
      return;
    }

    const prevState = this.runState;
    this.backgroundSuspended = false;
    this.lastResumeReason = reason;
    this.resumeCount += 1;

    const nextState = this.computeRunState();
    this.runState = nextState;

    const resumedToRunning = nextState === 'running';
    // Reset FramePacer & request audio resume BEFORE scheduling the first post-resume rAF.
    this.callbacks.onForegroundResume(reason, resumedToRunning);
    this.callbacks.onGamepadPollOnce?.();

    this.syncLoops();

    if (nextState !== prevState) {
      const audioLabel = this.callbacks.getAudioStateLabel?.() ?? 'unknown';
      this.callbacks.logLifecycle?.(
        `run_state: ${prevState} -> ${nextState} (reason=${reason}, pacerReset=${resumedToRunning}, audio=${audioLabel})`,
      );
      this.callbacks.onRunStateChange?.(nextState, prevState, reason);
    }
  }

  private computeRunState(): RuntimeRunState {
    if (this.crashed) return 'crashed';
    if (this.backgroundSuspended) return 'background_suspended';
    if (!this.inGame) return 'idle';
    if (this.userPaused || this.modalOpen) return 'paused';
    return 'running';
  }

  private transitionState(reason: LifecycleTransitionReason): void {
    const prevState = this.runState;
    const nextState = this.computeRunState();
    this.runState = nextState;

    const wasRafActive = this.emulationRafId !== null;
    this.syncLoops();
    const rafCancelled = wasRafActive && this.emulationRafId === null;

    if (nextState !== prevState) {
      const audioLabel = this.callbacks.getAudioStateLabel?.() ?? 'unknown';
      const detail =
        nextState === 'running'
          ? `reason=${reason}, rafActive=${this.emulationRafId !== null}, audio=${audioLabel}`
          : `reason=${reason}, rafCancelled=${rafCancelled}, audio=${audioLabel}`;
      this.callbacks.logLifecycle?.(`run_state: ${prevState} -> ${nextState} (${detail})`);
      this.callbacks.onRunStateChange?.(nextState, prevState, reason);
    }
  }

  private shouldRunEmulationRaf(): boolean {
    if (this.backgroundSuspended || this.doc.visibilityState !== 'visible') {
      return false;
    }
    if (this.runState === 'running') {
      return true;
    }
    if (this.runState === 'paused' && !this.modalOpen && this.callbacks.isRewinding()) {
      return true;
    }
    return false;
  }

  private desiredGamepadPollMs(): number | null {
    if (this.backgroundSuspended || this.doc.visibilityState !== 'visible') {
      return null;
    }
    if (this.emulationRafId !== null) {
      // Emulation rAF already polls the gamepad every frame.
      return null;
    }
    if (this.callbacks.isGamepadCapturing()) {
      return this.captureGamepadPollMs;
    }
    if (this.runState === 'paused' && !this.modalOpen && this.callbacks.isGamepadConnected()) {
      return this.pausedGamepadPollMs;
    }
    return null;
  }

  private syncLoops(): void {
    if (this.shouldRunEmulationRaf()) {
      this.startEmulationRaf();
    } else {
      this.cancelEmulationRaf();
    }

    const desiredMs = this.desiredGamepadPollMs();
    if (desiredMs === null) {
      this.cancelGamepadWatcher();
    } else if (this.gamepadTimerId === null || this.gamepadTimerIntervalMs !== desiredMs) {
      this.cancelGamepadWatcher();
      this.gamepadTimerIntervalMs = desiredMs;
      this.gamepadTimerId = this.setIntervalFn(this.onGamepadIntervalTick, desiredMs);
    }
  }

  private startEmulationRaf(): void {
    if (this.emulationRafId !== null) return;
    this.emulationRafId = this.rafFn(this.onEmulationFrame);
  }

  private cancelEmulationRaf(): boolean {
    if (this.emulationRafId === null) return false;
    const id = this.emulationRafId;
    this.emulationRafId = null;
    this.cancelRafFn(id);
    return true;
  }

  private cancelGamepadWatcher(): boolean {
    if (this.gamepadTimerId === null) return false;
    const id = this.gamepadTimerId;
    this.gamepadTimerId = null;
    this.gamepadTimerIntervalMs = null;
    this.clearIntervalFn(id);
    return true;
  }

  private readonly onEmulationFrame = (timestampMs: number): void => {
    this.emulationRafId = null;
    if (!this.shouldRunEmulationRaf()) {
      this.syncLoops();
      return;
    }

    this.emulationTicks += 1;
    this.callbacks.onEmulationTick(timestampMs);

    // Re-evaluate after tick in case the tick paused, crashed, or finished rewinding.
    this.syncLoops();
  };

  private readonly onGamepadIntervalTick = (): void => {
    if (this.desiredGamepadPollMs() === null) {
      this.cancelGamepadWatcher();
      return;
    }
    this.callbacks.onGamepadPollTick();
    // Re-evaluate in case button capture completed, gamepad disconnected, or R2 started rewind.
    this.syncLoops();
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.doc.visibilityState === 'hidden') {
      this.suspendForBackground('visibilitychange:hidden');
    } else {
      this.resumeFromBackground('visibilitychange:visible');
    }
  };

  private readonly handleFreeze = (): void => {
    this.suspendForBackground('freeze');
  };

  private readonly handleResume = (): void => {
    this.resumeFromBackground('resume');
  };

  private readonly handlePageHide = (): void => {
    this.suspendForBackground('pagehide');
  };

  private readonly handlePageShow = (): void => {
    this.resumeFromBackground('pageshow');
  };

  private readonly handleBlur = (): void => {
    this.suspendForBackground('blur');
  };

  private readonly handleFocus = (): void => {
    this.resumeFromBackground('focus');
  };

  private readonly handleBeforeUnload = (): void => {
    this.suspendForBackground('beforeunload');
  };

  private readonly handleGamepadConnected = (): void => {
    if (!this.backgroundSuspended && this.doc.visibilityState === 'visible') {
      this.callbacks.onGamepadPollOnce?.();
      this.syncLoops();
    }
  };

  private readonly handleGamepadDisconnected = (): void => {
    this.callbacks.onGamepadPollOnce?.();
    this.syncLoops();
  };
}
