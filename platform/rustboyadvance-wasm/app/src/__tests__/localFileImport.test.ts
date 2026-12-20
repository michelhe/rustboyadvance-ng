import { describe, expect, it } from 'vitest';
import indexHtml from '../../index.html?raw';
import { matchSaveToLibraryRoms } from '../libraryImportHelpers';
import { processLocalFilesBatch } from '../localFileImport';
import { encodeRgb24ToPng } from '../pngEncoder';
import {
  calculateGbaHeaderChecksum,
  GBA_HEADER_CHECKSUM_OFFSET,
  GBA_HEADER_FIXED_VALUE,
  GBA_HEADER_FIXED_VALUE_OFFSET,
  GBA_HEADER_LOGO_OFFSET,
  GBA_NINTENDO_LOGO,
  isGbaRomMagicBytes,
} from '../romUtils';
import { buildSaveBundleZip, inspectZipContentKind, parseSaveFileOrBundle } from '../saveBundle';
import { MemoryStorage } from '../storage';
import { buildZipArchive } from '../zipBuilder';
import { isMacOsZipJunkEntry, listZipEntryNames } from '../zipReader';

function makeValidGbaRom(
  seed: number,
  size = 1024,
  options: { withLogo?: boolean; withChecksum?: boolean } = {},
): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytes[i] = (i * 19 + seed) & 0xff;
  }
  if (options.withLogo !== false) {
    bytes.set(GBA_NINTENDO_LOGO, GBA_HEADER_LOGO_OFFSET);
  }
  bytes[GBA_HEADER_FIXED_VALUE_OFFSET] = GBA_HEADER_FIXED_VALUE;
  if (options.withChecksum !== false) {
    bytes[GBA_HEADER_CHECKSUM_OFFSET] = calculateGbaHeaderChecksum(bytes);
  }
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
    expect(mixedRes.errors[0].error).toContain('empty (0 bytes)');
    expect(mixedRes.errors[0].error).toContain('Files app');
    expect(mixedRes.errors.some((e) => e.error.includes('notes.txt') && e.error.includes('3 B'))).toBe(true);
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

  it('imports GBA ROMs picked from iOS document providers regardless of weird/empty MIME, uppercase, whitespace, or stripped/mangled extension', async () => {
    const storage = new MemoryStorage();

    // 1. Provider strips extension completely (e.g. Google Drive iOS provider) + empty MIME
    const strippedRom = makeValidGbaRom(101, 2048);
    // 2. Provider appends .bin or .txt + weird MIME ("text/plain" / "binary/octet-stream")
    const mangledRom = makeValidGbaRom(102, 2048, { withLogo: true, withChecksum: false }); // ROM hack with bad checksum but real logo
    // 3. Homebrew ROM with custom logo, valid header checksum, and mangled .dat extension
    const homebrewRom = makeValidGbaRom(103, 2048, { withLogo: false, withChecksum: true });
    // 4. Uppercase extension + trailing whitespace + generic octet-stream MIME
    const uppercaseRom = makeValidGbaRom(104, 2048);

    expect(isGbaRomMagicBytes(strippedRom)).toBe(true);
    expect(isGbaRomMagicBytes(mangledRom)).toBe(true);
    expect(isGbaRomMagicBytes(homebrewRom)).toBe(true);
    expect(isGbaRomMagicBytes(new Uint8Array(2048))).toBe(false);

    const res = await processLocalFilesBatch({
      storage,
      mode: 'rom-or-save',
      files: [
        { name: 'Pokemon Emerald', bytes: strippedRom, mimeType: '' },
        { name: 'FireRed.gba.txt', bytes: mangledRom, mimeType: 'text/plain' },
        { name: 'homebrew_demo.dat', bytes: homebrewRom, mimeType: 'binary/octet-stream' },
        { name: 'MINISH_CAP.GBA  ', bytes: uppercaseRom, mimeType: 'application/octet-stream' },
      ],
      extractRom: (raw) => raw,
      parseRomHeader: (rom) => {
        if (rom[0] === strippedRom[0]) return { gameTitle: 'POKEMON EMER', gameCode: 'BPEE' };
        if (rom[0] === mangledRom[0]) return { gameTitle: 'POKEMON FIRE', gameCode: 'BPRE' };
        if (rom[0] === homebrewRom[0]) return { gameTitle: 'HOMEBREW', gameCode: 'HBRW' };
        return { gameTitle: 'ZELDA MINISH', gameCode: 'BZME' };
      },
    });

    expect(res.errors).toHaveLength(0);
    expect(res.romOutcomes.map((o) => `${o.status}:${o.gameCode}`)).toEqual([
      'imported:BPEE',
      'imported:BPRE',
      'imported:HBRW',
      'imported:BZME',
    ]);
  });

  it('handles ZIP archives with __MACOSX junk entries, uppercase .GBA/.SAV, weird MIME, or stripped .zip extension', async () => {
    expect(isMacOsZipJunkEntry('__MACOSX/._EMERALD.GBA')).toBe(true);
    expect(isMacOsZipJunkEntry('folder/._save.sav')).toBe(true);
    expect(isMacOsZipJunkEntry('games/EMERALD.GBA')).toBe(false);

    const storage = new MemoryStorage();
    const romBytes = makeValidGbaRom(77, 2048);

    // macOS-created ROM zip with __MACOSX resource fork junk + uppercase .GBA entry
    const macRomZip = await buildZipArchive([
      { name: '__MACOSX/._EMERALD.GBA', data: new Uint8Array(64).fill(0x00) },
      { name: 'roms/EMERALD.GBA', data: romBytes },
    ]);
    expect(listZipEntryNames(macRomZip)).toEqual(['roms/EMERALD.GBA']);
    expect(await inspectZipContentKind(macRomZip)).toBe('rom');

    // macOS-created save zip with __MACOSX/._emerald.sav alongside real emerald.sav
    const realSav = new Uint8Array(32 * 1024).fill(0xab);
    const macSavZip = await buildZipArchive([
      { name: '__MACOSX/._EMERALD.SAV', data: new Uint8Array(128).fill(0x00) },
      { name: 'EMERALD.SAV', data: realSav },
    ]);
    expect(await inspectZipContentKind(macSavZip)).toBe('save-bundle');
    const parsedSav = await parseSaveFileOrBundle('EMERALD_SAVE.ZIP', macSavZip);
    expect(parsedSav.saveFileName).toBe('EMERALD.SAV');
    expect(parsedSav.saveBytes).toEqual(realSav);

    // Import both even with stripped extension on ROM zip and weird MIME on save zip
    const res = await processLocalFilesBatch({
      storage,
      mode: 'rom-or-save',
      files: [
        { name: 'EmeraldArchive', bytes: macRomZip, mimeType: 'application/x-zip-compressed' },
        { name: 'EMERALD_SAVE.ZIP ', bytes: macSavZip, mimeType: 'application/octet-stream' },
      ],
      extractRom: () => romBytes,
      parseRomHeader: () => ({ gameTitle: 'POKEMON EMER', gameCode: 'BPEE' }),
    });

    expect(res.errors).toHaveLength(0);
    expect(res.romOutcomes).toHaveLength(1);
    expect(res.romOutcomes[0].status).toBe('imported');
    expect(res.stagedSaves).toHaveLength(1);
    expect(res.stagedSaves[0].parsed.saveBytes).toEqual(realSav);
  });

  it('surfaces specific diagnostic errors (filename, size, actionable reason) for .7z, .rar, HTML stubs, and empty/non-game ZIPs', async () => {
    const storage = new MemoryStorage();

    const sevenZip = new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]);
    const rarBytes = new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
    const htmlStub = new TextEncoder().encode('<!DOCTYPE html><html><body>Sign in to Google Drive</body></html>');
    const docsZip = await buildZipArchive([
      { name: 'readme.txt', data: new TextEncoder().encode('hello') },
    ]);

    const res = await processLocalFilesBatch({
      storage,
      mode: 'rom-or-save',
      files: [
        { name: 'emerald.7z', bytes: sevenZip },
        { name: 'emerald.rar', bytes: rarBytes },
        { name: 'emerald.gba', bytes: htmlStub },
        { name: 'documents.zip', bytes: docsZip },
      ],
      extractRom: (raw) => raw,
      parseRomHeader: () => ({ gameTitle: 'X', gameCode: 'XXXX' }),
    });

    expect(res.romOutcomes).toHaveLength(0);
    expect(res.errors).toHaveLength(4);

    const errByName = new Map(res.errors.map((e) => [e.fileName, e.error]));
    expect(errByName.get('emerald.7z')).toContain('7-Zip (.7z)');
    expect(errByName.get('emerald.7z')).toContain('8 B');
    expect(errByName.get('emerald.rar')).toContain('RAR (.rar)');
    expect(errByName.get('emerald.gba')).toContain('HTML/XML');
    expect(errByName.get('emerald.gba')).toContain('Files app');
    expect(errByName.get('documents.zip')).toContain('ZIP archive does not contain a .gba ROM or .sav');
  });
});
