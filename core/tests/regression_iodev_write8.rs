mod common;

const MAILBOX_MAGIC: u32 = 0x0300_7000;
const MAGIC_PASS: u32 = 0x5041_5353;

/// Minimal ARMv4T assembler helper for 8-bit I/O `STRB` regression ROMs.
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

    fn patch_branch(&mut self, pos: usize, opcode_base: u32) {
        let disp = (((self.pc as i32) - (pos as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
        self.buf[pos..pos + 4].copy_from_slice(&(opcode_base | disp).to_le_bytes());
    }

    fn emit_fail(&mut self, code: u32, reg: u32) {
        self.load_imm32(11, MAILBOX_MAGIC);
        self.load_imm32(12, code);
        self.emit(0xE58B_C004);
        self.emit(0xE58B_0008 | (reg << 12));
        self.emit(0xE58B_A00C);
        self.load_imm32(12, 0x4641_494C); // "FAIL"
        self.emit(0xE58B_C000);
        self.emit(0xEAFF_FFFE);
    }

    fn fail_if_ne(&mut self, code: u32, reg: u32, expected: u32) {
        assert_ne!(reg, 10);
        assert_ne!(reg, 11);
        assert_ne!(reg, 12);
        self.load_imm32(10, expected);
        self.emit(0xE150_000A | (reg << 16)); // CMP reg, r10
        let beq_pos = self.pc;
        self.emit(0x0A00_0000);
        self.emit_fail(code, reg);
        self.patch_branch(beq_pos, 0x0A00_0000);
    }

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

/// Verifies 8-bit `STRB` writes to `DMAxCNT_L` (channels 0..3) and `DMAxSAD`/`DMAxDAD`
/// preserve the untouched byte of the internal DMA registers while `LDRH` of `DMAxCNT_L`
/// continues to return `0x0000` (GBATEK `#gbadmatransfers`, `#gbaiomap`).
fn build_dma_write8_rom() -> Vec<u8> {
    let mut a = ArmRom::new(b"DMAWRITE8");

    // Fill source EWRAM 0x0200_0000..0x0200_0400 with 0x1234 halfwords.
    a.load_imm32(0, 0x0200_0000);
    a.load_imm32(1, 0x1234_1234);
    a.load_imm32(2, 0x0100);
    let fill_loop = a.pc;
    a.emit(0xE480_1004); // STR r1, [r0], #4
    a.emit(0xE252_2001); // SUBS r2, r2, #1
    let disp = (((fill_loop as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0x1A00_0000 | disp);

    // Zero destination EWRAM 0x0200_1000..0x0200_5000.
    a.load_imm32(0, 0x0200_1000);
    a.load_imm32(1, 0);
    a.load_imm32(2, 0x1000);
    let zero_loop = a.pc;
    a.emit(0xE480_1004);
    a.emit(0xE252_2001);
    let disp = (((zero_loop as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0x1A00_0000 | disp);

    // Case 1: DMA3CNT_L — STRB low byte (0x03), then high byte (0x01) => wc = 0x0103.
    a.load_imm32(3, 0x0400_00D4); // DMA3 base
    a.load_imm32(1, 0x0200_0000);
    a.emit(0xE583_1000); // DMA3SAD
    a.load_imm32(1, 0x0200_1000);
    a.emit(0xE583_1004); // DMA3DAD
    a.load_imm32(1, 0x03);
    a.emit(0xE5C3_1008); // STRB low -> DMA3CNT_L+0
    a.load_imm32(1, 0x01);
    a.emit(0xE5C3_1009); // STRB high -> DMA3CNT_L+1
    a.emit(0xE1D3_20B8); // LDRH [DMA3CNT_L] must still read 0x0000
    a.fail_if_ne(1, 2, 0x0000);
    a.load_imm32(1, 0x8000); // enable immediate 16-bit
    a.emit(0xE1C3_10BA); // DMA3CNT_H
    a.load_imm32(0, 0x0200_1204); // halfword index 0x102 (last copied)
    a.emit(0xE1D0_20B0);
    a.fail_if_ne(2, 2, 0x1234);
    a.emit(0xE1D0_20B2); // halfword index 0x103 (must remain 0)
    a.fail_if_ne(3, 2, 0x0000);

    // Case 2: DMA0CNT_L — STRB high byte (0x01), then low byte (0x04) => wc = 0x0104.
    a.load_imm32(3, 0x0400_00B0); // DMA0 base
    a.load_imm32(1, 0x0200_0000);
    a.emit(0xE583_1000); // DMA0SAD
    a.load_imm32(1, 0x0200_2000);
    a.emit(0xE583_1004); // DMA0DAD
    a.load_imm32(1, 0x01);
    a.emit(0xE5C3_1009); // STRB high -> DMA0CNT_L+1
    a.load_imm32(1, 0x04);
    a.emit(0xE5C3_1008); // STRB low -> DMA0CNT_L+0
    a.emit(0xE1D3_20B8); // LDRH [DMA0CNT_L] must still read 0x0000
    a.fail_if_ne(4, 2, 0x0000);
    a.load_imm32(1, 0x8000);
    a.emit(0xE1C3_10BA); // DMA0CNT_H
    a.load_imm32(0, 0x0200_2206); // halfword index 0x103
    a.emit(0xE1D0_20B0);
    a.fail_if_ne(5, 2, 0x1234);
    a.emit(0xE1D0_20B2); // halfword index 0x104
    a.fail_if_ne(6, 2, 0x0000);

    // Case 3: DMA2CNT_L — STRH 0x0007, then STRB high byte (0x01) => wc = 0x0107.
    a.load_imm32(3, 0x0400_00C8); // DMA2 base
    a.load_imm32(1, 0x0200_0000);
    a.emit(0xE583_1000);
    a.load_imm32(1, 0x0200_3000);
    a.emit(0xE583_1004);
    a.load_imm32(1, 0x0007);
    a.emit(0xE1C3_10B8); // STRH 0x0007 -> DMA2CNT_L
    a.load_imm32(1, 0x01);
    a.emit(0xE5C3_1009); // STRB high 0x01 -> DMA2CNT_L+1
    a.emit(0xE1D3_20B8); // LDRH [DMA2CNT_L] == 0
    a.fail_if_ne(7, 2, 0x0000);
    a.load_imm32(1, 0x8000);
    a.emit(0xE1C3_10BA);
    a.load_imm32(0, 0x0200_320C); // halfword index 0x106
    a.emit(0xE1D0_20B0);
    a.fail_if_ne(8, 2, 0x1234);
    a.emit(0xE1D0_20B2); // halfword index 0x107
    a.fail_if_ne(9, 2, 0x0000);

    // Case 4: DMA1SAD & DMA1DAD written byte-by-byte via STRB + DMA1CNT_L STRH/STRB update.
    // Source sentinel 0xCAFE at 0x0200_4320 -> Dest 0x0200_4640.
    a.load_imm32(0, 0x0200_4320);
    a.load_imm32(1, 0xCAFE);
    a.emit(0xE1C0_10B0);
    a.load_imm32(0, 0x0200_4640);
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B0);

    a.load_imm32(3, 0x0400_00BC); // DMA1 base
    // DMA1SAD = 0x0200_4320 via 4 STRBs
    a.load_imm32(1, 0x20);
    a.emit(0xE5C3_1000);
    a.load_imm32(1, 0x43);
    a.emit(0xE5C3_1001);
    a.load_imm32(1, 0x00);
    a.emit(0xE5C3_1002);
    a.load_imm32(1, 0x02);
    a.emit(0xE5C3_1003);
    // DMA1DAD = 0x0200_4640 via 4 STRBs
    a.load_imm32(1, 0x40);
    a.emit(0xE5C3_1004);
    a.load_imm32(1, 0x46);
    a.emit(0xE5C3_1005);
    a.load_imm32(1, 0x00);
    a.emit(0xE5C3_1006);
    a.load_imm32(1, 0x02);
    a.emit(0xE5C3_1007);
    // DMA1CNT_L = 0x0001 via STRH 0x00FF then STRB low 0x01 (high byte stays 0x00)
    a.load_imm32(1, 0x00FF);
    a.emit(0xE1C3_10B8);
    a.load_imm32(1, 0x01);
    a.emit(0xE5C3_1008);
    a.load_imm32(1, 0x8000);
    a.emit(0xE1C3_10BA);
    a.load_imm32(0, 0x0200_4640);
    a.emit(0xE1D0_20B0);
    a.fail_if_ne(10, 2, 0xCAFE);

    a.emit_pass_and_halt();
    a.finish()
}

/// Verifies 8-bit `STRB` writes to `TM0CNT_L..TM3CNT_L` preserve the untouched byte of the
/// reload latch (`initial_data`) instead of pulling in the live counter byte (GBATEK `#gbatimers`).
fn build_timer_write8_rom() -> Vec<u8> {
    let mut a = ArmRom::new(b"TMRWRITE8");

    a.load_imm32(0, 0x0400_0100); // TM0 base

    // Case 1: TM0CNT_L — STRB low byte while timer is running.
    a.load_imm32(1, 0x1000);
    a.emit(0xE1C0_10B0); // TM0CNT_L = 0x1000
    a.load_imm32(1, 0x0080);
    a.emit(0xE1C0_10B2); // TM0CNT_H = enable /1
    // Wait until live counter >= 0x1120 so both counter bytes differ from reload 0xAA55.
    let wait_tm0 = a.pc;
    a.emit(0xE1D0_20B0);
    a.load_imm32(4, 0x1120);
    a.emit(0xE152_0004); // CMP r2, r4
    let disp = (((wait_tm0 as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0x3A00_0000 | disp); // BLO wait_tm0
    // Update reload latch to 0xAA55 while running, then STRB low byte 0x33 -> reload = 0xAA33.
    a.load_imm32(1, 0xAA55);
    a.emit(0xE1C0_10B0);
    a.load_imm32(1, 0x33);
    a.emit(0xE5C0_1000); // STRB low -> TM0CNT_L+0
    // Live counter must still be near 0x1120..0x1300 (not 0xAA33).
    a.emit(0xE1D0_20B0);
    a.fail_if_out_of_range(1, 2, 0x1120, 0x1400);
    // Stop and re-enable with /1024 prescaler to observe exact reloaded value.
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B2);
    a.load_imm32(1, 0x0083);
    a.emit(0xE1C0_10B2);
    a.emit(0xE1D0_20B0);
    a.fail_if_ne(2, 2, 0xAA33);
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B2);

    // Case 2: TM1CNT_L — STRB high byte while timer is running.
    a.load_imm32(1, 0x2000);
    a.emit(0xE1C0_10B4); // TM1CNT_L = 0x2000
    a.load_imm32(1, 0x0080);
    a.emit(0xE1C0_10B6); // TM1CNT_H = enable /1
    let wait_tm1 = a.pc;
    a.emit(0xE1D0_20B4);
    a.load_imm32(4, 0x2120);
    a.emit(0xE152_0004);
    let disp = (((wait_tm1 as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0x3A00_0000 | disp);
    // Update reload latch to 0x33AA while running, then STRB high byte 0x77 -> reload = 0x77AA.
    a.load_imm32(1, 0x33AA);
    a.emit(0xE1C0_10B4);
    a.load_imm32(1, 0x77);
    a.emit(0xE5C0_1005); // STRB high -> TM1CNT_L+1
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B6);
    a.load_imm32(1, 0x0083);
    a.emit(0xE1C0_10B6);
    a.emit(0xE1D0_20B4);
    a.fail_if_ne(3, 2, 0x77AA);
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10B6);

    // Case 3: TM2CNT_L — STRB low byte while timer is stopped after counting.
    a.load_imm32(1, 0x4000);
    a.emit(0xE1C0_10B8);
    a.load_imm32(1, 0x0080);
    a.emit(0xE1C0_10BA);
    let wait_tm2 = a.pc;
    a.emit(0xE1D0_20B8);
    a.load_imm32(4, 0x4120);
    a.emit(0xE152_0004);
    let disp = (((wait_tm2 as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0x3A00_0000 | disp);
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10BA); // stop TM2 (latched counter is >= 0x4120)
    a.load_imm32(1, 0x5566);
    a.emit(0xE1C0_10B8); // reload = 0x5566 while stopped
    a.load_imm32(1, 0x88);
    a.emit(0xE5C0_1008); // STRB low -> reload = 0x5588 (not 0x4188)
    a.load_imm32(1, 0x0083);
    a.emit(0xE1C0_10BA);
    a.emit(0xE1D0_20B8);
    a.fail_if_ne(4, 2, 0x5588);
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10BA);

    // Case 4: TM3CNT_L — sequential STRB low (0xCD) + high (0xAB) while running -> reload = 0xABCD.
    a.load_imm32(1, 0x6000);
    a.emit(0xE1C0_10BC);
    a.load_imm32(1, 0x0080);
    a.emit(0xE1C0_10BE);
    let wait_tm3 = a.pc;
    a.emit(0xE1D0_20BC);
    a.load_imm32(4, 0x6120);
    a.emit(0xE152_0004);
    let disp = (((wait_tm3 as i32) - (a.pc as i32) - 8) / 4) as u32 & 0x00FF_FFFF;
    a.emit(0x3A00_0000 | disp);
    a.load_imm32(1, 0xCD);
    a.emit(0xE5C0_100C); // STRB low -> TM3CNT_L+0
    a.load_imm32(1, 0xAB);
    a.emit(0xE5C0_100D); // STRB high -> TM3CNT_L+1
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10BE);
    a.load_imm32(1, 0x0083);
    a.emit(0xE1C0_10BE);
    a.emit(0xE1D0_20BC);
    a.fail_if_ne(5, 2, 0xABCD);
    a.load_imm32(1, 0x0000);
    a.emit(0xE1C0_10BE);

    a.emit_pass_and_halt();
    a.finish()
}

/// Verifies 8-bit `STRB` writes to `REG_IF` (`0x0400_0202` / `0x0400_0203`) only acknowledge
/// bits in the written byte lane and do not clear pending IRQs in the untouched byte
/// (GBATEK `#gbainterruptcontrol`).
fn build_if_write8_rom() -> Vec<u8> {
    let mut a = ArmRom::new(b"IFWRITE8");

    a.load_imm32(0, 0x0400_0100); // TM0 base
    a.load_imm32(3, 0x0400_00B0); // DMA0 base
    a.load_imm32(7, 0x0400_0200); // IE/IF/IME base

    a.load_imm32(1, 0);
    a.emit(0xE1C7_10B8); // IME = 0
    a.emit(0xE1C7_10B0); // IE = 0
    a.load_imm32(1, 0xFFFF);
    a.emit(0xE1C7_10B2); // IF = 0xFFFF (ack all)

    // Raise Timer0 IRQ (bit 3 = 0x0008, low byte) and DMA0 IRQ (bit 8 = 0x0100, high byte).
    a.load_imm32(1, 0xFFF8);
    a.emit(0xE1C0_10B0);
    a.load_imm32(1, 0x00C0); // enable + irq
    a.emit(0xE1C0_10B2);
    for _ in 0..15 {
        a.emit(0xE1A0_0000);
    }
    a.load_imm32(1, 0);
    a.emit(0xE1C0_10B2);

    a.load_imm32(1, 0x0200_0000);
    a.emit(0xE583_1000);
    a.load_imm32(1, 0x0200_1000);
    a.emit(0xE583_1004);
    a.load_imm32(1, 0xC000_0001); // enable | irq | count=1
    a.emit(0xE583_1008);

    // Confirm both flags are pending.
    a.emit(0xE1D7_20B2); // LDRH r2, [IF]
    a.load_imm32(4, 0x0108);
    a.emit(0xE002_2004);
    a.fail_if_ne(1, 2, 0x0108);

    // STRB 0x08 -> IF low byte (0x0400_0202): must clear bit 3 while preserving bit 8!
    a.load_imm32(1, 0x08);
    a.emit(0xE5C7_1002);
    a.emit(0xE1D7_20B2);
    a.load_imm32(4, 0x0108);
    a.emit(0xE002_2004);
    a.fail_if_ne(2, 2, 0x0100);

    // Re-raise Timer0 IRQ so both bits are pending again.
    a.load_imm32(1, 0xFFF8);
    a.emit(0xE1C0_10B0);
    a.load_imm32(1, 0x00C0);
    a.emit(0xE1C0_10B2);
    for _ in 0..15 {
        a.emit(0xE1A0_0000);
    }
    a.load_imm32(1, 0);
    a.emit(0xE1C0_10B2);

    // STRB 0x01 -> IF high byte (0x0400_0203): must clear bit 8 while preserving bit 3!
    a.load_imm32(1, 0x01);
    a.emit(0xE5C7_1003);
    a.emit(0xE1D7_20B2);
    a.load_imm32(4, 0x0108);
    a.emit(0xE002_2004);
    a.fail_if_ne(3, 2, 0x0008);

    // Acknowledge remaining bit 3 via low byte STRB.
    a.load_imm32(1, 0x08);
    a.emit(0xE5C7_1002);
    a.emit(0xE1D7_20B2);
    a.load_imm32(4, 0x0108);
    a.emit(0xE002_2004);
    a.fail_if_ne(4, 2, 0x0000);

    a.emit_pass_and_halt();
    a.finish()
}

#[test]
fn test_dma_cnt_l_and_addr_8bit_strb_writes() {
    let rom = build_dma_write8_rom();
    let _gba = common::run_regression_rom("dma_write8", &rom, 5);
}

#[test]
fn test_timer_cnt_l_8bit_strb_preserves_reload_latch() {
    let rom = build_timer_write8_rom();
    let _gba = common::run_regression_rom("timer_write8", &rom, 5);
}

#[test]
fn test_reg_if_8bit_strb_clears_only_written_byte() {
    let rom = build_if_write8_rom();
    let _gba = common::run_regression_rom("if_write8", &rom, 5);
}
