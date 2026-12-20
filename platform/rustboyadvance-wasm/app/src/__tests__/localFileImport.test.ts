import { describe, expect, it } from 'vitest';
import indexHtml from '../../index.html?raw';
import { matchSaveToLibraryRoms } from '../libraryImportHelpers';
import { processLocalFilesBatch } from '../localFileImport';
import { encodeRgb24ToPng } from '../pngEncoder';
import { GBA_HEADER_FIXED_VALUE, GBA_HEADER_FIXED_VALUE_OFFSET } from '../romUtils';
import { buildSaveBundleZip } from '../saveBundle';
import { MemoryStorage } from '../storage';
import { buildZipArchive } from '../zipBuilder';

function makeValidGbaRom(seed: number, size = 1024): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytes[i] = (i * 19 + seed) & 0xff;
  }
  bytes[GBA_HEADER_FIXED_VALUE_OFFSET] = GBA_HEADER_FIXED_VALUE;
  return bytes;
}

describe('Native iOS Files picker attributes (no accept grey-out trap) & multi-file import', () => {
  it('ensures every <input type="file"> in index.html omits accept and enables multiple for Add ROM and batch Save Import', () => {
    const html = indexHtml;
    const fileInputTags = html.match(/<input\b[^>]*type=["']file["'][^>]*>/gi) ?? [];

    expect(fileInputTags.length).toBeGreaterThanOrEqual(5);

    for (const tag of fileInputTags) {
      // iOS Safari / Files document providers (Google Drive, iCloud Drive) grey out custom
      // extensions like .gba and .sav when accept= is present. All file inputs MUST omit accept.
      expect(tag).not.toMatch(/\baccept\s*=/i);
    }

    const romInputTag = fileInputTags.find((t: string) => /id=["']rom-file-input["']/i.test(t));
    expect(romInputTag).toBeDefined();
    expect(romInputTag).toMatch(/\bmultiple\b/i);

    const batchSavInputTag = fileInputTags.find((t: string) =>
      /id=["']library-batch-import-sav-input["']/i.test(t),
    );
    expect(batchSavInputTag).toBeDefined();
    expect(batchSavInputTag).toMatch(/\bmultiple\b/i);

    // Drag-and-drop container and iOS Files provider hints (iCloud, Google Drive, SMB/TrueNAS)
    expect(html).toContain('id="rom-library-card" class="card drop-target"');
    expect(html).toContain('iCloud Drive');
    expect(html).toContain('Google Drive');
    expect(html).toContain('SMB');
    expect(html).toContain('TrueNAS');
  });

  it('handles mixed multi-file selection / drag-and-drop (.gba + .sav + .zip) importing ROMs first and matching saves', async () => {
    const storage = new MemoryStorage();
    const emeraldRom = makeValidGbaRom(11, 2048);
    const metroidRom = makeValidGbaRom(22, 2048);
    const metroidZip = await buildZipArchive([{ name: 'Metroid Fusion (USA).gba', data: metroidRom }]);

    const rgb = new Uint8Array(240 * 160 * 3).fill(0x33);
    const png = await encodeRgb24ToPng(rgb, 240, 160);
    const emeraldSaveBundle = await buildSaveBundleZip({
      romId: 'BPEE-bundle',
      romTitle: 'POKEMON EMER',
      gameCode: 'BPEE',
      saveBytes: new Uint8Array(128 * 1024).fill(0xaa),
      screenshotPng: png,
    });

    const metroidSav = new Uint8Array(32 * 1024).fill(0x55);

    // Pass saves BEFORE ROMs to prove batch processor orders ROMs first
    const result = await processLocalFilesBatch({
      storage,
      mode: 'rom-or-save',
      files: [
        { name: 'Metroid Fusion (USA).sav', bytes: metroidSav },
        { name: 'POKEMON_EMER_save.zip', bytes: emeraldSaveBundle },
        { name: 'Pokemon Emerald (USA).gba', bytes: emeraldRom },
        { name: 'Metroid Fusion (USA).zip', bytes: metroidZip },
      ],
      extractRom: (raw) => (raw[0] === 0x50 && raw[1] === 0x4b ? metroidRom : raw),
      parseRomHeader: (rom) =>
        rom[0] === emeraldRom[0]
          ? { gameTitle: 'POKEMON EMER', gameCode: 'BPEE' }
          : { gameTitle: 'METROID4USA', gameCode: 'AMTE' },
    });

    expect(result.errors).toHaveLength(0);
    expect(result.romOutcomes.map((o) => `${o.status}:${o.title}`)).toEqual([
      'imported:POKEMON EMER',
      'imported:METROID4USA',
    ]);
    expect(result.stagedSaves).toHaveLength(2);

    // Both saves auto-match the freshly imported ROMs
    const library = await storage.listRoms();
    expect(library).toHaveLength(2);

    const metroidMatch = matchSaveToLibraryRoms(
      { fileName: result.stagedSaves[1].parsed.saveFileName },
      library,
    );
    expect(metroidMatch.status).toBe('matched');
    expect(metroidMatch.candidates[0].rom.gameCode).toBe('AMTE');

    const emeraldStaged = result.stagedSaves.find((s) => s.fileName === 'POKEMON_EMER_save.zip')!;
    expect(emeraldStaged.parsed.screenshotPng).toEqual(png);
    const emeraldMatch = matchSaveToLibraryRoms(
      { fileName: emeraldStaged.parsed.saveFileName, bundleMeta: emeraldStaged.parsed.meta },
      library,
    );
    expect(emeraldMatch.status).toBe('matched');
    expect(emeraldMatch.candidates[0].rom.gameCode).toBe('BPEE');
  });

  it('reports loud JS errors for unsupported, empty, or wrong-mode files instead of silently failing', async () => {
    const storage = new MemoryStorage();
    const romBytes = makeValidGbaRom(5, 1024);

    // 1. rom-or-save mode rejects .txt, .savestate, empty files
    const mixedRes = await processLocalFilesBatch({
      storage,
      mode: 'rom-or-save',
      files: [
        { name: 'notes.txt', bytes: new Uint8Array([65, 66, 67]) },
        { name: 'emerald.savestate', bytes: new Uint8Array(512).fill(1) },
        { name: 'empty.gba', bytes: new Uint8Array(0) },
      ],
      extractRom: (raw) => raw,
      parseRomHeader: () => ({ gameTitle: 'X', gameCode: 'XXXX' }),
    });
    expect(mixedRes.romOutcomes).toHaveLength(0);
    expect(mixedRes.stagedSaves).toHaveLength(0);
    expect(mixedRes.errors).toHaveLength(3);
    expect(mixedRes.errors[0].error).toContain('empty');
    expect(mixedRes.errors.some((e) => e.error.includes('Unsupported file'))).toBe(true);
    expect(mixedRes.errors.some((e) => e.error.includes('Save States'))).toBe(true);

    // 2. save-only batch mode accepts multiple .sav files and rejects .gba ROMs loudly
    const saveOnlyRes = await processLocalFilesBatch({
      storage,
      mode: 'save-only',
      files: [
        { name: 'game1.sav', bytes: new Uint8Array(32 * 1024).fill(0x11) },
        { name: 'game2.sav', bytes: new Uint8Array(64 * 1024).fill(0x22) },
        { name: 'accidental_rom.gba', bytes: romBytes },
      ],
      extractRom: (raw) => raw,
      parseRomHeader: () => ({ gameTitle: 'X', gameCode: 'XXXX' }),
    });
    expect(saveOnlyRes.stagedSaves).toHaveLength(2);
    expect(saveOnlyRes.errors).toHaveLength(1);
    expect(saveOnlyRes.errors[0].error).toContain('GBA ROM');
  });
});
