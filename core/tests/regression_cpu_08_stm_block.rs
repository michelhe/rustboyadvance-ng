mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_08_stm_block() {
    run_regression_rom(
        "cpu_08_stm_block.gba",
        include_bytes!("../../tests/roms/cpu_08_stm_block.gba"),
        30,
    );
}
