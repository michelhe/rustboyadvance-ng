import { describe, expect, it } from 'vitest';
import { SaveRollbackCoordinator, type SaveSyncEmulatorLike } from '../saveSync';
import { MemoryStorage } from '../storage';

function makeFakeSaveEmulator(initial: Uint8Array | null): SaveSyncEmulatorLike & {
  ram: Uint8Array | null;
  dirty: boolean;
} {
  return {
    ram: initial ? initial.slice() : null,
    dirty: false,
    has_backup() {
      return this.ram !== null;
    },
    is_backup_dirty() {
      return this.dirty;
    },
    clear_backup_dirty() {
      this.dirty = false;
    },
    export_backup() {
      return this.ram ? this.ram.slice() : undefined;
    },
  };
}

describe('SaveRollbackCoordinator (.sav rollback & IndexedDB serialization)', () => {
  it('rolls back IndexedDB to pre-save bytes when rewinding past an abandoned future in-game save', async () => {
    const storage = new MemoryStorage();
    const romId = 'BPEE:1234';
    const initialSave = new Uint8Array([0x11, 0x22, 0x33, 0x44]);
    await storage.putSave(romId, initialSave);

    const emu = makeFakeSaveEmulator(initialSave);
    const coord = new SaveRollbackCoordinator(storage);
    coord.beginSession(romId, initialSave, initialSave);

    // Player saves in-game during the future timeline -> auto-save writes to IndexedDB.
    emu.ram = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
    emu.dirty = true;
    const flush = coord.flushDirtySync(emu);
    expect(flush.queued).toBe(true);
    await flush.done;

    const futureStored = await storage.getSave(romId);
    expect(Array.from(new Uint8Array(futureStored!.bytes))).toEqual([0xaa, 0xbb, 0xcc, 0xdd]);

    // Player rewinds past that save -> emulator backup RAM is restored to initialSave.
    emu.ram = initialSave.slice();
    emu.dirty = false;
    const { result, done } = coord.syncAfterRewindCommit(emu);
    expect(result.action).toBe('restored');
    await done;

    // IndexedDB must now match the rolled-back pre-save bytes!
    const rolledBack = await storage.getSave(romId);
    expect(Array.from(new Uint8Array(rolledBack!.bytes))).toEqual([0x11, 0x22, 0x33, 0x44]);
  });

  it('deletes the abandoned IndexedDB save when a brand-new game rewinds before its first-ever save', async () => {
    const storage = new MemoryStorage();
    const romId = 'NEWGAME:0001';
    const blankRam = new Uint8Array([0xff, 0xff, 0xff, 0xff]);

    const emu = makeFakeSaveEmulator(blankRam);
    const coord = new SaveRollbackCoordinator(storage);
    coord.beginSession(romId, null, blankRam);

    // Player makes their first-ever in-game save -> auto-save persists it.
    emu.ram = new Uint8Array([0x42, 0x43, 0xff, 0xff]);
    emu.dirty = true;
    await coord.flushDirtySync(emu).done;
    expect(await storage.getSave(romId)).not.toBeNull();

    // Player rewinds back before the first-ever save (cartridge RAM is blank again).
    emu.ram = blankRam.slice();
    emu.dirty = false;
    const { result, done } = coord.syncAfterRewindCommit(emu);
    expect(result.action).toBe('deleted');
    await done;

    // IndexedDB save record must be cleanly removed so the abandoned save does not linger.
    expect(await storage.getSave(romId)).toBeNull();
  });

  it('skips redundant IndexedDB writes when rewind lands on a frame with identical backup bytes', async () => {
    const storage = new MemoryStorage();
    const romId = 'SAME:9999';
    const saved = new Uint8Array([1, 2, 3, 4]);
    await storage.putSave(romId, saved);

    const emu = makeFakeSaveEmulator(saved);
    const coord = new SaveRollbackCoordinator(storage);
    coord.beginSession(romId, saved, saved);

    const { result, done } = coord.syncAfterRewindCommit(emu);
    expect(result.action).toBe('none');
    await done;
  });

  it('serializes rapid auto-save and rewind-rollback writes so earlier saves never overwrite later rollbacks', async () => {
    const storage = new MemoryStorage();
    const romId = 'RACE:0001';
    const baseSave = new Uint8Array([10, 20, 30, 40]);
    await storage.putSave(romId, baseSave);

    // Wrap putSave with an artificial delay on the first write to simulate slow IndexedDB commit.
    const originalPut = storage.putSave.bind(storage);
    let callCount = 0;
    storage.putSave = async (id, bytes) => {
      callCount += 1;
      const delayMs = callCount === 1 ? 30 : 2;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return originalPut(id, bytes);
    };

    const emu = makeFakeSaveEmulator(baseSave);
    const coord = new SaveRollbackCoordinator(storage);
    coord.beginSession(romId, baseSave, baseSave);

    // Slow future auto-save starts...
    emu.ram = new Uint8Array([99, 99, 99, 99]);
    emu.dirty = true;
    coord.flushDirtySync(emu);

    // ...and immediately user rewinds back to baseSave BEFORE the first IndexedDB write resolves!
    emu.ram = baseSave.slice();
    emu.dirty = false;
    coord.syncAfterRewindCommit(emu);

    await coord.waitForPendingWrites();
    const finalStored = await storage.getSave(romId);
    expect(Array.from(new Uint8Array(finalStored!.bytes))).toEqual([10, 20, 30, 40]);
  });

  it('handles ROMs without backup memory cleanly', async () => {
    const storage = new MemoryStorage();
    const emu = makeFakeSaveEmulator(null);
    const coord = new SaveRollbackCoordinator(storage);
    coord.beginSession('NOBACKUP', null, null);

    expect(coord.flushDirtySync(emu, true).queued).toBe(false);
    expect(coord.syncAfterRewindCommit(emu).result.action).toBe('none');
  });
});
