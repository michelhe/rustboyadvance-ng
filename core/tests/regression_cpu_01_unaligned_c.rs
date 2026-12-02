mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_01_unaligned_c() {
    run_regression_rom(
        "cpu_01_unaligned_c.gba",
        include_bytes!("../../tests/roms/cpu_01_unaligned_c.gba"),
        30,
    );
}
