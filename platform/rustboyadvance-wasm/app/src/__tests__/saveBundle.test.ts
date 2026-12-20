import { describe, expect, it } from 'vitest';
import { encodeRgb24ToPng } from '../pngEncoder';
import {
  buildSaveBundleFileName,
  buildSaveBundleZip,
  inspectZipContentKind,
  parseSaveFileOrBundle,
  readPngDimensions,
  SAVE_META_FILE_NAME,
  SAVE_SCREENSHOT_FILE_NAME,
} from '../saveBundle';
import { buildZipArchive } from '../zipBuilder';
import { readZipEntries } from '../zipReader';

describe('Save bundle .zip export/import round-trip & raw .sav compatibility', () => {
  it('round-trips <name>.sav + save-meta.json + screenshot.png without altering a single .sav byte', async () => {
    const rawSav = new Uint8Array(32 * 1024);
    for (let i = 0; i < rawSav.length; i++) {
      rawSav[i] = (i * 17 + 5) & 0xff;
    }

    // Create a valid 240x160 PNG thumbnail
    const rgb = new Uint8Array(240 * 160 * 3);
    rgb.fill(0x44);
    const png = await encodeRgb24ToPng(rgb, 240, 160);
    expect(readPngDimensions(png)).toEqual({ width: 240, height: 160 });

    const bundleBytes = await buildSaveBundleZip({
      romId: 'BPEE-deadbeef',
      romTitle: 'POKEMON EMER',
      gameCode: 'BPEE',
      romSha256: 'abc123def456',
      saveBytes: rawSav,
      saveUpdatedAt: 1700000000000,
      screenshotPng: png,
      screenshotWidth: 240,
      screenshotHeight: 160,
      screenshotUpdatedAt: 1700000000000,
    });

    // Inspect raw zip entries
    const entries = await readZipEntries(bundleBytes);
    const names = entries.map((e) => e.name);
    expect(names).toContain('POKEMON_EMER.sav');
    expect(names).toContain(SAVE_META_FILE_NAME);
    expect(names).toContain(SAVE_SCREENSHOT_FILE_NAME);

    expect(await inspectZipContentKind(bundleBytes)).toBe('save-bundle');

    // Parse back through parseSaveFileOrBundle
    const bundleFileName = buildSaveBundleFileName('POKEMON EMER', 'BPEE');
    expect(bundleFileName).toBe('POKEMON_EMER_save.zip');

    const parsed = await parseSaveFileOrBundle(bundleFileName, bundleBytes);
    expect(parsed.kind).toBe('zip-bundle');
    expect(parsed.saveFileName).toBe('POKEMON_EMER.sav');
    expect(parsed.saveBytes).toEqual(rawSav);
    expect(parsed.meta?.romId).toBe('BPEE-deadbeef');
    expect(parsed.meta?.romSha256).toBe('abc123def456');
    expect(parsed.meta?.gameCode).toBe('BPEE');
    expect(parsed.screenshotPng).toEqual(png);
    expect(parsed.screenshotWidth).toBe(240);
    expect(parsed.screenshotHeight).toBe(160);
  });

  it('passes plain raw .sav bytes through completely untouched', async () => {
    const rawSav = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
    const parsed = await parseSaveFileOrBundle('emerald.sav', rawSav);
    expect(parsed.kind).toBe('raw-sav');
    expect(parsed.saveFileName).toBe('emerald.sav');
    expect(parsed.saveBytes).toBe(rawSav);
    expect(parsed.meta).toBeNull();
    expect(parsed.screenshotPng).toBeNull();
  });

  it('distinguishes ROM .zip archives from save-bundle .zip archives and rejects ROM zips as saves', async () => {
    const romZip = await buildZipArchive([
      { name: 'Emerald.gba', data: new Uint8Array(256).fill(0x96) },
    ]);
    expect(await inspectZipContentKind(romZip)).toBe('rom');
    await expect(parseSaveFileOrBundle('Emerald.zip', romZip)).rejects.toThrow(
      'contains a GBA ROM',
    );
  });
});
