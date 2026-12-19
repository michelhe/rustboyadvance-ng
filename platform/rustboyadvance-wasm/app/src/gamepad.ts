import { ALL_GBA_KEYS, GBA_KEY_BIT, type GbaKeyName, sanitizeDpadMask } from './gbaKeys';

export type GamepadButtonBindings = Record<GbaKeyName, number[]>;

export interface GamepadConfig {
  bindings: GamepadButtonBindings;
  rewindButtons: number[];
  deadzone: number;
}

export const DEFAULT_GAMEPAD_REWIND_BUTTON = 7; // R2 / RT (non-conflicting with L2=Select alt & L3+R3=Fullscreen)

export interface GamepadStatus {
  connected: boolean;
  count: number;
  primaryName: string | null;
}

/**
 * Standard W3C Gamepad button labels (DualSense / Xbox / MFi / 8BitDo).
 */
export const STANDARD_BUTTON_LABELS: Record<number, string> = {
  0: 'South (A / Cross / B)',
  1: 'East (B / Circle / A)',
  2: 'West (X / Square / Y)',
  3: 'North (Y / Triangle / X)',
  4: 'L1 / LB',
  5: 'R1 / RB',
  6: 'L2 / LT',
  7: 'R2 / RT',
  8: 'Select / Create / View',
  9: 'Start / Options / Menu',
  10: 'L3 (Left Stick)',
  11: 'R3 (Right Stick)',
  12: 'D-Pad Up',
  13: 'D-Pad Down',
  14: 'D-Pad Left',
  15: 'D-Pad Right',
  16: 'Home / Guide',
};

export function formatGamepadButton(index: number): string {
  return STANDARD_BUTTON_LABELS[index] ?? `Button ${index}`;
}

/**
 * Default Nintendo/GBA ergonomic standard mapping:
 * - East (1) = GBA A, South (0) = GBA B (matches physical GBA right-A / left-B layout)
 * - Select binds BOTH standard Select (8) AND L2 (6) by default because DualSense/DS4
 *   Create/Share triggers iOS OS screenshot/capture by default.
 */
export function createDefaultGamepadConfig(): GamepadConfig {
  return {
    deadzone: 0.3,
    rewindButtons: [DEFAULT_GAMEPAD_REWIND_BUTTON],
    bindings: {
      A: [1],
      B: [0],
      L: [4],
      R: [5],
      Start: [9],
      Select: [8, 6],
      Up: [12],
      Down: [13],
      Left: [14],
      Right: [15],
    },
  };
}

export function createXboxPlayStationPreset(): GamepadButtonBindings {
  return {
    A: [0], // South = A
    B: [2], // West = B
    L: [4],
    R: [5],
    Start: [9],
    Select: [8, 6],
    Up: [12],
    Down: [13],
    Left: [14],
    Right: [15],
  };
}

export function cloneGamepadConfig(config: GamepadConfig): GamepadConfig {
  const bindings = {} as GamepadButtonBindings;
  for (const key of ALL_GBA_KEYS) {
    bindings[key] = [...(config.bindings[key] ?? [])];
  }
  return {
    deadzone: config.deadzone,
    rewindButtons: [...(config.rewindButtons ?? [DEFAULT_GAMEPAD_REWIND_BUTTON])],
    bindings,
  };
}

export function normalizeGamepadConfig(raw?: Partial<GamepadConfig> | null): GamepadConfig {
  const defaults = createDefaultGamepadConfig();
  if (!raw) return defaults;

  const deadzone =
    typeof raw.deadzone === 'number' && Number.isFinite(raw.deadzone)
      ? Math.max(0.05, Math.min(0.8, raw.deadzone))
      : defaults.deadzone;

  const bindings = {} as GamepadButtonBindings;
  const boundToKeys = new Set<number>();
  for (const key of ALL_GBA_KEYS) {
    const candidate = raw.bindings?.[key];
    if (Array.isArray(candidate) && candidate.every((n) => Number.isInteger(n) && n >= 0 && n <= 31)) {
      bindings[key] = Array.from(new Set(candidate));
    } else {
      bindings[key] = [...defaults.bindings[key]];
    }
    for (const b of bindings[key]) boundToKeys.add(b);
  }

  let rewindButtons: number[];
  if (
    Array.isArray(raw.rewindButtons) &&
    raw.rewindButtons.every((n) => Number.isInteger(n) && n >= 0 && n <= 31)
  ) {
    rewindButtons = Array.from(new Set(raw.rewindButtons)).filter((b) => !boundToKeys.has(b));
  } else {
    rewindButtons = defaults.rewindButtons.filter((b) => !boundToKeys.has(b));
  }

  return { deadzone, rewindButtons, bindings };
}

export interface GamepadLike {
  readonly id: string;
  readonly index: number;
  readonly connected: boolean;
  readonly mapping: string;
  readonly buttons: ReadonlyArray<{ readonly pressed: boolean; readonly value: number }>;
  readonly axes: ReadonlyArray<number>;
  readonly vibrationActuator?: {
    playEffect?: (type: 'dual-rumble', params?: Record<string, number>) => Promise<unknown>;
  } | null;
}

const BUTTON_PRESS_THRESHOLD = 0.5;

export function isButtonPressed(
  button: { readonly pressed: boolean; readonly value: number } | undefined,
): boolean {
  if (!button) return false;
  return button.pressed || button.value >= BUTTON_PRESS_THRESHOLD;
}

/**
 * Pure helper: computes GBA pressed key bitmask from a list of active gamepads.
 * Supports D-pad buttons, left analog stick with deadzone, and multi-binding configs.
 */
export function readGamepadKeyMask(
  gamepads: ReadonlyArray<GamepadLike | null | undefined>,
  config: GamepadConfig,
): { mask: number; status: GamepadStatus } {
  let mask = 0;
  let count = 0;
  let primaryName: string | null = null;

  for (const pad of gamepads) {
    if (!pad || !pad.connected) continue;
    count += 1;
    if (primaryName === null) {
      primaryName = pad.id || `Controller ${pad.index + 1}`;
    }

    for (const key of ALL_GBA_KEYS) {
      const indices = config.bindings[key];
      for (let i = 0; i < indices.length; i++) {
        if (isButtonPressed(pad.buttons[indices[i]])) {
          mask |= GBA_KEY_BIT[key];
          break;
        }
      }
    }

    // Left analog stick (axes[0] = X, axes[1] = Y)
    if (pad.axes.length >= 2) {
      const ax = pad.axes[0] ?? 0;
      const ay = pad.axes[1] ?? 0;
      if (ax <= -config.deadzone) mask |= GBA_KEY_BIT.Left;
      else if (ax >= config.deadzone) mask |= GBA_KEY_BIT.Right;
      if (ay <= -config.deadzone) mask |= GBA_KEY_BIT.Up;
      else if (ay >= config.deadzone) mask |= GBA_KEY_BIT.Down;
    }
  }

  return {
    mask: sanitizeDpadMask(mask),
    status: {
      connected: count > 0,
      count,
      primaryName,
    },
  };
}

/**
 * Pure helper: returns true if any configured gamepad Rewind button is currently held
 * on any connected controller.
 */
export function isGamepadRewindHeld(
  gamepads: ReadonlyArray<GamepadLike | null | undefined>,
  config: GamepadConfig,
): boolean {
  const buttons = config.rewindButtons;
  if (!buttons || buttons.length === 0) return false;
  for (const pad of gamepads) {
    if (!pad || !pad.connected) continue;
    for (let i = 0; i < buttons.length; i++) {
      if (isButtonPressed(pad.buttons[buttons[i]])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Assigns a primary button index to a GBA key while preserving optional alternate bindings
 * (or replacing all bindings when `keepAlternates` is false).
 */
export function remapGamepadButton(
  config: GamepadConfig,
  key: GbaKeyName,
  buttonIndex: number,
  options: { addAlternate?: boolean } = {},
): GamepadConfig {
  const next = cloneGamepadConfig(config);
  // Remove buttonIndex from rewindButtons so remapping a GBA key never triggers rewind.
  next.rewindButtons = next.rewindButtons.filter((b) => b !== buttonIndex);
  if (options.addAlternate) {
    const existing = next.bindings[key];
    if (!existing.includes(buttonIndex)) {
      next.bindings[key] = [...existing, buttonIndex];
    }
    return next;
  }

  // Remove buttonIndex from other keys so a newly remapped primary binding doesn't double-fire.
  for (const otherKey of ALL_GBA_KEYS) {
    if (otherKey !== key) {
      next.bindings[otherKey] = next.bindings[otherKey].filter((b) => b !== buttonIndex);
    }
  }
  next.bindings[key] = [buttonIndex];
  return next;
}

/**
 * Assigns a dedicated non-conflicting gamepad button to Hold-to-Rewind (or clears it when null).
 */
export function remapGamepadRewindButton(
  config: GamepadConfig,
  buttonIndex: number | null,
): GamepadConfig {
  const next = cloneGamepadConfig(config);
  if (buttonIndex === null) {
    next.rewindButtons = [];
    return next;
  }
  for (const key of ALL_GBA_KEYS) {
    next.bindings[key] = next.bindings[key].filter((b) => b !== buttonIndex);
  }
  next.rewindButtons = [buttonIndex];
  return next;
}

export class GamepadManager {
  private config: GamepadConfig;
  private status: GamepadStatus = { connected: false, count: 0, primaryName: null };
  private statusListeners = new Set<(status: GamepadStatus) => void>();
  private captureCallback: ((buttonIndex: number) => void) | null = null;
  private captureBaseline = new Map<number, boolean[]>();
  private readonly getGamepadsFn: () => ReadonlyArray<GamepadLike | null | undefined>;

  constructor(
    initialConfig?: Partial<GamepadConfig>,
    getGamepadsFn?: () => ReadonlyArray<GamepadLike | null | undefined>,
  ) {
    this.config = normalizeGamepadConfig(initialConfig);
    this.getGamepadsFn =
      getGamepadsFn ??
      (() => {
        if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
          return [];
        }
        try {
          const pads = navigator.getGamepads();
          return pads ? Array.from(pads) : [];
        } catch {
          return [];
        }
      });
  }

  getConfig(): GamepadConfig {
    return cloneGamepadConfig(this.config);
  }

  setConfig(config: GamepadConfig): void {
    this.config = normalizeGamepadConfig(config);
  }

  getStatus(): GamepadStatus {
    return { ...this.status };
  }

  getConnectedPads(): GamepadLike[] {
    const pads = this.getGamepadsFn();
    const out: GamepadLike[] = [];
    for (const pad of pads) {
      if (pad && pad.connected) {
        out.push(pad);
      }
    }
    return out;
  }

  getConnectedGamepadIds(): string[] {
    return this.getConnectedPads().map((p) => p.id || `Controller ${p.index + 1}`);
  }

  isRewindHeld(): boolean {
    if (this.captureCallback) return false;
    return isGamepadRewindHeld(this.getConnectedPads(), this.config);
  }

  onStatusChange(listener: (status: GamepadStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.getStatus());
    return () => this.statusListeners.delete(listener);
  }

  /**
   * Begins listening for the next rising-edge button press on any connected gamepad
   * to support interactive button remapping (including Select remap on DualSense/iOS).
   */
  startButtonCapture(onCaptured: (buttonIndex: number) => void): void {
    this.captureCallback = onCaptured;
    this.captureBaseline.clear();
    const pads = this.getGamepadsFn();
    for (const pad of pads) {
      if (!pad || !pad.connected) continue;
      this.captureBaseline.set(
        pad.index,
        pad.buttons.map((b) => isButtonPressed(b)),
      );
    }
  }

  cancelButtonCapture(): void {
    this.captureCallback = null;
    this.captureBaseline.clear();
  }

  isCapturing(): boolean {
    return this.captureCallback !== null;
  }

  /**
   * Poll gamepads directly every rAF frame (and on visibility/focus/tap recovery)
   * because iOS Safari / standalone WKWebView can miss gamepadconnected events.
   */
  poll(): number {
    const pads = this.getGamepadsFn();

    if (this.captureCallback) {
      for (const pad of pads) {
        if (!pad || !pad.connected) continue;
        const prev = this.captureBaseline.get(pad.index) ?? [];
        for (let i = 0; i < pad.buttons.length; i++) {
          const nowPressed = isButtonPressed(pad.buttons[i]);
          const wasPressed = prev[i] ?? false;
          if (nowPressed && !wasPressed) {
            const cb = this.captureCallback;
            this.cancelButtonCapture();
            cb(i);
            return 0;
          }
        }
        this.captureBaseline.set(
          pad.index,
          pad.buttons.map((b) => isButtonPressed(b)),
        );
      }
      return 0;
    }

    const { mask, status } = readGamepadKeyMask(pads, this.config);
    if (
      status.connected !== this.status.connected ||
      status.count !== this.status.count ||
      status.primaryName !== this.status.primaryName
    ) {
      this.status = status;
      for (const listener of this.statusListeners) {
        listener(this.getStatus());
      }
    }

    return mask;
  }

  /**
   * Safely triggers brief controller rumble if supported (no-op on iOS Safari).
   */
  pulseHaptics(durationMs = 40, magnitude = 0.25): void {
    const pads = this.getGamepadsFn();
    for (const pad of pads) {
      if (!pad || !pad.connected) continue;
      const actuator = pad.vibrationActuator;
      if (actuator && typeof actuator.playEffect === 'function') {
        try {
          void actuator
            .playEffect('dual-rumble', {
              duration: durationMs,
              strongMagnitude: magnitude,
              weakMagnitude: magnitude * 0.6,
            })
            .catch(() => {});
        } catch {
          // Unsupported on iOS Safari
        }
        break;
      }
    }
  }
}
