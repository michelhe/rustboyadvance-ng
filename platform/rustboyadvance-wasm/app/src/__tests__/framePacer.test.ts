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

  it('scales step count cleanly during fast-forward', () => {
    const pacer = new FramePacer();
    pacer.tick(1000, 2);

    // 1 GBA frame worth of wall time at 2x speed -> 2 frames
    expect(pacer.tick(1000 + GBA_FRAME_MS + 0.1, 2)).toBe(2);
  });
});
