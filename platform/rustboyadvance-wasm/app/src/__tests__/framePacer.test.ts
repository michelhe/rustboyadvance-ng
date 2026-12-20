import { describe, expect, it } from 'vitest';
import { FramePacer, GBA_FRAME_MS } from '../framePacer';

describe('FramePacer', () => {
  it('runs 1 frame on initial tick and paces steadily at ~59.7275 Hz', () => {
    const pacer = new FramePacer();
    expect(pacer.tick(1000)).toBe(1);

    // Half a GBA frame elapsed -> 0 frames
    expect(pacer.tick(1000 + GBA_FRAME_MS * 0.5)).toBe(0);

    // Full GBA frame elapsed -> 1 frame
    expect(pacer.tick(1000 + GBA_FRAME_MS * 1.05)).toBe(1);
  });

  it('clamps huge backgrounding gaps so resuming does not cause speed bursts', () => {
    const pacer = new FramePacer({ maxDeltaMs: 100 });
    pacer.tick(1000);

    // Simulate returning from iOS app switch 30 seconds later
    const frames = pacer.tick(31_000);
    expect(frames).toBe(1);
  });

  it('scales step count cleanly during fast-forward (2x, 3x, 4x) and resets debt on return to 1x', () => {
    for (const speed of [2, 3, 4] as const) {
      const pacer = new FramePacer();
      pacer.tick(1000, speed);

      // 1 GBA frame worth of wall time at Nx speed -> N frames
      expect(pacer.tick(1000 + GBA_FRAME_MS + 0.1, speed)).toBe(speed);

      // Returning to 1x on the next normal frame should step exactly 1 frame (no burst)
      expect(pacer.tick(1000 + GBA_FRAME_MS * 2 + 0.1, 1)).toBe(1);
    }
  });

  it('runs time-budgeted and frame-capped stepping in unlimited mode and resumes 1x cleanly', () => {
    const pacer = new FramePacer();
    pacer.tick(1000, 1);

    // Budget cap: 3ms per step, 11ms budget -> executes 4 frames (0, 3, 6, 9 -> stops at 12 >= 11)
    let fakeNow = 0;
    let stepped = 0;
    const countBudget = pacer.runUnlimitedTick(
      1000 + GBA_FRAME_MS,
      () => {
        stepped += 1;
        fakeNow += 3;
      },
      { budgetMs: 11, maxFrames: 16, now: () => fakeNow },
    );
    expect(countBudget).toBe(4);
    expect(stepped).toBe(4);

    // Hard frame cap: fast steps (0.1ms each) cap strictly at maxFrames = 16
    fakeNow = 0;
    const countCap = pacer.runUnlimitedTick(
      1000 + GBA_FRAME_MS * 2,
      () => {
        fakeNow += 0.1;
      },
      { budgetMs: 11, maxFrames: 16, now: () => fakeNow },
    );
    expect(countCap).toBe(16);

    // Always executes at least 1 frame even if a single frame exceeds budgetMs
    fakeNow = 0;
    const countSlow = pacer.runUnlimitedTick(
      1000 + GBA_FRAME_MS * 3,
      () => {
        fakeNow += 25;
      },
      { budgetMs: 11, maxFrames: 16, now: () => fakeNow },
    );
    expect(countSlow).toBe(1);

    // Returning to 1x after unlimited steps exactly 1 frame (no debt burst or stall)
    expect(pacer.tick(1000 + GBA_FRAME_MS * 4 + 0.1, 1)).toBe(1);
  });

  it('paces smoothly on a steady 60Hz display (~59.7275 Hz GBA rate without bursts)', () => {
    const pacer = new FramePacer();
    const dt60 = 1000 / 60; // 16.6667 ms
    let totalFrames = 0;
    let maxPerTick = 0;
    let zeroTicks = 0;

    // Simulate 10 seconds (600 rAF ticks at 60Hz)
    for (let i = 0; i < 600; i++) {
      const frames = pacer.tick(1000 + i * dt60, 1);
      totalFrames += frames;
      if (frames > maxPerTick) maxPerTick = frames;
      if (frames === 0) zeroTicks += 1;
    }

    // At 1x on 60Hz, never step >1 frame per rAF tick; ~597 frames over 10s (~2-4 repeated refreshes)
    expect(maxPerTick).toBe(1);
    expect(totalFrames).toBeGreaterThanOrEqual(596);
    expect(totalFrames).toBeLessThanOrEqual(598);
    expect(zeroTicks).toBeGreaterThanOrEqual(2);
    expect(zeroTicks).toBeLessThanOrEqual(4);
  });

  it('paces cleanly on a 120Hz ProMotion display (alternating 1/0 without multi-frame bursts)', () => {
    const pacer = new FramePacer();
    const dt120 = 1000 / 120; // 8.3333 ms
    let totalFrames = 0;
    let maxPerTick = 0;

    // Simulate 10 seconds (1200 rAF ticks at 120Hz ProMotion)
    for (let i = 0; i < 1200; i++) {
      const frames = pacer.tick(1000 + i * dt120, 1);
      totalFrames += frames;
      if (frames > maxPerTick) maxPerTick = frames;
    }

    // Never runs >1 emulated frame on a single 120Hz rAF tick; matches ~59.7275 Hz GBA clock
    expect(maxPerTick).toBe(1);
    expect(totalFrames).toBeGreaterThanOrEqual(596);
    expect(totalFrames).toBeLessThanOrEqual(598);
  });
});
