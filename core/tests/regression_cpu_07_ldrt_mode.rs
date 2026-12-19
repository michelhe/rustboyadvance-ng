mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_07_ldrt_mode() {
    run_regression_rom(
        "cpu_07_ldrt_mode.gba",
        include_bytes!("../../tests/roms/cpu_07_ldrt_mode.gba"),
        30,
    );
}
