use std::time::Instant;

use rustboyadvance_core::keypad::KEYINPUT_ALL_RELEASED;
use rustboyadvance_core::prelude::*;

fn arm_mov_imm(rd: u32, imm8: u32, rot_half: u32) -> u32 {
    0xE3A0_0000 | (rd << 12) | ((rot_half & 0xf) << 8) | (imm8 & 0xff)
}

fn arm_orr_imm(rd: u32, rn: u32, imm8: u32, rot_half: u32) -> u32 {
    0xE380_0000 | (rn << 16) | (rd << 12) | ((rot_half & 0xf) << 8) | (imm8 & 0xff)
}

fn arm_add_imm(rd: u32, rn: u32, imm8: u32) -> u32 {
    0xE280_0000 | (rn << 16) | (rd << 12) | (imm8 & 0xff)
}

fn arm_add_reg(rd: u32, rn: u32, rm: u32) -> u32 {
    0xE080_0000 | (rn << 16) | (rd << 12) | (rm & 0xf)
}

fn arm_eor_reg(rd: u32, rn: u32, rm: u32) -> u32 {
    0xE020_0000 | (rn << 16) | (rd << 12) | (rm & 0xf)
}

fn arm_add_reg_lsl(rd: u32, rn: u32, rm: u32, shift: u32) -> u32 {
    0xE080_0000 | (rn << 16) | (rd << 12) | ((shift & 0x1f) << 7) | (rm & 0xf)
}

fn arm_cmp_imm(rn: u32, imm8: u32) -> u32 {
    0xE350_0000 | (rn << 16) | (imm8 & 0xff)
}

fn arm_strh_imm(rd: u32, rn: u32, offset: u32) -> u32 {
    let hi = (offset >> 4) & 0xf;
    let lo = offset & 0xf;
    0xE1C0_00B0 | (rn << 16) | (rd << 12) | (hi << 8) | lo
}

fn arm_ldrh_imm(rd: u32, rn: u32, offset: u32) -> u32 {
    let hi = (offset >> 4) & 0xf;
    let lo = offset & 0xf;
    0xE1D0_00B0 | (rn << 16) | (rd << 12) | (hi << 8) | lo
}

fn arm_str_imm(rd: u32, rn: u32, offset: u32) -> u32 {
    0xE580_0000 | (rn << 16) | (rd << 12) | (offset & 0xfff)
}

fn arm_strh_reg(rd: u32, rn: u32, rm: u32) -> u32 {
    0xE180_00B0 | (rn << 16) | (rd << 12) | (rm & 0xf)
}

fn arm_branch(cond: u32, word_offset: i32) -> u32 {
    // ARM PC is current instruction + 8 (2 words)
    let imm24 = ((word_offset - 2) as u32) & 0x00ff_ffff;
    (cond << 28) | 0x0A00_0000 | imm24
}

/// Build a valid synthetic GBA ROM that exercises Mode 3 PPU, Timer0, APU MMIO,
/// DMA3, IWRAM, EWRAM, and per-frame KEYINPUT polling.
fn build_synthetic_test_rom() -> Vec<u8> {
    let mut rom = vec![0u8; 0x1000];
    // Header at 0x00..0xC0: entry point branches over header to 0xC0.
    // From 0x00 to 0xC0 is +48 words.
    let entry_branch = arm_branch(0xE, 48);
    rom[0..4].copy_from_slice(&entry_branch.to_le_bytes());

    // Game title (0xA0..0xAC) and game code (0xAC..0xB0)
    rom[0xA0..0xAC].copy_from_slice(b"REPLAYTEST\0\0");
    rom[0xAC..0xB0].copy_from_slice(b"RPLT");
    rom[0xB2] = 0x96; // Fixed header byte

    // Header checksum (0xBD)
    let mut chk: u8 = 0;
    for &b in &rom[0xA0..0xBD] {
        chk = chk.wrapping_sub(b);
    }
    rom[0xBD] = chk.wrapping_sub(0x19);

    // Emit ARM code starting at 0xC0:
    // r4 = 0x0400_0000 (IO base)
    // r5 = 0x0600_0000 (VRAM base)
    // r6 = 0x0300_0000 (IWRAM base)
    // r7 = 0x0200_0000 (EWRAM base)
    // r8 = rolling color/state accumulator
    // r9 = pixel byte offset
    let mut code: Vec<u32> = vec![
        arm_mov_imm(4, 0x04, 4), // r4 = 0x0400_0000 (0x04 ROR 8)
        arm_mov_imm(5, 0x06, 4), // r5 = 0x0600_0000
        arm_mov_imm(6, 0x03, 4), // r6 = 0x0300_0000
        arm_mov_imm(7, 0x02, 4), // r7 = 0x0200_0000
        // DISPCNT (0x04000000) = 0x0403 (Mode 3 + BG2)
        arm_mov_imm(0, 0x03, 0),
        arm_orr_imm(0, 0, 0x04, 12), // 0x04 ROR 24 = 0x0400
        arm_strh_imm(0, 4, 0x00),
        // SOUNDCNT_X (0x04000084) = 0x0080 (APU master enable)
        arm_mov_imm(0, 0x80, 0),
        arm_strh_imm(0, 4, 0x84),
        // SOUNDCNT_L (0x04000080) = 0x0033 (enable left/right vol)
        arm_mov_imm(0, 0x33, 0),
        arm_strh_imm(0, 4, 0x80),
        // Start Timer 0: TM0CNT_L (0x04000100) = 0x0000, TM0CNT_H (0x04000102) = 0x0080
        arm_add_imm(10, 4, 0x00),      // r10 = 0x04000000
        arm_orr_imm(10, 10, 0x01, 12), // r10 = 0x04000100
        arm_mov_imm(0, 0x00, 0),
        arm_strh_imm(0, 10, 0x00),
        arm_mov_imm(0, 0x80, 0),
        arm_strh_imm(0, 10, 0x02),
        // Initialize state
        arm_mov_imm(8, 0x1F, 0), // initial color/state
        arm_mov_imm(9, 0x00, 0), // pixel offset
    ];

    // Main loop: wait for VCOUNT == 160
    let loop_start = code.len();
    // wait_vblank:
    let wait_vblank = code.len();
    code.push(arm_ldrh_imm(0, 4, 0x06)); // r0 = VCOUNT
    code.push(arm_cmp_imm(0, 160));
    let b_wait_vblank = wait_vblank as i32 - code.len() as i32;
    code.push(arm_branch(0x1, b_wait_vblank)); // BNE wait_vblank

    // Read KEYINPUT (0x04000130 = r10 + 0x30) and TM0CNT_L (r10 + 0x00)
    code.push(arm_ldrh_imm(1, 10, 0x30)); // r1 = KEYINPUT
    code.push(arm_ldrh_imm(2, 10, 0x00)); // r2 = TM0CNT_L

    // Mix r8 = (r8 + (r8 << 3) + 17) ^ r1 ^ r2
    code.push(arm_add_reg_lsl(8, 8, 8, 3));
    code.push(arm_add_imm(8, 8, 17));
    code.push(arm_eor_reg(8, 8, 1));
    code.push(arm_eor_reg(8, 8, 2));

    // Store mixed state to IWRAM[0] and EWRAM[0]
    code.push(arm_str_imm(8, 6, 0));
    code.push(arm_str_imm(8, 7, 0));

    // Write 32 pixels (64 bytes) to IWRAM[0x100..0x140] and DMA3 them to VRAM
    code.push(arm_orr_imm(11, 6, 0x01, 12)); // r11 = 0x0300_0100
    code.push(arm_mov_imm(3, 0, 0)); // i = 0
    let fill_loop = code.len();
    code.push(arm_add_reg(0, 8, 3));
    code.push(arm_strh_reg(0, 11, 3));
    code.push(arm_add_imm(3, 3, 2));
    code.push(arm_cmp_imm(3, 64)); // 32 pixels (64 bytes)
    let b_fill = fill_loop as i32 - code.len() as i32;
    code.push(arm_branch(0x1, b_fill)); // BNE fill_loop

    // Trigger DMA3: SAD = r11, DAD = r5 + r9, CNT_L = 32, CNT_H = 0x8000 (enable, 16-bit)
    code.push(arm_str_imm(11, 4, 0xD4)); // REG_DMA3SAD
    code.push(arm_add_reg(0, 5, 9));
    code.push(arm_str_imm(0, 4, 0xD8)); // REG_DMA3DAD
    code.push(arm_mov_imm(0, 32, 0));
    code.push(arm_strh_imm(0, 4, 0xDC)); // REG_DMA3CNT_L
    code.push(arm_mov_imm(0, 0x80, 12)); // 0x80 ROR 24 = 0x8000
    code.push(arm_strh_imm(0, 4, 0xDE)); // REG_DMA3CNT_H

    // Advance pixel byte offset r9 by 64, wrap at 16384 (0x4000)
    code.push(arm_add_imm(9, 9, 64));
    code.push(arm_mov_imm(0, 0x40, 12)); // 0x4000
    code.push(0xE159_0000); // CMP r9, r0
    code.push(0x23A0_9000); // MOVCS r9, #0

    // Wait until VCOUNT != 160 so we execute once per frame
    let wait_draw = code.len();
    code.push(arm_ldrh_imm(0, 4, 0x06));
    code.push(arm_cmp_imm(0, 160));
    let b_wait_draw = wait_draw as i32 - code.len() as i32;
    code.push(arm_branch(0x0, b_wait_draw)); // BEQ wait_draw

    let b_main = loop_start as i32 - code.len() as i32;
    code.push(arm_branch(0xE, b_main)); // B loop_start

    for (i, word) in code.iter().enumerate() {
        let off = 0xC0 + i * 4;
        rom[off..off + 4].copy_from_slice(&word.to_le_bytes());
    }

    rom
}

fn make_gba(rom: &[u8]) -> GameBoyAdvance {
    let bios = vec![0u8; 0x4000].into_boxed_slice();
    let gamepak = GamepakBuilder::new()
        .take_buffer(rom.to_vec().into_boxed_slice())
        .without_backup_to_file()
        .build()
        .expect("synthetic ROM should parse");
    let mut gba = GameBoyAdvance::new(bios, gamepak, NullAudio::new());
    gba.skip_bios();
    gba
}

fn apply_pressed_mask(gba: &mut GameBoyAdvance, pressed_mask: u16) {
    *gba.get_key_state_mut() = (!pressed_mask) & KEYINPUT_ALL_RELEASED;
}

#[test]
fn test_deterministic_replay_matches_framebuffer_hash_and_full_state() {
    let rom = build_synthetic_test_rom();
    let mut live = make_gba(&rom);

    // Warm up for 30 frames with varied inputs.
    for f in 0..30u16 {
        apply_pressed_mask(&mut live, (f * 7) & 0x03ff);
        live.frame();
    }

    // Capture start-of-window snapshot and measure latency/size.
    let t0 = Instant::now();
    let start_state = live.save_state().expect("save_state should succeed");
    let save_elapsed = t0.elapsed();
    assert!(
        start_state.len() > 100_000,
        "expected full save state, got {} bytes",
        start_state.len()
    );

    // Run 120 frames uninterrupted while logging per-frame pressed key masks.
    let mut recorded_inputs: Vec<u16> = Vec::with_capacity(120);
    for f in 0..120u16 {
        let mask = match f % 9 {
            0 => 0,
            1 => 1 << 0,              // A
            2 => 1 << 4,              // Right
            3 => (1 << 4) | (1 << 0), // Right + A
            4 => 1 << 6,              // Up
            5 => 1 << 1,              // B
            6 => (1 << 7) | (1 << 8), // Down + R
            7 => 1 << 3,              // Start
            _ => 1 << 9,              // L
        };
        recorded_inputs.push(mask);
        apply_pressed_mask(&mut live, mask);
        live.frame();
    }

    let expected_hash = live.framebuffer_sha256_hex();
    let expected_fb = live.get_frame_buffer().to_vec();
    let expected_iwram = live.get_iwram().to_vec();
    let expected_ewram = live.get_ewram().to_vec();
    let expected_vram = live.get_vram().to_vec();
    let expected_cpu_json = live.dump_cpu_registers_json();
    let expected_ppu_json = live.dump_ppu_registers_json();
    let expected_apu_json = live.dump_apu_registers_json();

    // Ensure the synthetic ROM actually rendered non-black dynamic pixels.
    assert!(
        expected_fb.iter().any(|&px| (px & 0x00ff_ffff) != 0),
        "synthetic ROM should draw visible pixels"
    );

    // Path 1: Cold replay via GameBoyAdvance::from_saved_state
    let mut replayed_cold = GameBoyAdvance::from_saved_state(
        &start_state,
        vec![0u8; 0x4000].into_boxed_slice(),
        rom.clone().into_boxed_slice(),
        NullAudio::new(),
    )
    .expect("from_saved_state should succeed");

    for &mask in &recorded_inputs {
        apply_pressed_mask(&mut replayed_cold, mask);
        replayed_cold.frame();
    }

    assert_eq!(
        replayed_cold.framebuffer_sha256_hex(),
        expected_hash,
        "from_saved_state replay framebuffer SHA-256 mismatch"
    );
    assert_eq!(replayed_cold.get_frame_buffer(), expected_fb.as_slice());
    assert_eq!(replayed_cold.get_iwram(), expected_iwram.as_slice());
    assert_eq!(replayed_cold.get_ewram(), expected_ewram.as_slice());
    assert_eq!(replayed_cold.get_vram(), expected_vram.as_slice());
    assert_eq!(replayed_cold.dump_cpu_registers_json(), expected_cpu_json);
    assert_eq!(replayed_cold.dump_ppu_registers_json(), expected_ppu_json);
    assert_eq!(replayed_cold.dump_apu_registers_json(), expected_apu_json);

    // Path 2: In-place restore_state on a diverged instance (tests scheduler/io_devs rewiring!)
    for f in 0..25u16 {
        apply_pressed_mask(&mut live, (f ^ 0x55) & 0x03ff);
        live.frame();
    }
    assert_ne!(
        live.framebuffer_sha256_hex(),
        expected_hash,
        "diverged execution should change framebuffer"
    );

    live.restore_state(&start_state)
        .expect("restore_state should succeed");
    for &mask in &recorded_inputs {
        apply_pressed_mask(&mut live, mask);
        live.frame();
    }

    assert_eq!(
        live.framebuffer_sha256_hex(),
        expected_hash,
        "restore_state replay framebuffer SHA-256 mismatch"
    );
    assert_eq!(live.get_iwram(), expected_iwram.as_slice());
    assert_eq!(live.get_ewram(), expected_ewram.as_slice());
    assert_eq!(live.get_vram(), expected_vram.as_slice());
    assert_eq!(live.dump_cpu_registers_json(), expected_cpu_json);

    // Verify different inputs produce a different framebuffer hash (proving input sensitivity)
    let mut altered = GameBoyAdvance::from_saved_state(
        &start_state,
        vec![0u8; 0x4000].into_boxed_slice(),
        rom.into_boxed_slice(),
        NullAudio::new(),
    )
    .expect("from_saved_state should succeed");
    for (idx, &mask) in recorded_inputs.iter().enumerate() {
        let tweaked = if idx == 10 { mask ^ (1 << 2) } else { mask };
        apply_pressed_mask(&mut altered, tweaked);
        altered.frame();
    }
    assert_ne!(
        altered.framebuffer_sha256_hex(),
        expected_hash,
        "changing a single frame input must change final framebuffer hash"
    );

    eprintln!(
        "[determinism bench] save_state size={} bytes, latency={:?}, hash={}",
        start_state.len(),
        save_elapsed,
        expected_hash
    );
}

#[test]
fn test_register_and_memory_dumps() {
    let rom = build_synthetic_test_rom();
    let mut gba = make_gba(&rom);
    for _ in 0..5 {
        gba.frame();
    }

    let cpu: serde_json::Value =
        serde_json::from_str(&gba.dump_cpu_registers_json()).expect("valid CPU JSON");
    assert!(cpu.get("r0").is_some());
    assert!(cpu.get("r15").is_some());
    assert!(cpu.get("cpsr").is_some());
    assert!(cpu.get("spsr").is_some());
    assert!(cpu.get("mode").is_some());
    assert_eq!(cpu["state"], "ARM");
    assert_eq!(cpu["thumb"], false);
    assert!(cpu["flags"].is_object());

    let ppu: serde_json::Value =
        serde_json::from_str(&gba.dump_ppu_registers_json()).expect("valid PPU JSON");
    assert_eq!(ppu["DISPCNT"], "0x0403");
    assert!(ppu.get("DISPSTAT").is_some());
    assert!(ppu.get("VCOUNT").is_some());
    assert!(ppu.get("BLDCNT").is_some());
    assert!(ppu.get("WININ").is_some());

    let apu: serde_json::Value =
        serde_json::from_str(&gba.dump_apu_registers_json()).expect("valid APU JSON");
    assert_eq!(apu["registers"]["SOUNDCNT_L"], "0x0033");
    assert_eq!(apu["registers"]["SOUNDCNT_X"], "0x0080");
    assert!(apu["mmio_halfwords"].get("0x04000060").is_some());
    assert!(apu["mmio_halfwords"].get("0x040000a6").is_some());

    assert_eq!(gba.get_iwram().len(), 32 * 1024);
    assert_eq!(gba.get_ewram().len(), 256 * 1024);
    assert_eq!(gba.get_vram().len(), 128 * 1024);
    assert_eq!(gba.get_oam().len(), 1024);
    assert_eq!(gba.get_palette_ram().len(), 1024);
}
