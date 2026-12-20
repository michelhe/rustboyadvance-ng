// Fixed-timestep GBA frame pacer targeting ~59.7275 Hz (exact GBA LCD refresh rate).
export const GBA_FPS = 16_777_216 / 280_896; // ~59.727500569606 Hz
export const GBA_FRAME_MS = 1000 / GBA_FPS; // ~16.742706 ms
export const DEFAULT_UNLIMITED_BUDGET_MS = 11; // Safe per-rAF CPU budget (~10-12ms) so UI/Safari never freeze
export const DEFAULT_UNLIMITED_MAX_FRAMES = 16; // Hard per-rAF frame cap in unlimited fast-forward

export interface FramePacerOptions {
  /** Maximum elapsed delta accepted per tick (clamps background/tab-switch gaps). */
  maxDeltaMs?: number;
  /** Maximum emulated frames executed per rAF tick at 1x speed. */
  maxFramesPerTick?: number;
}

export interface UnlimitedTickOptions {
  /** Maximum wall-clock ms to spend stepping frames in a single rAF tick. */
  budgetMs?: number;
  /** Hard cap on frames stepped in a single rAF tick. */
  maxFrames?: number;
  /** Clock source (defaults to `performance.now`). */
  now?: () => number;
}

export class FramePacer {
  private lastTimestamp: number | null = null;
  private accumulatorMs = 0;
  private readonly maxDeltaMs: number;
  private readonly maxFramesPerTick: number;

  private fpsFrameCount = 0;
  private fpsWindowStart = 0;
  private measuredFps = 0;
  private lastSpeed: number | 'unlimited' = 1;

  constructor(options: FramePacerOptions = {}) {
    this.maxDeltaMs = options.maxDeltaMs ?? 100;
    this.maxFramesPerTick = options.maxFramesPerTick ?? 3;
  }

  reset(): void {
    this.lastTimestamp = null;
    this.accumulatorMs = 0;
    this.fpsFrameCount = 0;
    this.fpsWindowStart = 0;
    this.measuredFps = 0;
    this.lastSpeed = 1;
  }

  /**
   * Drops accumulated fractional frame debt without wiping the FPS readout or
   * timestamp anchor (useful when transitioning out of fast-forward back to 1x).
   */
  resetAccumulator(): void {
    this.accumulatorMs = 0;
  }

  /**
   * Advances timing state for a rAF timestamp (ms) and returns the number of
   * GBA frames to step in this tick.
   */
  tick(timestampMs: number, speedMultiplier = 1): number {
    const speed = Math.max(1, Math.min(4, Math.floor(speedMultiplier)));

    if (this.lastTimestamp === null) {
      this.lastTimestamp = timestampMs;
      this.fpsWindowStart = timestampMs;
      this.lastSpeed = speed;
      // Run one initial frame immediately so startup renders right away.
      this.recordFrames(1, timestampMs);
      return 1;
    }

    if (speed !== this.lastSpeed) {
      // Clear or clamp fractional debt when changing speed (especially unlimited -> 1x)
      // so exiting fast-forward never triggers catch-up bursts.
      this.accumulatorMs =
        this.lastSpeed === 'unlimited'
          ? 0
          : Math.min(this.accumulatorMs, GBA_FRAME_MS / speed);
      this.lastSpeed = speed;
    }

    let deltaMs = timestampMs - this.lastTimestamp;
    this.lastTimestamp = timestampMs;

    if (deltaMs < 0 || !Number.isFinite(deltaMs)) {
      return 0;
    }

    // Clamp long backgrounding / pause gaps so resuming never causes speed bursts.
    if (deltaMs > this.maxDeltaMs) {
      deltaMs = GBA_FRAME_MS;
      this.accumulatorMs = 0;
    }

    const stepMs = GBA_FRAME_MS / speed;
    this.accumulatorMs += deltaMs;

    const maxAllowed = this.maxFramesPerTick * speed;
    let framesToRun = 0;
    while (this.accumulatorMs >= stepMs && framesToRun < maxAllowed) {
      this.accumulatorMs -= stepMs;
      framesToRun += 1;
    }

    // If we hit the catch-up cap, drop excess debt so the loop stays responsive.
    if (framesToRun === maxAllowed && this.accumulatorMs > stepMs) {
      this.accumulatorMs = 0;
    }

    if (framesToRun > 0) {
      this.recordFrames(framesToRun, timestampMs);
    }

    return framesToRun;
  }

  /**
   * Runs a time-budgeted, frame-capped stepping loop for `unlimited` fast-forward.
   * Always executes at least 1 frame so slow devices keep making forward progress,
   * stops once `budgetMs` elapses or `maxFrames` is reached so the browser main thread,
   * gamepad polling, and Safari UI stay responsive, and keeps the pacer timestamp
   * synchronized so returning to 1x never causes a burst or stall.
   */
  runUnlimitedTick(
    timestampMs: number,
    stepOneFrame: () => void,
    options: UnlimitedTickOptions = {},
  ): number {
    const budgetMs = Math.max(1, options.budgetMs ?? DEFAULT_UNLIMITED_BUDGET_MS);
    const maxFrames = Math.max(1, Math.floor(options.maxFrames ?? DEFAULT_UNLIMITED_MAX_FRAMES));
    const now = options.now ?? (() => performance.now());

    if (this.lastTimestamp === null) {
      this.fpsWindowStart = timestampMs;
    }
    this.lastTimestamp = timestampMs;
    this.accumulatorMs = 0;
    this.lastSpeed = 'unlimited';

    const startMs = now();
    let executed = 0;
    while (executed < maxFrames) {
      stepOneFrame();
      executed += 1;
      if (now() - startMs >= budgetMs) {
        break;
      }
    }

    this.recordFrames(executed, timestampMs);
    return executed;
  }

  private recordFrames(count: number, timestampMs: number): void {
    this.fpsFrameCount += count;
    const elapsed = timestampMs - this.fpsWindowStart;
    if (elapsed >= 500) {
      this.measuredFps = Math.round((this.fpsFrameCount * 1000) / elapsed);
      this.fpsFrameCount = 0;
      this.fpsWindowStart = timestampMs;
    }
  }

  getFps(): number {
    return this.measuredFps;
  }
}
