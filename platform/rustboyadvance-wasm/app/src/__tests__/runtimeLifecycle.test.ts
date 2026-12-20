import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine } from '../audioEngine';
import { buildDebugInfoZip } from '../debugBundle';
import { DebugLogRing } from '../debugLog';
import { FastForwardController, stepEmulationTick, type EmulationStepTarget } from '../fastForwardController';
import { FramePacer } from '../framePacer';
import { FullscreenController } from '../fullscreenController';
import { RollingReplayBuffer } from '../replayBuffer';
import { RewindVisualEffectController } from '../rewindVisualEffect';
import {
  DEFAULT_CAPTURE_GAMEPAD_POLL_MS,
  DEFAULT_PAUSED_GAMEPAD_POLL_MS,
  type LifecycleDocumentLike,
  type LifecycleWindowLike,
  RuntimeLifecycleController,
} from '../runtimeLifecycle';
import { CanvasVideoRecorder } from '../videoRecorder';

interface MockDomHost {
  doc: LifecycleDocumentLike;
  win: LifecycleWindowLike;
  setVisibility(state: 'visible' | 'hidden'): void;
  emitDoc(type: string): void;
  emitWin(type: string): void;
}

function createMockDomHost(initialVisibility: 'visible' | 'hidden' = 'visible'): MockDomHost {
  let visibilityState: 'visible' | 'hidden' = initialVisibility;
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();

  const add = (map: Map<string, Set<() => void>>, type: string, fn: () => void) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  };
  const remove = (map: Map<string, Set<() => void>>, type: string, fn: () => void) => {
    map.get(type)?.delete(fn);
  };

  return {
    doc: {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (type, fn) => add(docListeners, type, fn),
      removeEventListener: (type, fn) => remove(docListeners, type, fn),
    },
    win: {
      addEventListener: (type, fn) => add(winListeners, type, fn),
      removeEventListener: (type, fn) => remove(winListeners, type, fn),
    },
    setVisibility(state) {
      visibilityState = state;
    },
    emitDoc(type) {
      for (const fn of [...(docListeners.get(type) ?? [])]) {
        fn();
      }
    },
    emitWin(type) {
      for (const fn of [...(winListeners.get(type) ?? [])]) {
        fn();
      }
    },
  };
}

/**
 * Deterministic fake rAF scheduler driven by Vitest fake timers (16ms ~ 60 Hz).
 */
function createFakeRafScheduler() {
  let nextId = 1;
  const pending = new Map<number, ReturnType<typeof setTimeout>>();
  const requestSpy = vi.fn((cb: (ts: number) => void): number => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      cb(Date.now());
    }, 16);
    pending.set(id, timer);
    return id;
  });
  const cancelSpy = vi.fn((id: number): void => {
    const timer = pending.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      pending.delete(id);
    }
  });
  return {
    requestAnimationFrame: requestSpy,
    cancelAnimationFrame: cancelSpy,
    pendingCount: () => pending.size,
  };
}

function createFakeEmulator(): EmulationStepTarget & {
  steppedFrames: number;
  renderedFrames: number;
  lastPressedMask: number;
} {
  const emu = {
    steppedFrames: 0,
    renderedFrames: 0,
    lastPressedMask: 0,
    setPressedKeys(mask: number) {
      emu.lastPressedMask = mask;
    },
    stepFrame() {
      emu.steppedFrames += 1;
    },
    renderFrame() {
      emu.renderedFrames += 1;
    },
    saveState() {
      return new Uint8Array([1, 2, 3, 4]);
    },
    collectAudioSamples() {
      return new Float32Array([0.1, -0.1, 0.1, -0.1]);
    },
    discardAudioSamples: vi.fn(),
  };
  return emu;
}

describe('RuntimeLifecycleController (iPhone thermal/battery background hard-stop)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('hard-stops rAF, audio, and emulation on visibilitychange:hidden and resets FramePacer with zero catch-up burst after 10 minutes hidden', () => {
    const host = createMockDomHost('visible');
    const raf = createFakeRafScheduler();
    const emu = createFakeEmulator();
    const pacer = new FramePacer();
    const replayBuffer = new RollingReplayBuffer();
    const debugLog = new DebugLogRing();

    const audioSuspend = vi.fn();
    const audioResume = vi.fn();
    let audioState = 'running';

    const lifecycle = new RuntimeLifecycleController({
      doc: host.doc,
      win: host.win,
      requestAnimationFrame: raf.requestAnimationFrame,
      cancelAnimationFrame: raf.cancelAnimationFrame,
      callbacks: {
        onEmulationTick: (ts) => {
          stepEmulationTick({
            emulator: emu,
            replayBuffer,
            pacer,
            timestampMs: ts,
            pressedMask: 0,
            fastForwardActive: false,
            fastForwardSpeed: 3,
            audioRunning: audioState === 'running',
            pushAudioSamples: () => {},
          });
        },
        onGamepadPollTick: vi.fn(),
        onBackgroundSuspend: () => {
          audioSuspend();
          audioState = 'suspended';
        },
        onForegroundResume: (_reason, resumedToRunning) => {
          pacer.reset();
          if (resumedToRunning) {
            audioResume();
            audioState = 'running';
          }
        },
        isRewinding: () => false,
        isGamepadConnected: () => false,
        isGamepadCapturing: () => false,
        getAudioStateLabel: () => audioState,
        logLifecycle: (msg) => debugLog.logLifecycle(msg),
      },
    });

    lifecycle.attach();

    // Library screen (idle): ZERO rAF or timers over 60s.
    expect(lifecycle.getRunState()).toBe('idle');
    expect(raf.pendingCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(emu.steppedFrames).toBe(0);
    expect(raf.requestAnimationFrame).not.toHaveBeenCalled();

    // Launch ROM -> running.
    lifecycle.setInGame(true, 'launch');
    expect(lifecycle.getRunState()).toBe('running');
    expect(raf.pendingCount()).toBe(1);

    vi.advanceTimersByTime(160); // ~10 frames
    expect(emu.steppedFrames).toBeGreaterThanOrEqual(8);
    const framesBeforeHide = emu.steppedFrames;

    // Background via visibilitychange:hidden -> immediate rAF cancel + audio suspend.
    host.setVisibility('hidden');
    host.emitDoc('visibilitychange');

    expect(lifecycle.getRunState()).toBe('background_suspended');
    expect(raf.cancelAnimationFrame).toHaveBeenCalled();
    expect(raf.pendingCount()).toBe(0);
    expect(lifecycle.isEmulationRafActive()).toBe(false);
    expect(lifecycle.isGamepadWatcherActive()).toBe(false);
    expect(audioSuspend).toHaveBeenCalledTimes(1);

    // Simulate 10 minutes hidden in background -> strictly ZERO frames advance, ZERO rAFs fired.
    const rafCallsAtHide = raf.requestAnimationFrame.mock.calls.length;
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(emu.steppedFrames).toBe(framesBeforeHide);
    expect(raf.requestAnimationFrame.mock.calls.length).toBe(rafCallsAtHide);

    // Return to foreground -> FramePacer reset BEFORE first tick -> exactly 1 frame, no catch-up burst!
    host.setVisibility('visible');
    host.emitDoc('visibilitychange');

    expect(lifecycle.getRunState()).toBe('running');
    expect(audioResume).toHaveBeenCalledTimes(1);
    expect(raf.pendingCount()).toBe(1);

    vi.advanceTimersByTime(16);
    expect(emu.steppedFrames).toBe(framesBeforeHide + 1);

    // Debug log captured structured transitions.
    const logMessages = debugLog.getEntries().map((e) => e.message);
    expect(logMessages.some((m) => m.includes('run_state: idle -> running'))).toBe(true);
    expect(
      logMessages.some((m) =>
        m.includes('run_state: running -> background_suspended (reason=visibilitychange:hidden'),
      ),
    ).toBe(true);
    expect(
      logMessages.some((m) =>
        m.includes('run_state: background_suspended -> running (reason=visibilitychange:visible, pacerReset=true'),
      ),
    ).toBe(true);

    lifecycle.destroy();
  });

  it('hard-stops on pagehide, blur, freeze, and beforeunload and resumes cleanly on pageshow, focus, and resume (only when visible)', () => {
    const host = createMockDomHost('visible');
    const raf = createFakeRafScheduler();
    const onTick = vi.fn();
    const onSuspend = vi.fn();
    const onResume = vi.fn();

    const lifecycle = new RuntimeLifecycleController({
      doc: host.doc,
      win: host.win,
      requestAnimationFrame: raf.requestAnimationFrame,
      cancelAnimationFrame: raf.cancelAnimationFrame,
      callbacks: {
        onEmulationTick: onTick,
        onGamepadPollTick: vi.fn(),
        onBackgroundSuspend: onSuspend,
        onForegroundResume: onResume,
        isRewinding: () => false,
        isGamepadConnected: () => true,
        isGamepadCapturing: () => false,
      },
    });

    lifecycle.attach();
    lifecycle.setInGame(true, 'launch');
    vi.advanceTimersByTime(48);
    expect(onTick).toHaveBeenCalledTimes(3);

    // 1. blur -> focus (e.g. Control Center / App Switcher peek while visibility stays 'visible')
    host.emitWin('blur');
    expect(lifecycle.getRunState()).toBe('background_suspended');
    expect(raf.pendingCount()).toBe(0);
    expect(lifecycle.isGamepadWatcherActive()).toBe(false);
    expect(onSuspend).toHaveBeenLastCalledWith('blur');

    onTick.mockClear();
    vi.advanceTimersByTime(120_000);
    expect(onTick).not.toHaveBeenCalled();

    host.emitWin('focus');
    expect(lifecycle.getRunState()).toBe('running');
    expect(onResume).toHaveBeenLastCalledWith('focus', true);
    vi.advanceTimersByTime(16);
    expect(onTick).toHaveBeenCalledTimes(1);

    // 2. pagehide -> pageshow
    host.emitWin('pagehide');
    expect(lifecycle.getRunState()).toBe('background_suspended');
    expect(raf.pendingCount()).toBe(0);
    onTick.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(onTick).not.toHaveBeenCalled();

    // Stray pageshow while still hidden MUST NOT resume!
    host.setVisibility('hidden');
    host.emitWin('pageshow');
    expect(lifecycle.getRunState()).toBe('background_suspended');
    expect(raf.pendingCount()).toBe(0);

    host.setVisibility('visible');
    host.emitWin('pageshow');
    expect(lifecycle.getRunState()).toBe('running');
    vi.advanceTimersByTime(16);
    expect(onTick).toHaveBeenCalledTimes(1);

    // 3. freeze -> resume (Page Lifecycle API)
    host.emitDoc('freeze');
    expect(lifecycle.getRunState()).toBe('background_suspended');
    expect(raf.pendingCount()).toBe(0);
    onTick.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(onTick).not.toHaveBeenCalled();

    host.emitDoc('resume');
    expect(lifecycle.getRunState()).toBe('running');
    vi.advanceTimersByTime(16);
    expect(onTick).toHaveBeenCalledTimes(1);

    // 4. beforeunload
    host.emitWin('beforeunload');
    expect(lifecycle.getRunState()).toBe('background_suspended');
    expect(raf.pendingCount()).toBe(0);
    expect(onSuspend).toHaveBeenLastCalledWith('beforeunload');

    lifecycle.destroy();
  });

  it('cancels emulation rAF while paused, in Settings modal, and on Library, and never unpauses a manually paused game on foreground return', () => {
    const host = createMockDomHost('visible');
    const raf = createFakeRafScheduler();
    const onTick = vi.fn();
    const onResume = vi.fn();

    const lifecycle = new RuntimeLifecycleController({
      doc: host.doc,
      win: host.win,
      requestAnimationFrame: raf.requestAnimationFrame,
      cancelAnimationFrame: raf.cancelAnimationFrame,
      callbacks: {
        onEmulationTick: onTick,
        onGamepadPollTick: vi.fn(),
        onBackgroundSuspend: vi.fn(),
        onForegroundResume: onResume,
        isRewinding: () => false,
        isGamepadConnected: () => false,
        isGamepadCapturing: () => false,
      },
    });

    lifecycle.attach();
    lifecycle.setInGame(true, 'launch');
    vi.advanceTimersByTime(32);
    expect(onTick).toHaveBeenCalledTimes(2);

    // Manual pause cancels rAF completely (0 Hz with no gamepad).
    lifecycle.setUserPaused(true, 'user-pause');
    expect(lifecycle.getRunState()).toBe('paused');
    expect(raf.pendingCount()).toBe(0);
    expect(lifecycle.isGamepadWatcherActive()).toBe(false);

    onTick.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(onTick).not.toHaveBeenCalled();

    // Background and return while manually paused -> MUST stay paused!
    host.setVisibility('hidden');
    host.emitDoc('visibilitychange');
    expect(lifecycle.getRunState()).toBe('background_suspended');

    host.setVisibility('visible');
    host.emitDoc('visibilitychange');
    expect(lifecycle.getRunState()).toBe('paused');
    expect(onResume).toHaveBeenLastCalledWith('visibilitychange:visible', false);
    expect(raf.pendingCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(onTick).not.toHaveBeenCalled();

    // Open & close Settings modal while manually paused -> MUST stay paused!
    lifecycle.setModalOpen(true);
    expect(lifecycle.getRunState()).toBe('paused');
    lifecycle.setModalOpen(false);
    expect(lifecycle.getRunState()).toBe('paused');
    expect(raf.pendingCount()).toBe(0);

    // User resumes -> running again.
    lifecycle.setUserPaused(false, 'user-resume');
    expect(lifecycle.getRunState()).toBe('running');
    expect(raf.pendingCount()).toBe(1);

    // Open Settings modal while running -> pauses & cancels rAF.
    lifecycle.setModalOpen(true);
    expect(lifecycle.getRunState()).toBe('paused');
    expect(raf.pendingCount()).toBe(0);

    // Background & return while Settings modal is open -> MUST stay paused!
    host.setVisibility('hidden');
    host.emitDoc('visibilitychange');
    host.setVisibility('visible');
    host.emitDoc('visibilitychange');
    expect(lifecycle.getRunState()).toBe('paused');
    expect(raf.pendingCount()).toBe(0);

    // Closing Settings modal restores running because user had NOT manually paused.
    lifecycle.setModalOpen(false);
    expect(lifecycle.getRunState()).toBe('running');
    expect(raf.pendingCount()).toBe(1);

    // Exit to Library -> idle, zero rAF, zero timers.
    lifecycle.setInGame(false, 'exit-to-library');
    expect(lifecycle.getRunState()).toBe('idle');
    expect(raf.pendingCount()).toBe(0);
    onTick.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(onTick).not.toHaveBeenCalled();

    lifecycle.destroy();
  });

  it('schedules on-demand rAF only while actively rewinding when paused and uses bounded 0 Hz / 10 Hz / 20 Hz gamepad polling', () => {
    const host = createMockDomHost('visible');
    const raf = createFakeRafScheduler();
    const onTick = vi.fn();
    const onGamepadPoll = vi.fn();
    const onGamepadPollOnce = vi.fn();

    let rewinding = false;
    let gamepadConnected = true;
    let gamepadCapturing = false;

    const lifecycle = new RuntimeLifecycleController({
      doc: host.doc,
      win: host.win,
      requestAnimationFrame: raf.requestAnimationFrame,
      cancelAnimationFrame: raf.cancelAnimationFrame,
      callbacks: {
        onEmulationTick: onTick,
        onGamepadPollTick: onGamepadPoll,
        onGamepadPollOnce,
        onBackgroundSuspend: vi.fn(),
        onForegroundResume: vi.fn(),
        isRewinding: () => rewinding,
        isGamepadConnected: () => gamepadConnected,
        isGamepadCapturing: () => gamepadCapturing,
      },
    });

    lifecycle.attach();

    // Library screen with gamepad connected: 0 Hz idle polling (event-driven only!).
    expect(lifecycle.isEmulationRafActive()).toBe(false);
    expect(lifecycle.isGamepadWatcherActive()).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(onGamepadPoll).not.toHaveBeenCalled();

    // Gamepad connect event triggers one-shot poll.
    host.emitWin('gamepadconnected');
    expect(onGamepadPollOnce).toHaveBeenCalledTimes(1);

    // Settings button remap capture on Library: bounded 20 Hz (50ms) timer ONLY while visible.
    gamepadCapturing = true;
    lifecycle.notifyGamepadStateChange();
    expect(lifecycle.isGamepadWatcherActive()).toBe(true);
    expect(lifecycle.getStats().gamepadWatcherIntervalMs).toBe(DEFAULT_CAPTURE_GAMEPAD_POLL_MS);
    vi.advanceTimersByTime(DEFAULT_CAPTURE_GAMEPAD_POLL_MS * 3);
    expect(onGamepadPoll).toHaveBeenCalledTimes(3);

    // Capture ends -> immediately back to 0 Hz.
    gamepadCapturing = false;
    lifecycle.notifyGamepadStateChange();
    expect(lifecycle.isGamepadWatcherActive()).toBe(false);

    // Launch ROM and pause with gamepad connected: bounded 10 Hz (100ms) watcher, 0 rAF.
    lifecycle.setInGame(true, 'launch');
    lifecycle.setUserPaused(true, 'user-pause');
    expect(lifecycle.isEmulationRafActive()).toBe(false);
    expect(lifecycle.isGamepadWatcherActive()).toBe(true);
    expect(lifecycle.getStats().gamepadWatcherIntervalMs).toBe(DEFAULT_PAUSED_GAMEPAD_POLL_MS);

    onGamepadPoll.mockClear();
    vi.advanceTimersByTime(DEFAULT_PAUSED_GAMEPAD_POLL_MS * 5);
    expect(onGamepadPoll).toHaveBeenCalledTimes(5);

    // Start rewind while paused -> emulation rAF wakes on demand, paused gamepad timer cancels.
    rewinding = true;
    lifecycle.notifyRewindActiveChange();
    expect(lifecycle.isEmulationRafActive()).toBe(true);
    expect(lifecycle.isGamepadWatcherActive()).toBe(false);
    vi.advanceTimersByTime(32);
    expect(onTick).toHaveBeenCalledTimes(2);

    // Commit rewind while still paused -> emulation rAF immediately cancels, 10 Hz watcher returns.
    rewinding = false;
    lifecycle.notifyRewindActiveChange();
    expect(lifecycle.isEmulationRafActive()).toBe(false);
    expect(lifecycle.isGamepadWatcherActive()).toBe(true);

    // Blur -> 0 Hz (both rAF and interval cancelled).
    host.emitWin('blur');
    expect(lifecycle.isEmulationRafActive()).toBe(false);
    expect(lifecycle.isGamepadWatcherActive()).toBe(false);
    onGamepadPoll.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(onGamepadPoll).not.toHaveBeenCalled();

    // Return to foreground, then disconnect gamepad -> 0 Hz while paused.
    host.emitWin('focus');
    expect(lifecycle.isGamepadWatcherActive()).toBe(true);
    gamepadConnected = false;
    host.emitWin('gamepaddisconnected');
    expect(lifecycle.isGamepadWatcherActive()).toBe(false);

    lifecycle.destroy();
  });

  it('cleans up rewind B&W effect, fast-forward, inputs, fullscreen timer, video recorder, audio, and records lifecycle diagnostics in debug bundle', async () => {
    const host = createMockDomHost('visible');
    const raf = createFakeRafScheduler();
    const debugLog = new DebugLogRing();
    const fastForward = new FastForwardController({ speed: 3 });
    fastForward.setContext({ inGame: true, paused: false, modalOpen: false, rewinding: false });
    fastForward.setSource('gamepad', true);
    fastForward.toggleSource('hudButton');
    expect(fastForward.isActive()).toBe(true);

    // Mock rewind visual effect targets
    const classes = new Set<string>();
    const classList = {
      toggle: (token: string, force?: boolean) => {
        if (force) classes.add(token);
        else classes.delete(token);
      },
    };
    const rewindVisual = new RewindVisualEffectController(
      { bezel: { classList }, canvas: { classList }, overlay: { classList } },
      { rewindEnabled: true, effectEnabled: true },
    );
    rewindVisual.sync({ rewinding: true });
    expect(rewindVisual.isActive()).toBe(true);

    // Mock FullscreenController with active 5s auto-hide timer
    const fullscreen = new FullscreenController({
      adapter: {
        isSupported: () => false,
        isNativeFullscreen: () => false,
        requestFullscreen: async () => {},
        exitFullscreen: async () => {},
      },
      isIosDevice: true,
    });
    fullscreen.updateConditions({ inGame: true, isLandscape: true, gamepadConnected: true });
    await fullscreen.enter();
    fullscreen.handleUserTap();
    expect(fullscreen.getState().overlayVisible).toBe(true);

    // Mock CanvasVideoRecorder actively recording
    const stopTrack = vi.fn();
    const fakeStream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
    const fakeCanvas = { captureStream: vi.fn(() => fakeStream) } as unknown as HTMLCanvasElement;
    class MockMediaRecorder {
      static isTypeSupported = (mime: string) => mime === 'video/webm;codecs=vp8';
      state: RecordingState = 'inactive';
      ondataavailable: ((ev: BlobEvent) => void) | null = null;
      onstop: ((ev: Event) => void) | null = null;
      start(): void {
        this.state = 'recording';
      }
      stop(): void {
        this.state = 'inactive';
        this.onstop?.(new Event('stop'));
      }
    }
    const videoRecorder = new CanvasVideoRecorder(
      fakeCanvas,
      MockMediaRecorder as unknown as typeof MediaRecorder,
    );
    expect(videoRecorder.start(60)).toEqual({ ok: true });
    expect(videoRecorder.isRecording()).toBe(true);

    // Mock AudioEngine in running state
    const audio = new AudioEngine();
    const ctxSuspend = vi.fn(async () => {
      internalAudio.ctx.state = 'suspended';
    });
    const internalAudio = audio as unknown as {
      ctx: { state: string; suspend: typeof ctxSuspend; resume: () => Promise<void> };
    };
    internalAudio.ctx = {
      state: 'running',
      suspend: ctxSuspend,
      resume: vi.fn(async () => {
        internalAudio.ctx.state = 'running';
      }),
    };
    audio.onRawStateTransition((prev, next) => {
      debugLog.logLifecycle(`audio_state: ${prev} -> ${next}`);
    });

    let rewinding = true;
    let inputsCleared = false;
    let saveFlushed = false;

    const lifecycle = new RuntimeLifecycleController({
      doc: host.doc,
      win: host.win,
      requestAnimationFrame: raf.requestAnimationFrame,
      cancelAnimationFrame: raf.cancelAnimationFrame,
      callbacks: {
        onEmulationTick: vi.fn(),
        onGamepadPollTick: vi.fn(),
        onBackgroundSuspend: (reason) => {
          fullscreen.cancelAutoHideTimer();
          rewinding = false;
          rewindVisual.reset(reason === 'visibilitychange:hidden' ? 'visibility-hidden' : reason);
          fastForward.clearAll();
          inputsCleared = true;
          saveFlushed = true;
          if (videoRecorder.isRecording()) {
            void videoRecorder.stopAndCollect();
          }
          void audio.suspend();
        },
        onForegroundResume: () => {},
        isRewinding: () => rewinding,
        isGamepadConnected: () => true,
        isGamepadCapturing: () => false,
        getAudioStateLabel: () => audio.getRawContextState(),
        logLifecycle: (msg) => debugLog.logLifecycle(msg),
      },
    });

    lifecycle.attach();
    lifecycle.setInGame(true, 'launch');

    // Trigger background suspension.
    host.setVisibility('hidden');
    host.emitDoc('visibilitychange');

    expect(rewinding).toBe(false);
    expect(rewindVisual.isActive()).toBe(false);
    expect(classes.size).toBe(0);
    expect(fastForward.isActive()).toBe(false);
    expect(fastForward.isRequested()).toBe(false);
    expect(inputsCleared).toBe(true);
    expect(saveFlushed).toBe(true);
    expect(videoRecorder.isRecording()).toBe(false);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(ctxSuspend).toHaveBeenCalledTimes(1);

    // Fullscreen 5s hideTimer was cancelled -> advancing 10s in background does NOT hide overlay.
    vi.advanceTimersByTime(10_000);
    expect(fullscreen.getState().overlayVisible).toBe(true);

    // Verify lifecycle stats serialize cleanly into debug ZIP bundle.
    const stats = lifecycle.getStats();
    const zipBytes = await buildDebugInfoZip({
      capturedAtIso: '2026-12-20T12:00:10.000Z',
      rom: { title: 'TEST', gameCode: 'TEST', sha256: 'a'.repeat(64), sizeBytes: 1024 },
      env: {
        emulatorVersion: '0.2.0',
        gitSha: 'abc1234',
        userAgent: 'Test',
        platform: 'iPhone',
        viewportWidth: 852,
        viewportHeight: 393,
        devicePixelRatio: 3,
        orientation: 'landscape',
        standalonePwa: true,
        fullscreenActive: true,
        fullscreenPlatformMode: 'ios-immersive',
        gamepads: [],
        sessionStartedAtIso: '2026-12-20T12:00:00.000Z',
      },
      replayStats: new RollingReplayBuffer().getStats(),
      keyframes: [],
      inputLog: null,
      screenshots: [],
      dumps: {
        latestState: null,
        saveBackup: null,
        cpuJson: null,
        ppuJson: null,
        apuJson: null,
        summaryText: null,
        iwram: null,
        ewram: null,
        vram: null,
        oam: null,
        palette: null,
        framebufferSha256: null,
        latestRgb24: null,
        captureErrors: [],
      },
      logs: debugLog.getEntries(),
      crash: null,
      lifecycle: {
        runState: stats.runState,
        suspendCount: stats.suspendCount,
        resumeCount: stats.resumeCount,
        lastSuspendReason: stats.lastSuspendReason,
        lastResumeReason: stats.lastResumeReason,
        audioState: audio.getRawContextState(),
      },
    });
    expect(zipBytes.byteLength).toBeGreaterThan(100);
    expect(stats.suspendCount).toBe(1);
    expect(stats.lastSuspendReason).toBe('visibilitychange:hidden');

    lifecycle.destroy();
  });

  it('never restarts emulation after markCrashed() even across background/foreground round-trips', () => {
    const host = createMockDomHost('visible');
    const raf = createFakeRafScheduler();
    const onTick = vi.fn();

    const lifecycle = new RuntimeLifecycleController({
      doc: host.doc,
      win: host.win,
      requestAnimationFrame: raf.requestAnimationFrame,
      cancelAnimationFrame: raf.cancelAnimationFrame,
      callbacks: {
        onEmulationTick: onTick,
        onGamepadPollTick: vi.fn(),
        onBackgroundSuspend: vi.fn(),
        onForegroundResume: vi.fn(),
        isRewinding: () => false,
        isGamepadConnected: () => true,
        isGamepadCapturing: () => false,
      },
    });

    lifecycle.attach();
    lifecycle.setInGame(true, 'launch');
    lifecycle.markCrashed();

    expect(lifecycle.getRunState()).toBe('crashed');
    expect(raf.pendingCount()).toBe(0);
    expect(lifecycle.isGamepadWatcherActive()).toBe(false);

    host.setVisibility('hidden');
    host.emitDoc('visibilitychange');
    host.setVisibility('visible');
    host.emitDoc('visibilitychange');
    host.emitWin('focus');
    host.emitWin('pageshow');
    host.emitDoc('resume');

    expect(lifecycle.getRunState()).toBe('crashed');
    expect(raf.pendingCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(onTick).not.toHaveBeenCalled();

    lifecycle.destroy();
  });
});
