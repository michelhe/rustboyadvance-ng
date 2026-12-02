mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_02_msr_imm_c() {
    run_regression_rom(
        "cpu_02_msr_imm_c.gba",
        include_bytes!("../../tests/roms/cpu_02_msr_imm_c.gba"),
        30,
    );
}
