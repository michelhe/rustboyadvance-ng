import { describe, expect, it, vi } from 'vitest';
import { AudioEngine } from '../audioEngine';

describe('AudioEngine rewind mute, gain ramp, and worklet/fallback flush', () => {
  it('mutes and flushes worklet ring buffer during rewind without changing user mute setting', () => {
    const engine = new AudioEngine();
    const postMessage = vi.fn();
    const cancelScheduledValues = vi.fn();
    const setValueAtTime = vi.fn();
    const linearRampToValueAtTime = vi.fn();
    const setTargetAtTime = vi.fn();

    // Inject mock AudioContext, GainNode, and AudioWorkletNode for unit testing.
    const internal = engine as unknown as {
      ctx: { currentTime: number; state: string };
      gainNode: {
        gain: {
          value: number;
          cancelScheduledValues: typeof cancelScheduledValues;
          setValueAtTime: typeof setValueAtTime;
          linearRampToValueAtTime: typeof linearRampToValueAtTime;
          setTargetAtTime: typeof setTargetAtTime;
        };
      };
      workletNode: { port: { postMessage: typeof postMessage } };
    };
    internal.ctx = { currentTime: 10.0, state: 'running' };
    internal.gainNode = {
      gain: {
        value: 0.8,
        cancelScheduledValues,
        setValueAtTime,
        linearRampToValueAtTime,
        setTargetAtTime,
      },
    };
    internal.workletNode = { port: { postMessage } };

    engine.setVolume(0.8);
    expect(engine.isMuted()).toBe(false);
    expect(engine.isRewindMuted()).toBe(false);

    // Enter rewind: smooth 8ms ramp to 0 + flush worklet ring buffer.
    engine.setRewindMuted(true);
    expect(engine.isRewindMuted()).toBe(true);
    expect(engine.isMuted()).toBe(false); // User mute preference untouched!
    expect(linearRampToValueAtTime).toHaveBeenCalledWith(0, 10.008);
    expect(postMessage).toHaveBeenCalledWith({ type: 'clear' });

    // Samples pushed during rewind must be dropped silently.
    postMessage.mockClear();
    engine.pushSamples(new Float32Array([0.5, 0.5, 0.5, 0.5]));
    expect(postMessage).not.toHaveBeenCalled();

    // Exit rewind: flush stale samples again + smooth 12ms fade-in back to 0.8 volume.
    linearRampToValueAtTime.mockClear();
    engine.setRewindMuted(false);
    expect(engine.isRewindMuted()).toBe(false);
    expect(postMessage).toHaveBeenCalledWith({ type: 'clear' });
    expect(linearRampToValueAtTime).toHaveBeenCalledWith(0.8, 10.012);

    // If user had muted audio before rewind, exiting rewind keeps target gain at 0.
    engine.setMuted(true);
    engine.setRewindMuted(true);
    linearRampToValueAtTime.mockClear();
    engine.setRewindMuted(false);
    expect(engine.isMuted()).toBe(true);
    expect(linearRampToValueAtTime).toHaveBeenCalledWith(0, 10.012);
  });
});
