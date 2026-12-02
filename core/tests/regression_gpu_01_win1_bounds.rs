mod common;

use common::{pixel_at, run_regression_rom};

#[test]
fn test_rom_gpu_01_win1_bounds() {
    let gba = run_regression_rom(
        "gpu_01_win1_bounds.gba",
        include_bytes!("../../tests/roms/gpu_01_win1_bounds.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 100, 80),
        0x0000_F800,
        "(100, 80) inside WIN1 should be green"
    );
    assert_eq!(
        pixel_at(&gba, 20, 80),
        0x00F8_0000,
        "(20, 80) outside WIN1 should be red"
    );
}
