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

  it('suspends AudioContext, pauses silent unlock audio, releases iOS audioSession to auto, and recovers cleanly from iOS Safari interrupted state', async () => {
    const engine = new AudioEngine();
    const postMessage = vi.fn();
    const pauseSilent = vi.fn();
    const transitions: string[] = [];
    engine.onRawStateTransition((prev, next) => {
      transitions.push(`${prev} -> ${next}`);
    });

    const audioSession = { type: 'playback' };
    const origNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      value: { audioSession },
      configurable: true,
    });

    try {
      let ctxState: string = 'running';
      const ctxSuspend = vi.fn(async () => {
        ctxState = 'suspended';
      });
      const ctxResume = vi.fn(async () => {
        ctxState = 'running';
      });

      const internal = engine as unknown as {
        ctx: {
          readonly state: string;
          suspend: typeof ctxSuspend;
          resume: typeof ctxResume;
        };
        workletNode: { port: { postMessage: typeof postMessage } };
        silentAudioEl: { pause: typeof pauseSilent; currentTime: number };
        silentUnlocked: boolean;
      };

      internal.ctx = {
        get state() {
          return ctxState;
        },
        suspend: ctxSuspend,
        resume: ctxResume,
      };
      internal.workletNode = { port: { postMessage } };
      internal.silentAudioEl = { pause: pauseSilent, currentTime: 0.5 };
      internal.silentUnlocked = true;

      // Initial running state
      expect(engine.getState()).toBe('running');
      expect(engine.needsUserGestureToResume()).toBe(false);

      // Suspend -> clears worklet buffer, pauses silent audio element, releases audioSession to 'auto'
      await engine.suspend();
      expect(postMessage).toHaveBeenCalledWith({ type: 'clear' });
      expect(pauseSilent).toHaveBeenCalledTimes(1);
      expect(internal.silentAudioEl.currentTime).toBe(0);
      expect(internal.silentUnlocked).toBe(false);
      expect(audioSession.type).toBe('auto');
      expect(ctxSuspend).toHaveBeenCalledTimes(1);
      expect(engine.getState()).toBe('suspended');
      expect(engine.needsUserGestureToResume()).toBe(true);

      // Simulate iOS Safari lock-screen / phone-call interruption
      ctxState = 'interrupted';
      expect(engine.getState()).toBe('interrupted');
      expect(engine.getRawContextState()).toBe('interrupted');
      expect(engine.needsUserGestureToResume()).toBe(true);

      // Programmatic resume from 'interrupted' restores audioSession='playback' and calls ctx.resume()
      await engine.resume();
      expect(audioSession.type).toBe('playback');
      expect(ctxResume).toHaveBeenCalledTimes(1);
      expect(engine.getState()).toBe('running');
      expect(engine.needsUserGestureToResume()).toBe(false);

      // If Safari refuses programmatic resume after lock screen (leaves ctx in 'interrupted'),
      // needsUserGestureToResume() remains true so UI keeps Tap Audio / gesture unlock armed.
      ctxState = 'interrupted';
      ctxResume.mockRejectedValueOnce(new Error('NotAllowedError'));
      await engine.resume();
      expect(engine.getState()).toBe('interrupted');
      expect(engine.needsUserGestureToResume()).toBe(true);
      expect(transitions).toContain('suspended -> running');
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        value: origNavigator,
        configurable: true,
      });
    }
  });
});
