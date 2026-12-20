import type { GamepadConfig, GamepadLike } from './gamepad';
import { isButtonPressed } from './gamepad';
import { ALL_GBA_KEYS } from './gbaKeys';

export const GBA_NATIVE_WIDTH = 240;
export const GBA_NATIVE_HEIGHT = 160;
export const OVERLAY_AUTO_HIDE_MS = 5000;

export type FullscreenPlatformMode = 'native' | 'ios-immersive' | 'css-immersive';

export interface CanvasDisplayRect {
  widthCss: number;
  heightCss: number;
  scaleFactor: number;
  isIntegerScaled: boolean;
}

export interface FullscreenConditions {
  inGame: boolean;
  isLandscape: boolean;
  gamepadConnected: boolean;
}

export interface FullscreenState {
  eligible: boolean;
  active: boolean;
  overlayVisible: boolean;
  platformMode: FullscreenPlatformMode;
  usingNativeApi: boolean;
}

export interface NativeFullscreenAdapter {
  isSupported(): boolean;
  isNativeFullscreen(): boolean;
  requestFullscreen(): Promise<void>;
  exitFullscreen(): Promise<void>;
}

/**
 * Pure helper: computes exact 3:2 GBA canvas CSS dimensions inside an available
 * viewport/container box, using physical-pixel integer scaling whenever >= 1x fits
 * cleanly without cropping, and falling back to aspect-preserving fit otherwise.
 */
export function computeGbaCanvasRect(
  availableWidthCss: number,
  availableHeightCss: number,
  devicePixelRatio = 1,
): CanvasDisplayRect {
  const safeW = Math.max(1, availableWidthCss);
  const safeH = Math.max(1, availableHeightCss);
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;

  const physW = Math.floor(safeW * dpr);
  const physH = Math.floor(safeH * dpr);
  const intScale = Math.floor(Math.min(physW / GBA_NATIVE_WIDTH, physH / GBA_NATIVE_HEIGHT));

  if (intScale >= 1) {
    return {
      widthCss: (GBA_NATIVE_WIDTH * intScale) / dpr,
      heightCss: (GBA_NATIVE_HEIGHT * intScale) / dpr,
      scaleFactor: intScale,
      isIntegerScaled: true,
    };
  }

  const fit = Math.min(safeW / GBA_NATIVE_WIDTH, safeH / GBA_NATIVE_HEIGHT);
  return {
    widthCss: Math.max(1, GBA_NATIVE_WIDTH * fit),
    heightCss: Math.max(1, GBA_NATIVE_HEIGHT * fit),
    scaleFactor: fit,
    isIntegerScaled: false,
  };
}

export function isFullscreenEligible(conditions: FullscreenConditions): boolean {
  return conditions.inGame && conditions.isLandscape && conditions.gamepadConnected;
}

export function detectFullscreenPlatformMode(
  nativeSupported: boolean,
  isIosDevice: boolean,
): FullscreenPlatformMode {
  if (nativeSupported) return 'native';
  return isIosDevice ? 'ios-immersive' : 'css-immersive';
}

export function createDomFullscreenAdapter(
  doc: Document,
  target: HTMLElement,
): NativeFullscreenAdapter {
  type WebkitDoc = Document & {
    webkitFullscreenEnabled?: boolean;
    webkitFullscreenElement?: Element | null;
    webkitExitFullscreen?: () => Promise<void> | void;
  };
  type WebkitEl = HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
  };

  const wDoc = doc as WebkitDoc;
  const wEl = target as WebkitEl;

  return {
    isSupported(): boolean {
      const hasStd = typeof wEl.requestFullscreen === 'function' && wDoc.fullscreenEnabled !== false;
      const hasWebkit =
        typeof wEl.webkitRequestFullscreen === 'function' &&
        wDoc.webkitFullscreenEnabled !== false;
      return hasStd || hasWebkit;
    },
    isNativeFullscreen(): boolean {
      return Boolean(wDoc.fullscreenElement || wDoc.webkitFullscreenElement);
    },
    async requestFullscreen(): Promise<void> {
      if (typeof wEl.requestFullscreen === 'function') {
        await wEl.requestFullscreen();
      } else if (typeof wEl.webkitRequestFullscreen === 'function') {
        await wEl.webkitRequestFullscreen();
      }
    },
    async exitFullscreen(): Promise<void> {
      if (wDoc.fullscreenElement && typeof wDoc.exitFullscreen === 'function') {
        await wDoc.exitFullscreen();
      } else if (wDoc.webkitFullscreenElement && typeof wDoc.webkitExitFullscreen === 'function') {
        await wDoc.webkitExitFullscreen();
      }
    },
  };
}

/**
 * Detects a rising-edge L3 + R3 (buttons 10 + 11) fullscreen toggle combo,
 * disabled automatically if the user has bound button 10 or 11 to any GBA key.
 */
export class GamepadFullscreenComboDetector {
  private wasComboHeld = false;

  reset(): void {
    this.wasComboHeld = false;
  }

  poll(
    gamepads: ReadonlyArray<GamepadLike | null | undefined>,
    config: GamepadConfig,
  ): boolean {
    for (const key of ALL_GBA_KEYS) {
      const bindings = config.bindings[key];
      if (bindings.includes(10) || bindings.includes(11)) {
        this.wasComboHeld = false;
        return false;
      }
    }
    if (
      config.rewindButtons?.includes(10) ||
      config.rewindButtons?.includes(11) ||
      config.fastForwardButtons?.includes(10) ||
      config.fastForwardButtons?.includes(11)
    ) {
      this.wasComboHeld = false;
      return false;
    }

    let held = false;
    for (const pad of gamepads) {
      if (!pad || !pad.connected) continue;
      if (isButtonPressed(pad.buttons[10]) && isButtonPressed(pad.buttons[11])) {
        held = true;
        break;
      }
    }

    const triggered = held && !this.wasComboHeld;
    this.wasComboHeld = held;
    return triggered;
  }
}

export interface FullscreenControllerOptions {
  adapter: NativeFullscreenAdapter;
  isIosDevice: boolean;
  autoHideMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  onStateChange?: (state: FullscreenState) => void;
  onExitCleanup?: (reason: 'user' | 'escape' | 'native-exit' | 'portrait' | 'gamepad-disconnect' | 'exit-game') => void;
}

/**
 * Manages landscape+gamepad fullscreen state, native Fullscreen API vs iOS Safari
 * immersive fallback, and the 5-second auto-hiding floating tap overlay.
 */
export class FullscreenController {
  private readonly adapter: NativeFullscreenAdapter;
  private readonly platformMode: FullscreenPlatformMode;
  private readonly autoHideMs: number;
  private readonly setTimerFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimerFn: (id: ReturnType<typeof setTimeout>) => void;
  private readonly onStateChange?: (state: FullscreenState) => void;
  private readonly onExitCleanup?: FullscreenControllerOptions['onExitCleanup'];

  private conditions: FullscreenConditions = {
    inGame: false,
    isLandscape: false,
    gamepadConnected: false,
  };
  private active = false;
  private usingNativeApi = false;
  private overlayVisible = false;
  private overlayPinned = false;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: FullscreenControllerOptions) {
    this.adapter = options.adapter;
    this.platformMode = detectFullscreenPlatformMode(
      options.adapter.isSupported(),
      options.isIosDevice,
    );
    this.autoHideMs = options.autoHideMs ?? OVERLAY_AUTO_HIDE_MS;
    this.setTimerFn = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimerFn = options.clearTimer ?? ((id) => clearTimeout(id));
    this.onStateChange = options.onStateChange;
    this.onExitCleanup = options.onExitCleanup;
  }

  getState(): FullscreenState {
    return {
      eligible: isFullscreenEligible(this.conditions),
      active: this.active,
      overlayVisible: this.overlayVisible,
      platformMode: this.platformMode,
      usingNativeApi: this.usingNativeApi,
    };
  }

  updateConditions(next: Partial<FullscreenConditions>): void {
    const prevEligible = isFullscreenEligible(this.conditions);
    this.conditions = { ...this.conditions, ...next };
    const nowEligible = isFullscreenEligible(this.conditions);

    if (this.active && !nowEligible) {
      const reason = !this.conditions.inGame
        ? 'exit-game'
        : !this.conditions.isLandscape
          ? 'portrait'
          : 'gamepad-disconnect';
      void this.exit(reason);
      return;
    }

    if (prevEligible !== nowEligible) {
      this.emitState();
    }
  }

  async enter(): Promise<boolean> {
    if (!isFullscreenEligible(this.conditions)) {
      return false;
    }
    if (this.active) {
      return true;
    }

    this.active = true;
    this.overlayVisible = false;
    this.clearHideTimer();

    if (this.platformMode === 'native') {
      try {
        await this.adapter.requestFullscreen();
        this.usingNativeApi = true;
      } catch {
        // Fallback cleanly to CSS immersive fullscreen if browser denies gesture
        this.usingNativeApi = false;
      }
    } else {
      this.usingNativeApi = false;
    }

    this.emitState();
    return true;
  }

  async exit(
    reason: 'user' | 'escape' | 'native-exit' | 'portrait' | 'gamepad-disconnect' | 'exit-game' = 'user',
  ): Promise<void> {
    const wasActive = this.active;
    const wasNative = this.usingNativeApi;

    this.active = false;
    this.usingNativeApi = false;
    this.overlayVisible = false;
    this.overlayPinned = false;
    this.clearHideTimer();

    if (wasActive) {
      this.onExitCleanup?.(reason);
      this.emitState();
    }

    if (wasNative && reason !== 'native-exit' && this.adapter.isNativeFullscreen()) {
      try {
        await this.adapter.exitFullscreen();
      } catch {
        // Ignore browser exit errors
      }
    }
  }

  handleNativeFullscreenChange(): void {
    if (this.active && this.usingNativeApi && !this.adapter.isNativeFullscreen()) {
      void this.exit('native-exit');
    }
  }

  handleEscapeKey(): boolean {
    if (!this.active) return false;
    void this.exit('escape');
    return true;
  }

  /**
   * Called on tap/touch/pointer interaction inside fullscreen screen or overlay.
   * Reveals the floating toolbar overlay and starts/resets the 5-second auto-hide timer.
   */
  handleUserTap(): void {
    if (!this.active) return;
    const changed = !this.overlayVisible;
    this.overlayVisible = true;
    this.scheduleAutoHide();
    if (changed) {
      this.emitState();
    }
  }

  /**
   * Resets the auto-hide timer while the overlay is already visible (e.g., tapping a HUD control).
   */
  resetOverlayTimer(): void {
    if (!this.active || !this.overlayVisible) return;
    this.scheduleAutoHide();
  }

  /**
   * Pins the overlay open while a modal sheet (Settings/Menu) is open, then resumes
   * normal auto-hide when the modal closes.
   */
  setOverlayPinned(pinned: boolean): void {
    this.overlayPinned = pinned;
    if (!this.active) return;
    if (pinned) {
      this.clearHideTimer();
    } else if (this.overlayVisible) {
      this.scheduleAutoHide();
    }
  }

  /**
   * Cancels any pending 5-second auto-hide timer without exiting fullscreen
   * (used when background-suspending so zero timers fire in the background).
   */
  cancelAutoHideTimer(): void {
    this.clearHideTimer();
  }

  destroy(): void {
    this.clearHideTimer();
  }

  private scheduleAutoHide(): void {
    this.clearHideTimer();
    if (this.overlayPinned || !this.active) return;
    this.hideTimer = this.setTimerFn(() => {
      this.hideTimer = null;
      if (!this.active || this.overlayPinned) return;
      this.overlayVisible = false;
      this.emitState();
    }, this.autoHideMs);
  }

  private clearHideTimer(): void {
    if (this.hideTimer !== null) {
      this.clearTimerFn(this.hideTimer);
      this.hideTimer = null;
    }
  }

  private emitState(): void {
    this.onStateChange?.(this.getState());
  }
}
