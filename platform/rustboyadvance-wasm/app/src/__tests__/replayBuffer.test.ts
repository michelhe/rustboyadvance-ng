import { describe, expect, it } from 'vitest';
import {
  decodeInputRuns,
  encodeInputRuns,
  GBA_FPS,
  RollingReplayBuffer,
} from '../replayBuffer';

describe('RollingReplayBuffer bounds, eviction, and input RLE alignment', () => {
  it('encodes and decodes per-frame pressed masks via compact RLE without loss', () => {
    const masks = [0, 0, 0, 1, 1, 16, 16, 16, 16, 0, 0x03ff];
    const runs = encodeInputRuns(masks);
    expect(runs).toEqual([
      [0, 3],
      [1, 2],
      [16, 4],
      [0, 1],
      [0x03ff, 1],
    ]);
    expect(decodeInputRuns(runs)).toEqual(masks);
  });

  it('maintains >= 30s window and stays within tight RAM cap by evicting oldest snapshots/screenshots', () => {
    // 8 MB cap, ~900 KB snapshots every 600 frames (10s), 115 KB screenshots every 240 frames
    const maxBytes = 8 * 1024 * 1024;
    const buf = new RollingReplayBuffer({ maxBytes });
    const fakeStateSize = 900 * 1024;
    const fakeRgbSize = 240 * 160 * 3;

    // Simulate 90 seconds (5400 frames)
    for (let f = 0; f < 90 * GBA_FPS; f++) {
      if (buf.shouldCaptureKeyframe()) {
        buf.recordKeyframe(new Uint8Array(fakeStateSize), 1.5, f * 16);
      }
      buf.recordFrameInput((f >> 4) & 0x03ff);
      if (buf.shouldCaptureScreenshot()) {
        buf.recordScreenshot(new Uint8Array(fakeRgbSize), f * 16);
      }
    }

    const stats = buf.getStats();
    expect(stats.estimatedBytes).toBeLessThanOrEqual(maxBytes);
    expect(stats.windowSeconds).toBeGreaterThanOrEqual(30);

    const log = buf.exportInputLog();
    expect(log).not.toBeNull();
    expect(log!.startFrame).toBe(buf.getStartKeyframe()!.frameIndex);
    expect(log!.frameCount).toBe(stats.windowFrames);
    expect(decodeInputRuns(log!.runs).length).toBe(stats.windowFrames);
  });

  it('reaches 60-120s window under default 32 MB budget and never collides screenshot with keyframe frame', () => {
    const buf = new RollingReplayBuffer({ maxBytes: 32 * 1024 * 1024 });
    const fakeStateSize = 850 * 1024;
    const fakeRgbSize = 240 * 160 * 3;
    let collisionCount = 0;

    // Simulate 150 seconds (9000 frames)
    for (let f = 0; f < 150 * GBA_FPS; f++) {
      const didKf = buf.shouldCaptureKeyframe();
      if (didKf) {
        buf.recordKeyframe(new Uint8Array(fakeStateSize), 2.0, f * 16);
      }
      buf.recordFrameInput(f % 17 === 0 ? 0x0011 : 0);
      const didShot = buf.shouldCaptureScreenshot();
      if (didShot) {
        if (didKf) collisionCount += 1;
        buf.recordScreenshot(new Uint8Array(fakeRgbSize), f * 16);
      }
    }

    expect(collisionCount).toBe(0);
    const stats = buf.getStats();
    expect(stats.estimatedBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(stats.windowSeconds).toBeGreaterThanOrEqual(120);
    expect(stats.windowSeconds).toBeLessThanOrEqual(131); // 120s + up to 1 keyframe interval
    expect(stats.avgSnapshotMs).toBeCloseTo(2.0, 5);
  });

  it('aligns startFrame and input sequence exactly after oldest keyframe eviction', () => {
    const buf = new RollingReplayBuffer({
      maxBytes: 8 * 1024 * 1024,
      keyframeIntervalFrames: 10,
      screenshotIntervalFrames: 20,
      maxWindowFrames: 25,
      minWindowFrames: 10,
    });

    for (let f = 0; f < 45; f++) {
      if (buf.shouldCaptureKeyframe()) {
        buf.recordKeyframe(new Uint8Array([f]), 1, f);
      }
      buf.recordFrameInput(f & 0x03ff);
    }

    const startKf = buf.getStartKeyframe()!;
    const log = buf.exportInputLog()!;
    const expanded = decodeInputRuns(log.runs);

    expect(log.startFrame).toBe(startKf.frameIndex);
    expect(expanded.length).toBe(45 - startKf.frameIndex);
    for (let i = 0; i < expanded.length; i++) {
      expect(expanded[i]).toBe((startKf.frameIndex + i) & 0x03ff);
    }
  });

  it('thins older keyframes in-place under rewindOptimized mode to keep 1s recent cadence AND 30s-120s window inside RAM cap', () => {
    const fakeStateSize = 850 * 1024;
    const fakeRgbSize = 240 * 160 * 3;

    // Default 32 MB budget: should maintain >= 120s window with 1s recent keyframes and zero screenshot collisions
    const buf32 = new RollingReplayBuffer({ maxBytes: 32 * 1024 * 1024, rewindOptimized: true });
    let collisions = 0;
    for (let f = 0; f < 140 * GBA_FPS; f++) {
      const didKf = buf32.shouldCaptureKeyframe();
      if (didKf) {
        buf32.recordKeyframe(new Uint8Array(fakeStateSize), 1.0, f * 16);
      }
      buf32.recordFrameInput(f & 0x03ff);
      const didShot = buf32.shouldCaptureScreenshot();
      if (didShot) {
        if (didKf) collisions += 1;
        buf32.recordScreenshot(new Uint8Array(fakeRgbSize), f * 16);
      }
    }
    expect(collisions).toBe(0);
    const stats32 = buf32.getStats();
    expect(stats32.estimatedBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(stats32.windowSeconds).toBeGreaterThanOrEqual(120);
    const kfs = buf32.getKeyframes();
    // Recent tail keyframes must be 60 frames (1s) apart!
    expect(kfs[kfs.length - 1].frameIndex - kfs[kfs.length - 2].frameIndex).toBe(60);

    // Tight 8 MB budget: must still guarantee >= 30s strictly inside 8 MB
    const buf8 = new RollingReplayBuffer({ maxBytes: 8 * 1024 * 1024, rewindOptimized: true });
    for (let f = 0; f < 60 * GBA_FPS; f++) {
      if (buf8.shouldCaptureKeyframe()) {
        buf8.recordKeyframe(new Uint8Array(900 * 1024), 1.0, f * 16);
      }
      buf8.recordFrameInput(f & 0x03ff);
      if (buf8.shouldCaptureScreenshot()) {
        buf8.recordScreenshot(new Uint8Array(fakeRgbSize), f * 16);
      }
    }
    const stats8 = buf8.getStats();
    expect(stats8.estimatedBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(stats8.windowSeconds).toBeGreaterThanOrEqual(30);
  });

  it('truncates future keyframes, screenshots, and inputs cleanly on rewind commit and supports toggling rewindOptimized', () => {
    const buf = new RollingReplayBuffer({ maxBytes: 32 * 1024 * 1024, rewindOptimized: true });
    for (let f = 0; f < 250; f++) {
      if (buf.shouldCaptureKeyframe()) {
        buf.recordKeyframe(new Uint8Array([f & 0xff]), 1, f * 16);
      }
      buf.recordFrameInput((f * 3) & 0x03ff);
      if (buf.shouldCaptureScreenshot()) {
        buf.recordScreenshot(new Uint8Array([f & 0xff]), f * 16);
      }
    }

    expect(buf.findKeyframeAtOrBefore(135)?.frameIndex).toBe(120);
    const slice = buf.getInputSlice(120, 135);
    expect(slice.length).toBe(15);
    expect(slice[0]).toBe((120 * 3) & 0x03ff);

    buf.truncateToFrame(135);
    expect(buf.getEndFrame()).toBe(135);
    expect(buf.getKeyframes().every((k) => k.frameIndex <= 135)).toBe(true);
    expect(buf.getScreenshots().every((s) => s.frameIndex < 135)).toBe(true);

    const log = buf.exportInputLog()!;
    expect(log.endFrame).toBe(135);
    expect(decodeInputRuns(log.runs).length).toBe(135);

    // Disabling rewindOptimized reverts keyframe cadence to PR #251 10s interval (600 frames)
    buf.setRewindOptimized(false);
    expect(buf.isRewindOptimized()).toBe(false);
    expect(buf.getStats().keyframeIntervalFrames).toBe(600);
  });
});
