// GBA KEYINPUT bit positions (matches core/src/keypad.rs)
export const enum GbaKey {
  A = 0,
  B = 1,
  Select = 2,
  Start = 3,
  Right = 4,
  Left = 5,
  Up = 6,
  Down = 7,
  R = 8,
  L = 9,
}

export type GbaKeyName =
  | 'A'
  | 'B'
  | 'Select'
  | 'Start'
  | 'Right'
  | 'Left'
  | 'Up'
  | 'Down'
  | 'R'
  | 'L';

export const GBA_KEY_BIT: Record<GbaKeyName, number> = {
  A: 1 << GbaKey.A,
  B: 1 << GbaKey.B,
  Select: 1 << GbaKey.Select,
  Start: 1 << GbaKey.Start,
  Right: 1 << GbaKey.Right,
  Left: 1 << GbaKey.Left,
  Up: 1 << GbaKey.Up,
  Down: 1 << GbaKey.Down,
  R: 1 << GbaKey.R,
  L: 1 << GbaKey.L,
};

export const ALL_GBA_KEYS: readonly GbaKeyName[] = [
  'Up',
  'Down',
  'Left',
  'Right',
  'A',
  'B',
  'L',
  'R',
  'Start',
  'Select',
];

export const DEFAULT_KEYBOARD_MAP: Record<string, GbaKeyName> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  KeyW: 'Up',
  KeyS: 'Down',
  KeyA: 'Left',
  KeyD: 'Right',
  KeyX: 'A',
  KeyK: 'A',
  KeyZ: 'B',
  KeyJ: 'B',
  KeyQ: 'L',
  KeyE: 'R',
  BracketLeft: 'L',
  BracketRight: 'R',
  Enter: 'Start',
  Backspace: 'Select',
  ShiftRight: 'Select',
  ShiftLeft: 'Select',
};

export function maskFromKeys(keys: Iterable<GbaKeyName>): number {
  let mask = 0;
  for (const key of keys) {
    mask |= GBA_KEY_BIT[key];
  }
  return mask;
}

/**
 * Prevent opposing D-pad directions from being simultaneously pressed
 * (hardware GBA D-pad cannot press Left+Right or Up+Down together).
 */
export function sanitizeDpadMask(mask: number): number {
  if ((mask & GBA_KEY_BIT.Left) && (mask & GBA_KEY_BIT.Right)) {
    mask &= ~(GBA_KEY_BIT.Left | GBA_KEY_BIT.Right);
  }
  if ((mask & GBA_KEY_BIT.Up) && (mask & GBA_KEY_BIT.Down)) {
    mask &= ~(GBA_KEY_BIT.Up | GBA_KEY_BIT.Down);
  }
  return mask;
}
