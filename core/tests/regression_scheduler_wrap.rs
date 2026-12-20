mod common;

use rustboyadvance_core::gpu::CYCLES_FULL_REFRESH;

/// Minimal ARM GBA ROM that:
/// - Enables VBlank IRQ (DISPSTAT, IE, IME) and counts VBlanks at IWRAM `0x0300_0200`.
/// - On VBlank #6, enables Timer 0 (`TM0CNT_L = 0`, `TM0CNT_H = 0x00C0`, prescaler /1, IRQ enabled),
///   which overflows every 65,536 cycles (~4.28 times per frame).
/// - Counts Timer 0 IRQs at IWRAM `0x0300_0204` and records a live `TM0CNT_L` read at `0x0300_0208`.
fn build_vblank_and_timer_rom() -> Vec<u8> {
    let mut rom = vec![0u8; 0x1000];
    let write_u32 = |buf: &mut [u8], off: usize, w: u32| {
        buf[off..off + 4].copy_from_slice(&w.to_le_bytes());
    };

    // Entry branch: 0x0000 -> 0x0100
    write_u32(&mut rom, 0x0000, 0xEA00_003E);

    // Valid GBA header title + complement checksum
    let title = b"SCHEDWRAP";
    rom[0xA0..0xA0 + title.len()].copy_from_slice(title);
    let mut chk: u8 = 0;
    for &b in &rom[0xA0..=0xBC] {
        chk = chk.wrapping_sub(b);
    }
    rom[0xBD] = chk.wrapping_sub(0x19);

    // IRQ handler at 0x0800_0200:
    let handler: &[u32] = &[
        0xE3A0_0301, // 0x200: MOV   r0, #0x0400_0000
        0xE280_0C02, // 0x204: ADD   r0, r0, #0x200       ; 0x0400_0200 (IE/IF)
        0xE1D0_10B2, // 0x208: LDRH  r1, [r0, #2]         ; IF
        0xE1C0_10B2, // 0x20C: STRH  r1, [r0, #2]         ; ack all pending
        0xE3A0_2403, // 0x210: MOV   r2, #0x0300_0000
        // Check VBlank (bit 0)
        0xE311_0001, // 0x214: TST   r1, #1
        0x0A00_0009, // 0x218: BEQ   0x244                ; skip VBlank block
        0xE592_3200, // 0x21C: LDR   r3, [r2, #0x200]
        0xE283_3001, // 0x220: ADD   r3, r3, #1
        0xE582_3200, // 0x224: STR   r3, [r2, #0x200]
        0xE353_0006, // 0x228: CMP   r3, #6               ; start Timer 0 on VBlank #6
        0x1A00_0004, // 0x22C: BNE   0x244
        0xE240_CC01, // 0x230: SUB   r12, r0, #0x100      ; 0x0400_0100 (TM0)
        0xE3A0_3000, // 0x234: MOV   r3, #0
        0xE1CC_30B0, // 0x238: STRH  r3, [r12, #0]        ; TM0CNT_L = 0
        0xE3A0_30C0, // 0x23C: MOV   r3, #0xC0            ; enable + IRQ, /1
        0xE1CC_30B2, // 0x240: STRH  r3, [r12, #2]        ; TM0CNT_H = 0x00C0
        // Check Timer 0 (bit 3 = 0x08) at 0x244:
        0xE311_0008, // 0x244: TST   r1, #8
        0x0A00_0005, // 0x248: BEQ   0x264                ; skip Timer 0 block
        0xE592_3204, // 0x24C: LDR   r3, [r2, #0x204]
        0xE283_3001, // 0x250: ADD   r3, r3, #1
        0xE582_3204, // 0x254: STR   r3, [r2, #0x204]
        0xE240_CC01, // 0x258: SUB   r12, r0, #0x100      ; 0x0400_0100
        0xE1DC_30B0, // 0x25C: LDRH  r3, [r12, #0]        ; read live TM0CNT_L
        0xE582_3208, // 0x260: STR   r3, [r2, #0x208]
        // 0x264: return
        0xE12F_FF1E, // 0x264: BX    lr
    ];
    for (i, &w) in handler.iter().enumerate() {
        write_u32(&mut rom, 0x0200 + i * 4, w);
    }

    // Main at 0x0800_0100:
    let main: &[u32] = &[
        0xE3A0_0408, // MOV   r0, #0x0800_0000
        0xE280_0C02, // ADD   r0, r0, #0x200              ; 0x0800_0200
        0xE3A0_1301, // MOV   r1, #0x0400_0000
        0xE501_0004, // STR   r0, [r1, #-4]               ; [0x0300_7FFC] = handler
        0xE3A0_2008, // MOV   r2, #8
        0xE1C1_20B4, // STRH  r2, [r1, #4]                ; DISPSTAT = VBlank IRQ
        0xE281_3C02, // ADD   r3, r1, #0x200              ; 0x0400_0200
        0xE3A0_2009, // MOV   r2, #9                      ; IE = VBlank | Timer0
        0xE1C3_20B0, // STRH  r2, [r3, #0]                ; IE
        0xE3A0_2001, // MOV   r2, #1
        0xE1C3_20B8, // STRH  r2, [r3, #8]                ; IME = 1
        0xEAFF_FFFE, // B .
    ];
    for (i, &w) in main.iter().enumerate() {
        write_u32(&mut rom, 0x0100 + i * 4, w);
    }

    rom
}

/// Shift the serialized `Scheduler` timestamp and pending event times in a bincode `SaveState`
/// forward by `delta` cycles using wrapping `usize` arithmetic (safe while no timers are scheduled).
fn shift_savestate_scheduler_cycles(state: &mut [u8], delta: usize) {
    let read_usize = |buf: &[u8], off: usize| -> usize {
        u64::from_le_bytes(buf[off..off + 8].try_into().unwrap()) as usize
    };
    let write_usize = |buf: &mut [u8], off: usize, val: usize| {
        buf[off..off + 8].copy_from_slice(&(val as u64).to_le_bytes());
    };

    let old_ts = read_usize(state, 0);
    write_usize(state, 0, old_ts.wrapping_add(delta));

    let event_count = read_usize(state, 8);
    let mut off = 16;
    for _ in 0..event_count {
        let variant = u32::from_le_bytes(state[off..off + 4].try_into().unwrap());
        off += 4;
        match variant {
            0 => {}            // RunLimitReached
            1 | 2 => off += 4, // Gpu(GpuEvent) | Apu(ApuEvent)
            3 | 4 => off += 8, // DmaActivateChannel(usize) | TimerOverflow(usize)
            other => panic!("unexpected EventType discriminant {other}"),
        }
        let old_time = read_usize(state, off);
        write_usize(state, off, old_time.wrapping_add(delta));
        off += 8;
    }
}

#[test]
fn test_scheduler_and_timers_wrap_cleanly_across_usize_max() {
    let rom = build_vblank_and_timer_rom();
    let mut gba = common::make_gba(&rom);

    // Run 5 frames before shifting 2 frames below usize::MAX (exercises real wrap on 32-bit & 64-bit)
    for _ in 0..5 {
        gba.frame();
    }
    assert_eq!(common::read_u32_debug(&mut gba, 0x0300_0200), 5);
    assert_eq!(common::read_u32_debug(&mut gba, 0x0300_0204), 0);

    let mut state = gba.save_state().expect("save_state failed");
    let target_start = usize::MAX - (2 * CYCLES_FULL_REFRESH + 67_000);
    let delta = target_start.wrapping_sub(gba.scheduler_timestamp());
    shift_savestate_scheduler_cycles(&mut state, delta);
    gba.restore_state(&state).expect("restore_state failed");

    let mut prev_ts = gba.scheduler_timestamp();
    let mut prev_vblanks = common::read_u32_debug(&mut gba, 0x0300_0200);
    let mut prev_tm0_irqs = common::read_u32_debug(&mut gba, 0x0300_0204);
    let mut wrapped = false;

    // Step 8 frames across usize::MAX -> 0
    for step in 1..=8u32 {
        gba.frame();
        let ts = gba.scheduler_timestamp();
        let elapsed = ts.wrapping_sub(prev_ts);
        let vblanks = common::read_u32_debug(&mut gba, 0x0300_0200);
        let tm0_irqs = common::read_u32_debug(&mut gba, 0x0300_0204);

        if ts < prev_ts {
            wrapped = true;
        }

        assert!(
            (CYCLES_FULL_REFRESH - 64..=CYCLES_FULL_REFRESH + 64).contains(&elapsed),
            "step {step}: unexpected cycle delta across wrap (prev={prev_ts}, cur={ts}, elapsed={elapsed})"
        );
        assert_eq!(
            vblanks,
            prev_vblanks + 1,
            "step {step}: VBlank IRQ stopped firing across usize::MAX wrap"
        );
        if step >= 2 {
            assert!(
                tm0_irqs >= prev_tm0_irqs + 4,
                "step {step}: Timer 0 IRQs stopped firing across usize::MAX wrap (prev={prev_tm0_irqs}, cur={tm0_irqs})"
            );
        }

        prev_ts = ts;
        prev_vblanks = vblanks;
        prev_tm0_irqs = tm0_irqs;
    }

    assert!(
        wrapped,
        "test must genuinely cross the usize::MAX -> 0 wrap"
    );

    // Verify savestate round-trip after wrapping past 0 preserves execution and determinism
    let post_wrap_state = gba.save_state().expect("post-wrap save_state failed");
    gba.restore_state(&post_wrap_state)
        .expect("post-wrap restore_state failed");
    assert_eq!(gba.scheduler_timestamp(), prev_ts);

    let mut overshoot = 0usize;
    let stopped = gba.frame_with_trace(&mut overshoot, |_, _, _, _, _| false);
    assert!(!stopped);
    let trace_elapsed = gba.scheduler_timestamp().wrapping_sub(prev_ts);
    assert!(
        (CYCLES_FULL_REFRESH - 64..=CYCLES_FULL_REFRESH + 64).contains(&trace_elapsed),
        "frame_with_trace stalled after wrap (elapsed={trace_elapsed})"
    );
    assert_eq!(
        common::read_u32_debug(&mut gba, 0x0300_0200),
        prev_vblanks + 1
    );
    assert!(common::read_u32_debug(&mut gba, 0x0300_0204) >= prev_tm0_irqs + 4);
}
