import { crc32 } from './zipBuilder';

export interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  data: Uint8Array;
}

export interface ReadZipOptions {
  /** Maximum number of entries to accept (default 256). */
  maxEntries?: number;
  /** Maximum total uncompressed bytes across all entries (default 64 MiB). */
  maxTotalUncompressedBytes?: number;
  /** Verify CRC-32 of every extracted entry (default true). */
  verifyCrc?: boolean;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Returns true for macOS Finder archive metadata entries (`__MACOSX/...` or AppleDouble `._*`)
 * that should be ignored when inspecting or extracting `.gba` / `.sav` entries from a ZIP.
 */
export function isMacOsZipJunkEntry(entryName: string): boolean {
  const normalized = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.startsWith('__MACOSX/') || normalized.includes('/__MACOSX/')) {
    return true;
  }
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base.startsWith('._');
}

/**
 * Fast, header-only Central Directory listing (zero decompression).
 * Safe to call on 32 MB+ ROM `.zip` archives without inflating entries in JavaScript.
 */
export function listZipEntryNames(
  bytes: Uint8Array,
  options: { maxEntries?: number; ignoreMacOsJunk?: boolean } = {},
): string[] {
  const maxEntries = options.maxEntries ?? 1024;
  const ignoreMacOsJunk = options.ignoreMacOsJunk ?? true;

  if (bytes.byteLength < 22) {
    throw new Error('Invalid ZIP archive: file is too small.');
  }

  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);

  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive contains too many entries (${entryCount}, limit ${maxEntries}).`);
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: Central Directory exceeds file bounds.');
  }

  const names: string[] = [];
  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > centralOffset + centralSize) {
      throw new Error('Invalid ZIP archive: truncated Central Directory header.');
    }
    if (view.getUint32(cursor, true) !== CENTRAL_HEADER_SIGNATURE) {
      throw new Error('Invalid ZIP archive: corrupt Central Directory signature.');
    }

    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > centralOffset + centralSize) {
      throw new Error('Invalid ZIP archive: Central Directory entry extends past directory end.');
    }

    const name = textDecoder.decode(bytes.subarray(nameStart, nameEnd));
    cursor = nameEnd + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (ignoreMacOsJunk && isMacOsZipJunkEntry(name)) continue;
    names.push(name);
  }

  return names;
}

async function inflateRaw(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser does not support DEFLATE ZIP decompression (DecompressionStream).');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  // Start writing without awaiting immediately so backpressure on large entries cannot deadlock.
  const writePromise = writer.write(copy).then(() => writer.close());

  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel('ZIP entry exceeds maximum allowed uncompressed size');
          throw new Error('ZIP entry exceeds maximum allowed uncompressed size.');
        }
        chunks.push(value);
      }
    }
    await writePromise;
  } catch (err) {
    // Suppress unhandled rejection from writePromise if reader threw first.
    void writePromise.catch(() => {});
    throw err;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function findEocdOffset(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.byteLength - 22 - 65535);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === bytes.byteLength) {
        return pos;
      }
    }
  }
  return -1;
}

/**
 * Pure TypeScript ZIP reader supporting STORE (0) and DEFLATE (8) entries
 * with Central Directory parsing and CRC-32 verification (zero external deps).
 */
export async function readZipEntries(
  bytes: Uint8Array,
  options: ReadZipOptions = {},
): Promise<ZipEntry[]> {
  const maxEntries = options.maxEntries ?? 256;
  const maxTotalBytes = options.maxTotalUncompressedBytes ?? 64 * 1024 * 1024;
  const verifyCrc = options.verifyCrc ?? true;

  if (bytes.byteLength < 22) {
    throw new Error('Invalid ZIP archive: file is too small.');
  }

  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);

  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive contains too many entries (${entryCount}, limit ${maxEntries}).`);
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: Central Directory exceeds file bounds.');
  }

  const entries: ZipEntry[] = [];
  let cursor = centralOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > centralOffset + centralSize) {
      throw new Error('Invalid ZIP archive: truncated Central Directory header.');
    }
    if (view.getUint32(cursor, true) !== CENTRAL_HEADER_SIGNATURE) {
      throw new Error('Invalid ZIP archive: corrupt Central Directory signature.');
    }

    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > centralOffset + centralSize) {
      throw new Error('Invalid ZIP archive: Central Directory entry extends past directory end.');
    }

    const name = textDecoder.decode(bytes.subarray(nameStart, nameEnd));
    cursor = nameEnd + extraLen + commentLen;

    // Skip directory entries
    if (name.endsWith('/')) {
      continue;
    }

    if ((flags & 0x01) !== 0) {
      throw new Error(`ZIP entry "${name}" is encrypted and cannot be extracted.`);
    }

    if (totalUncompressed + uncompressedSize > maxTotalBytes) {
      throw new Error('ZIP archive exceeds maximum allowed uncompressed size.');
    }

    if (localHeaderOffset + 30 > bytes.byteLength) {
      throw new Error(`Invalid ZIP archive: local header for "${name}" is out of bounds.`);
    }
    if (view.getUint32(localHeaderOffset, true) !== LOCAL_HEADER_SIGNATURE) {
      throw new Error(`Invalid ZIP archive: corrupt local header signature for "${name}".`);
    }

    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Invalid ZIP archive: compressed data for "${name}" is truncated.`);
    }

    const compressedPayload = bytes.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (method === METHOD_STORE) {
      data = compressedPayload.slice();
    } else if (method === METHOD_DEFLATE) {
      const remainingBudget = maxTotalBytes - totalUncompressed;
      data = await inflateRaw(compressedPayload, Math.max(uncompressedSize, remainingBudget));
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for "${name}".`);
    }

    if (data.byteLength !== uncompressedSize) {
      throw new Error(
        `ZIP entry "${name}" size mismatch (expected ${uncompressedSize} bytes, got ${data.byteLength}).`,
      );
    }

    if (verifyCrc) {
      const actualCrc = crc32(data);
      if (actualCrc !== expectedCrc) {
        throw new Error(`ZIP entry "${name}" failed CRC-32 integrity check.`);
      }
    }

    totalUncompressed += data.byteLength;
    entries.push({
      name,
      compressionMethod: method,
      compressedSize,
      uncompressedSize,
      crc32: expectedCrc,
      data,
    });
  }

  return entries;
}
