use rustboyadvance_core::gpu::{CYCLES_FULL_REFRESH, DISPLAY_HEIGHT, DISPLAY_WIDTH};
use rustboyadvance_core::prelude::*;

fn arm_mov_imm(rd: u32, imm8: u32, rot_half: u32) -> u32 {
    0xE3A0_0000 | (rd << 12) | ((rot_half & 0xf) << 8) | (imm8 & 0xff)
}

fn arm_add_imm(rd: u32, rn: u32, imm8: u32) -> u32 {
    0xE280_0000 | (rn << 16) | (rd << 12) | (imm8 & 0xff)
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

fn arm_branch(cond: u32, word_offset: i32) -> u32 {
    let imm24 = ((word_offset - 2) as u32) & 0x00ff_ffff;
    (cond << 28) | 0x0A00_0000 | imm24
}

/// Builds a minimal GBA ROM that renders Mode 0 backdrop (palette[0]) and updates
/// palette[0] to a fresh RGB555 color once every VBlank (`VCOUNT == 160`).
///
/// Any horizontal tear seam (where top scanlines come from frame N+1 and bottom scanlines
/// come from frame N) immediately produces two distinct pixel colors inside a single
/// 240x160 framebuffer.
fn build_vblank_color_cycle_rom() -> Vec<u8> {
    let mut rom = vec![0u8; 0x1000];
    rom[0..4].copy_from_slice(&arm_branch(0xE, 48).to_le_bytes());
    rom[0xA0..0xAC].copy_from_slice(b"TEARTEST\0\0\0\0");
    rom[0xAC..0xB0].copy_from_slice(b"TEAR");
    rom[0xB2] = 0x96;
    let mut chk: u8 = 0;
    for &b in &rom[0xA0..0xBD] {
        chk = chk.wrapping_sub(b);
    }
    rom[0xBD] = chk.wrapping_sub(0x19);

    let mut code = vec![
        arm_mov_imm(4, 0x04, 4), // r4 = 0x0400_0000 (IO)
        arm_mov_imm(5, 0x05, 4), // r5 = 0x0500_0000 (Palette RAM)
        // DISPCNT = 0x0000 (Mode 0, force_blank off -> backdrop only)
        arm_mov_imm(0, 0x00, 0),
        arm_strh_imm(0, 4, 0x00),
        arm_mov_imm(6, 0x01, 0), // r6 = color counter
    ];

    let loop_start = code.len();
    // Wait until VCOUNT == 160 (start of VBlank)
    let wait_vblank = code.len();
    code.push(arm_ldrh_imm(0, 4, 0x06));
    code.push(arm_cmp_imm(0, 160));
    code.push(arm_branch(0x1, wait_vblank as i32 - code.len() as i32)); // BNE

    // Write new backdrop color into palette[0] during VBlank
    code.push(arm_add_imm(6, 6, 0x21)); // changes both R and G channels each frame
    code.push(arm_strh_imm(6, 5, 0x00));

    // Wait until VCOUNT != 160 so we only update once per frame
    let wait_leave_160 = code.len();
    code.push(arm_ldrh_imm(0, 4, 0x06));
    code.push(arm_cmp_imm(0, 160));
    code.push(arm_branch(0x0, wait_leave_160 as i32 - code.len() as i32)); // BEQ

    code.push(arm_branch(0xE, loop_start as i32 - code.len() as i32)); // B loop_start

    for (i, word) in code.iter().enumerate() {
        let off = 0xC0 + i * 4;
        rom[off..off + 4].copy_from_slice(&word.to_le_bytes());
    }
    rom
}

fn make_gba(rom: Vec<u8>) -> GameBoyAdvance {
    let bios = vec![0u8; 0x4000].into_boxed_slice();
    let gamepak = GamepakBuilder::new()
        .take_buffer(rom.into_boxed_slice())
        .without_backup_to_file()
        .build()
        .expect("build cartridge");
    let mut gba = GameBoyAdvance::new(bios, gamepak, NullAudio::new());
    gba.skip_bios();
    gba
}

fn assert_uniform_framebuffer(fb: &[u32], frame_idx: usize) {
    assert_eq!(fb.len(), DISPLAY_WIDTH * DISPLAY_HEIGHT);
    let expected = fb[0];
    for y in 0..DISPLAY_HEIGHT {
        let row_first = fb[y * DISPLAY_WIDTH];
        assert_eq!(
            row_first, expected,
            "horizontal tear detected at frame {} scanline {} (top={:#08x}, row={:#08x})",
            frame_idx, y, expected, row_first
        );
    }
}

/// Regression test for the cumulative `overshoot` drift bug in `GameBoyAdvance::frame()`.
///
/// Previously, `CYCLES_FULL_REFRESH.saturating_sub(cycles_ran)` always clamped to 0 when
/// `cycles_ran >= CYCLES_FULL_REFRESH`, causing `frame()` to drift forward out of VBlank
/// into VDraw after ~6,000+ frames and expose torn single-buffered frames.
#[test]
fn test_no_frame_drift_or_tearing_over_10500_frames() {
    let mut gba = make_gba(build_vblank_color_cycle_rom());
    let total_frames = 10_500usize;
    let mut prev_color = 0u32;
    let mut color_changes = 0usize;

    for frame in 1..=total_frames {
        gba.frame();

        // Check every frame for the first 50, then every 50th, plus the last 50 frames
        if frame <= 50 || frame % 50 == 0 || frame > total_frames - 50 {
            let ppu = gba.dump_ppu_registers();
            let dispstat = u16::from_str_radix(ppu.dispstat.trim_start_matches("0x"), 16)
                .expect("DISPSTAT hex string");
            assert_eq!(
                ppu.vcount, 227,
                "frame {} drifted out of VBlank end (VCOUNT={}, DISPSTAT={})",
                frame, ppu.vcount, ppu.dispstat
            );
            assert_eq!(
                dispstat & 1,
                0,
                "frame {} DISPSTAT VBlank flag should be cleared on line 227 (DISPSTAT={})",
                frame,
                ppu.dispstat
            );

            let expected_cycles = frame * CYCLES_FULL_REFRESH;
            let actual_cycles = gba.scheduler_timestamp();
            assert!(
                actual_cycles >= expected_cycles && actual_cycles - expected_cycles < 256,
                "frame {} cumulative cycle drift detected: expected ~{}, got {} (delta={})",
                frame,
                expected_cycles,
                actual_cycles,
                actual_cycles.saturating_sub(expected_cycles)
            );

            // Frame 1 has scanline 0 unrendered on cold boot (before first VBlankHBlank wrap);
            // every frame from frame 2 onward must be 100% uniform across all 160 scanlines.
            if frame >= 2 {
                let fb = gba.get_frame_buffer();
                assert_uniform_framebuffer(fb, frame);
                if fb[0] != prev_color {
                    color_changes += 1;
                    prev_color = fb[0];
                }
            }
        }
    }

    assert!(
        color_changes > 200,
        "expected VBlank color updates to advance across frames, saw only {} changes",
        color_changes
    );
}

#[test]
fn test_mid_vdraw_sampling_remains_tear_free() {
    let mut gba = make_gba(build_vblank_color_cycle_rom());
    for _ in 0..10 {
        gba.frame();
    }
    let completed_frame_color = gba.get_frame_buffer()[0];
    assert_uniform_framebuffer(gba.get_frame_buffer(), 10);

    // Stop deliberately mid-VDraw (VCOUNT == 80) during frame 11 while the next frame's
    // scanlines 0..=80 have already been rendered into the working back buffer.
    let mut overshoot = 0usize;
    let stopped = gba.frame_with_trace(&mut overshoot, |gba_ref, _cycle, _pc, _thumb, _op| {
        gba_ref.dump_ppu_registers().vcount == 80
    });
    assert!(stopped, "trace callback should stop at VCOUNT == 80");
    assert_eq!(gba.dump_ppu_registers().vcount, 80);

    // The presented framebuffer MUST still be the complete, tear-free frame 10!
    let mid_fb = gba.get_frame_buffer();
    assert_uniform_framebuffer(mid_fb, 11);
    assert_eq!(
        mid_fb[0], completed_frame_color,
        "mid-VDraw framebuffer read must stay latched to the previous complete VBlank frame"
    );
}

#[test]
fn test_frame_with_trace_has_zero_cumulative_drift() {
    let mut gba = make_gba(build_vblank_color_cycle_rom());
    let mut overshoot = 0usize;
    let total_frames = 500usize;

    for frame in 1..=total_frames {
        let stopped = gba.frame_with_trace(&mut overshoot, |_, _, _, _, _| false);
        assert!(!stopped);
        if frame >= 2 && (frame <= 10 || frame % 50 == 0) {
            assert_eq!(gba.dump_ppu_registers().vcount, 227);
            let expected = frame * CYCLES_FULL_REFRESH;
            let actual = gba.scheduler_timestamp();
            assert!(
                actual >= expected && actual - expected < 256,
                "frame_with_trace drifted at frame {}: expected ~{}, got {}",
                frame,
                expected,
                actual
            );
            assert_uniform_framebuffer(gba.get_frame_buffer(), frame);
        }
    }
}

#[test]
fn test_savestate_roundtrip_preserves_front_buffer_and_determinism() {
    let rom = build_vblank_color_cycle_rom();
    let mut live = make_gba(rom.clone());
    for _ in 0..100 {
        live.frame();
    }
    let state = live.save_state().expect("save_state should succeed");
    let expected_at_100 = live.get_frame_buffer().to_vec();
    let expected_hash_at_100 = live.framebuffer_sha256_hex();

    // Cold restore via from_saved_state must immediately expose the exact VBlank-latched frame
    let mut cold = GameBoyAdvance::from_saved_state(
        &state,
        vec![0u8; 0x4000].into_boxed_slice(),
        rom.clone().into_boxed_slice(),
        NullAudio::new(),
    )
    .expect("from_saved_state should succeed");
    assert_eq!(cold.get_frame_buffer(), expected_at_100.as_slice());
    assert_eq!(cold.framebuffer_sha256_hex(), expected_hash_at_100);

    // In-place restore_state must also immediately expose the exact VBlank-latched frame
    let mut restored = make_gba(rom);
    restored.frame();
    restored
        .restore_state(&state)
        .expect("restore_state should succeed");
    assert_eq!(restored.get_frame_buffer(), expected_at_100.as_slice());
    assert_eq!(restored.framebuffer_sha256_hex(), expected_hash_at_100);

    // Advance all three instances 200 more frames and verify bit-exact agreement and zero tearing
    for f in 101..=300 {
        live.frame();
        cold.frame();
        restored.frame();
        if f % 50 == 0 {
            assert_uniform_framebuffer(live.get_frame_buffer(), f);
        }
    }
    assert_eq!(cold.framebuffer_sha256_hex(), live.framebuffer_sha256_hex());
    assert_eq!(
        restored.framebuffer_sha256_hex(),
        live.framebuffer_sha256_hex()
    );
    assert_eq!(cold.scheduler_timestamp(), live.scheduler_timestamp());
    assert_eq!(restored.scheduler_timestamp(), live.scheduler_timestamp());
}
