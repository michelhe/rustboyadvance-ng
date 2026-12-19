import { describe, expect, it } from 'vitest';
import {
  buildSaveFileName,
  computeRomId,
  GBA_BIOS_SIZE,
  GBA_HEADER_FIXED_VALUE,
  GBA_HEADER_FIXED_VALUE_OFFSET,
  isZipBytes,
  sanitizeGameCode,
  sanitizeRomTitle,
  validateBiosBytes,
  validateRomOrZipBytes,
} from '../romUtils';

function makeValidGbaBytes(size = 512): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes[GBA_HEADER_FIXED_VALUE_OFFSET] = GBA_HEADER_FIXED_VALUE;
  return bytes;
}

describe('romUtils validation & metadata helpers', () => {
  it('validates GBA BIOS exact 16 KB size', () => {
    expect(validateBiosBytes(new Uint8Array(0)).valid).toBe(false);
    expect(validateBiosBytes(new Uint8Array(1024)).valid).toBe(false);
    expect(validateBiosBytes(new Uint8Array(GBA_BIOS_SIZE)).valid).toBe(true);
  });

  it('recognizes ZIP archives and valid GBA ROM headers while rejecting invalid files', () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    expect(isZipBytes(zipBytes)).toBe(true);
    expect(validateRomOrZipBytes(zipBytes, 'game.zip').valid).toBe(true);

    const gbaBytes = makeValidGbaBytes();
    expect(isZipBytes(gbaBytes)).toBe(false);
    expect(validateRomOrZipBytes(gbaBytes, 'game.gba').valid).toBe(true);

    // Too small
    expect(validateRomOrZipBytes(new Uint8Array(64), 'tiny.gba').valid).toBe(false);

    // Wrong fixed header byte at 0xB2
    const bogus = new Uint8Array(512);
    bogus[GBA_HEADER_FIXED_VALUE_OFFSET] = 0x00;
    expect(validateRomOrZipBytes(bogus, 'notes.txt').valid).toBe(false);
  });

  it('sanitizes NUL-padded titles/codes and computes deterministic ROM IDs', () => {
    expect(sanitizeRomTitle('POKEMON EMER\0\0', 'emerald.gba')).toBe('POKEMON EMER');
    expect(sanitizeRomTitle('\0\0\0', 'My Homebrew.zip')).toBe('My Homebrew');
    expect(sanitizeGameCode('BPEE\0')).toBe('BPEE');
    expect(sanitizeGameCode('\0\0')).toBe('----');

    const romA = makeValidGbaBytes(1024);
    const romB = makeValidGbaBytes(1024);
    romB[300] = 0x77;

    const idA1 = computeRomId('BPEE', romA);
    const idA2 = computeRomId('BPEE', romA);
    const idB = computeRomId('BPEE', romB);

    expect(idA1).toBe(idA2);
    expect(idA1).not.toBe(idB);
    expect(buildSaveFileName('Golden Sun: TLA', 'AGFE')).toBe('Golden_Sun_TLA.sav');
  });
});
