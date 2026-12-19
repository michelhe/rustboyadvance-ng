// ROM, ZIP, and BIOS validation utilities (pure TypeScript, testable without WASM).

export const GBA_BIOS_SIZE = 16 * 1024; // 16,384 bytes
export const GBA_HEADER_MIN_SIZE = 0xc0; // 192 bytes
export const GBA_HEADER_FIXED_VALUE_OFFSET = 0xb2;
export const GBA_HEADER_FIXED_VALUE = 0x96;
export const MAX_ROM_SIZE_BYTES = 32 * 1024 * 1024; // 32 MiB max GBA cartridge
export const MAX_UPLOAD_SIZE_BYTES = 64 * 1024 * 1024; // Allow compressed zips up to 64 MiB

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
