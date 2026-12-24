import { describe, expect, it, vi } from 'vitest';
import { decodeInputRuns, GBA_FPS, RollingReplayBuffer } from '../replayBuffer';
import {
  RewindController,
  type RewindEmulatorAdapter,
  Rgb565CanvasRenderer,
} from '../rewindController';

/**
 * Deterministic stateful fake GBA emulator whose state, framebuffer, and SRAM depend
 * deterministically on every single frame's pressed key mask.
 */
class DeterministicFakeEmulator implements RewindEmulatorAdapter {
  public frameNum = 0;
  public accum = 0x12345678;
  public sramByte = 0xff;
  public renderedFrames = 0;
  public discardedAudioCount = 0;

  step(mask: number): void {
    this.frameNum += 1;
    // Mix frameNum, previous accum, and pressed mask deterministically (32-bit FNV-like step).
    this.accum = Math.imul(this.accum ^ (mask + 0x9e3779b9 + this.frameNum), 16777619) >>> 0;
    // Simulate in-game SRAM save when Start (bit 3) is pressed.
    if (mask & (1 << 3)) {
      this.sramByte = (this.accum ^ this.frameNum) & 0xff;
    }
  }

  saveState(): Uint8Array {
    const buf = new Uint8Array(12);
    const view = new DataView(buf.buffer);
    view.setUint32(0, this.frameNum, true);
    view.setUint32(4, this.accum, true);
    buf[8] = this.sramByte;
    return buf;
  }

  restoreSnapshot(stateBytes: Uint8Array): void {
    const view = new DataView(stateBytes.buffer, stateBytes.byteOffset, stateBytes.byteLength);
    this.frameNum = view.getUint32(0, true);
    this.accum = view.getUint32(4, true);
    this.sramByte = stateBytes[8];
  }

  stepFrameHeadless(pressedMask: number): void {
    this.step(pressedMask);
    this.discardedAudioCount += 1;
  }

  stepFramesHeadless(inputs: Uint16Array): void {
    for (let i = 0; i < inputs.length; i++) {
      this.step(inputs[i]);
    }
    this.discardedAudioCount += 1;
  }

  captureFrameRgb565(): Uint16Array {
    // Encode frameNum and accum tag directly into a compact pixel buffer for exact assertions.
    const fb = new Uint16Array(4);
    fb[0] = this.frameNum & 0xffff;
    fb[1] = this.accum & 0xffff;
    fb[2] = (this.accum >>> 16) & 0xffff;
    fb[3] = this.sramByte;
    return fb;
  }

  renderCurrentFrame(): void {
    this.renderedFrames += 1;
  }

  discardAudioSamples(): void {
    this.discardedAudioCount += 1;
  }
}

function recordFrames(
  emu: DeterministicFakeEmulator,
  buf: RollingReplayBuffer,
  count: number,
  inputAt: (f: number) => number,
): void {
  for (let i = 0; i < count; i++) {
    const f = buf.getCurrentFrameIndex();
    if (buf.shouldCaptureKeyframe()) {
      buf.recordKeyframe(emu.saveState(), 0.9, f * 16);
    }
    const mask = inputAt(f);
    buf.recordFrameInput(mask);
    emu.step(mask);
  }
}

describe('RewindController smooth stepping, truncation, determinism, and edge cases', () => {
  it('steps smoothly backward at 2x, 3x, and 4x across dense and coarse keyframes and clamps cleanly at buffer start', () => {
    for (const speed of [2, 3, 4] as const) {
      const emu = new DeterministicFakeEmulator();
      const buf = new RollingReplayBuffer({
        maxBytes: 32 * 1024 * 1024,
        rewindOptimized: true,
      });

      // Record 15 seconds (900 frames) so both coarse (5s) and dense recent (1s) keyframes exist.
      recordFrames(emu, buf, 15 * GBA_FPS, (f) => (f * 7) & 0x03ff);

      const renderedFrames: number[] = [];
      let clock = 0;
      const rewind = new RewindController(buf, emu, {
        speed,
        chunkFrames: 60,
        stepBudgetMs: 100, // generous budget in test so prefetch always completes
        now: () => {
          clock += 0.01;
          return clock;
        },
        renderRgb565: (pixels) => {
          renderedFrames.push(pixels[0]);
        },
      });

      expect(rewind.beginHold(false)).toBe(true);
      expect(rewind.isActive()).toBe(true);

      // Tick until clamped at buffer start.
      let ticks = 0;
      while (!rewind.getStatus().clampedAtStart && ticks < 1000) {
        rewind.tick();
        ticks += 1;
      }

      const status = rewind.getStatus();
      expect(status.clampedAtStart).toBe(true);
      expect(status.currentFrame).toBe(buf.getStartFrame());
      expect(renderedFrames.length).toBeGreaterThan(200);

      // Every rendered reverse frame must be strictly monotonically decreasing (smooth reverse, no loops).
      for (let i = 1; i < renderedFrames.length; i++) {
        expect(renderedFrames[i]).toBeLessThan(renderedFrames[i - 1]);
      }

      // Extra ticks at buffer start stay clamped without crashing or looping.
      const beforeCount = renderedFrames.length;
      rewind.tick();
      rewind.tick();
      expect(rewind.getStatus().currentFrame).toBe(buf.getStartFrame());
      expect(renderedFrames.length).toBe(beforeCount);

      // Commit at startFrame: frees all temp caches and truncates future cleanly.
      const commit = rewind.commitAndExit();
      expect(commit).not.toBeNull();
      expect(commit!.finalFrame).toBe(buf.getStartFrame());
      expect(rewind.isActive()).toBe(false);
      expect(rewind.getCurrentTempBytes()).toBe(0);
      expect(buf.getEndFrame()).toBe(buf.getStartFrame());
      expect(buf.canRewind()).toBe(false);
      expect(emu.frameNum).toBe(buf.getStartFrame());
    }
  });

  it('proves bit-exact rewind-resume determinism after truncating abandoned future and applying new inputs', () => {
    const live = new DeterministicFakeEmulator();
    const buf = new RollingReplayBuffer({
      maxBytes: 32 * 1024 * 1024,
      rewindOptimized: true,
    });

    const initialInput = (f: number) => ((f * 11 + 3) & 0x03ff) & ~(1 << 3);
    // Run 300 frames (5 seconds).
    recordFrames(live, buf, 300, initialInput);

    // Rewind back to frame 137 (mid-segment between keyframes).
    const rewind = new RewindController(buf, live, { speed: 2, stepBudgetMs: 100 });
    expect(rewind.scrubToFrame(137, false)).toBe(true);
    const commit = rewind.commitAndExit()!;
    expect(commit.finalFrame).toBe(137);
    expect(buf.getEndFrame()).toBe(137);

    // Resume forward with new branch inputs for 100 frames.
    const branchInputs = Array.from({ length: 100 }, (_, i) => ((i * 5 + 1) & 0x03ff));
    for (let i = 0; i < branchInputs.length; i++) {
      if (buf.shouldCaptureKeyframe()) {
        buf.recordKeyframe(live.saveState(), 1, (137 + i) * 16);
      }
      buf.recordFrameInput(branchInputs[i]);
      live.step(branchInputs[i]);
    }

    // Build an independent reference emulator that NEVER ran abandoned frames 137..300.
    const reference = new DeterministicFakeEmulator();
    for (let f = 0; f < 137; f++) {
      reference.step(initialInput(f));
    }
    for (const mask of branchInputs) {
      reference.step(mask);
    }

    expect(live.frameNum).toBe(reference.frameNum);
    expect(live.accum).toBe(reference.accum);
    expect(live.sramByte).toBe(reference.sramByte);

    // Also verify PR #251 debug replay export from truncated+resumed buffer reproduces exact state!
    const startKf = buf.getStartKeyframe()!;
    const exportedLog = buf.exportInputLog()!;
    const expanded = decodeInputRuns(exportedLog.runs);
    expect(exportedLog.startFrame).toBe(startKf.frameIndex);
    expect(exportedLog.frameCount).toBe(237);

    const coldReplay = new DeterministicFakeEmulator();
    coldReplay.restoreSnapshot(startKf.stateBytes);
    for (const mask of expanded) {
      coldReplay.step(mask);
    }
    expect(coldReplay.frameNum).toBe(reference.frameNum);
    expect(coldReplay.accum).toBe(reference.accum);
  });

  it('preserves paused state when rewinding or scrubbing while paused', () => {
    const emu = new DeterministicFakeEmulator();
    const buf = new RollingReplayBuffer({ maxBytes: 16 * 1024 * 1024, rewindOptimized: true });
    recordFrames(emu, buf, 180, (f) => f & 0x03ff);

    const rewind = new RewindController(buf, emu, { speed: 3, stepBudgetMs: 100 });
    expect(rewind.beginHold(true)).toBe(true);
    for (let i = 0; i < 10; i++) rewind.tick();

    const commit = rewind.commitAndExit()!;
    expect(commit.wasPausedBeforeRewind).toBe(true);
    expect(commit.finalFrame).toBeLessThan(180);
    expect(emu.frameNum).toBe(commit.finalFrame);
  });

  it('handles rapid hold/release cycles (including 0-frame cycles) without corrupting buffer or leaking temp RAM', () => {
    const emu = new DeterministicFakeEmulator();
    const buf = new RollingReplayBuffer({ maxBytes: 16 * 1024 * 1024, rewindOptimized: true });
    recordFrames(emu, buf, 240, (f) => (f * 3) & 0x03ff);

    const rewind = new RewindController(buf, emu, { speed: 2, stepBudgetMs: 100 });

    // Rapidly begin/release 15 times with varying tick counts (0, 1, 2, 0, ...).
    for (let cycle = 0; cycle < 15; cycle++) {
      expect(rewind.beginHold(false)).toBe(true);
      // Idempotent second beginHold while already active
      expect(rewind.beginHold(false)).toBe(true);

      const ticks = cycle % 3;
      for (let t = 0; t < ticks; t++) {
        rewind.tick();
      }
      const res = rewind.commitAndExit();
      expect(res).not.toBeNull();
      // Idempotent second commitAndExit when idle
      expect(rewind.commitAndExit()).toBeNull();
      expect(rewind.getCurrentTempBytes()).toBe(0);
      expect(emu.frameNum).toBe(buf.getEndFrame());

      // Advance 5 forward frames between cycles.
      recordFrames(emu, buf, 5, (f) => (f ^ cycle) & 0x03ff);
    }

    // Verify exported input log remains completely aligned with startKeyframe -> endFrame.
    const log = buf.exportInputLog()!;
    expect(log.startFrame).toBe(buf.getStartFrame());
    expect(log.endFrame).toBe(buf.getEndFrame());
    expect(decodeInputRuns(log.runs).length).toBe(buf.getEndFrame() - buf.getStartFrame());
  });

  it('returns false cleanly when attempting to rewind with empty buffer', () => {
    const emu = new DeterministicFakeEmulator();
    const buf = new RollingReplayBuffer({ rewindOptimized: true });
    const rewind = new RewindController(buf, emu);

    expect(rewind.beginHold(false)).toBe(false);
    expect(rewind.scrubToFrame(0, false)).toBe(false);
    expect(rewind.isActive()).toBe(false);
    expect(rewind.commitAndExit()).toBeNull();
  });

  it('draws every RGB565 frame color through the color LUT without per-frame allocation', () => {
    // Give every RGB555 color a distinct LUT entry so a swapped or dropped channel bit shows up.
    const colorLut = Uint32Array.from({ length: 1 << 15 }, (_, color) => 0xff000000 | color);
    const pixels = Uint16Array.from({ length: 240 * 160 }, (_, i) => {
      const color = i & 0x7fff;
      const r5 = color & 0x1f;
      const g5 = (color >> 5) & 0x1f;
      const b5 = color >> 10;
      return (r5 << 11) | (g5 << 6) | b5;
    });

    const putImageData = vi.fn();
    const createImageData = vi.fn((w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }));
    const fakeCtx = { createImageData, putImageData } as unknown as CanvasRenderingContext2D;

    const renderer = new Rgb565CanvasRenderer(colorLut);
    renderer.render(pixels, fakeCtx);
    renderer.render(pixels, fakeCtx);

    // ImageData created once and reused on subsequent frames
    expect(createImageData).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledTimes(2);
    const img = putImageData.mock.calls[0][0] as ImageData;
    const drawn = new Uint32Array(img.data.buffer);
    expect(drawn).toEqual(Uint32Array.from(pixels, (_, i) => colorLut[i & 0x7fff]));
  });
});
