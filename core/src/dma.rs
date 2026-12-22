use super::arm7tdmi::memory::{MemoryAccess, MemoryInterface};
use super::cartridge::BackupMedia;
use super::interrupt::{self, Interrupt, InterruptConnect, SharedInterruptFlags};
use super::iodev::consts::{REG_FIFO_A, REG_FIFO_B};
use super::sched::{EventType, Scheduler};
use super::sysbus::SysBus;
use super::sysbus::consts::{GAMEPAK_WS0_LO, SRAM_LO};

use std::ops::Range;

use num::FromPrimitive;
use serde::{Deserialize, Serialize};

/// Upper-halfword masks for DMA source/destination address registers (27-bit vs 28-bit bus).
const DMA_ADDR_HIGH_MASK_27BIT: u16 = 0x07FF;
const DMA_ADDR_HIGH_MASK_28BIT: u16 = 0x0FFF;

/// Word-count masks for DMA0-2 (14-bit) and DMA3 (16-bit).
const DMA_WORD_COUNT_MASK_14BIT: u16 = 0x3FFF;
const DMA_WORD_COUNT_MASK_16BIT: u16 = 0xFFFF;

/// Readable/writable control register masks (DMA3 adds bit 11 Game Pak DRQ).
const DMA_CTRL_MASK_CH0_2: u16 = 0xF7E0;
const DMA_CTRL_MASK_CH3: u16 = 0xFFE0;

/// Game Pak ROM address range (`0x0800_0000..0x0E00_0000`), where DMA always auto-increments `src_addr`.
const DMA_ROM_ADDR_RANGE: Range<u32> = GAMEPAK_WS0_LO..SRAM_LO;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DmaChannel {
    id: usize,

    pub src: u32,
    pub dst: u32,
    pub wc: u32,
    pub ctrl: DmaChannelCtrl,

    // These are "latched" when the dma is enabled.
    internal: DmaInternalRegs,

    running: bool,
    fifo_mode: bool,
    /// Set after a repeat-enabled transfer finishes so `internal.count` (and `internal.dst_addr`
    /// in Increment+Reload mode) reload from the user-facing registers when the *next* trigger starts.
    needs_reload: bool,
    irq: Interrupt,
    interrupt_flags: SharedInterruptFlags,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct DmaInternalRegs {
    src_addr: u32,
    dst_addr: u32,
    count: u32,
}

impl DmaChannel {
    pub fn new(id: usize, interrupt_flags: SharedInterruptFlags) -> DmaChannel {
        if id > 3 {
            panic!("invalid dma id {}", id);
        }
        DmaChannel {
            id,
            irq: Interrupt::from_usize(id + 8).unwrap(),
            running: false,
            src: 0,
            dst: 0,
            wc: 0,
            ctrl: DmaChannelCtrl(0),

            fifo_mode: false,
            needs_reload: false,
            internal: Default::default(),
            interrupt_flags,
        }
    }

    pub fn is_running(&self) -> bool {
        self.running
    }

    pub fn write_src_low(&mut self, low: u16) {
        let src = self.src;
        self.src = (src & 0xffff0000) | (low as u32);
    }

    pub fn write_src_high(&mut self, high: u16) {
        let src = self.src;
        let mask = if self.id == 0 {
            DMA_ADDR_HIGH_MASK_27BIT
        } else {
            DMA_ADDR_HIGH_MASK_28BIT
        };
        let high = (high & mask) as u32;
        self.src = (src & 0xffff) | (high << 16);
    }

    pub fn write_dst_low(&mut self, low: u16) {
        let dst = self.dst;
        self.dst = (dst & 0xffff0000) | (low as u32);
    }

    pub fn write_dst_high(&mut self, high: u16) {
        let dst = self.dst;
        let mask = if self.id == 3 {
            DMA_ADDR_HIGH_MASK_28BIT
        } else {
            DMA_ADDR_HIGH_MASK_27BIT
        };
        let high = (high & mask) as u32;
        self.dst = (dst & 0xffff) | (high << 16);
    }

    pub fn write_word_count(&mut self, value: u16) {
        let mask = if self.id == 3 {
            DMA_WORD_COUNT_MASK_16BIT
        } else {
            DMA_WORD_COUNT_MASK_14BIT
        };
        self.wc = (value & mask) as u32;
    }

    #[inline]
    fn ctrl_mask(&self) -> u16 {
        if self.id == 3 {
            DMA_CTRL_MASK_CH3
        } else {
            DMA_CTRL_MASK_CH0_2
        }
    }

    pub fn write_dma_ctrl(&mut self, value: u16, #[cfg(feature = "debugger")] trace: bool) -> bool {
        let ctrl = DmaChannelCtrl(value & self.ctrl_mask());
        let timing = ctrl.timing();
        let mut start_immediately = false;
        if ctrl.is_enabled() && !self.ctrl.is_enabled() {
            #[cfg(feature = "debugger")]
            {
                if trace {
                    trace!(
                        "DMA{} enabled! timing={} src={:#x} dst={:#x} cnt={}",
                        self.id, timing, self.src, self.dst, self.wc
                    );
                }
            }
            self.running = true;
            self.needs_reload = false;
            start_immediately = timing == 0;
            self.internal.src_addr = self.src;
            self.internal.dst_addr = self.dst;
            self.internal.count = self.wc;
            self.fifo_mode = timing == 3
                && ctrl.repeat()
                && (self.id == 1 || self.id == 2)
                && (self.dst == REG_FIFO_A || self.dst == REG_FIFO_B);
        }
        if !ctrl.is_enabled() {
            self.running = false;
        }
        self.ctrl = ctrl;
        start_immediately
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DmaController {
    pub channels: [DmaChannel; 4],
    pending_set: u8,
    /// Shared 32-bit internal DMA data bus latch (returned when reading open bus / BIOS).
    latch: u32,
    #[cfg(feature = "debugger")]
    pub trace: bool,
}

impl InterruptConnect for DmaController {
    fn connect_irq(&mut self, interrupt_flags: SharedInterruptFlags) {
        for channel in &mut self.channels {
            channel.interrupt_flags = interrupt_flags.clone();
        }
    }
}

impl DmaController {
    pub fn new(interrupt_flags: SharedInterruptFlags) -> DmaController {
        DmaController {
            channels: [
                DmaChannel::new(0, interrupt_flags.clone()),
                DmaChannel::new(1, interrupt_flags.clone()),
                DmaChannel::new(2, interrupt_flags.clone()),
                DmaChannel::new(3, interrupt_flags.clone()),
            ],
            pending_set: 0,
            latch: 0,
            #[cfg(feature = "debugger")]
            trace: false,
        }
    }

    pub fn is_active(&self) -> bool {
        self.pending_set != 0
    }

    pub fn perform_work(sb: &mut SysBus) {
        for id in 0..4 {
            if sb.io.dmac.pending_set & (1 << id) == 0 {
                continue;
            }

            let (word_size, count, mut src_addr, mut dst_addr, fifo_mode, src_adj, dst_adj) = {
                let ch = &mut sb.io.dmac.channels[id];
                // On repeat triggers (after the initial latched transfer), reload internal count
                // from `wc` and—for Increment+Reload (`dst_adj == 3`)—reload `dst_addr` from `dst`.
                // Doing this at the start of the subsequent trigger (rather than the end of the
                // previous one) ensures writes to DMAxCNT_L / DMAxDAD between triggers take effect
                // on the next trigger while keeping the first trigger's enable-time latch intact.
                if ch.needs_reload {
                    ch.internal.count = ch.wc;
                    if ch.ctrl.dst_adj() == 3 {
                        ch.internal.dst_addr = ch.dst;
                    }
                    ch.needs_reload = false;
                }
                let word_size = if ch.ctrl.is_32bit() || ch.fifo_mode {
                    4u32
                } else {
                    2u32
                };
                let count = match ch.internal.count {
                    0 => match ch.id {
                        3 => 0x1_0000,
                        _ => 0x0_4000,
                    },
                    c => c,
                };
                let src_addr = ch.internal.src_addr & !(word_size - 1);
                let dst_addr = ch.internal.dst_addr & !(word_size - 1);
                // Game Pak ROM transfers always increment source address regardless of src_adj.
                let src_in_rom = DMA_ROM_ADDR_RANGE.contains(&src_addr);
                let src_adj = if src_in_rom {
                    word_size
                } else {
                    match ch.ctrl.src_adj() {
                        /* Increment */ 0 => word_size,
                        /* Decrement */ 1 => 0u32.wrapping_sub(word_size),
                        /* Fixed */ 2 => 0,
                        /* Prohibited */ _ => 0,
                    }
                };
                let dst_adj = match ch.ctrl.dst_adj() {
                    /* Increment[+Reload] */ 0 | 3 => word_size,
                    /* Decrement */ 1 => 0u32.wrapping_sub(word_size),
                    /* Fixed */ 2 => 0,
                    _ => unreachable!(),
                };
                (
                    word_size,
                    count,
                    src_addr,
                    dst_addr,
                    ch.fifo_mode,
                    src_adj,
                    dst_adj,
                )
            };

            if id == 3
                && word_size == 2
                && let BackupMedia::Eeprom(eeprom) = &mut sb.cartridge.backup
            {
                eeprom.on_dma3_transfer(src_addr, dst_addr, count as usize);
            }

            // 2 internal idle cycles for DMA bus acquisition / teardown.
            sb.idle_cycle();
            sb.idle_cycle();

            let mut access = MemoryAccess::NonSeq;
            if fifo_mode {
                for _ in 0..4 {
                    let v = match sb.dma_load_32(src_addr, access) {
                        Some(val) => {
                            sb.io.dmac.latch = val;
                            val
                        }
                        None => sb.io.dmac.latch,
                    };
                    sb.store_32(dst_addr, v, access);
                    access = MemoryAccess::Seq;
                    src_addr = src_addr.wrapping_add(4);
                }
            } else if word_size == 4 {
                for _ in 0..count {
                    let w = match sb.dma_load_32(src_addr, access) {
                        Some(val) => {
                            sb.io.dmac.latch = val;
                            val
                        }
                        None => sb.io.dmac.latch,
                    };
                    sb.store_32(dst_addr, w, access);
                    access = MemoryAccess::Seq;
                    src_addr = src_addr.wrapping_add(src_adj);
                    dst_addr = dst_addr.wrapping_add(dst_adj);
                }
            } else {
                for _ in 0..count {
                    let hw = match sb.dma_load_16(src_addr, access) {
                        Some(val) => {
                            sb.io.dmac.latch = (val as u32) | ((val as u32) << 16);
                            val
                        }
                        None => (sb.io.dmac.latch >> ((dst_addr & 2) << 3)) as u16,
                    };
                    sb.store_16(dst_addr, hw, access);
                    access = MemoryAccess::Seq;
                    src_addr = src_addr.wrapping_add(src_adj);
                    dst_addr = dst_addr.wrapping_add(dst_adj);
                }
            }

            let ch = &mut sb.io.dmac.channels[id];
            ch.internal.src_addr = src_addr;
            ch.internal.dst_addr = dst_addr;
            if ch.ctrl.is_triggering_irq() {
                interrupt::signal_irq(&ch.interrupt_flags, ch.irq);
            }
            if ch.ctrl.repeat() && ch.ctrl.timing() != 0 {
                /* reload word count and (if Increment+Reload) dest address on next trigger */
                ch.needs_reload = true;
            } else {
                ch.running = false;
                ch.needs_reload = false;
                ch.ctrl.set_enabled(false);
            }
        }
        sb.io.dmac.pending_set = 0;
    }

    pub fn read_16(&self, channel_id: usize, ofs: u32) -> Option<u16> {
        let ch = &self.channels[channel_id];
        match ofs {
            // SAD / DAD are write-only and return open bus.
            0 | 2 | 4 | 6 => None,
            // CNT_L is write-only, but shares a 32-bit word with readable CNT_H -> reads 0.
            8 => Some(0),
            10 => Some(ch.ctrl.0 & ch.ctrl_mask()),
            _ => None,
        }
    }

    pub(crate) fn read_16_internal(&self, channel_id: usize, ofs: u32) -> u16 {
        let ch = &self.channels[channel_id];
        match ofs {
            0 => ch.src as u16,
            2 => (ch.src >> 16) as u16,
            4 => ch.dst as u16,
            6 => (ch.dst >> 16) as u16,
            8 => ch.wc as u16,
            10 => ch.ctrl.0 & ch.ctrl_mask(),
            _ => 0,
        }
    }

    pub fn write_16(&mut self, channel_id: usize, ofs: u32, value: u16, sched: &mut Scheduler) {
        match ofs {
            0 => self.channels[channel_id].write_src_low(value),
            2 => self.channels[channel_id].write_src_high(value),
            4 => self.channels[channel_id].write_dst_low(value),
            6 => self.channels[channel_id].write_dst_high(value),
            8 => self.channels[channel_id].write_word_count(value),
            10 => {
                #[cfg(feature = "debugger")]
                let start_immediately = self.channels[channel_id].write_dma_ctrl(value, self.trace);
                #[cfg(not(feature = "debugger"))]
                let start_immediately = self.channels[channel_id].write_dma_ctrl(value);
                if start_immediately {
                    self.activate_channel(channel_id);
                } else if !self.channels[channel_id].ctrl.is_enabled() {
                    self.deactivate_channel(channel_id);
                    sched.cancel_pending(EventType::DmaActivateChannel(channel_id));
                }
            }
            _ => panic!("Invalid dma offset {:x}", ofs),
        }
    }

    pub fn notify_from_gpu(&mut self, timing: u16) {
        for i in 0..4 {
            if self.channels[i].ctrl.is_enabled() && self.channels[i].ctrl.timing() == timing {
                self.pending_set |= 1 << i;
            }
        }
    }

    pub fn notify_sound_fifo(&mut self, fifo_addr: u32) {
        for i in 1..=2 {
            if self.channels[i].ctrl.is_enabled()
                && self.channels[i].running
                && self.channels[i].ctrl.timing() == 3
                && self.channels[i].dst == fifo_addr
            {
                self.pending_set |= 1 << i;
            }
        }
    }

    pub fn activate_channel(&mut self, channel_id: usize) {
        self.pending_set |= 1 << channel_id;
    }

    pub fn deactivate_channel(&mut self, channel_id: usize) {
        self.pending_set &= !(1 << channel_id);
    }
}

pub const TIMING_VBLANK: u16 = 1;
pub const TIMING_HBLANK: u16 = 2;

pub trait DmaNotifer {
    fn notify(&mut self, timing: u16);
}

impl DmaNotifer for DmaController {
    #[inline]
    fn notify(&mut self, timing: u16) {
        self.notify_from_gpu(timing);
    }
}

bitfield! {
    #[derive(Serialize, Deserialize, Clone, Default)]
    pub struct DmaChannelCtrl(u16);
    impl Debug;
    u16;
    dst_adj, _ : 6, 5;
    src_adj, _ : 8, 7;
    repeat, _ : 9;
    is_32bit, _: 10;
    timing, _: 13, 12;
    is_triggering_irq, _: 14;
    is_enabled, set_enabled: 15;
}
