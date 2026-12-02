mod common;

use common::{pixel_at, run_regression_rom};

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
