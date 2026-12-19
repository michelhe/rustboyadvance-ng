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
  coarseKeyframeIntervalFrames?: number;
  recentWindowFrames?: number;
  screenshotIntervalFrames?: number;
  maxWindowFrames?: number;
  minWindowFrames?: number;
  rewindOptimized?: boolean;
}

export interface ReplaySchedule {
  keyframeIntervalFrames: number;
  coarseKeyframeIntervalFrames: number;
  recentWindowFrames: number;
  screenshotIntervalFrames: number;
  maxWindowFrames: number;
  maxScreenshots: number;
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
 *
 * When `rewindOptimized` is true, keeps dense 1-2s keyframes in the recent tail
 * for instant low-latency rewind startup and thins older keyframes in-place to
 * `coarseKeyframeIntervalFrames` to stay strictly inside the RAM budget.
 */
export function deriveReplaySchedule(maxBytes: number, rewindOptimized = false): ReplaySchedule {
  const mb = maxBytes / (1024 * 1024);

  if (rewindOptimized) {
    if (mb < 16) {
      return {
        keyframeIntervalFrames: 120, // 2s recent keyframes
        coarseKeyframeIntervalFrames: 360, // 6s older keyframes -> >= 30s within 8 MB
        recentWindowFrames: 240, // keep 2s cadence over last 4s
        screenshotIntervalFrames: 240,
        maxWindowFrames: 60 * GBA_FPS,
        maxScreenshots: 12,
      };
    }
    if (mb < 32) {
      return {
        keyframeIntervalFrames: 60, // 1s recent keyframes
        coarseKeyframeIntervalFrames: 300, // 5s older keyframes -> ~60s within 16 MB
        recentWindowFrames: 300, // keep 1s cadence over last 5s
        screenshotIntervalFrames: 180,
        maxWindowFrames: TARGET_MAX_WINDOW_SEC * GBA_FPS,
        maxScreenshots: 24,
      };
    }
    if (mb < 48) {
      return {
        keyframeIntervalFrames: 60, // 1s recent keyframes (~8 keyframes = 6.8 MB)
        coarseKeyframeIntervalFrames: 300, // 5s older keyframes (~23 keyframes = 19.5 MB)
        recentWindowFrames: 480, // keep 1s cadence over last 8s
        screenshotIntervalFrames: 180, // every 3s
        maxWindowFrames: TARGET_MAX_WINDOW_SEC * GBA_FPS,
        maxScreenshots: 40,
      };
    }
    return {
      keyframeIntervalFrames: 60, // 1s recent keyframes (~15 keyframes = 12.8 MB)
      coarseKeyframeIntervalFrames: 180, // 3s older keyframes (~35 keyframes = 29.8 MB)
      recentWindowFrames: 900, // keep 1s cadence over last 15s
      screenshotIntervalFrames: 90, // every 1.5s
      maxWindowFrames: TARGET_MAX_WINDOW_SEC * GBA_FPS,
      maxScreenshots: 80,
    };
  }

  if (mb < 16) {
    return {
      keyframeIntervalFrames: 600, // every 10s
      coarseKeyframeIntervalFrames: 600,
      recentWindowFrames: 0,
      screenshotIntervalFrames: 240, // every 4s
      maxWindowFrames: 60 * GBA_FPS, // up to 60s if snapshots fit
      maxScreenshots: 12,
    };
  }
  if (mb < 48) {
    return {
      keyframeIntervalFrames: 600, // every 10s -> ~13 MB for 120s
      coarseKeyframeIntervalFrames: 600,
      recentWindowFrames: 0,
      screenshotIntervalFrames: 180, // every 3s -> ~4.5 MB for 40 screenshots
      maxWindowFrames: TARGET_MAX_WINDOW_SEC * GBA_FPS,
      maxScreenshots: 40,
    };
  }
  return {
    keyframeIntervalFrames: 300, // every 5s -> ~25 MB for 120s
    coarseKeyframeIntervalFrames: 300,
    recentWindowFrames: 0,
    screenshotIntervalFrames: 60, // every 1s -> ~7-14 MB
    maxWindowFrames: TARGET_MAX_WINDOW_SEC * GBA_FPS,
    maxScreenshots: 90,
  };
}

/**
 * Rolling in-memory deterministic replay ring buffer shared by PR #251 debug replay
 * bundles and smooth gameplay rewind (single buffer, never duplicated).
 *
 * Frame alignment invariant:
 * - Keyframe at `frameIndex = F` is captured BEFORE `step_frame()` runs frame `F`.
 * - Input logged for frame `F` is stored at `inputs[F - inputBaseFrame]`.
 * - Therefore, loading `startKeyframe` (captured at `S`) and replaying
 *   `inputs[S..currentFrame]` reproduces the exact final emulator state bit-for-bit.
 */
export class RollingReplayBuffer {
  private maxBytes: number;
  private rewindOptimized: boolean;
  private keyframeIntervalFrames: number;
  private coarseKeyframeIntervalFrames: number;
  private recentWindowFrames: number;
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
    this.rewindOptimized = config.rewindOptimized ?? false;
    const derived = deriveReplaySchedule(this.maxBytes, this.rewindOptimized);
    this.keyframeIntervalFrames = config.keyframeIntervalFrames ?? derived.keyframeIntervalFrames;
    this.coarseKeyframeIntervalFrames =
      config.coarseKeyframeIntervalFrames ?? derived.coarseKeyframeIntervalFrames;
    this.recentWindowFrames = config.recentWindowFrames ?? derived.recentWindowFrames;
    this.screenshotIntervalFrames =
      config.screenshotIntervalFrames ?? derived.screenshotIntervalFrames;
    this.maxWindowFrames = config.maxWindowFrames ?? derived.maxWindowFrames;
    this.minWindowFrames = config.minWindowFrames ?? MIN_GUARANTEED_WINDOW_SEC * GBA_FPS;
    this.maxScreenshots = derived.maxScreenshots;
  }

  private applyDerivedSchedule(): void {
    const derived = deriveReplaySchedule(this.maxBytes, this.rewindOptimized);
    this.keyframeIntervalFrames = derived.keyframeIntervalFrames;
    this.coarseKeyframeIntervalFrames = derived.coarseKeyframeIntervalFrames;
    this.recentWindowFrames = derived.recentWindowFrames;
    this.screenshotIntervalFrames = derived.screenshotIntervalFrames;
    this.maxWindowFrames = derived.maxWindowFrames;
    this.maxScreenshots = derived.maxScreenshots;
    this.thinOldKeyframes();
    this.evictToBudget();
  }

  setMaxBytes(maxBytes: number): void {
    this.maxBytes = Math.max(MIN_REPLAY_BUDGET_MB * 1024 * 1024, maxBytes);
    this.applyDerivedSchedule();
  }

  setRewindOptimized(enabled: boolean): void {
    if (this.rewindOptimized === enabled) return;
    this.rewindOptimized = enabled;
    this.applyDerivedSchedule();
  }

  isRewindOptimized(): boolean {
    return this.rewindOptimized;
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

  getStartFrame(): number {
    return this.keyframes.length > 0 ? this.keyframes[0].frameIndex : this.nextFrameIndex;
  }

  getEndFrame(): number {
    return this.nextFrameIndex;
  }

  canRewind(): boolean {
    return this.keyframes.length > 0 && this.nextFrameIndex > this.keyframes[0].frameIndex;
  }

  /**
   * Finds the latest recorded keyframe at or before `targetFrame`.
   */
  findKeyframeAtOrBefore(targetFrame: number): ReplayKeyframe | null {
    if (this.keyframes.length === 0) return null;
    let lo = 0;
    let hi = this.keyframes.length - 1;
    let best: ReplayKeyframe | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const kf = this.keyframes[mid];
      if (kf.frameIndex <= targetFrame) {
        best = kf;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  /**
   * Returns exact recorded pressed-key bitmasks for `[fromFrame, toFrameExclusive)`.
   */
  getInputSlice(fromFrame: number, toFrameExclusive: number): Uint16Array {
    if (toFrameExclusive <= fromFrame) {
      return new Uint16Array(0);
    }
    const startOffset = Math.max(0, fromFrame - this.inputBaseFrame);
    const endOffset = Math.min(this.inputs.length, Math.max(startOffset, toFrameExclusive - this.inputBaseFrame));
    const count = Math.max(0, endOffset - startOffset);
    const out = new Uint16Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = this.inputs[startOffset + i] & 0x03ff;
    }
    return out;
  }

  /**
   * Truncates the abandoned future after committing a rewind to `targetFrame`.
   * Preserves all keyframes `<= targetFrame` and inputs `< targetFrame`, keeping
   * the `startFrame -> nextFrameIndex` alignment invariant intact for future rewinds
   * and PR #251 debug replay bundle exports.
   */
  truncateToFrame(targetFrame: number): void {
    if (this.keyframes.length === 0) {
      this.nextFrameIndex = Math.max(0, targetFrame);
      return;
    }

    const startFrame = this.keyframes[0].frameIndex;
    const clamped = Math.max(startFrame, Math.min(this.nextFrameIndex, Math.floor(targetFrame)));

    // Drop keyframes strictly in the abandoned future.
    while (
      this.keyframes.length > 1 &&
      this.keyframes[this.keyframes.length - 1].frameIndex > clamped
    ) {
      this.keyframes.pop();
    }

    // Drop screenshots captured at or after the resumed frame.
    while (
      this.screenshots.length > 0 &&
      this.screenshots[this.screenshots.length - 1].frameIndex >= clamped
    ) {
      this.screenshots.pop();
    }

    // Trim input log to exact `[inputBaseFrame .. clamped)`.
    const keepInputCount = Math.max(0, clamped - this.inputBaseFrame);
    if (keepInputCount < this.inputs.length) {
      this.inputs.length = keepInputCount;
    }

    this.nextFrameIndex = clamped;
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
   * Never collides with a keyframe capture frame so snapshot and screenshot work
   * never happen on the same frame!
   */
  shouldCaptureScreenshot(): boolean {
    if (this.nextFrameIndex === 0) return false;
    const lastCompleted = this.nextFrameIndex - 1;
    // Avoid colliding with keyframe capture frames
    if (lastCompleted % this.keyframeIntervalFrames === 0) return false;
    if (
      this.keyframes.length > 0 &&
      this.keyframes[this.keyframes.length - 1].frameIndex === lastCompleted
    ) {
      return false;
    }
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
    // Avoid duplicate keyframe at the exact same frameIndex (e.g. after truncating onto a keyframe).
    if (
      this.keyframes.length > 0 &&
      this.keyframes[this.keyframes.length - 1].frameIndex === this.nextFrameIndex
    ) {
      this.keyframes[this.keyframes.length - 1] = {
        frameIndex: this.nextFrameIndex,
        capturedAtMs: nowMs,
        stateBytes,
      };
    } else {
      this.keyframes.push({
        frameIndex: this.nextFrameIndex,
        capturedAtMs: nowMs,
        stateBytes,
      });
    }
    if (durationMs > 0) {
      this.lastSnapshotMs = durationMs;
      this.totalSnapshotMs += durationMs;
      this.snapshotSamples += 1;
    }
    this.thinOldKeyframes();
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

  /**
   * Thins dense recent keyframes once they age past `recentWindowFrames`, keeping
   * `keyframes[0]` and coarse keyframes spaced by at least `coarseKeyframeIntervalFrames`.
   */
  private thinOldKeyframes(): void {
    if (
      this.keyframes.length <= 2 ||
      this.coarseKeyframeIntervalFrames <= this.keyframeIntervalFrames
    ) {
      return;
    }

    const recentCutoff = this.nextFrameIndex - this.recentWindowFrames;
    const kept: ReplayKeyframe[] = [this.keyframes[0]];
    for (let i = 1; i < this.keyframes.length; i++) {
      const kf = this.keyframes[i];
      if (kf.frameIndex >= recentCutoff) {
        kept.push(kf);
      } else {
        const prev = kept[kept.length - 1];
        if (kf.frameIndex - prev.frameIndex >= this.coarseKeyframeIntervalFrames) {
          kept.push(kf);
        }
      }
    }
    this.keyframes = kept;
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
    this.thinOldKeyframes();

    // First cap screenshot count
    while (this.screenshots.length > this.maxScreenshots) {
      this.screenshots.shift();
    }

    // If over RAM cap, drop oldest screenshots down to 4 before shrinking replay window
    while (this.getEstimatedBytes() > this.maxBytes && this.screenshots.length > 4) {
      this.screenshots.shift();
    }

    // If still over RAM cap, try thinning an interior dense keyframe before shrinking window start
    while (this.getEstimatedBytes() > this.maxBytes && this.keyframes.length > 2) {
      let bestDropIdx = -1;
      let smallestGap = Infinity;
      for (let i = 1; i < this.keyframes.length - 1; i++) {
        const gapIfDropped = this.keyframes[i + 1].frameIndex - this.keyframes[i - 1].frameIndex;
        if (gapIfDropped <= this.coarseKeyframeIntervalFrames * 2 && gapIfDropped < smallestGap) {
          smallestGap = gapIfDropped;
          bestDropIdx = i;
        }
      }
      if (bestDropIdx !== -1) {
        this.keyframes.splice(bestDropIdx, 1);
        continue;
      }
      break;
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
