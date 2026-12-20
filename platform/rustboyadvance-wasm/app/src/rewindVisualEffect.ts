export const DEFAULT_REWIND_VISUAL_EFFECT = true;

export const REWIND_BEZEL_EFFECT_CLASS = 'screen-bezel--rewinding';
export const REWIND_CANVAS_EFFECT_CLASS = 'gba-screen--rewinding';
export const REWIND_OVERLAY_EFFECT_CLASS = 'rewind-effect-overlay--active';

export interface ClassListLike {
  toggle(token: string, force?: boolean): boolean | void;
}

export interface ElementClassTarget {
  classList: ClassListLike;
}

export interface RewindVisualEffectTargets {
  bezel: ElementClassTarget;
  canvas?: ElementClassTarget | null;
  overlay?: ElementClassTarget | null;
}

export type RewindVisualResetReason =
  | 'commit'
  | 'abort'
  | 'stop'
  | 'pause'
  | 'menu'
  | 'crash'
  | 'load-state'
  | 'import-save'
  | 'soft-reset'
  | 'blur'
  | 'visibility-hidden'
  | 'pagehide'
  | 'freeze'
  | 'beforeunload'
  | 'orientationchange'
  | 'gamepad-disconnect'
  | 'pointer-cancel'
  | 'settings-disabled';

export interface RewindVisualEffectState {
  active: boolean;
  rewindEnabled: boolean;
  effectEnabled: boolean;
  rewinding: boolean;
  lastResetReason: RewindVisualResetReason | null;
}

export interface RewindVisualEffectOptions {
  rewindEnabled?: boolean;
  effectEnabled?: boolean;
  onChange?: (state: RewindVisualEffectState, prevActive: boolean) => void;
}

export function normalizeRewindVisualEffect(raw: unknown): boolean {
  return typeof raw === 'boolean' ? raw : DEFAULT_REWIND_VISUAL_EFFECT;
}

/**
 * Pure presentation-layer controller for the Sands of Time black-and-white rewind effect.
 *
 * Contract:
 * - Synchronizes CSS classes on `#screen-bezel`, `#gba-screen`, and `#rewind-effect-overlay`
 *   atomically so the monochrome filter and subtle radial vignette fade in/out in lockstep.
 * - Never touches emulator state, WASM memory, framebuffer RGB/RGB565 pixels, `ImageData`,
 *   or `RollingReplayBuffer`.
 * - Active iff `rewindEnabled && effectEnabled && rewinding`.
 * - Avoids redundant DOM class writes during 60 FPS ticks when active state is unchanged,
 *   while `reset()` unconditionally enforces the cleared DOM state so B&W can never get stuck.
 */
export class RewindVisualEffectController {
  private readonly targets: RewindVisualEffectTargets;
  private readonly onChange?: (state: RewindVisualEffectState, prevActive: boolean) => void;

  private rewindEnabled: boolean;
  private effectEnabled: boolean;
  private rewinding = false;
  private active = false;
  private lastResetReason: RewindVisualResetReason | null = null;

  constructor(
    targets: RewindVisualEffectTargets,
    options: RewindVisualEffectOptions = {},
  ) {
    this.targets = targets;
    this.rewindEnabled = options.rewindEnabled ?? true;
    this.effectEnabled = options.effectEnabled ?? DEFAULT_REWIND_VISUAL_EFFECT;
    this.onChange = options.onChange;
    this.applyDomClasses(false);
  }

  isActive(): boolean {
    return this.active;
  }

  getState(): RewindVisualEffectState {
    return {
      active: this.active,
      rewindEnabled: this.rewindEnabled,
      effectEnabled: this.effectEnabled,
      rewinding: this.rewinding,
      lastResetReason: this.lastResetReason,
    };
  }

  setRewindEnabled(enabled: boolean): boolean {
    return this.sync({ rewindEnabled: enabled });
  }

  setEffectEnabled(enabled: boolean): boolean {
    return this.sync({ effectEnabled: enabled });
  }

  setRewinding(rewinding: boolean): boolean {
    return this.sync({ rewinding });
  }

  /**
   * Atomically updates one or more inputs and syncs DOM classes if the effective
   * visual state changed.
   */
  sync(patch: {
    rewindEnabled?: boolean;
    effectEnabled?: boolean;
    rewinding?: boolean;
  }): boolean {
    const prevActive = this.active;
    if (patch.rewindEnabled !== undefined) {
      this.rewindEnabled = patch.rewindEnabled;
    }
    if (patch.effectEnabled !== undefined) {
      this.effectEnabled = patch.effectEnabled;
    }
    if (patch.rewinding !== undefined) {
      this.rewinding = patch.rewinding;
    }

    const nextActive = this.rewindEnabled && this.effectEnabled && this.rewinding;
    if (nextActive && this.lastResetReason !== null) {
      this.lastResetReason = null;
    } else if (!nextActive && prevActive && (!this.rewindEnabled || !this.effectEnabled)) {
      this.lastResetReason = 'settings-disabled';
    }

    this.active = nextActive;
    if (nextActive !== prevActive) {
      this.applyDomClasses(nextActive);
      this.onChange?.(this.getState(), prevActive);
    }
    return this.active;
  }

  /**
   * Hard-resets rewinding visual state to inactive and unconditionally enforces
   * removal of all rewind visual CSS classes so the screen can never remain stuck in B&W.
   */
  reset(reason: RewindVisualResetReason = 'abort'): boolean {
    const prevActive = this.active;
    this.rewinding = false;
    this.active = false;
    this.lastResetReason = reason;
    this.applyDomClasses(false);
    if (prevActive) {
      this.onChange?.(this.getState(), prevActive);
    }
    return false;
  }

  private applyDomClasses(active: boolean): void {
    this.targets.bezel.classList.toggle(REWIND_BEZEL_EFFECT_CLASS, active);
    this.targets.canvas?.classList.toggle(REWIND_CANVAS_EFFECT_CLASS, active);
    this.targets.overlay?.classList.toggle(REWIND_OVERLAY_EFFECT_CLASS, active);
  }
}
