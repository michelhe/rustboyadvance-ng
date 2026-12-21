mod common;

use common::{pixel_at, run_regression_rom};

const RED: u32 = 0x00F8_0000;
const GREEN: u32 = 0x0000_F800;

#[test]
fn test_rom_gpu_13_bg_enable_delay() {
    let gba = run_regression_rom(
        "gpu_13_bg_enable_delay.gba",
        include_bytes!("../../tests/roms/gpu_13_bg_enable_delay.gba"),
        30,
    );

    assert_eq!(
        pixel_at(&gba, 120, 40),
        RED,
        "scanline 40 (before mid-frame enable) should be backdrop red"
    );
    assert_eq!(
        pixel_at(&gba, 120, 41),
        RED,
        "scanline 41 (warm-up line 1) should stay backdrop red"
    );
    assert_eq!(
        pixel_at(&gba, 120, 42),
        RED,
        "scanline 42 (warm-up line 2) should stay backdrop red"
    );
    assert_eq!(
        pixel_at(&gba, 120, 43),
        GREEN,
        "scanline 43 (3 scanlines after enable) should render BG0 green"
    );
    assert_eq!(
        pixel_at(&gba, 120, 100),
        GREEN,
        "scanline 100 should continue rendering BG0 green"
    );
}
