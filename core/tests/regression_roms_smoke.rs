mod common;

use common::run_regression_rom;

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
