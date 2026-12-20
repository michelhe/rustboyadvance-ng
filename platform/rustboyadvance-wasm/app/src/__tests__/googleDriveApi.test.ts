import { describe, expect, it, vi } from 'vitest';
import {
  buildDriveListQuery,
  classifyDriveItem,
  downloadDriveFile,
  DRIVE_FOLDER_MIME,
  DriveApiError,
  listDriveFiles,
  sortDriveItems,
} from '../googleDriveApi';

describe('Google Drive API v3 helpers', () => {
  it('classifies folders, .gba, .sav, .zip and rejects unsupported files', () => {
    expect(classifyDriveItem('GBA Games', DRIVE_FOLDER_MIME)).toBe('folder');
    expect(classifyDriveItem('Pokemon Emerald (USA).gba', 'application/octet-stream')).toBe(
      'rom-gba',
    );
    expect(classifyDriveItem('EMERALD.GBA', 'application/octet-stream')).toBe('rom-gba');
    expect(classifyDriveItem('Pokemon Emerald.sav', 'application/octet-stream')).toBe('save-sav');
    expect(classifyDriveItem('minish_cap.zip', 'application/zip')).toBe('archive-zip');
    expect(classifyDriveItem('notes.gba.txt', 'text/plain')).toBe('unsupported');
    expect(classifyDriveItem('readme.pdf', 'application/pdf')).toBe('unsupported');
  });

  it('builds safe folder and search Drive queries with escaped literals', () => {
    const folderQ = buildDriveListQuery({ folderId: 'folder-123' });
    expect(folderQ).toContain('trashed = false');
    expect(folderQ).toContain("'folder-123' in parents");
    expect(folderQ).toContain("name contains '.gba'");
    expect(folderQ).toContain("name contains '.sav'");
    expect(folderQ).toContain("name contains '.zip'");

    const searchQ = buildDriveListQuery({
      folderId: 'folder-123',
      searchQuery: "Link's Awakening\\GBA",
    });
    expect(searchQ).not.toContain('in parents');
    expect(searchQ).toContain("name contains 'Link\\'s Awakening\\\\GBA'");
  });

  it('lists Drive items, filters out unsupported matches, and sorts folders before files', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toContain('https://www.googleapis.com/drive/v3/files?');
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer tok123');
      return new Response(
        JSON.stringify({
          nextPageToken: 'page-2',
          files: [
            { id: 'f1', name: 'zelda.sav', mimeType: 'application/octet-stream', size: '32768' },
            { id: 'f2', name: 'notes.gba.txt', mimeType: 'text/plain', size: '100' },
            { id: 'd1', name: 'Saves', mimeType: DRIVE_FOLDER_MIME },
            { id: 'f3', name: 'Advance Wars.gba', mimeType: 'application/octet-stream', size: '4194304' },
            { id: 'd2', name: 'Action', mimeType: DRIVE_FOLDER_MIME },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await listDriveFiles({
      accessToken: 'tok123',
      folderId: 'root',
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    expect(result.nextPageToken).toBe('page-2');
    expect(result.items.map((i) => `${i.category}:${i.name}`)).toEqual([
      'folder:Action',
      'folder:Saves',
      'rom-gba:Advance Wars.gba',
      'save-sav:zelda.sav',
    ]);
    expect(result.items[2].size).toBe(4194304);
  });

  it('streams download chunks with progress updates and enforces size limits & 401 detection', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk1);
        controller.enqueue(chunk2);
        controller.close();
      },
    });

    const progressEvents: Array<{ loaded: number; total: number | null; pct: number | null }> = [];
    const bytes = await downloadDriveFile({
      accessToken: 'tok123',
      fileId: 'file-1',
      expectedSizeBytes: 8,
      onProgress: (p) => progressEvents.push({ loaded: p.loadedBytes, total: p.totalBytes, pct: p.percent }),
      fetchFn: (async () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-length': '8' },
        })) as unknown as typeof fetch,
    });

    expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(progressEvents.some((e) => e.loaded === 4 && e.pct === 50)).toBe(true);
    expect(progressEvents[progressEvents.length - 1].pct).toBe(100);

    // Oversized file rejected before downloading
    await expect(
      downloadDriveFile({
        accessToken: 'tok123',
        fileId: 'huge',
        expectedSizeBytes: 100 * 1024 * 1024,
        maxBytes: 64 * 1024 * 1024,
      }),
    ).rejects.toThrow('maximum supported import size');

    // 401 surfaces DriveApiError with isAuthError = true
    await expect(
      downloadDriveFile({
        accessToken: 'expired',
        fileId: 'file-1',
        fetchFn: (async () =>
          new Response(JSON.stringify({ error: { message: 'Invalid Credentials' } }), {
            status: 401,
          })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: 'DriveApiError',
      status: 401,
      isAuthError: true,
    } satisfies Partial<DriveApiError>);
  });

  it('sortDriveItems keeps folders first with natural alphabetical order', () => {
    const sorted = sortDriveItems([
      { id: '1', name: 'Game 10.gba', mimeType: 'application/octet-stream', size: 1, modifiedTime: null, category: 'rom-gba' },
      { id: '2', name: 'Game 2.gba', mimeType: 'application/octet-stream', size: 1, modifiedTime: null, category: 'rom-gba' },
      { id: '3', name: 'ZFolder', mimeType: DRIVE_FOLDER_MIME, size: null, modifiedTime: null, category: 'folder' },
    ]);
    expect(sorted.map((x) => x.name)).toEqual(['ZFolder', 'Game 2.gba', 'Game 10.gba']);
  });
});
