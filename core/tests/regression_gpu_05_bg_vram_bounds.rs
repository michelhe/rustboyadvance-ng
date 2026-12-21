mod common;

use common::{pixel_at, run_regression_rom};

#[test]
fn test_rom_gpu_05_bg_vram_bounds() {
    let gba = run_regression_rom(
        "gpu_05_bg_vram_bounds.gba",
        include_bytes!("../../tests/roms/gpu_05_bg_vram_bounds.gba"),
        30,
    );
    assert_eq!(
        pixel_at(&gba, 4, 4),
        0x00F8_0000,
        "BG tile address >= 0x10000 must be transparent (red backdrop), not read OBJ VRAM"
    );
}
