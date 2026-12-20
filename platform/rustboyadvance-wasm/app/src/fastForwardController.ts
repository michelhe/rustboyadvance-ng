import {
  DEFAULT_UNLIMITED_BUDGET_MS,
  DEFAULT_UNLIMITED_MAX_FRAMES,
  type FramePacer,
} from './framePacer';
import type { RollingReplayBuffer } from './replayBuffer';

export type FastForwardSpeed = 2 | 3 | 4 | 'unlimited';

export const DEFAULT_FAST_FORWARD_SPEED: FastForwardSpeed = 3;

export type FastForwardHoldSource = 'gamepad' | 'keyboardHold' | 'touch';
export type FastForwardToggleSource = 'keyboardToggle' | 'hudButton';
export type FastForwardSource = FastForwardHoldSource | FastForwardToggleSource;

export type EmulationEffectiveMode = 'rewind' | 'library' | 'paused' | 'fast-forward' | 'normal';

export interface FastForwardSourcesState {
  gamepad: boolean;
  keyboardHold: boolean;
  keyboardToggle: boolean;
  touch: boolean;
  hudButton: boolean;
}

export interface FastForwardContext {
  inGame: boolean;
  paused: boolean;
  modalOpen: boolean;
  rewinding: boolean;
}

export interface FastForwardStatus {
  active: boolean;
  requested: boolean;
  effectiveMode: EmulationEffectiveMode;
  speed: FastForwardSpeed;
  badgeText: string;
  pillText: string;
  sources: FastForwardSourcesState;
  context: FastForwardContext;
}

export function normalizeFastForwardSpeed(raw: unknown): FastForwardSpeed {
  if (raw === 'unlimited') return 'unlimited';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const floored = Math.floor(raw);
    if (floored === 2 || floored === 3 || floored === 4) {
      return floored;
    }
  }
  return DEFAULT_FAST_FORWARD_SPEED;
}

export function parseFastForwardSpeedSelectValue(raw: string): FastForwardSpeed {
  if (raw === 'unlimited') return 'unlimited';
  return normalizeFastForwardSpeed(Number(raw));
}

export function formatFastForwardSpeedBadge(speed: FastForwardSpeed): string {
  return speed === 'unlimited' ? 'MAX' : `${speed}x`;
}

export function formatFastForwardPillText(speed: FastForwardSpeed): string {
  return `\u00BB FF ${formatFastForwardSpeedBadge(speed)}`;
}

export interface FastForwardControllerOptions {
  speed?: FastForwardSpeed;
  onStatusChange?: (status: FastForwardStatus, prevActive: boolean) => void;
}

/**
 * Dedicated Fast-Forward state controller with explicit multi-source tracking and
 * deterministic precedence:
 *
 *   Rewind > Pause / Menu / Library > Fast-Forward > Normal
 *
 * Tracks hold sources (`gamepad`, `keyboardHold`, `touch`) and toggle sources
 * (`keyboardToggle`, `hudButton`) independently so simultaneous inputs never clobber
 * each other and lifecycle/disconnect events clear all hold sources cleanly with zero
 * stuck states.
 */
export class FastForwardController {
  private speed: FastForwardSpeed;
  private readonly onStatusChange?: (status: FastForwardStatus, prevActive: boolean) => void;

  private readonly sources: FastForwardSourcesState = {
    gamepad: false,
    keyboardHold: false,
    keyboardToggle: false,
    touch: false,
    hudButton: false,
  };

  private readonly context: FastForwardContext = {
    inGame: false,
    paused: false,
    modalOpen: false,
    rewinding: false,
  };

  private active = false;

  constructor(options: FastForwardControllerOptions = {}) {
    this.speed = normalizeFastForwardSpeed(options.speed ?? DEFAULT_FAST_FORWARD_SPEED);
    this.onStatusChange = options.onStatusChange;
  }

  getSpeed(): FastForwardSpeed {
    return this.speed;
  }

  setSpeed(speed: FastForwardSpeed): void {
    const next = normalizeFastForwardSpeed(speed);
    if (this.speed === next) return;
    this.speed = next;
    this.emit(this.active);
  }

  getSources(): FastForwardSourcesState {
    return { ...this.sources };
  }

  getContext(): FastForwardContext {
    return { ...this.context };
  }

  isRequested(): boolean {
    const s = this.sources;
    return s.gamepad || s.keyboardHold || s.keyboardToggle || s.touch || s.hudButton;
  }

  isToggleActive(): boolean {
    return this.sources.keyboardToggle || this.sources.hudButton;
  }

  isHoldActive(): boolean {
    return this.sources.gamepad || this.sources.keyboardHold || this.sources.touch;
  }

  getEffectiveMode(): EmulationEffectiveMode {
    if (this.context.rewinding) return 'rewind';
    if (!this.context.inGame) return 'library';
    if (this.context.paused || this.context.modalOpen) return 'paused';
    if (this.isRequested()) return 'fast-forward';
    return 'normal';
  }

  isActive(): boolean {
    return this.getEffectiveMode() === 'fast-forward';
  }

  getStatus(): FastForwardStatus {
    const effectiveMode = this.getEffectiveMode();
    return {
      active: effectiveMode === 'fast-forward',
      requested: this.isRequested(),
      effectiveMode,
      speed: this.speed,
      badgeText: formatFastForwardSpeedBadge(this.speed),
      pillText: formatFastForwardPillText(this.speed),
      sources: { ...this.sources },
      context: { ...this.context },
    };
  }

  setSource(source: FastForwardSource, active: boolean): boolean {
    if (this.sources[source] === active) return this.active;
    const prevActive = this.active;
    this.sources[source] = active;
    this.recomputeAndEmit(prevActive);
    return this.active;
  }

  /**
   * Toggles a latched fast-forward source (`keyboardToggle` / `hudButton`).
   * If either toggle source is currently latched on, clears both toggles so Tab
   * and the HUD button interoperate smoothly without fighting each other.
   */
  toggleSource(source: FastForwardToggleSource): boolean {
    const prevActive = this.active;
    if (this.sources.keyboardToggle || this.sources.hudButton) {
      this.sources.keyboardToggle = false;
      this.sources.hudButton = false;
    } else {
      this.sources[source] = true;
    }
    this.recomputeAndEmit(prevActive);
    return this.active;
  }

  setContext(patch: Partial<FastForwardContext>): boolean {
    const prevActive = this.active;
    let changed = false;
    for (const key of ['inGame', 'paused', 'modalOpen', 'rewinding'] as const) {
      if (patch[key] !== undefined && this.context[key] !== patch[key]) {
        this.context[key] = patch[key]!;
        changed = true;
      }
    }
    if (!changed) return this.active;
    this.recomputeAndEmit(prevActive);
    return this.active;
  }

  /**
   * Clears all momentary hold sources (`gamepad`, `keyboardHold`, `touch`).
   * Used on blur, visibilitychange(hidden), pagehide, pause, modal open, and
   * gamepad/pointer cancellation so momentary fast-forward can never stick.
   */
  clearHoldSources(): void {
    if (!this.sources.gamepad && !this.sources.keyboardHold && !this.sources.touch) {
      return;
    }
    const prevActive = this.active;
    this.sources.gamepad = false;
    this.sources.keyboardHold = false;
    this.sources.touch = false;
    this.recomputeAndEmit(prevActive);
  }

  /**
   * Clears every fast-forward source (both holds and toggles).
   * Used on ROM launch, exit to library, soft reset, and crash teardown.
   */
  clearAll(): void {
    if (!this.isRequested()) return;
    const prevActive = this.active;
    this.sources.gamepad = false;
    this.sources.keyboardHold = false;
    this.sources.keyboardToggle = false;
    this.sources.touch = false;
    this.sources.hudButton = false;
    this.recomputeAndEmit(prevActive);
  }

  private recomputeAndEmit(prevActive: boolean): void {
    this.active = this.getEffectiveMode() === 'fast-forward';
    this.emit(prevActive);
  }

  private emit(prevActive: boolean): void {
    this.onStatusChange?.(this.getStatus(), prevActive);
  }
}

export interface EmulationStepTarget {
  setPressedKeys(mask: number): void;
  stepFrame(): void;
  renderFrame(): void;
  saveState(): Uint8Array;
  getFramebufferRgb24?(): Uint8Array;
  collectAudioSamples(): Float32Array;
  discardAudioSamples(): void;
}

export interface StepEmulationTickParams {
  emulator: EmulationStepTarget;
  replayBuffer: RollingReplayBuffer;
  pacer: FramePacer;
  timestampMs: number;
  pressedMask: number;
  fastForwardActive: boolean;
  fastForwardSpeed: FastForwardSpeed;
  audioRunning: boolean;
  pushAudioSamples: (samples: Float32Array) => void;
  unlimitedBudgetMs?: number;
  unlimitedMaxFrames?: number;
  now?: () => number;
}

export interface StepEmulationTickResult {
  framesStepped: number;
  rendered: boolean;
}

/**
 * Steps one rAF tick of GBA emulation while preserving frame-accurate deterministic
 * replay buffer recording (every stepped frame logs its 10-bit input mask and respects
 * keyframe cadence) and skipping intermediate canvas renders & audio chunks during
 * fast-forward (`2x`/`3x`/`4x` paced or `unlimited` time-budgeted).
 */
export function stepEmulationTick(params: StepEmulationTickParams): StepEmulationTickResult {
  const {
    emulator,
    replayBuffer,
    pacer,
    timestampMs,
    pressedMask,
    fastForwardActive,
    fastForwardSpeed,
    audioRunning,
    pushAudioSamples,
  } = params;
  const now = params.now ?? (() => performance.now());

  emulator.setPressedKeys(pressedMask);

  const stepOneFrame = () => {
    if (replayBuffer.shouldCaptureKeyframe()) {
      const t0 = now();
      const stateBytes = emulator.saveState();
      replayBuffer.recordKeyframe(stateBytes, Math.max(0, now() - t0));
    }
    replayBuffer.recordFrameInput(pressedMask);
    emulator.stepFrame();
    if (emulator.getFramebufferRgb24 && replayBuffer.shouldCaptureScreenshot()) {
      replayBuffer.recordScreenshot(emulator.getFramebufferRgb24());
    }
    if (fastForwardActive) {
      // During fast-forward, AudioEngine is smoothly ramp-muted; discard every frame's
      // samples so ring buffers stay empty and exit back to 1x is pop-free.
      emulator.discardAudioSamples();
    } else if (audioRunning) {
      const samples = emulator.collectAudioSamples();
      pushAudioSamples(samples);
    } else {
      emulator.discardAudioSamples();
    }
  };

  let framesStepped = 0;
  if (fastForwardActive && fastForwardSpeed === 'unlimited') {
    framesStepped = pacer.runUnlimitedTick(timestampMs, stepOneFrame, {
      budgetMs: params.unlimitedBudgetMs ?? DEFAULT_UNLIMITED_BUDGET_MS,
      maxFrames: params.unlimitedMaxFrames ?? DEFAULT_UNLIMITED_MAX_FRAMES,
      now,
    });
  } else {
    const speed: number =
      fastForwardActive && fastForwardSpeed !== 'unlimited' ? fastForwardSpeed : 1;
    const frames = pacer.tick(timestampMs, speed);
    for (let i = 0; i < frames; i++) {
      stepOneFrame();
    }
    framesStepped = frames;
  }

  if (framesStepped > 0) {
    // Render only once per rAF tick regardless of how many frames were stepped.
    emulator.renderFrame();
  }

  return { framesStepped, rendered: framesStepped > 0 };
}
