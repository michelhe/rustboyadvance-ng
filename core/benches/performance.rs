//! Criterion performance benchmarks for rustboyadvance-core:
//! - `run_60_frames`: tonc `bigmap.gba` (PPU scrolling / background rendering)
//! - `nes_60_frames`: `external/gba-tests/nes/nes.gba` (CPU / VRAM bus traffic)

use criterion::{BatchSize, Criterion, criterion_group, criterion_main};
use std::hint::black_box;
use std::time::Duration;

use rustboyadvance_core::prelude::*;

const BIOS_BYTES: &[u8] = include_bytes!("roms/normatt_gba_bios.bin");
const BIGMAP_ROM: &[u8] = include_bytes!("roms/bigmap.gba");
const NES_ROM: &[u8] = include_bytes!("../../external/gba-tests/nes/nes.gba");

fn create_gba(rom_bytes: &[u8], with_sram: bool) -> GameBoyAdvance {
    let mut builder = GamepakBuilder::new()
        .take_buffer(rom_bytes.to_vec().into_boxed_slice())
        .without_backup_to_file();
    if with_sram {
        builder = builder.with_sram();
    }
    let gpak = builder.build().unwrap();

    let mut gba = GameBoyAdvance::new(BIOS_BYTES.to_vec().into_boxed_slice(), gpak, NullAudio::new());
    gba.skip_bios();
    // Skip ROM initialization to reach a stabilized scene
    for _ in 0..60 {
        gba.frame();
    }
    gba
}

pub fn performance_benchmark(c: &mut Criterion) {
    c.bench_function("run_60_frames", |b| {
        b.iter_batched(
            || create_gba(BIGMAP_ROM, true),
            |mut gba| {
                for _ in 0..60 {
                    gba.frame();
                    black_box(());
                }
            },
            BatchSize::SmallInput,
        )
    });

    c.bench_function("nes_60_frames", |b| {
        b.iter_batched(
            || create_gba(NES_ROM, false),
            |mut gba| {
                for _ in 0..60 {
                    gba.frame();
                    black_box(());
                }
            },
            BatchSize::SmallInput,
        )
    });
}

criterion_group! {
    name = benches;
    config = Criterion::default()
        .sample_size(20)
        .warm_up_time(Duration::from_secs(2))
        .measurement_time(Duration::from_secs(5))
        .noise_threshold(0.03);
    targets = performance_benchmark
}
criterion_main!(benches);
