mod common;

use common::{pixel_at, run_regression_rom};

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
