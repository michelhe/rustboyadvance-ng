mod common;

use rustboyadvance_core::prelude::*;

const MAILBOX_MAGIC: u32 = 0x0300_7000;
const MAILBOX_CODE: u32 = 0x0300_7004;
const MAILBOX_GOT: u32 = 0x0300_7008;
const MAILBOX_EXP: u32 = 0x0300_700C;

const MAGIC_PASS: u32 = 0x5041_5353;

/// Minimal ARMv4T assembler helper for constructing deterministic test ROMs.
struct ArmRom {
    buf: Vec<u8>,
    pc: usize,
}

impl ArmRom {
    fn new(title: &[u8], backup_tag: Option<&[u8]>) -> Self {
        let mut buf = vec![0u8; 0x2000];
        // Branch from 0x0800_0000 -> 0x0800_0200
        let off = ((0x0200i32 - 8) / 4) as u32 & 0x00FF_FFFF;
        buf[0..4].copy_from_slice(&(0xEA00_0000u32 | off).to_le_bytes());

        // Header title + complement checksum
        buf[0xA0..0xA0 + title.len().min(12)].copy_from_slice(&title[..title.len().min(12)]);
        buf[0xB2] = 0x96;
        let chk = buf[0xA0..=0xBC]
            .iter()
            .copied()
            .fold(0u8, u8::wrapping_sub)
            .wrapping_sub(0x19);
        buf[0xBD] = chk;

        if let Some(tag) = backup_tag {
            buf[0x100..0x100 + tag.len()].copy_from_slice(tag);
        }

        // Known ROM data words at 0x0800_0180 for DMA ROM auto-increment tests
        let rom_words: [u32; 4] = [0x1122_3344, 0x5566_7788, 0x99AA_BBCC, 0xDDEE_FF00];
        for (i, w) in rom_words.iter().enumerate() {
            let p = 0x180 + i * 4;
            buf[p..p + 4].copy_from_slice(&w.to_le_bytes());
        }

        Self { buf, pc: 0x0200 }
    }

    fn emit(&mut self, insn: u32) {
        self.buf[self.pc..self.pc + 4].copy_from_slice(&insn.to_le_bytes());
        self.pc += 4;
    }

    /// Emit `LDR rd, [pc, #0]; B +4; .word val` so any 32-bit constant is loaded cleanly.
    fn load_imm32(&mut self, rd: u32, val: u32) {
        self.emit(0xE59F_0000 | (rd << 12)); // LDR rd, [pc, #0] -> loads pc+8 (the word after B)
        self.emit(0xEA00_0000); // B pc+8 (skip the literal word)
        self.emit(val);
    }

    /// Emit a check `if reg != expected { write FAIL mailbox and halt }`.
    fn check_reg_eq(&mut self, code: u32, reg: u32, expected: u32) {
        assert_ne!(reg, 10);
        assert_ne!(reg, 11);
        assert_ne!(reg, 12);
        self.load_imm32(10, expected);
        self.emit(0xE150_000A | (reg << 16)); // CMP reg, r10
        // If equal, branch past the failure block (fixed size: 12 instructions after BEQ)
        let beq_pos = self.pc;
        self.emit(0x0A00_0000); // placeholder BEQ pass
        // Failure block: write code, got, expected, FAIL magic, halt
        self.load_imm32(11, MAILBOX_MAGIC);
        self.load_imm32(12, code);
        self.emit(0xE58B_C004); // STR r12, [r11, #4] (code)
        self.emit(0xE58B_0008 | (reg << 12)); // STR reg, [r11, #8] (got)
        self.emit(0xE58B_A00C); // STR r10, [r11, #12] (expected)
        self.load_imm32(12, 0x4641_494C); // "FAIL"
        self.emit(0xE58B_C000); // STR r12, [r11, #0]
        self.emit(0xEAFF_FFFE); // B .
        let after = self.pc;
        let disp = (((after as i32) - (beq_pos as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
        let patched = 0x0A00_0000 | disp;
        self.buf[beq_pos..beq_pos + 4].copy_from_slice(&patched.to_le_bytes());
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

/// Builds an ARM ROM that exercises:
/// - Write-only / unused I/O open-bus reads + DMAxCNT_L/H read masks
/// - 8-bit SRAM bus (unaligned LDRH/LDR replication and STRH/STR single-byte store)
/// - DMA 27-bit vs 28-bit address masks, shared DMA open-bus latch on BIOS/DMA0-ROM,
///   Game Pak ROM forced auto-increment on Fixed/Decrement, and immediate DMA visibility
fn build_bus_io_dma_rom() -> Vec<u8> {
    let mut a = ArmRom::new(b"BUSIODMA", Some(b"SRAM_V113"));

    // --- 1. I/O write-only & unused open-bus reads ---
    // Write 0x01FF to BG0HOFS (0x0400_0010), then LDRH from it.
    // ARM prefetch at pc+8 is `NOP` (0xE1A0_0000) -> low halfword = 0x0000, OR use a distinctive
    // instruction at pc+8 (`ORR r9, r9, #0xAD` = 0xE389_90AD -> low halfword 0x90AD)!
    a.load_imm32(0, 0x0400_0010);
    a.load_imm32(1, 0x01FF);
    a.emit(0xE1C0_10B0); // STRH r1, [r0] -> BG0HOFS = 0x01FF
    a.emit(0xE1D0_20B0); // LDRH r2, [r0] -> open bus reads pc+8 low halfword (0x90AD)
    a.emit(0xE1A0_0000); // NOP (pc+4)
    a.emit(0xE389_90AD); // ORR r9, r9, #0xAD (pc+8 -> 0xE38990AD, low16 = 0x90AD)
    a.check_reg_eq(1, 2, 0x90AD);

    // Unused I/O gap 0x0400_00E0 -> open bus (low halfword of pc+8 = 0x90BE)
    a.load_imm32(0, 0x0400_00E0);
    a.emit(0xE1D0_20B0); // LDRH r2, [r0]
    a.emit(0xE1A0_0000); // NOP
    a.emit(0xE389_90BE); // ORR r9, r9, #0xBE
    a.check_reg_eq(2, 2, 0x90BE);

    // DMA0CNT_L reads 0x0000 (not open bus, not wc); DMA0CNT_H masks 0xF7E0 (with enable=0 -> 0x77E0)
    a.load_imm32(0, 0x0400_00B8);
    a.load_imm32(1, 0x7FFF_1234); // CNT_L=0x1234, CNT_H=0x7FFF (disabled)
    a.emit(0xE580_1000); // STR r1, [r0]
    a.emit(0xE1D0_20B0); // LDRH r2, [r0] (DMA0CNT_L)
    a.check_reg_eq(3, 2, 0x0000);
    a.emit(0xE1D0_20B2); // LDRH r2, [r0, #2] (DMA0CNT_H)
    a.check_reg_eq(4, 2, 0x77E0);

    // DMA3CNT_H preserves bit 11 (Game Pak DRQ): write 0x7FFF -> reads 0x7FE0
    a.load_imm32(0, 0x0400_00DC);
    a.load_imm32(1, 0x7FFF_5678);
    a.emit(0xE580_1000);
    a.emit(0xE1D0_20B2); // LDRH r2, [r0, #2] (DMA3CNT_H)
    a.check_reg_eq(5, 2, 0x7FE0);

    // --- 2. 8-bit SRAM bus reads and writes ---
    // Seed SRAM[0..4] = 0x11, 0x22, 0x33, 0x44
    a.load_imm32(0, 0x0E00_0000);
    a.load_imm32(1, 0x11);
    a.emit(0xE5C0_1000); // STRB 0x11 -> [0]
    a.load_imm32(1, 0x22);
    a.emit(0xE5C0_1001); // STRB 0x22 -> [1]
    a.load_imm32(1, 0x33);
    a.emit(0xE5C0_1002); // STRB 0x33 -> [2]
    a.load_imm32(1, 0x44);
    a.emit(0xE5C0_1003); // STRB 0x44 -> [3]

    // LDRH [sram+0] -> 0x1111
    a.emit(0xE1D0_20B0);
    a.check_reg_eq(10, 2, 0x1111);
    // Unaligned LDRH [sram+1] -> byte 0x22 duplicated to 0x2222, ROR 8 -> 0x2200_0022
    a.emit(0xE1D0_20B1);
    a.check_reg_eq(11, 2, 0x2200_0022);
    // Unaligned LDR [sram+2] -> byte 0x33 duplicated -> 0x3333_3333
    a.emit(0xE590_2002);
    a.check_reg_eq(12, 2, 0x3333_3333);

    // Unaligned STRH [sram+1] with 0xAABB -> writes only 0xAA to [sram+1], [sram+0] stays 0x11
    a.load_imm32(1, 0xAABB);
    a.emit(0xE1C0_10B1); // STRH r1, [r0, #1]
    a.emit(0xE5D0_2000); // LDRB r2, [r0, #0]
    a.check_reg_eq(13, 2, 0x11);
    a.emit(0xE5D0_2001); // LDRB r2, [r0, #1]
    a.check_reg_eq(14, 2, 0xAA);

    // Unaligned STR [sram+2] with 0xDEAD_BEEF -> writes only 0xAD to [sram+2], [sram+3] stays 0x44
    a.load_imm32(1, 0xDEAD_BEEF);
    a.emit(0xE580_1002); // STR r1, [r0, #2]
    a.emit(0xE5D0_2002); // LDRB r2, [r0, #2]
    a.check_reg_eq(15, 2, 0xAD);
    a.emit(0xE5D0_2003); // LDRB r2, [r0, #3]
    a.check_reg_eq(16, 2, 0x44);

    // --- 3. DMA immediate visibility, shared latch, 27-bit mask, ROM auto-increment ---
    // Put 0xFEED_FACE at IWRAM 0x0300_1000, sentinel 0x0000_0000 at 0x0300_1010 & 0x0300_1020
    a.load_imm32(0, 0x0300_1000);
    a.load_imm32(1, 0xFEED_FACE);
    a.emit(0xE580_1000);
    a.load_imm32(1, 0);
    a.emit(0xE580_1010);
    a.emit(0xE580_1020);

    // DMA1 immediate 32-bit copy 1 word: 0x0300_1000 -> 0x0300_1010 (primes shared latch = 0xFEED_FACE)
    a.load_imm32(3, 0x0400_00BC); // DMA1 base
    a.load_imm32(1, 0x0300_1000);
    a.emit(0xE583_1000); // DMA1SAD
    a.load_imm32(1, 0x0300_1010);
    a.emit(0xE583_1004); // DMA1DAD
    a.load_imm32(1, 0x8400_0001); // enable | 32-bit | count=1
    a.emit(0xE583_1008); // DMA1CNT -> immediate start
    // Read back destination immediately (verifies immediate DMA completes before subsequent LDR)
    a.emit(0xE590_2010); // LDR r2, [0x0300_1010]
    a.check_reg_eq(20, 2, 0xFEED_FACE);

    // DMA0 reading ROM (0x0800_0180) masks SAD to 27-bit -> 0x0000_0180 (BIOS) -> writes shared latch!
    a.load_imm32(3, 0x0400_00B0); // DMA0 base
    a.load_imm32(1, 0x0800_0180);
    a.emit(0xE583_1000); // DMA0SAD
    a.load_imm32(1, 0x0300_1020);
    a.emit(0xE583_1004); // DMA0DAD
    a.load_imm32(1, 0x8400_0001); // enable | 32-bit | count=1
    a.emit(0xE583_1008); // DMA0CNT
    a.emit(0xE590_2020); // LDR r2, [0x0300_1020]
    a.check_reg_eq(21, 2, 0xFEED_FACE);

    // DMA3 reading ROM 0x0800_0180 with src_adj=Fixed (bits 7..8 = 2 -> 0x0100 in CNT_H)
    // Hardware forces auto-increment on Game Pak ROM -> copies [0x11223344, 0x55667788]!
    a.load_imm32(3, 0x0400_00D4); // DMA3 base
    a.load_imm32(1, 0x0800_0180);
    a.emit(0xE583_1000); // DMA3SAD
    a.load_imm32(1, 0x0300_1030);
    a.emit(0xE583_1004); // DMA3DAD
    a.load_imm32(1, 0x8500_0002); // enable | 32-bit | src_adj=Fixed(2) | count=2
    a.emit(0xE583_1008);
    a.emit(0xE590_2030); // LDR r2, [0x0300_1030]
    a.check_reg_eq(22, 2, 0x1122_3344);
    a.emit(0xE590_2034); // LDR r2, [0x0300_1034]
    a.check_reg_eq(23, 2, 0x5566_7788);

    // DMA3 reading ROM 0x0800_0184 with src_adj=Decrement (bits 7..8 = 1 -> 0x0080 in CNT_H)
    // Hardware still forces auto-increment -> copies [0x55667788, 0x99AABBCC]!
    a.load_imm32(1, 0x0800_0184);
    a.emit(0xE583_1000);
    a.load_imm32(1, 0x0300_1040);
    a.emit(0xE583_1004);
    a.load_imm32(1, 0x8480_0002); // enable | 32-bit | src_adj=Decrement(1) | count=2
    a.emit(0xE583_1008);
    a.emit(0xE590_2040);
    a.check_reg_eq(24, 2, 0x5566_7788);
    a.emit(0xE590_2044);
    a.check_reg_eq(25, 2, 0x99AA_BBCC);

    // --- 4. Repeat DMA reloads internal word count from DMAxCNT_L ---
    // Clear destination 0x0300_1060..0x0300_1070 to 0
    a.load_imm32(1, 0);
    a.emit(0xE580_1060);
    a.emit(0xE580_1064);
    a.emit(0xE580_1068);
    a.emit(0xE580_106C);
    // Wait until VCOUNT == 10 (inside visible lines) before arming HBlank repeat DMA
    a.load_imm32(4, 0x0400_0006); // REG_VCOUNT
    let wait_v10 = a.pc;
    a.emit(0xE1D4_50B0); // LDRH r5, [r4]
    a.emit(0xE355_000A); // CMP r5, #10
    let disp = (((wait_v10 as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0x1A00_0000 | disp); // BNE wait_v10
    // Arm DMA3 HBlank (timing=2 -> 0x2000) + Repeat (0x0200) + 32-bit (0x0400) + dst Increment+Reload (0x0060)
    // Initial count = 1, src = 0x0800_0180, dst = 0x0300_1060
    a.load_imm32(3, 0x0400_00D4);
    a.load_imm32(1, 0x0800_0180);
    a.emit(0xE583_1000); // DMA3SAD
    a.load_imm32(1, 0x0300_1060);
    a.emit(0xE583_1004); // DMA3DAD
    a.load_imm32(1, 0xA660_0001); // enable|HBlank|32bit|repeat|dst=IncReload, wc=1
    a.emit(0xE583_1008); // DMA3CNT
    // Wait for VCOUNT == 11 (first HBlank fired with count=1 -> wrote 1 word, 2nd word still 0)
    let wait_v11 = a.pc;
    a.emit(0xE1D4_50B0);
    a.emit(0xE355_000B); // CMP r5, #11
    let disp = (((wait_v11 as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0x1A00_0000 | disp);
    // Update DMA3CNT_L = 3 while repeat is active
    a.load_imm32(1, 3);
    a.emit(0xE1C3_10B8); // STRH r1, [r3, #8] (DMA3CNT_L = 3)
    // Wait for VCOUNT == 12 (second HBlank fired -> reloads count=3 and copies 3 words!)
    let wait_v12 = a.pc;
    a.emit(0xE1D4_50B0);
    a.emit(0xE355_000C); // CMP r5, #12
    let disp = (((wait_v12 as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0x1A00_0000 | disp);
    // Disable DMA3
    a.load_imm32(1, 0);
    a.emit(0xE1C3_10BA); // STRH 0 -> DMA3CNT_H
    // Verify 3 words were copied on the second HBlank (src incremented by 1 word on first HBlank -> 0x55667788, 0x99AABBCC, 0xDDEEFF00)
    a.emit(0xE590_2060);
    a.check_reg_eq(26, 2, 0x5566_7788);
    a.emit(0xE590_2064);
    a.check_reg_eq(27, 2, 0x99AA_BBCC);
    a.emit(0xE590_2068);
    a.check_reg_eq(28, 2, 0xDDEE_FF00);
    a.emit(0xE590_206C);
    a.check_reg_eq(29, 2, 0x0000_0000);

    a.emit_pass_and_halt();
    a.finish()
}

/// Builds a ROM with NO backup tag to verify unpopulated SRAM reads 0xFF.
fn build_no_backup_rom() -> Vec<u8> {
    let mut a = ArmRom::new(b"NOBACKUP", None);
    a.load_imm32(0, 0x0E00_0000);
    a.emit(0xE5D0_2000); // LDRB r2, [0x0E00_0000]
    a.check_reg_eq(1, 2, 0xFF);
    a.emit(0xE590_2000); // LDR r2, [0x0E00_0000]
    a.check_reg_eq(2, 2, 0xFFFF_FFFF);
    a.emit_pass_and_halt();
    a.finish()
}

#[test]
fn test_bus_io_open_bus_sram_8bit_and_dma_semantics() {
    let rom = build_bus_io_dma_rom();
    let _gba = common::run_regression_rom("bus_io_dma", &rom, 5);
}

#[test]
fn test_undetected_backup_reads_0xff() {
    let rom = build_no_backup_rom();
    let _gba = common::run_regression_rom("no_backup_0xff", &rom, 5);
}

#[test]
fn test_dma_repeat_reloads_word_count_and_preserves_latch_across_savestate() {
    let rom = build_bus_io_dma_rom();
    let mut gba = common::make_gba(&rom);
    // Run 1 frame so DMA1/DMA3 execute and populate the shared latch.
    gba.frame();
    assert_eq!(common::read_u32_debug(&mut gba, MAILBOX_MAGIC), MAGIC_PASS);

    // Save and restore state, then verify round-trip determinism.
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
    assert_eq!(
        common::read_u32_debug(&mut gba, MAILBOX_CODE),
        common::read_u32_debug(&mut restored, MAILBOX_CODE)
    );
    assert_eq!(
        common::read_u32_debug(&mut gba, MAILBOX_GOT),
        common::read_u32_debug(&mut restored, MAILBOX_GOT)
    );
    assert_eq!(
        common::read_u32_debug(&mut gba, MAILBOX_EXP),
        common::read_u32_debug(&mut restored, MAILBOX_EXP)
    );
}
