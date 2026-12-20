// Local & native iOS Files picker multi-file import helpers.
// Because iOS Safari/Files UTI filtering greys out custom extensions (.gba, .sav)
// when `accept` is set (including inside iCloud Drive, Google Drive, and SMB/network
// share providers), file inputs intentionally omit `accept`.
// We NEVER reject files based on `file.type` (MIME) — document providers frequently
// report "", "application/octet-stream", "binary/octet-stream", or "text/plain" — and
// we sniff ZIP / GBA ROM magic bytes so stripped or mangled extensions still import cleanly.

import { importRomWithDeduplication, type RomImportOutcome } from './libraryImportHelpers';
import {
  formatBytes,
  isGbaRomMagicBytes,
  isZipBytes,
  sniffUnsupportedFormat,
} from './romUtils';
import { inspectZipContentKind, type ParsedSaveInput, parseSaveFileOrBundle } from './saveBundle';
import type { StorageBackend } from './storage';

export interface LocalFilePayload {
  name: string;
  bytes: Uint8Array;
  /** Optional browser-reported MIME type — NEVER used for rejection, only for diagnostics. */
  mimeType?: string;
}

export interface StagedLocalSave {
  fileName: string;
  rawBytes: Uint8Array;
  parsed: ParsedSaveInput;
}

export interface LocalBatchImportResult {
  romOutcomes: RomImportOutcome[];
  stagedSaves: StagedLocalSave[];
  errors: Array<{ fileName: string; error: string }>;
}

export type LocalImportMode = 'rom-or-save' | 'save-only';

function cleanFileName(fileName: string): string {
  return fileName.trim();
}

function lowerExtension(fileName: string): string {
  const trimmed = cleanFileName(fileName).toLowerCase();
  const dot = trimmed.lastIndexOf('.');
  return dot >= 0 ? trimmed.slice(dot) : '';
}

export function describeUnsupportedLocalFile(
  fileName: string,
  mode: LocalImportMode,
  bytes?: Uint8Array,
): string {
  const displayName = cleanFileName(fileName) || 'Selected file';
  const sizeLabel = bytes ? ` (${formatBytes(bytes.byteLength)})` : '';
  const ext = lowerExtension(displayName);

  if (ext === '.savestate') {
    return `Cannot import "${displayName}"${sizeLabel} here: .savestate files are managed in the in-game Save States menu.`;
  }

  if (bytes) {
    const sniffed = sniffUnsupportedFormat(bytes);
    if (sniffed === '7z') {
      return `Cannot import "${displayName}"${sizeLabel}: 7-Zip (.7z) archives are not supported. Extract the .gba file or re-compress as a standard .zip.`;
    }
    if (sniffed === 'rar') {
      return `Cannot import "${displayName}"${sizeLabel}: RAR (.rar) archives are not supported. Extract the .gba file or re-compress as a standard .zip.`;
    }
    if (sniffed === 'gzip') {
      return `Cannot import "${displayName}"${sizeLabel}: GZIP (.gz) files are not supported. Decompress the .gba file or use a standard .zip.`;
    }
    if (sniffed === 'html') {
      return `Cannot import "${displayName}"${sizeLabel}: file contains HTML/XML instead of binary game data. If picked from Google Drive or a cloud provider on iOS, download the file locally in the Files app first and try again.`;
    }
  }

  if (mode === 'save-only') {
    if (ext === '.gba' || (bytes && isGbaRomMagicBytes(bytes))) {
      return `"${displayName}"${sizeLabel} is a GBA ROM, not a battery save. Use "+ Add ROM" to add games.`;
    }
    return `Cannot import "${displayName}"${sizeLabel} as a save: expected a .sav battery save or a save bundle .zip archive.`;
  }

  return `Cannot import "${displayName}"${sizeLabel}: not a valid GBA ROM (.gba), .zip archive, or .sav battery save.`;
}

/**
 * Processes a multi-file selection (from native iOS Files picker / iCloud Drive /
 * Google Drive / SMB network shares, desktop file picker, or drag-and-drop).
 *
 * - Never trusts `file.type` (MIME).
 * - Handles uppercase extensions, trailing whitespace, and stripped/mangled extensions via
 *   ZIP and GBA ROM header magic-byte sniffing.
 * - Imports ROMs (`.gba` / ROM `.zip` / magic-sniffed GBA ROMs) FIRST with SHA-256 / ID
 *   deduplication so any `.sav` selected alongside a ROM in the same batch matches immediately.
 * - Stages `.sav` and save-bundle `.zip` files for target matching & overwrite confirmation.
 * - Reports clear, specific diagnostic errors (filename, size, actionable reason) for 0-byte
 *   cloud placeholders, `.7z`/`.rar`/`.gz`, HTML stubs, `.savestate`, or invalid files.
 */
export async function processLocalFilesBatch(params: {
  storage: StorageBackend;
  files: ReadonlyArray<LocalFilePayload>;
  mode?: LocalImportMode;
  extractRom: (rawBytes: Uint8Array) => Uint8Array;
  parseRomHeader: (romBytes: Uint8Array) => { gameTitle: string; gameCode: string };
  now?: number;
}): Promise<LocalBatchImportResult> {
  const { storage, files, extractRom, parseRomHeader } = params;
  const mode: LocalImportMode = params.mode ?? 'rom-or-save';

  const romOutcomes: RomImportOutcome[] = [];
  const stagedSaves: StagedLocalSave[] = [];
  const errors: Array<{ fileName: string; error: string }> = [];

  // Order ROMs/ZIPs (including extensionless magic-sniffed GBA ROMs) before .sav files
  // so mixed selections import games first.
  const ordered = [...files].sort((a, b) => {
    const rank = (f: LocalFilePayload) => {
      const ext = lowerExtension(f.name);
      if (ext === '.gba' || isGbaRomMagicBytes(f.bytes)) return 0;
      if (ext === '.zip' || isZipBytes(f.bytes)) return 1;
      if (ext === '.sav') return 2;
      return 3;
    };
    return rank(a) - rank(b);
  });

  for (const file of ordered) {
    const fileName = cleanFileName(file.name) || 'Selected file';

    if (file.bytes.byteLength === 0) {
      errors.push({
        fileName,
        error: `Cannot import "${fileName}": file is empty (0 bytes). If picked from Google Drive or iCloud Drive on iOS, open the Files app and tap the file to download it locally first, then try again.`,
      });
      continue;
    }

    const ext = lowerExtension(fileName);
    const zip = isZipBytes(file.bytes);
    const gbaMagic = !zip && isGbaRomMagicBytes(file.bytes);

    if (ext === '.savestate') {
      errors.push({
        fileName,
        error: describeUnsupportedLocalFile(fileName, mode, file.bytes),
      });
      continue;
    }

    // Catch non-ZIP containers (.7z, .rar, .gz) or cloud HTML login/error stubs early,
    // even if the file happens to have a `.gba` or `.sav` extension.
    if (!zip && !gbaMagic && sniffUnsupportedFormat(file.bytes) !== null) {
      errors.push({
        fileName,
        error: describeUnsupportedLocalFile(fileName, mode, file.bytes),
      });
      continue;
    }

    if (mode === 'save-only') {
      if (ext === '.gba' || gbaMagic) {
        errors.push({
          fileName,
          error: describeUnsupportedLocalFile(fileName, 'save-only', file.bytes),
        });
        continue;
      }
      if (ext !== '.sav' && !zip) {
        errors.push({
          fileName,
          error: describeUnsupportedLocalFile(fileName, 'save-only', file.bytes),
        });
        continue;
      }
      try {
        const parsed = await parseSaveFileOrBundle(fileName, file.bytes);
        stagedSaves.push({ fileName, rawBytes: file.bytes, parsed });
      } catch (err) {
        errors.push({
          fileName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    // `rom-or-save` mode (Library "+ Add ROM" & drag-and-drop)

    // 1. Check ZIP magic bytes FIRST (works even if extension is .ZIP or stripped/mangled)
    if (zip) {
      const zipKind = await inspectZipContentKind(file.bytes);
      if (zipKind === 'save-bundle') {
        try {
          const parsed = await parseSaveFileOrBundle(fileName, file.bytes);
          stagedSaves.push({ fileName, rawBytes: file.bytes, parsed });
        } catch (err) {
          errors.push({
            fileName,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }
      if (zipKind === 'unknown') {
        errors.push({
          fileName,
          error: `Cannot import "${fileName}" (${formatBytes(file.bytes.byteLength)}): ZIP archive does not contain a .gba ROM or .sav save file.`,
        });
        continue;
      }
      // `zipKind === 'rom'` -> fall through to ROM extraction & deduplication
    } else if (ext === '.sav' && !gbaMagic) {
      // 2. Plain battery save file
      try {
        const parsed = await parseSaveFileOrBundle(fileName, file.bytes);
        stagedSaves.push({ fileName, rawBytes: file.bytes, parsed });
      } catch (err) {
        errors.push({
          fileName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    } else if (!gbaMagic && ext !== '.gba') {
      // 3. Not ZIP, not .sav, not .gba, and failed GBA header magic sniff -> specific diagnostic error
      errors.push({
        fileName,
        error: describeUnsupportedLocalFile(fileName, 'rom-or-save', file.bytes),
      });
      continue;
    }

    const outcome = await importRomWithDeduplication({
      storage,
      fileName,
      rawBytes: file.bytes,
      extractRom,
      parseRomHeader,
      now: params.now,
    });
    if (outcome.status === 'error') {
      errors.push({
        fileName,
        error: outcome.error ?? `Could not import "${fileName}".`,
      });
    } else {
      romOutcomes.push(outcome);
    }
  }

  return { romOutcomes, stagedSaves, errors };
}
