mod common;

use common::{pixel_at, run_regression_rom};

#[test]
fn test_rom_gpu_11_oam_bgcnt() {
    let gba = run_regression_rom(
        "gpu_11_oam_bgcnt.gba",
        include_bytes!("../../tests/roms/gpu_11_oam_bgcnt.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 40, 40),
        0x0000_F800,
        "OAM shape == 3 must be hidden, leaving green backdrop at (40, 40)"
    );
}
