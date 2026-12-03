mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_09_undef() {
    run_regression_rom(
        "cpu_09_undef.gba",
        include_bytes!("../../tests/roms/cpu_09_undef.gba"),
        30,
    );
}
