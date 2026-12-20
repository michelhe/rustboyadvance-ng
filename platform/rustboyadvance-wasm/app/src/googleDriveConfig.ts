// Google Drive OAuth Client ID configuration & validation helpers.
// Strictly client-side (no client_secret, no hardcoded third-party Client ID).

export const GOOGLE_DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

export const DEFAULT_AUTHORIZED_JS_ORIGINS: ReadonlyArray<string> = [
  'https://michelhe.github.io',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

export type GoogleClientIdSource = 'settings' | 'env' | 'none';

export interface ResolvedGoogleClientId {
  clientId: string | null;
  source: GoogleClientIdSource;
  isValid: boolean;
  warning?: string;
}

const GOOGLE_WEB_CLIENT_ID_SUFFIX = '.apps.googleusercontent.com';

export function validateGoogleClientId(raw: string): { valid: boolean; warning?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, warning: 'Google OAuth Client ID is empty.' };
  }
  if (/\s/.test(trimmed)) {
    return {
      valid: false,
      warning: 'Client ID cannot contain spaces or line breaks.',
    };
  }
  if (/^GOCSPX-/i.test(trimmed)) {
    return {
      valid: false,
      warning:
        'That looks like a Google Client Secret (GOCSPX-...), not a Client ID. Never paste a client secret into a browser app.',
    };
  }
  if (!trimmed.endsWith(GOOGLE_WEB_CLIENT_ID_SUFFIX)) {
    return {
      valid: false,
      warning: `A Google Web OAuth Client ID should end with "${GOOGLE_WEB_CLIENT_ID_SUFFIX}".`,
    };
  }
  if (trimmed.length <= GOOGLE_WEB_CLIENT_ID_SUFFIX.length + 4) {
    return {
      valid: false,
      warning: 'Client ID appears incomplete.',
    };
  }
  return { valid: true };
}

/**
 * Resolves the effective Google OAuth Client ID with explicit priority:
 * 1. User-configured Settings override (stored in IndexedDB `settings` store)
 * 2. Build-time `VITE_GOOGLE_CLIENT_ID` environment variable
 * 3. Unconfigured (`null`)
 */
export function resolveGoogleDriveClientId(params: {
  settingsClientId?: string | null;
  envClientId?: string | null;
}): ResolvedGoogleClientId {
  const settingsVal = typeof params.settingsClientId === 'string' ? params.settingsClientId.trim() : '';
  const envVal = typeof params.envClientId === 'string' ? params.envClientId.trim() : '';

  if (settingsVal.length > 0) {
    const check = validateGoogleClientId(settingsVal);
    return {
      clientId: check.valid ? settingsVal : null,
      source: 'settings',
      isValid: check.valid,
      warning: check.warning,
    };
  }

  if (envVal.length > 0) {
    const check = validateGoogleClientId(envVal);
    return {
      clientId: check.valid ? envVal : null,
      source: 'env',
      isValid: check.valid,
      warning: check.warning,
    };
  }

  return {
    clientId: null,
    source: 'none',
    isValid: false,
  };
}

/**
 * Returns the deduplicated list of Authorized JavaScript Origins to configure
 * in Google Cloud Console, always including the GitHub Pages and Vite dev defaults.
 */
export function getRecommendedAuthorizedOrigins(currentOrigin?: string | null): string[] {
  const origins = [...DEFAULT_AUTHORIZED_JS_ORIGINS];
  if (
    currentOrigin &&
    /^https?:\/\//i.test(currentOrigin) &&
    !origins.includes(currentOrigin)
  ) {
    origins.unshift(currentOrigin);
  }
  return origins;
}
