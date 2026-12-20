import { GBA_KEY_BIT, type GbaKeyName, sanitizeDpadMask } from './gbaKeys';

/**
 * Computes D-pad direction bitmask from a pointer offset relative to D-pad center.
 * Supports 8-way thumb sliding with an inner deadzone.
 */
export function dpadMaskFromOffset(dx: number, dy: number, radius: number): number {
  const dist = Math.hypot(dx, dy);
  if (radius <= 0 || dist < radius * 0.18) {
    return 0;
  }

  // Angle in degrees: 0 = Right, 90 = Down, -90 = Up, +-180 = Left
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  let mask = 0;

  if (deg >= -67.5 && deg <= 67.5) mask |= GBA_KEY_BIT.Right;
  if (deg >= 112.5 || deg <= -112.5) mask |= GBA_KEY_BIT.Left;
  if (deg >= 22.5 && deg <= 157.5) mask |= GBA_KEY_BIT.Down;
  if (deg <= -22.5 && deg >= -157.5) mask |= GBA_KEY_BIT.Up;

  return sanitizeDpadMask(mask);
}

export interface TouchControlsCallbacks {
  onUserGesture?: () => void;
  onRewindChange?: (held: boolean) => void;
  onFastForwardChange?: (held: boolean) => void;
  globalTarget?: EventTarget;
}

type PointerSource = 'dpad' | 'ab' | 'button' | 'rewind' | 'fastForward';

interface TrackedPointer {
  source: PointerSource;
  pointerType: string;
  mask: number;
  buttonEl?: HTMLElement;
}

interface TouchLike {
  target: EventTarget | null;
}

interface TouchEventLike {
  touches?: ArrayLike<TouchLike>;
}

function isTargetInside(container: HTMLElement | null, target: EventTarget | null): boolean {
  if (!container || !target) return false;
  if (target === container) return true;
  if (typeof container.contains === 'function' && typeof Node !== 'undefined' && target instanceof Node) {
    return container.contains(target);
  }
  return false;
}

/**
 * Multi-touch Pointer Events controller for GBA virtual handheld controls:
 * - D-pad pad with smooth thumb-slide & 8-way diagonal support
 * - Face buttons (A/B) supporting thumb rolling across buttons
 * - Shoulder buttons (L/R) and Start/Select
 *
 * Listens for pointermove/pointerup/pointercancel and touchend/touchcancel on the
 * global window so iOS Safari capture drops, edge-swipe interruptions, and slide-off
 * lifts never leave virtual arrows or buttons stuck pressed.
 */
export class TouchControls {
  private readonly root: HTMLElement;
  private readonly globalTarget: EventTarget;
  private readonly dpadEl: HTMLElement | null;
  private readonly abPad: HTMLElement | null;
  private readonly rewindEl: HTMLElement | null;
  private readonly fastForwardEl: HTMLElement | null;
  private readonly dpadArrows: Record<'Up' | 'Down' | 'Left' | 'Right', HTMLElement | null>;
  private readonly keyButtons = new Map<GbaKeyName, HTMLElement>();
  private rewindHeld = false;
  private fastForwardHeld = false;

  // Unified pointerId -> ownership + current GBA key bitmask
  private readonly activePointers = new Map<number, TrackedPointer>();
  private readonly callbacks: TouchControlsCallbacks;

  private readonly onWindowPointerMoveBound: (e: Event) => void;
  private readonly onWindowPointerEndBound: (e: Event) => void;
  private readonly onWindowTouchReconcileBound: (e: Event) => void;

  constructor(root: HTMLElement, callbacks: TouchControlsCallbacks = {}) {
    this.root = root;
    this.callbacks = callbacks;
    this.globalTarget = callbacks.globalTarget ?? window;
    this.dpadEl = root.querySelector<HTMLElement>('[data-dpad]');
    this.abPad = root.querySelector<HTMLElement>('[data-ab-pad]');
    this.rewindEl = root.querySelector<HTMLElement>('[data-rewind-hold]');
    this.fastForwardEl = root.querySelector<HTMLElement>('[data-ff-hold]');
    this.dpadArrows = {
      Up: root.querySelector<HTMLElement>('[data-dpad-dir="Up"]'),
      Down: root.querySelector<HTMLElement>('[data-dpad-dir="Down"]'),
      Left: root.querySelector<HTMLElement>('[data-dpad-dir="Left"]'),
      Right: root.querySelector<HTMLElement>('[data-dpad-dir="Right"]'),
    };

    root.querySelectorAll<HTMLElement>('[data-gba-key]').forEach((el) => {
      const key = el.dataset.gbaKey as GbaKeyName | undefined;
      if (key && key in GBA_KEY_BIT) {
        this.keyButtons.set(key, el);
      }
    });

    this.onWindowPointerMoveBound = (e: Event) => this.handleGlobalPointerMove(e as PointerEvent);
    this.onWindowPointerEndBound = (e: Event) => this.handleGlobalPointerEnd(e as PointerEvent);
    this.onWindowTouchReconcileBound = (e: Event) =>
      this.reconcileTouches(e as unknown as TouchEventLike);

    this.bindEvents();
  }

  private bindEvents(): void {
    // Prevent iOS Safari long-press context menu and release any held touches if it fires.
    this.root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this.clearAll();
    });
    this.root.addEventListener(
      'touchstart',
      (e) => {
        if (
          (e.target as HTMLElement | null)?.closest?.(
            '[data-dpad], [data-gba-key], [data-ab-pad], [data-rewind-hold], [data-ff-hold]',
          )
        ) {
          e.preventDefault();
        }
      },
      { passive: false },
    );

    if (this.dpadEl) {
      this.dpadEl.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.callbacks.onUserGesture?.();
        try {
          this.dpadEl?.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore if capture is unsupported or rejected by WebKit
        }
        this.updateDpadPointer(e);
      });

      this.dpadEl.addEventListener('lostpointercapture', (e) => {
        this.releasePointer(e.pointerId);
      });
    }

    // A/B pad allows rolling thumb between B, A, and B+A simultaneously.
    if (this.abPad) {
      this.abPad.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.callbacks.onUserGesture?.();
        try {
          this.abPad?.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore
        }
        this.updateAbPointer(e);
      });

      this.abPad.addEventListener('lostpointercapture', (e) => {
        this.releasePointer(e.pointerId);
      });
    }

    if (this.rewindEl) {
      const rewindBtn = this.rewindEl;
      rewindBtn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.callbacks.onUserGesture?.();
        try {
          rewindBtn.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore
        }
        this.activePointers.set(e.pointerId, {
          source: 'rewind',
          pointerType: e.pointerType || 'touch',
          mask: 0,
          buttonEl: rewindBtn,
        });
        this.syncVisuals();
      });

      rewindBtn.addEventListener('lostpointercapture', (e) => {
        this.releasePointer(e.pointerId);
      });
    }

    if (this.fastForwardEl) {
      const ffBtn = this.fastForwardEl;
      ffBtn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.callbacks.onUserGesture?.();
        try {
          ffBtn.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore
        }
        this.activePointers.set(e.pointerId, {
          source: 'fastForward',
          pointerType: e.pointerType || 'touch',
          mask: 0,
          buttonEl: ffBtn,
        });
        this.syncVisuals();
      });

      ffBtn.addEventListener('lostpointercapture', (e) => {
        this.releasePointer(e.pointerId);
      });
    }

    // Individual buttons: L, R, Start, Select (and fallback if A/B outside ab-pad)
    for (const [key, el] of this.keyButtons.entries()) {
      if (key === 'A' || key === 'B') continue;
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.callbacks.onUserGesture?.();
        try {
          el.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore
        }
        this.activePointers.set(e.pointerId, {
          source: 'button',
          pointerType: e.pointerType || 'touch',
          mask: GBA_KEY_BIT[key],
          buttonEl: el,
        });
        this.syncVisuals();
      });

      el.addEventListener('lostpointercapture', (e) => {
        this.releasePointer(e.pointerId);
      });
    }

    // Global pointer and touch lifecycle listeners ensure slide-off lifts, dropped
    // captures, and iOS system gesture cancellations always release tracked inputs.
    this.globalTarget.addEventListener('pointermove', this.onWindowPointerMoveBound);
    this.globalTarget.addEventListener('pointerup', this.onWindowPointerEndBound);
    this.globalTarget.addEventListener('pointercancel', this.onWindowPointerEndBound);
    this.globalTarget.addEventListener('touchend', this.onWindowTouchReconcileBound, {
      passive: true,
    });
    this.globalTarget.addEventListener('touchcancel', this.onWindowTouchReconcileBound, {
      passive: true,
    });
  }

  private handleGlobalPointerMove(e: PointerEvent): void {
    const tracked = this.activePointers.get(e.pointerId);
    if (!tracked) return;

    // If a mouse button was released outside the window, release immediately on re-entry.
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      this.releasePointer(e.pointerId);
      return;
    }

    if (tracked.source === 'dpad') {
      e.preventDefault();
      this.updateDpadPointer(e);
    } else if (tracked.source === 'ab') {
      e.preventDefault();
      this.updateAbPointer(e);
    }
  }

  private handleGlobalPointerEnd(e: PointerEvent): void {
    this.releasePointer(e.pointerId);
  }

  /**
   * Reconciles tracked touch pointers against `TouchEvent.touches`.
   * In iOS Safari, system gestures or multi-touch edge cases can fire `touchend` /
   * `touchcancel` without a matching `pointerup`. Because each active `Touch` keeps
   * its initial `target` element, we can safely drop orphaned touch pointers.
   */
  private reconcileTouches(e: TouchEventLike): void {
    if (this.activePointers.size === 0) return;

    const activeTouches: TouchLike[] = e.touches ? Array.from(e.touches) : [];
    let changed = false;

    if (activeTouches.length === 0) {
      for (const [id, tracked] of this.activePointers.entries()) {
        if (tracked.pointerType === 'touch') {
          this.activePointers.delete(id);
          changed = true;
        }
      }
    } else {
      const hasDpadTouch = activeTouches.some((t) => isTargetInside(this.dpadEl, t.target));
      const hasAbTouch = activeTouches.some((t) => isTargetInside(this.abPad, t.target));

      for (const [id, tracked] of this.activePointers.entries()) {
        if (tracked.pointerType !== 'touch') continue;

        if (tracked.source === 'dpad' && !hasDpadTouch) {
          this.activePointers.delete(id);
          changed = true;
        } else if (tracked.source === 'ab' && !hasAbTouch) {
          this.activePointers.delete(id);
          changed = true;
        } else if (
          (tracked.source === 'button' ||
            tracked.source === 'rewind' ||
            tracked.source === 'fastForward') &&
          !activeTouches.some((t) => isTargetInside(tracked.buttonEl ?? null, t.target))
        ) {
          this.activePointers.delete(id);
          changed = true;
        }
      }
    }

    if (changed) {
      this.syncVisuals();
    }
  }

  private releasePointer(pointerId: number): void {
    if (this.activePointers.delete(pointerId)) {
      this.syncVisuals();
    }
  }

  private updateDpadPointer(e: PointerEvent): void {
    if (!this.dpadEl) return;
    const rect = this.dpadEl.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const radius = Math.min(rect.width, rect.height) / 2;
    const mask = dpadMaskFromOffset(e.clientX - cx, e.clientY - cy, radius);
    this.activePointers.set(e.pointerId, {
      source: 'dpad',
      pointerType: e.pointerType || 'touch',
      mask,
    });
    this.syncVisuals();
  }

  private updateAbPointer(e: PointerEvent): void {
    const btnA = this.keyButtons.get('A');
    const btnB = this.keyButtons.get('B');
    let mask = 0;

    // Slight generous hit-radius expansion allows thumb-rolling A+B chord smoothly.
    const margin = 10;
    if (btnA) {
      const r = btnA.getBoundingClientRect();
      if (
        e.clientX >= r.left - margin &&
        e.clientX <= r.right + margin &&
        e.clientY >= r.top - margin &&
        e.clientY <= r.bottom + margin
      ) {
        mask |= GBA_KEY_BIT.A;
      }
    }
    if (btnB) {
      const r = btnB.getBoundingClientRect();
      if (
        e.clientX >= r.left - margin &&
        e.clientX <= r.right + margin &&
        e.clientY >= r.top - margin &&
        e.clientY <= r.bottom + margin
      ) {
        mask |= GBA_KEY_BIT.B;
      }
    }

    this.activePointers.set(e.pointerId, {
      source: 'ab',
      pointerType: e.pointerType || 'touch',
      mask,
    });
    this.syncVisuals();
  }

  clearAll(): void {
    this.activePointers.clear();
    this.syncVisuals();
  }

  destroy(): void {
    this.globalTarget.removeEventListener('pointermove', this.onWindowPointerMoveBound);
    this.globalTarget.removeEventListener('pointerup', this.onWindowPointerEndBound);
    this.globalTarget.removeEventListener('pointercancel', this.onWindowPointerEndBound);
    this.globalTarget.removeEventListener('touchend', this.onWindowTouchReconcileBound);
    this.globalTarget.removeEventListener('touchcancel', this.onWindowTouchReconcileBound);
    this.clearAll();
  }

  isRewindHeld(): boolean {
    for (const tracked of this.activePointers.values()) {
      if (tracked.source === 'rewind') return true;
    }
    return false;
  }

  isFastForwardHeld(): boolean {
    for (const tracked of this.activePointers.values()) {
      if (tracked.source === 'fastForward') return true;
    }
    return false;
  }

  getMask(): number {
    let mask = 0;
    for (const tracked of this.activePointers.values()) {
      mask |= tracked.mask;
    }
    return sanitizeDpadMask(mask);
  }

  private syncVisuals(): void {
    const mask = this.getMask();

    for (const dir of ['Up', 'Down', 'Left', 'Right'] as const) {
      const el = this.dpadArrows[dir];
      if (el) {
        el.classList.toggle('is-active', Boolean(mask & GBA_KEY_BIT[dir]));
      }
    }

    for (const [key, el] of this.keyButtons.entries()) {
      el.classList.toggle('is-active', Boolean(mask & GBA_KEY_BIT[key]));
    }

    const nowRewindHeld = this.isRewindHeld();
    if (this.rewindEl) {
      this.rewindEl.classList.toggle('is-active', nowRewindHeld);
      this.rewindEl.setAttribute('aria-pressed', String(nowRewindHeld));
    }
    if (nowRewindHeld !== this.rewindHeld) {
      this.rewindHeld = nowRewindHeld;
      this.callbacks.onRewindChange?.(nowRewindHeld);
    }

    const nowFastForwardHeld = this.isFastForwardHeld();
    if (this.fastForwardEl) {
      this.fastForwardEl.classList.toggle('is-active', nowFastForwardHeld);
      this.fastForwardEl.setAttribute('aria-pressed', String(nowFastForwardHeld));
    }
    if (nowFastForwardHeld !== this.fastForwardHeld) {
      this.fastForwardHeld = nowFastForwardHeld;
      this.callbacks.onFastForwardChange?.(nowFastForwardHeld);
    }
  }
}
