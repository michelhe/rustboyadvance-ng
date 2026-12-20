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

  it('smoothly mutes/unmutes audio during fast-forward and handles FF <-> Rewind handoffs without audio blips or altering user mute', () => {
    const engine = new AudioEngine();
    const postMessage = vi.fn();
    const cancelScheduledValues = vi.fn();
    const setValueAtTime = vi.fn();
    const linearRampToValueAtTime = vi.fn();
    const setTargetAtTime = vi.fn();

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
    internal.ctx = { currentTime: 20.0, state: 'running' };
    internal.gainNode = {
      gain: {
        value: 0.75,
        cancelScheduledValues,
        setValueAtTime,
        linearRampToValueAtTime,
        setTargetAtTime,
      },
    };
    internal.workletNode = { port: { postMessage } };

    engine.setVolume(0.75);
    expect(engine.isMuted()).toBe(false);
    expect(engine.isFastForwardMuted()).toBe(false);

    // Enter fast-forward: 8ms fade-out to 0 + flush worklet buffer; user muted stays false
    engine.setFastForwardMuted(true);
    expect(engine.isFastForwardMuted()).toBe(true);
    expect(engine.isMuted()).toBe(false);
    expect(linearRampToValueAtTime).toHaveBeenCalledWith(0, 20.008);
    expect(postMessage).toHaveBeenCalledWith({ type: 'clear' });

    // Samples pushed during FF are dropped silently
    postMessage.mockClear();
    engine.pushSamples(new Float32Array([0.2, -0.2, 0.2, -0.2]));
    expect(postMessage).not.toHaveBeenCalled();

    // Direct handoff FF -> Rewind: setRewindMuted(true) then setFastForwardMuted(false)
    // must NOT trigger an unmute/remute gain ramp blip!
    linearRampToValueAtTime.mockClear();
    postMessage.mockClear();
    engine.setRewindMuted(true);
    engine.setFastForwardMuted(false);
    expect(linearRampToValueAtTime).not.toHaveBeenCalled();
    expect(engine.isRewindMuted()).toBe(true);
    expect(engine.isFastForwardMuted()).toBe(false);

    // Direct handoff Rewind -> FF (LT still held when RT released): still zero gain ramp blip!
    engine.setFastForwardMuted(true);
    engine.setRewindMuted(false);
    expect(linearRampToValueAtTime).not.toHaveBeenCalled();
    expect(engine.isFastForwardMuted()).toBe(true);
    expect(engine.isRewindMuted()).toBe(false);

    // Exit FF back to normal: flush buffer + smooth 12ms fade-in back to 0.75
    postMessage.mockClear();
    engine.setFastForwardMuted(false);
    expect(engine.isFastForwardMuted()).toBe(false);
    expect(postMessage).toHaveBeenCalledWith({ type: 'clear' });
    expect(linearRampToValueAtTime).toHaveBeenCalledWith(0.75, 20.012);

    // Preserves user mute preference when user already muted audio before FF
    engine.setMuted(true);
    engine.setFastForwardMuted(true);
    linearRampToValueAtTime.mockClear();
    engine.setFastForwardMuted(false);
    expect(engine.isMuted()).toBe(true);
    expect(linearRampToValueAtTime).toHaveBeenCalledWith(0, 20.012);
  });
});
