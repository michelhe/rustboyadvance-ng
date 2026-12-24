import { GBA_FPS, type RollingReplayBuffer } from './replayBuffer';

export const DEFAULT_REWIND_SPEED = 2;
export const MIN_REWIND_SPEED = 2;
export const MAX_REWIND_SPEED = 4;
export const DEFAULT_REWIND_CHUNK_FRAMES = 60; // 1 second per reverse chunk
export const DEFAULT_REWIND_STEP_BUDGET_MS = 8; // <= 8ms background prefetch per 16.67ms rAF

export type RewindMode = 'idle' | 'holding' | 'scrubbing';

export interface RewindEmulatorAdapter {
  restoreSnapshot(stateBytes: Uint8Array): void;
  stepFrameHeadless(pressedMask: number): void;
  stepFramesHeadless?(inputs: Uint16Array): void;
  saveState(): Uint8Array;
  captureFrameRgb565(): Uint16Array;
  renderCurrentFrame(): void;
  discardAudioSamples(): void;
}

export interface RewindStatus {
  active: boolean;
  mode: RewindMode;
  currentFrame: number;
  startFrame: number;
  anchorEndFrame: number;
  relativeSeconds: number;
  windowSeconds: number;
  clampedAtStart: boolean;
  speed: number;
}

export interface RewindCommitResult {
  finalFrame: number;
  rewoundFrames: number;
  wasPausedBeforeRewind: boolean;
  commitLatencyMs: number;
}

interface CachedFrame {
  frameIndex: number;
  rgb565: Uint16Array;
}

interface CachedReverseChunk {
  startFrame: number;
  endFrame: number;
  frames: CachedFrame[]; // ascending by frameIndex
}

interface SubKeyframe {
  frameIndex: number;
  stateBytes: Uint8Array;
}

interface ChunkBuildJob {
  anchorFrame: number;
  captureStartFrame: number;
  endFrame: number;
  cursorFrame: number;
  stride: number;
  inputs: Uint16Array;
  frames: CachedFrame[];
}

interface ScrubSeekJob {
  targetFrame: number;
  anchorFrame: number;
  cursorFrame: number;
  inputs: Uint16Array;
}

export interface RewindControllerOptions {
  speed?: number;
  chunkFrames?: number;
  stepBudgetMs?: number;
  now?: () => number;
  renderRgb565?: (rgb565: Uint16Array) => void;
}

const GBA_WIDTH = 240;
const GBA_HEIGHT = 160;
const GBA_PIXELS = GBA_WIDTH * GBA_HEIGHT;

/**
 * Reusable zero-allocation RGB565 -> 2D Canvas blitter.
 * Uses the live renderer's color LUT so rewind frames match live frames exactly.
 */
export class Rgb565CanvasRenderer {
  private readonly colorLut: Uint32Array;
  private imageData: ImageData | null = null;
  private rgba32: Uint32Array | null = null;

  /** `colorLut` comes from `Emulator.get_color_lut()`: RGB555 (red in the low bits) to RGBA. */
  constructor(colorLut: Uint32Array) {
    this.colorLut = colorLut;
  }

  render(rgb565: Uint16Array, ctx: CanvasRenderingContext2D): void {
    if (rgb565.length < GBA_PIXELS) return;
    if (!this.imageData) {
      this.imageData = ctx.createImageData(GBA_WIDTH, GBA_HEIGHT);
      this.rgba32 = new Uint32Array(this.imageData.data.buffer);
    }
    const out = this.rgba32!;
    for (let i = 0; i < GBA_PIXELS; i++) {
      const px = rgb565[i];
      const r5 = (px >>> 11) & 0x1f;
      // The GBA has 5-bit green, so the low bit of RGB565 green is always 0.
      const g5 = (px >>> 6) & 0x1f;
      const b5 = px & 0x1f;
      out[i] = this.colorLut[r5 | (g5 << 5) | (b5 << 10)];
    }
    ctx.putImageData(this.imageData, 0, 0);
  }
}

export function clampRewindSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return DEFAULT_REWIND_SPEED;
  return Math.max(MIN_REWIND_SPEED, Math.min(MAX_REWIND_SPEED, Math.floor(speed)));
}

/**
 * Smooth, bounded-RAM gameplay rewind engine built directly on PR #251's single
 * `RollingReplayBuffer` (no parallel second recording buffer).
 *
 * How smooth reverse playback works:
 * - While rewinding, `activeChunk` serves cached RGB565 frames in reverse at 60 FPS
 *   (~0.15ms blit/frame).
 * - During the remaining frame budget (<= 8ms per rAF tick), `prefetchJob` advances
 *   the emulator incrementally across the PREVIOUS chunk into `readyNextChunk`.
 * - For older coarse segments (> 60 frames), temporary sub-keyframes are saved every
 *   60 frames (~3.3 MB peak) and discarded immediately once passed or on resume.
 * - On release/commit, the exact target frame is restored deterministically, future
 *   frames are truncated from `RollingReplayBuffer`, and all temporary caches are freed.
 */
export class RewindController {
  private readonly buffer: RollingReplayBuffer;
  private readonly emulator: RewindEmulatorAdapter;
  private readonly chunkFrames: number;
  private readonly stepBudgetMs: number;
  private readonly now: () => number;
  private readonly renderRgb565?: (rgb565: Uint16Array) => void;

  private speed: number;
  private mode: RewindMode = 'idle';
  private wasPausedBeforeRewind = false;
  private anchorEndFrame = 0;
  private currentFrame = 0;
  private clampedAtStart = false;

  private activeChunk: CachedReverseChunk | null = null;
  private readyNextChunk: CachedReverseChunk | null = null;
  private prefetchJob: ChunkBuildJob | null = null;
  private scrubSeekJob: ScrubSeekJob | null = null;
  private subKeyframes: SubKeyframe[] = [];

  private lastSeekLatencyMs = 0;
  private peakTempBytes = 0;

  constructor(
    buffer: RollingReplayBuffer,
    emulator: RewindEmulatorAdapter,
    options: RewindControllerOptions = {},
  ) {
    this.buffer = buffer;
    this.emulator = emulator;
    this.speed = clampRewindSpeed(options.speed ?? DEFAULT_REWIND_SPEED);
    this.chunkFrames = Math.max(15, options.chunkFrames ?? DEFAULT_REWIND_CHUNK_FRAMES);
    this.stepBudgetMs = Math.max(2, options.stepBudgetMs ?? DEFAULT_REWIND_STEP_BUDGET_MS);
    this.now = options.now ?? (() => performance.now());
    this.renderRgb565 = options.renderRgb565;
  }

  setSpeed(speed: number): void {
    this.speed = clampRewindSpeed(speed);
  }

  getSpeed(): number {
    return this.speed;
  }

  isActive(): boolean {
    return this.mode !== 'idle';
  }

  getMode(): RewindMode {
    return this.mode;
  }

  getLastSeekLatencyMs(): number {
    return this.lastSeekLatencyMs;
  }

  getPeakTempBytes(): number {
    return this.peakTempBytes;
  }

  getCurrentTempBytes(): number {
    let bytes = 0;
    if (this.activeChunk) {
      for (const f of this.activeChunk.frames) bytes += f.rgb565.byteLength;
    }
    if (this.readyNextChunk) {
      for (const f of this.readyNextChunk.frames) bytes += f.rgb565.byteLength;
    }
    if (this.prefetchJob) {
      for (const f of this.prefetchJob.frames) bytes += f.rgb565.byteLength;
    }
    for (const skf of this.subKeyframes) {
      bytes += skf.stateBytes.byteLength;
    }
    return bytes;
  }

  getStatus(): RewindStatus {
    const startFrame = this.buffer.getStartFrame();
    const endFrame = this.isActive() ? this.anchorEndFrame : this.buffer.getEndFrame();
    const curFrame = this.isActive() ? this.currentFrame : endFrame;
    const windowFrames = Math.max(0, endFrame - startFrame);
    const rewoundFrames = Math.max(0, endFrame - curFrame);
    return {
      active: this.isActive(),
      mode: this.mode,
      currentFrame: curFrame,
      startFrame,
      anchorEndFrame: endFrame,
      relativeSeconds: rewoundFrames / GBA_FPS,
      windowSeconds: windowFrames / GBA_FPS,
      clampedAtStart: this.clampedAtStart,
      speed: this.speed,
    };
  }

  /**
   * Begins continuous hold-to-rewind playback from the live frame.
   * Returns false if the buffer has no rewindable history yet.
   */
  beginHold(wasPaused: boolean): boolean {
    if (this.mode === 'holding') return true;
    if (this.mode === 'scrubbing') {
      // Transition cleanly from scrub bar into hold-rewind from current frame.
      this.mode = 'holding';
      this.scrubSeekJob = null;
      this.clampedAtStart = this.currentFrame <= this.buffer.getStartFrame();
      if (!this.clampedAtStart && (!this.activeChunk || !this.chunkCovers(this.activeChunk, this.currentFrame))) {
        this.buildInitialHoldChunk(this.currentFrame);
      }
      return true;
    }

    if (!this.buffer.canRewind()) {
      return false;
    }

    const t0 = this.now();
    this.mode = 'holding';
    this.wasPausedBeforeRewind = wasPaused;
    this.anchorEndFrame = this.buffer.getEndFrame();
    this.currentFrame = this.anchorEndFrame;
    this.clampedAtStart = false;
    this.clearTempCaches();

    this.buildInitialHoldChunk(this.anchorEndFrame);
    this.lastSeekLatencyMs = this.now() - t0;
    this.recordTempBytes();
    return true;
  }

  /**
   * Begins (or updates) direct scrub-bar seeking to an exact target frame index.
   */
  scrubToFrame(targetFrame: number, wasPaused: boolean): boolean {
    if (!this.buffer.canRewind() && !this.isActive()) {
      return false;
    }

    const startFrame = this.buffer.getStartFrame();
    if (!this.isActive()) {
      this.mode = 'scrubbing';
      this.wasPausedBeforeRewind = wasPaused;
      this.anchorEndFrame = this.buffer.getEndFrame();
      this.currentFrame = this.anchorEndFrame;
      this.clearTempCaches();
    } else {
      this.mode = 'scrubbing';
      this.prefetchJob = null;
    }

    const clampedTarget = Math.max(startFrame, Math.min(this.anchorEndFrame, Math.round(targetFrame)));
    this.clampedAtStart = clampedTarget <= startFrame;

    // Fast path: if cached in activeChunk or readyNextChunk, display immediately in 0ms!
    const cached = this.findCachedFrame(clampedTarget);
    if (cached && Math.abs(cached.frameIndex - clampedTarget) <= this.speed) {
      this.currentFrame = clampedTarget;
      this.scrubSeekJob = null;
      this.renderRgb565?.(cached.rgb565);
      return true;
    }

    const t0 = this.now();
    const anchor = this.findBestAnchorAtOrBefore(clampedTarget);
    if (!anchor) return false;

    // If we are already stepping forward inside the same anchor segment before target, reuse progress!
    if (
      this.scrubSeekJob &&
      this.scrubSeekJob.anchorFrame === anchor.frameIndex &&
      this.scrubSeekJob.cursorFrame <= clampedTarget
    ) {
      this.scrubSeekJob.targetFrame = clampedTarget;
      this.scrubSeekJob.inputs = this.buffer.getInputSlice(anchor.frameIndex, clampedTarget);
    } else {
      this.emulator.restoreSnapshot(anchor.stateBytes);
      // Immediately render the anchor keyframe so fast dragging across 120s gives instant visual preview.
      this.emulator.renderCurrentFrame();
      this.scrubSeekJob = {
        targetFrame: clampedTarget,
        anchorFrame: anchor.frameIndex,
        cursorFrame: anchor.frameIndex,
        inputs: this.buffer.getInputSlice(anchor.frameIndex, clampedTarget),
      };
    }

    // Converge synchronously up to the per-frame budget so short seeks finish immediately.
    this.advanceScrubSeek(this.stepBudgetMs * 1.5);
    this.lastSeekLatencyMs = this.now() - t0;
    return true;
  }

  /**
   * Advances smooth reverse playback or incremental scrub seeking for one rAF tick.
   */
  tick(): RewindStatus {
    if (!this.isActive()) {
      return this.getStatus();
    }

    if (this.mode === 'scrubbing') {
      this.advanceScrubSeek(this.stepBudgetMs * 1.5);
      return this.getStatus();
    }

    // Mode: 'holding'
    const startFrame = this.buffer.getStartFrame();
    if (this.clampedAtStart) {
      return this.getStatus();
    }

    const desiredFrame = Math.max(startFrame, this.currentFrame - this.speed);

    // 1. Try serving from activeChunk
    if (this.activeChunk) {
      const frame = this.pickFrameFromChunk(this.activeChunk, desiredFrame);
      if (frame && frame.frameIndex < this.currentFrame) {
        this.currentFrame = frame.frameIndex;
        this.renderRgb565?.(frame.rgb565);
        this.pruneSubKeyframesAbove(this.currentFrame);

        if (this.currentFrame <= startFrame) {
          this.currentFrame = startFrame;
          this.clampedAtStart = true;
          this.prefetchJob = null;
          return this.getStatus();
        }

        // Start prefetching previous chunk if not already running/ready.
        if (!this.readyNextChunk && !this.prefetchJob && this.activeChunk.startFrame > startFrame) {
          this.startPrefetchJob(this.activeChunk.startFrame);
        }

        // Spend remaining frame budget incrementally building the previous chunk!
        this.advancePrefetchJob(this.stepBudgetMs);
        this.recordTempBytes();
        return this.getStatus();
      }
    }

    // 2. activeChunk exhausted — swap in readyNextChunk if ready!
    if (this.readyNextChunk) {
      this.activeChunk = this.readyNextChunk;
      this.readyNextChunk = null;
      const frame = this.pickFrameFromChunk(this.activeChunk, desiredFrame);
      if (frame) {
        this.currentFrame = frame.frameIndex;
        this.renderRgb565?.(frame.rgb565);
        this.pruneSubKeyframesAbove(this.currentFrame);
        if (this.currentFrame <= startFrame) {
          this.currentFrame = startFrame;
          this.clampedAtStart = true;
        } else if (this.activeChunk.startFrame > startFrame) {
          this.startPrefetchJob(this.activeChunk.startFrame);
          this.advancePrefetchJob(this.stepBudgetMs);
        }
        this.recordTempBytes();
        return this.getStatus();
      }
    }

    // 3. Prefetch not yet ready (e.g. 4x speed across a coarse 5s segment on slower hardware):
    // advance incrementally within bounded budget so UI never freezes.
    if (!this.prefetchJob && this.currentFrame > startFrame) {
      this.startPrefetchJob(this.currentFrame);
    }
    if (this.prefetchJob) {
      this.advancePrefetchJob(this.stepBudgetMs * 1.5);
      const nextChunk = this.consumeReadyNextChunk();
      if (nextChunk) {
        this.activeChunk = nextChunk;
        const frame = this.pickFrameFromChunk(nextChunk, desiredFrame);
        if (frame) {
          this.currentFrame = frame.frameIndex;
          this.renderRgb565?.(frame.rgb565);
          this.pruneSubKeyframesAbove(this.currentFrame);
          if (this.currentFrame <= startFrame) {
            this.currentFrame = startFrame;
            this.clampedAtStart = true;
          } else if (nextChunk.startFrame > startFrame) {
            this.startPrefetchJob(nextChunk.startFrame);
          }
        }
      }
      this.recordTempBytes();
    }

    return this.getStatus();
  }

  /**
   * Commits the exact restored frame to the live emulator, truncates the abandoned
   * future from `RollingReplayBuffer`, frees all temporary rewind caches, and exits
   * rewind mode.
   */
  commitAndExit(): RewindCommitResult | null {
    if (!this.isActive()) {
      return null;
    }

    const t0 = this.now();
    const startFrame = this.buffer.getStartFrame();
    const finalFrame = Math.max(
      startFrame,
      Math.min(this.anchorEndFrame, Math.round(this.currentFrame)),
    );
    const rewoundFrames = Math.max(0, this.anchorEndFrame - finalFrame);
    const wasPausedBeforeRewind = this.wasPausedBeforeRewind;

    // Restore exact deterministic emulator state at `finalFrame` (including exact .sav backup!).
    const anchor = this.findBestAnchorAtOrBefore(finalFrame);
    if (anchor) {
      this.emulator.restoreSnapshot(anchor.stateBytes);
      const inputs = this.buffer.getInputSlice(anchor.frameIndex, finalFrame);
      if (inputs.length > 0) {
        if (this.emulator.stepFramesHeadless) {
          this.emulator.stepFramesHeadless(inputs);
        } else {
          for (let i = 0; i < inputs.length; i++) {
            this.emulator.stepFrameHeadless(inputs[i]);
          }
        }
      }
      this.emulator.discardAudioSamples();
      this.emulator.renderCurrentFrame();
    }

    // Truncate abandoned future from the shared RollingReplayBuffer.
    this.buffer.truncateToFrame(finalFrame);

    // Free all temporary rewind caches immediately (0 bytes retained during normal play).
    this.clearTempCaches();
    this.mode = 'idle';
    this.clampedAtStart = false;
    this.wasPausedBeforeRewind = false;

    const commitLatencyMs = this.now() - t0;
    this.lastSeekLatencyMs = commitLatencyMs;

    return {
      finalFrame,
      rewoundFrames,
      wasPausedBeforeRewind,
      commitLatencyMs,
    };
  }

  /**
   * Immediately aborts rewind without touching the emulator (used on crash/teardown/reset).
   */
  abort(): void {
    this.clearTempCaches();
    this.mode = 'idle';
    this.clampedAtStart = false;
    this.wasPausedBeforeRewind = false;
  }

  private clearTempCaches(): void {
    this.activeChunk = null;
    this.readyNextChunk = null;
    this.prefetchJob = null;
    this.scrubSeekJob = null;
    this.subKeyframes = [];
  }

  private consumeReadyNextChunk(): CachedReverseChunk | null {
    const chunk = this.readyNextChunk;
    this.readyNextChunk = null;
    return chunk;
  }

  private recordTempBytes(): void {
    const current = this.getCurrentTempBytes();
    if (current > this.peakTempBytes) {
      this.peakTempBytes = current;
    }
  }

  private buildInitialHoldChunk(endFrame: number): void {
    const startFrame = this.buffer.getStartFrame();
    if (endFrame <= startFrame) {
      this.clampedAtStart = true;
      return;
    }
    this.startPrefetchJob(endFrame);
    // Complete the initial chunk synchronously if it's short (<= 1s in the recent tail)
    // or advance up to a bounded startup budget (25ms) so first reverse frame appears immediately.
    const job = this.prefetchJob;
    if (job && job.endFrame - job.anchorFrame <= this.chunkFrames) {
      this.advancePrefetchJob(Number.POSITIVE_INFINITY);
    } else {
      this.advancePrefetchJob(25);
    }

    if (this.readyNextChunk) {
      this.activeChunk = this.readyNextChunk;
      this.readyNextChunk = null;
      if (this.activeChunk.startFrame > startFrame) {
        this.startPrefetchJob(this.activeChunk.startFrame);
      }
    }
  }

  private startPrefetchJob(endFrame: number): void {
    const startFrame = this.buffer.getStartFrame();
    if (endFrame <= startFrame) {
      this.prefetchJob = null;
      return;
    }

    const searchFrame = Math.max(startFrame, endFrame - 1);
    const anchor = this.findBestAnchorAtOrBefore(searchFrame);
    if (!anchor) {
      this.prefetchJob = null;
      return;
    }

    const captureStartFrame = Math.max(anchor.frameIndex, endFrame - this.chunkFrames);
    const inputs = this.buffer.getInputSlice(anchor.frameIndex, endFrame);

    this.emulator.restoreSnapshot(anchor.stateBytes);
    this.prefetchJob = {
      anchorFrame: anchor.frameIndex,
      captureStartFrame,
      endFrame,
      cursorFrame: anchor.frameIndex,
      stride: this.speed,
      inputs,
      frames: [],
    };
  }

  private advancePrefetchJob(budgetMs: number): void {
    const job = this.prefetchJob;
    if (!job) return;

    const deadline = Number.isFinite(budgetMs) ? this.now() + budgetMs : Number.POSITIVE_INFINITY;

    while (job.cursorFrame < job.endFrame) {
      // Save temporary sub-keyframes at chunk boundaries for coarse (> chunkFrames) segments.
      if (
        job.cursorFrame > job.anchorFrame &&
        (job.cursorFrame - job.anchorFrame) % this.chunkFrames === 0 &&
        job.cursorFrame <= job.captureStartFrame
      ) {
        this.pushSubKeyframe(job.cursorFrame, this.emulator.saveState());
      }

      // Capture RGB565 frames inside the target sub-chunk at the configured reverse stride.
      if (job.cursorFrame >= job.captureStartFrame) {
        const distFromEnd = job.endFrame - job.cursorFrame;
        if (job.cursorFrame === job.captureStartFrame || distFromEnd % job.stride === 0) {
          job.frames.push({
            frameIndex: job.cursorFrame,
            rgb565: this.emulator.captureFrameRgb565(),
          });
        }
      }

      const inputIdx = job.cursorFrame - job.anchorFrame;
      const mask = inputIdx < job.inputs.length ? job.inputs[inputIdx] : 0;
      this.emulator.stepFrameHeadless(mask);
      job.cursorFrame += 1;

      if (this.now() >= deadline) {
        break;
      }
    }

    if (job.cursorFrame >= job.endFrame) {
      // Capture the exact endFrame boundary if not already captured.
      if (
        job.frames.length === 0 ||
        job.frames[job.frames.length - 1].frameIndex !== job.endFrame
      ) {
        job.frames.push({
          frameIndex: job.endFrame,
          rgb565: this.emulator.captureFrameRgb565(),
        });
      }

      this.readyNextChunk = {
        startFrame: job.captureStartFrame,
        endFrame: job.endFrame,
        frames: job.frames,
      };
      this.prefetchJob = null;
    }
  }

  private advanceScrubSeek(budgetMs: number): void {
    const job = this.scrubSeekJob;
    if (!job) return;

    const deadline = this.now() + budgetMs;
    while (job.cursorFrame < job.targetFrame) {
      const idx = job.cursorFrame - job.anchorFrame;
      const mask = idx < job.inputs.length ? job.inputs[idx] : 0;
      this.emulator.stepFrameHeadless(mask);
      job.cursorFrame += 1;
      if (this.now() >= deadline) {
        break;
      }
    }

    if (job.cursorFrame >= job.targetFrame) {
      this.currentFrame = job.targetFrame;
      this.emulator.renderCurrentFrame();
      this.scrubSeekJob = null;
    } else {
      this.currentFrame = job.cursorFrame;
    }
  }

  private chunkCovers(chunk: CachedReverseChunk, frame: number): boolean {
    return frame >= chunk.startFrame && frame <= chunk.endFrame;
  }

  private pickFrameFromChunk(chunk: CachedReverseChunk, desiredFrame: number): CachedFrame | null {
    const frames = chunk.frames;
    if (frames.length === 0) return null;
    if (desiredFrame < chunk.startFrame) {
      return frames[0].frameIndex < this.currentFrame ? frames[0] : null;
    }
    // Find latest cached frame <= desiredFrame (closest match to target reverse step).
    let best: CachedFrame | null = null;
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].frameIndex <= desiredFrame) {
        best = frames[i];
        break;
      }
    }
    return best ?? frames[0];
  }

  private findCachedFrame(targetFrame: number): CachedFrame | null {
    for (const chunk of [this.activeChunk, this.readyNextChunk]) {
      if (!chunk || !this.chunkCovers(chunk, targetFrame)) continue;
      let best: CachedFrame | null = null;
      let bestDist = Infinity;
      for (const f of chunk.frames) {
        const d = Math.abs(f.frameIndex - targetFrame);
        if (d < bestDist) {
          bestDist = d;
          best = f;
        }
      }
      if (best) return best;
    }
    return null;
  }

  private findBestAnchorAtOrBefore(
    targetFrame: number,
  ): { frameIndex: number; stateBytes: Uint8Array } | null {
    const bufferKf = this.buffer.findKeyframeAtOrBefore(targetFrame);
    let best: { frameIndex: number; stateBytes: Uint8Array } | null = bufferKf
      ? { frameIndex: bufferKf.frameIndex, stateBytes: bufferKf.stateBytes }
      : null;

    for (const skf of this.subKeyframes) {
      if (skf.frameIndex <= targetFrame && (!best || skf.frameIndex > best.frameIndex)) {
        best = skf;
      }
    }
    return best;
  }

  private pushSubKeyframe(frameIndex: number, stateBytes: Uint8Array): void {
    for (const existing of this.subKeyframes) {
      if (existing.frameIndex === frameIndex) return;
    }
    this.subKeyframes.push({ frameIndex, stateBytes });
    // Keep strictly bounded to at most 8 temporary sub-keyframes (~6.5 MB worst case).
    if (this.subKeyframes.length > 8) {
      this.subKeyframes.shift();
    }
  }

  private pruneSubKeyframesAbove(frameIndex: number): void {
    if (this.subKeyframes.length === 0) return;
    this.subKeyframes = this.subKeyframes.filter((skf) => skf.frameIndex <= frameIndex);
  }
}
