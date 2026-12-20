// ROM, ZIP, and BIOS validation utilities (pure TypeScript, testable without WASM).

export const GBA_BIOS_SIZE = 16 * 1024; // 16,384 bytes
export const GBA_HEADER_MIN_SIZE = 0xc0; // 192 bytes
export const GBA_HEADER_LOGO_OFFSET = 0x04;
export const GBA_HEADER_LOGO_LENGTH = 156;
export const GBA_HEADER_FIXED_VALUE_OFFSET = 0xb2;
export const GBA_HEADER_FIXED_VALUE = 0x96;
export const GBA_HEADER_CHECKSUM_OFFSET = 0xbd;
export const MAX_ROM_SIZE_BYTES = 32 * 1024 * 1024; // 32 MiB max GBA cartridge
export const MAX_UPLOAD_SIZE_BYTES = 64 * 1024 * 1024; // Allow compressed zips up to 64 MiB

// Official compressed Nintendo logo bitmap present at ROM offset 0x04..0x9F in retail GBA cartridges.
export const GBA_NINTENDO_LOGO: ReadonlyArray<number> = [
  0x24, 0xff, 0xae, 0x51, 0x69, 0x9a, 0xa2, 0x21, 0x3d, 0x84, 0x82, 0x0a, 0x84, 0xe4, 0x09, 0xad,
  0x11, 0x24, 0x8b, 0x98, 0xc0, 0x81, 0x7f, 0x21, 0xa3, 0x52, 0xbe, 0x19, 0x93, 0x09, 0xce, 0x20,
  0x10, 0x46, 0x4a, 0x4a, 0xf8, 0x27, 0x31, 0xec, 0x58, 0xc7, 0xe8, 0x33, 0x82, 0xe3, 0xce, 0xbf,
  0x85, 0xf4, 0xdf, 0x94, 0xce, 0x4b, 0x09, 0xc1, 0x94, 0x56, 0x8a, 0xc0, 0x13, 0x72, 0xa7, 0xfc,
  0x9f, 0x84, 0x4d, 0x73, 0xa3, 0xca, 0x9a, 0x61, 0x58, 0x97, 0xa3, 0x27, 0xfc, 0x03, 0x98, 0x76,
  0x23, 0x1d, 0xc7, 0x61, 0x03, 0x04, 0xae, 0x56, 0xbf, 0x38, 0x84, 0x00, 0x40, 0xa7, 0x0e, 0xfd,
  0xff, 0x52, 0xfe, 0x03, 0x6f, 0x95, 0x30, 0xf1, 0x97, 0xfb, 0xc0, 0x85, 0x60, 0xd6, 0x80, 0x25,
  0xa9, 0x63, 0xbe, 0x03, 0x01, 0x4e, 0x38, 0xe2, 0xf9, 0xa2, 0x34, 0xff, 0xbb, 0x3e, 0x03, 0x44,
  0x78, 0x00, 0x90, 0xcb, 0x88, 0x11, 0x3a, 0x94, 0x65, 0xc0, 0x7c, 0x63, 0x87, 0xf0, 0x3c, 0xaf,
  0xd6, 0x25, 0xe4, 0x8b, 0x38, 0x0a, 0xac, 0x72, 0x21, 0xd4, 0xf8, 0x07,
];

// Official Nintendo GBA BIOS SHA-256 (informational badge only; open-source BIOSes are allowed)
export const OFFICIAL_BIOS_SHA256 =
  'fd2547724b505f487e6dcb29ec2ecff3af35a841a77ab2e85fd87350abd36570';

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

export function isZipBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

/**
 * Computes the GBA cartridge header complement checksum over bytes 0xA0..0xBC.
 */
export function calculateGbaHeaderChecksum(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0xa0; i <= 0xbc; i++) {
    sum = (sum - bytes[i]) & 0xff;
  }
  return (sum - 0x19) & 0xff;
}

export function hasValidGbaHeaderChecksum(bytes: Uint8Array): boolean {
  if (bytes.length < GBA_HEADER_MIN_SIZE) return false;
  return calculateGbaHeaderChecksum(bytes) === bytes[GBA_HEADER_CHECKSUM_OFFSET];
}

export function hasGbaNintendoLogo(bytes: Uint8Array): boolean {
  if (bytes.length < GBA_HEADER_LOGO_OFFSET + GBA_HEADER_LOGO_LENGTH) return false;
  for (let i = 0; i < GBA_HEADER_LOGO_LENGTH; i++) {
    if (bytes[GBA_HEADER_LOGO_OFFSET + i] !== GBA_NINTENDO_LOGO[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Sniffs raw bytes to detect a GBA ROM even when an iOS document provider
 * (such as Google Drive or SMB) strips or alters the `.gba` file extension
 * or reports a blank/generic MIME type.
 */
export function isGbaRomMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.length < GBA_HEADER_MIN_SIZE || bytes.length > MAX_ROM_SIZE_BYTES) {
    return false;
  }
  if (bytes[GBA_HEADER_FIXED_VALUE_OFFSET] !== GBA_HEADER_FIXED_VALUE) {
    return false;
  }
  return hasGbaNintendoLogo(bytes) || hasValidGbaHeaderChecksum(bytes);
}

export type SniffedUnsupportedFormat = '7z' | 'rar' | 'gzip' | 'html' | null;

/**
 * Detects common non-GBA container formats or cloud-provider HTML error pages
 * so we can surface clear, actionable diagnostics instead of vague errors.
 */
export function sniffUnsupportedFormat(bytes: Uint8Array): SniffedUnsupportedFormat {
  if (bytes.length >= 6) {
    // 7-Zip: 37 7A BC AF 27 1C
    if (
      bytes[0] === 0x37 &&
      bytes[1] === 0x7a &&
      bytes[2] === 0xbc &&
      bytes[3] === 0xaf &&
      bytes[4] === 0x27 &&
      bytes[5] === 0x1c
    ) {
      return '7z';
    }
    // RAR4 / RAR5: 52 61 72 21 1A 07
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x61 &&
      bytes[2] === 0x72 &&
      bytes[3] === 0x21 &&
      bytes[4] === 0x1a &&
      bytes[5] === 0x07
    ) {
      return 'rar';
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return 'gzip';
  }
  if (bytes.length >= 14) {
    const head = new TextDecoder('utf-8', { fatal: false })
      .decode(bytes.subarray(0, Math.min(bytes.length, 256)))
      .trimStart()
      .toLowerCase();
    if (head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<?xml')) {
      return 'html';
    }
  }
  return null;
}

export function validateBiosBytes(bytes: Uint8Array): ValidationResult {
  if (bytes.length === 0) {
    return { valid: false, error: 'Selected BIOS file is empty.' };
  }
  if (bytes.length !== GBA_BIOS_SIZE) {
    return {
      valid: false,
      error: `Invalid BIOS size (${bytes.length.toLocaleString()} bytes). A GBA BIOS must be exactly 16,384 bytes (16 KB).`,
    };
  }
  return { valid: true };
}

export function validateRomOrZipBytes(bytes: Uint8Array, fileName = ''): ValidationResult {
  if (bytes.length === 0) {
    return { valid: false, error: 'Selected file is empty.' };
  }
  if (bytes.length > MAX_UPLOAD_SIZE_BYTES) {
    return {
      valid: false,
      error: `File is too large (${Math.round(bytes.length / (1024 * 1024))} MB). Maximum supported size is 64 MB.`,
    };
  }

  if (isZipBytes(bytes)) {
    return { valid: true };
  }

  if (bytes.length < GBA_HEADER_MIN_SIZE) {
    return {
      valid: false,
      error: `"${fileName || 'File'}" is too small to be a GBA ROM (needs at least 192 bytes).`,
    };
  }

  if (bytes.length > MAX_ROM_SIZE_BYTES) {
    return {
      valid: false,
      error: `ROM exceeds maximum GBA cartridge size of 32 MB.`,
    };
  }

  if (bytes[GBA_HEADER_FIXED_VALUE_OFFSET] !== GBA_HEADER_FIXED_VALUE) {
    return {
      valid: false,
      error: `"${fileName || 'File'}" does not look like a valid GBA ROM (.gba) or ZIP archive.`,
    };
  }

  return { valid: true };
}

export function sanitizeRomTitle(rawTitle: string, fileName: string): string {
  const cleaned = rawTitle.replace(/\0/g, '').trim();
  if (cleaned.length > 0) {
    return cleaned;
  }
  const stem = fileName.replace(/\.(gba|zip)$/i, '').trim();
  return stem || 'Untitled GBA ROM';
}

export function sanitizeGameCode(rawCode: string): string {
  const cleaned = rawCode.replace(/\0/g, '').trim();
  return cleaned || '----';
}

/**
 * Computes a fast deterministic 64-bit hex fingerprint (FNV-1a x2) for ROM IDs
 * without requiring WebCrypto in insecure local dev contexts.
 */
export function computeRomId(gameCode: string, bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const step = Math.max(1, Math.floor(bytes.length / 8192));
  for (let i = 0; i < bytes.length; i += step) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  h1 ^= bytes.length >>> 0;
  h1 = Math.imul(h1, 0x01000193) >>> 0;
  const code = sanitizeGameCode(gameCode).replace(/[^A-Za-z0-9_-]/g, '_');
  return `${code}-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return null;
  }
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function buildSaveFileName(title: string, gameCode: string): string {
  const safeTitle = title
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  const safeCode = gameCode.replace(/[^A-Za-z0-9_-]+/g, '');
  const base = safeTitle || safeCode || 'rustboyadvance';
  return `${base}.sav`;
}
