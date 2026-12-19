import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultGamepadConfig,
  createXboxPlayStationPreset,
  DEFAULT_GAMEPAD_REWIND_BUTTON,
  type GamepadLike,
  GamepadManager,
  isGamepadRewindHeld,
  readGamepadKeyMask,
  remapGamepadButton,
  remapGamepadRewindButton,
} from '../gamepad';
import { GBA_KEY_BIT } from '../gbaKeys';

function makePad(overrides: {
  id?: string;
  connected?: boolean;
  pressedButtons?: number[];
  axes?: number[];
  hasHaptics?: boolean;
} = {}): GamepadLike {
  const pressedSet = new Set(overrides.pressedButtons ?? []);
  const buttons = Array.from({ length: 17 }, (_, i) => ({
    pressed: pressedSet.has(i),
    value: pressedSet.has(i) ? 1 : 0,
  }));
  return {
    id: overrides.id ?? 'DualSense Wireless Controller',
    index: 0,
    connected: overrides.connected ?? true,
    mapping: 'standard',
    buttons,
    axes: overrides.axes ?? [0, 0, 0, 0],
    vibrationActuator: overrides.hasHaptics
      ? { playEffect: vi.fn().mockResolvedValue('complete') }
      : undefined,
  };
}

describe('gamepad mapping & iOS quirks', () => {
  it('maps standard GBA face, shoulder, D-pad, Start, and Select (including L2 alternate)', () => {
    const config = createDefaultGamepadConfig();

    // East (1) -> A, South (0) -> B, L1 (4) -> L, R1 (5) -> R, Start (9) -> Start
    const pad1 = makePad({ pressedButtons: [1, 0, 4, 5, 9, 12] });
    const res1 = readGamepadKeyMask([pad1], config);
    expect(res1.status.connected).toBe(true);
    expect(res1.status.primaryName).toBe('DualSense Wireless Controller');
    expect(res1.mask).toBe(
      GBA_KEY_BIT.A |
        GBA_KEY_BIT.B |
        GBA_KEY_BIT.L |
        GBA_KEY_BIT.R |
        GBA_KEY_BIT.Start |
        GBA_KEY_BIT.Up,
    );

    // DualSense Create (8) OR L2 (6) both trigger Select by default for iOS Safari
    const resCreate = readGamepadKeyMask([makePad({ pressedButtons: [8] })], config);
    expect(resCreate.mask).toBe(GBA_KEY_BIT.Select);

    const resL2 = readGamepadKeyMask([makePad({ pressedButtons: [6] })], config);
    expect(resL2.mask).toBe(GBA_KEY_BIT.Select);
  });

  it('supports left analog stick with configurable deadzone and rejects opposing directions', () => {
    const config = createDefaultGamepadConfig(); // deadzone = 0.3

    // Inside deadzone -> 0
    expect(readGamepadKeyMask([makePad({ axes: [0.2, -0.25] })], config).mask).toBe(0);

    // Diagonal down-right outside deadzone
    expect(readGamepadKeyMask([makePad({ axes: [0.85, 0.7] })], config).mask).toBe(
      GBA_KEY_BIT.Right | GBA_KEY_BIT.Down,
    );

    // Opposing Left (D-pad) + Right (analog) cancels cleanly
    expect(
      readGamepadKeyMask([makePad({ pressedButtons: [14], axes: [0.9, 0] })], config).mask,
    ).toBe(0);
  });

  it('remaps Select cleanly to R2 or any other button and removes conflicting primary bindings', () => {
    const base = createDefaultGamepadConfig();
    const remapped = remapGamepadButton(base, 'Select', 7); // R2
    expect(remapped.bindings.Select).toEqual([7]);

    // L2 (6) no longer triggers Select, R2 (7) does
    expect(readGamepadKeyMask([makePad({ pressedButtons: [6] })], remapped).mask).toBe(0);
    expect(readGamepadKeyMask([makePad({ pressedButtons: [7] })], remapped).mask).toBe(
      GBA_KEY_BIT.Select,
    );

    // Xbox/PS preset maps South (0) -> A, West (2) -> B
    const xboxConfig = { ...base, bindings: createXboxPlayStationPreset() };
    expect(readGamepadKeyMask([makePad({ pressedButtons: [0, 2] })], xboxConfig).mask).toBe(
      GBA_KEY_BIT.A | GBA_KEY_BIT.B,
    );
  });

  it('captures rising-edge button presses for interactive remapping without firing stale held buttons', () => {
    let pads: GamepadLike[] = [makePad({ pressedButtons: [0] })]; // Button 0 already held
    const mgr = new GamepadManager(undefined, () => pads);

    const captured = vi.fn();
    mgr.startButtonCapture(captured);

    // Still holding button 0 should not capture
    mgr.poll();
    expect(captured).not.toHaveBeenCalled();

    // Pressing new button 7 (R2) captures 7
    pads = [makePad({ pressedButtons: [0, 7] })];
    mgr.poll();
    expect(captured).toHaveBeenCalledWith(7);
    expect(mgr.isCapturing()).toBe(false);
  });

  it('detects controller connection changes via polling and safely guards haptics on iOS', () => {
    let pads: Array<GamepadLike | null> = [null];
    const mgr = new GamepadManager(undefined, () => pads);
    const changes: boolean[] = [];
    mgr.onStatusChange((s) => changes.push(s.connected));

    expect(changes).toEqual([false]);

    // Connect a pad without vibrationActuator (like iOS Safari)
    pads = [makePad({ hasHaptics: false })];
    mgr.poll();
    expect(changes).toEqual([false, true]);
    expect(() => mgr.pulseHaptics()).not.toThrow();

    // Disconnect
    pads = [null];
    mgr.poll();
    expect(changes).toEqual([false, true, false]);
  });

  it('binds R2 (7) to Rewind without conflicting with GBA keys, remaps cleanly, and exits rewind on disconnect with zero stuck inputs', () => {
    const config = createDefaultGamepadConfig();
    expect(config.rewindButtons).toEqual([DEFAULT_GAMEPAD_REWIND_BUTTON]);

    // Holding R2 (7) activates rewind without pressing any GBA key
    const padRew = makePad({ pressedButtons: [7] });
    expect(isGamepadRewindHeld([padRew], config)).toBe(true);
    expect(readGamepadKeyMask([padRew], config).mask).toBe(0);

    // Remapping Rewind to L2 (6) removes 6 from Select so holding Rewind never presses Select
    const remappedRew = remapGamepadRewindButton(config, 6);
    expect(remappedRew.rewindButtons).toEqual([6]);
    expect(remappedRew.bindings.Select).toEqual([8]);
    expect(readGamepadKeyMask([makePad({ pressedButtons: [6] })], remappedRew).mask).toBe(0);
    expect(isGamepadRewindHeld([makePad({ pressedButtons: [6] })], remappedRew)).toBe(true);

    // Remapping a GBA key to button 6 removes it from rewindButtons
    const remappedBack = remapGamepadButton(remappedRew, 'Select', 6);
    expect(remappedBack.rewindButtons).toEqual([]);

    // Disconnecting gamepad mid-rewind clears both rewind state and GBA key mask immediately
    let pads: Array<GamepadLike | null> = [makePad({ pressedButtons: [7, 14] })];
    const mgr = new GamepadManager(config, () => pads);
    expect(mgr.poll()).toBe(GBA_KEY_BIT.Left);
    expect(mgr.isRewindHeld()).toBe(true);

    pads = [null];
    expect(mgr.poll()).toBe(0);
    expect(mgr.isRewindHeld()).toBe(false);
  });
});
