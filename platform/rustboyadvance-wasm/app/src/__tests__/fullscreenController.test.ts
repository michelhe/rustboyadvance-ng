import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeGbaCanvasRect,
  FullscreenController,
  GamepadFullscreenComboDetector,
  isFullscreenEligible,
  type NativeFullscreenAdapter,
  OVERLAY_AUTO_HIDE_MS,
} from '../fullscreenController';
import { createDefaultGamepadConfig, type GamepadLike, remapGamepadButton } from '../gamepad';

function makeAdapter(opts: { supported?: boolean; failRequest?: boolean } = {}): {
  adapter: NativeFullscreenAdapter;
  requestMock: ReturnType<typeof vi.fn>;
  exitMock: ReturnType<typeof vi.fn>;
  setNativeState: (v: boolean) => void;
} {
  let nativeFs = false;
  const requestMock = vi.fn(async () => {
    if (opts.failRequest) throw new Error('blocked');
    nativeFs = true;
  });
  const exitMock = vi.fn(async () => {
    nativeFs = false;
  });
  return {
    adapter: {
      isSupported: () => opts.supported ?? true,
      isNativeFullscreen: () => nativeFs,
      requestFullscreen: requestMock,
      exitFullscreen: exitMock,
    },
    requestMock,
    exitMock,
    setNativeState: (v: boolean) => {
      nativeFs = v;
    },
  };
}

function makePad(pressed: number[]): GamepadLike {
  const set = new Set(pressed);
  return {
    id: 'DualSense',
    index: 0,
    connected: true,
    mapping: 'standard',
    buttons: Array.from({ length: 17 }, (_, i) => ({
      pressed: set.has(i),
      value: set.has(i) ? 1 : 0,
    })),
    axes: [0, 0, 0, 0],
  };
}

describe('FullscreenController (landscape + gamepad fullscreen & 5s tap overlay)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('gates fullscreen strictly on inGame AND landscape AND gamepadConnected', async () => {
    expect(isFullscreenEligible({ inGame: true, isLandscape: true, gamepadConnected: true })).toBe(true);
    expect(isFullscreenEligible({ inGame: true, isLandscape: false, gamepadConnected: true })).toBe(false);
    expect(isFullscreenEligible({ inGame: true, isLandscape: true, gamepadConnected: false })).toBe(false);
    expect(isFullscreenEligible({ inGame: false, isLandscape: true, gamepadConnected: true })).toBe(false);

    const { adapter } = makeAdapter({ supported: true });
    const ctrl = new FullscreenController({ adapter, isIosDevice: false });

    ctrl.updateConditions({ inGame: true, isLandscape: false, gamepadConnected: true });
    expect(ctrl.getState().eligible).toBe(false);
    expect(await ctrl.enter()).toBe(false);
    expect(ctrl.getState().active).toBe(false);

    ctrl.updateConditions({ isLandscape: true });
    expect(ctrl.getState().eligible).toBe(true);
    expect(await ctrl.enter()).toBe(true);
    expect(ctrl.getState().active).toBe(true);
    expect(ctrl.getState().overlayVisible).toBe(false);
    expect(ctrl.getState().usingNativeApi).toBe(true);
    ctrl.destroy();
  });

  it('reveals floating overlay on tap and auto-hides after 5s, resetting timer on interaction', async () => {
    vi.useFakeTimers();
    const { adapter } = makeAdapter({ supported: true });
    const ctrl = new FullscreenController({ adapter, isIosDevice: false });
    ctrl.updateConditions({ inGame: true, isLandscape: true, gamepadConnected: true });
    await ctrl.enter();

    expect(ctrl.getState().overlayVisible).toBe(false);

    ctrl.handleUserTap();
    expect(ctrl.getState().overlayVisible).toBe(true);

    // 3s elapsed: still visible
    vi.advanceTimersByTime(3000);
    expect(ctrl.getState().overlayVisible).toBe(true);

    // User interacts with overlay -> resets 5s timer
    ctrl.resetOverlayTimer();
    vi.advanceTimersByTime(3000);
    expect(ctrl.getState().overlayVisible).toBe(true);

    // Remaining 2s elapsed -> auto-hides
    vi.advanceTimersByTime(OVERLAY_AUTO_HIDE_MS - 3000);
    expect(ctrl.getState().overlayVisible).toBe(false);
    expect(ctrl.getState().active).toBe(true);

    // Pinning while modal is open prevents auto-hide until unpinned
    ctrl.handleUserTap();
    ctrl.setOverlayPinned(true);
    vi.advanceTimersByTime(20_000);
    expect(ctrl.getState().overlayVisible).toBe(true);

    ctrl.setOverlayPinned(false);
    vi.advanceTimersByTime(OVERLAY_AUTO_HIDE_MS);
    expect(ctrl.getState().overlayVisible).toBe(false);
    ctrl.destroy();
  });

  it('exits fullscreen cleanly with input cleanup on portrait rotation, gamepad disconnect, and Esc', async () => {
    const cleanupReasons: string[] = [];
    const { adapter, exitMock } = makeAdapter({ supported: true });
    const ctrl = new FullscreenController({
      adapter,
      isIosDevice: false,
      onExitCleanup: (reason) => cleanupReasons.push(reason),
    });

    ctrl.updateConditions({ inGame: true, isLandscape: true, gamepadConnected: true });
    await ctrl.enter();
    expect(ctrl.getState().active).toBe(true);

    // Rotate to portrait -> exits cleanly & triggers input release cleanup
    ctrl.updateConditions({ isLandscape: false });
    expect(ctrl.getState().active).toBe(false);
    expect(exitMock).toHaveBeenCalledTimes(1);
    expect(cleanupReasons).toEqual(['portrait']);

    // Re-enter then disconnect gamepad -> exits cleanly & triggers input release cleanup
    ctrl.updateConditions({ isLandscape: true });
    await ctrl.enter();
    ctrl.updateConditions({ gamepadConnected: false });
    expect(ctrl.getState().active).toBe(false);
    expect(cleanupReasons).toEqual(['portrait', 'gamepad-disconnect']);

    // Re-enter then press Escape -> exits cleanly
    ctrl.updateConditions({ gamepadConnected: true });
    await ctrl.enter();
    expect(ctrl.handleEscapeKey()).toBe(true);
    expect(ctrl.getState().active).toBe(false);
    expect(cleanupReasons).toEqual(['portrait', 'gamepad-disconnect', 'escape']);
    ctrl.destroy();
  });

  it('uses honest ios-immersive fallback when Fullscreen API is unavailable on iPhone Safari', async () => {
    const { adapter, requestMock } = makeAdapter({ supported: false });
    const ctrl = new FullscreenController({ adapter, isIosDevice: true });
    ctrl.updateConditions({ inGame: true, isLandscape: true, gamepadConnected: true });

    expect(ctrl.getState().platformMode).toBe('ios-immersive');
    expect(await ctrl.enter()).toBe(true);
    expect(requestMock).not.toHaveBeenCalled();
    expect(ctrl.getState().active).toBe(true);
    expect(ctrl.getState().usingNativeApi).toBe(false);
    ctrl.destroy();
  });

  it('computes exact 3:2 integer-scaled canvas dimensions with fallback on tiny viewports', () => {
    // 1080p desktop DPR=1 -> exact 6x (1440x960)
    const desktop = computeGbaCanvasRect(1920, 1080, 1);
    expect(desktop.isIntegerScaled).toBe(true);
    expect(desktop.scaleFactor).toBe(6);
    expect(desktop.widthCss).toBe(1440);
    expect(desktop.heightCss).toBe(960);

    // iPhone 15 landscape CSS 852x393 DPR=3 -> phys 2556x1179 -> 7x physical (560x373.33 CSS)
    const iphone = computeGbaCanvasRect(852, 393, 3);
    expect(iphone.isIntegerScaled).toBe(true);
    expect(iphone.scaleFactor).toBe(7);
    expect(iphone.widthCss / iphone.heightCss).toBeCloseTo(1.5, 5);
    expect(iphone.widthCss).toBeLessThanOrEqual(852);
    expect(iphone.heightCss).toBeLessThanOrEqual(393);

    // Tiny viewport < 240x160 -> aspect-preserving non-integer fallback
    const tiny = computeGbaCanvasRect(180, 100, 1);
    expect(tiny.isIntegerScaled).toBe(false);
    expect(tiny.widthCss).toBeCloseTo(150, 5);
    expect(tiny.heightCss).toBeCloseTo(100, 5);
  });

  it('detects L3+R3 gamepad combo on rising edge only when neither button is bound to GBA keys', () => {
    const detector = new GamepadFullscreenComboDetector();
    const defaultConfig = createDefaultGamepadConfig();

    expect(detector.poll([makePad([10])], defaultConfig)).toBe(false);
    expect(detector.poll([makePad([10, 11])], defaultConfig)).toBe(true);
    // Holding stays false until released
    expect(detector.poll([makePad([10, 11])], defaultConfig)).toBe(false);
    expect(detector.poll([makePad([])], defaultConfig)).toBe(false);
    expect(detector.poll([makePad([10, 11])], defaultConfig)).toBe(true);

    // If user bound L3 (10) to Select, combo is disabled
    const rebound = remapGamepadButton(defaultConfig, 'Select', 10);
    detector.reset();
    expect(detector.poll([makePad([10, 11])], rebound)).toBe(false);
  });

  it('pins fullscreen overlay while dragging rewind scrub bar and resumes 5s auto-hide on release or exits cleanly on rotate', async () => {
    vi.useFakeTimers();
    try {
      const { adapter } = makeAdapter({ supported: false });
      const cleanupReasons: string[] = [];
      const ctrl = new FullscreenController({
        adapter,
        isIosDevice: true,
        autoHideMs: OVERLAY_AUTO_HIDE_MS,
        onExitCleanup: (reason) => cleanupReasons.push(reason),
      });
      ctrl.updateConditions({ inGame: true, isLandscape: true, gamepadConnected: true });
      await ctrl.enter();

      // User taps screen to reveal overlay, then starts dragging scrub bar -> pin overlay
      ctrl.handleUserTap();
      expect(ctrl.getState().overlayVisible).toBe(true);
      ctrl.setOverlayPinned(true);

      // Even after 10 seconds of dragging, overlay stays visible
      vi.advanceTimersByTime(10_000);
      expect(ctrl.getState().overlayVisible).toBe(true);

      // Release scrub bar -> unpin and reset 5s timer
      ctrl.setOverlayPinned(false);
      ctrl.resetOverlayTimer();
      vi.advanceTimersByTime(4_900);
      expect(ctrl.getState().overlayVisible).toBe(true);
      vi.advanceTimersByTime(200);
      expect(ctrl.getState().overlayVisible).toBe(false);

      // Rotating to portrait mid-scrub exits fullscreen cleanly and clears pinned state
      ctrl.handleUserTap();
      ctrl.setOverlayPinned(true);
      ctrl.updateConditions({ isLandscape: false });
      expect(ctrl.getState().active).toBe(false);
      expect(ctrl.getState().overlayVisible).toBe(false);
      expect(cleanupReasons).toEqual(['portrait']);
      ctrl.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the 5s auto-hide timer on cancelAutoHideTimer() without exiting fullscreen', async () => {
    vi.useFakeTimers();
    try {
      const { adapter } = makeAdapter({ supported: false });
      const ctrl = new FullscreenController({
        adapter,
        isIosDevice: true,
        autoHideMs: OVERLAY_AUTO_HIDE_MS,
      });
      ctrl.updateConditions({ inGame: true, isLandscape: true, gamepadConnected: true });
      await ctrl.enter();

      ctrl.handleUserTap();
      expect(ctrl.getState().overlayVisible).toBe(true);

      // Background suspend cancels pending hideTimer without exiting fullscreen
      ctrl.cancelAutoHideTimer();
      vi.advanceTimersByTime(OVERLAY_AUTO_HIDE_MS * 3);
      expect(ctrl.getState().active).toBe(true);
      expect(ctrl.getState().overlayVisible).toBe(true);

      // Returning to foreground re-arms the 5s auto-hide timer
      ctrl.resetOverlayTimer();
      vi.advanceTimersByTime(OVERLAY_AUTO_HIDE_MS);
      expect(ctrl.getState().overlayVisible).toBe(false);
      ctrl.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
