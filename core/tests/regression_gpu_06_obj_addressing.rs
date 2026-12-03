mod common;

use common::{pixel_at, run_regression_rom};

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
