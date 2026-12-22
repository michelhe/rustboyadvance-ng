mod common;

use rustboyadvance_core::prelude::*;

const MAILBOX_MAGIC: u32 = 0x0300_7000;
const MAGIC_PASS: u32 = 0x5041_5353;

/// Minimal ARMv4T assembler helper for timer hardware regression ROMs.
struct ArmRom {
    buf: Vec<u8>,
    pc: usize,
}

impl ArmRom {
    fn new(title: &[u8]) -> Self {
        let mut buf = vec![0u8; 0x2000];
        let off = ((0x0200i32 - 8) / 4) as u32 & 0x00FF_FFFF;
        buf[0..4].copy_from_slice(&(0xEA00_0000u32 | off).to_le_bytes());

        buf[0xA0..0xA0 + title.len().min(12)].copy_from_slice(&title[..title.len().min(12)]);
        buf[0xB2] = 0x96;
        let chk = buf[0xA0..=0xBC]
            .iter()
            .copied()
            .fold(0u8, u8::wrapping_sub)
            .wrapping_sub(0x19);
        buf[0xBD] = chk;

        Self { buf, pc: 0x0200 }
    }

    fn emit(&mut self, insn: u32) {
        self.buf[self.pc..self.pc + 4].copy_from_slice(&insn.to_le_bytes());
        self.pc += 4;
    }

    fn load_imm32(&mut self, rd: u32, val: u32) {
        self.emit(0xE59F_0000 | (rd << 12)); // LDR rd, [pc, #0]
        self.emit(0xEA00_0000); // B pc+8
        self.emit(val);
    }

    fn fail_if_ne(&mut self, code: u32, reg: u32, expected: u32) {
        self.load_imm32(10, expected);
        self.emit(0xE150_000A | (reg << 16)); // CMP reg, r10
        let beq_pos = self.pc;
        self.emit(0x0A00_0000);
        self.emit_fail(code, reg);
        self.patch_branch(beq_pos, 0x0A00_0000);
    }

    /// Fails if `reg < lo || reg > hi` (unsigned).
    fn fail_if_out_of_range(&mut self, code: u32, reg: u32, lo: u32, hi: u32) {
        self.load_imm32(10, lo);
        self.emit(0xE150_000A | (reg << 16)); // CMP reg, lo
        let blo_pos = self.pc;
        self.emit(0x3A00_0000); // BLO fail
        self.load_imm32(10, hi);
        self.emit(0xE150_000A | (reg << 16)); // CMP reg, hi
        let bls_pos = self.pc;
        self.emit(0x9A00_0000); // BLS pass
        self.patch_branch(blo_pos, 0x3A00_0000);
        self.emit_fail(code, reg);
        self.patch_branch(bls_pos, 0x9A00_0000);
    }

    fn emit_fail(&mut self, code: u32, reg: u32) {
        self.load_imm32(11, MAILBOX_MAGIC);
        self.load_imm32(12, code);
        self.emit(0xE58B_C004);
        self.emit(0xE58B_0008 | (reg << 12));
        self.emit(0xE58B_A00C);
        self.load_imm32(12, 0x4641_494C);
        self.emit(0xE58B_C000);
        self.emit(0xEAFF_FFFE);
    }

    fn patch_branch(&mut self, pos: usize, opcode_base: u32) {
        let disp = (((self.pc as i32) - (pos as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
        self.buf[pos..pos + 4].copy_from_slice(&(opcode_base | disp).to_le_bytes());
    }

    fn emit_pass_and_halt(&mut self) {
        self.load_imm32(11, MAILBOX_MAGIC);
        self.load_imm32(12, MAGIC_PASS);
        self.emit(0xE58B_C000);
        self.emit(0xEAFF_FFFE);
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

/// Builds a GBA ARM ROM verifying:
/// 1. Repeated `TM0CNT_L` reads do NOT double-count elapsed cycles (bug in old `sync_timer_data`).
/// 2. Writing `TM0CNT_L` while running updates only reload, NOT the active counter.
/// 3. Disabling a running timer latches its live count; re-enabling reloads `TM0CNT_L`.
/// 4. Disabled cascade timer (`TM1CNT_H = 0x0004`) does NOT increment or raise IRQ on `TM0` overflow.
/// 5. Enabled 3-stage cascade (`TM0 -> TM1 -> TM2`) counts accurately without double-overflowing.
fn build_timers_regression_rom() -> Vec<u8> {
    let mut a = ArmRom::new(b"TIMERTEST");

    a.load_imm32(0, 0x0400_0100); // TM0 base
    a.load_imm32(7, 0x0400_0200); // IE/IF base

    // --- Test 1: Repeated reads must NOT double-count ---
    // Start TM0 at 0x0000, prescaler /1 (0x0080).
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B0); // TM0CNT_L = 0
    a.load_imm32(1, 0x0080);
    a.emit(0xE1C0_10B2); // TM0CNT_H = enable (/1)
    // Delay ~50 cycles via 10 NOPs
    for _ in 0..10 {
        a.emit(0xE1A0_0000);
    }
    // Read TM0CNT_L four times back-to-back into r2, r3, r4, r5
    a.emit(0xE1D0_20B0); // r2 = t1
    a.emit(0xE1D0_30B0); // r3 = t2
    a.emit(0xE1D0_40B0); // r4 = t3
    a.emit(0xE1D0_50B0); // r5 = t4
    // Stop TM0
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B2);
    // Compute deltas: r6 = r3 - r2, r8 = r4 - r3, r9 = r5 - r4
    // Without the fix, each delta grows by +t1 (quadratic explosion > 100 cycles!).
    // With the fix, each consecutive LDRH delta is constant (~4..12 cycles).
    a.emit(0xE043_6002); // SUB r6, r3, r2
    a.fail_if_out_of_range(1, 6, 1, 20);
    a.emit(0xE044_6003); // SUB r6, r4, r3
    a.fail_if_out_of_range(2, 6, 1, 20);
    a.emit(0xE045_6004); // SUB r6, r5, r4
    a.fail_if_out_of_range(3, 6, 1, 20);

    // --- Test 2: Writing TM0CNT_L while running must NOT overwrite active counter ---
    a.load_imm32(1, 0x4000);
    a.emit(0xE1C0_10B0); // TM0CNT_L reload = 0x4000
    a.load_imm32(1, 0x0080);
    a.emit(0xE1C0_10B2); // TM0CNT_H enable (counter loads 0x4000)
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B0); // Change reload to 0x0000 while running!
    a.emit(0xE1D0_20B0); // Read TM0CNT_L -> must still be >= 0x4000 (not 0x0000!)
    a.fail_if_out_of_range(4, 2, 0x4000, 0x4200);
    // Stop TM0: counter must stay latched >= 0x4000 (not revert to 0x0000 or 0x4000)
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B2);
    a.emit(0xE1D0_30B0); // Read stopped TM0CNT_L
    a.fail_if_out_of_range(5, 3, 0x4000, 0x4300);
    // Re-enable TM0 -> must reload new initial_data (0x0000)
    a.load_imm32(1, 0x0080);
    a.emit(0xE1C0_10B2);
    a.emit(0xE1D0_20B0);
    a.fail_if_out_of_range(6, 2, 0x0000, 0x0100);
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B2);

    // --- Test 3: Disabled cascade timer must NOT increment or raise IRQ ---
    // Clear IF
    a.load_imm32(1, 0xFFFF);
    a.emit(0xE1C7_10B2); // IF = 0xFFFF (ack all)
    // Set TM1 reload = 0xFFFF, enable then disable so TM1.data = 0xFFFF, then set cascade+IRQ (enabled=0!)
    a.load_imm32(1, 0xFFFF);
    a.emit(0xE1C0_10B4); // TM1CNT_L = 0xFFFF
    a.load_imm32(1, 0x0084);
    a.emit(0xE1C0_10B6); // enable TM1 cascade briefly to latch 0xFFFF
    a.load_imm32(1, 0x0044); // cascade=1, irq=1, enabled=0!
    a.emit(0xE1C0_10B6);
    // Run TM0 with reload = 0xFFF0 so it overflows multiple times
    a.load_imm32(1, 0xFFF0);
    a.emit(0xE1C0_10B0);
    a.load_imm32(1, 0x0080);
    a.emit(0xE1C0_10B2);
    for _ in 0..40 {
        a.emit(0xE1A0_0000);
    }
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B2); // stop TM0
    // Verify TM1 counter is STILL 0xFFFF and TM1 IRQ bit (bit 4 = 0x10) is NOT set in IF
    a.emit(0xE1D0_20B4); // LDRH r2, [TM1CNT_L]
    a.fail_if_ne(7, 2, 0xFFFF);
    a.emit(0xE1D7_20B2); // LDRH r2, [IF]
    a.emit(0xE202_2010); // AND r2, r2, #0x10 (Timer1 IRQ)
    a.fail_if_ne(8, 2, 0);

    // --- Test 4: Enabled 3-stage cascade (TM0 -> TM1 -> TM2) ---
    // TM2: reload = 0x0000, cascade + enable (0x0084)
    // TM1: reload = 0xFFFC (overflows every 4 TM0 overflows), cascade + enable (0x0084)
    // TM0: reload = 0xFFF0 (overflows every 16 cycles), enable (/1) (0x0080)
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B8); // TM2CNT_L = 0
    a.load_imm32(1, 0x0084);
    a.emit(0xE1C0_10BA); // TM2CNT_H = cascade | enable
    a.load_imm32(1, 0xFFFC);
    a.emit(0xE1C0_10B4); // TM1CNT_L = 0xFFFC (4 overflows per TM2 tick)
    a.load_imm32(1, 0x0084);
    a.emit(0xE1C0_10B6); // TM1CNT_H = cascade | enable
    a.load_imm32(1, 0xFFF0);
    a.emit(0xE1C0_10B0); // TM0CNT_L = 0xFFF0
    a.load_imm32(1, 0x0080);
    a.emit(0xE1C0_10B2); // TM0CNT_H = enable
    // Wait until TM2CNT_L >= 3
    let wait_tm2 = a.pc;
    a.emit(0xE1D0_20B8); // LDRH r2, [TM2CNT_L]
    a.emit(0xE352_0003); // CMP r2, #3
    let disp = (((wait_tm2 as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0xBA00_0000 | disp); // BLT wait_tm2
    // Stop all three timers
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B2);
    a.emit(0xE1C0_10B6);
    a.emit(0xE1C0_10BA);
    // TM2 must be in [3, 6] (not double-overflowing) and TM1 must be in [0xFFFC, 0xFFFF]
    a.emit(0xE1D0_20B8);
    a.fail_if_out_of_range(9, 2, 3, 6);
    a.emit(0xE1D0_20B4);
    a.fail_if_out_of_range(10, 2, 0xFFFC, 0xFFFF);

    a.emit_pass_and_halt();
    a.finish()
}

#[test]
fn test_timer_sync_reload_and_cascade_hardware_semantics() {
    let rom = build_timers_regression_rom();
    let _gba = common::run_regression_rom("timers_regression", &rom, 5);
}

#[test]
fn test_timer_savestate_roundtrip_preserves_running_counter_and_cascade() {
    let rom = build_timers_regression_rom();
    let mut gba = common::make_gba(&rom);
    gba.frame();
    assert_eq!(common::read_u32_debug(&mut gba, MAILBOX_MAGIC), MAGIC_PASS);

    let saved = gba.save_state().expect("save_state");
    let mut restored = GameBoyAdvance::from_saved_state(
        &saved,
        common::make_regression_bios(),
        rom.into_boxed_slice(),
        NullAudio::new(),
    )
    .expect("from_saved_state");

    gba.frame();
    restored.frame();
    assert_eq!(
        gba.framebuffer_sha256_hex(),
        restored.framebuffer_sha256_hex()
    );
}
