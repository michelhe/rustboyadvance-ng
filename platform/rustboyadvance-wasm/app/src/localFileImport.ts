// Local & native iOS Files picker multi-file import helpers.
// Because iOS Safari/Files UTI filtering greys out custom extensions (.gba, .sav)
// when `accept` is set (including inside iCloud Drive, Google Drive, and SMB/network
// share providers), file inputs intentionally omit `accept` and rely on strict JS validation here.

import { importRomWithDeduplication, type RomImportOutcome } from './libraryImportHelpers';
import { isZipBytes } from './romUtils';
import { inspectZipContentKind, type ParsedSaveInput, parseSaveFileOrBundle } from './saveBundle';
import type { StorageBackend } from './storage';

export interface LocalFilePayload {
  name: string;
  bytes: Uint8Array;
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

function lowerExtension(fileName: string): string {
  const trimmed = fileName.trim().toLowerCase();
  const dot = trimmed.lastIndexOf('.');
  return dot >= 0 ? trimmed.slice(dot) : '';
}

export function describeUnsupportedLocalFile(
  fileName: string,
  mode: LocalImportMode,
): string {
  const ext = lowerExtension(fileName);
  if (ext === '.savestate') {
    return `Cannot import "${fileName}" here: .savestate files are managed in the in-game Save States menu.`;
  }
  if (mode === 'save-only') {
    if (ext === '.gba') {
      return `"${fileName}" is a GBA ROM, not a battery save. Use "+ Add ROM" to add games.`;
    }
    return `Unsupported save file "${fileName}". Select a .sav file or a save bundle .zip archive.`;
  }
  return `Unsupported file "${fileName}". Supported files are .gba ROMs, .zip archives, and .sav battery saves.`;
}

/**
 * Processes a multi-file selection (from native iOS Files picker / iCloud Drive /
 * Google Drive / SMB network shares, desktop file picker, or drag-and-drop).
 *
 * - Imports ROMs (`.gba` / ROM `.zip`) FIRST with SHA-256 / ID deduplication so any `.sav`
 *   selected alongside a ROM in the same batch can immediately match it.
 * - Stages `.sav` and save-bundle `.zip` files for target matching & overwrite confirmation.
 * - Reports loud JS errors for empty, corrupt, or unsupported files (`.txt`, `.savestate`, etc.).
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

  // Order ROMs/ZIPs before .sav files so mixed selections import games first.
  const ordered = [...files].sort((a, b) => {
    const rank = (name: string) => {
      const ext = lowerExtension(name);
      if (ext === '.gba') return 0;
      if (ext === '.zip') return 1;
      if (ext === '.sav') return 2;
      return 3;
    };
    return rank(a.name) - rank(b.name);
  });

  for (const file of ordered) {
    if (file.bytes.byteLength === 0) {
      errors.push({
        fileName: file.name,
        error: `Cannot import "${file.name}": file is empty (0 bytes).`,
      });
      continue;
    }

    const ext = lowerExtension(file.name);
    const zip = isZipBytes(file.bytes);

    if (ext === '.savestate') {
      errors.push({
        fileName: file.name,
        error: describeUnsupportedLocalFile(file.name, mode),
      });
      continue;
    }

    if (mode === 'save-only') {
      if (ext === '.gba') {
        errors.push({
          fileName: file.name,
          error: describeUnsupportedLocalFile(file.name, 'save-only'),
        });
        continue;
      }
      if (ext !== '.sav' && !zip) {
        errors.push({
          fileName: file.name,
          error: describeUnsupportedLocalFile(file.name, 'save-only'),
        });
        continue;
      }
      try {
        const parsed = await parseSaveFileOrBundle(file.name, file.bytes);
        stagedSaves.push({ fileName: file.name, rawBytes: file.bytes, parsed });
      } catch (err) {
        errors.push({
          fileName: file.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    // `rom-or-save` mode (Library "+ Add ROM" & drag-and-drop)
    if (ext === '.sav') {
      try {
        const parsed = await parseSaveFileOrBundle(file.name, file.bytes);
        stagedSaves.push({ fileName: file.name, rawBytes: file.bytes, parsed });
      } catch (err) {
        errors.push({
          fileName: file.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    if (zip) {
      const zipKind = await inspectZipContentKind(file.bytes);
      if (zipKind === 'save-bundle') {
        try {
          const parsed = await parseSaveFileOrBundle(file.name, file.bytes);
          stagedSaves.push({ fileName: file.name, rawBytes: file.bytes, parsed });
        } catch (err) {
          errors.push({
            fileName: file.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }
      // Fall through to ROM zip extraction & validation
    } else if (ext !== '.gba') {
      // Allow extensionless files that carry a valid GBA header fixed byte, otherwise fail loudly
      if (file.bytes.byteLength < 0xc0 || file.bytes[0xb2] !== 0x96) {
        errors.push({
          fileName: file.name,
          error: describeUnsupportedLocalFile(file.name, 'rom-or-save'),
        });
        continue;
      }
    }

    const outcome = await importRomWithDeduplication({
      storage,
      fileName: file.name,
      rawBytes: file.bytes,
      extractRom,
      parseRomHeader,
      now: params.now,
    });
    if (outcome.status === 'error') {
      errors.push({
        fileName: file.name,
        error: outcome.error ?? `Could not import "${file.name}".`,
      });
    } else {
      romOutcomes.push(outcome);
    }
  }

  return { romOutcomes, stagedSaves, errors };
}
