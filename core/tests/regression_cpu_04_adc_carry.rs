mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_04_adc_carry() {
    run_regression_rom(
        "cpu_04_adc_carry.gba",
        include_bytes!("../../tests/roms/cpu_04_adc_carry.gba"),
        30,
    );
}
