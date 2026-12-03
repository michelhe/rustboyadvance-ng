mod common;

use common::{pixel_at, run_regression_rom};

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
