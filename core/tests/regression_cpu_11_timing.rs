mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_11_timing() {
    run_regression_rom(
        "cpu_11_timing.gba",
        include_bytes!("../../tests/roms/cpu_11_timing.gba"),
        30,
    );
}
