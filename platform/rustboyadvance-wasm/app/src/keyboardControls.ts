import {
  DEFAULT_KEYBOARD_MAP,
  type GbaKeyName,
  maskFromKeys,
  sanitizeDpadMask,
} from './gbaKeys';

const KEY_FALLBACK_MAP: Record<string, GbaKeyName> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Enter: 'Start',
  Backspace: 'Select',
  Shift: 'Select',
  w: 'Up',
  s: 'Down',
  a: 'Left',
  d: 'Right',
  x: 'A',
  k: 'A',
  z: 'B',
  j: 'B',
  q: 'L',
  e: 'R',
  '[': 'L',
  ']': 'R',
};

export interface KeyboardEventLike {
  code?: string;
  key?: string;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  preventDefault(): void;
}

export interface KeyboardControlsCallbacks {
  isActive: () => boolean;
  onUserGesture?: () => void;
  onTogglePause?: () => void;
  onToggleFastForward?: () => void;
  onFastForwardHoldChange?: (held: boolean) => void;
  onRewindChange?: (held: boolean) => void;
  onReleaseAll?: () => void;
}

function isRewindKeyEvent(e: KeyboardEventLike): boolean {
  if (e.code) return e.code === 'KeyR';
  return (e.key || '').toLowerCase() === 'r';
}

function isFastForwardHoldKeyEvent(e: KeyboardEventLike): boolean {
  if (e.code) return e.code === 'KeyF';
  return (e.key || '').toLowerCase() === 'f';
}

function isMetaKeyEvent(e: KeyboardEventLike): boolean {
  return e.key === 'Meta' || e.code === 'MetaLeft' || e.code === 'MetaRight';
}

function isCtrlOrAltKeyEvent(e: KeyboardEventLike): boolean {
  return (
    Boolean(e.ctrlKey || e.altKey) ||
    e.key === 'Control' ||
    e.key === 'Alt' ||
    e.code === 'ControlLeft' ||
    e.code === 'ControlRight' ||
    e.code === 'AltLeft' ||
    e.code === 'AltRight'
  );
}

function resolveKeyMapping(e: KeyboardEventLike): { id: string; gbaKey: GbaKeyName } | null {
  const code = e.code || '';
  if (code) {
    const mapped = DEFAULT_KEYBOARD_MAP[code];
    if (mapped) {
      return { id: code, gbaKey: mapped };
    }
    return null;
  }

  // Some iOS / iPadOS virtual or Bluetooth keyboards emit an empty `code` with `key` populated.
  const rawKey = e.key || '';
  if (!rawKey) return null;
  const normalized = rawKey.length === 1 ? rawKey.toLowerCase() : rawKey;
  const mapped = KEY_FALLBACK_MAP[normalized];
  if (!mapped) return null;
  return { id: `key:${normalized}`, gbaKey: mapped };
}

/**
 * Tracks held keyboard inputs by physical `event.code` (falling back to `event.key`
 * only when `event.code` is empty) so Shift/CapsLock/Alt key changes and dual-mapped
 * keys (e.g. ArrowUp + KeyW) never strand directions pressed.
 *
 * Also guards against macOS/iPadOS Safari eating `keyup` events during Cmd/Ctrl/Alt
 * shortcuts by ignoring modified keydowns and clearing held keys on Meta key events.
 */
export class KeyboardControls {
  private readonly activeKeys = new Map<string, GbaKeyName>();
  private rewindHeld = false;
  private fastForwardHeld = false;
  private readonly target: EventTarget;
  private readonly callbacks: KeyboardControlsCallbacks;

  private readonly onKeyDownBound: (e: Event) => void;
  private readonly onKeyUpBound: (e: Event) => void;

  constructor(target: EventTarget, callbacks: KeyboardControlsCallbacks) {
    this.target = target;
    this.callbacks = callbacks;

    this.onKeyDownBound = (e: Event) => this.handleKeyDown(e as unknown as KeyboardEventLike);
    this.onKeyUpBound = (e: Event) => this.handleKeyUp(e as unknown as KeyboardEventLike);

    this.target.addEventListener('keydown', this.onKeyDownBound);
    this.target.addEventListener('keyup', this.onKeyUpBound);
  }

  private handleKeyDown(e: KeyboardEventLike): void {
    // macOS/iPadOS Safari suppresses `keyup` for non-modifier keys held across Cmd (`Meta`).
    if (isMetaKeyEvent(e) || e.metaKey) {
      if (this.activeKeys.size > 0 || this.rewindHeld || this.fastForwardHeld) {
        this.clearAll();
      }
      return;
    }

    // Never latch GBA or fast-forward inputs during OS/browser modifier chords (Ctrl/Alt),
    // and release any active hold-to-fast-forward if Ctrl/Alt is pressed mid-hold so shortcuts
    // like Ctrl+Tab / Alt+Tab cannot leave fast-forward stuck.
    if (isCtrlOrAltKeyEvent(e)) {
      if (this.fastForwardHeld) {
        this.fastForwardHeld = false;
        this.callbacks.onFastForwardHoldChange?.(false);
      }
      return;
    }

    if (!this.callbacks.isActive()) return;

    if (isRewindKeyEvent(e)) {
      e.preventDefault();
      if (!this.rewindHeld && !e.repeat) {
        this.rewindHeld = true;
        this.callbacks.onUserGesture?.();
        this.callbacks.onRewindChange?.(true);
      }
      return;
    }

    if (isFastForwardHoldKeyEvent(e)) {
      e.preventDefault();
      if (!this.fastForwardHeld && !e.repeat) {
        this.fastForwardHeld = true;
        this.callbacks.onUserGesture?.();
        this.callbacks.onFastForwardHoldChange?.(true);
      }
      return;
    }

    if (e.code === 'Space' || (!e.code && e.key === ' ')) {
      e.preventDefault();
      if (!e.repeat) {
        this.callbacks.onTogglePause?.();
      }
      return;
    }
    if (e.code === 'Tab' || (!e.code && e.key === 'Tab')) {
      e.preventDefault();
      if (!e.repeat) {
        this.callbacks.onToggleFastForward?.();
      }
      return;
    }

    const resolved = resolveKeyMapping(e);
    if (resolved) {
      e.preventDefault();
      this.callbacks.onUserGesture?.();
      this.activeKeys.set(resolved.id, resolved.gbaKey);
    }
  }

  private handleKeyUp(e: KeyboardEventLike): void {
    if (isMetaKeyEvent(e)) {
      if (this.activeKeys.size > 0 || this.rewindHeld || this.fastForwardHeld) {
        this.clearAll();
      }
      return;
    }

    if (isRewindKeyEvent(e)) {
      if (this.rewindHeld) {
        this.rewindHeld = false;
        this.callbacks.onRewindChange?.(false);
      }
      return;
    }

    if (isFastForwardHoldKeyEvent(e)) {
      if (this.fastForwardHeld) {
        this.fastForwardHeld = false;
        this.callbacks.onFastForwardHoldChange?.(false);
      }
      return;
    }

    const resolved = resolveKeyMapping(e);
    if (resolved) {
      this.activeKeys.delete(resolved.id);
      return;
    }

    // Defensive cleanup if `code` differed between down and up on an unusual keyboard.
    const rawKey = e.key || '';
    if (rawKey) {
      const normalized = rawKey.length === 1 ? rawKey.toLowerCase() : rawKey;
      const fallbackKey = KEY_FALLBACK_MAP[normalized];
      if (fallbackKey) {
        this.activeKeys.delete(`key:${normalized}`);
      }
    }
  }

  clearAll(): void {
    const hadKeys = this.activeKeys.size > 0;
    const hadRewind = this.rewindHeld;
    const hadFastForward = this.fastForwardHeld;
    this.activeKeys.clear();
    this.rewindHeld = false;
    this.fastForwardHeld = false;
    if (hadRewind) {
      this.callbacks.onRewindChange?.(false);
    }
    if (hadFastForward) {
      this.callbacks.onFastForwardHoldChange?.(false);
    }
    if (hadKeys) {
      this.callbacks.onReleaseAll?.();
    }
  }

  isRewindHeld(): boolean {
    return this.rewindHeld;
  }

  isFastForwardHeld(): boolean {
    return this.fastForwardHeld;
  }

  getMask(): number {
    if (this.activeKeys.size === 0) return 0;
    return sanitizeDpadMask(maskFromKeys(this.activeKeys.values()));
  }

  destroy(): void {
    this.target.removeEventListener('keydown', this.onKeyDownBound);
    this.target.removeEventListener('keyup', this.onKeyUpBound);
    this.clearAll();
  }
}
