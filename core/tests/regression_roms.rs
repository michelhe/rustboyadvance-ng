//! Regression tests executing devkitPro-compiled C GBA test ROMs in-process.
//!
//! Each ROM in `tests/roms/*.c` includes `tests/roms/gba_test.h` and writes its
//! outcome to the IWRAM mailbox at `0x0300_7000`:
//!   - `0x0300_7000`: `0x50415353` ("PASS") or `0x4641494C` ("FAIL")
//!   - `0x0300_7004`: failing subtest code (0 on pass)
//!   - `0x0300_7008`: actual observed u32 value
//!   - `0x0300_700C`: expected u32 value

use rustboyadvance_core::prelude::*;

const MAILBOX_MAGIC_ADDR: u32 = 0x0300_7000;
const MAILBOX_CODE_ADDR: u32 = 0x0300_7004;
const MAILBOX_GOT_ADDR: u32 = 0x0300_7008;
const MAILBOX_EXPECTED_ADDR: u32 = 0x0300_700C;

const MAGIC_PASS: u32 = 0x5041_5353; // "PASS"
const MAGIC_FAIL: u32 = 0x4641_494C; // "FAIL"

/// Minimal 16 KiB ARM BIOS supporting:
/// - Reset / PrefetchAbort / DataAbort -> halt loop
/// - UndefinedInstruction (0x0004) -> records 0x554E4446 ("UNDF") at 0x03007010 & returns `MOVS PC, LR`
/// - SWI (0x0008) -> handles SWI 0x02 (Halt via STRB to 0x04000301) and returns `MOVS PC, LR`
/// - IRQ (0x0018) -> standard GBA BIOS trampoline calling `*(u32*)0x03007FFC`
fn make_regression_bios() -> Box<[u8]> {
    const BIOS_SIZE: usize = 0x4000;
    let mut bios = vec![0u8; BIOS_SIZE];

    let b = |from: usize, to: usize| -> [u8; 4] {
        let offset = ((to as i32) - (from as i32) - 8) / 4;
        (0xEA00_0000u32 | (offset as u32 & 0x00FF_FFFF)).to_le_bytes()
    };

    // Exception vector table (0x0000 - 0x001F)
    bios[0x0000..0x0004].copy_from_slice(&b(0x0000, 0x0080)); // reset -> halt
    bios[0x0004..0x0008].copy_from_slice(&b(0x0004, 0x0040)); // undef -> undef_handler
    bios[0x0008..0x000C].copy_from_slice(&b(0x0008, 0x0060)); // SWI   -> swi_handler
    bios[0x000C..0x0010].copy_from_slice(&b(0x000C, 0x0080)); // pabt  -> halt
    bios[0x0010..0x0014].copy_from_slice(&b(0x0010, 0x0080)); // dabt  -> halt
    bios[0x0014..0x0018].copy_from_slice(&0xE1A0_0000u32.to_le_bytes()); // NOP
    bios[0x0018..0x001C].copy_from_slice(&b(0x0018, 0x0020)); // IRQ   -> irq_handler
    bios[0x001C..0x0020].copy_from_slice(&0xE25E_F004u32.to_le_bytes()); // FIQ: SUBS PC, LR, #4

    // 0x0020: Standard GBA BIOS IRQ trampoline calling [0x03007FFC]
    let irq_handler: &[u32] = &[
        0xE92D_500F, // STMFD SP!, {R0-R3, R12, LR}
        0xE3A0_0301, // MOV   R0, #0x04000000
        0xE28F_E000, // ADD   LR, PC, #0       (points to LDMFD below)
        0xE510_F004, // LDR   PC, [R0, #-4]    (reads 0x03FFFFFC == 0x03007FFC)
        0xE8BD_500F, // LDMFD SP!, {R0-R3, R12, LR}
        0xE25E_F004, // SUBS  PC, LR, #4
    ];
    for (i, &w) in irq_handler.iter().enumerate() {
        let off = 0x0020 + i * 4;
        bios[off..off + 4].copy_from_slice(&w.to_le_bytes());
    }

    // 0x0040: Undefined instruction handler -> write 0x554E4446 ("UNDF") to 0x03007010 & return
    // PC-relative offsets: at 0x0044 PC=0x004C, 0x0058-0x004C = 12; at 0x0048 PC=0x0050, 0x005C-0x0050 = 12
    let undef_handler: &[u32] = &[
        0xE92D_0003, // 0x0040: STMFD SP!, {R0-R1}
        0xE59F_000C, // 0x0044: LDR   R0, [PC, #12] -> 0x0058
        0xE59F_100C, // 0x0048: LDR   R1, [PC, #12] -> 0x005C
        0xE580_1000, // 0x004C: STR   R1, [R0]
        0xE8BD_0003, // 0x0050: LDMFD SP!, {R0-R1}
        0xE1B0_F00E, // 0x0054: MOVS  PC, LR
        0x0300_7010, // 0x0058
        0x554E_4446, // 0x005C ("UNDF")
    ];
    for (i, &w) in undef_handler.iter().enumerate() {
        let off = 0x0040 + i * 4;
        bios[off..off + 4].copy_from_slice(&w.to_le_bytes());
    }

    // 0x0060: Minimal SWI handler (supports SWI 0x02 Halt; others no-op return)
    let swi_handler: &[u32] = &[
        0xE92D_0003, // 0x0060: STMFD SP!, {R0-R1}
        0xE14F_0000, // 0x0064: MRS   R0, SPSR
        0xE310_0020, // 0x0068: TST   R0, #0x20 (Thumb?)
        0x155E_0002, // 0x006C: LDRNEB R0, [LR, #-2]
        0x055E_0002, // 0x0070: LDREQB R0, [LR, #-2] (ARM SWI #0x020000 -> byte at LR-2 == 2)
        0xE350_0002, // 0x0074: CMP   R0, #2
        0x03A0_0301, // 0x0078: MOVEQ R0, #0x04000000
        0x03A0_1000, // 0x007C: MOVEQ R1, #0
        0x05C0_1301, // 0x0080: STREQB R1, [R0, #0x301] (REG_HALTCNT = Halt)
        0xE8BD_0003, // 0x0084: LDMFD SP!, {R0-R1}
        0xE1B0_F00E, // 0x0088: MOVS  PC, LR
    ];
    for (i, &w) in swi_handler.iter().enumerate() {
        let off = 0x0060 + i * 4;
        bios[off..off + 4].copy_from_slice(&w.to_le_bytes());
    }

    // 0x0090: Halt loop
    bios[0x0090..0x0094].copy_from_slice(&0xEAFF_FFFEu32.to_le_bytes());
    // Patch reset/pabt/dabt to 0x0090
    bios[0x0000..0x0004].copy_from_slice(&b(0x0000, 0x0090));
    bios[0x000C..0x0010].copy_from_slice(&b(0x000C, 0x0090));
    bios[0x0010..0x0014].copy_from_slice(&b(0x0010, 0x0090));

    bios.into_boxed_slice()
}

fn read_u32_debug(gba: &mut GameBoyAdvance, addr: u32) -> u32 {
    let bytes = gba.debug_read_slice(addr, 4);
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn make_gba(rom: &[u8]) -> GameBoyAdvance {
    let bios = make_regression_bios();
    let cartridge = GamepakBuilder::new()
        .buffer(rom)
        .without_backup_to_file()
        .build()
        .expect("failed to build cartridge");
    let mut gba = GameBoyAdvance::new(bios, cartridge, NullAudio::new());
    gba.skip_bios();
    gba
}

/// Run a devkitPro regression ROM until it writes PASS or FAIL to the IWRAM mailbox.
fn run_regression_rom(name: &str, rom: &[u8], max_frames: usize) -> GameBoyAdvance {
    let mut gba = make_gba(rom);
    for frame in 1..=max_frames {
        gba.frame();
        let magic = read_u32_debug(&mut gba, MAILBOX_MAGIC_ADDR);
        if magic == MAGIC_PASS {
            return gba;
        }
        if magic == MAGIC_FAIL {
            let code = read_u32_debug(&mut gba, MAILBOX_CODE_ADDR);
            let got = read_u32_debug(&mut gba, MAILBOX_GOT_ADDR);
            let expected = read_u32_debug(&mut gba, MAILBOX_EXPECTED_ADDR);
            panic!(
                "{} FAILED at frame {} (subtest #{}, got={:#010x}, expected={:#010x})\n{}",
                name,
                frame,
                code,
                got,
                expected,
                gba.format_state_dump()
            );
        }
    }
    panic!(
        "{} timed out after {} frames without writing PASS/FAIL\n{}",
        name,
        max_frames,
        gba.format_state_dump()
    );
}

#[test]
fn test_rom_smoke() {
    let gba = run_regression_rom(
        "smoke.gba",
        include_bytes!("../../tests/roms/smoke.gba"),
        30,
    );
    // Verify Mode 3 green pixel (0x03E0 -> R=0, G=31<<3=0xF8, B=0)
    assert_eq!(gba.get_frame_buffer()[0], 0x0000_F800);
}

#[test]
fn test_rom_cpu_01_unaligned_c() {
    run_regression_rom(
        "cpu_01_unaligned_c.gba",
        include_bytes!("../../tests/roms/cpu_01_unaligned_c.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_02_msr_imm_c() {
    run_regression_rom(
        "cpu_02_msr_imm_c.gba",
        include_bytes!("../../tests/roms/cpu_02_msr_imm_c.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_03_msr_mode() {
    run_regression_rom(
        "cpu_03_msr_mode.gba",
        include_bytes!("../../tests/roms/cpu_03_msr_mode.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_04_adc_carry() {
    run_regression_rom(
        "cpu_04_adc_carry.gba",
        include_bytes!("../../tests/roms/cpu_04_adc_carry.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_05_ldm_s_thumb() {
    run_regression_rom(
        "cpu_05_ldm_s_thumb.gba",
        include_bytes!("../../tests/roms/cpu_05_ldm_s_thumb.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_06_nested_exc() {
    run_regression_rom(
        "cpu_06_nested_exc.gba",
        include_bytes!("../../tests/roms/cpu_06_nested_exc.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_07_ldrt_mode() {
    run_regression_rom(
        "cpu_07_ldrt_mode.gba",
        include_bytes!("../../tests/roms/cpu_07_ldrt_mode.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_08_stm_block() {
    run_regression_rom(
        "cpu_08_stm_block.gba",
        include_bytes!("../../tests/roms/cpu_08_stm_block.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_09_undef() {
    run_regression_rom(
        "cpu_09_undef.gba",
        include_bytes!("../../tests/roms/cpu_09_undef.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_10_mul_v() {
    run_regression_rom(
        "cpu_10_mul_v.gba",
        include_bytes!("../../tests/roms/cpu_10_mul_v.gba"),
        30,
    );
}

#[test]
fn test_rom_cpu_11_timing() {
    run_regression_rom(
        "cpu_11_timing.gba",
        include_bytes!("../../tests/roms/cpu_11_timing.gba"),
        30,
    );
}

const DISPLAY_WIDTH: usize = 240;

fn pixel_at(gba: &GameBoyAdvance, x: usize, y: usize) -> u32 {
    gba.get_frame_buffer()[y * DISPLAY_WIDTH + x]
}

#[test]
fn test_rom_gpu_01_win1_bounds() {
    let gba = run_regression_rom(
        "gpu_01_win1_bounds.gba",
        include_bytes!("../../tests/roms/gpu_01_win1_bounds.gba"),
        30,
    );
    assert_eq!(pixel_at(&gba, 100, 80), 0x0000_F800, "(100, 80) inside WIN1 should be green");
    assert_eq!(pixel_at(&gba, 20, 80), 0x00F8_0000, "(20, 80) outside WIN1 should be red");
}

#[test]
fn test_rom_gpu_02_affine_line0() {
    let gba = run_regression_rom(
        "gpu_02_affine_line0.gba",
        include_bytes!("../../tests/roms/gpu_02_affine_line0.gba"),
        30,
    );
    assert_eq!(pixel_at(&gba, 10, 0), 0x00F8_0000, "row 0 should be red");
    assert_eq!(pixel_at(&gba, 10, 1), 0x0000_F800, "row 1 should be green");
    assert_eq!(pixel_at(&gba, 10, 2), 0x0000_00F8, "row 2 should be blue");
}

#[test]
fn test_rom_gpu_03_obj_transparent_prio() {
    let gba = run_regression_rom(
        "gpu_03_obj_transparent_prio.gba",
        include_bytes!("../../tests/roms/gpu_03_obj_transparent_prio.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 64, 64),
        0x00F8_0000,
        "(64, 64) should stay red after prio-0 transparent OBJ blocks prio-0 blue OBJ"
    );
    assert_eq!(
        pixel_at(&gba, 96, 64),
        0x0000_F800,
        "(96, 64) should draw green when prio-0 transparent OBJ left buffer transparent"
    );
}

#[test]
fn test_rom_gpu_04_mode3_black_mode6() {
    let gba = run_regression_rom(
        "gpu_04_mode3_black_mode6.gba",
        include_bytes!("../../tests/roms/gpu_04_mode3_black_mode6.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 10, 10),
        0x0000_0000,
        "Mode 3 pixel 0x8000 must render opaque black, not backdrop green"
    );
    assert_eq!(
        pixel_at(&gba, 11, 10),
        0x00F8_0000,
        "Mode 3 pixel 0x801F must render red with bit 15 ignored"
    );
}

#[test]
fn test_rom_gpu_05_bg_vram_bounds() {
    let gba = run_regression_rom(
        "gpu_05_bg_vram_bounds.gba",
        include_bytes!("../../tests/roms/gpu_05_bg_vram_bounds.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 4, 4),
        0x00F8_0000,
        "BG tile address >= 0x10000 must be transparent (red backdrop), not read OBJ VRAM"
    );
}

#[test]
fn test_rom_gpu_06_obj_addressing() {
    let gba = run_regression_rom(
        "gpu_06_obj_addressing.gba",
        include_bytes!("../../tests/roms/gpu_06_obj_addressing.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 16, 16),
        0x0000_F800,
        "Test A: 2D 8bpp odd tile=3 must mask bit 0 -> tile 2 (green)"
    );
    assert_eq!(
        pixel_at(&gba, 56, 16),
        0x0000_00F8,
        "Test B: OBJ tile 1023+1 must wrap 10-bit to tile 0 (blue)"
    );
    assert_eq!(
        pixel_at(&gba, 144, 4),
        0x00F8_0000,
        "Test C: 64x64 double-size affine at y=140 must wrap past Y=255 onto y=4 (red)"
    );
}

#[test]
fn test_rom_gpu_07_bitmap_nowrap() {
    let gba = run_regression_rom(
        "gpu_07_bitmap_nowrap.gba",
        include_bytes!("../../tests/roms/gpu_07_bitmap_nowrap.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 10, 10),
        0x0000_00F8,
        "(10, 10) inside Mode 5 160x128 viewport should be blue"
    );
    assert_eq!(
        pixel_at(&gba, 200, 10),
        0x00F8_0000,
        "(200, 10) outside Mode 5 viewport must be red backdrop even with BG2CNT bit 13 set"
    );
}

#[test]
fn test_rom_gpu_08_blending() {
    let gba = run_regression_rom(
        "gpu_08_blending.gba",
        include_bytes!("../../tests/roms/gpu_08_blending.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 20, 20),
        0x0050_0000,
        "Band 1: EVA=31 must clamp to 16 (RGB(10,0,0) -> 0x500000)"
    );
    assert_eq!(
        pixel_at(&gba, 20, 80),
        0x00A0_0000,
        "Band 2: backdrop must not self-blend (RGB(20,0,0) -> 0xA00000)"
    );
    assert_eq!(
        pixel_at(&gba, 20, 130),
        0x00F0_F0F0,
        "Band 3: do_darken(31, BLDY=1) must be 31 - ((31*1)>>4) = 30 -> 0xF0F0F0"
    );
}

#[test]
fn test_rom_gpu_09_win_wrap() {
    let gba = run_regression_rom(
        "gpu_09_win_wrap.gba",
        include_bytes!("../../tests/roms/gpu_09_win_wrap.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 10, 10),
        0x0000_F800,
        "(10, 10) inside wrapped WIN0 (x<40, y<40) should be green"
    );
    assert_eq!(
        pixel_at(&gba, 220, 140),
        0x0000_F800,
        "(220, 140) inside wrapped WIN0 (x>=200, y>=120) should be green"
    );
    assert_eq!(
        pixel_at(&gba, 120, 80),
        0x00F8_0000,
        "(120, 80) outside wrapped WIN0 should be red"
    );
}

#[test]
fn test_rom_gpu_10_dispstat() {
    run_regression_rom(
        "gpu_10_dispstat.gba",
        include_bytes!("../../tests/roms/gpu_10_dispstat.gba"),
        30,
    );
}

#[test]
fn test_rom_gpu_11_oam_bgcnt() {
    let gba = run_regression_rom(
        "gpu_11_oam_bgcnt.gba",
        include_bytes!("../../tests/roms/gpu_11_oam_bgcnt.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 40, 40),
        0x0000_F800,
        "OAM shape == 3 must be hidden, leaving green backdrop at (40, 40)"
    );
}

#[test]
fn test_rom_gpu_12_mosaic() {
    let gba = run_regression_rom(
        "gpu_12_mosaic.gba",
        include_bytes!("../../tests/roms/gpu_12_mosaic.gba"),
        30,
    );
    for y in 0..4 {
        for x in 0..4 {
            assert_eq!(
                pixel_at(&gba, x, y),
                0x00F8_0000,
                "BG0 4x4 mosaic block at ({}, {}) should all be red",
                x,
                y
            );
        }
        for x in 64..68 {
            assert_eq!(
                pixel_at(&gba, x, y),
                0x00F8_0000,
                "OBJ 4x4 mosaic block at ({}, {}) should all be red",
                x,
                y
            );
        }
    }
}
