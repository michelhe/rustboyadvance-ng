mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_03_msr_mode() {
    run_regression_rom(
        "cpu_03_msr_mode.gba",
        include_bytes!("../../tests/roms/cpu_03_msr_mode.gba"),
        30,
    );
}
