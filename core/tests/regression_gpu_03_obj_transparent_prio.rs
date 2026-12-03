mod common;

use common::{pixel_at, run_regression_rom};

#[test]
fn test_rom_gpu_03_obj_transparent_prio() {
    let gba = run_regression_rom(
        "gpu_03_obj_transparent_prio.gba",
        include_bytes!("../../tests/roms/gpu_03_obj_transparent_prio.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 64, 64),
        0x00F8_0000,
        "(64, 64) should stay red after prio-0 transparent OBJ blocks prio-0 blue OBJ"
    );
    assert_eq!(
        pixel_at(&gba, 96, 64),
        0x0000_F800,
        "(96, 64) should draw green when prio-0 transparent OBJ left buffer transparent"
    );
}
