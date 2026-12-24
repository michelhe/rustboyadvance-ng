import { describe, expect, it, vi } from 'vitest';
import { FastForwardController } from '../fastForwardController';
import { GBA_FPS, RollingReplayBuffer } from '../replayBuffer';
import {
  RewindController,
  type RewindEmulatorAdapter,
  Rgb565CanvasRenderer,
} from '../rewindController';
import {
  DEFAULT_REWIND_VISUAL_EFFECT,
  normalizeRewindVisualEffect,
  REWIND_BEZEL_EFFECT_CLASS,
  REWIND_CANVAS_EFFECT_CLASS,
  REWIND_OVERLAY_EFFECT_CLASS,
  RewindVisualEffectController,
  type RewindVisualResetReason,
} from '../rewindVisualEffect';
import { sha256Hex } from '../romUtils';

class FakeClassList {
  private readonly tokens = new Set<string>();
  public toggleCalls = 0;

  toggle(token: string, force?: boolean): boolean {
    this.toggleCalls += 1;
    if (force === undefined) {
      if (this.tokens.has(token)) {
        this.tokens.delete(token);
        return false;
      }
      this.tokens.add(token);
      return true;
    }
    if (force) {
      this.tokens.add(token);
      return true;
    }
    this.tokens.delete(token);
    return false;
  }

  contains(token: string): boolean {
    return this.tokens.has(token);
  }

  add(token: string): void {
    this.tokens.add(token);
  }
}

function makeDomTargets() {
  const bezel = { classList: new FakeClassList() };
  const canvas = { classList: new FakeClassList() };
  const overlay = { classList: new FakeClassList() };
  return { bezel, canvas, overlay };
}

/**
 * Deterministic stateful fake GBA emulator producing a full-color 240x160 RGB24 & RGB565
 * framebuffer derived strictly from frame number, state accumulator, and input masks.
 */
class DeterministicColorEmulator implements RewindEmulatorAdapter {
  public frameNum = 0;
  public accum = 0x51a7f3c9;
  public sramByte = 0xaa;
  public renderedFrames = 0;

  step(mask: number): void {
    this.frameNum += 1;
    this.accum = Math.imul(this.accum ^ (mask + 0x9e3779b9 + this.frameNum), 16777619) >>> 0;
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
  }

  stepFramesHeadless(inputs: Uint16Array): void {
    for (let i = 0; i < inputs.length; i++) {
      this.step(inputs[i]);
    }
  }

  /** Produces a colorful 240x160 RGB24 framebuffer (as used for screenshots & SHA-256). */
  getFramebufferRgb24(): Uint8Array {
    const rgb = new Uint8Array(240 * 160 * 3);
    let x = this.accum ^ this.frameNum;
    for (let i = 0; i < 240 * 160; i++) {
      x = Math.imul(x ^ (i + 1 + this.sramByte), 16777619) >>> 0;
      const base = i * 3;
      rgb[base] = (x >>> 16) & 0xff; // R
      rgb[base + 1] = (x >>> 8) & 0xff; // G
      rgb[base + 2] = x & 0xff; // B
    }
    return rgb;
  }

  captureFrameRgb565(): Uint16Array {
    const rgb = this.getFramebufferRgb24();
    const out = new Uint16Array(240 * 160);
    for (let i = 0; i < out.length; i++) {
      const r5 = rgb[i * 3] >>> 3;
      const g6 = rgb[i * 3 + 1] >>> 2;
      const b5 = rgb[i * 3 + 2] >>> 3;
      out[i] = (r5 << 11) | (g6 << 5) | b5;
    }
    return out;
  }

  renderCurrentFrame(): void {
    this.renderedFrames += 1;
  }

  discardAudioSamples(): void {
    // No-op in headless test
  }
}

describe('RewindVisualEffectController', () => {
  it('activates on rewind start when enabled, and stays inactive when effect or rewind is disabled', () => {
    expect(DEFAULT_REWIND_VISUAL_EFFECT).toBe(true);
    expect(normalizeRewindVisualEffect(true)).toBe(true);
    expect(normalizeRewindVisualEffect(false)).toBe(false);
    expect(normalizeRewindVisualEffect(undefined)).toBe(true);
    expect(normalizeRewindVisualEffect(null)).toBe(true);
    expect(normalizeRewindVisualEffect('false')).toBe(true);

    const targets = makeDomTargets();
    const onChange = vi.fn();
    const ctrl = new RewindVisualEffectController(targets, {
      rewindEnabled: true,
      effectEnabled: true,
      onChange,
    });

    // Starts inactive with all DOM classes cleared
    expect(ctrl.isActive()).toBe(false);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);
    expect(targets.canvas.classList.contains(REWIND_CANVAS_EFFECT_CLASS)).toBe(false);
    expect(targets.overlay.classList.contains(REWIND_OVERLAY_EFFECT_CLASS)).toBe(false);

    // Enters B&W on rewind start
    expect(ctrl.setRewinding(true)).toBe(true);
    expect(ctrl.isActive()).toBe(true);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(true);
    expect(targets.canvas.classList.contains(REWIND_CANVAS_EFFECT_CLASS)).toBe(true);
    expect(targets.overlay.classList.contains(REWIND_OVERLAY_EFFECT_CLASS)).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Repeated 60 FPS sync while active causes zero redundant DOM class writes
    const callsBefore = targets.bezel.classList.toggleCalls;
    for (let i = 0; i < 60; i++) {
      ctrl.sync({ rewindEnabled: true, effectEnabled: true, rewinding: true });
    }
    expect(targets.bezel.classList.toggleCalls).toBe(callsBefore);

    // Exits B&W on rewind release
    expect(ctrl.setRewinding(false)).toBe(false);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);
    expect(targets.canvas.classList.contains(REWIND_CANVAS_EFFECT_CLASS)).toBe(false);
    expect(targets.overlay.classList.contains(REWIND_OVERLAY_EFFECT_CLASS)).toBe(false);

    // Stays inactive when rewindVisualEffect === false
    ctrl.setEffectEnabled(false);
    expect(ctrl.setRewinding(true)).toBe(false);
    expect(ctrl.isActive()).toBe(false);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);

    // Stays inactive when rewindEnabled === false even if effectEnabled === true
    ctrl.setRewinding(false);
    ctrl.setEffectEnabled(true);
    ctrl.setRewindEnabled(false);
    expect(ctrl.setRewinding(true)).toBe(false);
    expect(ctrl.isActive()).toBe(false);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);
  });

  it('handles rapid tap/release cycles and all lifecycle/error/menu reset paths with zero stuck B&W state', () => {
    const targets = makeDomTargets();
    const ctrl = new RewindVisualEffectController(targets);

    // Rapid tap/release cycles (e.g. player tapping R / RT / touch REW rapidly)
    for (let i = 0; i < 25; i++) {
      expect(ctrl.setRewinding(true)).toBe(true);
      expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(true);
      expect(ctrl.setRewinding(false)).toBe(false);
      expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);
      expect(targets.canvas.classList.contains(REWIND_CANVAS_EFFECT_CLASS)).toBe(false);
      expect(targets.overlay.classList.contains(REWIND_OVERLAY_EFFECT_CLASS)).toBe(false);
    }

    // Every single reset reason must reliably clear B&W state & DOM classes
    const resetReasons: RewindVisualResetReason[] = [
      'commit',
      'abort',
      'stop',
      'pause',
      'menu',
      'crash',
      'load-state',
      'import-save',
      'soft-reset',
      'blur',
      'visibility-hidden',
      'pagehide',
      'orientationchange',
      'gamepad-disconnect',
      'pointer-cancel',
    ];

    for (const reason of resetReasons) {
      expect(ctrl.setRewinding(true)).toBe(true);
      expect(ctrl.isActive()).toBe(true);
      expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(true);

      expect(ctrl.reset(reason)).toBe(false);
      expect(ctrl.isActive()).toBe(false);
      expect(ctrl.getState().rewinding).toBe(false);
      expect(ctrl.getState().lastResetReason).toBe(reason);
      expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);
      expect(targets.canvas.classList.contains(REWIND_CANVAS_EFFECT_CLASS)).toBe(false);
      expect(targets.overlay.classList.contains(REWIND_OVERLAY_EFFECT_CLASS)).toBe(false);
    }

    // Defensive check: even if DOM class were externally mutated while controller thinks it's inactive,
    // reset() unconditionally clears DOM classes so B&W can never stay stuck.
    targets.bezel.classList.add(REWIND_BEZEL_EFFECT_CLASS);
    targets.canvas.classList.add(REWIND_CANVAS_EFFECT_CLASS);
    targets.overlay.classList.add(REWIND_OVERLAY_EFFECT_CLASS);
    ctrl.reset('blur');
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);
    expect(targets.canvas.classList.contains(REWIND_CANVAS_EFFECT_CLASS)).toBe(false);
    expect(targets.overlay.classList.contains(REWIND_OVERLAY_EFFECT_CLASS)).toBe(false);
  });

  it('immediately disables the effect when toggled off mid-rewind, and re-enables when toggled back on', () => {
    const targets = makeDomTargets();
    const ctrl = new RewindVisualEffectController(targets, {
      rewindEnabled: true,
      effectEnabled: true,
    });

    // Enter rewind -> B&W active
    ctrl.setRewinding(true);
    expect(ctrl.isActive()).toBe(true);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(true);

    // Toggle setting off mid-rewind -> immediately clears B&W
    ctrl.setEffectEnabled(false);
    expect(ctrl.isActive()).toBe(false);
    expect(ctrl.getState().lastResetReason).toBe('settings-disabled');
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);
    expect(targets.canvas.classList.contains(REWIND_CANVAS_EFFECT_CLASS)).toBe(false);
    expect(targets.overlay.classList.contains(REWIND_OVERLAY_EFFECT_CLASS)).toBe(false);

    // Toggling back on while still rewinding immediately restores B&W
    ctrl.setEffectEnabled(true);
    expect(ctrl.isActive()).toBe(true);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(true);

    // Toggling master rewindEnabled off mid-rewind also immediately clears B&W
    ctrl.setRewindEnabled(false);
    expect(ctrl.isActive()).toBe(false);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);
  });

  it('keeps full color during fast-forward and transitions cleanly across Rewind <-> Fast-Forward handoff', () => {
    const targets = makeDomTargets();
    const visual = new RewindVisualEffectController(targets, {
      rewindEnabled: true,
      effectEnabled: true,
    });
    const ff = new FastForwardController({ speed: 3 });
    ff.setContext({ inGame: true, paused: false, modalOpen: false, rewinding: false });

    // 1. Hold LT (Fast-Forward): FF active, B&W inactive (full color!)
    ff.setSource('gamepad', true);
    expect(ff.isActive()).toBe(true);
    expect(ff.getEffectiveMode()).toBe('fast-forward');
    expect(visual.isActive()).toBe(false);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);

    // 2. While still holding LT, press RT (Rewind): Rewind preempts FF -> B&W active, FF suspended
    ff.setContext({ rewinding: true });
    visual.setRewinding(true);
    expect(ff.isActive()).toBe(false);
    expect(ff.getEffectiveMode()).toBe('rewind');
    expect(visual.isActive()).toBe(true);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(true);

    // 3. Release RT while still holding LT: smoothly returns to full-color Fast-Forward (zero stuck B&W!)
    visual.reset('commit');
    ff.setContext({ rewinding: false });
    expect(ff.isActive()).toBe(true);
    expect(ff.getEffectiveMode()).toBe('fast-forward');
    expect(visual.isActive()).toBe(false);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);

    // 4. Release LT: returns to normal 1x full color
    ff.setSource('gamepad', false);
    expect(ff.isActive()).toBe(false);
    expect(ff.getEffectiveMode()).toBe('normal');
    expect(visual.isActive()).toBe(false);
    expect(targets.bezel.classList.contains(REWIND_BEZEL_EFFECT_CLASS)).toBe(false);
  });

  it('preserves 100% bit-exact framebuffer bytes, RGBA ImageData, and SHA-256 determinism when enabled vs disabled', async () => {
    async function runRewindScenario(effectEnabled: boolean) {
      const emu = new DeterministicColorEmulator();
      const buf = new RollingReplayBuffer({
        maxBytes: 16 * 1024 * 1024,
        rewindOptimized: true,
      });
      const targets = makeDomTargets();
      const visual = new RewindVisualEffectController(targets, {
        rewindEnabled: true,
        effectEnabled,
      });

      const lastBlittedRgba: Uint8ClampedArray[] = [];
      const fakeCtx = {
        createImageData: (w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        }),
        putImageData: (img: ImageData) => {
          lastBlittedRgba.push(new Uint8ClampedArray(img.data));
        },
      } as unknown as CanvasRenderingContext2D;
      const renderer = new Rgb565CanvasRenderer(new Uint32Array(1 << 15));

      // Record 3 seconds (180 frames) of gameplay
      for (let f = 0; f < 3 * GBA_FPS; f++) {
        if (buf.shouldCaptureKeyframe()) {
          buf.recordKeyframe(emu.saveState(), 0.5, f * 16);
        }
        const mask = (f * 13 + 7) & 0x03ff;
        buf.recordFrameInput(mask);
        emu.step(mask);
      }

      const rewind = new RewindController(buf, emu, {
        speed: 2,
        stepBudgetMs: 100,
        renderRgb565: (pixels) => renderer.render(pixels, fakeCtx),
      });

      // Enter rewind and activate visual effect controller
      expect(rewind.beginHold(false)).toBe(true);
      visual.setRewinding(true);
      expect(visual.isActive()).toBe(effectEnabled);

      // Rewind for 20 ticks
      for (let t = 0; t < 20; t++) {
        const st = rewind.tick();
        visual.sync({ rewindEnabled: true, effectEnabled, rewinding: st.active });
      }

      // Capture mid-rewind true-color framebuffer bytes & SHA-256 (e.g. debug screenshot)
      const midRewindRgb24 = emu.getFramebufferRgb24();
      const midRewindHash = await sha256Hex(midRewindRgb24);

      // Commit rewind and clear visual effect
      const commit = rewind.commitAndExit()!;
      visual.reset('commit');
      expect(visual.isActive()).toBe(false);

      // Advance 30 more frames on the new branch
      for (let i = 0; i < 30; i++) {
        const mask = (i * 5 + 3) & 0x03ff;
        buf.recordFrameInput(mask);
        emu.step(mask);
      }

      const finalRgb24 = emu.getFramebufferRgb24();
      const finalHash = await sha256Hex(finalRgb24);

      const lastBlit = lastBlittedRgba[lastBlittedRgba.length - 1];
      return {
        finalFrame: commit.finalFrame,
        emuFrame: emu.frameNum,
        emuAccum: emu.accum,
        emuSram: emu.sramByte,
        midRewindRgb24,
        midRewindHash,
        finalRgb24,
        finalHash,
        blittedCount: lastBlittedRgba.length,
        lastBlitHash: await sha256Hex(
          new Uint8Array(lastBlit.buffer, lastBlit.byteOffset, lastBlit.byteLength),
        ),
      };
    }

    const withEffect = await runRewindScenario(true);
    const withoutEffect = await runRewindScenario(false);

    // Every single byte, hash, ImageData blit, and emulator register must be 100% identical
    expect(withEffect.finalFrame).toBe(withoutEffect.finalFrame);
    expect(withEffect.emuFrame).toBe(withoutEffect.emuFrame);
    expect(withEffect.emuAccum).toBe(withoutEffect.emuAccum);
    expect(withEffect.emuSram).toBe(withoutEffect.emuSram);
    expect(withEffect.blittedCount).toBeGreaterThan(0);
    expect(withEffect.blittedCount).toBe(withoutEffect.blittedCount);
    expect(withEffect.lastBlitHash).toBe(withoutEffect.lastBlitHash);
    expect(withEffect.midRewindHash).toBe(withoutEffect.midRewindHash);
    expect(withEffect.finalHash).toBe(withoutEffect.finalHash);
    expect(withEffect.midRewindRgb24).toEqual(withoutEffect.midRewindRgb24);
    expect(withEffect.finalRgb24).toEqual(withoutEffect.finalRgb24);
  });
});
