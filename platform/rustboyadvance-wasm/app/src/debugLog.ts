export type DebugLogLevel = 'log' | 'warn' | 'error' | 'lifecycle' | 'crash';

export interface DebugLogEntry {
  timestampIso: string;
  level: DebugLogLevel;
  message: string;
}

export interface CrashMetadata {
  kind: 'wasm-panic' | 'emulator-error' | 'window-error' | 'unhandled-rejection';
  message: string;
  stack?: string;
  frameIndex: number | null;
  timestampIso: string;
}

function formatArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.stack || `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

export class DebugLogRing {
  private readonly maxEntries: number;
  private entries: DebugLogEntry[] = [];
  private lastCrash: CrashMetadata | null = null;
  private installed = false;
  private origLog: typeof console.log | null = null;
  private origWarn: typeof console.warn | null = null;
  private origError: typeof console.error | null = null;

  constructor(maxEntries = 500) {
    this.maxEntries = Math.max(20, maxEntries);
  }

  installConsoleCapture(): void {
    if (this.installed) return;
    this.installed = true;
    this.origLog = console.log.bind(console);
    this.origWarn = console.warn.bind(console);
    this.origError = console.error.bind(console);

    console.log = (...args: unknown[]) => {
      this.push('log', args.map(formatArg).join(' '));
      this.origLog?.(...args);
    };
    console.warn = (...args: unknown[]) => {
      this.push('warn', args.map(formatArg).join(' '));
      this.origWarn?.(...args);
    };
    console.error = (...args: unknown[]) => {
      this.push('error', args.map(formatArg).join(' '));
      this.origError?.(...args);
    };
  }

  uninstallConsoleCapture(): void {
    if (!this.installed) return;
    if (this.origLog) console.log = this.origLog;
    if (this.origWarn) console.warn = this.origWarn;
    if (this.origError) console.error = this.origError;
    this.installed = false;
  }

  push(level: DebugLogLevel, message: string): void {
    const clipped = message.length > 2000 ? `${message.slice(0, 2000)}…` : message;
    this.entries.push({
      timestampIso: new Date().toISOString(),
      level,
      message: clipped,
    });
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
  }

  logLifecycle(message: string): void {
    this.push('lifecycle', message);
  }

  recordCrash(crash: CrashMetadata): void {
    this.lastCrash = crash;
    this.push(
      'crash',
      `[${crash.kind}] frame=${crash.frameIndex ?? 'n/a'} ${crash.message}${crash.stack ? `\n${crash.stack}` : ''}`,
    );
  }

  getLastCrash(): CrashMetadata | null {
    return this.lastCrash ? { ...this.lastCrash } : null;
  }

  clearCrash(): void {
    this.lastCrash = null;
  }

  getEntries(): DebugLogEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  clear(): void {
    this.entries = [];
    this.lastCrash = null;
  }
}
