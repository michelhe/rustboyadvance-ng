mod common;

use std::cell::RefCell;
use std::f64::consts::PI;
use std::rc::Rc;

use common::{make_regression_bios, read_u32_debug};
use rustboyadvance_core::prelude::*;
use rustboyadvance_core::sound::StereoSample;

const MAILBOX_MAGIC_ADDR: u32 = 0x0300_7000;
const MAILBOX_CODE_ADDR: u32 = 0x0300_7004;
const MAILBOX_GOT_ADDR: u32 = 0x0300_7008;
const MAILBOX_EXPECTED_ADDR: u32 = 0x0300_700C;
const MAILBOX_EXTRA_ADDR: u32 = 0x0300_7010;

const MAGIC_PASS: u32 = 0x5041_5353; // "PASS"
const MAGIC_FAIL: u32 = 0x4641_494C; // "FAIL"

const SAMPLE_RATE: i32 = 32_768;

type CapturedSamples = Rc<RefCell<Vec<StereoSample<i16>>>>;

struct CapturingAudio {
    samples: CapturedSamples,
}

impl CapturingAudio {
    fn create() -> (DynAudioInterface, CapturedSamples) {
        let samples = Rc::new(RefCell::new(Vec::with_capacity(65_536)));
        (
            Box::new(Self {
                samples: Rc::clone(&samples),
            }),
            samples,
        )
    }
}

impl AudioInterface for CapturingAudio {
    fn get_sample_rate(&self) -> i32 {
        SAMPLE_RATE
    }

    fn push_sample(&mut self, sample: &StereoSample<i16>) {
        self.samples.borrow_mut().push(*sample);
    }
}

/// Compute RMS amplitude of one stereo channel (`0` = Left, `1` = Right).
fn channel_rms(samples: &[StereoSample<i16>], ch: usize) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f64 = samples
        .iter()
        .map(|s| {
            let v = s[ch] as f64;
            v * v
        })
        .sum();
    (sum_sq / samples.len() as f64).sqrt()
}

/// Goertzel algorithm: magnitude at frequency `freq_hz` for channel `ch`.
fn goertzel_magnitude(samples: &[StereoSample<i16>], ch: usize, freq_hz: f64) -> f64 {
    let n = samples.len();
    if n == 0 {
        return 0.0;
    }
    let omega = 2.0 * PI * freq_hz / SAMPLE_RATE as f64;
    let coeff = 2.0 * omega.cos();
    let mut s_prev = 0.0;
    let mut s_prev2 = 0.0;
    for s in samples {
        let x = s[ch] as f64;
        let cur = x + coeff * s_prev - s_prev2;
        s_prev2 = s_prev;
        s_prev = cur;
    }
    let power = s_prev2 * s_prev2 + s_prev * s_prev - coeff * s_prev * s_prev2;
    power.max(0.0).sqrt() / n as f64
}

/// Find dominant frequency in `[min_hz, max_hz]` with `step_hz` resolution.
fn dominant_freq_hz(
    samples: &[StereoSample<i16>],
    ch: usize,
    min_hz: f64,
    max_hz: f64,
    step_hz: f64,
) -> (f64, f64) {
    let mut best_freq = min_hz;
    let mut best_mag = -1.0;
    let mut f = min_hz;
    while f <= max_hz {
        let mag = goertzel_magnitude(samples, ch, f);
        if mag > best_mag {
            best_mag = mag;
            best_freq = f;
        }
        f += step_hz;
    }
    (best_freq, best_mag)
}

#[test]
fn test_rom_psg_sound_registers_and_audio_signals() {
    let rom = include_bytes!("../../tests/roms/psg_sound.gba");
    let bios = make_regression_bios();
    let cartridge = GamepakBuilder::new()
        .buffer(rom)
        .without_backup_to_file()
        .build()
        .expect("failed to build psg_sound cartridge");

    let (audio, captured) = CapturingAudio::create();
    let mut gba = GameBoyAdvance::new(bios, cartridge, audio);
    gba.skip_bios();

    // Track per-segment sample ranges [start, end) using TEST_MAILBOX_EXTRA (1..=7).
    let mut seg_ranges: [Option<(usize, usize)>; 8] = [None; 8];
    let mut active_seg: usize = 0;
    let mut passed = false;

    for frame in 1..=140 {
        let start_idx = captured.borrow().len();
        gba.frame();
        let end_idx = captured.borrow().len();

        let seg = read_u32_debug(&mut gba, MAILBOX_EXTRA_ADDR) as usize;
        if (1..=7).contains(&seg) {
            if seg != active_seg {
                active_seg = seg;
                seg_ranges[seg] = Some((start_idx, end_idx));
            } else if let Some((_, ref mut prev_end)) = seg_ranges[seg] {
                *prev_end = end_idx;
            }
        }

        let magic = read_u32_debug(&mut gba, MAILBOX_MAGIC_ADDR);
        if magic == MAGIC_FAIL {
            let code = read_u32_debug(&mut gba, MAILBOX_CODE_ADDR);
            let got = read_u32_debug(&mut gba, MAILBOX_GOT_ADDR);
            let expected = read_u32_debug(&mut gba, MAILBOX_EXPECTED_ADDR);
            panic!(
                "psg_sound.gba FAILED at frame {} (subtest #{}, got={:#010x}, expected={:#010x})\n{}",
                frame,
                code,
                got,
                expected,
                gba.format_state_dump()
            );
        }
        if magic == MAGIC_PASS {
            passed = true;
            break;
        }
    }

    assert!(passed, "psg_sound.gba did not reach PASS within 140 frames");

    let samples = captured.borrow();

    // Helper: slice inner steady portion of segment (trim 600 samples at each edge to skip VBlank transition).
    let seg_slice = |seg: usize| -> &[StereoSample<i16>] {
        let (s, e) = seg_ranges[seg].unwrap_or_else(|| panic!("segment {} was not recorded", seg));
        assert!(
            e > s + 2000,
            "segment {} too short ({} samples)",
            seg,
            e - s
        );
        &samples[s + 600..e - 600]
    };

    // Segment 1: Ch1 Square 50% duty, ~439.84 Hz, LEFT ONLY.
    let s1 = seg_slice(1);
    let (s1_freq, _) = dominant_freq_hz(s1, 0, 200.0, 1200.0, 2.0);
    assert!(
        (s1_freq - 439.84).abs() < 6.0,
        "Segment 1 Ch1 Left expected ~440 Hz, got {:.1} Hz",
        s1_freq
    );
    assert!(channel_rms(s1, 0) > 5000.0, "Segment 1 Left should be loud");
    assert_eq!(channel_rms(s1, 1), 0.0, "Segment 1 Right must be silent");

    // Segment 2: Ch2 Square 25% duty, ~879.68 Hz, RIGHT ONLY.
    // After the DC-blocking HPF settles, Left decays near zero and Right DC mean is near zero.
    let s2 = seg_slice(2);
    let (s2_freq, _) = dominant_freq_hz(s2, 1, 400.0, 1600.0, 2.0);
    assert!(
        (s2_freq - 879.68).abs() < 8.0,
        "Segment 2 Ch2 Right expected ~880 Hz, got {:.1} Hz",
        s2_freq
    );
    let s2_tail = &s2[s2.len() / 2..];
    assert!(
        channel_rms(s2_tail, 0) < 20.0,
        "Segment 2 Left must be silent (got rms {:.1})",
        channel_rms(s2_tail, 0)
    );
    assert!(
        channel_rms(s2, 1) > 5000.0,
        "Segment 2 Right should be loud"
    );
    let s2_r_mean: f64 = s2_tail.iter().map(|s| s[1] as f64).sum::<f64>() / s2_tail.len() as f64;
    assert!(
        s2_r_mean.abs() < 150.0,
        "Segment 2 25% duty DC offset should be removed by HPF, got mean {:.1}",
        s2_r_mean
    );

    // Segment 3: Ch1 Upward Sweep (128 Hz -> ~350 Hz), L+R.
    let s3 = seg_slice(3);
    let mid = s3.len() / 2;
    let (s3_early_hz, _) = dominant_freq_hz(&s3[..mid], 0, 90.0, 600.0, 2.0);
    let (s3_late_hz, _) = dominant_freq_hz(&s3[mid..], 0, 90.0, 600.0, 2.0);
    assert!(
        s3_late_hz > s3_early_hz + 30.0,
        "Segment 3 sweep pitch must rise: early={:.1} Hz, late={:.1} Hz",
        s3_early_hz,
        s3_late_hz
    );
    let s3_tail = &s3[s3.len() / 2..];
    assert!(
        (channel_rms(s3_tail, 0) - channel_rms(s3_tail, 1)).abs() < 5.0,
        "Segment 3 L and R should match after HPF settles"
    );

    // Segment 4: Ch2 Envelope Decay (vol 15 -> 0), L+R.
    let s4 = seg_slice(4);
    let q = s4.len() / 4;
    let s4_early_rms = channel_rms(&s4[..q], 0);
    let s4_late_rms = channel_rms(&s4[s4.len() - q..], 0);
    assert!(
        s4_early_rms > 4000.0 && s4_late_rms < s4_early_rms * 0.35,
        "Segment 4 envelope must decay: early_rms={:.1}, late_rms={:.1}",
        s4_early_rms,
        s4_late_rms
    );

    // Segment 5: Ch3 Wave 32-step triangle, ~524.29 Hz, L+R.
    let s5 = seg_slice(5);
    let (s5_freq, _) = dominant_freq_hz(s5, 0, 250.0, 1200.0, 2.0);
    assert!(
        (s5_freq - 524.29).abs() < 6.0,
        "Segment 5 Ch3 Wave expected ~524 Hz, got {:.1} Hz",
        s5_freq
    );
    assert!(
        channel_rms(s5, 0) > 3000.0,
        "Segment 5 Wave should have clear signal"
    );
    assert!(
        (channel_rms(s5, 0) - channel_rms(s5, 1)).abs() < 1.0,
        "Segment 5 L and R should match"
    );

    // Segment 6: Ch4 Noise 7-bit mode, L+R.
    let s6 = seg_slice(6);
    assert!(
        channel_rms(s6, 0) > 4000.0,
        "Segment 6 Ch4 Noise should be loud"
    );
    assert!(
        (channel_rms(s6, 0) - channel_rms(s6, 1)).abs() < 1.0,
        "Segment 6 L and R should match"
    );

    // Segment 7: Master Sound Enable OFF (decays cleanly to silence through HPF).
    let s7 = seg_slice(7);
    let s7_tail = &s7[s7.len() / 2..];
    assert!(
        channel_rms(s7_tail, 0) < 5.0,
        "Segment 7 Left must decay to silence when MSE=0 (got {:.1})",
        channel_rms(s7_tail, 0)
    );
    assert!(
        channel_rms(s7_tail, 1) < 5.0,
        "Segment 7 Right must decay to silence when MSE=0 (got {:.1})",
        channel_rms(s7_tail, 1)
    );
}
