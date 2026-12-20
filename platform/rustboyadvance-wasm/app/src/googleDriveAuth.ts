import { GOOGLE_DRIVE_READONLY_SCOPE } from './googleDriveConfig';

const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
const SESSION_ACCOUNT_HINT_KEY = 'rba.gdrive.accountHint';
const TOKEN_EXPIRY_SAFETY_MARGIN_MS = 60_000;

export interface GisTokenResponse {
  access_token?: string;
  expires_in?: number | string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

export interface GisTokenClient {
  requestAccessToken(overrideConfig?: {
    prompt?: '' | 'none' | 'consent' | 'select_account';
    hint?: string;
  }): void;
}

export interface GisOAuth2Api {
  initTokenClient(config: {
    client_id: string;
    scope: string;
    callback: (response: GisTokenResponse) => void;
    error_callback?: (error: { type?: string; message?: string }) => void;
  }): GisTokenClient;
  revoke(accessToken: string, done?: () => void): void;
}

interface GoogleGlobal {
  accounts?: {
    oauth2?: GisOAuth2Api;
  };
}

export interface DriveAuthState {
  connected: boolean;
  email: string | null;
  displayName: string | null;
  expiresAt: number | null;
}

export interface GoogleDriveAuthOptions {
  loadGisOAuth2?: () => Promise<GisOAuth2Api>;
  sessionStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  isStandalonePwa?: () => boolean;
  now?: () => number;
}

let gisLoadPromise: Promise<GisOAuth2Api> | null = null;

function getWindowGisOAuth2(): GisOAuth2Api | null {
  if (typeof window === 'undefined') return null;
  const g = (window as unknown as { google?: GoogleGlobal }).google;
  return g?.accounts?.oauth2 ?? null;
}

export function loadGoogleIdentityServicesScript(): Promise<GisOAuth2Api> {
  const existing = getWindowGisOAuth2();
  if (existing) {
    return Promise.resolve(existing);
  }
  if (gisLoadPromise) {
    return gisLoadPromise;
  }

  gisLoadPromise = new Promise<GisOAuth2Api>((resolve, reject) => {
    if (typeof document === 'undefined') {
      gisLoadPromise = null;
      reject(new Error('Google Sign-In requires a browser environment.'));
      return;
    }

    const existingScript = document.querySelector<HTMLScriptElement>(
      `script[src="${GIS_SCRIPT_URL}"]`,
    );
    if (existingScript) {
      existingScript.addEventListener(
        'load',
        () => {
          const api = getWindowGisOAuth2();
          if (api) {
            resolve(api);
          } else {
            gisLoadPromise = null;
            reject(new Error('Google Identity Services script loaded without OAuth2 client.'));
          }
        },
        { once: true },
      );
      existingScript.addEventListener(
        'error',
        () => {
          gisLoadPromise = null;
          reject(
            new Error(
              'Could not load Google Sign-In script. Check your internet connection or content blockers.',
            ),
          );
        },
        { once: true },
      );
      return;
    }

    const script = document.createElement('script');
    script.src = GIS_SCRIPT_URL;
    script.async = true;
    script.defer = true;

    const timeoutId = window.setTimeout(() => {
      gisLoadPromise = null;
      reject(
        new Error(
          'Timed out loading Google Sign-In. Check your internet connection and try again.',
        ),
      );
    }, 15_000);

    script.onload = () => {
      window.clearTimeout(timeoutId);
      const api = getWindowGisOAuth2();
      if (api) {
        resolve(api);
      } else {
        gisLoadPromise = null;
        reject(new Error('Google Identity Services script did not initialize OAuth2.'));
      }
    };
    script.onerror = () => {
      window.clearTimeout(timeoutId);
      gisLoadPromise = null;
      reject(
        new Error(
          'Could not load Google Sign-In script. Check your internet connection or ad/tracker blocker.',
        ),
      );
    };

    document.head.appendChild(script);
  });

  return gisLoadPromise;
}

export function formatDriveAuthError(
  rawError: string,
  standalonePwa: boolean,
): string {
  const lower = rawError.toLowerCase();
  if (lower.includes('popup_failed_to_open') || lower.includes('popup_blocked')) {
    return standalonePwa
      ? 'Google Sign-In popup was blocked in iOS Home Screen PWA mode. Try allowing popups or opening RustBoyAdvance in Safari to connect Google Drive.'
      : 'Google Sign-In popup was blocked by your browser. Please allow popups for this site and tap Connect again.';
  }
  if (lower.includes('popup_closed')) {
    return standalonePwa
      ? 'Google Sign-In window closed before finishing. If iOS Home Screen mode interrupted the popup, try connecting in Safari or tap Connect again.'
      : 'Google Sign-In was cancelled before completing.';
  }
  if (lower.includes('access_denied')) {
    return 'Google Drive access was denied. If your OAuth app is in Testing mode, verify your Google account is listed under Test Users in Google Cloud Console.';
  }
  if (lower.includes('invalid_client') || lower.includes('origin_mismatch')) {
    return 'Google rejected the OAuth Client ID or origin. Check that this site URL is added to Authorized JavaScript Origins in Google Cloud Console.';
  }
  return rawError || 'Google Drive sign-in failed.';
}

/**
 * Manages Google Drive read-only OAuth access tokens via Google Identity Services (GIS).
 *
 * Security model:
 * - Access tokens are kept STRICTLY in memory and never persisted to localStorage or IndexedDB.
 * - Only a non-sensitive email hint may be stored in sessionStorage to reduce re-auth friction
 *   during the same browser session; it is cleared on disconnect.
 * - No client_secret is ever embedded or required.
 */
export class GoogleDriveAuthClient {
  private accessToken: string | null = null;
  private expiresAt: number | null = null;
  private email: string | null = null;
  private displayName: string | null = null;
  private activeClientId: string | null = null;

  private readonly loadGisOAuth2: () => Promise<GisOAuth2Api>;
  private readonly sessionStore: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  private readonly isStandalonePwa: () => boolean;
  private readonly now: () => number;

  constructor(options: GoogleDriveAuthOptions = {}) {
    this.loadGisOAuth2 = options.loadGisOAuth2 ?? loadGoogleIdentityServicesScript;
    this.sessionStore =
      options.sessionStorage !== undefined
        ? options.sessionStorage
        : typeof sessionStorage !== 'undefined'
          ? sessionStorage
          : null;
    this.isStandalonePwa = options.isStandalonePwa ?? (() => false);
    this.now = options.now ?? (() => Date.now());
  }

  getAccountHint(): string | null {
    if (this.email) return this.email;
    try {
      return this.sessionStore?.getItem(SESSION_ACCOUNT_HINT_KEY) ?? null;
    } catch {
      return null;
    }
  }

  setAccountProfile(profile: { email?: string | null; displayName?: string | null }): void {
    this.email = profile.email ?? this.email;
    this.displayName = profile.displayName ?? this.displayName;
    if (this.email) {
      try {
        this.sessionStore?.setItem(SESSION_ACCOUNT_HINT_KEY, this.email);
      } catch {
        // Ignore restricted sessionStorage contexts
      }
    }
  }

  getAccessToken(): string | null {
    if (!this.accessToken || !this.expiresAt) return null;
    if (this.now() >= this.expiresAt - TOKEN_EXPIRY_SAFETY_MARGIN_MS) {
      this.accessToken = null;
      this.expiresAt = null;
      return null;
    }
    return this.accessToken;
  }

  isConnected(): boolean {
    return this.getAccessToken() !== null;
  }

  getState(): DriveAuthState {
    const connected = this.isConnected();
    return {
      connected,
      email: this.email ?? this.getAccountHint(),
      displayName: this.displayName,
      expiresAt: connected ? this.expiresAt : null,
    };
  }

  /**
   * Invalidates the cached in-memory token without revoking server-side consent
   * (for example after receiving a 401 Unauthorized from Drive API).
   */
  invalidateToken(): void {
    this.accessToken = null;
    this.expiresAt = null;
  }

  /**
   * Requests a read-only Google Drive access token via GIS Token Client.
   * Must be triggered from a user click/tap gesture so browsers allow the OAuth popup.
   */
  async connect(
    clientId: string,
    options: { interactive?: boolean; forceAccountChooser?: boolean } = {},
  ): Promise<string> {
    const trimmedId = clientId.trim();
    if (!trimmedId) {
      throw new Error('Google OAuth Client ID is not configured.');
    }

    if (this.activeClientId && this.activeClientId !== trimmedId) {
      this.invalidateToken();
    }
    this.activeClientId = trimmedId;

    const existing = this.getAccessToken();
    if (existing && !options.forceAccountChooser) {
      return existing;
    }

    const oauth2 = await this.loadGisOAuth2();
    const standalone = this.isStandalonePwa();

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const tokenClient = oauth2.initTokenClient({
        client_id: trimmedId,
        scope: GOOGLE_DRIVE_READONLY_SCOPE,
        callback: (resp) => {
          finish(() => {
            if (resp.error) {
              const detail = resp.error_description
                ? `${resp.error}: ${resp.error_description}`
                : resp.error;
              reject(new Error(formatDriveAuthError(detail, standalone)));
              return;
            }
            if (!resp.access_token) {
              reject(new Error('Google Sign-In did not return an access token.'));
              return;
            }
            const expiresInSec = Number(resp.expires_in) || 3600;
            this.accessToken = resp.access_token;
            this.expiresAt = this.now() + expiresInSec * 1000;
            resolve(resp.access_token);
          });
        },
        error_callback: (err) => {
          finish(() => {
            const raw = err?.type || err?.message || 'popup_error';
            reject(new Error(formatDriveAuthError(raw, standalone)));
          });
        },
      });

      const hint = this.getAccountHint() ?? undefined;
      const prompt: '' | 'select_account' = options.forceAccountChooser
        ? 'select_account'
        : options.interactive === false && hint
          ? ''
          : '';

      try {
        tokenClient.requestAccessToken(
          hint && !options.forceAccountChooser ? { prompt, hint } : { prompt },
        );
      } catch (err) {
        finish(() => {
          const msg = err instanceof Error ? err.message : String(err);
          reject(new Error(formatDriveAuthError(msg, standalone)));
        });
      }
    });
  }

  /**
   * Disconnects from Google Drive, clears in-memory tokens and session hints,
   * and revokes the active token with Google (best-effort).
   */
  async disconnect(): Promise<void> {
    const tokenToRevoke = this.accessToken;
    this.accessToken = null;
    this.expiresAt = null;
    this.email = null;
    this.displayName = null;
    try {
      this.sessionStore?.removeItem(SESSION_ACCOUNT_HINT_KEY);
    } catch {
      // Ignore storage errors
    }

    if (tokenToRevoke) {
      try {
        const oauth2 = getWindowGisOAuth2();
        if (oauth2) {
          await new Promise<void>((resolve) => {
            oauth2.revoke(tokenToRevoke, () => resolve());
          });
        }
      } catch {
        // Best-effort revocation; local state is already cleared
      }
    }
  }
}
