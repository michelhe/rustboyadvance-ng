export const GBA_FPS = 60;
export const MIN_GUARANTEED_WINDOW_SEC = 30;
export const TARGET_MAX_WINDOW_SEC = 120;
export const DEFAULT_REPLAY_BUDGET_MB = 32;
export const MIN_REPLAY_BUDGET_MB = 8;
export const MAX_REPLAY_BUDGET_MB = 64;

export interface ReplayKeyframe {
  frameIndex: number;
  capturedAtMs: number;
  stateBytes: Uint8Array;
}

export interface ReplayScreenshotSample {
  frameIndex: number;
  capturedAtMs: number;
  rgb24: Uint8Array;
}

export interface ReplayInputLogJson {
  version: 1;
  format: 'rle-pressed-mask';
  startFrame: number;
  endFrame: number;
  frameCount: number;
  keyBitOrder: string[];
  runs: Array<[number, number]>;
}

export interface ReplayBufferStats {
  maxBytes: number;
  estimatedBytes: number;
  windowFrames: number;
  windowSeconds: number;
  startFrame: number;
  endFrame: number;
  keyframeCount: number;
  keyframeIntervalFrames: number;
  screenshotCount: number;
  lastSnapshotMs: number;
  avgSnapshotMs: number;
  snapshotSamples: number;
}

export interface ReplayBufferConfig {
  maxBytes?: number;
  keyframeIntervalFrames?: number;
  screenshotIntervalFrames?: number;
  maxWindowFrames?: number;
  minWindowFrames?: number;
}

const KEY_BIT_ORDER = ['A', 'B', 'Select', 'Start', 'Right', 'Left', 'Up', 'Down', 'R', 'L'];

/**
 * Compact RLE encoder for per-frame pressed-key bitmasks (`[mask, count]` tuples).
 */
export function encodeInputRuns(masks: ReadonlyArray<number>): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (let i = 0; i < masks.length; i++) {
    const mask = masks[i] & 0x03ff;
    if (runs.length > 0 && runs[runs.length - 1][0] === mask) {
      runs[runs.length - 1][1] += 1;
    } else {
      runs.push([mask, 1]);
    }
  }
  return runs;
}

/**
 * Expands an RLE input log back into per-frame masks (used for verification/testing).
 */
export function decodeInputRuns(runs: ReadonlyArray<[number, number]>): number[] {
  const out: number[] = [];
  for (const [mask, count] of runs) {
    for (let i = 0; i < count; i++) {
      out.push(mask & 0x03ff);
    }
  }
  return out;
}

/**
 * Computes sensible keyframe & screenshot cadences from the configured RAM cap so
 * tight budgets still guarantee >= 30s while larger budgets cover 60-120s smoothly.
 */
export function deriveReplaySchedule(maxBytes: number): {
  keyframeIntervalFrames: number;
  screenshotIntervalFrames: number;
  maxWindowFrames: number;
  maxScreenshots: number;
} {
  const mb = maxBytes / (1024 * 1024);
  if (mb < 16) {
    return {
      keyframeIntervalFrames: 600, // every 10s
      screenshotIntervalFrames: 240, // every 4s
      maxWindowFrames: 60 * GBA_FPS, // up to 60s if snapshots fit
      maxScreenshots: 12,
    };
  }
  if (mb < 48) {
    return {
      keyframeIntervalFrames: 600, // every 10s -> ~13 MB for 120s
      screenshotIntervalFrames: 180, // every 3s -> ~4.5 MB for 40 screenshots
      maxWindowFrames: TARGET_MAX_WINDOW_SEC * GBA_FPS,
      maxScreenshots: 40,
    };
  }
  return {
    keyframeIntervalFrames: 300, // every 5s -> ~25 MB for 120s
    screenshotIntervalFrames: 60, // every 1s -> ~7-14 MB
    maxWindowFrames: TARGET_MAX_WINDOW_SEC * GBA_FPS,
    maxScreenshots: 90,
  };
}

/**
 * Rolling in-memory deterministic replay ring buffer.
 *
 * Frame alignment invariant:
 * - Keyframe at `frameIndex = F` is captured BEFORE `step_frame()` runs frame `F`.
 * - Input logged for frame `F` is stored at `inputs[F - inputBaseFrame]`.
 * - Therefore, loading `startKeyframe` (captured at `S`) and replaying
 *   `inputs[S..currentFrame]` reproduces the exact final emulator state bit-for-bit.
 */
export class RollingReplayBuffer {
  private maxBytes: number;
  private keyframeIntervalFrames: number;
  private screenshotIntervalFrames: number;
  private maxWindowFrames: number;
  private readonly minWindowFrames: number;
  private maxScreenshots: number;

  private keyframes: ReplayKeyframe[] = [];
  private screenshots: ReplayScreenshotSample[] = [];
  private inputBaseFrame = 0;
  private inputs: number[] = [];
  private nextFrameIndex = 0;

  private lastSnapshotMs = 0;
  private totalSnapshotMs = 0;
  private snapshotSamples = 0;

  constructor(config: ReplayBufferConfig = {}) {
    this.maxBytes = Math.max(
      MIN_REPLAY_BUDGET_MB * 1024 * 1024,
      config.maxBytes ?? DEFAULT_REPLAY_BUDGET_MB * 1024 * 1024,
    );
    const derived = deriveReplaySchedule(this.maxBytes);
    this.keyframeIntervalFrames = config.keyframeIntervalFrames ?? derived.keyframeIntervalFrames;
    this.screenshotIntervalFrames =
      config.screenshotIntervalFrames ?? derived.screenshotIntervalFrames;
    this.maxWindowFrames = config.maxWindowFrames ?? derived.maxWindowFrames;
    this.minWindowFrames = config.minWindowFrames ?? MIN_GUARANTEED_WINDOW_SEC * GBA_FPS;
    this.maxScreenshots = derived.maxScreenshots;
  }

  setMaxBytes(maxBytes: number): void {
    this.maxBytes = Math.max(MIN_REPLAY_BUDGET_MB * 1024 * 1024, maxBytes);
    const derived = deriveReplaySchedule(this.maxBytes);
    this.keyframeIntervalFrames = derived.keyframeIntervalFrames;
    this.screenshotIntervalFrames = derived.screenshotIntervalFrames;
    this.maxWindowFrames = derived.maxWindowFrames;
    this.maxScreenshots = derived.maxScreenshots;
    this.evictToBudget();
  }

  getMaxBytes(): number {
    return this.maxBytes;
  }

  /**
   * Resets the rolling window (e.g. on ROM launch, soft reset, load state, or .sav import)
   * so the buffer always starts from a continuous deterministic snapshot.
   */
  reset(): void {
    this.keyframes = [];
    this.screenshots = [];
    this.inputBaseFrame = 0;
    this.inputs = [];
    this.nextFrameIndex = 0;
  }

  getCurrentFrameIndex(): number {
    return this.nextFrameIndex;
  }

  /**
   * Returns true if a full state keyframe should be captured right BEFORE stepping
   * the current frame (`nextFrameIndex`).
   */
  shouldCaptureKeyframe(): boolean {
    if (this.keyframes.length === 0) return true;
    const last = this.keyframes[this.keyframes.length - 1];
    return this.nextFrameIndex - last.frameIndex >= this.keyframeIntervalFrames;
  }

  /**
   * Returns true if a sampled screenshot should be captured AFTER stepping the frame.
   * Offset by half a second (30 frames) from keyframe boundaries so snapshot and
   * screenshot work never happen on the same frame!
   */
  shouldCaptureScreenshot(): boolean {
    if (this.nextFrameIndex === 0) return false;
    const lastCompleted = this.nextFrameIndex - 1;
    // Avoid colliding with keyframe capture frames
    if (lastCompleted % this.keyframeIntervalFrames === 0) return false;
    if (this.screenshots.length === 0) {
      return lastCompleted >= 1;
    }
    const last = this.screenshots[this.screenshots.length - 1];
    return lastCompleted - last.frameIndex >= this.screenshotIntervalFrames;
  }

  /**
   * Records a full state snapshot captured BEFORE frame `nextFrameIndex` executes.
   */
  recordKeyframe(stateBytes: Uint8Array, durationMs = 0, nowMs = Date.now()): void {
    if (this.keyframes.length === 0) {
      this.inputBaseFrame = this.nextFrameIndex;
      this.inputs = [];
    }
    this.keyframes.push({
      frameIndex: this.nextFrameIndex,
      capturedAtMs: nowMs,
      stateBytes,
    });
    if (durationMs > 0) {
      this.lastSnapshotMs = durationMs;
      this.totalSnapshotMs += durationMs;
      this.snapshotSamples += 1;
    }
    this.evictToBudget();
  }

  /**
   * Records the pressed key bitmask for the current frame right before `step_frame()`.
   * Advances `nextFrameIndex` by 1.
   */
  recordFrameInput(pressedMask: number): number {
    const frameIndex = this.nextFrameIndex;
    this.inputs.push(pressedMask & 0x03ff);
    this.nextFrameIndex += 1;
    this.evictByWindowDuration();
    return frameIndex;
  }

  /**
   * Records a sampled RGB24 screenshot for the most recently completed frame.
   */
  recordScreenshot(rgb24: Uint8Array, nowMs = Date.now()): void {
    const frameIndex = Math.max(0, this.nextFrameIndex - 1);
    this.screenshots.push({
      frameIndex,
      capturedAtMs: nowMs,
      rgb24,
    });
    this.evictToBudget();
  }

  getEstimatedBytes(): number {
    let bytes = this.inputs.length * 2;
    for (const kf of this.keyframes) {
      bytes += kf.stateBytes.byteLength;
    }
    for (const shot of this.screenshots) {
      bytes += shot.rgb24.byteLength;
    }
    return bytes;
  }

  getStartKeyframe(): ReplayKeyframe | null {
    return this.keyframes.length > 0 ? this.keyframes[0] : null;
  }

  getKeyframes(): ReadonlyArray<ReplayKeyframe> {
    return this.keyframes;
  }

  getScreenshots(): ReadonlyArray<ReplayScreenshotSample> {
    return this.screenshots;
  }

  /**
   * Exports the exact frame-indexed input log starting from `startKeyframe.frameIndex`
   * through `nextFrameIndex` (exclusive).
   */
  exportInputLog(): ReplayInputLogJson | null {
    const startKf = this.getStartKeyframe();
    if (!startKf) return null;

    const offset = startKf.frameIndex - this.inputBaseFrame;
    const slice = offset >= 0 ? this.inputs.slice(offset) : this.inputs.slice();
    return {
      version: 1,
      format: 'rle-pressed-mask',
      startFrame: startKf.frameIndex,
      endFrame: startKf.frameIndex + slice.length,
      frameCount: slice.length,
      keyBitOrder: [...KEY_BIT_ORDER],
      runs: encodeInputRuns(slice),
    };
  }

  getStats(): ReplayBufferStats {
    const startFrame = this.keyframes.length > 0 ? this.keyframes[0].frameIndex : this.nextFrameIndex;
    const endFrame = this.nextFrameIndex;
    const windowFrames = Math.max(0, endFrame - startFrame);
    return {
      maxBytes: this.maxBytes,
      estimatedBytes: this.getEstimatedBytes(),
      windowFrames,
      windowSeconds: windowFrames / GBA_FPS,
      startFrame,
      endFrame,
      keyframeCount: this.keyframes.length,
      keyframeIntervalFrames: this.keyframeIntervalFrames,
      screenshotCount: this.screenshots.length,
      lastSnapshotMs: this.lastSnapshotMs,
      avgSnapshotMs: this.snapshotSamples > 0 ? this.totalSnapshotMs / this.snapshotSamples : 0,
      snapshotSamples: this.snapshotSamples,
    };
  }

  private evictByWindowDuration(): void {
    // Only drop the oldest keyframe if the next keyframe STILL covers >= maxWindowFrames.
    while (
      this.keyframes.length >= 2 &&
      this.nextFrameIndex - this.keyframes[1].frameIndex >= this.maxWindowFrames
    ) {
      this.keyframes.shift();
      this.trimHistoryToOldestKeyframe();
    }
  }

  private evictToBudget(): void {
    this.evictByWindowDuration();

    // First cap screenshot count
    while (this.screenshots.length > this.maxScreenshots) {
      this.screenshots.shift();
    }

    // If over RAM cap, drop oldest screenshots down to 4 before shrinking replay window
    while (this.getEstimatedBytes() > this.maxBytes && this.screenshots.length > 4) {
      this.screenshots.shift();
    }

    // If still over RAM cap, drop oldest keyframes while keeping at least 1 keyframe
    // and preferring to preserve >= minWindowFrames (30s) whenever physically possible.
    while (this.getEstimatedBytes() > this.maxBytes && this.keyframes.length > 1) {
      const nextSpan = this.nextFrameIndex - this.keyframes[1].frameIndex;
      if (nextSpan < this.minWindowFrames && this.screenshots.length > 0) {
        this.screenshots.shift();
        continue;
      }
      this.keyframes.shift();
      this.trimHistoryToOldestKeyframe();
    }

    // Last resort if even 1 keyframe + screenshots exceeds budget
    while (this.getEstimatedBytes() > this.maxBytes && this.screenshots.length > 0) {
      this.screenshots.shift();
    }
  }

  private trimHistoryToOldestKeyframe(): void {
    if (this.keyframes.length === 0) return;
    const oldestFrame = this.keyframes[0].frameIndex;
    if (oldestFrame > this.inputBaseFrame) {
      const drop = oldestFrame - this.inputBaseFrame;
      if (drop >= this.inputs.length) {
        this.inputs = [];
      } else {
        this.inputs.splice(0, drop);
      }
      this.inputBaseFrame = oldestFrame;
    }
    while (this.screenshots.length > 0 && this.screenshots[0].frameIndex < oldestFrame) {
      this.screenshots.shift();
    }
  }
}
