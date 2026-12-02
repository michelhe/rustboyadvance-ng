mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_10_mul_v() {
    run_regression_rom(
        "cpu_10_mul_v.gba",
        include_bytes!("../../tests/roms/cpu_10_mul_v.gba"),
        30,
    );
}
