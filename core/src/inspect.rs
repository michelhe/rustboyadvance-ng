//! Headless inspection, tracing, and state-dump helpers for `GameBoyAdvance`.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::panic::{AssertUnwindSafe, catch_unwind};

use arm7tdmi::arm::ArmInstruction;
use arm7tdmi::disass::Disassembler;
use arm7tdmi::memory::DebugRead;
use arm7tdmi::thumb::ThumbInstruction;
use arm7tdmi::{CpuMode, CpuState};
use num::FromPrimitive;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::gba::{BusMaster, GameBoyAdvance};
use crate::gpu::regs::GpuMemoryMappedIO;
use crate::gpu::{CYCLES_FULL_REFRESH, DISPLAY_HEIGHT, DISPLAY_WIDTH};
use crate::iodev::HaltState;
use crate::iodev::consts::{
    REG_FIFO_A, REG_FIFO_B, REG_SOUND1CNT_H, REG_SOUND1CNT_L, REG_SOUND1CNT_X, REG_SOUND2CNT_H,
    REG_SOUND2CNT_L, REG_SOUND3CNT_H, REG_SOUND3CNT_L, REG_SOUND3CNT_X, REG_SOUND4CNT_H,
    REG_SOUND4CNT_L, REG_SOUNDBIAS, REG_SOUNDCNT_H, REG_SOUNDCNT_L, REG_SOUNDCNT_X, REG_WAVE_RAM,
    SOUND_BASE, SOUND_END,
};
use crate::sched::EventType;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CpuFlagsDump {
    #[serde(rename = "N")]
    pub n: bool,
    #[serde(rename = "Z")]
    pub z: bool,
    #[serde(rename = "C")]
    pub c: bool,
    #[serde(rename = "V")]
    pub v: bool,
    #[serde(rename = "I")]
    pub i: bool,
    #[serde(rename = "F")]
    pub f: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CpuRegistersDump {
    pub r0: String,
    pub r1: String,
    pub r2: String,
    pub r3: String,
    pub r4: String,
    pub r5: String,
    pub r6: String,
    pub r7: String,
    pub r8: String,
    pub r9: String,
    pub r10: String,
    pub r11: String,
    pub r12: String,
    pub r13: String,
    pub r14: String,
    pub r15: String,
    pub exec_pc: String,
    pub cpsr: String,
    pub spsr: String,
    pub mode: String,
    pub state: &'static str,
    pub thumb: bool,
    pub flags: CpuFlagsDump,
    pub scheduler_timestamp: u64,
    pub haltcnt: String,
    pub ie: String,
    #[serde(rename = "if")]
    pub irq_flags: String,
    pub ime: bool,
    pub keyinput: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub struct PpuRegistersDump {
    pub dispcnt: String,
    pub dispstat: String,
    pub vcount: usize,
    pub bg0cnt: String,
    pub bg1cnt: String,
    pub bg2cnt: String,
    pub bg3cnt: String,
    pub bg0hofs: u16,
    pub bg0vofs: u16,
    pub bg1hofs: u16,
    pub bg1vofs: u16,
    pub bg2hofs: u16,
    pub bg2vofs: u16,
    pub bg3hofs: u16,
    pub bg3vofs: u16,
    pub bg2pa: i16,
    pub bg2pb: i16,
    pub bg2pc: i16,
    pub bg2pd: i16,
    pub bg2x: i32,
    pub bg2y: i32,
    pub bg3pa: i16,
    pub bg3pb: i16,
    pub bg3pc: i16,
    pub bg3pd: i16,
    pub bg3x: i32,
    pub bg3y: i32,
    pub win0h: String,
    pub win1h: String,
    pub win0v: String,
    pub win1v: String,
    pub winin: String,
    pub winout: String,
    pub mosaic: String,
    pub bldcnt: String,
    pub bldalpha: String,
    pub bldy: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ApuRegistersDump {
    pub registers: BTreeMap<&'static str, String>,
    pub mmio_halfwords: BTreeMap<String, String>,
}

#[inline]
fn hex16(val: u16) -> String {
    format!("0x{val:04x}")
}

#[inline]
fn hex32(val: u32) -> String {
    format!("0x{val:08x}")
}

#[derive(Clone, Debug)]
pub struct TraceEntry {
    pub frame: usize,
    pub cycle: u64,
    pub pc: u32,
    pub thumb: bool,
    pub opcode: u32,
    pub regs: [u32; 16],
    pub cpsr: u32,
}

#[derive(Clone, Debug)]
pub struct TraceRing {
    buf: Vec<TraceEntry>,
    cap: usize,
    next: usize,
    len: usize,
}

impl TraceRing {
    pub fn new(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
            cap,
            next: 0,
            len: 0,
        }
    }

    pub fn capacity(&self) -> usize {
        self.cap
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    #[inline]
    pub fn push(&mut self, entry: TraceEntry) {
        if self.cap == 0 {
            return;
        }
        if self.buf.len() < self.cap {
            self.buf.push(entry);
            self.next = self.buf.len() % self.cap;
            self.len = self.buf.len();
        } else {
            self.buf[self.next] = entry;
            self.next = (self.next + 1) % self.cap;
            self.len = self.cap;
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = &TraceEntry> {
        let start = if self.len < self.cap { 0 } else { self.next };
        (0..self.len).map(move |i| &self.buf[(start + i) % self.cap])
    }

    pub fn format_trace(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "=== TRACE (last {} instructions) ===", self.len);
        for e in self.iter() {
            let dis = disassemble_insn(e.pc, e.thumb, e.opcode);
            let mode_ch = if e.thumb { 'T' } else { 'A' };
            if e.thumb {
                let _ = writeln!(
                    out,
                    "f={:<4} cyc={:<10} 0x{:08x} [{}] {:04x}     {:<28} cpsr=0x{:08x} r0={:08x} r1={:08x} r2={:08x} r3={:08x} sp={:08x} lr={:08x}",
                    e.frame,
                    e.cycle,
                    e.pc,
                    mode_ch,
                    e.opcode & 0xffff,
                    dis,
                    e.cpsr,
                    e.regs[0],
                    e.regs[1],
                    e.regs[2],
                    e.regs[3],
                    e.regs[13],
                    e.regs[14],
                );
            } else {
                let _ = writeln!(
                    out,
                    "f={:<4} cyc={:<10} 0x{:08x} [{}] {:08x} {:<28} cpsr=0x{:08x} r0={:08x} r1={:08x} r2={:08x} r3={:08x} sp={:08x} lr={:08x}",
                    e.frame,
                    e.cycle,
                    e.pc,
                    mode_ch,
                    e.opcode,
                    dis,
                    e.cpsr,
                    e.regs[0],
                    e.regs[1],
                    e.regs[2],
                    e.regs[3],
                    e.regs[13],
                    e.regs[14],
                );
            }
            let _ = writeln!(
                out,
                "       r4={:08x} r5={:08x} r6={:08x} r7={:08x} r8={:08x} r9={:08x} r10={:08x} r11={:08x} r12={:08x} r15={:08x}",
                e.regs[4],
                e.regs[5],
                e.regs[6],
                e.regs[7],
                e.regs[8],
                e.regs[9],
                e.regs[10],
                e.regs[11],
                e.regs[12],
                e.regs[15],
            );
        }
        out
    }
}

/// Safely disassemble a single ARM or THUMB opcode using `arm7tdmi::disass`.
pub fn disassemble_insn(pc: u32, thumb: bool, opcode: u32) -> String {
    let res = catch_unwind(AssertUnwindSafe(|| {
        if thumb {
            let bytes = (opcode as u16).to_le_bytes();
            let mut dis = Disassembler::<ThumbInstruction>::new(pc, &bytes);
            dis.next().map(|(_, s)| s).unwrap_or_default()
        } else {
            let bytes = opcode.to_le_bytes();
            let mut dis = Disassembler::<ArmInstruction>::new(pc, &bytes);
            dis.next().map(|(_, s)| s).unwrap_or_default()
        }
    }));

    match res {
        Ok(line) => {
            // `Disassembler` emits "{addr:8x}:\t{raw:08x} \t{decoded}" where `{decoded}`
            // itself contains a '\t' between mnemonic and operands.
            let mut parts = line.splitn(3, '\t');
            let _ = parts.next();
            let _ = parts.next();
            let decoded = parts.next().unwrap_or(&line);
            decoded.replace('\t', " ").trim().to_string()
        }
        Err(_) => {
            if thumb {
                format!("<invalid thumb 0x{:04x}>", opcode & 0xffff)
            } else {
                format!("<invalid arm 0x{:08x}>", opcode)
            }
        }
    }
}

fn format_cpu_mode_safe(cpsr: u32) -> String {
    let bits = cpsr & 0x1f;
    match CpuMode::from_u32(bits) {
        Some(m) => format!("{}", m),
        None => format!("INV(0x{:02x})", bits),
    }
}

impl GameBoyAdvance {
    /// Enable or disable printing mGBA debug register output directly to stdout.
    pub fn set_mgba_log_stdout(&mut self, enable: bool) {
        self.cpu.bus.io.debug.print_stdout = enable;
    }

    /// Return the current scheduler cycle timestamp.
    pub fn scheduler_timestamp(&self) -> u64 {
        self.cpu.bus.scheduler.timestamp()
    }

    /// Return the address of the next instruction to execute without panicking on underflow.
    pub fn current_pc(&self) -> u32 {
        match self.cpu.cpsr.state() {
            CpuState::THUMB => self.cpu.pc.wrapping_sub(4),
            CpuState::ARM => self.cpu.pc.wrapping_sub(8),
        }
    }

    /// Capture a `TraceEntry` snapshot of the current CPU state before stepping.
    #[inline]
    pub fn capture_trace_entry(
        &self,
        frame: usize,
        cycle: u64,
        pc: u32,
        thumb: bool,
        opcode: u32,
    ) -> TraceEntry {
        let mut regs = [0u32; 16];
        regs[..15].copy_from_slice(&self.cpu.gpr);
        regs[15] = self.cpu.pc;
        TraceEntry {
            frame,
            cycle,
            pc,
            thumb,
            opcode,
            regs,
            cpsr: self.cpu.cpsr.get(),
        }
    }

    /// Run one frame while invoking `on_cpu_step(gba, cycle, pc, thumb, opcode)` before each CPU step.
    /// If `on_cpu_step` returns `true`, execution stops immediately and this method returns `true`.
    pub fn frame_with_trace<F>(&mut self, overshoot: &mut u64, mut on_cpu_step: F) -> bool
    where
        F: FnMut(&GameBoyAdvance, u64, u32, bool, u32) -> bool,
    {
        let cycles_to_run = CYCLES_FULL_REFRESH.saturating_sub(*overshoot);
        let start_time = self.cpu.bus.scheduler.timestamp();
        let end_time = start_time + cycles_to_run;

        self.cpu
            .bus
            .scheduler
            .schedule_at(EventType::RunLimitReached, end_time);

        let mut stopped = false;

        'running: loop {
            while self.cpu.bus.scheduler.timestamp()
                <= unsafe { self.cpu.bus.scheduler.timestamp_of_next_event_unchecked() }
            {
                match self.get_bus_master() {
                    Some(BusMaster::Dma) => self.dma_step(),
                    Some(BusMaster::Cpu) => {
                        if self.cpu.bus.io.intc.irq_pending() {
                            self.cpu_interrupt();
                        }
                        let cycle = self.cpu.bus.scheduler.timestamp();
                        let thumb = self.cpu.cpsr.state() == CpuState::THUMB;
                        let pc = if thumb {
                            self.cpu.pc.wrapping_sub(4)
                        } else {
                            self.cpu.pc.wrapping_sub(8)
                        };
                        let opcode = if thumb {
                            self.cpu.get_decoded_opcode() & 0xffff
                        } else {
                            self.cpu.get_decoded_opcode()
                        };
                        if on_cpu_step(self, cycle, pc, thumb, opcode) {
                            self.cpu
                                .bus
                                .scheduler
                                .cancel_pending(EventType::RunLimitReached);
                            stopped = true;
                            break 'running;
                        }
                        self.cpu.step();
                    }
                    None => {
                        if self.cpu.bus.io.intc.irq_pending() {
                            self.cpu_interrupt();
                        } else {
                            self.cpu.bus.scheduler.fast_forward_to_next();
                        }
                    }
                }
            }

            if self.handle_events() {
                break 'running;
            }
        }

        let elapsed = self
            .cpu
            .bus
            .scheduler
            .timestamp()
            .saturating_sub(start_time);
        *overshoot = elapsed.saturating_sub(cycles_to_run);
        stopped
    }

    /// Format a compact 1-line per-frame summary.
    pub fn format_summary_line(&self, frame: usize, fb_hash: u32, nonblack_pct: f32) -> String {
        let io = &self.cpu.bus.io;
        let gpu = &io.gpu;
        let bg = format!(
            "{}{}{}{}",
            u8::from(gpu.dispcnt.enable_bg[0]),
            u8::from(gpu.dispcnt.enable_bg[1]),
            u8::from(gpu.dispcnt.enable_bg[2]),
            u8::from(gpu.dispcnt.enable_bg[3]),
        );
        let obj = u8::from(gpu.dispcnt.enable_obj);
        let pc = self.current_pc();
        let cpsr = self.cpu.cpsr.get();
        let ie = io.intc.interrupt_enable.0;
        let if_val = io.intc.interrupt_flags.get().value();
        let ime = u8::from(io.intc.interrupt_master_enable);
        let halt = u8::from(io.haltcnt == HaltState::Halt);

        format!(
            "f={} hash={:08x} nonblack={:.1}% mode={} bg={} obj={} pc=0x{:08x} cpsr=0x{:08x} vcount={} ie=0x{:04x} if=0x{:04x} ime={} halt={}",
            frame,
            fb_hash,
            nonblack_pct,
            gpu.dispcnt.mode,
            bg,
            obj,
            pc,
            cpsr,
            gpu.vcount,
            ie,
            if_val,
            ime,
            halt
        )
    }

    /// Format a compact detailed dump of CPU, IO, DMA, Timers, Sound, and Scheduler state.
    pub fn format_state_dump(&self) -> String {
        let mut out = String::new();
        let cpu = &self.cpu;
        let io = &self.cpu.bus.io;
        let gpu = &io.gpu;
        let cpsr = cpu.cpsr.get();
        let spsr = cpu.spsr.get();
        let thumb = cpu.cpsr.state() == CpuState::THUMB;
        let mode_str = format_cpu_mode_safe(cpsr);
        let flags = format!(
            "{}{}{}{}{}{}",
            if cpu.cpsr.N() { 'N' } else { '-' },
            if cpu.cpsr.Z() { 'Z' } else { '-' },
            if cpu.cpsr.C() { 'C' } else { '-' },
            if cpu.cpsr.V() { 'V' } else { '-' },
            if cpu.cpsr.irq_disabled() { 'I' } else { '-' },
            if cpu.cpsr.fiq_disabled() { 'F' } else { '-' },
        );

        let _ = writeln!(out, "=== CPU ===");
        let _ = writeln!(
            out,
            "r0={:08x} r1={:08x} r2={:08x} r3={:08x} r4={:08x} r5={:08x} r6={:08x} r7={:08x}",
            cpu.gpr[0],
            cpu.gpr[1],
            cpu.gpr[2],
            cpu.gpr[3],
            cpu.gpr[4],
            cpu.gpr[5],
            cpu.gpr[6],
            cpu.gpr[7]
        );
        let _ = writeln!(
            out,
            "r8={:08x} r9={:08x} r10={:08x} r11={:08x} r12={:08x} r13(sp)={:08x} r14(lr)={:08x} r15(pc)={:08x} (exec=0x{:08x})",
            cpu.gpr[8],
            cpu.gpr[9],
            cpu.gpr[10],
            cpu.gpr[11],
            cpu.gpr[12],
            cpu.gpr[13],
            cpu.gpr[14],
            cpu.pc,
            self.current_pc()
        );
        let _ = writeln!(
            out,
            "CPSR=0x{:08x} [{} mode={} thumb={}] SPSR=0x{:08x}",
            cpsr, flags, mode_str, thumb as u8, spsr
        );

        let _ = writeln!(out, "=== IO / GPU ===");
        let _ = writeln!(
            out,
            "DISPCNT=0x{:04x} (mode={} fblank={} bg={}{}{}{} obj={} win={}{}{}) DISPSTAT=0x{:04x} VCOUNT={}",
            gpu.dispcnt.read(),
            gpu.dispcnt.mode,
            gpu.dispcnt.force_blank as u8,
            gpu.dispcnt.enable_bg[0] as u8,
            gpu.dispcnt.enable_bg[1] as u8,
            gpu.dispcnt.enable_bg[2] as u8,
            gpu.dispcnt.enable_bg[3] as u8,
            gpu.dispcnt.enable_obj as u8,
            gpu.dispcnt.enable_window0 as u8,
            gpu.dispcnt.enable_window1 as u8,
            gpu.dispcnt.enable_obj_window as u8,
            gpu.dispstat.read(),
            gpu.vcount
        );
        let _ = writeln!(
            out,
            "BG0CNT=0x{:04x} (h={},v={}) BG1CNT=0x{:04x} (h={},v={}) BG2CNT=0x{:04x} (h={},v={}) BG3CNT=0x{:04x} (h={},v={})",
            gpu.bgcnt[0].read(),
            gpu.bg_hofs[0],
            gpu.bg_vofs[0],
            gpu.bgcnt[1].read(),
            gpu.bg_hofs[1],
            gpu.bg_vofs[1],
            gpu.bgcnt[2].read(),
            gpu.bg_hofs[2],
            gpu.bg_vofs[2],
            gpu.bgcnt[3].read(),
            gpu.bg_hofs[3],
            gpu.bg_vofs[3],
        );
        let win0h = ((gpu.win0.left as u16) << 8) | (gpu.win0.right as u16);
        let win0v = ((gpu.win0.top as u16) << 8) | (gpu.win0.bottom as u16);
        let win1h = ((gpu.win1.left as u16) << 8) | (gpu.win1.right as u16);
        let win1v = ((gpu.win1.top as u16) << 8) | (gpu.win1.bottom as u16);
        let winin = (gpu.win1.flags.bits() << 8) | gpu.win0.flags.bits();
        let winout = (gpu.winobj_flags.bits() << 8) | gpu.winout_flags.bits();
        let _ = writeln!(
            out,
            "BLDCNT=0x{:04x} BLDALPHA=0x{:04x} BLDY=0x{:04x} WIN0H=0x{:04x} WIN0V=0x{:04x} WIN1H=0x{:04x} WIN1V=0x{:04x} WININ=0x{:04x} WINOUT=0x{:04x}",
            gpu.bldcnt.read(),
            gpu.bldalpha.read(),
            gpu.bldy,
            win0h,
            win0v,
            win1h,
            win1v,
            winin,
            winout
        );

        let _ = writeln!(out, "=== IRQ / SYS / KEY / SOUND ===");
        let _ = writeln!(
            out,
            "IE=0x{:04x} IF=0x{:04x} IME={} HALTCNT={:?} KEYINPUT=0x{:04x} KEYCNT=0x0000",
            io.intc.interrupt_enable.0,
            io.intc.interrupt_flags.get().value(),
            io.intc.interrupt_master_enable as u8,
            io.haltcnt,
            io.keyinput,
        );
        let _ = writeln!(
            out,
            "SOUNDCNT_L=0x{:04x} SOUNDCNT_H=0x{:04x} SOUNDCNT_X=0x{:04x}",
            io.sound.handle_read(REG_SOUNDCNT_L),
            io.sound.handle_read(REG_SOUNDCNT_H),
            io.sound.handle_read(REG_SOUNDCNT_X),
        );

        let _ = writeln!(out, "=== DMA ===");
        for (i, ch) in io.dmac.channels.iter().enumerate() {
            let _ = writeln!(
                out,
                "DMA{}: SAD=0x{:08x} DAD=0x{:08x} CNT_L=0x{:04x} CNT_H=0x{:04x} run={}",
                i,
                ch.src,
                ch.dst,
                ch.wc & 0xffff,
                ch.ctrl.0,
                ch.is_running() as u8
            );
        }

        let _ = writeln!(out, "=== TIMERS ===");
        for i in 0..4 {
            let tm = &io.timers[i];
            let _ = writeln!(
                out,
                "TM{}: CNT_L=0x{:04x} (reload=0x{:04x}) CNT_H=0x{:04x}",
                i, tm.data, tm.initial_data, tm.ctl.0
            );
        }

        let _ = writeln!(out, "=== SCHEDULER ===");
        let sched = &self.cpu.bus.scheduler;
        let ts = sched.timestamp();
        match sched.peek_next_with_time() {
            Some((ev, ev_time)) => {
                let delta = (ev_time as i128) - (ts as i128);
                let _ = writeln!(
                    out,
                    "timestamp={} pending={} next={:?} at={} (delta={:+})",
                    ts,
                    sched.num_pending_events(),
                    ev,
                    ev_time,
                    delta
                );
            }
            None => {
                let _ = writeln!(out, "timestamp={} pending=0 next=None", ts);
            }
        }

        out
    }

    /// Format all enabled OAM entries.
    pub fn format_oam_dump(&self) -> String {
        let oam = &self.cpu.bus.io.gpu.oam;
        let mut out = String::new();
        let _ = writeln!(out, "=== OAM (enabled entries) ===");
        let mut count = 0usize;

        for idx in 0..128usize {
            let base = idx * 8;
            let attr0 = u16::from_le_bytes([oam[base], oam[base + 1]]);
            let attr1 = u16::from_le_bytes([oam[base + 2], oam[base + 3]]);
            let attr2 = u16::from_le_bytes([oam[base + 4], oam[base + 5]]);

            let objtype = (attr0 >> 8) & 0b11;
            if objtype == 0b10 {
                // Hidden / disabled
                continue;
            }
            count += 1;

            let mut y = (attr0 & 0xff) as i32;
            if y >= DISPLAY_HEIGHT as i32 {
                y -= 256;
            }
            let mut x = (attr1 & 0x1ff) as i32;
            if x >= DISPLAY_WIDTH as i32 {
                x -= 512;
            }

            let shape = (attr0 >> 14) & 0b11;
            let size = (attr1 >> 14) & 0b11;
            let (w, h) = match (size, shape) {
                (0, 0) => (8, 8),
                (1, 0) => (16, 16),
                (2, 0) => (32, 32),
                (3, 0) => (64, 64),
                (0, 1) => (16, 8),
                (1, 1) => (32, 8),
                (2, 1) => (32, 16),
                (3, 1) => (64, 32),
                (0, 2) => (8, 16),
                (1, 2) => (8, 32),
                (2, 2) => (16, 32),
                (3, 2) => (32, 64),
                _ => (8, 8),
            };
            let shape_str = match shape {
                0 => "sq",
                1 => "wide",
                2 => "tall",
                _ => "forb",
            };
            let mode_str = match (attr0 >> 10) & 0b11 {
                0 => "norm",
                1 => "sfx",
                2 => "win",
                _ => "forb",
            };

            let mosaic = ((attr0 >> 12) & 1) != 0;
            let is_8bpp = ((attr0 >> 13) & 1) != 0;
            let affine = objtype == 0b01 || objtype == 0b11;
            let dbl = objtype == 0b11;
            let aff_idx = (attr1 >> 9) & 0x1f;
            let hflip = !affine && (((attr1 >> 12) & 1) != 0);
            let vflip = !affine && (((attr1 >> 13) & 1) != 0);

            let tile = attr2 & 0x3ff;
            let prio = (attr2 >> 10) & 0b11;
            let pal = (attr2 >> 12) & 0xf;

            let color_str = if is_8bpp {
                "256".to_string()
            } else {
                format!("p{}", pal)
            };
            let aff_str = if affine {
                format!("aff={}", aff_idx)
            } else {
                "aff=-".to_string()
            };

            let _ = writeln!(
                out,
                "#{:<3} ({:>4},{:>4}) {:>2}x{:<2} prio={} mode={:<4} shape={:<4} tile={:<4} {:<3} {:<6} dbl={} mos={} hf={} vf={}",
                idx,
                x,
                y,
                w,
                h,
                prio,
                mode_str,
                shape_str,
                tile,
                color_str,
                aff_str,
                dbl as u8,
                mosaic as u8,
                hflip as u8,
                vflip as u8,
            );
        }

        if count == 0 {
            let _ = writeln!(out, "(no enabled entries)");
        }
        out
    }

    /// Read a slice of memory non-intrusively via `DebugRead`.
    pub fn debug_read_slice(&mut self, addr: u32, len: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(len);
        for i in 0..len {
            let b = self.cpu.bus.debug_read_8(addr.wrapping_add(i as u32));
            out.push(b);
        }
        out
    }

    /// Compute canonical lowercase SHA-256 hex digest of the current framebuffer (RGB24 pixel order).
    pub fn framebuffer_sha256_hex(&self) -> String {
        let fb = self.get_frame_buffer();
        let mut hasher = Sha256::new();
        let mut row_rgb = [0u8; DISPLAY_WIDTH * 3];
        for row in fb.chunks(DISPLAY_WIDTH) {
            let mut idx = 0;
            for &px in row {
                row_rgb[idx] = ((px >> 16) & 0xff) as u8;
                row_rgb[idx + 1] = ((px >> 8) & 0xff) as u8;
                row_rgb[idx + 2] = (px & 0xff) as u8;
                idx += 3;
            }
            hasher.update(&row_rgb[..idx]);
        }
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(64);
        for b in digest {
            let _ = write!(hex, "{:02x}", b);
        }
        hex
    }

    /// Capture structured CPU registers (`r0..r15`, `cpsr`, `spsr`, mode, thumb/arm state).
    pub fn dump_cpu_registers(&self) -> CpuRegistersDump {
        let cpu = &self.cpu;
        let cpsr = cpu.cpsr.get();
        let spsr = cpu.spsr.get();
        let thumb = cpu.cpsr.state() == CpuState::THUMB;
        CpuRegistersDump {
            r0: hex32(cpu.gpr[0]),
            r1: hex32(cpu.gpr[1]),
            r2: hex32(cpu.gpr[2]),
            r3: hex32(cpu.gpr[3]),
            r4: hex32(cpu.gpr[4]),
            r5: hex32(cpu.gpr[5]),
            r6: hex32(cpu.gpr[6]),
            r7: hex32(cpu.gpr[7]),
            r8: hex32(cpu.gpr[8]),
            r9: hex32(cpu.gpr[9]),
            r10: hex32(cpu.gpr[10]),
            r11: hex32(cpu.gpr[11]),
            r12: hex32(cpu.gpr[12]),
            r13: hex32(cpu.gpr[13]),
            r14: hex32(cpu.gpr[14]),
            r15: hex32(cpu.pc),
            exec_pc: hex32(self.current_pc()),
            cpsr: hex32(cpsr),
            spsr: hex32(spsr),
            mode: format_cpu_mode_safe(cpsr),
            state: if thumb { "THUMB" } else { "ARM" },
            thumb,
            flags: CpuFlagsDump {
                n: cpu.cpsr.N(),
                z: cpu.cpsr.Z(),
                c: cpu.cpsr.C(),
                v: cpu.cpsr.V(),
                i: cpu.cpsr.irq_disabled(),
                f: cpu.cpsr.fiq_disabled(),
            },
            scheduler_timestamp: self.cpu.bus.scheduler.timestamp(),
            haltcnt: format!("{:?}", self.cpu.bus.io.haltcnt),
            ie: hex16(self.cpu.bus.io.intc.interrupt_enable.0),
            irq_flags: hex16(self.cpu.bus.io.intc.interrupt_flags.get().value()),
            ime: self.cpu.bus.io.intc.interrupt_master_enable,
            keyinput: hex16(self.cpu.bus.io.keyinput),
        }
    }

    /// Dump CPU registers (`r0..r15`, `cpsr`, `spsr`, mode, thumb/arm state) as JSON.
    pub fn dump_cpu_registers_json(&self) -> String {
        serde_json::to_string_pretty(&self.dump_cpu_registers())
            .expect("CPU register dump serialization cannot fail")
    }

    /// Capture structured PPU registers (`DISPCNT`, `DISPSTAT`, `VCOUNT`, BG/WIN/BLD/MOSAIC).
    pub fn dump_ppu_registers(&self) -> PpuRegistersDump {
        let gpu = &self.cpu.bus.io.gpu;
        let win0h = ((gpu.win0.left as u16) << 8) | (gpu.win0.right as u16);
        let win0v = ((gpu.win0.top as u16) << 8) | (gpu.win0.bottom as u16);
        let win1h = ((gpu.win1.left as u16) << 8) | (gpu.win1.right as u16);
        let win1v = ((gpu.win1.top as u16) << 8) | (gpu.win1.bottom as u16);
        let winin = (gpu.win1.flags.bits() << 8) | gpu.win0.flags.bits();
        let winout = (gpu.winobj_flags.bits() << 8) | gpu.winout_flags.bits();

        PpuRegistersDump {
            dispcnt: hex16(gpu.dispcnt.read()),
            dispstat: hex16(gpu.dispstat.read()),
            vcount: gpu.vcount,
            bg0cnt: hex16(gpu.bgcnt[0].read()),
            bg1cnt: hex16(gpu.bgcnt[1].read()),
            bg2cnt: hex16(gpu.bgcnt[2].read()),
            bg3cnt: hex16(gpu.bgcnt[3].read()),
            bg0hofs: gpu.bg_hofs[0],
            bg0vofs: gpu.bg_vofs[0],
            bg1hofs: gpu.bg_hofs[1],
            bg1vofs: gpu.bg_vofs[1],
            bg2hofs: gpu.bg_hofs[2],
            bg2vofs: gpu.bg_vofs[2],
            bg3hofs: gpu.bg_hofs[3],
            bg3vofs: gpu.bg_vofs[3],
            bg2pa: gpu.bg_aff[0].pa,
            bg2pb: gpu.bg_aff[0].pb,
            bg2pc: gpu.bg_aff[0].pc,
            bg2pd: gpu.bg_aff[0].pd,
            bg2x: gpu.bg_aff[0].x,
            bg2y: gpu.bg_aff[0].y,
            bg3pa: gpu.bg_aff[1].pa,
            bg3pb: gpu.bg_aff[1].pb,
            bg3pc: gpu.bg_aff[1].pc,
            bg3pd: gpu.bg_aff[1].pd,
            bg3x: gpu.bg_aff[1].x,
            bg3y: gpu.bg_aff[1].y,
            win0h: hex16(win0h),
            win1h: hex16(win1h),
            win0v: hex16(win0v),
            win1v: hex16(win1v),
            winin: hex16(winin),
            winout: hex16(winout),
            mosaic: hex16(gpu.mosaic.0),
            bldcnt: hex16(gpu.bldcnt.read()),
            bldalpha: hex16(gpu.bldalpha.read()),
            bldy: hex16(gpu.bldy),
        }
    }

    /// Dump PPU registers (`DISPCNT`, `DISPSTAT`, `VCOUNT`, BG/WIN/BLD/MOSAIC) as JSON.
    pub fn dump_ppu_registers_json(&self) -> String {
        serde_json::to_string_pretty(&self.dump_ppu_registers())
            .expect("PPU register dump serialization cannot fail")
    }

    /// Capture structured APU MMIO registers (`0x04000060..=0x040000A7`) via existing sound MMIO
    /// reads without modifying `core/src/sound/*`.
    pub fn dump_apu_registers(&self) -> ApuRegistersDump {
        let sound = &self.cpu.bus.io.sound;
        let named: [(&str, u32); 17] = [
            ("SOUND1CNT_L", REG_SOUND1CNT_L),
            ("SOUND1CNT_H", REG_SOUND1CNT_H),
            ("SOUND1CNT_X", REG_SOUND1CNT_X),
            ("SOUND2CNT_L", REG_SOUND2CNT_L),
            ("SOUND2CNT_H", REG_SOUND2CNT_H),
            ("SOUND3CNT_L", REG_SOUND3CNT_L),
            ("SOUND3CNT_H", REG_SOUND3CNT_H),
            ("SOUND3CNT_X", REG_SOUND3CNT_X),
            ("SOUND4CNT_L", REG_SOUND4CNT_L),
            ("SOUND4CNT_H", REG_SOUND4CNT_H),
            ("SOUNDCNT_L", REG_SOUNDCNT_L),
            ("SOUNDCNT_H", REG_SOUNDCNT_H),
            ("SOUNDCNT_X", REG_SOUNDCNT_X),
            ("SOUNDBIAS", REG_SOUNDBIAS),
            ("WAVE_RAM0", REG_WAVE_RAM),
            ("FIFO_A", REG_FIFO_A),
            ("FIFO_B", REG_FIFO_B),
        ];

        let registers = named
            .into_iter()
            .map(|(name, addr)| (name, hex16(sound.handle_read(addr))))
            .collect();
        let mmio_halfwords = (SOUND_BASE..SOUND_END)
            .step_by(2)
            .map(|addr| (hex32(addr), hex16(sound.handle_read(addr))))
            .collect();

        ApuRegistersDump {
            registers,
            mmio_halfwords,
        }
    }

    /// Dump APU MMIO registers (`0x04000060..=0x040000A7`) as JSON.
    pub fn dump_apu_registers_json(&self) -> String {
        serde_json::to_string_pretty(&self.dump_apu_registers())
            .expect("APU register dump serialization cannot fail")
    }
}

/// Format bytes as a compact 16-bytes-per-line hex + ASCII dump.
pub fn format_hex_dump(base_addr: u32, data: &[u8]) -> String {
    let mut out = String::new();
    let _ = writeln!(
        out,
        "=== MEM 0x{:08x} ({} bytes) ===",
        base_addr,
        data.len()
    );
    for (row, chunk) in data.chunks(16).enumerate() {
        let row_addr = base_addr.wrapping_add((row * 16) as u32);
        let _ = write!(out, "0x{:08x}: ", row_addr);
        for i in 0..16 {
            if i < chunk.len() {
                let _ = write!(out, "{:02x} ", chunk[i]);
            } else {
                let _ = write!(out, "   ");
            }
            if i == 7 {
                let _ = write!(out, " ");
            }
        }
        let _ = write!(out, " |");
        for &b in chunk {
            let ch = if (0x20..=0x7e).contains(&b) {
                b as char
            } else {
                '.'
            };
            let _ = write!(out, "{}", ch);
        }
        let _ = writeln!(out, "|");
    }
    out
}
