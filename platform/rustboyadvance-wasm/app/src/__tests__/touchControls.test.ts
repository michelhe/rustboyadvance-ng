import { describe, expect, it } from 'vitest';
import { GBA_KEY_BIT } from '../gbaKeys';
import { dpadMaskFromOffset } from '../touchControls';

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
