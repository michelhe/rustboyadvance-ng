#![forbid(unsafe_code)]

use std::cell::RefCell;
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::panic::{self, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::process;
use std::rc::Rc;

use clap::Parser;
use flate2::Compression;
use flate2::write::ZlibEncoder;
use rustboyadvance_core::cartridge::loader::extract_rom_bytes;
use rustboyadvance_core::inspect::{TraceRing, format_hex_dump};
use rustboyadvance_core::keypad::{KEYINPUT_ALL_RELEASED, Keys};
use rustboyadvance_core::prelude::*;
use rustboyadvance_core::sound::StereoSample;
use serde::Deserialize;

thread_local! {
    static LAST_PANIC_LOCATION: RefCell<Option<String>> = const { RefCell::new(None) };
}

#[derive(Parser, Debug)]
#[command(
    name = "gba-inspect",
    about = "Headless GBA runner & compact state inspector for rustboyadvance-ng"
)]
struct Cli {
    /// Path to GBA BIOS binary (defaults to ./gba_bios.bin; in --state replay mode, falls back to zero BIOS if omitted and missing)
    #[arg(long)]
    bios: Option<PathBuf>,

    /// Path to GBA ROM file (.gba or .zip)
    #[arg(long)]
    rom: PathBuf,

    /// Path to a saved emulator state snapshot (.state) for deterministic replay
    #[arg(long)]
    state: Option<PathBuf>,

    /// Path to a frame-indexed JSON input log (inputs.json) for deterministic replay
    #[arg(long)]
    inputs: Option<PathBuf>,

    /// Optional output PNG path for the final rendered frame
    #[arg(long)]
    dump_png: Option<PathBuf>,

    /// Skip BIOS boot animation and jump directly to 0x08000000
    #[arg(long)]
    skip_bios: bool,

    /// Number of frames to emulate
    #[arg(long, default_value_t = 300)]
    frames: usize,

    /// Scripted inputs: START-END:KEY+KEY,... (e.g. 60-65:A,120-125:DOWN+A)
    #[arg(long)]
    input: Vec<String>,

    /// Output directory for dumped PNG frames
    #[arg(long, default_value = ".")]
    out_dir: PathBuf,

    /// Comma-separated frame numbers to dump as frame_NNNN.png (e.g. 60,120,300)
    #[arg(long)]
    dump_frames: Option<String>,

    /// Automatically dump PNG whenever framebuffer CRC32 changes
    #[arg(long)]
    dump_on_change: bool,

    /// Maximum number of PNGs saved by --dump-on-change
    #[arg(long, default_value_t = 12)]
    max_dumps: usize,

    /// Print compact 1-line summary every N frames (0 disables)
    #[arg(long, default_value_t = 60)]
    summary_every: usize,

    /// Print detailed CPU, IO, DMA, timer, sound, and scheduler state at end
    #[arg(long)]
    dump_state: bool,

    /// Print all enabled OAM entries at end
    #[arg(long)]
    dump_oam: bool,

    /// Hex dump memory range ADDR:LEN via DebugRead (repeatable, e.g. 0x03000000:64)
    #[arg(long)]
    dump_mem: Vec<String>,

    /// Keep ring buffer of last N CPU instructions and dump disassembly + state on panic
    #[arg(long, default_value_t = 0)]
    trace_on_panic: usize,

    /// Stop immediately when CPU PC reaches this hex address, dump trace/state and exit 0
    #[arg(long)]
    stop_pc: Option<String>,

    /// Print mGBA debug register strings to stdout
    #[arg(long)]
    capture_mgba_log: bool,

    /// Optional save file path (.sav)
    #[arg(long)]
    sav: Option<PathBuf>,

    /// Capture stereo 16-bit PCM audio output to a WAV file
    #[arg(long)]
    dump_wav: Option<PathBuf>,

    /// Sample rate in Hz for --dump-wav (default: 32768, native GBA rate)
    #[arg(long, default_value_t = 32768)]
    wav_rate: i32,
}

struct WavCaptureAudio {
    sample_rate: i32,
    samples: Rc<RefCell<Vec<i16>>>,
}

impl WavCaptureAudio {
    fn create(sample_rate: i32) -> (DynAudioInterface, Rc<RefCell<Vec<i16>>>) {
        let samples = Rc::new(RefCell::new(Vec::with_capacity(sample_rate as usize * 4)));
        (
            Box::new(Self {
                sample_rate,
                samples: Rc::clone(&samples),
            }),
            samples,
        )
    }
}

impl AudioInterface for WavCaptureAudio {
    fn get_sample_rate(&self) -> i32 {
        self.sample_rate
    }

    fn push_sample(&mut self, sample: &StereoSample<i16>) {
        let mut buf = self.samples.borrow_mut();
        buf.push(sample[0]);
        buf.push(sample[1]);
    }
}

fn write_wav_stereo_i16(path: &Path, sample_rate: u32, interleaved: &[i16]) -> Result<(), String> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create dir {:?}: {}", parent, e))?;
    }

    let num_channels: u16 = 2;
    let bits_per_sample: u16 = 16;
    let byte_rate: u32 = sample_rate * num_channels as u32 * (bits_per_sample as u32 / 8);
    let block_align: u16 = num_channels * (bits_per_sample / 8);
    let data_bytes: u32 = (interleaved.len() * 2) as u32;
    let riff_size: u32 = 36 + data_bytes;

    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    out.extend_from_slice(&num_channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits_per_sample.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in interleaved {
        out.extend_from_slice(&s.to_le_bytes());
    }

    fs::write(path, &out).map_err(|e| format!("failed to write {:?}: {}", path, e))
}

#[derive(Debug, Clone)]
struct InputEvent {
    start: usize,
    end: usize,
    mask: u16,
}

#[derive(Debug, Deserialize)]
struct ReplayInputLog {
    #[serde(default = "default_replay_version")]
    version: u32,
    #[serde(default)]
    runs: Option<Vec<[u32; 2]>>,
    #[serde(default)]
    frames: Option<Vec<u16>>,
}

fn default_replay_version() -> u32 {
    1
}

fn load_replay_inputs(path: &Path) -> Result<Vec<u16>, String> {
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("failed to read inputs file {:?}: {}", path, e))?;
    let parsed: ReplayInputLog = serde_json::from_str(&raw)
        .map_err(|e| format!("failed to parse inputs JSON {:?}: {}", path, e))?;
    if parsed.version != 1 {
        return Err(format!(
            "unsupported inputs.json version {} (expected 1)",
            parsed.version
        ));
    }

    if let Some(runs) = parsed.runs {
        let mut out = Vec::new();
        for [mask, count] in runs {
            if mask > 0x03ff {
                return Err(format!("invalid pressed key mask 0x{:x} in runs", mask));
            }
            let count_usize = count as usize;
            if out.len().saturating_add(count_usize) > 1_000_000 {
                return Err("inputs.json exceeds safety limit of 1,000,000 frames".to_string());
            }
            out.resize(out.len() + count_usize, mask as u16);
        }
        return Ok(out);
    }

    if let Some(frames) = parsed.frames {
        return Ok(frames);
    }

    Err("inputs.json must contain either 'runs' or 'frames'".to_string())
}

fn load_bios_bytes(
    bios_arg: Option<&PathBuf>,
    allow_zero_fallback: bool,
) -> Result<Box<[u8]>, String> {
    if let Some(path) = bios_arg {
        let bytes =
            read_bin_file(path).map_err(|e| format!("failed to read BIOS {:?}: {}", path, e))?;
        return Ok(bytes.into_boxed_slice());
    }

    let default_path = Path::new("gba_bios.bin");
    if default_path.exists() {
        let bytes = read_bin_file(default_path)
            .map_err(|e| format!("failed to read BIOS {:?}: {}", default_path, e))?;
        return Ok(bytes.into_boxed_slice());
    }

    if allow_zero_fallback {
        eprintln!(
            "warning: gba_bios.bin not found and --bios not specified; using 16KB zero BIOS (pass --bios for games that invoke BIOS SWIs)"
        );
        return Ok(vec![0u8; 0x4000].into_boxed_slice());
    }

    Err("failed to read BIOS \"gba_bios.bin\": file not found (pass --bios <path>)".to_string())
}

fn parse_key_bit(name: &str) -> Result<u16, String> {
    let key = match name.trim().to_ascii_uppercase().as_str() {
        "A" => Keys::ButtonA,
        "B" => Keys::ButtonB,
        "SELECT" | "SEL" => Keys::Select,
        "START" => Keys::Start,
        "RIGHT" => Keys::Right,
        "LEFT" => Keys::Left,
        "UP" => Keys::Up,
        "DOWN" => Keys::Down,
        "R" => Keys::ButtonR,
        "L" => Keys::ButtonL,
        other => return Err(format!("unknown key '{}'", other)),
    };
    Ok(1u16 << (key as u8))
}

fn parse_inputs(specs: &[String]) -> Result<Vec<InputEvent>, String> {
    let mut events = Vec::new();
    for spec in specs {
        for item in spec.split(',') {
            let item = item.trim();
            if item.is_empty() {
                continue;
            }
            let (range_part, keys_part) = item.split_once(':').ok_or_else(|| {
                format!("invalid --input item '{}', expected START-END:KEYS", item)
            })?;
            let (start, end) = if let Some((s, e)) = range_part.split_once('-') {
                let start: usize = s
                    .trim()
                    .parse()
                    .map_err(|_| format!("invalid start frame '{}'", s))?;
                let end: usize = e
                    .trim()
                    .parse()
                    .map_err(|_| format!("invalid end frame '{}'", e))?;
                (start, end)
            } else {
                let f: usize = range_part
                    .trim()
                    .parse()
                    .map_err(|_| format!("invalid frame '{}'", range_part))?;
                (f, f)
            };
            let mut mask = 0u16;
            for k in keys_part.split('+') {
                if !k.trim().is_empty() {
                    mask |= parse_key_bit(k)?;
                }
            }
            if mask == 0 {
                return Err(format!("no keys specified in '{}'", item));
            }
            events.push(InputEvent { start, end, mask });
        }
    }
    Ok(events)
}

fn parse_u32_auto(s: &str) -> Result<u32, String> {
    let s = s.trim();
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u32::from_str_radix(hex, 16).map_err(|e| format!("invalid hex '{}': {}", s, e))
    } else {
        s.parse::<u32>()
            .map_err(|e| format!("invalid integer '{}': {}", s, e))
    }
}

fn parse_hex_u32(s: &str) -> Result<u32, String> {
    let s = s.trim();
    let hex = s
        .strip_prefix("0x")
        .or_else(|| s.strip_prefix("0X"))
        .unwrap_or(s);
    u32::from_str_radix(hex, 16).map_err(|e| format!("invalid hex address '{}': {}", s, e))
}

fn parse_dump_mem(specs: &[String]) -> Result<Vec<(u32, usize)>, String> {
    let mut out = Vec::new();
    for spec in specs {
        let (addr_s, len_s) = spec
            .split_once(':')
            .ok_or_else(|| format!("invalid --dump-mem '{}', expected ADDR:LEN", spec))?;
        let addr = parse_u32_auto(addr_s)?;
        let len = parse_u32_auto(len_s)? as usize;
        out.push((addr, len));
    }
    Ok(out)
}

fn parse_dump_frames(spec: &Option<String>) -> Result<HashSet<usize>, String> {
    let mut set = HashSet::new();
    if let Some(csv) = spec {
        for part in csv.split(',') {
            let p = part.trim();
            if p.is_empty() {
                continue;
            }
            let f: usize = p
                .parse()
                .map_err(|_| format!("invalid frame number '{}' in --dump-frames", p))?;
            set.insert(f);
        }
    }
    Ok(set)
}

/// Convert `0x00RRGGBB` framebuffer into RGB24 bytes while computing CRC32 and non-black %.
fn analyze_framebuffer(fb: &[u32], rgb_buf: &mut [u8]) -> (u32, f32) {
    let mut nonblack = 0usize;
    let total = fb.len();
    for (i, &px) in fb.iter().enumerate() {
        let r = ((px >> 16) & 0xff) as u8;
        let g = ((px >> 8) & 0xff) as u8;
        let b = (px & 0xff) as u8;
        if (px & 0x00ff_ffff) != 0 {
            nonblack += 1;
        }
        let base = i * 3;
        rgb_buf[base] = r;
        rgb_buf[base + 1] = g;
        rgb_buf[base + 2] = b;
    }
    let crc = crc32fast::hash(rgb_buf);
    let pct = if total > 0 {
        (nonblack as f32) * 100.0 / (total as f32)
    } else {
        0.0
    };
    (crc, pct)
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(chunk_type);
    hasher.update(data);
    out.extend_from_slice(&hasher.finalize().to_be_bytes());
}

fn write_png_rgb(path: &Path, rgb_data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create dir {:?}: {}", parent, e))?;
    }

    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    let row_bytes = DISPLAY_WIDTH * 3;
    for y in 0..DISPLAY_HEIGHT {
        encoder
            .write_all(&[0u8])
            .map_err(|e| format!("zlib write error: {}", e))?;
        let start = y * row_bytes;
        encoder
            .write_all(&rgb_data[start..start + row_bytes])
            .map_err(|e| format!("zlib write error: {}", e))?;
    }
    let compressed = encoder
        .finish()
        .map_err(|e| format!("zlib finish error: {}", e))?;

    let mut png_bytes = Vec::with_capacity(64 + compressed.len());
    png_bytes.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&(DISPLAY_WIDTH as u32).to_be_bytes());
    ihdr[4..8].copy_from_slice(&(DISPLAY_HEIGHT as u32).to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // color type: Truecolor RGB
    ihdr[10] = 0; // compression: deflate
    ihdr[11] = 0; // filter: adaptive
    ihdr[12] = 0; // interlace: none
    write_png_chunk(&mut png_bytes, b"IHDR", &ihdr);
    write_png_chunk(&mut png_bytes, b"IDAT", &compressed);
    write_png_chunk(&mut png_bytes, b"IEND", &[]);

    fs::write(path, &png_bytes).map_err(|e| format!("failed to write {:?}: {}", path, e))
}

fn format_panic_payload(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "<non-string panic payload>".to_string()
    }
}

fn dump_optional_diagnostics(
    gba: &mut GameBoyAdvance,
    dump_state: bool,
    dump_oam: bool,
    mem_specs: &[(u32, usize)],
) {
    if dump_state {
        print!("{}", gba.format_state_dump());
    }
    if dump_oam {
        print!("{}", gba.format_oam_dump());
    }
    for &(addr, len) in mem_specs {
        let bytes = gba.debug_read_slice(addr, len);
        print!("{}", format_hex_dump(addr, &bytes));
    }
}

fn main() {
    let args = Cli::parse();

    let inputs = parse_inputs(&args.input).unwrap_or_else(|e| {
        eprintln!("error: {}", e);
        process::exit(1);
    });
    let dump_frames = parse_dump_frames(&args.dump_frames).unwrap_or_else(|e| {
        eprintln!("error: {}", e);
        process::exit(1);
    });
    let mem_specs = parse_dump_mem(&args.dump_mem).unwrap_or_else(|e| {
        eprintln!("error: {}", e);
        process::exit(1);
    });
    let stop_pc = args
        .stop_pc
        .as_deref()
        .map(parse_hex_u32)
        .transpose()
        .unwrap_or_else(|e| {
            eprintln!("error: {}", e);
            process::exit(1);
        });

    let replay_inputs = args
        .inputs
        .as_deref()
        .map(load_replay_inputs)
        .transpose()
        .unwrap_or_else(|e| {
            eprintln!("error: {}", e);
            process::exit(1);
        });

    let bios = load_bios_bytes(args.bios.as_ref(), args.state.is_some()).unwrap_or_else(|e| {
        eprintln!("error: {}", e);
        process::exit(1);
    });

    let (audio_iface, captured_wav) = if args.dump_wav.is_some() {
        if args.wav_rate <= 0 {
            eprintln!("error: --wav-rate must be positive");
            process::exit(1);
        }
        let (iface, buf) = WavCaptureAudio::create(args.wav_rate);
        (iface, Some(buf))
    } else {
        (NullAudio::new() as DynAudioInterface, None)
    };

    let (mut gba, title, code) = if let Some(state_path) = &args.state {
        let state_bytes = fs::read(state_path).unwrap_or_else(|e| {
            eprintln!("error: failed to read state {:?}: {}", state_path, e);
            process::exit(1);
        });
        let raw_rom = fs::read(&args.rom).unwrap_or_else(|e| {
            eprintln!("error: failed to read ROM {:?}: {}", args.rom, e);
            process::exit(1);
        });
        let rom_bytes = extract_rom_bytes(&raw_rom).unwrap_or_else(|e| {
            eprintln!("error: failed to extract ROM {:?}: {}", args.rom, e);
            process::exit(1);
        });
        let gba = GameBoyAdvance::from_saved_state(
            &state_bytes,
            bios,
            rom_bytes.into_boxed_slice(),
            audio_iface,
        )
        .unwrap_or_else(|e| {
            eprintln!("error: failed to decode state {:?}: {}", state_path, e);
            process::exit(1);
        });
        let title = gba.get_game_title();
        let code = gba.get_game_code();
        (gba, title, code)
    } else {
        let mut builder = GamepakBuilder::new().file(&args.rom);
        if let Some(sav) = &args.sav {
            builder = builder.save_path(sav);
        } else {
            builder = builder.without_backup_to_file();
        }
        let gamepak = builder.build().unwrap_or_else(|e| {
            eprintln!("error: failed to load ROM {:?}: {}", args.rom, e);
            process::exit(1);
        });

        let title = gamepak.header.game_title.clone();
        let code = gamepak.header.game_code.clone();

        let mut gba = GameBoyAdvance::new(bios, gamepak, audio_iface);
        if args.skip_bios {
            gba.skip_bios();
        }
        (gba, title, code)
    };
    if args.capture_mgba_log {
        gba.set_mgba_log_stdout(true);
    }

    let total_frames = replay_inputs.as_ref().map_or(args.frames, |v| v.len());

    println!(
        "ROM: title={:?} code={} frames={} skip_bios={} replay_state={}",
        title,
        code,
        total_frames,
        args.skip_bios,
        args.state.is_some()
    );

    let use_trace_step = args.trace_on_panic > 0 || stop_pc.is_some();
    let mut trace_ring = TraceRing::new(args.trace_on_panic);
    let mut rgb_buf = vec![0u8; DISPLAY_WIDTH * DISPLAY_HEIGHT * 3];
    let mut last_dumped_hash: Option<u32> = None;
    let mut change_dumps = 0usize;
    let mut overshoot = 0usize;
    let mut hit_stop_pc: Option<(usize, usize, u32)> = None;
    let mut current_frame = 0usize;

    // Install a panic hook that captures panic location so we can emit a compact report.
    let prev_hook = panic::take_hook();
    panic::set_hook(Box::new(|info| {
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()));
        LAST_PANIC_LOCATION.with(|cell| {
            *cell.borrow_mut() = loc;
        });
    }));

    let run_result = panic::catch_unwind(AssertUnwindSafe(|| {
        for f in 1..=total_frames {
            current_frame = f;

            // Apply replay log inputs or scripted CLI inputs (active-low bits in KEYINPUT).
            let key_state = if let Some(ref masks) = replay_inputs {
                (!masks[f - 1]) & KEYINPUT_ALL_RELEASED
            } else {
                let mut state = KEYINPUT_ALL_RELEASED;
                for ev in &inputs {
                    if f >= ev.start && f <= ev.end {
                        state &= !ev.mask;
                    }
                }
                state
            };
            *gba.get_key_state_mut() = key_state;

            if use_trace_step {
                let record_trace = args.trace_on_panic > 0;
                let stopped =
                    gba.frame_with_trace(&mut overshoot, |gba_ref, cycle, pc, thumb, opcode| {
                        if record_trace {
                            let entry = gba_ref.capture_trace_entry(f, cycle, pc, thumb, opcode);
                            trace_ring.push(entry);
                        }
                        if let Some(target) = stop_pc {
                            let mask = if thumb { !1u32 } else { !3u32 };
                            if (pc & mask) == (target & mask) {
                                hit_stop_pc = Some((f, cycle, pc));
                                return true;
                            }
                        }
                        false
                    });
                if stopped {
                    break;
                }
            } else {
                gba.frame();
            }

            let (hash, nonblack_pct) = analyze_framebuffer(gba.get_frame_buffer(), &mut rgb_buf);

            if args.summary_every > 0 && f.is_multiple_of(args.summary_every) {
                println!("{}", gba.format_summary_line(f, hash, nonblack_pct));
            }

            let want_explicit = dump_frames.contains(&f);
            let want_change = args.dump_on_change
                && change_dumps < args.max_dumps
                && last_dumped_hash != Some(hash);

            if want_explicit || want_change {
                let filename = format!("frame_{:04}.png", f);
                let out_path = args.out_dir.join(&filename);
                write_png_rgb(&out_path, &rgb_buf).unwrap_or_else(|e| {
                    eprintln!("error: {}", e);
                    process::exit(1);
                });
                println!(
                    "dump f={} file={} hash={:08x} nonblack={:.1}%",
                    f,
                    out_path.display(),
                    hash,
                    nonblack_pct
                );
                last_dumped_hash = Some(hash);
                if want_change {
                    change_dumps += 1;
                }
            }
        }
    }));

    // Restore original panic hook before printing/exiting.
    panic::set_hook(prev_hook);

    match run_result {
        Ok(()) => {
            if let Some((f, cycle, pc)) = hit_stop_pc {
                println!("STOP-PC hit: f={} cyc={} pc=0x{:08x}", f, cycle, pc);
                if !trace_ring.is_empty() {
                    print!("{}", trace_ring.format_trace());
                }
                dump_optional_diagnostics(&mut gba, true, args.dump_oam, &mem_specs);
                process::exit(0);
            }
            let (final_crc, final_nonblack) =
                analyze_framebuffer(gba.get_frame_buffer(), &mut rgb_buf);
            let final_sha256 = gba.framebuffer_sha256_hex();
            if let Some(png_path) = &args.dump_png {
                write_png_rgb(png_path, &rgb_buf).unwrap_or_else(|e| {
                    eprintln!("error: {}", e);
                    process::exit(1);
                });
                println!("DUMP_PNG={}", png_path.display());
            }
            if let (Some(wav_path), Some(buf)) = (&args.dump_wav, &captured_wav) {
                let samples = buf.borrow();
                write_wav_stereo_i16(wav_path, args.wav_rate as u32, &samples).unwrap_or_else(
                    |e| {
                        eprintln!("error: {}", e);
                        process::exit(1);
                    },
                );
                println!(
                    "wav file={} rate={}Hz frames={}",
                    wav_path.display(),
                    args.wav_rate,
                    samples.len() / 2
                );
            }
            println!(
                "FINAL frames={} crc32={:08x} nonblack={:.1}%",
                total_frames, final_crc, final_nonblack
            );
            println!("FRAMEBUFFER_SHA256={}", final_sha256);
            dump_optional_diagnostics(&mut gba, args.dump_state, args.dump_oam, &mem_specs);
        }
        Err(payload) => {
            let msg = format_panic_payload(payload.as_ref());
            let loc = LAST_PANIC_LOCATION
                .with(|cell| cell.borrow_mut().take())
                .unwrap_or_else(|| "<unknown>".to_string());
            println!(
                "=== PANIC at f={} cyc={} ({}) ===",
                current_frame,
                gba.scheduler_timestamp(),
                loc
            );
            println!("payload: {}", msg);
            if !trace_ring.is_empty() {
                print!("{}", trace_ring.format_trace());
            }
            dump_optional_diagnostics(&mut gba, true, args.dump_oam, &mem_specs);
            process::exit(2);
        }
    }
}
