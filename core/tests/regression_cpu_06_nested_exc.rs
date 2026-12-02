mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_06_nested_exc() {
    run_regression_rom(
        "cpu_06_nested_exc.gba",
        include_bytes!("../../tests/roms/cpu_06_nested_exc.gba"),
        30,
    );
}
