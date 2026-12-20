// Google Drive REST API v3 read-only client (pure fetch, zero runtime dependencies).

export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
export const MAX_DRIVE_DOWNLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB max (.zip / 32 MiB .gba)

export type DriveItemCategory = 'folder' | 'rom-gba' | 'save-sav' | 'archive-zip' | 'unsupported';

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size: number | null;
  modifiedTime: string | null;
  category: DriveItemCategory;
}

export interface DriveListResult {
  items: DriveFileItem[];
  nextPageToken: string | null;
}

export interface DriveAccountInfo {
  displayName: string | null;
  email: string | null;
}

export interface DriveDownloadProgress {
  loadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export class DriveApiError extends Error {
  readonly status: number;
  readonly isAuthError: boolean;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'DriveApiError';
    this.status = status;
    this.isAuthError = status === 401;
  }
}

export function classifyDriveItem(name: string, mimeType: string): DriveItemCategory {
  if (mimeType === DRIVE_FOLDER_MIME) {
    return 'folder';
  }
  const lower = name.trim().toLowerCase();
  if (lower.endsWith('.gba')) return 'rom-gba';
  if (lower.endsWith('.sav')) return 'save-sav';
  if (lower.endsWith('.zip')) return 'archive-zip';
  return 'unsupported';
}

export function isImportableDriveItem(item: Pick<DriveFileItem, 'category'>): boolean {
  return (
    item.category === 'rom-gba' ||
    item.category === 'save-sav' ||
    item.category === 'archive-zip'
  );
}

export function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Builds a Drive API v3 `q` filter for browsing a folder or searching across Drive
 * while narrowing server-side results to folders and `.gba` / `.zip` / `.sav` candidates.
 */
export function buildDriveListQuery(params: {
  folderId?: string;
  searchQuery?: string;
}): string {
  const folderId = params.folderId?.trim() || 'root';
  const search = params.searchQuery?.trim() || '';

  const typeFilter = `(mimeType = '${DRIVE_FOLDER_MIME}' or name contains '.gba' or name contains '.zip' or name contains '.sav')`;
  const parts: string[] = ['trashed = false', typeFilter];

  if (search.length > 0) {
    parts.push(`name contains '${escapeDriveQueryLiteral(search)}'`);
  } else {
    parts.push(`'${escapeDriveQueryLiteral(folderId)}' in parents`);
  }

  return parts.join(' and ');
}

export function sortDriveItems(items: ReadonlyArray<DriveFileItem>): DriveFileItem[] {
  return [...items].sort((a, b) => {
    const aFolder = a.category === 'folder' ? 0 : 1;
    const bFolder = b.category === 'folder' ? 0 : 1;
    if (aFolder !== bFolder) return aFolder - bFolder;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: { message?: string } };
    if (data?.error?.message) {
      return data.error.message;
    }
  } catch {
    // Ignore non-JSON error bodies
  }
  return `${fallback} (HTTP ${res.status})`;
}

export async function fetchDriveAccountInfo(params: {
  accessToken: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<DriveAccountInfo> {
  const fetchFn = params.fetchFn ?? fetch;
  const url = `${DRIVE_API_BASE}/about?fields=user(displayName,emailAddress)`;
  const res = await fetchFn(url, {
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
    signal: params.signal,
  });

  if (!res.ok) {
    throw new DriveApiError(
      await parseErrorMessage(res, 'Failed to read Google Drive account profile'),
      res.status,
    );
  }

  const json = (await res.json()) as {
    user?: { displayName?: string; emailAddress?: string };
  };
  return {
    displayName: json.user?.displayName ?? null,
    email: json.user?.emailAddress ?? null,
  };
}

export async function listDriveFiles(params: {
  accessToken: string;
  folderId?: string;
  searchQuery?: string;
  pageToken?: string | null;
  pageSize?: number;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<DriveListResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const q = buildDriveListQuery({
    folderId: params.folderId,
    searchQuery: params.searchQuery,
  });

  const searchParams = new URLSearchParams({
    q,
    fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime)',
    orderBy: 'folder,name_natural',
    pageSize: String(Math.min(200, Math.max(10, params.pageSize ?? 100))),
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  if (params.pageToken) {
    searchParams.set('pageToken', params.pageToken);
  }

  const url = `${DRIVE_API_BASE}/files?${searchParams.toString()}`;
  const res = await fetchFn(url, {
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
    signal: params.signal,
  });

  if (!res.ok) {
    throw new DriveApiError(
      await parseErrorMessage(res, 'Failed to list Google Drive files'),
      res.status,
    );
  }

  const data = (await res.json()) as {
    nextPageToken?: string;
    files?: Array<{
      id?: string;
      name?: string;
      mimeType?: string;
      size?: string | number;
      modifiedTime?: string;
    }>;
  };

  const mapped: DriveFileItem[] = [];
  for (const raw of data.files ?? []) {
    if (!raw.id || !raw.name || !raw.mimeType) continue;
    const category = classifyDriveItem(raw.name, raw.mimeType);
    if (category === 'unsupported') continue;
    const parsedSize =
      raw.size !== undefined && raw.size !== null && raw.size !== ''
        ? Number(raw.size)
        : null;
    mapped.push({
      id: raw.id,
      name: raw.name,
      mimeType: raw.mimeType,
      size: parsedSize !== null && Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : null,
      modifiedTime: raw.modifiedTime ?? null,
      category,
    });
  }

  return {
    items: sortDriveItems(mapped),
    nextPageToken: data.nextPageToken ?? null,
  };
}

/**
 * Downloads a file's raw bytes from Google Drive with streaming progress updates
 * and strict size ceiling enforcement so large 32 MB ROMs download smoothly without freezing UI.
 */
export async function downloadDriveFile(params: {
  accessToken: string;
  fileId: string;
  expectedSizeBytes?: number | null;
  maxBytes?: number;
  onProgress?: (progress: DriveDownloadProgress) => void;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<Uint8Array> {
  const fetchFn = params.fetchFn ?? fetch;
  const maxBytes = params.maxBytes ?? MAX_DRIVE_DOWNLOAD_BYTES;

  if (
    params.expectedSizeBytes !== undefined &&
    params.expectedSizeBytes !== null &&
    params.expectedSizeBytes > maxBytes
  ) {
    throw new Error(
      `File exceeds maximum supported import size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
    );
  }

  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}?alt=media&supportsAllDrives=true`;
  const res = await fetchFn(url, {
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
    signal: params.signal,
  });

  if (!res.ok) {
    throw new DriveApiError(
      await parseErrorMessage(res, 'Failed to download file from Google Drive'),
      res.status,
    );
  }

  const contentLengthHeader = res.headers?.get?.('content-length');
  const parsedHeaderLen = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  const totalBytes =
    Number.isFinite(parsedHeaderLen) && parsedHeaderLen > 0
      ? parsedHeaderLen
      : params.expectedSizeBytes && params.expectedSizeBytes > 0
        ? params.expectedSizeBytes
        : null;

  if (totalBytes !== null && totalBytes > maxBytes) {
    throw new Error(
      `File exceeds maximum supported import size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
    );
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loadedBytes = 0;

    params.onProgress?.({
      loadedBytes: 0,
      totalBytes,
      percent: totalBytes ? 0 : null,
    });

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        loadedBytes += value.byteLength;
        if (loadedBytes > maxBytes) {
          try {
            await reader.cancel('File exceeds maximum allowed size');
          } catch {
            // Ignore cancel errors
          }
          throw new Error(
            `File exceeds maximum supported import size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
          );
        }
        chunks.push(value);
        params.onProgress?.({
          loadedBytes,
          totalBytes,
          percent: totalBytes ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : null,
        });
      }
    }

    const out = new Uint8Array(loadedBytes);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    params.onProgress?.({
      loadedBytes,
      totalBytes: totalBytes ?? loadedBytes,
      percent: 100,
    });
    return out;
  }

  // Fallback for environments where Response.body is not streamable
  const buf = await res.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error(
      `File exceeds maximum supported import size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
    );
  }
  const bytes = new Uint8Array(buf);
  params.onProgress?.({
    loadedBytes: bytes.byteLength,
    totalBytes: bytes.byteLength,
    percent: 100,
  });
  return bytes;
}
