use serde::{Deserialize, Serialize};

use super::dma::DmaController;
use super::iodev::consts::*;
use super::sched::*;

mod fifo;
use fifo::SoundFifo;
pub mod interface;
pub use interface::{AudioInterface, DynAudioInterface, StereoSample};

mod dsp;
use dsp::{CosineResampler, DcBlocker, Resampler};

mod psg;
use psg::Psg;

const DMA_TIMERS: [usize; 2] = [0, 1];
const SAMPLE_GAIN: i32 = (i16::MAX / 512) as i32; // 63

#[derive(Serialize, Deserialize, Clone, Debug)]
struct DmaSoundChannel {
    value: i8,
    volume_shift: i16,
    enable_right: bool,
    enable_left: bool,
    timer_select: usize,
    fifo: SoundFifo,
}

impl DmaSoundChannel {
    fn is_stereo_channel_enabled(&self, channel: usize) -> bool {
        match channel {
            0 => self.enable_left,
            1 => self.enable_right,
            _ => unreachable!(),
        }
    }
}

impl Default for DmaSoundChannel {
    fn default() -> DmaSoundChannel {
        DmaSoundChannel {
            volume_shift: 0,
            value: 0,
            enable_right: false,
            enable_left: false,
            timer_select: 0,
            fifo: SoundFifo::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SoundController {
    /// Master Sound Enable (`SOUNDCNT_X` bit 7).
    mse: bool,

    /// `SOUNDCNT_L` bits 4-6 (Left PSG master volume, 0..=7).
    left_volume: u8,
    /// `SOUNDCNT_L` bits 12-15 (Left PSG channel 1-4 enable flags).
    left_enables: [bool; 4],

    /// `SOUNDCNT_L` bits 0-2 (Right PSG master volume, 0..=7).
    right_volume: u8,
    /// `SOUNDCNT_L` bits 8-11 (Right PSG channel 1-4 enable flags).
    right_enables: [bool; 4],

    /// `SOUNDCNT_H` bits 0-1 (PSG output ratio: 0=25%, 1=50%, 2=100%, 3=prohibited/25%).
    psg_volume_ratio: u8,

    psg: Psg,

    sound_bias: u16,

    sample_rate: f32,
    cycles_per_sample: usize,
    /// Exact cycle duration of the currently scheduled `ApuEvent::Sample` event.
    scheduled_sample_cycles: usize,

    dma_sound: [DmaSoundChannel; 2],

    resampler: CosineResampler,
    dc_blocker: DcBlocker,
    output_buffer: Vec<StereoSample<f32>>,
}

impl SoundController {
    pub fn new(sched: &mut Scheduler, audio_device_sample_rate: f32) -> SoundController {
        let resampler = CosineResampler::new(32768_f32, audio_device_sample_rate);
        let dc_blocker = DcBlocker::new(audio_device_sample_rate);
        let cycles_per_sample = 512;
        sched.schedule((EventType::Apu(ApuEvent::Sample), cycles_per_sample as u64));
        SoundController {
            mse: false,
            left_volume: 0,
            left_enables: [false; 4],
            right_volume: 0,
            right_enables: [false; 4],
            psg_volume_ratio: 0,
            psg: Psg::default(),
            sound_bias: 0x0200,
            sample_rate: 32_768f32,
            cycles_per_sample,
            scheduled_sample_cycles: cycles_per_sample,
            dma_sound: [Default::default(), Default::default()],
            resampler,
            dc_blocker,
            output_buffer: Vec::with_capacity(1024),
        }
    }

    /// Read a single byte from sound I/O space (`0x0400_0060..=0x0400_00A7`).
    /// Write-only and unused bits read back as `0` per GBATEK.
    pub fn read_8(&self, io_addr: u32) -> u8 {
        match io_addr {
            0x0400_0060..=0x0400_007F => self.psg.read_reg_8(io_addr - SOUND_BASE),

            // SOUNDCNT_L low byte (NR50): bits 0-2 = Right vol, bits 4-6 = Left vol
            0x0400_0080 => (self.right_volume & 0x07) | ((self.left_volume & 0x07) << 4),

            // SOUNDCNT_L high byte (NR51): bits 0-3 = Right Ch1-4, bits 4-7 = Left Ch1-4
            0x0400_0081 => {
                (self.right_enables[0] as u8)
                    | ((self.right_enables[1] as u8) << 1)
                    | ((self.right_enables[2] as u8) << 2)
                    | ((self.right_enables[3] as u8) << 3)
                    | ((self.left_enables[0] as u8) << 4)
                    | ((self.left_enables[1] as u8) << 5)
                    | ((self.left_enables[2] as u8) << 6)
                    | ((self.left_enables[3] as u8) << 7)
            }

            // SOUNDCNT_H low byte: bits 0-1 = PSG ratio, bit 2 = DMA A vol, bit 3 = DMA B vol
            0x0400_0082 => {
                (self.psg_volume_ratio & 0x03)
                    | (((self.dma_sound[0].volume_shift != 0) as u8) << 2)
                    | (((self.dma_sound[1].volume_shift != 0) as u8) << 3)
            }

            // SOUNDCNT_H high byte: DMA A/B L/R enables and timer selects (FIFO reset bits read 0)
            0x0400_0083 => {
                (self.dma_sound[0].enable_right as u8)
                    | ((self.dma_sound[0].enable_left as u8) << 1)
                    | (((self.dma_sound[0].timer_select != 0) as u8) << 2)
                    | ((self.dma_sound[1].enable_right as u8) << 4)
                    | ((self.dma_sound[1].enable_left as u8) << 5)
                    | (((self.dma_sound[1].timer_select != 0) as u8) << 6)
            }

            // SOUNDCNT_X low byte (NR52): bits 0-3 = PSG Ch1-4 active status, bit 7 = MSE
            0x0400_0084 => {
                if self.mse {
                    0x80 | self.psg.status_bits()
                } else {
                    0
                }
            }

            // SOUNDBIAS (16-bit register, mask 0xC3FE)
            0x0400_0088 => (self.sound_bias & 0x00FE) as u8,
            0x0400_0089 => ((self.sound_bias >> 8) & 0x00C3) as u8,

            // Channel 3 Wave RAM (inactive bank)
            0x0400_0090..=0x0400_009F => self.psg.read_wave_ram((io_addr - REG_WAVE_RAM) as usize),

            _ => 0,
        }
    }

    /// Read a 16-bit halfword from sound I/O space.
    pub fn handle_read(&self, io_addr: u32) -> u16 {
        let aligned = io_addr & !1;
        let lo = self.read_8(aligned) as u16;
        let hi = self.read_8(aligned + 1) as u16;
        lo | (hi << 8)
    }

    /// Write a single byte to sound I/O space (`0x0400_0060..=0x0400_00A7`).
    /// Direct byte handling avoids read-modify-write corruption on write-only PSG fields.
    pub fn write_8(&mut self, io_addr: u32, value: u8) {
        match io_addr {
            // PSG registers and SOUNDCNT_L are ignored while Master Sound Enable is off.
            0x0400_0060..=0x0400_007F => {
                if self.mse {
                    self.psg.write_reg_8(io_addr - SOUND_BASE, value);
                }
            }

            0x0400_0080 => {
                if self.mse {
                    self.right_volume = value & 0x07;
                    self.left_volume = (value >> 4) & 0x07;
                }
            }

            0x0400_0081 => {
                if self.mse {
                    self.right_enables[0] = (value & 0x01) != 0;
                    self.right_enables[1] = (value & 0x02) != 0;
                    self.right_enables[2] = (value & 0x04) != 0;
                    self.right_enables[3] = (value & 0x08) != 0;
                    self.left_enables[0] = (value & 0x10) != 0;
                    self.left_enables[1] = (value & 0x20) != 0;
                    self.left_enables[2] = (value & 0x40) != 0;
                    self.left_enables[3] = (value & 0x80) != 0;
                }
            }

            // SOUNDCNT_H remains writable even when MSE is off (per GBATEK).
            0x0400_0082 => {
                self.psg_volume_ratio = value & 0x03;
                self.dma_sound[0].volume_shift = ((value >> 2) & 1) as i16;
                self.dma_sound[1].volume_shift = ((value >> 3) & 1) as i16;
            }

            0x0400_0083 => {
                self.dma_sound[0].enable_right = (value & 0x01) != 0;
                self.dma_sound[0].enable_left = (value & 0x02) != 0;
                self.dma_sound[0].timer_select = DMA_TIMERS[((value >> 2) & 1) as usize];
                if (value & 0x08) != 0 {
                    self.dma_sound[0].fifo.reset();
                }

                self.dma_sound[1].enable_right = (value & 0x10) != 0;
                self.dma_sound[1].enable_left = (value & 0x20) != 0;
                self.dma_sound[1].timer_select = DMA_TIMERS[((value >> 6) & 1) as usize];
                if (value & 0x80) != 0 {
                    self.dma_sound[1].fifo.reset();
                }
            }

            // SOUNDCNT_X (NR52): bit 7 toggles Master Sound Enable.
            0x0400_0084 => {
                if (value & 0x80) != 0 {
                    if !self.mse {
                        info!("MSE enabled!");
                        self.mse = true;
                        self.psg.power_on();
                    }
                } else if self.mse {
                    info!("MSE disabled!");
                    self.mse = false;
                    self.left_volume = 0;
                    self.right_volume = 0;
                    self.left_enables = [false; 4];
                    self.right_enables = [false; 4];
                    self.psg.power_off();
                }
            }

            // SOUNDBIAS remains writable even when MSE is off (per GBATEK).
            0x0400_0088 => {
                self.sound_bias = (self.sound_bias & 0xFF00) | (value as u16 & 0x00FE);
            }

            0x0400_0089 => {
                self.sound_bias = (self.sound_bias & 0x00FF) | ((value as u16 & 0x00C3) << 8);
                self.update_soundbias_timing();
            }

            // Wave RAM remains writable even when MSE is off (per GBATEK).
            0x0400_0090..=0x0400_009F => {
                self.psg
                    .write_wave_ram((io_addr - REG_WAVE_RAM) as usize, value);
            }

            // Direct Sound FIFOs A & B
            0x0400_00A0..=0x0400_00A3 => self.dma_sound[0].fifo.write(value as i8),
            0x0400_00A4..=0x0400_00A7 => self.dma_sound[1].fifo.write(value as i8),

            _ => {}
        }
    }

    /// Write a 16-bit halfword to sound I/O space.
    /// Writes low byte first, then high byte, so frequency low (`NRx3`) is latched
    /// before trigger (`NRx4` bit 7) fires.
    pub fn handle_write(&mut self, io_addr: u32, value: u16) {
        let aligned = io_addr & !1;
        self.write_8(aligned, (value & 0xFF) as u8);
        self.write_8(aligned + 1, (value >> 8) as u8);
    }

    fn update_soundbias_timing(&mut self) {
        let resolution = ((self.sound_bias >> 14) & 0x03) as usize;
        self.sample_rate = (32768 << resolution) as f32;
        if self.sample_rate != self.resampler.in_freq {
            self.resampler.in_freq = self.sample_rate;
        }
        self.cycles_per_sample = 512 >> resolution;
        info!("bias - setting sample frequency to {}hz", self.sample_rate);
    }

    pub fn write_fifo(&mut self, id: usize, val: i8) {
        assert!(id == 0 || id == 1);
        self.dma_sound[id].fifo.write(val);
    }

    pub fn handle_timer_overflow(
        &mut self,
        dmac: &mut DmaController,
        timer_id: usize,
        _num_overflows: usize,
    ) {
        if !self.mse {
            return;
        }

        static FIFO_INDEX_TO_REG: [u32; 2] = [REG_FIFO_A, REG_FIFO_B];
        for (fifo, reg) in FIFO_INDEX_TO_REG.iter().enumerate() {
            let dma = &mut self.dma_sound[fifo];

            if timer_id == dma.timer_select {
                dma.value = dma.fifo.read();
                if dma.fifo.count() <= 16 {
                    dmac.notify_sound_fifo(*reg);
                }
            }
        }
    }

    /// Advance PSG by `elapsed` cycles and compute the raw GBA stereo mixer output
    /// after `SOUNDBIAS` 10-bit clamping and re-centering around `bias` (prior to resampling/HPF).
    #[inline]
    fn mix_stereo_sample(&mut self, elapsed: usize) -> StereoSample<f32> {
        let mut sample = [0f32, 0f32];

        if self.mse {
            let psg_acc = self.psg.step_accumulate(elapsed as u32);
            let bias = (self.sound_bias & 0x03FE) as i32;
            let elapsed_i32 = elapsed as i32;

            for (channel, out_sample) in sample.iter_mut().enumerate() {
                let mut dma_sample: i32 = 0;
                for dma in &self.dma_sound {
                    if dma.is_stereo_channel_enabled(channel) {
                        let value = dma.value as i32;
                        dma_sample += value * (2 << dma.volume_shift);
                    }
                }

                let (enables, master_vol) = if channel == 0 {
                    (self.left_enables, self.left_volume)
                } else {
                    (self.right_enables, self.right_volume)
                };

                let mut psg_acc_sum: i32 = 0;
                for i in 0..4 {
                    if enables[i] {
                        psg_acc_sum += psg_acc[i];
                    }
                }

                // Scale by PSG master volume (1..=8), average over `elapsed` cycles,
                // then apply SOUNDCNT_H PSG output ratio (0=>25%, 1=>50%, 2=>100%, 3=>25%).
                let psg_master = (psg_acc_sum * (master_vol as i32 + 1)) / elapsed_i32;
                let psg_scaled = match self.psg_volume_ratio & 0x03 {
                    1 => psg_master / 2,
                    2 => psg_master,
                    _ => psg_master / 4,
                };

                let combined = dma_sample + psg_scaled;
                let biased = (combined + bias).clamp(0, 0x3FF);
                *out_sample = (biased - bias) as f32;
            }
        }

        sample
    }

    #[inline]
    fn on_sample(&mut self, audio_device: &mut DynAudioInterface) -> FutureEvent {
        let elapsed = self.scheduled_sample_cycles;
        self.scheduled_sample_cycles = self.cycles_per_sample;

        let sample = self.mix_stereo_sample(elapsed);

        self.resampler.feed(&sample, &mut self.output_buffer);

        let dc_blocker = &mut self.dc_blocker;
        self.output_buffer.drain(..).for_each(|raw| {
            let [left, right] = dc_blocker.process(raw);
            audio_device.push_sample(&[
                ((left.round() as i32) * SAMPLE_GAIN).clamp(i16::MIN as i32, i16::MAX as i32)
                    as i16,
                ((right.round() as i32) * SAMPLE_GAIN).clamp(i16::MIN as i32, i16::MAX as i32)
                    as i16,
            ]);
        });
        (
            EventType::Apu(ApuEvent::Sample),
            self.cycles_per_sample as u64,
        )
    }

    pub fn on_event(
        &mut self,
        event: ApuEvent,
        audio_device: &mut DynAudioInterface,
    ) -> FutureEvent {
        match event {
            ApuEvent::Sample => self.on_sample(audio_device),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::rc::Rc;

    use super::*;
    use crate::dma::DmaController;
    use crate::gpu::Gpu;
    use crate::interrupt::{InterruptController, IrqBitmask};
    use crate::iodev::IoDevices;
    use crate::timer::Timers;

    type CapturedSamples = Rc<RefCell<Vec<StereoSample<i16>>>>;

    struct CapturingAudio {
        samples: CapturedSamples,
    }

    impl CapturingAudio {
        fn create() -> (Box<dyn AudioInterface>, CapturedSamples) {
            let samples = Rc::new(RefCell::new(Vec::with_capacity(4096)));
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
            32768
        }

        fn push_sample(&mut self, sample: &StereoSample<i16>) {
            self.samples.borrow_mut().push(*sample);
        }
    }

    fn run_sound_controller(
        setup: impl FnOnce(&mut SoundController),
        num_samples: usize,
    ) -> Vec<StereoSample<i16>> {
        let mut sched = Scheduler::new();
        let mut sc = SoundController::new(&mut sched, 32768.0);
        sc.handle_write(REG_SOUNDCNT_X, 0x0080);
        setup(&mut sc);

        let (mut audio, captured) = CapturingAudio::create();
        for _ in 0..num_samples {
            sc.on_event(ApuEvent::Sample, &mut audio);
        }
        captured.borrow().clone()
    }

    fn make_io_devices() -> (IoDevices, Scheduler) {
        let irq = Rc::new(std::cell::Cell::new(IrqBitmask(0)));
        let mut sched = Scheduler::new();
        let intc = InterruptController::new(irq.clone());
        let gpu = Box::new(Gpu::new(&mut sched, irq.clone()));
        let dmac = DmaController::new(irq.clone());
        let timers = Timers::new(irq);
        let sound = Box::new(SoundController::new(&mut sched, 32768.0));
        (IoDevices::new(intc, gpu, dmac, timers, sound), sched)
    }

    #[test]
    fn gbatek_register_read_masks_16bit_and_unused_holes() {
        let mut sched = Scheduler::new();
        let mut sc = SoundController::new(&mut sched, 32768.0);
        sc.handle_write(REG_SOUNDCNT_X, 0x0080);

        // Write 0xFFFF (clearing trigger bit 15 on CNT_X/H control regs so channels stay clean)
        // and verify every single GBATEK 16-bit read mask!
        let cases: &[(u32, u16, u16)] = &[
            (REG_SOUND1CNT_L, 0xFFFF, 0x007F),
            (REG_SOUND1CNT_H, 0xFFFF, 0xFFC0),
            (REG_SOUND1CNT_X, 0x7FFF, 0x4000),
            (REG_SOUND2CNT_L, 0xFFFF, 0xFFC0),
            (REG_SOUND2CNT_H, 0x7FFF, 0x4000),
            (REG_SOUND3CNT_L, 0xFFFF, 0x00E0),
            (REG_SOUND3CNT_H, 0xFFFF, 0xE000),
            (REG_SOUND3CNT_X, 0x7FFF, 0x4000),
            (REG_SOUND4CNT_L, 0xFFFF, 0xFF00),
            (REG_SOUND4CNT_H, 0x7FFF, 0x40FF),
            (REG_SOUNDCNT_L, 0xFFFF, 0xFF77),
            (REG_SOUNDCNT_H, 0xFFFF, 0x770F),
            (REG_SOUNDBIAS, 0xFFFF, 0xC3FE),
        ];

        for &(addr, write_val, expected_mask) in cases {
            sc.handle_write(addr, write_val);
            assert_eq!(
                sc.handle_read(addr),
                expected_mask,
                "read mask mismatch at {:#010x}",
                addr
            );
        }

        // SOUNDCNT_X: bits 4-6 and 8-15 must read 0; bit 7 is 1; bits 0-3 read-only.
        sc.handle_write(REG_SOUNDCNT_X, 0xFFFF);
        assert_eq!(sc.handle_read(REG_SOUNDCNT_X), 0x0080);

        // Unused sound address holes must read 0.
        for hole in [
            0x0400_0066u32,
            0x0400_006A,
            0x0400_006E,
            0x0400_0076,
            0x0400_007A,
            0x0400_007E,
            0x0400_0086,
            0x0400_008A,
            0x0400_008C,
            0x0400_008E,
        ] {
            sc.handle_write(hole, 0xFFFF);
            assert_eq!(sc.handle_read(hole), 0, "hole {:#010x} must read 0", hole);
        }
    }

    #[test]
    fn bus_8bit_and_32bit_writes_preserve_write_only_fields_and_masks() {
        let (mut io, mut sched) = make_io_devices();
        // Enable MSE via 8-bit write to SOUNDCNT_X (0x84).
        io.write_8(0x84, 0x80, &mut sched);
        assert_eq!(io.read_8(0x84, &sched), 0x80);

        // Write Ch1 length=62 (counter=2) + duty=50% via low byte (0x62 = NR11),
        // then write envelope via high byte (0x63 = NR12).
        // Writing NR12 must NOT overwrite NR11's length counter!
        io.write_8(0x62, 0x80 | 62, &mut sched);
        io.write_8(0x63, 0xF0, &mut sched);
        assert_eq!(io.read_8(0x62, &sched), 0x80, "NR11 length bits must read 0");
        assert_eq!(io.read_8(0x63, &sched), 0xF0);
        assert_eq!(io.read_16(0x62, &sched), 0xF080);

        // Write Ch1 freq low byte (0x64 = NR13) then freq high + len_en + trigger (0x65 = NR14).
        // Low byte of frequency (0x55) must survive the separate high byte write!
        io.write_8(0x64, 0x55, &mut sched);
        io.write_8(0x65, 0xC3, &mut sched); // freq hi=3 => full freq=0x355, length_en=1, trigger=1
        assert_eq!(
            io.read_16(0x64, &sched),
            0x4000,
            "SOUND1CNT_X must only expose bit 14"
        );
        assert_eq!(io.read_8(0x84, &sched) & 0x01, 0x01, "Ch1 must be active");

        // Verify counter was still 2 (not reset to 64 by NR12 write): 2 length clocks disable Ch1.
        // 1 length clock every 2 frame sequencer steps = 65536 cycles = 128 samples @ 512 cycles.
        let (mut audio, _) = CapturingAudio::create();
        for _ in 0..64 {
            io.sound.on_event(ApuEvent::Sample, &mut audio);
        }
        assert_eq!(
            io.read_8(0x84, &sched) & 0x01,
            0x01,
            "after 1 length clock, counter=1, still on"
        );
        for _ in 0..128 {
            io.sound.on_event(ApuEvent::Sample, &mut audio);
        }
        assert_eq!(
            io.read_8(0x84, &sched) & 0x01,
            0x00,
            "after 2 length clocks, counter=0, ch1 off"
        );

        // 32-bit write and read on Wave RAM (0x90..0x9F).
        io.write_8(0x70, 0x40, &mut sched); // bank_select=1 => CPU writes Bank 0
        io.write_32(0x90, 0x1234_5678, &mut sched);
        assert_eq!(io.read_32(0x90, &sched), 0x1234_5678);
        io.write_8(0x70, 0x00, &mut sched); // bank_select=0 => CPU now sees Bank 1 (0)
        assert_eq!(io.read_32(0x90, &sched), 0x0000_0000);
    }

    #[test]
    fn soundcnt_x_master_enable_power_off_clears_psg_and_silences_output() {
        let mut sched = Scheduler::new();
        let mut sc = SoundController::new(&mut sched, 32768.0);

        // MSE starts off: writes to 0x4000060..=0x4000081 must be ignored.
        sc.handle_write(REG_SOUNDCNT_L, 0xFF77);
        sc.handle_write(REG_SOUND1CNT_L, 0x0077);
        sc.handle_write(REG_SOUND1CNT_H, 0xF080);
        sc.handle_write(REG_SOUND1CNT_X, 0x8400);
        assert_eq!(sc.handle_read(REG_SOUNDCNT_L), 0x0000);
        assert_eq!(sc.handle_read(REG_SOUND1CNT_L), 0x0000);
        assert_eq!(sc.handle_read(REG_SOUND1CNT_H), 0x0000);
        assert_eq!(sc.handle_read(REG_SOUNDCNT_X), 0x0000);

        // SOUNDCNT_H, SOUNDBIAS, and WAVE_RAM remain writable while MSE is off!
        sc.handle_write(REG_SOUNDCNT_H, 0x0302);
        sc.handle_write(REG_SOUNDBIAS, 0x4200);
        sc.handle_write(REG_WAVE_RAM, 0xBEEF);
        assert_eq!(sc.handle_read(REG_SOUNDCNT_H), 0x0302);
        assert_eq!(sc.handle_read(REG_SOUNDBIAS), 0x4200);
        assert_eq!(sc.handle_read(REG_WAVE_RAM), 0xBEEF);

        // Output while MSE is off must be completely silent.
        let (mut audio, captured) = CapturingAudio::create();
        for _ in 0..64 {
            sc.on_event(ApuEvent::Sample, &mut audio);
        }
        assert!(captured.borrow().iter().all(|s| *s == [0, 0]));

        // Enable MSE, configure and trigger Ch1, then turn MSE back off.
        sc.handle_write(REG_SOUNDCNT_X, 0x0080);
        sc.handle_write(REG_SOUNDCNT_L, 0xFF77);
        sc.handle_write(REG_SOUND1CNT_L, 0x0032);
        sc.handle_write(REG_SOUND1CNT_H, 0xF080);
        sc.handle_write(REG_SOUND1CNT_X, 0x8400);
        assert_eq!(sc.handle_read(REG_SOUNDCNT_X), 0x0081);

        // Power off: clears 0x4000060..=0x4000081 and status bits, preserves SOUNDCNT_H/SOUNDBIAS/WAVE_RAM.
        sc.handle_write(REG_SOUNDCNT_X, 0x0000);
        assert_eq!(sc.handle_read(REG_SOUNDCNT_X), 0x0000);
        assert_eq!(sc.handle_read(REG_SOUNDCNT_L), 0x0000);
        assert_eq!(sc.handle_read(REG_SOUND1CNT_L), 0x0000);
        assert_eq!(sc.handle_read(REG_SOUND1CNT_H), 0x0000);
        assert_eq!(sc.handle_read(REG_SOUNDCNT_H), 0x0302);
        assert_eq!(sc.handle_read(REG_SOUNDBIAS), 0x4200);
        assert_eq!(sc.handle_read(REG_WAVE_RAM), 0xBEEF);
    }

    #[test]
    fn soundcnt_l_stereo_routing_and_master_volume_left_right_not_swapped() {
        // GBATEK SOUNDCNT_L:
        // Bits 0-2 = RIGHT master vol, Bits 4-6 = LEFT master vol
        // Bits 8-11 = RIGHT Ch1-4 enables, Bits 12-15 = LEFT Ch1-4 enables

        // Route Ch1 to RIGHT ONLY (bit 8 = 0x0100), right_vol=7 (0x0007), left_vol=0.
        let right_only = run_sound_controller(
            |sc| {
                sc.handle_write(REG_SOUNDCNT_L, 0x0107);
                sc.handle_write(REG_SOUNDCNT_H, 0x0002); // PSG 100%
                sc.handle_write(REG_SOUND1CNT_H, 0xF080);
                sc.handle_write(REG_SOUND1CNT_X, 0x8400);
            },
            128,
        );
        assert!(right_only.iter().all(|s| s[0] == 0), "LEFT must be silent");
        assert!(
            right_only.iter().any(|s| s[1] > 0),
            "RIGHT must have positive peaks"
        );
        assert!(
            right_only.iter().any(|s| s[1] < 0),
            "RIGHT must have negative peaks"
        );

        // Route Ch1 to LEFT ONLY (bit 12 = 0x1000), left_vol=7 (0x0070), right_vol=0.
        let left_only = run_sound_controller(
            |sc| {
                sc.handle_write(REG_SOUNDCNT_L, 0x1070);
                sc.handle_write(REG_SOUNDCNT_H, 0x0002);
                sc.handle_write(REG_SOUND1CNT_H, 0xF080);
                sc.handle_write(REG_SOUND1CNT_X, 0x8400);
            },
            128,
        );
        assert!(
            left_only.iter().any(|s| s[0] > 0),
            "LEFT must have positive peaks"
        );
        assert!(
            left_only.iter().any(|s| s[0] < 0),
            "LEFT must have negative peaks"
        );
        assert!(left_only.iter().all(|s| s[1] == 0), "RIGHT must be silent");
    }

    #[test]
    fn psg_volume_ratios_and_bipolar_symmetry() {
        let peak_for_ratio = |ratio: u16| -> (i32, i32) {
            let mut sched = Scheduler::new();
            let mut sc = SoundController::new(&mut sched, 32768.0);
            sc.handle_write(REG_SOUNDCNT_X, 0x0080);
            sc.handle_write(REG_SOUNDCNT_L, 0x1177); // Ch1 L+R, master vol 7
            sc.handle_write(REG_SOUNDCNT_H, ratio);
            sc.handle_write(REG_SOUND1CNT_H, 0xF080); // vol=15, 50% duty
            sc.handle_write(REG_SOUND1CNT_X, 0x8780); // freq=1920 (step=2048 cycles)

            let mut max = i32::MIN;
            let mut min = i32::MAX;
            for _ in 0..128 {
                let s = sc.mix_stereo_sample(512)[0].round() as i32;
                max = max.max(s);
                min = min.min(s);
            }
            (max, min)
        };

        let (max_25, min_25) = peak_for_ratio(0);
        let (max_50, min_50) = peak_for_ratio(1);
        let (max_100, min_100) = peak_for_ratio(2);
        let (max_prohib, min_prohib) = peak_for_ratio(3);

        // Ch1 vol=15, master=7 (*8): 100% => +-120; 50% => +-60; 25% => +-30.
        assert_eq!((max_100, min_100), (120, -120));
        assert_eq!((max_50, min_50), (60, -60));
        assert_eq!((max_25, min_25), (30, -30));
        // Hardware treats prohibited ratio 3 as 25%.
        assert_eq!((max_prohib, min_prohib), (max_25, min_25));
    }

    #[test]
    fn dma_plus_psg_mixing_and_soundbias_clamping_never_overflows() {
        let mut sched = Scheduler::new();
        let mut sc = SoundController::new(&mut sched, 32768.0);
        sc.handle_write(REG_SOUNDCNT_X, 0x0080);
        // Enable PSG Ch1 (100%, vol 15, master 7 => +-120) + DMA A (100%, value=+100 => +400).
        sc.handle_write(REG_SOUNDCNT_L, 0x1177);
        sc.handle_write(REG_SOUNDCNT_H, 0x0306); // PSG 100%, DMA A 100% L+R
        sc.handle_write(REG_SOUND1CNT_H, 0xF080);
        sc.handle_write(REG_SOUND1CNT_X, 0x8780);
        sc.dma_sound[0].value = 100; // +400 on L & R

        // +400 + 120 = +520 -> clamped at 0x3FF - 0x200 = +511.
        // +400 - 120 = +280.
        let mut max = i32::MIN;
        let mut min = i32::MAX;
        for _ in 0..128 {
            let s = sc.mix_stereo_sample(512)[0].round() as i32;
            max = max.max(s);
            min = min.min(s);
        }
        assert_eq!(max, 511);
        assert_eq!(min, 280);

        // Extreme SOUNDBIAS = 0x0000 with max positive DMA + PSG must saturate cleanly, never panic.
        let extreme = run_sound_controller(
            |sc| {
                sc.handle_write(REG_SOUNDBIAS, 0x0000);
                sc.handle_write(REG_SOUNDCNT_L, 0x1177);
                sc.handle_write(REG_SOUNDCNT_H, 0x330E); // PSG 100%, DMA A & B 100% L+R
                sc.handle_write(REG_SOUND1CNT_H, 0xF080);
                sc.handle_write(REG_SOUND1CNT_X, 0x8780);
                sc.dma_sound[0].value = 127;
                sc.dma_sound[1].value = 127;
            },
            32,
        );
        assert!(extreme.iter().any(|s| s[0] == i16::MAX));
    }

    #[test]
    fn wave_and_noise_channels_via_registers_and_bincode_savestate() {
        let mut sched = Scheduler::new();
        let mut sc = SoundController::new(&mut sched, 32768.0);
        sc.handle_write(REG_SOUNDCNT_X, 0x0080);
        sc.handle_write(REG_SOUNDCNT_L, 0xCC77); // Ch3 + Ch4 on L+R, master=7
        sc.handle_write(REG_SOUNDCNT_H, 0x0002); // PSG 100%

        // Load sawtooth into Wave Bank 0 (select bank 1 so CPU writes Bank 0).
        sc.handle_write(REG_SOUND3CNT_L, 0x0040);
        for i in 0..8u32 {
            let lo = ((i * 2) << 4) | (i * 2 + 1);
            let hi = (((15 - i * 2) & 0xF) << 4) | ((14 - i * 2) & 0xF);
            sc.handle_write(REG_WAVE_RAM + i * 2, (lo as u16) | ((hi as u16) << 8));
        }
        // Play Bank 0, DAC on, 100% volume, freq=1800, trigger.
        sc.handle_write(REG_SOUND3CNT_L, 0x0080);
        sc.handle_write(REG_SOUND3CNT_H, 0x2000);
        sc.handle_write(REG_SOUND3CNT_X, 0x8000 | 1800);

        // Configure and trigger Noise Ch4.
        sc.handle_write(REG_SOUND4CNT_L, 0xF000);
        sc.handle_write(REG_SOUND4CNT_H, 0x8021);
        assert_eq!(sc.handle_read(REG_SOUNDCNT_X), 0x008C);

        // Verify bincode save-state round-trip preserves full PSG & SoundController state.
        let encoded = bincode::serde::encode_to_vec(&sc, crate::gba::CONFIG)
            .expect("SoundController should serialize");
        let (mut restored, _): (SoundController, usize) =
            bincode::serde::borrow_decode_from_slice(&encoded, crate::gba::CONFIG)
                .expect("SoundController should deserialize");
        assert_eq!(restored.handle_read(REG_SOUNDCNT_X), 0x008C);

        let (mut audio, captured) = CapturingAudio::create();
        for _ in 0..256 {
            restored.on_event(ApuEvent::Sample, &mut audio);
        }
        let samples = captured.borrow();
        assert!(samples.iter().any(|s| s[0] > 0));
        assert!(samples.iter().any(|s| s[0] < 0));
    }
}
