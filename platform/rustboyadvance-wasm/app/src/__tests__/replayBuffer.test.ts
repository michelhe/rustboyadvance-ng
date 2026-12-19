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
});
