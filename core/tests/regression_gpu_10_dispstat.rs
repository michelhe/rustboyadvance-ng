mod common;

use common::run_regression_rom;

#[test]
fn test_rom_gpu_10_dispstat() {
    run_regression_rom(
        "gpu_10_dispstat.gba",
        include_bytes!("../../tests/roms/gpu_10_dispstat.gba"),
        30,
    );
}
