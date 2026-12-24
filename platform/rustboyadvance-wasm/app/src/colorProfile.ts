export type DisplayColorProfile = 'raw' | 'agb-001' | 'ags-101';

export const DEFAULT_DISPLAY_COLOR_PROFILE: DisplayColorProfile = 'raw';

export function normalizeDisplayColorProfile(raw: unknown): DisplayColorProfile {
  return raw === 'raw' || raw === 'agb-001' || raw === 'ags-101'
    ? raw
    : DEFAULT_DISPLAY_COLOR_PROFILE;
}
