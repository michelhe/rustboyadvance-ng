import { describe, expect, it, vi } from 'vitest';
import {
  formatDriveAuthError,
  type GisOAuth2Api,
  GoogleDriveAuthClient,
} from '../googleDriveAuth';
import { GOOGLE_DRIVE_READONLY_SCOPE } from '../googleDriveConfig';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe('GoogleDriveAuthClient (GIS token model & security boundaries)', () => {
  it('requests strictly read-only drive.readonly scope and keeps access tokens in memory only', async () => {
    const sessionStore = makeMemoryStorage();
    let capturedScope = '';
    let capturedClientId = '';
    let currentTime = 1_000_000;

    const fakeOAuth2: GisOAuth2Api = {
      initTokenClient: (config) => {
        capturedScope = config.scope;
        capturedClientId = config.client_id;
        return {
          requestAccessToken: () => {
            config.callback({
              access_token: 'ya29.test-token-123',
              expires_in: 3600,
              scope: GOOGLE_DRIVE_READONLY_SCOPE,
            });
          },
        };
      },
      revoke: vi.fn((_token, done) => done?.()),
    };

    const client = new GoogleDriveAuthClient({
      loadGisOAuth2: async () => fakeOAuth2,
      sessionStorage: sessionStore,
      now: () => currentTime,
    });

    const token = await client.connect('12345-test.apps.googleusercontent.com');
    expect(token).toBe('ya29.test-token-123');
    expect(capturedScope).toBe(GOOGLE_DRIVE_READONLY_SCOPE);
    expect(capturedClientId).toBe('12345-test.apps.googleusercontent.com');
    expect(client.isConnected()).toBe(true);

    // Token must NEVER be stored in sessionStorage
    for (const value of sessionStore.map.values()) {
      expect(value).not.toContain('ya29.test-token-123');
    }

    // Storing non-sensitive email hint saves only email, never token
    client.setAccountProfile({ email: 'player@example.com', displayName: 'Player One' });
    expect(client.getAccountHint()).toBe('player@example.com');
    expect(sessionStore.getItem('rba.gdrive.accountHint')).toBe('player@example.com');

    // Token auto-expires before TTL margin
    currentTime += 3600 * 1000;
    expect(client.getAccessToken()).toBeNull();
    expect(client.isConnected()).toBe(false);

    // Disconnect clears hint and state
    await client.disconnect();
    expect(client.getAccountHint()).toBeNull();
    expect(sessionStore.map.size).toBe(0);
  });

  it('surfaces honest iOS standalone PWA and popup-blocked error guidance', () => {
    const pwaPopupErr = formatDriveAuthError('popup_failed_to_open', true);
    expect(pwaPopupErr).toContain('iOS Home Screen PWA');
    expect(pwaPopupErr).toContain('Safari');

    const desktopPopupErr = formatDriveAuthError('popup_failed_to_open', false);
    expect(desktopPopupErr).toContain('allow popups');

    const deniedErr = formatDriveAuthError('access_denied', false);
    expect(deniedErr).toContain('Test Users');

    const originErr = formatDriveAuthError('origin_mismatch', false);
    expect(originErr).toContain('Authorized JavaScript Origins');
  });
});
