use rustboyadvance_core::arm7tdmi::memory::DebugRead;
use rustboyadvance_core::prelude::*;

fn write_u32_le(buf: &mut [u8], addr: usize, val: u32) {
    buf[addr..addr + 4].copy_from_slice(&val.to_le_bytes());
}

/// Regression test for CPU/BIOS aliasing UB on `BX lr` returning from a user IRQ handler
/// (`pc >= 0x4000`) into the BIOS IRQ epilogue (`0x0000_0138 < 0x4000`).
///
/// When `Bios` held a `WeakPointer<Arm7tdmiCore<SysBus>>`, LLVM `noalias` analysis on
/// `&mut Arm7tdmiCore` (especially under `wasm32 --release`) could reorder the `self.pc`
/// update across `Bios::read_32`, causing `Bios::read_allowed()` to see the stale
/// pre-branch `pc >= 0x4000` and return the cached `last_opcode` (`SUBS pc, lr, #4`)
/// instead of `LDMIA sp!, {r0-r3, r12, lr}` at `0x0138`.
#[test]
fn bios_irq_return_fetches_real_opcode_and_preserves_protection() {
    let mut bios = vec![0u8; 0x4000];
    // Standard GBA BIOS IRQ wrapper at 0x0128..0x0140
    write_u32_le(&mut bios, 0x0128, 0xe92d_500f); // STMDB sp!, {r0-r3, r12, lr}
    write_u32_le(&mut bios, 0x012c, 0xe3a0_0301); // MOV r0, #0x04000000
    write_u32_le(&mut bios, 0x0130, 0xe28f_e000); // ADD lr, pc, #0   (lr = 0x0138)
    write_u32_le(&mut bios, 0x0134, 0xe510_f004); // LDR pc, [r0, #-4] -> [0x03007ffc]
    write_u32_le(&mut bios, 0x0138, 0xe8bd_500f); // LDMIA sp!, {r0-r3, r12, lr}
    write_u32_le(&mut bios, 0x013c, 0xe25e_f004); // SUBS pc, lr, #4

    // Minimal valid ROM: loop at 0x0800_0020 storing r0 to [0x0300_0204]
    let mut rom = vec![0u8; 0x1000];
    write_u32_le(&mut rom, 0x0020, 0xe584_0000); // STR r0, [r4]
    write_u32_le(&mut rom, 0x0024, 0xeaff_fffe); // B .

    let gamepak = GamepakBuilder::new()
        .take_buffer(rom.into_boxed_slice())
        .without_backup_to_file()
        .build()
        .expect("build synthetic rom");

    let mut gba = GameBoyAdvance::new(bios.into_boxed_slice(), gamepak, NullAudio::new());
    gba.skip_bios();

    // User IRQ handler in IWRAM at 0x0300_0100:
    //   MOV r0, #0x42        (clobber r0 so skipping LDMIA is immediately observable)
    //   LDR r1, [r2]         (read BIOS 0x0138 while pc >= 0x4000 -> must get last_opcode 0xe25ef004)
    //   STR r1, [r3]         (store BIOS read-protection result at 0x0300_0200)
    //   BX lr                (return to BIOS 0x0138)
    let iwram_handler: [u32; 4] = [0xe3a0_0042, 0xe592_1000, 0xe583_1000, 0xe12f_ff1e];
    for (i, &word) in iwram_handler.iter().enumerate() {
        gba.cpu.bus.write_32(0x0300_0100 + (i as u32) * 4, word);
    }
    // Install user IRQ vector at [0x0300_7ffc] = 0x0300_0100
    gba.cpu.bus.write_32(0x0300_7ffc, 0x0300_0100);

    // Put CPU in IRQ mode at 0x0128 with saved sentinel registers and return target 0x0800_0024 (lr - 4 = 0x0800_0020)
    gba.cpu.cpsr.set(0x0000_0092); // IRQ mode, ARM state, IRQ disabled
    gba.cpu.spsr.set(0x0000_001f); // return to System mode, ARM state
    gba.cpu.gpr[0] = 0x1122_3344;
    gba.cpu.gpr[1] = 0x5566_7788;
    gba.cpu.gpr[2] = 0x0000_0138; // BIOS address for read-protection check
    gba.cpu.gpr[3] = 0x0300_0200; // IWRAM scratch for read-protection check
    gba.cpu.gpr[4] = 0x0300_0204; // IWRAM scratch for post-IRQ r0 check
    gba.cpu.gpr[13] = 0x0300_7fa0; // IRQ SP
    gba.cpu.gpr[14] = 0x0800_0024; // IRQ LR (SUBS pc, lr, #4 -> 0x0800_0020)
    gba.cpu.pc = 0x0000_0128;
    gba.cpu.reload_pipeline32();

    for _ in 0..32 {
        gba.cpu.step();
    }

    // 1. Reading BIOS from IWRAM (pc >= 0x4000) must return cached last_opcode (0xe25ef004), not 0xe8bd500f.
    let protected_read = gba.cpu.bus.debug_read_32(0x0300_0200);
    assert_eq!(
        protected_read, 0xe25e_f004,
        "BIOS read protection should return last_opcode (SUBS pc, lr, #4) when pc >= 0x4000"
    );

    // 2. BX lr back into BIOS 0x0138 must fetch the real LDMIA opcode (0xe8bd500f),
    //    restoring r0 = 0x11223344 and returning via SUBS pc, lr, #4 to 0x0800_0020.
    let restored_r0 = gba.cpu.bus.debug_read_32(0x0300_0204);
    assert_eq!(
        restored_r0, 0x1122_3344,
        "BIOS IRQ epilogue at 0x0138 must restore r0 via LDMIA sp!, {{r0-r3, r12, lr}}"
    );
    assert_eq!(
        gba.cpu.pc_arm(),
        0x0800_0024,
        "CPU should have returned cleanly to ROM loop after SUBS pc, lr, #4"
    );
}
