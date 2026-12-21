import { describe, expect, it, vi } from 'vitest';
import {
  BiosCardController,
  buildLibraryOverflowItems,
  computeOverflowMenuPosition,
  formatGamepadPillLabel,
  LibraryOverflowMenuController,
  resolveLibraryCardDisplay,
} from '../libraryUi';

describe('BiosCardController (collapsed ready chip vs. expanded missing onboarding)', () => {
  it('shows full onboarding card when BIOS is missing', () => {
    const ctrl = new BiosCardController();
    const state = ctrl.setBios(null);

    expect(state.mode).toBe('missing');
    expect(state.expanded).toBe(true);
    expect(state.badgeText).toBe('Required');
    expect(state.settingsActionLabel).toBe('Select BIOS File');
  });

  it('collapses into a compact ready row by default when BIOS is present and toggles details cleanly', () => {
    const ctrl = new BiosCardController();
    const ready = ctrl.setBios({
      name: 'gba_bios.bin',
      size: 16384,
      isOfficialHash: true,
    });

    expect(ready.mode).toBe('ready');
    expect(ready.expanded).toBe(false);
    expect(ready.badgeText).toBe('Ready');
    expect(ready.sizeLabel).toBe('16.0 KB');
    expect(ready.verifiedLabel).toBe('Verified');
    expect(ready.fileNameLabel).toBe('gba_bios.bin (16.0 KB)');
    expect(ready.hashNote).toContain('Verified official GBA BIOS');
    expect(ready.settingsActionLabel).toBe('Replace BIOS');
    expect(ready.settingsSummary).toContain('gba_bios.bin');
    expect(ready.settingsSummary).toContain('16.0 KB');

    const expanded = ctrl.toggleExpanded();
    expect(expanded.expanded).toBe(true);

    const collapsedAgain = ctrl.toggleExpanded();
    expect(collapsedAgain.expanded).toBe(false);
  });

  it('handles custom/open-source BIOS and returning to missing state', () => {
    const ctrl = new BiosCardController();
    const custom = ctrl.setBios({
      name: 'normmatt_bios.bin',
      size: 16384,
      isOfficialHash: false,
    });
    expect(custom.verifiedLabel).toBe('Custom');
    expect(custom.hashNote).toContain('Custom / open-source');

    const missing = ctrl.setBios(null);
    expect(missing.mode).toBe('missing');
    expect(missing.expanded).toBe(true);
  });
});

describe('resolveLibraryCardDisplay (primary metadata title & fallback)', () => {
  it('promotes GameDB metadata title to primary and keeps ROM header/code/genre/year secondary', () => {
    const display = resolveLibraryCardDisplay(
      {
        title: 'METROID4USA',
        gameCode: 'AMTE',
        fileName: 'fusion.gba',
      },
      {
        entry: {
          gameCode: 'AMTE',
          title: 'Metroid Fusion',
          year: 2002,
          genre: 'Action-Adventure',
          players: '1',
          description: 'Classic sci-fi adventure.',
        },
        matchType: 'exact',
        requestedCode: 'AMTE',
        region: 'USA',
      },
    );

    expect(display.hasCatalogMatch).toBe(true);
    expect(display.primaryTitle).toBe('Metroid Fusion');
    expect(display.secondaryRomTitle).toBe('METROID4USA');
    expect(display.gameCode).toBe('AMTE');
    expect(display.genre).toBe('Action-Adventure');
    expect(display.year).toBe(2002);
  });

  it('omits duplicate secondary ROM title when header already matches metadata title', () => {
    const display = resolveLibraryCardDisplay(
      {
        title: 'Metroid Fusion',
        gameCode: 'AMTE',
        fileName: 'fusion.gba',
      },
      {
        entry: {
          gameCode: 'AMTE',
          title: 'Metroid Fusion',
          year: 2002,
          genre: 'Action-Adventure',
          players: '1',
          description: 'Classic sci-fi adventure.',
        },
        matchType: 'exact',
        requestedCode: 'AMTE',
        region: 'USA',
      },
    );

    expect(display.primaryTitle).toBe('Metroid Fusion');
    expect(display.secondaryRomTitle).toBeNull();
  });

  it('falls back cleanly to ROM header title or cleaned filename when uncatalogued', () => {
    const withHeader = resolveLibraryCardDisplay(
      {
        title: 'HOMEBREW QUEST',
        gameCode: 'Q99E',
        fileName: 'homebrew_quest.gba',
      },
      null,
    );
    expect(withHeader.hasCatalogMatch).toBe(false);
    expect(withHeader.primaryTitle).toBe('HOMEBREW QUEST');
    expect(withHeader.secondaryRomTitle).toBeNull();
    expect(withHeader.gameCode).toBe('Q99E');

    const withGenericHeader = resolveLibraryCardDisplay(
      {
        title: 'Untitled GBA ROM',
        gameCode: '----',
        fileName: 'star_drifter_demo.gba',
      },
      null,
    );
    expect(withGenericHeader.primaryTitle).toBe('star drifter demo');
    expect(withGenericHeader.secondaryRomTitle).toBeNull();
    expect(withGenericHeader.gameCode).toBe('----');
  });
});

describe('formatGamepadPillLabel', () => {
  it('displays full clean controller name in library header without mid-word truncation', () => {
    expect(
      formatGamepadPillLabel(
        true,
        'DUALSHOCK 4 Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 09cc)',
        'library',
      ),
    ).toBe('DUALSHOCK 4 Wireless Controller');

    expect(formatGamepadPillLabel(false, null, 'library')).toBe('No Pad');
  });

  it('produces word-boundary compact label for the in-game HUD pill', () => {
    expect(
      formatGamepadPillLabel(true, 'DUALSHOCK 4 Wireless Controller (Extended Gamepad)', 'hud'),
    ).toBe('DUALSHOCK 4');
    expect(formatGamepadPillLabel(false, null, 'hud')).toBe('Pad');
  });
});

describe('LibraryOverflowMenuController & positioning', () => {
  it('builds the expected secondary actions with and without saves/backups', () => {
    const withSave = buildLibraryOverflowItems({
      hasSave: true,
      hasPreOverwriteBackup: true,
    });
    expect(withSave.map((i) => i.id)).toEqual([
      'export-sav',
      'export-bundle',
      'import-sav',
      'restore-backup',
      'delete',
    ]);
    expect(withSave[withSave.length - 1].danger).toBe(true);

    const noSave = buildLibraryOverflowItems({
      hasSave: false,
      hasPreOverwriteBackup: false,
    });
    expect(noSave.map((i) => i.id)).toEqual(['import-sav', 'delete']);
  });

  it('toggles, switches cards, invokes selected actions, and dismisses on Escape or outside click', () => {
    const changes: Array<string | null> = [];
    const ctrl = new LibraryOverflowMenuController({
      onChange: (state) => changes.push(state.openRomId),
    });

    expect(ctrl.isOpen()).toBe(false);
    expect(ctrl.toggle('rom-1')).toBe(true);
    expect(ctrl.isOpen('rom-1')).toBe(true);

    // Switching to another card replaces the open menu cleanly
    expect(ctrl.toggle('rom-2')).toBe(true);
    expect(ctrl.isOpen('rom-1')).toBe(false);
    expect(ctrl.isOpen('rom-2')).toBe(true);

    // Inside interaction keeps menu open; outside interaction closes it
    expect(ctrl.handleOutsideInteraction(true)).toBe(false);
    expect(ctrl.isOpen('rom-2')).toBe(true);
    expect(ctrl.handleOutsideInteraction(false)).toBe(true);
    expect(ctrl.isOpen()).toBe(false);

    // Escape closes open menu
    ctrl.open('rom-1');
    expect(ctrl.handleEscape()).toBe(true);
    expect(ctrl.isOpen()).toBe(false);
    expect(ctrl.handleEscape()).toBe(false);

    // Action selection closes menu and invokes handler
    const handler = vi.fn();
    ctrl.open('rom-1');
    ctrl.selectAction('rom-1', 'export-sav', handler);
    expect(ctrl.isOpen()).toBe(false);
    expect(handler).toHaveBeenCalledWith('rom-1', 'export-sav');

    expect(changes).toEqual(['rom-1', 'rom-2', null, 'rom-1', null, 'rom-1', null]);
  });

  it('positions floating menu within viewport & safe areas and flips upward near bottom edge', () => {
    // Portrait iPhone (390x844), trigger near top-right
    const belowPos = computeOverflowMenuPosition(
      { top: 240, left: 320, right: 364, bottom: 284, width: 44, height: 44 },
      { width: 204, height: 220 },
      { width: 390, height: 844, safeTop: 47, safeBottom: 34 },
    );
    expect(belowPos.placement).toBe('below');
    expect(belowPos.top).toBe(290);
    expect(belowPos.left).toBe(160);
    expect(belowPos.left + 204).toBeLessThanOrEqual(390 - 10);

    // Landscape iPhone (844x390), trigger near bottom-right -> flips above!
    const abovePos = computeOverflowMenuPosition(
      { top: 320, left: 740, right: 784, bottom: 364, width: 44, height: 44 },
      { width: 204, height: 210 },
      { width: 844, height: 390, safeLeft: 44, safeRight: 44, safeBottom: 21 },
    );
    expect(abovePos.placement).toBe('above');
    expect(abovePos.top).toBeGreaterThanOrEqual(10);
    expect(abovePos.top + 210).toBeLessThanOrEqual(390 - 21 - 10);
    expect(abovePos.left + 204).toBeLessThanOrEqual(844 - 44 - 10);
  });
});
