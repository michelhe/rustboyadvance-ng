import { describe, expect, it } from 'vitest';
import {
  buildDebugInfoZip,
  type CapturedDebugSnapshot,
  captureEmulatorDumpsBestEffort,
  type DebugEmulatorInspectable,
} from '../debugBundle';
import { DebugLogRing } from '../debugLog';
import { RollingReplayBuffer } from '../replayBuffer';

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  void writer.write(copy).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function parseZipEntries(zip: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder();
  const entries = new Map<string, Uint8Array>();

  // Locate EOCD
  let eocdOffset = -1;
  for (let i = zip.byteLength - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    expect(view.getUint32(pos, true)).toBe(0x02014b50);
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(zip.subarray(pos + 46, pos + 46 + nameLen));

    // Read local header
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawPayload = zip.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? await inflateRawBytes(rawPayload) : rawPayload;
    entries.set(name, data);

    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function makeFakeRgb(): Uint8Array {
  const rgb = new Uint8Array(240 * 160 * 3);
  for (let i = 0; i < rgb.length; i += 3) {
    rgb[i] = 0x22;
    rgb[i + 1] = 0x88;
    rgb[i + 2] = 0xcc;
  }
  return rgb;
}

describe('Debug Info ZIP bundle & crash auto-capture', () => {
  it('bundles manifest, states, inputs, dumps, PNG screenshots, logs, and README while strictly excluding ROM binary', async () => {
    const fakeEmulator: DebugEmulatorInspectable = {
      save_state: () => new Uint8Array([1, 2, 3, 4, 5]),
      export_backup: () => new Uint8Array([0xaa, 0xbb, 0xcc]),
      dump_cpu_registers_json: () => JSON.stringify({ r0: '0x00000001', r15: '0x080000c8' }),
      dump_ppu_registers_json: () => JSON.stringify({ DISPCNT: '0x0403', VCOUNT: 160 }),
      dump_apu_registers_json: () => JSON.stringify({ registers: { SOUNDCNT_X: '0x0080' } }),
      dump_state_text: () => '=== CPU ===\nr0=00000001\n',
      dump_iwram: () => new Uint8Array(32 * 1024),
      dump_ewram: () => new Uint8Array(256 * 1024),
      dump_vram: () => new Uint8Array(128 * 1024),
      dump_oam: () => new Uint8Array(1024),
      dump_palette_ram: () => new Uint8Array(1024),
      framebuffer_sha256: () => 'deadbeef'.repeat(8),
      get_framebuffer_rgb24: () => makeFakeRgb(),
    };

    const replay = new RollingReplayBuffer({ maxBytes: 16 * 1024 * 1024 });
    replay.recordKeyframe(new Uint8Array([9, 8, 7, 6]), 1.2, 1000);
    replay.recordFrameInput(0);
    replay.recordFrameInput(1 << 0);
    replay.recordScreenshot(makeFakeRgb(), 1032);

    const logs = new DebugLogRing();
    logs.logLifecycle('ROM launched');
    logs.logLifecycle('run_state: running -> background_suspended (reason=visibilitychange:hidden, rafCancelled=true, audio=suspended)');

    const snapshot: CapturedDebugSnapshot = {
      capturedAtIso: '2026-12-19T15:00:00.000Z',
      rom: {
        title: 'POKEMON EMERALD',
        gameCode: 'BPEE',
        sha256: '0123456789abcdef'.repeat(4),
        sizeBytes: 16 * 1024 * 1024,
      },
      env: {
        emulatorVersion: '0.2.0',
        gitSha: 'abc1234',
        userAgent: 'TestBrowser/1.0',
        platform: 'iPhone',
        viewportWidth: 852,
        viewportHeight: 393,
        devicePixelRatio: 3,
        orientation: 'landscape',
        standalonePwa: true,
        fullscreenActive: true,
        fullscreenPlatformMode: 'ios-immersive',
        gamepads: ['DualSense Wireless Controller'],
        sessionStartedAtIso: '2026-12-19T14:55:00.000Z',
      },
      replayStats: replay.getStats(),
      keyframes: [...replay.getKeyframes()],
      inputLog: replay.exportInputLog(),
      screenshots: [...replay.getScreenshots()],
      dumps: captureEmulatorDumpsBestEffort(fakeEmulator),
      logs: logs.getEntries(),
      crash: null,
      lifecycle: {
        runState: 'running',
        suspendCount: 1,
        resumeCount: 1,
        lastSuspendReason: 'visibilitychange:hidden',
        lastResumeReason: 'visibilitychange:visible',
        audioState: 'running',
      },
    };

    const zipBytes = await buildDebugInfoZip(snapshot);
    const entries = await parseZipEntries(zipBytes);
    const names = Array.from(entries.keys());

    // Required files present
    expect(names).toContain('manifest.json');
    expect(names).toContain('README.md');
    expect(names).toContain('states/start.state');
    expect(names).toContain('states/latest.state');
    expect(names).toContain('states/save.sav');
    expect(names).toContain('inputs.json');
    expect(names).toContain('dumps/cpu.json');
    expect(names).toContain('dumps/ppu.json');
    expect(names).toContain('dumps/apu.json');
    expect(names).toContain('dumps/summary.txt');
    expect(names).toContain('dumps/iwram.bin');
    expect(names).toContain('dumps/ewram.bin');
    expect(names).toContain('dumps/vram.bin');
    expect(names).toContain('dumps/oam.bin');
    expect(names).toContain('dumps/palette.bin');
    expect(names).toContain('screenshots/latest.png');
    expect(names).toContain('logs/console.json');

    // Strictly NO ROM binary included
    expect(names.some((n) => n.endsWith('.gba') || n.toLowerCase().includes('rom.bin'))).toBe(false);

    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    expect(manifest.rom.title).toBe('POKEMON EMERALD');
    expect(manifest.rom.gameCode).toBe('BPEE');
    expect(manifest.rom.sha256).toBe('0123456789abcdef'.repeat(4));
    expect(manifest.rom.romBinaryIncluded).toBe(false);
    expect(manifest.gitSha).toBe('abc1234');
    expect(manifest.lifecycle).toEqual({
      runState: 'running',
      suspendCount: 1,
      resumeCount: 1,
      lastSuspendReason: 'visibilitychange:hidden',
      lastResumeReason: 'visibilitychange:visible',
      audioState: 'running',
    });
    const consoleLogs = JSON.parse(new TextDecoder().decode(entries.get('logs/console.json')!)) as Array<{
      level: string;
      message: string;
    }>;
    expect(
      consoleLogs.some(
        (l) =>
          l.level === 'lifecycle' &&
          l.message.includes('run_state: running -> background_suspended'),
      ),
    ).toBe(true);

    // PNG header valid
    const latestPng = entries.get('screenshots/latest.png')!;
    expect(Array.from(latestPng.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

    // README contains CLI replay command and privacy notice
    const readme = new TextDecoder().decode(entries.get('README.md')!);
    expect(readme).toContain('gba-inspect');
    expect(readme).toContain('--state states/start.state');
    expect(readme).toContain('--inputs inputs.json');
    expect(readme).toContain('No ROM binary is included');
  });

  it('preserves pre-crash replay buffer and crash metadata when WASM emulator is poisoned after panic', async () => {
    const poisonedEmulator = new Proxy({} as DebugEmulatorInspectable, {
      get() {
        return () => {
          throw new Error('RuntimeError: unreachable executed (WASM panicked)');
        };
      },
    });

    const dumps = captureEmulatorDumpsBestEffort(poisonedEmulator);
    expect(dumps.latestState).toBeNull();
    expect(dumps.captureErrors.length).toBeGreaterThan(0);

    const replay = new RollingReplayBuffer();
    replay.recordKeyframe(new Uint8Array([42, 43, 44]), 1.0, 500);
    replay.recordFrameInput(0x0001);
    replay.recordFrameInput(0x0010);

    const logs = new DebugLogRing();
    logs.recordCrash({
      kind: 'wasm-panic',
      message: 'WASM panic at core/src/cpu.rs:123: index out of bounds',
      frameIndex: 1,
      timestampIso: '2026-12-19T15:01:00.000Z',
    });

    const zipBytes = await buildDebugInfoZip({
      capturedAtIso: '2026-12-19T15:01:00.000Z',
      rom: { title: 'TEST', gameCode: 'TEST', sha256: 'abcd'.repeat(16), sizeBytes: 1024 },
      env: {
        emulatorVersion: '0.2.0',
        gitSha: 'abc1234',
        userAgent: 'Test',
        platform: 'Linux',
        viewportWidth: 1280,
        viewportHeight: 720,
        devicePixelRatio: 1,
        orientation: 'landscape',
        standalonePwa: false,
        fullscreenActive: false,
        fullscreenPlatformMode: 'native',
        gamepads: [],
        sessionStartedAtIso: '2026-12-19T15:00:00.000Z',
      },
      replayStats: replay.getStats(),
      keyframes: [...replay.getKeyframes()],
      inputLog: replay.exportInputLog(),
      screenshots: [],
      dumps,
      logs: logs.getEntries(),
      crash: logs.getLastCrash(),
    });

    const entries = await parseZipEntries(zipBytes);
    expect(entries.has('states/start.state')).toBe(true);
    expect(entries.has('inputs.json')).toBe(true);
    expect(entries.has('logs/console.json')).toBe(true);

    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!));
    expect(manifest.crash.kind).toBe('wasm-panic');
    expect(manifest.crash.frameIndex).toBe(1);
    expect(manifest.captureErrors.length).toBeGreaterThan(0);
  });
});
