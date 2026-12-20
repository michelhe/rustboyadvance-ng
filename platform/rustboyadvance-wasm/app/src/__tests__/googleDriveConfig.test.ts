import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTHORIZED_JS_ORIGINS,
  getRecommendedAuthorizedOrigins,
  resolveGoogleDriveClientId,
  validateGoogleClientId,
} from '../googleDriveConfig';

describe('Google Drive Client ID configuration & validation', () => {
  const validEnvId = '111111111111-envclient.apps.googleusercontent.com';
  const validSettingsId = '222222222222-settingsclient.apps.googleusercontent.com';

  it('prefers Settings override over build-time VITE_GOOGLE_CLIENT_ID', () => {
    const resolved = resolveGoogleDriveClientId({
      settingsClientId: `  ${validSettingsId}  `,
      envClientId: validEnvId,
    });
    expect(resolved.source).toBe('settings');
    expect(resolved.isValid).toBe(true);
    expect(resolved.clientId).toBe(validSettingsId);
    expect(resolved.warning).toBeUndefined();
  });

  it('falls back to build-time VITE_GOOGLE_CLIENT_ID when Settings override is empty', () => {
    const resolved = resolveGoogleDriveClientId({
      settingsClientId: '   ',
      envClientId: validEnvId,
    });
    expect(resolved.source).toBe('env');
    expect(resolved.isValid).toBe(true);
    expect(resolved.clientId).toBe(validEnvId);
  });

  it('returns unconfigured state cleanly when neither Settings nor env is set', () => {
    const resolved = resolveGoogleDriveClientId({
      settingsClientId: '',
      envClientId: '',
    });
    expect(resolved.source).toBe('none');
    expect(resolved.isValid).toBe(false);
    expect(resolved.clientId).toBeNull();
    expect(resolved.warning).toBeUndefined();
  });

  it('rejects Google Client Secrets (GOCSPX-...) and malformed IDs with actionable warnings', () => {
    const secretCheck = validateGoogleClientId('GOCSPX-superSecretValue12345');
    expect(secretCheck.valid).toBe(false);
    expect(secretCheck.warning).toContain('Client Secret');

    const badDomain = resolveGoogleDriveClientId({
      settingsClientId: 'not-a-valid-client-id',
      envClientId: validEnvId,
    });
    expect(badDomain.source).toBe('settings');
    expect(badDomain.isValid).toBe(false);
    expect(badDomain.clientId).toBeNull();
    expect(badDomain.warning).toContain('.apps.googleusercontent.com');

    const whitespaceCheck = validateGoogleClientId(
      '12345-abc def.apps.googleusercontent.com',
    );
    expect(whitespaceCheck.valid).toBe(false);
    expect(whitespaceCheck.warning).toContain('spaces');
  });

  it('includes default GitHub Pages and localhost Vite origins plus custom current origin', () => {
    const defaults = getRecommendedAuthorizedOrigins('https://michelhe.github.io');
    expect(defaults).toEqual([...DEFAULT_AUTHORIZED_JS_ORIGINS]);

    const withCustom = getRecommendedAuthorizedOrigins('http://192.168.1.42:5173');
    expect(withCustom[0]).toBe('http://192.168.1.42:5173');
    expect(withCustom).toContain('https://michelhe.github.io');
    expect(withCustom).toContain('http://localhost:5173');
    expect(withCustom).toContain('http://127.0.0.1:5173');
  });
});
