mod common;

use common::{pixel_at, run_regression_rom};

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
