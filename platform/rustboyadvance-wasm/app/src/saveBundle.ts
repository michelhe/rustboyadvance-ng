import { buildSaveFileName, isZipBytes } from './romUtils';
import { buildZipArchive, type ZipEntryInput } from './zipBuilder';
import { isMacOsZipJunkEntry, listZipEntryNames, readZipEntries } from './zipReader';

export const SAVE_BUNDLE_FORMAT_VERSION = 1;
export const SAVE_META_FILE_NAME = 'save-meta.json';
export const SAVE_SCREENSHOT_FILE_NAME = 'screenshot.png';

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_SAVE_BUNDLE_BYTES = 16 * 1024 * 1024; // 16 MiB generous ceiling for .sav + screenshot

export interface SaveBundleMetadataJson {
  formatVersion: number;
  app: string;
  romId?: string;
  romTitle?: string;
  gameCode?: string;
  romSha256?: string | null;
  saveFileName: string;
  saveSizeBytes: number;
  saveUpdatedAt: number | null;
  exportedAt: string;
  screenshot: {
    fileName: string;
    width: number;
    height: number;
    updatedAt: number | null;
  } | null;
}

export interface BuildSaveBundleParams {
  romId: string;
  romTitle: string;
  gameCode: string;
  romSha256?: string | null;
  saveBytes: Uint8Array;
  saveUpdatedAt?: number | null;
  screenshotPng?: Uint8Array | null;
  screenshotWidth?: number | null;
  screenshotHeight?: number | null;
  screenshotUpdatedAt?: number | null;
  now?: Date;
}

export interface ParsedSaveInput {
  kind: 'raw-sav' | 'zip-bundle';
  saveFileName: string;
  saveBytes: Uint8Array;
  meta: SaveBundleMetadataJson | null;
  screenshotPng: Uint8Array | null;
  screenshotWidth: number | null;
  screenshotHeight: number | null;
  screenshotUpdatedAt: number | null;
}

export function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  // Chunk 1 must be IHDR (length 13 at offset 8..11, type 'IHDR' at offset 12..15)
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0 || width > 4096 || height > 4096) {
    return null;
  }
  return { width, height };
}

export function buildSaveBundleFileName(title: string, gameCode: string): string {
  const savName = buildSaveFileName(title, gameCode);
  return `${savName.replace(/\.sav$/i, '')}_save.zip`;
}

/**
 * Builds a portable save bundle `.zip` containing:
 * - `<name>.sav` (exact, unmodified binary cartridge save)
 * - `save-meta.json` (ROM & timestamp metadata)
 * - `screenshot.png` (optional 240x160 save thumbnail)
 */
export async function buildSaveBundleZip(params: BuildSaveBundleParams): Promise<Uint8Array> {
  const now = params.now ?? new Date();
  const saveFileName = buildSaveFileName(params.romTitle, params.gameCode);
  const hasScreenshot = Boolean(params.screenshotPng && params.screenshotPng.byteLength > 0);
  const dims = hasScreenshot && params.screenshotPng ? readPngDimensions(params.screenshotPng) : null;
  const screenshotWidth = params.screenshotWidth ?? dims?.width ?? 240;
  const screenshotHeight = params.screenshotHeight ?? dims?.height ?? 160;

  const meta: SaveBundleMetadataJson = {
    formatVersion: SAVE_BUNDLE_FORMAT_VERSION,
    app: 'rustboyadvance-pwa',
    romId: params.romId,
    romTitle: params.romTitle,
    gameCode: params.gameCode,
    romSha256: params.romSha256 ?? null,
    saveFileName,
    saveSizeBytes: params.saveBytes.byteLength,
    saveUpdatedAt: params.saveUpdatedAt ?? null,
    exportedAt: now.toISOString(),
    screenshot: hasScreenshot
      ? {
          fileName: SAVE_SCREENSHOT_FILE_NAME,
          width: screenshotWidth,
          height: screenshotHeight,
          updatedAt: params.screenshotUpdatedAt ?? params.saveUpdatedAt ?? null,
        }
      : null,
  };

  const entries: ZipEntryInput[] = [
    {
      name: saveFileName,
      data: params.saveBytes,
      compress: true,
    },
    {
      name: SAVE_META_FILE_NAME,
      data: JSON.stringify(meta, null, 2),
      compress: true,
    },
  ];

  if (hasScreenshot && params.screenshotPng) {
    entries.push({
      name: SAVE_SCREENSHOT_FILE_NAME,
      data: params.screenshotPng,
      compress: false, // PNG is already zlib-compressed
    });
  }

  return buildZipArchive(entries, now);
}

function baseName(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function parseMetaJsonSafe(bytes: Uint8Array): SaveBundleMetadataJson | null {
  try {
    const raw = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    const formatVersion = typeof raw.formatVersion === 'number' ? raw.formatVersion : 1;
    const saveFileName = typeof raw.saveFileName === 'string' ? raw.saveFileName : '';
    const saveSizeBytes = typeof raw.saveSizeBytes === 'number' ? raw.saveSizeBytes : 0;
    const exportedAt = typeof raw.exportedAt === 'string' ? raw.exportedAt : '';
    const rawShot =
      raw.screenshot && typeof raw.screenshot === 'object'
        ? (raw.screenshot as Record<string, unknown>)
        : null;
    return {
      formatVersion,
      app: typeof raw.app === 'string' ? raw.app : 'unknown',
      romId: typeof raw.romId === 'string' ? raw.romId : undefined,
      romTitle: typeof raw.romTitle === 'string' ? raw.romTitle : undefined,
      gameCode: typeof raw.gameCode === 'string' ? raw.gameCode : undefined,
      romSha256: typeof raw.romSha256 === 'string' ? raw.romSha256 : null,
      saveFileName,
      saveSizeBytes,
      saveUpdatedAt: typeof raw.saveUpdatedAt === 'number' ? raw.saveUpdatedAt : null,
      exportedAt,
      screenshot: rawShot
        ? {
            fileName:
              typeof rawShot.fileName === 'string' ? rawShot.fileName : SAVE_SCREENSHOT_FILE_NAME,
            width: typeof rawShot.width === 'number' ? rawShot.width : 240,
            height: typeof rawShot.height === 'number' ? rawShot.height : 160,
            updatedAt: typeof rawShot.updatedAt === 'number' ? rawShot.updatedAt : null,
          }
        : null,
    };
  } catch {
    return null;
  }
}

/**
 * Inspects a ZIP byte buffer via its Central Directory (zero decompression, ignoring
 * macOS `__MACOSX/` and `._*` junk entries) to determine whether it contains a `.gba` ROM
 * or a `.sav` save bundle.
 */
export async function inspectZipContentKind(
  bytes: Uint8Array,
): Promise<'rom' | 'save-bundle' | 'unknown'> {
  if (!isZipBytes(bytes)) return 'unknown';
  try {
    const names = listZipEntryNames(bytes, { maxEntries: 512, ignoreMacOsJunk: true });
    const hasGba = names.some((name) => /\.gba$/i.test(baseName(name).trim()));
    const hasSav = names.some((name) => /\.sav$/i.test(baseName(name).trim()));
    if (hasGba && !hasSav) return 'rom';
    if (hasSav && !hasGba) return 'save-bundle';
    if (hasGba) return 'rom';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Parses either a raw `.sav` file (returning exact untouched bytes) or a `.zip` save bundle
 * containing `<name>.sav`, optional `save-meta.json`, and optional `screenshot.png`.
 */
export async function parseSaveFileOrBundle(
  fileName: string,
  bytes: Uint8Array,
): Promise<ParsedSaveInput> {
  if (!isZipBytes(bytes)) {
    return {
      kind: 'raw-sav',
      saveFileName: fileName,
      saveBytes: bytes,
      meta: null,
      screenshotPng: null,
      screenshotWidth: null,
      screenshotHeight: null,
      screenshotUpdatedAt: null,
    };
  }

  const allEntries = await readZipEntries(bytes, {
    maxEntries: 64,
    maxTotalUncompressedBytes: MAX_SAVE_BUNDLE_BYTES,
    verifyCrc: true,
  });
  const entries = allEntries.filter((e) => !isMacOsZipJunkEntry(e.name));

  const savEntries = entries.filter((e) => /\.sav$/i.test(baseName(e.name).trim()));
  const gbaEntries = entries.filter((e) => /\.gba$/i.test(baseName(e.name).trim()));

  if (savEntries.length === 0) {
    if (gbaEntries.length > 0) {
      throw new Error(
        `Archive "${fileName}" contains a GBA ROM (${baseName(gbaEntries[0].name)}), not a .sav battery save.`,
      );
    }
    throw new Error(`ZIP archive "${fileName}" does not contain a .sav file.`);
  }

  const metaEntry = entries.find(
    (e) => baseName(e.name).toLowerCase() === SAVE_META_FILE_NAME,
  );
  const meta = metaEntry ? parseMetaJsonSafe(metaEntry.data) : null;

  // Prefer the exact `.sav` referenced by save-meta.json when present
  let chosenSav = savEntries[0];
  if (meta?.saveFileName) {
    const exact = savEntries.find(
      (e) => baseName(e.name).toLowerCase() === baseName(meta.saveFileName).toLowerCase(),
    );
    if (exact) {
      chosenSav = exact;
    }
  } else if (savEntries.length > 1) {
    throw new Error(
      `ZIP archive "${fileName}" contains multiple .sav files (${savEntries.map((e) => baseName(e.name)).join(', ')}). Please import a single .sav or a RustBoyAdvance save bundle.`,
    );
  }

  let screenshotPng: Uint8Array | null = null;
  let screenshotWidth: number | null = null;
  let screenshotHeight: number | null = null;
  let screenshotUpdatedAt: number | null = null;

  const expectedShotName = (meta?.screenshot?.fileName ?? SAVE_SCREENSHOT_FILE_NAME).toLowerCase();
  const shotEntry = entries.find(
    (e) =>
      baseName(e.name).toLowerCase() === expectedShotName ||
      baseName(e.name).toLowerCase() === SAVE_SCREENSHOT_FILE_NAME,
  );
  if (shotEntry) {
    const dims = readPngDimensions(shotEntry.data);
    if (dims) {
      screenshotPng = shotEntry.data;
      screenshotWidth = dims.width;
      screenshotHeight = dims.height;
      screenshotUpdatedAt = meta?.screenshot?.updatedAt ?? meta?.saveUpdatedAt ?? null;
    }
  }

  return {
    kind: 'zip-bundle',
    saveFileName: baseName(chosenSav.name),
    saveBytes: chosenSav.data,
    meta,
    screenshotPng,
    screenshotWidth,
    screenshotHeight,
    screenshotUpdatedAt,
  };
}
