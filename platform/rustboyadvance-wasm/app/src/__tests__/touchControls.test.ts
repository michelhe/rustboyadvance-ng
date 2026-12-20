import { describe, expect, it } from 'vitest';
import { GBA_KEY_BIT } from '../gbaKeys';
import { dpadMaskFromOffset, TouchControls } from '../touchControls';

class FakeClassList {
  private readonly classes = new Set<string>();

  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.classes.has(token)) {
        this.classes.delete(token);
        return false;
      }
      this.classes.add(token);
      return true;
    }
    if (force) {
      this.classes.add(token);
    } else {
      this.classes.delete(token);
    }
    return force;
  }

  contains(token: string): boolean {
    return this.classes.has(token);
  }
}

class FakeElement extends EventTarget {
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  private readonly children: FakeElement[] = [];
  private rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  throwOnCapture = false;

  setRect(left: number, top: number, width: number, height: number): void {
    this.rect = { left, top, right: left + width, bottom: top + height, width, height };
  }

  getBoundingClientRect() {
    return this.rect;
  }

  appendChild(child: FakeElement): void {
    this.children.push(child);
  }

  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }

  setAttribute(_name: string, _value: string): void {
    // No-op in fake element
  }

  setPointerCapture(_pointerId: number): void {
    if (this.throwOnCapture) {
      throw new Error('Pointer capture unsupported');
    }
  }

  private selectorsMap = new Map<string, FakeElement>();
  private keyButtonsList: FakeElement[] = [];

  registerSelector(selector: string, el: FakeElement): void {
    this.selectorsMap.set(selector, el);
  }

  registerKeyButtons(buttons: FakeElement[]): void {
    this.keyButtonsList = buttons;
  }

  querySelector<T>(selector: string): T | null {
    return (this.selectorsMap.get(selector) ?? null) as T | null;
  }

  querySelectorAll<T>(selector: string): T[] {
    if (selector === '[data-gba-key]') {
      return this.keyButtonsList as unknown as T[];
    }
    return [];
  }
}

function makePointerEvent(
  type: string,
  init: {
    pointerId: number;
    clientX?: number;
    clientY?: number;
    pointerType?: string;
    buttons?: number;
  },
): Event {
  const ev = new Event(type, { cancelable: true }) as Event & Record<string, unknown>;
  ev.pointerId = init.pointerId;
  ev.clientX = init.clientX ?? 0;
  ev.clientY = init.clientY ?? 0;
  ev.pointerType = init.pointerType ?? 'touch';
  ev.buttons = init.buttons ?? 1;
  return ev;
}

function makeTouchEvent(type: string, touches: Array<{ target: EventTarget | null }>): Event {
  const ev = new Event(type, { cancelable: true }) as Event & Record<string, unknown>;
  ev.touches = touches;
  return ev;
}

function createHarness() {
  const globalTarget = new EventTarget();
  const root = new FakeElement();

  const dpad = new FakeElement();
  dpad.setRect(0, 0, 140, 140); // center (70, 70), radius 70
  const upArrow = new FakeElement();
  const downArrow = new FakeElement();
  const leftArrow = new FakeElement();
  const rightArrow = new FakeElement();
  dpad.appendChild(upArrow);
  dpad.appendChild(downArrow);
  dpad.appendChild(leftArrow);
  dpad.appendChild(rightArrow);

  const abPad = new FakeElement();
  abPad.setRect(200, 0, 150, 130);
  const btnA = new FakeElement();
  btnA.dataset.gbaKey = 'A';
  btnA.setRect(280, 10, 60, 60);
  const btnB = new FakeElement();
  btnB.dataset.gbaKey = 'B';
  btnB.setRect(210, 60, 60, 60);
  abPad.appendChild(btnA);
  abPad.appendChild(btnB);

  const btnL = new FakeElement();
  btnL.dataset.gbaKey = 'L';

  const btnRewind = new FakeElement();
  const btnFastForward = new FakeElement();

  root.registerSelector('[data-dpad]', dpad);
  root.registerSelector('[data-ab-pad]', abPad);
  root.registerSelector('[data-rewind-hold]', btnRewind);
  root.registerSelector('[data-ff-hold]', btnFastForward);
  root.registerSelector('[data-dpad-dir="Up"]', upArrow);
  root.registerSelector('[data-dpad-dir="Down"]', downArrow);
  root.registerSelector('[data-dpad-dir="Left"]', leftArrow);
  root.registerSelector('[data-dpad-dir="Right"]', rightArrow);
  root.registerKeyButtons([btnA, btnB, btnL]);

  const rewindEvents: boolean[] = [];
  const ffEvents: boolean[] = [];
  const controls = new TouchControls(root as unknown as HTMLElement, {
    globalTarget,
    onRewindChange: (held) => rewindEvents.push(held),
    onFastForwardChange: (held) => ffEvents.push(held),
  });

  return {
    globalTarget,
    root,
    dpad,
    abPad,
    btnA,
    btnB,
    btnL,
    btnRewind,
    btnFastForward,
    rewindEvents,
    ffEvents,
    arrows: { Up: upArrow, Down: downArrow, Left: leftArrow, Right: rightArrow },
    controls,
  };
}

describe('dpadMaskFromOffset', () => {
  const radius = 70;

  it('ignores touches inside the center deadzone', () => {
    expect(dpadMaskFromOffset(0, 0, radius)).toBe(0);
    expect(dpadMaskFromOffset(5, -5, radius)).toBe(0);
  });

  it('detects all 4 cardinal directions', () => {
    expect(dpadMaskFromOffset(50, 0, radius)).toBe(GBA_KEY_BIT.Right);
    expect(dpadMaskFromOffset(-50, 0, radius)).toBe(GBA_KEY_BIT.Left);
    expect(dpadMaskFromOffset(0, -50, radius)).toBe(GBA_KEY_BIT.Up);
    expect(dpadMaskFromOffset(0, 50, radius)).toBe(GBA_KEY_BIT.Down);
  });

  it('detects all 4 diagonal directions smoothly for thumb sliding', () => {
    expect(dpadMaskFromOffset(45, -45, radius)).toBe(GBA_KEY_BIT.Up | GBA_KEY_BIT.Right);
    expect(dpadMaskFromOffset(-45, -45, radius)).toBe(GBA_KEY_BIT.Up | GBA_KEY_BIT.Left);
    expect(dpadMaskFromOffset(45, 45, radius)).toBe(GBA_KEY_BIT.Down | GBA_KEY_BIT.Right);
    expect(dpadMaskFromOffset(-45, 45, radius)).toBe(GBA_KEY_BIT.Down | GBA_KEY_BIT.Left);
  });
});

describe('TouchControls stuck-arrow regression coverage', () => {
  it('releases D-pad when setPointerCapture fails and finger slides off and lifts on window', () => {
    const { dpad, globalTarget, arrows, controls } = createHarness();
    dpad.throwOnCapture = true;

    // Press Right (x=120, y=70 -> dx=+50, dy=0)
    dpad.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 11, clientX: 120, clientY: 70 }));
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Right);
    expect(arrows.Right.classList.contains('is-active')).toBe(true);

    // Slide thumb outside the 140x140 D-pad bounds downward (x=70, y=220 -> dx=0, dy=+150)
    globalTarget.dispatchEvent(
      makePointerEvent('pointermove', { pointerId: 11, clientX: 70, clientY: 220 }),
    );
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Down);

    // Lift finger outside D-pad so pointerup only fires on window (never on dpadEl)
    globalTarget.dispatchEvent(
      makePointerEvent('pointerup', { pointerId: 11, clientX: 70, clientY: 220 }),
    );
    expect(controls.getMask()).toBe(0);
    expect(arrows.Down.classList.contains('is-active')).toBe(false);
    controls.destroy();
  });

  it('releases D-pad on window pointercancel and element lostpointercapture', () => {
    const { dpad, globalTarget, controls } = createHarness();

    dpad.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 20, clientY: 70 }));
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Left);

    globalTarget.dispatchEvent(makePointerEvent('pointercancel', { pointerId: 1 }));
    expect(controls.getMask()).toBe(0);

    dpad.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 2, clientX: 70, clientY: 20 }));
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Up);

    dpad.dispatchEvent(makePointerEvent('lostpointercapture', { pointerId: 2 }));
    expect(controls.getMask()).toBe(0);
    controls.destroy();
  });

  it('recovers from iOS Safari dropped pointerup via touchcancel and touchend', () => {
    const { dpad, globalTarget, controls } = createHarness();

    // System gesture cancels touch without firing pointerup/pointercancel
    dpad.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 20, clientX: 120, clientY: 70, pointerType: 'touch' }),
    );
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Right);

    globalTarget.dispatchEvent(makeTouchEvent('touchcancel', []));
    expect(controls.getMask()).toBe(0);

    // Normal finger lift where WebKit drops pointerup but fires touchend with 0 touches
    dpad.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 21, clientX: 70, clientY: 120, pointerType: 'touch' }),
    );
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Down);

    globalTarget.dispatchEvent(makeTouchEvent('touchend', []));
    expect(controls.getMask()).toBe(0);
    controls.destroy();
  });

  it('releases orphaned D-pad touch during multi-touch while preserving held A button', () => {
    const { dpad, abPad, globalTarget, controls } = createHarness();

    // Left thumb on D-pad Right, right thumb on A button
    dpad.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 30, clientX: 120, clientY: 70, pointerType: 'touch' }),
    );
    abPad.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 31, clientX: 310, clientY: 40, pointerType: 'touch' }),
    );
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Right | GBA_KEY_BIT.A);

    // Left thumb lifts from D-pad (pointerup dropped by Safari); touchend shows only abPad touch active
    globalTarget.dispatchEvent(makeTouchEvent('touchend', [{ target: abPad }]));
    expect(controls.getMask()).toBe(GBA_KEY_BIT.A);

    // Right thumb lifts
    globalTarget.dispatchEvent(makeTouchEvent('touchend', []));
    expect(controls.getMask()).toBe(0);
    controls.destroy();
  });

  it('releases mouse pointer when buttons becomes 0 on move after off-window release', () => {
    const { dpad, globalTarget, controls } = createHarness();

    dpad.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 1, clientX: 70, clientY: 20, pointerType: 'mouse', buttons: 1 }),
    );
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Up);

    // Mouse released outside viewport, then re-enters window with buttons=0
    globalTarget.dispatchEvent(
      makePointerEvent('pointermove', { pointerId: 1, clientX: 70, clientY: 20, pointerType: 'mouse', buttons: 0 }),
    );
    expect(controls.getMask()).toBe(0);
    controls.destroy();
  });

  it('handles pointerId reuse across controls and clears everything on contextmenu/clearAll', () => {
    const { root, dpad, btnL, controls } = createHarness();

    dpad.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 120, clientY: 70 }));
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Right);

    // Same pointerId pressed on L shoulder without prior release cleanly replaces D-pad ownership
    btnL.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1 }));
    expect(controls.getMask()).toBe(GBA_KEY_BIT.L);

    root.dispatchEvent(new Event('contextmenu', { cancelable: true }));
    expect(controls.getMask()).toBe(0);

    dpad.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 5, clientX: 20, clientY: 70 }));
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Left);
    controls.clearAll();
    expect(controls.getMask()).toBe(0);
    controls.destroy();
  });

  it('tracks touch Rewind hold cleanly across slide-off pointerup, lostpointercapture, touchend orphan reconciliation, and clearAll', () => {
    const { btnRewind, globalTarget, rewindEvents, controls } = createHarness();

    btnRewind.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 40, pointerType: 'touch' }));
    expect(controls.isRewindHeld()).toBe(true);
    expect(controls.getMask()).toBe(0);
    expect(btnRewind.classList.contains('is-active')).toBe(true);
    expect(rewindEvents).toEqual([true]);

    // Slide finger off button -> pointerup on window releases cleanly
    globalTarget.dispatchEvent(makePointerEvent('pointerup', { pointerId: 40, pointerType: 'touch' }));
    expect(controls.isRewindHeld()).toBe(false);
    expect(btnRewind.classList.contains('is-active')).toBe(false);
    expect(rewindEvents).toEqual([true, false]);

    // iOS Safari dropped pointerup -> touchend with 0 touches releases cleanly
    btnRewind.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 41, pointerType: 'touch' }));
    expect(controls.isRewindHeld()).toBe(true);
    globalTarget.dispatchEvent(makeTouchEvent('touchend', []));
    expect(controls.isRewindHeld()).toBe(false);
    expect(rewindEvents).toEqual([true, false, true, false]);

    // clearAll (e.g. orientationchange / modal open) releases cleanly
    btnRewind.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 42, pointerType: 'touch' }));
    expect(controls.isRewindHeld()).toBe(true);
    controls.clearAll();
    expect(controls.isRewindHeld()).toBe(false);
    controls.destroy();
  });

  it('tracks touch Fast-Forward hold cleanly across pointerup, pointercancel, touchend/touchcancel, and clearAll with zero stuck state', () => {
    const { btnFastForward, dpad, globalTarget, ffEvents, controls } = createHarness();

    btnFastForward.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 50, pointerType: 'touch' }));
    expect(controls.isFastForwardHeld()).toBe(true);
    expect(controls.getMask()).toBe(0);
    expect(btnFastForward.classList.contains('is-active')).toBe(true);
    expect(ffEvents).toEqual([true]);

    // Slide off & release on window
    globalTarget.dispatchEvent(makePointerEvent('pointerup', { pointerId: 50, pointerType: 'touch' }));
    expect(controls.isFastForwardHeld()).toBe(false);
    expect(btnFastForward.classList.contains('is-active')).toBe(false);
    expect(ffEvents).toEqual([true, false]);

    // pointercancel releases cleanly
    btnFastForward.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 51, pointerType: 'touch' }));
    expect(controls.isFastForwardHeld()).toBe(true);
    globalTarget.dispatchEvent(makePointerEvent('pointercancel', { pointerId: 51, pointerType: 'touch' }));
    expect(controls.isFastForwardHeld()).toBe(false);

    // Multi-touch: holding D-pad + FF, lifting FF finger while D-pad stays active reconciles cleanly
    dpad.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 52, clientX: 120, clientY: 70, pointerType: 'touch' }));
    btnFastForward.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 53, pointerType: 'touch' }));
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Right);
    expect(controls.isFastForwardHeld()).toBe(true);

    globalTarget.dispatchEvent(makeTouchEvent('touchend', [{ target: dpad }]));
    expect(controls.isFastForwardHeld()).toBe(false);
    expect(controls.getMask()).toBe(GBA_KEY_BIT.Right);

    // touchcancel drops remaining touches cleanly
    btnFastForward.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 54, pointerType: 'touch' }));
    expect(controls.isFastForwardHeld()).toBe(true);
    globalTarget.dispatchEvent(makeTouchEvent('touchcancel', []));
    expect(controls.isFastForwardHeld()).toBe(false);
    expect(controls.getMask()).toBe(0);
    controls.destroy();
  });
});
