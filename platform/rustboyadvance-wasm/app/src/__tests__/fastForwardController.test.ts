import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FAST_FORWARD_SPEED,
  type EmulationStepTarget,
  FastForwardController,
  formatFastForwardPillText,
  formatFastForwardSpeedBadge,
  normalizeFastForwardSpeed,
  parseFastForwardSpeedSelectValue,
  stepEmulationTick,
} from '../fastForwardController';
import { FramePacer, GBA_FRAME_MS } from '../framePacer';
import { GBA_KEY_BIT } from '../gbaKeys';
import { decodeInputRuns, RollingReplayBuffer } from '../replayBuffer';
import { sha256Hex } from '../romUtils';

/**
 * Deterministic stateful fake GBA emulator whose internal state, SRAM, and
 * 240x160 framebuffer depend bit-for-bit on every stepped frame's 10-bit input mask
 * (and NEVER on whether intermediate canvas renders or audio samples were skipped).
 */
class DeterministicStepEmulator implements EmulationStepTarget {
  public frameNum = 0;
  public stateA = 0x811c9dc5;
  public stateB = 0x13579bdf;
  public sramByte = 0x42;
  private currentMask = 0;

  public stepCount = 0;
  public renderCount = 0;
  public collectedAudioCount = 0;
  public discardedAudioCount = 0;

  setPressedKeys(mask: number): void {
    this.currentMask = mask & 0x03ff;
  }

  stepFrame(): void {
    this.frameNum += 1;
    this.stepCount += 1;
    this.stateA = Math.imul(this.stateA ^ (this.currentMask + this.frameNum * 31), 16777619) >>> 0;
    this.stateB = Math.imul(this.stateB ^ ((this.stateA >>> 7) + this.currentMask * 17), 2246822519) >>> 0;
    if (this.currentMask & GBA_KEY_BIT.Start) {
      this.sramByte = (this.stateA ^ this.stateB ^ this.frameNum) & 0xff;
    }
  }

  renderFrame(): void {
    this.renderCount += 1;
  }

  saveState(): Uint8Array {
    const buf = new Uint8Array(13);
    const view = new DataView(buf.buffer);
    view.setUint32(0, this.frameNum, true);
    view.setUint32(4, this.stateA, true);
    view.setUint32(8, this.stateB, true);
    buf[12] = this.sramByte;
    return buf;
  }

  restoreSnapshot(bytes: Uint8Array): void {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.frameNum = view.getUint32(0, true);
    this.stateA = view.getUint32(4, true);
    this.stateB = view.getUint32(8, true);
    this.sramByte = bytes[12];
  }

  collectAudioSamples(): Float32Array {
    this.collectedAudioCount += 1;
    return new Float32Array([0.1, -0.1, 0.2, -0.2]);
  }

  discardAudioSamples(): void {
    this.discardedAudioCount += 1;
  }

  /** Computes a deterministic SHA-256 hash of a synthetic framebuffer derived from emulator state. */
  async framebufferHashHex(): Promise<string> {
    const fb = new Uint32Array(256);
    let x = this.stateA ^ this.frameNum;
    let y = this.stateB ^ (this.sramByte * 0x01010101);
    for (let i = 0; i < fb.length; i++) {
      x = Math.imul(x ^ (y + i), 16777619) >>> 0;
      y = ((y << 5) | (y >>> 27)) ^ x;
      fb[i] = x ^ y;
    }
    const digest = await sha256Hex(new Uint8Array(fb.buffer, fb.byteOffset, fb.byteLength));
    if (!digest) throw new Error('Expected SHA-256 digest');
    return digest;
  }
}

describe('FastForwardController state transitions, precedence, and stuck-state safety', () => {
  it('defaults to 3x speed and supports 2x, 3x, 4x, and unlimited transitions & badge formatting', () => {
    const controller = new FastForwardController();
    expect(controller.getSpeed()).toBe(DEFAULT_FAST_FORWARD_SPEED);
    expect(controller.getSpeed()).toBe(3);

    expect(formatFastForwardSpeedBadge(2)).toBe('2x');
    expect(formatFastForwardSpeedBadge(3)).toBe('3x');
    expect(formatFastForwardSpeedBadge(4)).toBe('4x');
    expect(formatFastForwardSpeedBadge('unlimited')).toBe('MAX');

    expect(formatFastForwardPillText(3)).toBe('\u00BB FF 3x');
    expect(formatFastForwardPillText('unlimited')).toBe('\u00BB FF MAX');

    expect(normalizeFastForwardSpeed(2)).toBe(2);
    expect(normalizeFastForwardSpeed(4)).toBe(4);
    expect(normalizeFastForwardSpeed('unlimited')).toBe('unlimited');
    expect(normalizeFastForwardSpeed(99)).toBe(3);
    expect(parseFastForwardSpeedSelectValue('unlimited')).toBe('unlimited');
    expect(parseFastForwardSpeedSelectValue('4')).toBe(4);
    expect(parseFastForwardSpeedSelectValue('bad')).toBe(3);

    controller.setContext({ inGame: true });
    controller.setSource('gamepad', true);
    expect(controller.getStatus().pillText).toBe('\u00BB FF 3x');

    controller.setSpeed('unlimited');
    expect(controller.getStatus().badgeText).toBe('MAX');
    expect(controller.getStatus().pillText).toBe('\u00BB FF MAX');

    controller.setSpeed(4);
    expect(controller.getStatus().badgeText).toBe('4x');
  });

  it('tracks all 5 hold/toggle sources independently without clobbering and interoperates Tab + HUD button', () => {
    const transitions: boolean[] = [];
    const controller = new FastForwardController({
      onStatusChange: (status, prevActive) => {
        if (status.active !== prevActive) {
          transitions.push(status.active);
        }
      },
    });
    controller.setContext({ inGame: true });

    // Hold LT + KeyF simultaneously -> releasing LT keeps FF active while KeyF is still held
    controller.setSource('gamepad', true);
    controller.setSource('keyboardHold', true);
    expect(controller.isActive()).toBe(true);
    controller.setSource('gamepad', false);
    expect(controller.isActive()).toBe(true);
    controller.setSource('keyboardHold', false);
    expect(controller.isActive()).toBe(false);
    expect(transitions).toEqual([true, false]);

    // Hold touch + Tab toggle -> releasing touch keeps FF active because Tab toggle is latched
    controller.setSource('touch', true);
    controller.toggleSource('keyboardToggle');
    expect(controller.isActive()).toBe(true);
    controller.setSource('touch', false);
    expect(controller.isActive()).toBe(true);

    // Clicking HUD FF button cleanly unlatches Tab toggle (no fighting between Tab and HUD)
    controller.toggleSource('hudButton');
    expect(controller.isActive()).toBe(false);
    expect(controller.isToggleActive()).toBe(false);
  });

  it('enforces explicit precedence: Rewind > Pause / Menu / Library > Fast-Forward > Normal', () => {
    const controller = new FastForwardController();

    // Library (inGame=false) blocks fast-forward even if source is set
    controller.setSource('gamepad', true);
    expect(controller.getEffectiveMode()).toBe('library');
    expect(controller.isActive()).toBe(false);

    // Entering game activates FF
    controller.setContext({ inGame: true });
    expect(controller.getEffectiveMode()).toBe('fast-forward');
    expect(controller.isActive()).toBe(true);

    // Rewind immediately preempts FF (LT + RT held simultaneously)
    controller.setContext({ rewinding: true });
    expect(controller.getEffectiveMode()).toBe('rewind');
    expect(controller.isActive()).toBe(false);

    // Releasing Rewind while LT is STILL held resumes FF predictably
    controller.setContext({ rewinding: false });
    expect(controller.getEffectiveMode()).toBe('fast-forward');
    expect(controller.isActive()).toBe(true);

    // Rewind preemption when LT is released BEFORE Rewind exits -> returns to normal (1x)
    controller.setContext({ rewinding: true });
    controller.setSource('gamepad', false);
    controller.setContext({ rewinding: false });
    expect(controller.getEffectiveMode()).toBe('normal');
    expect(controller.isActive()).toBe(false);

    // Pause / Settings Modal preempts latched FF toggle cleanly
    controller.toggleSource('keyboardToggle');
    expect(controller.isActive()).toBe(true);
    controller.setContext({ paused: true });
    expect(controller.getEffectiveMode()).toBe('paused');
    expect(controller.isActive()).toBe(false);

    controller.setContext({ paused: false, modalOpen: true });
    expect(controller.getEffectiveMode()).toBe('paused');
    expect(controller.isActive()).toBe(false);

    controller.setContext({ modalOpen: false });
    expect(controller.getEffectiveMode()).toBe('fast-forward');
    expect(controller.isActive()).toBe(true);

    // Rewind still has higher precedence than Pause (matches Pause + scrub-bar rewind)
    controller.setContext({ paused: true, rewinding: true });
    expect(controller.getEffectiveMode()).toBe('rewind');
    expect(controller.isActive()).toBe(false);
  });

  it('clears hold sources cleanly on blur/visibility/disconnect without leaking stuck state', () => {
    const controller = new FastForwardController();
    controller.setContext({ inGame: true });

    // Hold all 3 momentary sources (LT, KeyF, Touch)
    controller.setSource('gamepad', true);
    controller.setSource('keyboardHold', true);
    controller.setSource('touch', true);
    expect(controller.isActive()).toBe(true);

    // Simulated blur / visibilitychange(hidden) / modal open calls clearHoldSources()
    controller.clearHoldSources();
    expect(controller.isActive()).toBe(false);
    expect(controller.isHoldActive()).toBe(false);
    expect(controller.getSources()).toEqual({
      gamepad: false,
      keyboardHold: false,
      keyboardToggle: false,
      touch: false,
      hudButton: false,
    });

    // Exiting ROM / soft reset calls clearAll() which clears toggles too
    controller.toggleSource('hudButton');
    expect(controller.isActive()).toBe(true);
    controller.clearAll();
    expect(controller.isActive()).toBe(false);
    expect(controller.isToggleActive()).toBe(false);
  });
});

describe('Fast-Forward frame-skipping & deterministic replay buffer preservation', () => {
  it('preserves exact framebuffer hash when replaying frames fast-forwarded at 3x, 4x, and unlimited', async () => {
    const liveEmu = new DeterministicStepEmulator();
    const replayBuffer = new RollingReplayBuffer({
      maxBytes: 32 * 1024 * 1024,
      keyframeIntervalFrames: 60,
      rewindOptimized: true,
    });
    const pacer = new FramePacer();
    const pushedAudioChunks: Float32Array[] = [];

    // Deterministic input schedule varying every rAF tick (D-pad, A, B, Start/SRAM writes, shoulders)
    const inputPattern = [
      GBA_KEY_BIT.Right,
      GBA_KEY_BIT.Right | GBA_KEY_BIT.A,
      GBA_KEY_BIT.Down | GBA_KEY_BIT.B,
      GBA_KEY_BIT.Left | GBA_KEY_BIT.Start,
      GBA_KEY_BIT.Up | GBA_KEY_BIT.L | GBA_KEY_BIT.R,
      GBA_KEY_BIT.A | GBA_KEY_BIT.B,
      0,
    ];

    let timestamp = 1000;
    let fakeCpuClock = 0;

    // Phase 1: 30 ticks at 1x normal speed (establishes pre-FF snapshot + audio streaming)
    for (let tick = 0; tick < 30; tick++) {
      const mask = inputPattern[tick % inputPattern.length];
      stepEmulationTick({
        emulator: liveEmu,
        replayBuffer,
        pacer,
        timestampMs: timestamp,
        pressedMask: mask,
        fastForwardActive: false,
        fastForwardSpeed: 3,
        audioRunning: true,
        pushAudioSamples: (s) => pushedAudioChunks.push(s),
      });
      timestamp += GBA_FRAME_MS + 0.05;
    }

    const preFfFrame = liveEmu.frameNum;
    const preFfSnapshot = liveEmu.saveState();
    const audioBeforeFf = pushedAudioChunks.length;
    const rendersBefore3x = liveEmu.renderCount;
    const stepsBefore3x = liveEmu.stepCount;

    // Phase 2: 40 ticks at 3x fast-forward (steps ~3 frames per tick, renders ONLY once per tick!)
    for (let tick = 0; tick < 40; tick++) {
      const mask = inputPattern[(tick + 1) % inputPattern.length];
      const res = stepEmulationTick({
        emulator: liveEmu,
        replayBuffer,
        pacer,
        timestampMs: timestamp,
        pressedMask: mask,
        fastForwardActive: true,
        fastForwardSpeed: 3,
        audioRunning: true,
        pushAudioSamples: (s) => pushedAudioChunks.push(s),
      });
      expect(res.framesStepped).toBeGreaterThanOrEqual(3);
      expect(res.rendered).toBe(true);
      timestamp += GBA_FRAME_MS;
    }

    // Verify 3x frame-skipping: ~120 emulated frames stepped, only 40 canvas renders!
    expect(liveEmu.stepCount - stepsBefore3x).toBeGreaterThanOrEqual(119);
    expect(liveEmu.stepCount - stepsBefore3x).toBeLessThanOrEqual(121);
    expect(liveEmu.renderCount - rendersBefore3x).toBe(40);
    // Audio must NEVER be pushed during fast-forward (all FF audio discarded cleanly)
    expect(pushedAudioChunks.length).toBe(audioBeforeFf);

    // Phase 3: 15 ticks at 4x fast-forward
    const rendersBefore4x = liveEmu.renderCount;
    const stepsBefore4x = liveEmu.stepCount;
    for (let tick = 0; tick < 15; tick++) {
      const mask = inputPattern[(tick + 3) % inputPattern.length];
      const res = stepEmulationTick({
        emulator: liveEmu,
        replayBuffer,
        pacer,
        timestampMs: timestamp,
        pressedMask: mask,
        fastForwardActive: true,
        fastForwardSpeed: 4,
        audioRunning: true,
        pushAudioSamples: (s) => pushedAudioChunks.push(s),
      });
      expect(res.framesStepped).toBeGreaterThanOrEqual(4);
      expect(res.rendered).toBe(true);
      timestamp += GBA_FRAME_MS;
    }
    expect(liveEmu.stepCount - stepsBefore4x).toBeGreaterThanOrEqual(59);
    expect(liveEmu.stepCount - stepsBefore4x).toBeLessThanOrEqual(61);
    expect(liveEmu.renderCount - rendersBefore4x).toBe(15);

    // Phase 4: 20 ticks at 'unlimited' fast-forward (time-budgeted: ~1.5ms/frame inside 11ms budget -> 8 frames/tick, 1 render/tick!)
    const rendersBeforeUnlim = liveEmu.renderCount;
    const stepsBeforeUnlim = liveEmu.stepCount;
    for (let tick = 0; tick < 20; tick++) {
      const mask = inputPattern[(tick + 5) % inputPattern.length];
      const res = stepEmulationTick({
        emulator: liveEmu,
        replayBuffer,
        pacer,
        timestampMs: timestamp,
        pressedMask: mask,
        fastForwardActive: true,
        fastForwardSpeed: 'unlimited',
        audioRunning: true,
        pushAudioSamples: (s) => pushedAudioChunks.push(s),
        unlimitedBudgetMs: 11,
        unlimitedMaxFrames: 16,
        now: () => {
          fakeCpuClock += 0.75; // 2 calls per loop body or per step -> multiple frames per tick within budget
          return fakeCpuClock;
        },
      });
      expect(res.framesStepped).toBeGreaterThan(1);
      expect(res.framesStepped).toBeLessThanOrEqual(16);
      expect(res.rendered).toBe(true);
      timestamp += GBA_FRAME_MS + 0.05;
    }
    expect(liveEmu.stepCount - stepsBeforeUnlim).toBeGreaterThan(40);
    expect(liveEmu.renderCount - rendersBeforeUnlim).toBe(20);
    // Still zero audio pushed during unlimited fast-forward
    expect(pushedAudioChunks.length).toBe(audioBeforeFf);

    // Phase 5: Return to 1x normal speed for 15 ticks (verify audio resumes cleanly)
    for (let tick = 0; tick < 15; tick++) {
      const mask = inputPattern[(tick + 2) % inputPattern.length];
      stepEmulationTick({
        emulator: liveEmu,
        replayBuffer,
        pacer,
        timestampMs: timestamp,
        pressedMask: mask,
        fastForwardActive: false,
        fastForwardSpeed: 'unlimited',
        audioRunning: true,
        pushAudioSamples: (s) => pushedAudioChunks.push(s),
      });
      timestamp += GBA_FRAME_MS + 0.05;
    }
    expect(pushedAudioChunks.length).toBeGreaterThan(audioBeforeFf);

    // Capture live final state & framebuffer hash
    const liveFinalHash = await liveEmu.framebufferHashHex();
    const liveFinalFrame = liveEmu.frameNum;
    expect(replayBuffer.getCurrentFrameIndex()).toBe(liveFinalFrame);
    expect(replayBuffer.getKeyframes().length).toBeGreaterThan(3);

    // Replay Proof A: Restore the EXACT pre-FF snapshot and replay every recorded frame
    // from `preFfFrame` through `liveFinalFrame` using RollingReplayBuffer's recorded input log.
    const replayFromPreFf = new DeterministicStepEmulator();
    replayFromPreFf.restoreSnapshot(preFfSnapshot);
    const segmentInputs = replayBuffer.getInputSlice(preFfFrame, liveFinalFrame);
    expect(segmentInputs.length).toBe(liveFinalFrame - preFfFrame);
    for (let i = 0; i < segmentInputs.length; i++) {
      replayFromPreFf.setPressedKeys(segmentInputs[i]);
      replayFromPreFf.stepFrame();
    }
    expect(replayFromPreFf.frameNum).toBe(liveFinalFrame);
    expect(replayFromPreFf.sramByte).toBe(liveEmu.sramByte);
    expect(await replayFromPreFf.framebufferHashHex()).toBe(liveFinalHash);

    // Replay Proof B: Full RLE export from startKeyframe -> decode -> replay produces the exact same hash!
    const startKf = replayBuffer.getStartKeyframe();
    const exportedLog = replayBuffer.exportInputLog();
    expect(startKf).not.toBeNull();
    expect(exportedLog).not.toBeNull();
    const decodedMasks = decodeInputRuns(exportedLog!.runs);
    expect(decodedMasks.length).toBe(liveFinalFrame - startKf!.frameIndex);

    const replayFromStart = new DeterministicStepEmulator();
    replayFromStart.restoreSnapshot(startKf!.stateBytes);
    for (let i = 0; i < decodedMasks.length; i++) {
      replayFromStart.setPressedKeys(decodedMasks[i]);
      replayFromStart.stepFrame();
    }
    expect(replayFromStart.frameNum).toBe(liveFinalFrame);
    expect(await replayFromStart.framebufferHashHex()).toBe(liveFinalHash);
  });

  it('invokes pushAudioSamples only when not fast-forwarding and audio is running', () => {
    const emu = new DeterministicStepEmulator();
    const replay = new RollingReplayBuffer();
    const pacer = new FramePacer();
    const pushAudio = vi.fn();

    // Audio suspended -> discards audio
    stepEmulationTick({
      emulator: emu,
      replayBuffer: replay,
      pacer,
      timestampMs: 1000,
      pressedMask: 0,
      fastForwardActive: false,
      fastForwardSpeed: 3,
      audioRunning: false,
      pushAudioSamples: pushAudio,
    });
    expect(pushAudio).not.toHaveBeenCalled();
    expect(emu.discardedAudioCount).toBe(1);

    // Audio running at 1x -> collects and pushes audio
    stepEmulationTick({
      emulator: emu,
      replayBuffer: replay,
      pacer,
      timestampMs: 1000 + GBA_FRAME_MS + 0.1,
      pressedMask: GBA_KEY_BIT.A,
      fastForwardActive: false,
      fastForwardSpeed: 3,
      audioRunning: true,
      pushAudioSamples: pushAudio,
    });
    expect(pushAudio).toHaveBeenCalledTimes(1);
    expect(emu.collectedAudioCount).toBe(1);

    // Audio running during 3x FF -> discards all 3 frames' audio samples
    pushAudio.mockClear();
    const discardedBefore = emu.discardedAudioCount;
    stepEmulationTick({
      emulator: emu,
      replayBuffer: replay,
      pacer,
      timestampMs: 1000 + GBA_FRAME_MS * 2 + 0.2,
      pressedMask: GBA_KEY_BIT.A,
      fastForwardActive: true,
      fastForwardSpeed: 3,
      audioRunning: true,
      pushAudioSamples: pushAudio,
    });
    expect(pushAudio).not.toHaveBeenCalled();
    expect(emu.discardedAudioCount - discardedBefore).toBe(3);
  });
});
