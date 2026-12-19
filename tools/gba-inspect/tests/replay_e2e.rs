use std::fs;
use std::process::Command;

use rustboyadvance_core::keypad::KEYINPUT_ALL_RELEASED;
use rustboyadvance_core::prelude::*;

fn arm_mov_imm(rd: u32, imm8: u32, rot_half: u32) -> u32 {
    0xE3A0_0000 | (rd << 12) | ((rot_half & 0xf) << 8) | (imm8 & 0xff)
}

fn arm_orr_imm(rd: u32, rn: u32, imm8: u32, rot_half: u32) -> u32 {
    0xE380_0000 | (rn << 16) | (rd << 12) | ((rot_half & 0xf) << 8) | (imm8 & 0xff)
}

fn arm_add_imm(rd: u32, rn: u32, imm8: u32) -> u32 {
    0xE280_0000 | (rn << 16) | (rd << 12) | (imm8 & 0xff)
}

fn arm_eor_reg(rd: u32, rn: u32, rm: u32) -> u32 {
    0xE020_0000 | (rn << 16) | (rd << 12) | (rm & 0xf)
}

fn arm_cmp_imm(rn: u32, imm8: u32) -> u32 {
    0xE350_0000 | (rn << 16) | (imm8 & 0xff)
}

fn arm_strh_imm(rd: u32, rn: u32, offset: u32) -> u32 {
    let hi = (offset >> 4) & 0xf;
    let lo = offset & 0xf;
    0xE1C0_00B0 | (rn << 16) | (rd << 12) | (hi << 8) | lo
}

fn arm_ldrh_imm(rd: u32, rn: u32, offset: u32) -> u32 {
    let hi = (offset >> 4) & 0xf;
    let lo = offset & 0xf;
    0xE1D0_00B0 | (rn << 16) | (rd << 12) | (hi << 8) | lo
}

fn arm_strh_reg(rd: u32, rn: u32, rm: u32) -> u32 {
    0xE180_00B0 | (rn << 16) | (rd << 12) | (rm & 0xf)
}

fn arm_branch(cond: u32, word_offset: i32) -> u32 {
    let imm24 = ((word_offset - 2) as u32) & 0x00ff_ffff;
    (cond << 28) | 0x0A00_0000 | imm24
}

fn build_e2e_test_rom() -> Vec<u8> {
    let mut rom = vec![0u8; 0x1000];
    rom[0..4].copy_from_slice(&arm_branch(0xE, 48).to_le_bytes());
    rom[0xA0..0xAC].copy_from_slice(b"CLIREPLAY\0\0\0");
    rom[0xAC..0xB0].copy_from_slice(b"CLRP");
    rom[0xB2] = 0x96;
    let mut chk: u8 = 0;
    for &b in &rom[0xA0..0xBD] {
        chk = chk.wrapping_sub(b);
    }
    rom[0xBD] = chk.wrapping_sub(0x19);

    let mut code = vec![
        arm_mov_imm(4, 0x04, 4),      // r4 = 0x0400_0000
        arm_mov_imm(5, 0x06, 4),      // r5 = 0x0600_0000
        arm_orr_imm(10, 4, 0x01, 12), // r10 = 0x0400_0100
        // DISPCNT = 0x0403
        arm_mov_imm(0, 0x03, 0),
        arm_orr_imm(0, 0, 0x04, 12),
        arm_strh_imm(0, 4, 0x00),
        arm_mov_imm(8, 0x25, 0), // color accumulator
        arm_mov_imm(9, 0x00, 0), // VRAM byte offset
    ];

    let loop_start = code.len();
    let wait_vblank = code.len();
    code.push(arm_ldrh_imm(0, 4, 0x06));
    code.push(arm_cmp_imm(0, 160));
    code.push(arm_branch(0x1, wait_vblank as i32 - code.len() as i32));

    code.push(arm_ldrh_imm(1, 10, 0x30)); // KEYINPUT
    code.push(arm_add_imm(8, 8, 31));
    code.push(arm_eor_reg(8, 8, 1));
    code.push(arm_strh_reg(8, 5, 9));
    code.push(arm_add_imm(9, 9, 2));

    let wait_draw = code.len();
    code.push(arm_ldrh_imm(0, 4, 0x06));
    code.push(arm_cmp_imm(0, 160));
    code.push(arm_branch(0x0, wait_draw as i32 - code.len() as i32));
    code.push(arm_branch(0xE, loop_start as i32 - code.len() as i32));

    for (i, word) in code.iter().enumerate() {
        let off = 0xC0 + i * 4;
        rom[off..off + 4].copy_from_slice(&word.to_le_bytes());
    }
    rom
}

#[test]
fn test_gba_inspect_cli_deterministic_replay_end_to_end() {
    let tmp_dir = std::env::temp_dir().join(format!("rba_gba_inspect_e2e_{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp_dir);
    fs::create_dir_all(&tmp_dir).expect("create temp dir");

    let rom_bytes = build_e2e_test_rom();
    let bios_bytes = vec![0u8; 0x4000];
    let rom_path = tmp_dir.join("test.gba");
    let bios_path = tmp_dir.join("bios.bin");
    let state_path = tmp_dir.join("start.state");
    let inputs_path = tmp_dir.join("inputs.json");
    let png_path = tmp_dir.join("out.png");

    fs::write(&rom_path, &rom_bytes).expect("write rom");
    fs::write(&bios_path, &bios_bytes).expect("write bios");

    let gamepak = GamepakBuilder::new()
        .take_buffer(rom_bytes.into_boxed_slice())
        .without_backup_to_file()
        .build()
        .expect("build gamepak");
    let mut gba = GameBoyAdvance::new(bios_bytes.into_boxed_slice(), gamepak, NullAudio::new());
    gba.skip_bios();

    // Warm up 20 frames
    for _ in 0..20 {
        gba.frame();
    }
    let start_state = gba.save_state().expect("save_state");
    fs::write(&state_path, &start_state).expect("write state");

    // Run 60 frames with RLE input runs: [mask, count]
    let runs: &[(u16, usize)] = &[(0, 15), (1 << 0, 10), (1 << 4, 20), (0x0013, 15)];
    for &(mask, count) in runs {
        for _ in 0..count {
            *gba.get_key_state_mut() = (!mask) & KEYINPUT_ALL_RELEASED;
            gba.frame();
        }
    }
    let expected_sha256 = gba.framebuffer_sha256_hex();

    let runs_json: Vec<[usize; 2]> = runs.iter().map(|&(m, c)| [m as usize, c]).collect();
    let inputs_json = serde_json::to_string_pretty(&serde_json::json!({
        "version": 1,
        "format": "rle-pressed-mask",
        "startFrame": 20,
        "frameCount": 60,
        "runs": runs_json,
    }))
    .expect("serialize inputs.json");
    fs::write(&inputs_path, inputs_json).expect("write inputs.json");

    let bin = env!("CARGO_BIN_EXE_gba-inspect");
    let output = Command::new(bin)
        .arg("--rom")
        .arg(&rom_path)
        .arg("--bios")
        .arg(&bios_path)
        .arg("--state")
        .arg(&state_path)
        .arg("--inputs")
        .arg(&inputs_path)
        .arg("--dump-png")
        .arg(&png_path)
        .arg("--dump-state")
        .output()
        .expect("run gba-inspect");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "gba-inspect failed: status={:?}\nstdout:\n{}\nstderr:\n{}",
        output.status,
        stdout,
        stderr
    );
    assert!(
        stdout.contains(&format!("FRAMEBUFFER_SHA256={}", expected_sha256)),
        "expected SHA-256 {} in stdout:\n{}",
        expected_sha256,
        stdout
    );
    assert!(
        stdout.contains("=== CPU ==="),
        "expected register summary in stdout"
    );

    let png_bytes = fs::read(&png_path).expect("read dumped png");
    assert!(
        png_bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]),
        "dumped file must be a valid PNG"
    );

    let _ = fs::remove_dir_all(&tmp_dir);
}
