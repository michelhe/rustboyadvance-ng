import { describe, expect, it, vi } from 'vitest';
import { GBA_KEY_BIT } from '../gbaKeys';
import { KeyboardControls } from '../keyboardControls';

function makeKeyEvent(
  type: 'keydown' | 'keyup',
  init: {
    code?: string;
    key?: string;
    repeat?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
  },
): Event {
  const ev = new Event(type, { cancelable: true }) as Event & Record<string, unknown>;
  ev.code = init.code ?? '';
  ev.key = init.key ?? '';
  ev.repeat = init.repeat ?? false;
  ev.metaKey = init.metaKey ?? false;
  ev.ctrlKey = init.ctrlKey ?? false;
  ev.altKey = init.altKey ?? false;
  return ev;
}

describe('KeyboardControls stuck-key regression coverage', () => {
  it('tracks physical event.code so Shift/CapsLock changing event.key cannot strand a key', () => {
    const target = new EventTarget();
    const kb = new KeyboardControls(target, { isActive: () => true });

    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyW', key: 'w' }));
    expect(kb.getMask()).toBe(GBA_KEY_BIT.Up);

    // Shift pressed before releasing W changes event.key to 'W', but event.code stays 'KeyW'
    target.dispatchEvent(makeKeyEvent('keyup', { code: 'KeyW', key: 'W' }));
    expect(kb.getMask()).toBe(0);
    kb.destroy();
  });

  it('keeps direction held when two physical keys map to the same direction and only one releases', () => {
    const target = new EventTarget();
    const kb = new KeyboardControls(target, { isActive: () => true });

    target.dispatchEvent(makeKeyEvent('keydown', { code: 'ArrowUp', key: 'ArrowUp' }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyW', key: 'w' }));
    expect(kb.getMask()).toBe(GBA_KEY_BIT.Up);

    target.dispatchEvent(makeKeyEvent('keyup', { code: 'KeyW', key: 'w' }));
    expect(kb.getMask()).toBe(GBA_KEY_BIT.Up);

    target.dispatchEvent(makeKeyEvent('keyup', { code: 'ArrowUp', key: 'ArrowUp' }));
    expect(kb.getMask()).toBe(0);
    kb.destroy();
  });

  it('clears held arrows when Meta/Cmd is pressed so macOS Safari swallowed keyups cannot stick', () => {
    const target = new EventTarget();
    const onReleaseAll = vi.fn();
    const kb = new KeyboardControls(target, { isActive: () => true, onReleaseAll });

    target.dispatchEvent(makeKeyEvent('keydown', { code: 'ArrowRight', key: 'ArrowRight' }));
    expect(kb.getMask()).toBe(GBA_KEY_BIT.Right);

    // User presses Cmd (e.g. Cmd+Tab or Cmd+Left); macOS may swallow ArrowRight keyup
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'MetaLeft', key: 'Meta', metaKey: true }));
    expect(kb.getMask()).toBe(0);
    expect(onReleaseAll).toHaveBeenCalledTimes(1);

    // Cmd/Ctrl/Alt + Arrow shortcuts never latch a GBA direction
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'ArrowLeft', key: 'ArrowLeft', metaKey: true }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'ArrowRight', key: 'ArrowRight', ctrlKey: true }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'ArrowDown', key: 'ArrowDown', altKey: true }));
    expect(kb.getMask()).toBe(0);
    kb.destroy();
  });

  it('still releases held keys on keyup after modal opens and on blur/visibility clearAll', () => {
    const target = new EventTarget();
    let active = true;
    const kb = new KeyboardControls(target, { isActive: () => active });

    target.dispatchEvent(makeKeyEvent('keydown', { code: 'ArrowLeft', key: 'ArrowLeft' }));
    expect(kb.getMask()).toBe(GBA_KEY_BIT.Left);

    // Modal opens (isActive becomes false) before keyup arrives
    active = false;
    target.dispatchEvent(makeKeyEvent('keyup', { code: 'ArrowLeft', key: 'ArrowLeft' }));
    expect(kb.getMask()).toBe(0);

    // Blur / visibilitychange / pagehide clearAll drops all held keys
    active = true;
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'ArrowDown', key: 'ArrowDown' }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyX', key: 'x' }));
    expect(kb.getMask()).toBe(GBA_KEY_BIT.Down | GBA_KEY_BIT.A);

    kb.clearAll();
    expect(kb.getMask()).toBe(0);
    kb.destroy();
  });

  it('falls back to event.key when iOS/iPadOS keyboard omits event.code', () => {
    const target = new EventTarget();
    const kb = new KeyboardControls(target, { isActive: () => true });

    target.dispatchEvent(makeKeyEvent('keydown', { code: '', key: 'ArrowUp' }));
    expect(kb.getMask()).toBe(GBA_KEY_BIT.Up);

    target.dispatchEvent(makeKeyEvent('keyup', { code: '', key: 'ArrowUp' }));
    expect(kb.getMask()).toBe(0);
    kb.destroy();
  });

  it('supports KeyR hold-to-rewind without key-repeat spam, ignores Cmd/Ctrl+R, and releases cleanly on modal/Meta/clearAll', () => {
    const target = new EventTarget();
    let active = true;
    const states: boolean[] = [];
    const kb = new KeyboardControls(target, {
      isActive: () => active,
      onRewindChange: (held) => states.push(held),
    });

    // Cmd+R / Ctrl+R browser reload shortcuts must not trigger rewind
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyR', key: 'r', metaKey: true }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyR', key: 'r', ctrlKey: true }));
    expect(states).toEqual([]);
    expect(kb.isRewindHeld()).toBe(false);

    // Holding R triggers once even with OS key repeat
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyR', key: 'r' }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyR', key: 'r', repeat: true }));
    expect(states).toEqual([true]);
    expect(kb.isRewindHeld()).toBe(true);
    expect(kb.getMask()).toBe(0); // R is rewind, never leaks a GBA button

    // Releasing R exits rewind
    target.dispatchEvent(makeKeyEvent('keyup', { code: 'KeyR', key: 'r' }));
    expect(states).toEqual([true, false]);
    expect(kb.isRewindHeld()).toBe(false);

    // Ignored when modal is open (isActive = false)
    active = false;
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyR', key: 'r' }));
    expect(states).toEqual([true, false]);

    // Held R releases cleanly on Meta press / clearAll
    active = true;
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyR', key: 'r' }));
    expect(kb.isRewindHeld()).toBe(true);
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'MetaLeft', key: 'Meta', metaKey: true }));
    expect(kb.isRewindHeld()).toBe(false);
    expect(states).toEqual([true, false, true, false]);
    kb.destroy();
  });

  it('supports KeyF hold-to-fast-forward alongside Tab toggle and Space pause, ignoring modifier chords and preventing stuck state', () => {
    const target = new EventTarget();
    let active = true;
    const ffHoldStates: boolean[] = [];
    const onToggleFastForward = vi.fn();
    const onTogglePause = vi.fn();

    const kb = new KeyboardControls(target, {
      isActive: () => active,
      onFastForwardHoldChange: (held) => ffHoldStates.push(held),
      onToggleFastForward,
      onTogglePause,
    });

    // Ctrl+F / Cmd+F / Alt+F browser shortcuts must NEVER trigger fast-forward
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyF', key: 'f', ctrlKey: true }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyF', key: 'f', metaKey: true }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyF', key: 'f', altKey: true }));
    expect(ffHoldStates).toEqual([]);
    expect(kb.isFastForwardHeld()).toBe(false);

    // Holding F triggers once even with OS key repeat and never leaks a GBA button
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyF', key: 'f' }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyF', key: 'f', repeat: true }));
    expect(ffHoldStates).toEqual([true]);
    expect(kb.isFastForwardHeld()).toBe(true);
    expect(kb.getMask()).toBe(0);

    // Tab toggle and Space pause still work cleanly alongside F
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'Tab', key: 'Tab' }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'Space', key: ' ' }));
    expect(onToggleFastForward).toHaveBeenCalledTimes(1);
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    // Releasing F exits hold fast-forward
    target.dispatchEvent(makeKeyEvent('keyup', { code: 'KeyF', key: 'f' }));
    expect(ffHoldStates).toEqual([true, false]);
    expect(kb.isFastForwardHeld()).toBe(false);

    // Pressing Ctrl or Alt mid-hold releases F cleanly (guards Ctrl+Tab / Alt+Tab)
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyF', key: 'f' }));
    expect(kb.isFastForwardHeld()).toBe(true);
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'ControlLeft', key: 'Control', ctrlKey: true }));
    expect(kb.isFastForwardHeld()).toBe(false);
    expect(ffHoldStates).toEqual([true, false, true, false]);

    // Pressing Meta mid-hold releases F cleanly
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyF', key: 'f' }));
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'MetaLeft', key: 'Meta', metaKey: true }));
    expect(kb.isFastForwardHeld()).toBe(false);
    expect(ffHoldStates).toEqual([true, false, true, false, true, false]);

    // Releases cleanly if modal opens mid-hold and keyup arrives while inactive, or on clearAll
    target.dispatchEvent(makeKeyEvent('keydown', { code: '', key: 'f' }));
    expect(kb.isFastForwardHeld()).toBe(true);
    active = false;
    target.dispatchEvent(makeKeyEvent('keyup', { code: '', key: 'F' }));
    expect(kb.isFastForwardHeld()).toBe(false);

    active = true;
    target.dispatchEvent(makeKeyEvent('keydown', { code: 'KeyF', key: 'f' }));
    expect(kb.isFastForwardHeld()).toBe(true);
    kb.clearAll();
    expect(kb.isFastForwardHeld()).toBe(false);
    kb.destroy();
  });
});
