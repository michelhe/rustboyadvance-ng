import type { CrashMetadata, DebugLogEntry } from './debugLog';
import { GBA_NATIVE_HEIGHT, GBA_NATIVE_WIDTH } from './fullscreenController';
import { encodeRgb24ToPng } from './pngEncoder';
import type { ReplayBufferStats, ReplayInputLogJson, ReplayKeyframe, ReplayScreenshotSample } from './replayBuffer';
import { buildZipArchive, type ZipEntryInput } from './zipBuilder';

export interface DebugEmulatorInspectable {
  save_state(): Uint8Array;
  export_backup(): Uint8Array | undefined;
  dump_cpu_registers_json(): string;
  dump_ppu_registers_json(): string;
  dump_apu_registers_json(): string;
  dump_state_text(): string;
  dump_iwram(): Uint8Array;
  dump_ewram(): Uint8Array;
  dump_vram(): Uint8Array;
  dump_oam(): Uint8Array;
  dump_palette_ram(): Uint8Array;
  framebuffer_sha256(): string;
  get_framebuffer_rgb24(): Uint8Array;
}

export interface DebugRomMetadata {
  title: string;
  gameCode: string;
  sha256: string | null;
  sizeBytes: number;
}

export interface DebugEnvironmentInfo {
  emulatorVersion: string;
  gitSha: string;
  userAgent: string;
  platform: string;
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
  orientation: 'landscape' | 'portrait';
  standalonePwa: boolean;
  fullscreenActive: boolean;
  fullscreenPlatformMode: string;
  gamepads: string[];
  sessionStartedAtIso: string;
}

export interface CapturedEmulatorDumps {
  latestState: Uint8Array | null;
  saveBackup: Uint8Array | null;
  cpuJson: string | null;
  ppuJson: string | null;
  apuJson: string | null;
  summaryText: string | null;
  iwram: Uint8Array | null;
  ewram: Uint8Array | null;
  vram: Uint8Array | null;
  oam: Uint8Array | null;
  palette: Uint8Array | null;
  framebufferSha256: string | null;
  latestRgb24: Uint8Array | null;
  captureErrors: string[];
}

export interface DebugLifecycleInfo {
  runState: string;
  suspendCount: number;
  resumeCount: number;
  lastSuspendReason: string | null;
  lastResumeReason: string | null;
  audioState: string;
}

export interface CapturedDebugSnapshot {
  capturedAtIso: string;
  rom: DebugRomMetadata | null;
  env: DebugEnvironmentInfo;
  replayStats: ReplayBufferStats;
  keyframes: ReplayKeyframe[];
  inputLog: ReplayInputLogJson | null;
  screenshots: ReplayScreenshotSample[];
  dumps: CapturedEmulatorDumps;
  logs: DebugLogEntry[];
  crash: CrashMetadata | null;
  lifecycle?: DebugLifecycleInfo | null;
}

const MAX_INTERMEDIATE_KEYFRAMES_BYTES = 12 * 1024 * 1024;
const MAX_ZIP_SCREENSHOTS = 40;

function tryCapture<T>(label: string, fn: () => T, errors: string[]): T | null {
  try {
    return fn();
  } catch (err) {
    errors.push(`${label}: ${String(err)}`);
    return null;
  }
}

/**
 * Best-effort live inspection of the emulator. If WASM has panicked or frozen,
 * each read is individually guarded so partial dumps and pre-crash replay data
 * are always preserved cleanly.
 */
export function captureEmulatorDumpsBestEffort(
  emulator: DebugEmulatorInspectable | null,
): CapturedEmulatorDumps {
  const captureErrors: string[] = [];
  if (!emulator) {
    return {
      latestState: null,
      saveBackup: null,
      cpuJson: null,
      ppuJson: null,
      apuJson: null,
      summaryText: null,
      iwram: null,
      ewram: null,
      vram: null,
      oam: null,
      palette: null,
      framebufferSha256: null,
      latestRgb24: null,
      captureErrors,
    };
  }

  return {
    latestState: tryCapture('save_state', () => emulator.save_state(), captureErrors),
    saveBackup: tryCapture('export_backup', () => emulator.export_backup() ?? null, captureErrors),
    cpuJson: tryCapture('dump_cpu', () => emulator.dump_cpu_registers_json(), captureErrors),
    ppuJson: tryCapture('dump_ppu', () => emulator.dump_ppu_registers_json(), captureErrors),
    apuJson: tryCapture('dump_apu', () => emulator.dump_apu_registers_json(), captureErrors),
    summaryText: tryCapture('dump_summary', () => emulator.dump_state_text(), captureErrors),
    iwram: tryCapture('dump_iwram', () => emulator.dump_iwram(), captureErrors),
    ewram: tryCapture('dump_ewram', () => emulator.dump_ewram(), captureErrors),
    vram: tryCapture('dump_vram', () => emulator.dump_vram(), captureErrors),
    oam: tryCapture('dump_oam', () => emulator.dump_oam(), captureErrors),
    palette: tryCapture('dump_palette', () => emulator.dump_palette_ram(), captureErrors),
    framebufferSha256: tryCapture('framebuffer_sha256', () => emulator.framebuffer_sha256(), captureErrors),
    latestRgb24: tryCapture('get_framebuffer_rgb24', () => emulator.get_framebuffer_rgb24(), captureErrors),
    captureErrors,
  };
}

export function buildDebugReadme(snapshot: CapturedDebugSnapshot): string {
  const romTitle = snapshot.rom?.title ?? 'Unknown ROM';
  const romCode = snapshot.rom?.gameCode ?? '----';
  const romSha = snapshot.rom?.sha256 ?? '(unavailable)';
  const finalHash = snapshot.dumps.framebufferSha256 ?? '(unavailable)';
  const frameCount = snapshot.inputLog?.frameCount ?? 0;

  return `# RustBoyAdvance Debug & Deterministic Replay Bundle

## Contents
- \`manifest.json\`: Emulator build version, git SHA, ROM metadata (title, game code, SHA-256), device/viewport/gamepad info, replay buffer metrics, and crash metadata.
- \`states/start.state\`: Full emulator state snapshot at the start of the rolling replay window.
- \`states/latest.state\`: Emulator state snapshot at capture/crash time (when reachable).
- \`states/save.sav\`: Cartridge backup RAM (if present).
- \`inputs.json\`: Frame-indexed RLE input log (${frameCount} frames) starting from \`states/start.state\`.
- \`dumps/\`: CPU, PPU, and APU register dumps (\`cpu.json\`, \`ppu.json\`, \`apu.json\`, \`summary.txt\`) plus raw memory dumps (\`iwram.bin\`, \`ewram.bin\`, \`vram.bin\`, \`oam.bin\`, \`palette.bin\`).
- \`screenshots/\`: \`latest.png\` plus sampled PNG frames across the rolling replay window.
- \`logs/console.json\`: Bounded console, lifecycle, and error/panic ring buffer.

## Privacy Notice
- **No ROM binary is included.** Only ROM title (\`${romTitle}\`), game code (\`${romCode}\`), and SHA-256 (\`${romSha}\`) are recorded.
- **Included private game data:** Cartridge \`.sav\` backup (\`states/save.sav\`) and emulator RAM snapshots (\`states/*.state\`, \`dumps/*.bin\`) are included. Review before sharing publicly.

## Deterministic Replay (CLI / AI Agent)
Run the headless replay harness from the repository root with your local matching ROM and GBA BIOS:

\`\`\`bash
cargo run --release -p gba-inspect -- \\
  --rom /path/to/matching.gba \\
  --bios /path/to/gba_bios.bin \\
  --state states/start.state \\
  --inputs inputs.json \\
  --dump-png replayed_final.png \\
  --dump-state
\`\`\`

Verify the printed \`FRAMEBUFFER_SHA256=...\` matches the captured hash:
- Expected final framebuffer SHA-256: \`${finalHash}\`
`;
}

export function buildDebugZipFileName(rom: DebugRomMetadata | null, now = new Date()): string {
  const safeCode = (rom?.gameCode || 'debug').replace(/[^A-Za-z0-9_-]+/g, '') || 'debug';
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `rustboyadvance-debug-${safeCode}-${stamp}.zip`;
}

/**
 * Serializes a `CapturedDebugSnapshot` into a bounded, valid ZIP archive.
 * Strictly never includes any ROM binary data.
 */
export async function buildDebugInfoZip(snapshot: CapturedDebugSnapshot): Promise<Uint8Array> {
  const entries: ZipEntryInput[] = [];

  const manifest = {
    schemaVersion: 1,
    emulatorVersion: snapshot.env.emulatorVersion,
    gitSha: snapshot.env.gitSha,
    capturedAtIso: snapshot.capturedAtIso,
    sessionStartedAtIso: snapshot.env.sessionStartedAtIso,
    rom: snapshot.rom
      ? {
          title: snapshot.rom.title,
          gameCode: snapshot.rom.gameCode,
          sha256: snapshot.rom.sha256,
          sizeBytes: snapshot.rom.sizeBytes,
          romBinaryIncluded: false,
        }
      : null,
    environment: {
      userAgent: snapshot.env.userAgent,
      platform: snapshot.env.platform,
      viewportWidth: snapshot.env.viewportWidth,
      viewportHeight: snapshot.env.viewportHeight,
      devicePixelRatio: snapshot.env.devicePixelRatio,
      orientation: snapshot.env.orientation,
      standalonePwa: snapshot.env.standalonePwa,
      fullscreenActive: snapshot.env.fullscreenActive,
      fullscreenPlatformMode: snapshot.env.fullscreenPlatformMode,
    },
    gamepads: snapshot.env.gamepads,
    replay: {
      ...snapshot.replayStats,
      finalFramebufferSha256: snapshot.dumps.framebufferSha256,
    },
    lifecycle: snapshot.lifecycle ?? null,
    crash: snapshot.crash,
    captureErrors: snapshot.dumps.captureErrors,
  };

  entries.push({
    name: 'manifest.json',
    data: JSON.stringify(manifest, null, 2),
  });

  entries.push({
    name: 'README.md',
    data: buildDebugReadme(snapshot),
  });

  // States: start.state, latest.state, bounded intermediate keyframes, save.sav
  if (snapshot.keyframes.length > 0) {
    entries.push({
      name: 'states/start.state',
      data: snapshot.keyframes[0].stateBytes,
    });

    let intermediateBytes = 0;
    for (let i = 1; i < snapshot.keyframes.length; i++) {
      const kf = snapshot.keyframes[i];
      if (intermediateBytes + kf.stateBytes.byteLength > MAX_INTERMEDIATE_KEYFRAMES_BYTES) {
        break;
      }
      entries.push({
        name: `states/keyframe_${String(kf.frameIndex).padStart(6, '0')}.state`,
        data: kf.stateBytes,
      });
      intermediateBytes += kf.stateBytes.byteLength;
    }
  }

  if (snapshot.dumps.latestState) {
    entries.push({
      name: 'states/latest.state',
      data: snapshot.dumps.latestState,
    });
  }

  if (snapshot.dumps.saveBackup) {
    entries.push({
      name: 'states/save.sav',
      data: snapshot.dumps.saveBackup,
    });
  }

  if (snapshot.inputLog) {
    entries.push({
      name: 'inputs.json',
      data: JSON.stringify(snapshot.inputLog, null, 2),
    });
  }

  // Register & memory dumps
  if (snapshot.dumps.cpuJson) {
    entries.push({ name: 'dumps/cpu.json', data: snapshot.dumps.cpuJson });
  }
  if (snapshot.dumps.ppuJson) {
    entries.push({ name: 'dumps/ppu.json', data: snapshot.dumps.ppuJson });
  }
  if (snapshot.dumps.apuJson) {
    entries.push({ name: 'dumps/apu.json', data: snapshot.dumps.apuJson });
  }
  if (snapshot.dumps.summaryText) {
    entries.push({ name: 'dumps/summary.txt', data: snapshot.dumps.summaryText });
  }
  if (snapshot.dumps.iwram) {
    entries.push({ name: 'dumps/iwram.bin', data: snapshot.dumps.iwram });
  }
  if (snapshot.dumps.ewram) {
    entries.push({ name: 'dumps/ewram.bin', data: snapshot.dumps.ewram });
  }
  if (snapshot.dumps.vram) {
    entries.push({ name: 'dumps/vram.bin', data: snapshot.dumps.vram });
  }
  if (snapshot.dumps.oam) {
    entries.push({ name: 'dumps/oam.bin', data: snapshot.dumps.oam });
  }
  if (snapshot.dumps.palette) {
    entries.push({ name: 'dumps/palette.bin', data: snapshot.dumps.palette });
  }

  // Screenshots (PNGs are already compressed; store without double-deflating)
  if (snapshot.dumps.latestRgb24 && snapshot.dumps.latestRgb24.byteLength === GBA_NATIVE_WIDTH * GBA_NATIVE_HEIGHT * 3) {
    const latestPng = await encodeRgb24ToPng(
      snapshot.dumps.latestRgb24,
      GBA_NATIVE_WIDTH,
      GBA_NATIVE_HEIGHT,
    );
    entries.push({ name: 'screenshots/latest.png', data: latestPng, compress: false });
  }

  const shots = snapshot.screenshots;
  const stride = shots.length > MAX_ZIP_SCREENSHOTS ? Math.ceil(shots.length / MAX_ZIP_SCREENSHOTS) : 1;
  for (let i = 0; i < shots.length; i += stride) {
    const sample = shots[i];
    if (sample.rgb24.byteLength !== GBA_NATIVE_WIDTH * GBA_NATIVE_HEIGHT * 3) continue;
    const png = await encodeRgb24ToPng(sample.rgb24, GBA_NATIVE_WIDTH, GBA_NATIVE_HEIGHT);
    entries.push({
      name: `screenshots/frame_${String(sample.frameIndex).padStart(6, '0')}.png`,
      data: png,
      compress: false,
    });
  }

  // Logs
  entries.push({
    name: 'logs/console.json',
    data: JSON.stringify(snapshot.logs, null, 2),
  });

  return buildZipArchive(entries, new Date(snapshot.capturedAtIso));
}
