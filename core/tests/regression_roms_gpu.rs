mod common;

use common::{pixel_at, run_regression_rom};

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
