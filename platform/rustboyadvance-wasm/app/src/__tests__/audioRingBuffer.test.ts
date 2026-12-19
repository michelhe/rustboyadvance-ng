import { describe, expect, it } from 'vitest';
import { scheduleFallbackAudioBuffer, StereoAudioRingBuffer } from '../audioRingBuffer';

describe('StereoAudioRingBuffer', () => {
  it('streams interleaved stereo samples FIFO with wrap-around', () => {
    const rb = new StereoAudioRingBuffer(4); // 4 stereo frames = 8 floats
    rb.pushInterleaved(new Float32Array([0.1, -0.1, 0.2, -0.2, 0.3, -0.3]));
    expect(rb.availableFrames).toBe(3);

    const l1 = new Float32Array(2);
    const r1 = new Float32Array(2);
    rb.popStereo(l1, r1);
    expect(Array.from(l1).map((v) => Number(v.toFixed(2)))).toEqual([0.1, 0.2]);
    expect(Array.from(r1).map((v) => Number(v.toFixed(2)))).toEqual([-0.1, -0.2]);
    expect(rb.availableFrames).toBe(1);

    // Push 3 more frames to force wrap-around across the ring boundary
    rb.pushInterleaved(new Float32Array([0.4, -0.4, 0.5, -0.5, 0.6, -0.6]));
    expect(rb.availableFrames).toBe(4);

    const l2 = new Float32Array(4);
    const r2 = new Float32Array(4);
    rb.popStereo(l2, r2);
    expect(Array.from(l2).map((v) => Number(v.toFixed(2)))).toEqual([0.3, 0.4, 0.5, 0.6]);
    expect(Array.from(r2).map((v) => Number(v.toFixed(2)))).toEqual([-0.3, -0.4, -0.5, -0.6]);
    expect(rb.overruns).toBe(0);
    expect(rb.underruns).toBe(0);
  });

  it('drops oldest samples on overrun to keep latency bounded', () => {
    const rb = new StereoAudioRingBuffer(2); // capacity = 2 stereo frames
    rb.pushInterleaved(new Float32Array([0.1, -0.1, 0.2, -0.2, 0.3, -0.3, 0.4, -0.4]));
    expect(rb.availableFrames).toBe(2);
    expect(rb.overruns).toBe(1);

    const left = new Float32Array(2);
    const right = new Float32Array(2);
    rb.popStereo(left, right);
    expect(Array.from(left).map((v) => Number(v.toFixed(2)))).toEqual([0.3, 0.4]);
    expect(Array.from(right).map((v) => Number(v.toFixed(2)))).toEqual([-0.3, -0.4]);
  });

  it('fades smoothly toward zero on underrun instead of hard clipping to zero', () => {
    const rb = new StereoAudioRingBuffer(4);
    rb.pushInterleaved(new Float32Array([0.5, -0.5]));

    const left = new Float32Array(4);
    const right = new Float32Array(4);
    rb.popStereo(left, right);

    expect(left[0]).toBeCloseTo(0.5, 5);
    expect(left[1]).toBeCloseTo(0.5 * 0.92, 5);
    expect(left[2]).toBeCloseTo(0.5 * 0.92 * 0.92, 5);
    expect(right[1]).toBeCloseTo(-0.5 * 0.92, 5);
    expect(rb.underruns).toBe(1);
  });

  it('schedules fallback buffers gaplessly and clamps excessive lead time', () => {
    const first = scheduleFallbackAudioBuffer(1.0, 0, 0.02);
    expect(first.startTime).toBeCloseTo(1.0, 5);
    expect(first.nextPlaybackHead).toBeCloseTo(1.02, 5);

    const second = scheduleFallbackAudioBuffer(1.01, first.nextPlaybackHead, 0.02);
    expect(second.startTime).toBeCloseTo(1.02, 5);
    expect(second.nextPlaybackHead).toBeCloseTo(1.04, 5);

    // Clamp drift > 150ms ahead
    const clamped = scheduleFallbackAudioBuffer(1.0, 5.0, 0.02);
    expect(clamped.startTime).toBeCloseTo(1.15, 5);
  });
});
