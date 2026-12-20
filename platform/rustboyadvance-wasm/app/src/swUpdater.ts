export const DEFAULT_UPDATE_CHECK_THROTTLE_MS = 60_000;

export type UpdateCheckStatus =
  | 'up-to-date'
  | 'update-found'
  | 'update-ready'
  | 'throttled'
  | 'unsupported'
  | 'error';

export interface ServiceWorkerRegistrationLike {
  installing?: unknown | null;
  waiting?: unknown | null;
  update(): Promise<unknown>;
}

export interface ServiceWorkerContainerLike {
  readonly controller: unknown | null;
  register(
    scriptURL: string,
    options?: RegistrationOptions,
  ): Promise<ServiceWorkerRegistrationLike>;
  addEventListener(type: 'controllerchange', listener: () => void): void;
  removeEventListener(type: 'controllerchange', listener: () => void): void;
}

export interface DocumentVisibilityLike {
  readonly readyState?: string;
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface WindowLifecycleLike {
  addEventListener(
    type: 'load' | 'focus',
    listener: () => void,
    options?: { once?: boolean },
  ): void;
  removeEventListener(type: 'load' | 'focus', listener: () => void): void;
}

export interface ServiceWorkerUpdaterOptions {
  scriptUrl?: string;
  scope?: string;
  throttleMs?: number;
  serviceWorker: ServiceWorkerContainerLike | null;
  doc: DocumentVisibilityLike;
  win: WindowLifecycleLike;
  now?: () => number;
  isPlaying: () => boolean;
  onReload: () => void;
  onUpdateReady: () => void;
  onError?: (err: unknown) => void;
}

export function formatBuildStamp(version: string, gitSha: string): string {
  const cleanVersion = version.trim() || '0.0.0';
  const cleanSha = gitSha.trim();
  return cleanSha ? `Build v${cleanVersion} (${cleanSha})` : `Build v${cleanVersion}`;
}

export class ServiceWorkerUpdater {
  private readonly scriptUrl: string;
  private readonly scope: string;
  private readonly throttleMs: number;
  private readonly sw: ServiceWorkerContainerLike | null;
  private readonly doc: DocumentVisibilityLike;
  private readonly win: WindowLifecycleLike;
  private readonly now: () => number;
  private readonly isPlaying: () => boolean;
  private readonly onReload: () => void;
  private readonly onUpdateReady: () => void;
  private readonly onError?: (err: unknown) => void;

  private started = false;
  private registration: ServiceWorkerRegistrationLike | null = null;
  private registerPromise: Promise<ServiceWorkerRegistrationLike | null> | null = null;
  private hadController = false;
  private lastCheckAt: number | null = null;
  private checkInFlight: Promise<UpdateCheckStatus> | null = null;
  private updateReady = false;
  private reloading = false;

  constructor(options: ServiceWorkerUpdaterOptions) {
    this.scriptUrl = options.scriptUrl ?? './sw.js';
    this.scope = options.scope ?? './';
    this.throttleMs = options.throttleMs ?? DEFAULT_UPDATE_CHECK_THROTTLE_MS;
    this.sw = options.serviceWorker;
    this.doc = options.doc;
    this.win = options.win;
    this.now = options.now ?? (() => Date.now());
    this.isPlaying = options.isPlaying;
    this.onReload = options.onReload;
    this.onUpdateReady = options.onUpdateReady;
    this.onError = options.onError;
  }

  start(): void {
    if (this.started || !this.sw) return;
    this.started = true;
    // Snapshot controller state before register() so first-ever install claim does not reload.
    this.hadController = this.sw.controller !== null;

    this.sw.addEventListener('controllerchange', this.handleControllerChange);
    this.doc.addEventListener('visibilitychange', this.handleVisibilityChange);
    this.win.addEventListener('focus', this.handleFocus);

    if (this.doc.readyState === 'complete' || this.doc.readyState === undefined) {
      void this.registerNow();
    } else {
      this.win.addEventListener('load', this.handleLoad, { once: true });
    }
  }

  destroy(): void {
    if (!this.started) return;
    this.started = false;
    this.sw?.removeEventListener('controllerchange', this.handleControllerChange);
    this.doc.removeEventListener('visibilitychange', this.handleVisibilityChange);
    this.win.removeEventListener('focus', this.handleFocus);
    this.win.removeEventListener('load', this.handleLoad);
  }

  isUpdateReady(): boolean {
    return this.updateReady;
  }

  applyPendingUpdate(): boolean {
    if (this.reloading) return false;
    this.triggerReload();
    return true;
  }

  async checkForUpdate(options: { force?: boolean } = {}): Promise<UpdateCheckStatus> {
    if (!this.sw) return 'unsupported';
    if (this.updateReady) return 'update-ready';
    if (this.checkInFlight) return this.checkInFlight;

    const force = options.force === true;
    if (!force && this.lastCheckAt !== null && this.now() - this.lastCheckAt < this.throttleMs) {
      return 'throttled';
    }

    let reg = this.registration;
    if (!reg) {
      if (!force) {
        return 'throttled';
      }
      reg = await this.registerNow();
      if (!reg) return 'error';
    }

    const activeReg = reg;
    const run = (async (): Promise<UpdateCheckStatus> => {
      this.lastCheckAt = this.now();
      try {
        await activeReg.update();
      } catch (err) {
        this.onError?.(err);
        return 'error';
      } finally {
        this.checkInFlight = null;
      }
      if (this.updateReady) return 'update-ready';
      if (activeReg.installing || activeReg.waiting) return 'update-found';
      return 'up-to-date';
    })();

    this.checkInFlight = run;
    return run;
  }

  private registerNow(): Promise<ServiceWorkerRegistrationLike | null> {
    if (this.registration) return Promise.resolve(this.registration);
    if (this.registerPromise) return this.registerPromise;
    if (!this.sw) return Promise.resolve(null);

    const promise = this.sw
      .register(this.scriptUrl, { scope: this.scope, updateViaCache: 'none' })
      .then((reg) => {
        this.registration = reg;
        this.lastCheckAt = this.now();
        return reg;
      })
      .catch((err) => {
        this.onError?.(err);
        this.registerPromise = null;
        return null;
      });

    this.registerPromise = promise;
    return promise;
  }

  private triggerReload(): void {
    if (this.reloading) return;
    this.reloading = true;
    this.onReload();
  }

  private readonly handleLoad = (): void => {
    void this.registerNow();
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.doc.visibilityState === 'visible') {
      void this.checkForUpdate({ force: false });
    }
  };

  private readonly handleFocus = (): void => {
    if (this.doc.visibilityState === 'visible') {
      void this.checkForUpdate({ force: false });
    }
  };

  private readonly handleControllerChange = (): void => {
    if (!this.hadController) {
      this.hadController = this.sw?.controller !== null;
      return;
    }
    if (this.reloading) return;
    this.updateReady = true;
    if (this.isPlaying()) {
      this.onUpdateReady();
      return;
    }
    this.triggerReload();
  };
}
