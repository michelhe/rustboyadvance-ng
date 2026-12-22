use num::FromPrimitive;
use num_derive::{FromPrimitive, ToPrimitive};
use serde::{Deserialize, Serialize};

use arm7tdmi::memory::{Addr, BusIO, DebugRead};
use rustboyadvance_utils::index2d;

use super::dma::{DmaNotifer, TIMING_HBLANK, TIMING_VBLANK};
use super::interrupt::{self, Interrupt, InterruptConnect, SharedInterruptFlags};
use super::sched::{EventType, FutureEvent, GpuEvent, Scheduler};
pub use super::sysbus::consts::*;

mod render;

use render::Point;

mod layer;
mod mosaic;
mod rgb15;
mod sfx;
mod window;

pub use rgb15::Rgb15;
pub use window::*;

pub mod regs;
pub use regs::*;

#[cfg(feature = "debugger")]
use std::fmt;

#[allow(unused)]
pub mod consts {
    pub use super::VRAM_ADDR;
    pub const VIDEO_RAM_SIZE: usize = 128 * 1024;
    pub const PALETTE_RAM_SIZE: usize = 1024;
    pub const OAM_SIZE: usize = 1024;

    pub const DISPLAY_WIDTH: usize = 240;
    pub const DISPLAY_HEIGHT: usize = 160;
    pub const VBLANK_LINES: usize = 68;

    pub(super) const CYCLES_PIXEL: usize = 4;
    pub(super) const CYCLES_HDRAW: usize = 960 + 46;
    pub(super) const CYCLES_HBLANK: usize = 272 - 46;
    pub(super) const CYCLES_SCANLINE: usize = 1232;
    pub(super) const CYCLES_VDRAW: usize = 197120;
    pub(super) const CYCLES_VBLANK: usize = 83776;

    pub const CYCLES_FULL_REFRESH: usize = 280896;

    pub const TILE_SIZE: u32 = 0x20;

    pub(super) const VRAM_OBJ_TILES_START_TEXT: u32 = 0x1_0000;
    pub(super) const VRAM_OBJ_TILES_START_BITMAP: u32 = 0x1_4000;

    /// Number of scanline steps for a mid-frame BG enable warm-up to complete.
    pub(super) const BG_ENABLED_MAX: i8 = 4;
}
pub use self::consts::*;

#[derive(Debug, FromPrimitive, ToPrimitive, Copy, Clone)]
pub enum PixelFormat {
    BPP4 = 0,
    BPP8 = 1,
}

#[derive(Debug, Default, Copy, Clone)]
pub struct AffineMatrix {
    pub pa: i32,
    pub pb: i32,
    pub pc: i32,
    pub pd: i32,
}

#[derive(Serialize, Deserialize, Debug, Default, Copy, Clone)]
pub struct BgAffine {
    pub pa: i16, // dx
    pub pb: i16, // dmx
    pub pc: i16, // dy
    pub pd: i16, // dmy
    pub x: i32,
    pub y: i32,
    pub internal_x: i32,
    pub internal_y: i32,
}

#[derive(Serialize, Deserialize, Debug, Copy, Clone)]
pub struct ObjBufferEntry {
    pub(super) window: bool,
    pub(super) alpha: bool,
    #[serde(default)]
    pub(super) mosaic: bool,
    pub(super) color: Rgb15,
    pub(super) priority: u16,
}

impl Default for ObjBufferEntry {
    fn default() -> ObjBufferEntry {
        ObjBufferEntry {
            window: false,
            alpha: false,
            mosaic: false,
            color: Rgb15::TRANSPARENT,
            priority: 4,
        }
    }
}

fn alloc_frame_buffer() -> Box<[u32]> {
    vec![0; DISPLAY_WIDTH * DISPLAY_HEIGHT].into_boxed_slice()
}

fn default_obj_buffer() -> [ObjBufferEntry; DISPLAY_WIDTH] {
    [ObjBufferEntry::default(); DISPLAY_WIDTH]
}

fn default_bg_line() -> [[Rgb15; DISPLAY_WIDTH]; 4] {
    [[Rgb15::TRANSPARENT; DISPLAY_WIDTH]; 4]
}

#[derive(Serialize, Deserialize, Clone, DebugStub)]
pub struct Gpu {
    interrupt_flags: SharedInterruptFlags,

    /// how many cycles left until next gpu state ?
    cycles_left_for_current_state: usize,

    // registers
    pub vcount: usize, // VCOUNT
    pub dispcnt: DisplayControl,
    pub dispstat: DisplayStatus,
    #[serde(default)]
    bg_enabled_state: [i8; 4],

    pub bgcnt: [BgControl; 4],
    pub bg_vofs: [u16; 4],
    pub bg_hofs: [u16; 4],
    pub bg_aff: [BgAffine; 2],
    pub win0: Window,
    pub win1: Window,
    pub winout_flags: WindowFlags,
    pub winobj_flags: WindowFlags,
    pub mosaic: RegMosaic,
    pub bldcnt: BlendControl,
    pub bldalpha: BlendAlpha,
    pub bldy: u16,
    pub palette_ram: Box<[u8]>,
    pub vram: Box<[u8]>,
    pub oam: Box<[u8]>,
    pub(super) vram_obj_tiles_start: u32,
    #[serde(skip, default = "default_obj_buffer")]
    pub(super) obj_buffer: [ObjBufferEntry; DISPLAY_WIDTH],
    /// Working back buffer rendered scanline-by-scanline during VDraw (`vcount < DISPLAY_HEIGHT`).
    pub(super) frame_buffer: Box<[u32]>,
    /// VBlank-latched presentation buffer returned by `get_frame_buffer()`.
    /// Guarantees a tear-free completed frame even if sampled mid-VDraw.
    #[serde(skip, default = "alloc_frame_buffer")]
    pub(super) front_buffer: Box<[u32]>,
    #[serde(skip, default = "default_bg_line")]
    pub(super) bg_line: [[Rgb15; DISPLAY_WIDTH]; 4],
}

impl InterruptConnect for Gpu {
    fn connect_irq(&mut self, interrupt_flags: SharedInterruptFlags) {
        self.interrupt_flags = interrupt_flags;
    }
}

type FutureGpuEvent = (GpuEvent, usize);

impl Gpu {
    pub fn new(sched: &mut Scheduler, interrupt_flags: SharedInterruptFlags) -> Gpu {
        sched.schedule((EventType::Gpu(GpuEvent::HDraw), CYCLES_HDRAW));

        Gpu {
            interrupt_flags,
            dispcnt: DisplayControl::from(0x80),
            dispstat: Default::default(),
            bg_enabled_state: [0; 4],
            bgcnt: Default::default(),
            bg_vofs: [0; 4],
            bg_hofs: [0; 4],
            bg_aff: [BgAffine::default(); 2],
            win0: Window::default(),
            win1: Window::default(),
            winout_flags: WindowFlags::from(0),
            winobj_flags: WindowFlags::from(0),
            mosaic: RegMosaic(0),
            bldcnt: BlendControl::default(),
            bldalpha: BlendAlpha::default(),
            bldy: 0,

            vcount: 0,
            cycles_left_for_current_state: CYCLES_HDRAW,
            palette_ram: vec![0; PALETTE_RAM_SIZE].into_boxed_slice(),
            vram: vec![0; VIDEO_RAM_SIZE].into_boxed_slice(),
            oam: vec![0; OAM_SIZE].into_boxed_slice(),
            obj_buffer: default_obj_buffer(),
            frame_buffer: alloc_frame_buffer(),
            front_buffer: alloc_frame_buffer(),
            bg_line: default_bg_line(),
            vram_obj_tiles_start: VRAM_OBJ_TILES_START_TEXT,
        }
    }

    #[inline]
    pub fn is_bg_enabled(&self, bg: usize) -> bool {
        self.bg_enabled_state[bg] == BG_ENABLED_MAX
    }

    #[inline]
    fn step_bg_enabled_state(&mut self) {
        for state in &mut self.bg_enabled_state {
            if *state != 0 && *state < BG_ENABLED_MAX {
                *state += 1;
            }
        }
    }

    #[inline]
    pub fn write_dispcnt(&mut self, value: u16) {
        let old_mode = self.dispcnt.mode;
        self.dispcnt.write(value);
        let new_mode = self.dispcnt.mode;
        if old_mode != new_mode {
            debug!("[GPU] Display mode changed! {} -> {}", old_mode, new_mode);
            self.vram_obj_tiles_start = if new_mode >= 3 {
                VRAM_OBJ_TILES_START_BITMAP
            } else {
                VRAM_OBJ_TILES_START_TEXT
            };
        }

        let immediate =
            self.vcount >= DISPLAY_HEIGHT || (self.vcount == 0 && !self.dispstat.hblank_flag);
        for bg in 0..4 {
            let active = self.dispcnt.enable_bg[bg];
            let was = self.bg_enabled_state[bg];
            if !active {
                if immediate || (was > 0 && was < BG_ENABLED_MAX) {
                    self.bg_enabled_state[bg] = 0;
                } else if was == BG_ENABLED_MAX {
                    self.bg_enabled_state[bg] = -2;
                }
            } else if was == 0 {
                if immediate {
                    self.bg_enabled_state[bg] = BG_ENABLED_MAX;
                } else if self.dispcnt.mode > 2 {
                    self.bg_enabled_state[bg] = 2;
                } else {
                    self.bg_enabled_state[bg] = 1;
                }
            } else if was < 0 {
                self.bg_enabled_state[bg] = BG_ENABLED_MAX;
            }
        }
    }

    #[inline]
    pub fn write_dispstat(&mut self, value: u16) {
        let old_match_irq = self.dispstat.vcount_flag && self.dispstat.vcount_irq_enable;
        self.dispstat.write(value);
        self.dispstat.vcount_flag = self.dispstat.vcount_setting == self.vcount;
        let new_match_irq = self.dispstat.vcount_flag && self.dispstat.vcount_irq_enable;
        if !old_match_irq && new_match_irq {
            interrupt::signal_irq(&self.interrupt_flags, Interrupt::LCD_VCounterMatch);
        }
    }

    pub fn skip_bios(&mut self) {
        for aff in &mut self.bg_aff {
            aff.pa = 0x100;
            aff.pb = 0;
            aff.pc = 0;
            aff.pd = 0x100;
        }
    }

    /// helper method that reads the palette index from a base address and x + y
    pub fn read_pixel_index(&mut self, addr: u32, x: u32, y: u32, format: PixelFormat) -> usize {
        match format {
            PixelFormat::BPP4 => self.read_pixel_index_bpp4(addr, x, y),
            PixelFormat::BPP8 => self.read_pixel_index_bpp8(addr, x, y),
        }
    }

    #[inline]
    pub fn read_pixel_index_bpp4(&mut self, addr: u32, x: u32, y: u32) -> usize {
        let ofs = addr + index2d!(u32, x / 2, y, 4);
        let ofs = ofs as usize;
        let byte = self.vram.read_8(ofs as u32);
        if x & 1 != 0 {
            (byte >> 4) as usize
        } else {
            (byte & 0xf) as usize
        }
    }

    #[inline]
    pub fn read_pixel_index_bpp8(&mut self, addr: u32, x: u32, y: u32) -> usize {
        let ofs = addr;
        self.vram.read_8(ofs + index2d!(u32, x, y, 8)) as usize
    }

    #[inline(always)]
    pub fn get_palette_color(&mut self, index: u32, palette_bank: u32, offset: u32) -> Rgb15 {
        if index == 0 || (palette_bank != 0 && index.is_multiple_of(16)) {
            return Rgb15::TRANSPARENT;
        }
        let value = self
            .palette_ram
            .read_16(offset + 2 * index + 0x20 * palette_bank);

        // top bit is ignored
        Rgb15(value & 0x7FFF)
    }

    #[inline(always)]
    pub(super) fn obj_buffer_get(&self, x: usize) -> &ObjBufferEntry {
        &self.obj_buffer[x]
    }

    #[inline(always)]
    pub(super) fn obj_buffer_get_mut(&mut self, x: usize) -> &mut ObjBufferEntry {
        &mut self.obj_buffer[x]
    }

    pub fn get_ref_point(&self, bg: usize) -> Point {
        assert!(bg == 2 || bg == 3);
        let aff = &self.bg_aff[bg - 2];
        let bg_vsize = (self.mosaic.bg_vsize() + 1) as usize;
        if self.bgcnt[bg].mosaic && bg_vsize > 1 {
            let rem = (self.vcount % bg_vsize) as i32;
            (
                aff.internal_x.wrapping_sub(rem * (aff.pb as i32)),
                aff.internal_y.wrapping_sub(rem * (aff.pd as i32)),
            )
        } else {
            (aff.internal_x, aff.internal_y)
        }
    }

    pub fn render_scanline(&mut self) {
        if self.dispcnt.force_blank {
            for x in self.frame_buffer[self.vcount * DISPLAY_WIDTH..]
                .iter_mut()
                .take(DISPLAY_WIDTH)
            {
                *x = 0xf8f8f8;
            }
            return;
        }

        if self.dispcnt.enable_obj {
            self.render_objs();
        }
        match self.dispcnt.mode {
            0 => {
                for bg in 0..=3 {
                    if self.is_bg_enabled(bg) {
                        self.render_reg_bg(bg);
                        self.apply_bg_horizontal_mosaic(bg);
                    }
                }
                self.finalize_scanline(0..4);
            }
            1 => {
                if self.is_bg_enabled(2) {
                    self.render_aff_bg(2);
                    self.apply_bg_horizontal_mosaic(2);
                }
                if self.is_bg_enabled(1) {
                    self.render_reg_bg(1);
                    self.apply_bg_horizontal_mosaic(1);
                }
                if self.is_bg_enabled(0) {
                    self.render_reg_bg(0);
                    self.apply_bg_horizontal_mosaic(0);
                }
                self.finalize_scanline(0..3);
            }
            2 => {
                if self.is_bg_enabled(3) {
                    self.render_aff_bg(3);
                    self.apply_bg_horizontal_mosaic(3);
                }
                if self.is_bg_enabled(2) {
                    self.render_aff_bg(2);
                    self.apply_bg_horizontal_mosaic(2);
                }
                self.finalize_scanline(2..4);
            }
            3 => {
                self.render_mode3(2);
                self.apply_bg_horizontal_mosaic(2);
                self.finalize_scanline(2..3);
            }
            4 => {
                self.render_mode4(2);
                self.apply_bg_horizontal_mosaic(2);
                self.finalize_scanline(2..3);
            }
            5 => {
                self.render_mode5(2);
                self.apply_bg_horizontal_mosaic(2);
                self.finalize_scanline(2..3);
            }
            6 | 7 => {
                // Prohibited modes display backdrop and OBJs only (no BG layers)
                self.finalize_scanline(0..0);
            }
            _ => unreachable!(),
        }
    }

    /// Clears the gpu obj scanline buffer
    pub fn obj_buffer_reset(&mut self) {
        self.obj_buffer.fill(ObjBufferEntry::default());
    }

    pub fn get_frame_buffer(&self) -> &[u32] {
        &self.front_buffer
    }

    /// Synchronizes the presentation front buffer from the working framebuffer after savestate restore.
    pub fn sync_front_buffer(&mut self) {
        self.front_buffer.copy_from_slice(&self.frame_buffer);
    }

    #[inline]
    fn update_vcount(&mut self, value: usize) {
        self.vcount = value;
        self.win0.update_vcount(value);
        self.win1.update_vcount(value);
        let vcount_setting = self.dispstat.vcount_setting;
        self.dispstat.vcount_flag = vcount_setting == self.vcount;

        if self.dispstat.vcount_irq_enable && self.dispstat.vcount_flag {
            interrupt::signal_irq(&self.interrupt_flags, Interrupt::LCD_VCounterMatch);
        }
    }

    #[inline]
    fn handle_hdraw_end<D: DmaNotifer>(&mut self, dma_notifier: &mut D) -> FutureGpuEvent {
        self.render_scanline();
        // update BG2/3 reference points at the end of HDraw
        for aff in &mut self.bg_aff {
            aff.internal_x += aff.pb as i32;
            aff.internal_y += aff.pd as i32;
        }

        self.dispstat.hblank_flag = true;
        if self.dispstat.hblank_irq_enable {
            interrupt::signal_irq(&self.interrupt_flags, Interrupt::LCD_HBlank);
        };
        dma_notifier.notify(TIMING_HBLANK);

        // Next event
        (GpuEvent::HBlank, CYCLES_HBLANK)
    }

    fn handle_hblank_end<D: DmaNotifer>(&mut self, dma_notifier: &mut D) -> FutureGpuEvent {
        self.update_vcount(self.vcount + 1);

        if self.vcount < DISPLAY_HEIGHT {
            self.dispstat.hblank_flag = false;
            self.step_bg_enabled_state();

            (GpuEvent::HDraw, CYCLES_HDRAW)
        } else {
            // All active scanlines (0..DISPLAY_HEIGHT) have finished rendering;
            // latch the completed frame into the presentation buffer at VBlank start.
            self.front_buffer.copy_from_slice(&self.frame_buffer);

            for state in &mut self.bg_enabled_state {
                if *state > 0 {
                    *state = BG_ENABLED_MAX;
                } else {
                    *state = 0;
                }
            }
            // latch BG2/3 reference points on vblank
            for aff in &mut self.bg_aff {
                aff.internal_x = aff.x;
                aff.internal_y = aff.y;
            }

            self.dispstat.vblank_flag = true;
            self.dispstat.hblank_flag = false;
            if self.dispstat.vblank_irq_enable {
                interrupt::signal_irq(&self.interrupt_flags, Interrupt::LCD_VBlank);
            };

            dma_notifier.notify(TIMING_VBLANK);

            (GpuEvent::VBlankHDraw, CYCLES_HDRAW)
        }
    }

    fn handle_vblank_hdraw_end(&mut self) -> FutureGpuEvent {
        self.dispstat.hblank_flag = true;
        if self.dispstat.hblank_irq_enable {
            interrupt::signal_irq(&self.interrupt_flags, Interrupt::LCD_HBlank);
        };
        (GpuEvent::VBlankHBlank, CYCLES_HBLANK)
    }

    fn handle_vblank_hblank_end(&mut self) -> FutureGpuEvent {
        if self.vcount < DISPLAY_HEIGHT + VBLANK_LINES - 1 {
            self.update_vcount(self.vcount + 1);
            if self.vcount == DISPLAY_HEIGHT + VBLANK_LINES - 1 {
                self.dispstat.vblank_flag = false;
            }
            self.dispstat.hblank_flag = false;
            (GpuEvent::VBlankHDraw, CYCLES_HDRAW)
        } else {
            self.update_vcount(0);
            self.dispstat.vblank_flag = false;
            self.dispstat.hblank_flag = false;
            (GpuEvent::HDraw, CYCLES_HDRAW)
        }
    }

    pub fn on_event<D>(&mut self, event: GpuEvent, dma_notifier: &mut D) -> FutureEvent
    where
        D: DmaNotifer,
    {
        let (event, when) = match event {
            GpuEvent::HDraw => self.handle_hdraw_end(dma_notifier),
            GpuEvent::HBlank => self.handle_hblank_end(dma_notifier),
            GpuEvent::VBlankHDraw => self.handle_vblank_hdraw_end(),
            GpuEvent::VBlankHBlank => self.handle_vblank_hblank_end(),
        };
        (EventType::Gpu(event), when)
    }
}

#[inline(always)]
fn vram_offset(addr: Addr) -> Addr {
    let mut ofs = addr & ((VIDEO_RAM_SIZE as u32) - 1);
    if ofs >= 0x18000 {
        ofs -= 0x8000;
    }
    ofs
}

impl BusIO for Gpu {
    #[inline(always)]
    fn read_8(&mut self, addr: Addr) -> u8 {
        let page = (addr >> 24) as usize;
        match page {
            PAGE_PALRAM => self.palette_ram.read_8(addr & 0x3ff),
            PAGE_VRAM => self.vram.read_8(vram_offset(addr)),
            PAGE_OAM => self.oam.read_8(addr & 0x3ff),
            _ => unreachable!(),
        }
    }

    #[inline(always)]
    fn read_16(&mut self, addr: Addr) -> u16 {
        let page = (addr >> 24) as usize;
        match page {
            PAGE_PALRAM => self.palette_ram.read_16(addr & 0x3fe),
            PAGE_VRAM => self.vram.read_16(vram_offset(addr) & !1),
            PAGE_OAM => self.oam.read_16(addr & 0x3fe),
            _ => unreachable!(),
        }
    }

    #[inline(always)]
    fn read_32(&mut self, addr: Addr) -> u32 {
        let page = (addr >> 24) as usize;
        match page {
            PAGE_PALRAM => self.palette_ram.read_32(addr & 0x3fc),
            PAGE_VRAM => self.vram.read_32(vram_offset(addr) & !3),
            PAGE_OAM => self.oam.read_32(addr & 0x3fc),
            _ => unreachable!(),
        }
    }

    #[inline(always)]
    fn write_16(&mut self, addr: Addr, value: u16) {
        let page = (addr >> 24) as usize;
        match page {
            PAGE_PALRAM => self.palette_ram.write_16(addr & 0x3fe, value),
            PAGE_VRAM => self.vram.write_16(vram_offset(addr) & !1, value),
            PAGE_OAM => self.oam.write_16(addr & 0x3fe, value),
            _ => unreachable!(),
        }
    }

    #[inline(always)]
    fn write_32(&mut self, addr: Addr, value: u32) {
        let page = (addr >> 24) as usize;
        match page {
            PAGE_PALRAM => self.palette_ram.write_32(addr & 0x3fc, value),
            PAGE_VRAM => self.vram.write_32(vram_offset(addr) & !3, value),
            PAGE_OAM => self.oam.write_32(addr & 0x3fc, value),
            _ => unreachable!(),
        }
    }

    #[inline(always)]
    fn write_8(&mut self, addr: Addr, value: u8) {
        fn expand_value(value: u8) -> u16 {
            (value as u16) * 0x101
        }

        let page = (addr >> 24) as usize;
        match page {
            PAGE_PALRAM => self.palette_ram.write_16(addr & 0x3fe, expand_value(value)),
            PAGE_VRAM => {
                let ofs = vram_offset(addr);
                if ofs < self.vram_obj_tiles_start {
                    self.vram.write_16(ofs & !1, expand_value(value));
                }
            }
            PAGE_OAM => { /* OAM can't be written with 8bit store */ }
            _ => unreachable!(),
        };
    }
}

impl DebugRead for Gpu {
    fn debug_read_8(&mut self, addr: Addr) -> u8 {
        let page = (addr >> 24) as usize;
        match page {
            PAGE_PALRAM => self.palette_ram.read_8(addr & 0x3ff),
            PAGE_VRAM => self.vram.read_8(vram_offset(addr)),
            PAGE_OAM => self.oam.read_8(addr & 0x3ff),
            _ => unreachable!(),
        }
    }
}

#[cfg(feature = "debugger")]
impl fmt::Display for Gpu {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        use ansi_term::Style;
        writeln!(f, "{}", Style::new().bold().paint("GPU Status:"))?;
        writeln!(f, "\tVCOUNT: {}", self.vcount)?;
        writeln!(f, "\tDISPCNT: {:?}", self.dispcnt)?;
        writeln!(f, "\tDISPSTAT: {:?}", self.dispstat)?;
        writeln!(f, "\tWIN0: {:?}", self.win0)?;
        writeln!(f, "\tWIN1: {:?}", self.win1)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    struct NopDmaNotifer;
    impl DmaNotifer for NopDmaNotifer {
        fn notify(&mut self, _timing: u16) {}
    }

    #[test]
    fn test_gpu_state_machine() {
        let mut sched = Scheduler::new();
        let mut gpu = Gpu::new(&mut sched, Rc::new(Cell::new(Default::default())));
        let mut dma_notifier = NopDmaNotifer;

        gpu.dispstat.vcount_setting = 0;
        gpu.dispstat.vcount_irq_enable = true;

        macro_rules! update {
            ($cycles:expr) => {
                sched.update($cycles);
                let (event, event_time) = sched.pop_pending_event().unwrap();
                assert_eq!(event_time, sched.timestamp());
                let next_event = match event {
                    EventType::Gpu(event) => gpu.on_event(event, &mut dma_notifier),
                    _ => panic!("Found unexpected event in queue!"),
                };
                sched.schedule(next_event);
            };
        }

        for line in 0..160 {
            println!("line = {}", line);
            assert_eq!(gpu.vcount, line);
            assert_eq!(sched.peek_next(), Some(EventType::Gpu(GpuEvent::HDraw)));
            assert!(!gpu.dispstat.hblank_flag);
            assert!(!gpu.dispstat.vblank_flag);

            update!(CYCLES_HDRAW);

            println!("{:?}", sched.num_pending_events());
            assert_eq!(sched.peek_next(), Some(EventType::Gpu(GpuEvent::HBlank)));
            assert!(gpu.dispstat.hblank_flag);
            assert!(!gpu.dispstat.vblank_flag);

            update!(CYCLES_HBLANK);

            assert!(!gpu.interrupt_flags.get().LCD_VCounterMatch());
        }

        for line in 0..68 {
            let vcount = 160 + line;
            println!("line = {}", vcount);
            let expected_vblank = vcount < 227;
            assert!(!gpu.dispstat.hblank_flag);
            assert_eq!(gpu.dispstat.vblank_flag, expected_vblank);
            assert_eq!(
                sched.peek_next(),
                Some(EventType::Gpu(GpuEvent::VBlankHDraw))
            );

            update!(CYCLES_HDRAW);

            assert!(gpu.dispstat.hblank_flag);
            assert_eq!(gpu.dispstat.vblank_flag, expected_vblank);
            assert_eq!(
                sched.peek_next(),
                Some(EventType::Gpu(GpuEvent::VBlankHBlank))
            );
            assert!(!gpu.interrupt_flags.get().LCD_VCounterMatch());

            update!(CYCLES_HBLANK);
        }

        assert_eq!(sched.timestamp(), CYCLES_FULL_REFRESH);

        assert!(gpu.interrupt_flags.get().LCD_VCounterMatch());
        assert_eq!(gpu.cycles_left_for_current_state, CYCLES_HDRAW);
        assert_eq!(sched.peek_next(), Some(EventType::Gpu(GpuEvent::HDraw)));
        assert_eq!(gpu.vcount, 0);
        assert!(gpu.dispstat.vcount_flag);
        assert!(!gpu.dispstat.hblank_flag);
    }

    #[test]
    fn test_gpu_vblank_latched_front_buffer_prevents_mid_vdraw_tearing() {
        let mut sched = Scheduler::new();
        let mut gpu = Gpu::new(&mut sched, Rc::new(Cell::new(Default::default())));
        let mut dma_notifier = NopDmaNotifer;

        // Mode 0, force_blank=false -> every scanline renders backdrop palette[0]
        gpu.write_dispcnt(0x0000);

        let step_scanline = |sched: &mut Scheduler, gpu: &mut Gpu, dma: &mut NopDmaNotifer| {
            sched.update(CYCLES_HDRAW);
            let (ev, _) = sched.pop_pending_event().unwrap();
            if let EventType::Gpu(g) = ev {
                let next = gpu.on_event(g, dma);
                sched.schedule(next);
            }
            sched.update(CYCLES_HBLANK);
            let (ev, _) = sched.pop_pending_event().unwrap();
            if let EventType::Gpu(g) = ev {
                let next = gpu.on_event(g, dma);
                sched.schedule(next);
            }
        };

        // Frame 1: backdrop = red (RGB555 0x001F -> RGB24 0x00F8_0000)
        gpu.write_16(0x0500_0000, 0x001F);
        // Render line 0 explicitly on initial frame and run all 228 scanlines
        gpu.render_scanline();
        for _ in 0..(DISPLAY_HEIGHT + VBLANK_LINES) {
            step_scanline(&mut sched, &mut gpu, &mut dma_notifier);
        }
        let red = Rgb15(0x001F).to_rgb24();
        let green = Rgb15(0x03E0).to_rgb24();
        assert_eq!(gpu.vcount, 0);
        assert!(
            gpu.get_frame_buffer().iter().all(|&px| px == red),
            "front buffer should hold complete red frame after VBlank"
        );

        // Frame 2: switch backdrop to green, then advance halfway through VDraw (80 scanlines)
        gpu.write_16(0x0500_0000, 0x03E0);
        // Line 0 was already rendered at VBlankHBlank wrap with red; overwrite lines 1..=80 with green
        for _ in 0..80 {
            step_scanline(&mut sched, &mut gpu, &mut dma_notifier);
        }
        assert_eq!(gpu.vcount, 80);
        // Working back buffer is now mid-frame (top green, bottom red),
        // but get_frame_buffer() MUST still return the tear-free red front buffer!
        assert_eq!(gpu.frame_buffer[40 * DISPLAY_WIDTH], green);
        assert_eq!(gpu.frame_buffer[120 * DISPLAY_WIDTH], red);
        assert!(
            gpu.get_frame_buffer().iter().all(|&px| px == red),
            "get_frame_buffer() must remain latched to previous complete frame mid-VDraw"
        );

        // Finish remaining VDraw scanlines (80..160) -> VBlank start latches the completed frame
        for _ in 80..DISPLAY_HEIGHT {
            step_scanline(&mut sched, &mut gpu, &mut dma_notifier);
        }
        assert_eq!(gpu.vcount, DISPLAY_HEIGHT);
        assert!(gpu.dispstat.vblank_flag);
        // Lines 1..160 are green (line 0 was rendered before palette write on wrap), matching working buffer atomically
        assert_eq!(gpu.get_frame_buffer(), &*gpu.frame_buffer);
        assert_eq!(gpu.get_frame_buffer()[120 * DISPLAY_WIDTH], green);
    }
}
