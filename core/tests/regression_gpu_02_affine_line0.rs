mod common;

use common::{pixel_at, run_regression_rom};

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
