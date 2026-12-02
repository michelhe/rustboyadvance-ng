mod common;

use common::{pixel_at, run_regression_rom};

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
