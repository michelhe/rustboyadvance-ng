import { type GameDbLookupResult, lookupGameByCode, normalizeGameCode } from './gameDb';
import { formatBytes } from './romUtils';
import { type BiosRecord, type RomMetadata } from './storage';

/**
 * Resolved visual hierarchy for a Game Library card:
 * - GameDB proper title is primary when cataloged, with raw ROM header title + gameCode + genre/year secondary.
 * - Uncatalogued ROMs cleanly fall back to the ROM header title (or cleaned filename) as primary.
 */
export interface LibraryCardDisplay {
  primaryTitle: string;
  secondaryRomTitle: string | null;
  gameCode: string;
  genre: string | null;
  year: number | null;
  hasCatalogMatch: boolean;
}

function cleanFileNameFallback(fileName: string | null | undefined): string {
  if (!fileName) return '';
  return fileName
    .replace(/\.(gba|zip)$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function resolveLibraryCardDisplay(
  rom: Pick<RomMetadata, 'title' | 'gameCode' | 'fileName'>,
  lookup?: GameDbLookupResult | null,
): LibraryCardDisplay {
  const resolvedLookup = lookup !== undefined ? lookup : lookupGameByCode(rom.gameCode);
  const normalizedCode = normalizeGameCode(rom.gameCode) || rom.gameCode.trim() || '----';
  const rawHeaderTitle = rom.title.trim();
  const isGenericHeader = !rawHeaderTitle || /^untitled gba rom$/i.test(rawHeaderTitle);

  if (resolvedLookup) {
    const primaryTitle = resolvedLookup.entry.title;
    const secondaryRomTitle =
      !isGenericHeader && rawHeaderTitle.toLowerCase() !== primaryTitle.toLowerCase()
        ? rawHeaderTitle
        : null;
    return {
      primaryTitle,
      secondaryRomTitle,
      gameCode: normalizedCode,
      genre: resolvedLookup.entry.genre,
      year: resolvedLookup.entry.year,
      hasCatalogMatch: true,
    };
  }

  const fallbackTitle = !isGenericHeader
    ? rawHeaderTitle
    : cleanFileNameFallback(rom.fileName) || 'Untitled GBA ROM';

  return {
    primaryTitle: fallbackTitle,
    secondaryRomTitle: null,
    gameCode: normalizedCode,
    genre: null,
    year: null,
    hasCatalogMatch: false,
  };
}

/**
 * Cleans a browser Gamepad.id string into a readable label without chopping mid-word.
 * - `library` variant preserves the full human-readable name (e.g. "DUALSHOCK 4 Wireless Controller").
 * - `hud` variant produces a compact word-boundary label suitable for the narrow in-game top bar.
 */
export function formatGamepadPillLabel(
  connected: boolean,
  rawName: string | null | undefined,
  variant: 'library' | 'hud',
): string {
  if (!connected) {
    return variant === 'library' ? 'No Pad' : 'Pad';
  }
  const cleaned = (rawName ?? '')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return 'Gamepad';
  if (variant === 'library') {
    return cleaned;
  }

  // Compact HUD label: trim boilerplate suffix cleanly on word boundaries, never mid-word.
  const compact = cleaned
    .replace(/\s+Wireless\s+Controller$/i, '')
    .replace(/\s+Controller$/i, '')
    .trim();
  return compact || cleaned;
}

/**
 * BIOS section state model:
 * - Missing BIOS: expanded onboarding card so setup is unmissable.
 * - Ready BIOS: collapsed by default into a compact single-line status row with on-demand expand.
 */
export interface BiosUiState {
  mode: 'missing' | 'ready';
  expanded: boolean;
  badgeText: string;
  sizeLabel: string;
  verifiedLabel: string;
  fileNameLabel: string;
  hashNote: string;
  settingsSummary: string;
  settingsActionLabel: string;
}

export class BiosCardController {
  private bios: Pick<BiosRecord, 'name' | 'size' | 'isOfficialHash'> | null = null;
  private expanded = false;

  setBios(bios: Pick<BiosRecord, 'name' | 'size' | 'isOfficialHash'> | null): BiosUiState {
    const wasMissing = this.bios === null;
    this.bios = bios ? { ...bios } : null;
    if (!bios) {
      this.expanded = true;
    } else if (wasMissing) {
      // Collapse immediately once BIOS becomes ready so games move above the fold.
      this.expanded = false;
    }
    return this.getState();
  }

  toggleExpanded(): BiosUiState {
    if (!this.bios) {
      this.expanded = true;
      return this.getState();
    }
    this.expanded = !this.expanded;
    return this.getState();
  }

  setExpanded(expanded: boolean): BiosUiState {
    this.expanded = this.bios ? expanded : true;
    return this.getState();
  }

  getState(): BiosUiState {
    if (!this.bios) {
      return {
        mode: 'missing',
        expanded: true,
        badgeText: 'Required',
        sizeLabel: '',
        verifiedLabel: '',
        fileNameLabel: '',
        hashNote: '',
        settingsSummary: 'No GBA BIOS loaded yet. Select a 16 KB BIOS file to play.',
        settingsActionLabel: 'Select BIOS File',
      };
    }

    const sizeLabel = formatBytes(this.bios.size);
    const verifiedLabel = this.bios.isOfficialHash ? 'Verified' : 'Custom';
    const hashNote = this.bios.isOfficialHash
      ? 'Verified official GBA BIOS SHA-256'
      : 'Custom / open-source BIOS loaded';

    return {
      mode: 'ready',
      expanded: this.expanded,
      badgeText: 'Ready',
      sizeLabel,
      verifiedLabel,
      fileNameLabel: `${this.bios.name} (${sizeLabel})`,
      hashNote,
      settingsSummary: `${this.bios.name} · ${sizeLabel} · ${verifiedLabel}`,
      settingsActionLabel: 'Replace BIOS',
    };
  }
}

export type LibraryOverflowActionId =
  | 'export-sav'
  | 'export-bundle'
  | 'import-sav'
  | 'restore-backup'
  | 'delete';

export interface LibraryOverflowMenuItem {
  id: LibraryOverflowActionId;
  label: string;
  danger?: boolean;
  title?: string;
}

export function buildLibraryOverflowItems(
  rom: Pick<RomMetadata, 'hasSave' | 'hasPreOverwriteBackup'>,
  restoreTitle?: string,
): LibraryOverflowMenuItem[] {
  const items: LibraryOverflowMenuItem[] = [];
  if (rom.hasSave) {
    items.push({
      id: 'export-sav',
      label: 'Export .sav',
      title: 'Download raw .sav backup',
    });
    items.push({
      id: 'export-bundle',
      label: 'Bundle (.zip)',
      title: 'Export .sav + save-meta.json + screenshot.png bundle',
    });
  }
  items.push({
    id: 'import-sav',
    label: 'Import .sav',
    title: 'Import raw .sav or save bundle .zip',
  });
  if (rom.hasPreOverwriteBackup) {
    items.push({
      id: 'restore-backup',
      label: 'Restore Prev .sav',
      title: restoreTitle || 'Restore previous .sav backup',
    });
  }
  items.push({
    id: 'delete',
    label: 'Delete',
    danger: true,
    title: 'Delete ROM and local save data',
  });
  return items;
}

export interface OverflowMenuRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface OverflowMenuViewport {
  width: number;
  height: number;
  safeTop?: number;
  safeRight?: number;
  safeBottom?: number;
  safeLeft?: number;
}

export interface OverflowMenuPosition {
  top: number;
  left: number;
  placement: 'below' | 'above';
}

/**
 * Computes fixed-viewport coordinates for a floating card overflow menu so it
 * never clips inside card borders, off screen edges, or beneath iOS safe-area insets.
 */
export function computeOverflowMenuPosition(
  triggerRect: OverflowMenuRect,
  menuSize: { width: number; height: number },
  viewport: OverflowMenuViewport,
): OverflowMenuPosition {
  const gap = 6;
  const edgeMargin = 10;
  const minLeft = (viewport.safeLeft ?? 0) + edgeMargin;
  const maxLeft = Math.max(
    minLeft,
    viewport.width - (viewport.safeRight ?? 0) - edgeMargin - menuSize.width,
  );
  const minTop = (viewport.safeTop ?? 0) + edgeMargin;
  const maxTop = Math.max(
    minTop,
    viewport.height - (viewport.safeBottom ?? 0) - edgeMargin - menuSize.height,
  );

  // Align menu's right edge with the trigger button's right edge, clamped within safe viewport bounds.
  const desiredLeft = triggerRect.right - menuSize.width;
  const left = Math.max(minLeft, Math.min(maxLeft, Math.round(desiredLeft)));

  const spaceBelow = viewport.height - (viewport.safeBottom ?? 0) - edgeMargin - triggerRect.bottom;
  const spaceAbove = triggerRect.top - ((viewport.safeTop ?? 0) + edgeMargin);

  let placement: 'below' | 'above' = 'below';
  let desiredTop = triggerRect.bottom + gap;

  if (spaceBelow < menuSize.height + gap && spaceAbove > spaceBelow) {
    placement = 'above';
    desiredTop = triggerRect.top - gap - menuSize.height;
  }

  const top = Math.max(minTop, Math.min(maxTop, Math.round(desiredTop)));
  return { top, left, placement };
}

export interface OverflowMenuState {
  openRomId: string | null;
}

export interface OverflowMenuControllerOptions {
  onChange?: (state: OverflowMenuState) => void;
}

/**
 * Manages the active card overflow menu (`⋯`):
 * - Ensures at most one menu is open at a time.
 * - Handles outside-tap dismissal, Escape key dismissal, and item-selection closure.
 */
export class LibraryOverflowMenuController {
  private openRomId: string | null = null;
  private readonly onChange?: (state: OverflowMenuState) => void;

  constructor(options: OverflowMenuControllerOptions = {}) {
    this.onChange = options.onChange;
  }

  getOpenRomId(): string | null {
    return this.openRomId;
  }

  isOpen(romId?: string): boolean {
    if (romId === undefined) return this.openRomId !== null;
    return this.openRomId === romId;
  }

  open(romId: string): boolean {
    if (this.openRomId === romId) return false;
    this.openRomId = romId;
    this.onChange?.({ openRomId: this.openRomId });
    return true;
  }

  close(): boolean {
    if (this.openRomId === null) return false;
    this.openRomId = null;
    this.onChange?.({ openRomId: null });
    return true;
  }

  toggle(romId: string): boolean {
    if (this.openRomId === romId) {
      this.close();
      return false;
    }
    this.open(romId);
    return true;
  }

  handleEscape(): boolean {
    return this.close();
  }

  handleOutsideInteraction(isInsideMenuOrTrigger: boolean): boolean {
    if (isInsideMenuOrTrigger) return false;
    return this.close();
  }

  selectAction(
    romId: string,
    actionId: LibraryOverflowActionId,
    handler: (romId: string, actionId: LibraryOverflowActionId) => void,
  ): void {
    this.close();
    handler(romId, actionId);
  }
}
