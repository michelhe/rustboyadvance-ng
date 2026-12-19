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
}

/**
 * Multi-touch Pointer Events controller for GBA virtual handheld controls:
 * - D-pad pad with smooth thumb-slide & 8-way diagonal support
 * - Face buttons (A/B) supporting thumb rolling across buttons
 * - Shoulder buttons (L/R) and Start/Select
 */
export class TouchControls {
  private readonly root: HTMLElement;
  private readonly dpadEl: HTMLElement | null;
  private readonly dpadArrows: Record<'Up' | 'Down' | 'Left' | 'Right', HTMLElement | null>;
  private readonly keyButtons = new Map<GbaKeyName, HTMLElement>();

  // Map pointerId -> current GBA key bitmask held by that pointer
  private readonly activePointers = new Map<number, number>();
  private readonly dpadPointers = new Set<number>();
  private readonly abPointers = new Set<number>();
  private readonly callbacks: TouchControlsCallbacks;

  constructor(root: HTMLElement, callbacks: TouchControlsCallbacks = {}) {
    this.root = root;
    this.callbacks = callbacks;
    this.dpadEl = root.querySelector<HTMLElement>('[data-dpad]');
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

    this.bindEvents();
  }

  private bindEvents(): void {
    // Prevent iOS Safari long-press context menu and double-tap zoom inside controls.
    this.root.addEventListener('contextmenu', (e) => e.preventDefault());
    this.root.addEventListener(
      'touchstart',
      (e) => {
        if ((e.target as HTMLElement | null)?.closest('[data-dpad], [data-gba-key], [data-ab-pad]')) {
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
          this.dpadEl?.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if capture not supported
        }
        this.dpadPointers.add(e.pointerId);
        this.updateDpadPointer(e);
      });

      this.dpadEl.addEventListener('pointermove', (e) => {
        if (!this.dpadPointers.has(e.pointerId)) return;
        e.preventDefault();
        this.updateDpadPointer(e);
      });

      const endDpad = (e: PointerEvent) => {
        if (!this.dpadPointers.has(e.pointerId)) return;
        this.dpadPointers.delete(e.pointerId);
        this.activePointers.delete(e.pointerId);
        this.syncVisuals();
      };
      this.dpadEl.addEventListener('pointerup', endDpad);
      this.dpadEl.addEventListener('pointercancel', endDpad);
      this.dpadEl.addEventListener('lostpointercapture', endDpad);
    }

    // A/B pad allows rolling thumb between B, A, and B+A simultaneously.
    const abPad = this.root.querySelector<HTMLElement>('[data-ab-pad]');
    if (abPad) {
      abPad.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.callbacks.onUserGesture?.();
        try {
          abPad.setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        this.abPointers.add(e.pointerId);
        this.updateAbPointer(e);
      });

      abPad.addEventListener('pointermove', (e) => {
        if (!this.abPointers.has(e.pointerId)) return;
        e.preventDefault();
        this.updateAbPointer(e);
      });

      const endAb = (e: PointerEvent) => {
        if (!this.abPointers.has(e.pointerId)) return;
        this.abPointers.delete(e.pointerId);
        this.activePointers.delete(e.pointerId);
        this.syncVisuals();
      };
      abPad.addEventListener('pointerup', endAb);
      abPad.addEventListener('pointercancel', endAb);
      abPad.addEventListener('lostpointercapture', endAb);
    }

    // Individual buttons: L, R, Start, Select (and fallback if A/B outside ab-pad)
    for (const [key, el] of this.keyButtons.entries()) {
      if (key === 'A' || key === 'B') continue;
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.callbacks.onUserGesture?.();
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        this.activePointers.set(e.pointerId, GBA_KEY_BIT[key]);
        this.syncVisuals();
      });

      const endBtn = (e: PointerEvent) => {
        if (this.activePointers.delete(e.pointerId)) {
          this.syncVisuals();
        }
      };
      el.addEventListener('pointerup', endBtn);
      el.addEventListener('pointercancel', endBtn);
      el.addEventListener('lostpointercapture', endBtn);
    }
  }

  private updateDpadPointer(e: PointerEvent): void {
    if (!this.dpadEl) return;
    const rect = this.dpadEl.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const radius = Math.min(rect.width, rect.height) / 2;
    const mask = dpadMaskFromOffset(e.clientX - cx, e.clientY - cy, radius);
    this.activePointers.set(e.pointerId, mask);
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

    this.activePointers.set(e.pointerId, mask);
    this.syncVisuals();
  }

  clearAll(): void {
    this.activePointers.clear();
    this.dpadPointers.clear();
    this.abPointers.clear();
    this.syncVisuals();
  }

  getMask(): number {
    let mask = 0;
    for (const m of this.activePointers.values()) {
      mask |= m;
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
  }
}
