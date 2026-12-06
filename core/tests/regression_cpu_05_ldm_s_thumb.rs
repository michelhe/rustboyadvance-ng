mod common;

use common::run_regression_rom;

#[test]
fn test_rom_cpu_05_ldm_s_thumb() {
    run_regression_rom(
        "cpu_05_ldm_s_thumb.gba",
        include_bytes!("../../tests/roms/cpu_05_ldm_s_thumb.gba"),
        30,
    );
}
