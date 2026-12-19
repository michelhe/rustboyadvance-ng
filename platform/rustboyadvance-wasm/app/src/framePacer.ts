// Fixed-timestep GBA frame pacer targeting ~59.7275 Hz (exact GBA LCD refresh rate).
export const GBA_FPS = 16_777_216 / 280_896; // ~59.727500569606 Hz
export const GBA_FRAME_MS = 1000 / GBA_FPS; // ~16.742706 ms

export interface FramePacerOptions {
  /** Maximum elapsed delta accepted per tick (clamps background/tab-switch gaps). */
  maxDeltaMs?: number;
  /** Maximum emulated frames executed per rAF tick at 1x speed. */
  maxFramesPerTick?: number;
}

export class FramePacer {
  private lastTimestamp: number | null = null;
  private accumulatorMs = 0;
  private readonly maxDeltaMs: number;
  private readonly maxFramesPerTick: number;

  private fpsFrameCount = 0;
  private fpsWindowStart = 0;
  private measuredFps = 0;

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
      // Run one initial frame immediately so startup renders right away.
      this.recordFrames(1, timestampMs);
      return 1;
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
