use serde::{Deserialize, Serialize};

/// GBA CPU clock frequency (16.777216 MHz).
/// Frame sequencer runs at 512 Hz => 16,777,216 / 512 = 32,768 CPU cycles per step.
pub const FRAME_SEQUENCER_PERIOD: u32 = 32_768;

/// Square wave duty cycle lookup table (8 phase steps per waveform period).
const DUTY_TABLE: [[bool; 8]; 4] = [
    [false, false, false, false, false, false, false, true], // 12.5%
    [true, false, false, false, false, false, false, true],  // 25%
    [true, false, false, false, false, true, true, true],    // 50%
    [false, true, true, true, true, true, true, false],      // 75%
];

/// Base LFSR clock divisors for Channel 4 in 16.78 MHz GBA CPU cycles.
/// GBATEK: freq = 524,288 / (r * 2^(s+1)) Hz, with r = 0.5 when dividing_ratio == 0.
/// cycles = 16,777,216 / freq = 64 * r * 2^s => [32, 64, 128, 192, 256, 320, 384, 448] << s.
const NOISE_DIVISORS: [u32; 8] = [32, 64, 128, 192, 256, 320, 384, 448];

// ─── Frame Sequencer (512 Hz) ───────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FrameSequencerClocks {
    pub length: bool,
    pub sweep: bool,
    pub envelope: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub(crate) struct FrameSequencer {
    /// Next step index (0..8) to execute on the next 512 Hz tick.
    step: u8,
    /// Remaining GBA CPU cycles until the next 512 Hz step.
    cycles_until_next: u32,
}

impl Default for FrameSequencer {
    fn default() -> Self {
        Self {
            step: 0,
            cycles_until_next: FRAME_SEQUENCER_PERIOD,
        }
    }
}

impl FrameSequencer {
    pub fn reset(&mut self) {
        self.step = 0;
        self.cycles_until_next = FRAME_SEQUENCER_PERIOD;
    }

    #[inline]
    pub fn cycles_until_next(&self) -> u32 {
        self.cycles_until_next
    }

    /// Returns true if the upcoming step will clock length counters (steps 0, 2, 4, 6).
    #[inline]
    pub fn next_step_clocks_length(&self) -> bool {
        (self.step & 1) == 0
    }

    /// Advance by `cycles` (must be `<= self.cycles_until_next`).
    /// Returns `Some(clocks)` when a 512 Hz step fires.
    #[inline]
    pub fn advance(&mut self, cycles: u32) -> Option<FrameSequencerClocks> {
        debug_assert!(cycles <= self.cycles_until_next);
        self.cycles_until_next -= cycles;
        if self.cycles_until_next == 0 {
            self.cycles_until_next = FRAME_SEQUENCER_PERIOD;
            let current = self.step;
            self.step = (self.step + 1) & 7;
            Some(FrameSequencerClocks {
                length: (current & 1) == 0,          // Steps 0, 2, 4, 6 (256 Hz)
                sweep: current == 2 || current == 6, // Steps 2, 6 (128 Hz)
                envelope: current == 7,              // Step 7 (64 Hz)
            })
        } else {
            None
        }
    }
}

// ─── Length Counter ─────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
struct LengthCounter {
    enabled: bool,
    counter: u16,
    max: u16,
}

impl LengthCounter {
    fn new(max: u16) -> Self {
        Self {
            enabled: false,
            counter: 0,
            max,
        }
    }

    fn reset(&mut self) {
        self.enabled = false;
        self.counter = 0;
    }

    fn load(&mut self, value: u8) {
        self.counter = self.max - value as u16;
    }

    /// Clock length counter at 256 Hz. Returns true if the counter expired and should disable the channel.
    fn clock(&mut self) -> bool {
        if self.enabled && self.counter > 0 {
            self.counter -= 1;
            return self.counter == 0;
        }
        false
    }

    /// Handle NRx4 length-enable and trigger bits including GBA/CGB extra length clocking.
    /// Returns true if an extra length clock expired the counter (without trigger) and should disable the channel.
    fn write_control(
        &mut self,
        new_enabled: bool,
        trigger: bool,
        next_step_clocks_length: bool,
    ) -> bool {
        let was_enabled = self.enabled;
        self.enabled = new_enabled;

        let mut should_disable = false;

        // Extra length clocking: enabling length when the next frame sequencer step
        // does not clock length performs an immediate decrement.
        if !was_enabled && new_enabled && !next_step_clocks_length && self.counter > 0 {
            self.counter -= 1;
            if self.counter == 0 && !trigger {
                should_disable = true;
            }
        }

        if trigger && self.counter == 0 {
            self.counter = self.max;
            if new_enabled && !next_step_clocks_length {
                self.counter -= 1;
            }
        }

        should_disable
    }
}

// ─── Volume Envelope (Channels 1, 2, 4) ─────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Envelope {
    initial_volume: u8,
    current_volume: u8,
    increase: bool,
    period: u8,
    timer: u8,
}

impl Envelope {
    fn reset(&mut self) {
        *self = Self::default();
    }

    /// DAC is powered when bits 3-7 of NRx2 are non-zero (i.e. initial_volume != 0 or increase).
    #[inline]
    fn dac_enabled(&self) -> bool {
        self.initial_volume != 0 || self.increase
    }

    fn write(&mut self, value: u8) {
        self.period = value & 0x07;
        self.increase = (value & 0x08) != 0;
        self.initial_volume = (value >> 4) & 0x0F;
    }

    fn read(&self) -> u8 {
        self.period | ((self.increase as u8) << 3) | (self.initial_volume << 4)
    }

    fn trigger(&mut self) {
        self.current_volume = self.initial_volume;
        self.timer = if self.period != 0 { self.period } else { 8 };
    }

    fn clock(&mut self) {
        if self.period == 0 {
            return;
        }
        if self.timer > 0 {
            self.timer -= 1;
        }
        if self.timer == 0 {
            self.timer = self.period;
            if self.increase && self.current_volume < 15 {
                self.current_volume += 1;
            } else if !self.increase && self.current_volume > 0 {
                self.current_volume -= 1;
            }
        }
    }
}

// ─── Frequency Sweep (Channel 1) ────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Sweep {
    shift: u8,
    negate: bool,
    period: u8,
    timer: u8,
    shadow_freq: u16,
    enabled: bool,
    /// Tracks whether a subtraction calculation occurred since the last trigger.
    /// Clearing `negate` afterwards immediately disables Channel 1 (hardware quirk).
    negate_used: bool,
}

impl Sweep {
    fn reset(&mut self) {
        *self = Self::default();
    }

    /// Write NR10 (SOUND1CNT_L low byte). Returns true if the negate-to-positive quirk disables Channel 1.
    fn write(&mut self, value: u8) -> bool {
        let new_negate = (value & 0x08) != 0;
        let disable = self.negate_used && !new_negate;
        self.shift = value & 0x07;
        self.negate = new_negate;
        self.period = (value >> 4) & 0x07;
        disable
    }

    fn read(&self) -> u8 {
        self.shift | ((self.negate as u8) << 3) | (self.period << 4)
    }

    fn calculate(&mut self) -> (u16, bool) {
        let delta = self.shadow_freq >> self.shift;
        let new_freq = if self.negate {
            self.negate_used = true;
            self.shadow_freq.wrapping_sub(delta)
        } else {
            self.shadow_freq + delta
        };
        (new_freq, new_freq > 2047)
    }

    /// Reload sweep state on trigger. Returns true if the immediate overflow check disables Channel 1.
    fn trigger(&mut self, freq: u16) -> bool {
        self.shadow_freq = freq;
        self.timer = if self.period != 0 { self.period } else { 8 };
        self.enabled = self.period != 0 || self.shift != 0;
        self.negate_used = false;
        if self.shift != 0 {
            let (_, overflow) = self.calculate();
            return overflow;
        }
        false
    }

    /// Clock sweep at 128 Hz. Returns `(Option<updated_frequency>, should_disable_channel)`.
    fn clock(&mut self) -> (Option<u16>, bool) {
        if self.timer > 0 {
            self.timer -= 1;
        }
        if self.timer == 0 {
            self.timer = if self.period != 0 { self.period } else { 8 };
            if self.enabled && self.period != 0 {
                let (new_freq, overflow) = self.calculate();
                if overflow {
                    return (None, true);
                }
                if self.shift != 0 {
                    self.shadow_freq = new_freq;
                    let (_, overflow2) = self.calculate();
                    return (Some(new_freq), overflow2);
                }
            }
        }
        (None, false)
    }
}

// ─── Square Channel Core (Channels 1 & 2) ───────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
struct SquareCore {
    enabled: bool,
    duty: u8,
    duty_pos: u8,
    frequency: u16,
    timer: u32,
    envelope: Envelope,
    length: LengthCounter,
}

impl Default for SquareCore {
    fn default() -> Self {
        Self {
            enabled: false,
            duty: 0,
            duty_pos: 0,
            frequency: 0,
            timer: 0,
            envelope: Envelope::default(),
            length: LengthCounter::new(64),
        }
    }
}

impl SquareCore {
    fn reset(&mut self) {
        self.enabled = false;
        self.duty = 0;
        self.duty_pos = 0;
        self.frequency = 0;
        self.timer = 0;
        self.envelope.reset();
        self.length.reset();
    }

    /// Timer period per duty step in 16.78 MHz GBA CPU cycles: 16 * (2048 - freq).
    #[inline]
    fn period(&self) -> u32 {
        (2048 - self.frequency as u32) * 16
    }

    /// Instantaneous signed bipolar DAC sample in `-15..=+15`.
    #[inline]
    fn current_sample(&self) -> i16 {
        if !self.enabled {
            return 0;
        }
        let vol = self.envelope.current_volume as i16;
        if DUTY_TABLE[self.duty as usize][self.duty_pos as usize] {
            vol
        } else {
            -vol
        }
    }

    /// Advance by `cycles` GBA CPU cycles and return the time-weighted sum of samples.
    #[inline]
    fn step_accumulate(&mut self, mut cycles: u32) -> i32 {
        if !self.enabled {
            return 0;
        }
        if self.timer > cycles {
            self.timer -= cycles;
            return self.current_sample() as i32 * cycles as i32;
        }
        let period = self.period();
        if self.timer == 0 {
            self.timer = period;
        }
        let mut acc = 0i32;
        while cycles > 0 {
            if self.timer > cycles {
                acc += self.current_sample() as i32 * cycles as i32;
                self.timer -= cycles;
                break;
            }
            let dt = self.timer;
            acc += self.current_sample() as i32 * dt as i32;
            cycles -= dt;
            self.timer = period;
            self.duty_pos = (self.duty_pos + 1) & 7;
        }
        acc
    }

    fn clock_length(&mut self) {
        if self.length.clock() {
            self.enabled = false;
        }
    }

    fn clock_envelope(&mut self) {
        self.envelope.clock();
    }

    fn write_nrx1(&mut self, value: u8) {
        self.length.load(value & 0x3F);
        self.duty = (value >> 6) & 0x03;
    }

    fn read_nrx1(&self) -> u8 {
        self.duty << 6
    }

    fn write_nrx2(&mut self, value: u8) {
        self.envelope.write(value);
        if !self.envelope.dac_enabled() {
            self.enabled = false;
        }
    }

    fn read_nrx2(&self) -> u8 {
        self.envelope.read()
    }

    fn write_nrx3(&mut self, value: u8) {
        self.frequency = (self.frequency & 0x0700) | (value as u16);
    }

    fn write_nrx4(&mut self, value: u8, next_step_clocks_length: bool, sweep: Option<&mut Sweep>) {
        self.frequency = (self.frequency & 0x00FF) | (((value & 0x07) as u16) << 8);
        let len_en = (value & 0x40) != 0;
        let trigger = (value & 0x80) != 0;

        if self
            .length
            .write_control(len_en, trigger, next_step_clocks_length)
        {
            self.enabled = false;
        }

        if trigger {
            self.enabled = self.envelope.dac_enabled();
            self.timer = self.period();
            self.envelope.trigger();
            if let Some(sw) = sweep
                && sw.trigger(self.frequency)
            {
                self.enabled = false;
            }
        }
    }

    fn read_nrx4(&self) -> u8 {
        if self.length.enabled { 0x40 } else { 0x00 }
    }
}

// ─── Channel 1: Square + Sweep ──────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub(crate) struct Channel1 {
    core: SquareCore,
    sweep: Sweep,
}

impl Channel1 {
    fn reset(&mut self) {
        self.core.reset();
        self.sweep.reset();
    }

    #[inline]
    pub fn enabled(&self) -> bool {
        self.core.enabled
    }

    #[inline]
    fn step_accumulate(&mut self, cycles: u32) -> i32 {
        self.core.step_accumulate(cycles)
    }

    fn clock_length(&mut self) {
        self.core.clock_length();
    }

    fn clock_envelope(&mut self) {
        self.core.clock_envelope();
    }

    fn clock_sweep(&mut self) {
        let (new_freq, disable) = self.sweep.clock();
        if let Some(freq) = new_freq {
            self.core.frequency = freq;
        }
        if disable {
            self.core.enabled = false;
        }
    }

    pub fn write_nr10(&mut self, value: u8) {
        if self.sweep.write(value) {
            self.core.enabled = false;
        }
    }

    pub fn read_nr10(&self) -> u8 {
        self.sweep.read()
    }

    pub fn write_nr11(&mut self, value: u8) {
        self.core.write_nrx1(value);
    }

    pub fn read_nr11(&self) -> u8 {
        self.core.read_nrx1()
    }

    pub fn write_nr12(&mut self, value: u8) {
        self.core.write_nrx2(value);
    }

    pub fn read_nr12(&self) -> u8 {
        self.core.read_nrx2()
    }

    pub fn write_nr13(&mut self, value: u8) {
        self.core.write_nrx3(value);
    }

    pub fn write_nr14(&mut self, value: u8, next_step_clocks_length: bool) {
        self.core
            .write_nrx4(value, next_step_clocks_length, Some(&mut self.sweep));
    }

    pub fn read_nr14(&self) -> u8 {
        self.core.read_nrx4()
    }
}

// ─── Channel 2: Square ──────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub(crate) struct Channel2 {
    core: SquareCore,
}

impl Channel2 {
    fn reset(&mut self) {
        self.core.reset();
    }

    #[inline]
    pub fn enabled(&self) -> bool {
        self.core.enabled
    }

    #[cfg(test)]
    #[inline]
    pub fn current_sample(&self) -> i16 {
        self.core.current_sample()
    }

    #[inline]
    fn step_accumulate(&mut self, cycles: u32) -> i32 {
        self.core.step_accumulate(cycles)
    }

    fn clock_length(&mut self) {
        self.core.clock_length();
    }

    fn clock_envelope(&mut self) {
        self.core.clock_envelope();
    }

    pub fn write_nr21(&mut self, value: u8) {
        self.core.write_nrx1(value);
    }

    pub fn read_nr21(&self) -> u8 {
        self.core.read_nrx1()
    }

    pub fn write_nr22(&mut self, value: u8) {
        self.core.write_nrx2(value);
    }

    pub fn read_nr22(&self) -> u8 {
        self.core.read_nrx2()
    }

    pub fn write_nr23(&mut self, value: u8) {
        self.core.write_nrx3(value);
    }

    pub fn write_nr24(&mut self, value: u8, next_step_clocks_length: bool) {
        self.core.write_nrx4(value, next_step_clocks_length, None);
    }

    pub fn read_nr24(&self) -> u8 {
        self.core.read_nrx4()
    }
}

// ─── Channel 3: Wave ────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
pub(crate) struct Channel3 {
    enabled: bool,
    dac_enabled: bool,
    /// `false` = single bank (32 nibbles), `true` = two banks (64 nibbles).
    dimension: bool,
    /// Bank selected for playback (bit 6 of SOUND3CNT_L).
    /// CPU reads/writes to WAVE_RAM always access the opposite bank (`bank_select ^ 1`).
    bank_select: u8,
    /// Internal bank currently being read during playback (alternates in 64-step mode).
    playing_bank: u8,
    /// Current nibble position (0..32) within `playing_bank`.
    sample_pos: u8,
    frequency: u16,
    volume_code: u8,
    force_volume: bool,
    timer: u32,
    length: LengthCounter,
    /// Two 16-byte Wave RAM banks (preserved when SOUNDCNT_X bit 7 is cleared).
    wave_ram: [[u8; 16]; 2],
}

impl Default for Channel3 {
    fn default() -> Self {
        Self {
            enabled: false,
            dac_enabled: false,
            dimension: false,
            bank_select: 0,
            playing_bank: 0,
            sample_pos: 0,
            frequency: 0,
            volume_code: 0,
            force_volume: false,
            timer: 0,
            length: LengthCounter::new(256),
            wave_ram: [[0; 16]; 2],
        }
    }
}

impl Channel3 {
    /// Reset Channel 3 registers and playback state on master sound power-off.
    /// Per GBATEK, Wave RAM contents are preserved across power-off.
    fn reset_preserve_wave_ram(&mut self) {
        self.enabled = false;
        self.dac_enabled = false;
        self.dimension = false;
        self.bank_select = 0;
        self.playing_bank = 0;
        self.sample_pos = 0;
        self.frequency = 0;
        self.volume_code = 0;
        self.force_volume = false;
        self.timer = 0;
        self.length.reset();
    }

    #[inline]
    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// Timer period per wave sample in 16.78 MHz GBA CPU cycles: 8 * (2048 - freq).
    #[inline]
    fn period(&self) -> u32 {
        (2048 - self.frequency as u32) * 8
    }

    /// Raw 4-bit nibble (0..=15) at the current playback position.
    #[inline]
    fn current_nibble(&self) -> u8 {
        let bank = if self.dimension {
            self.playing_bank
        } else {
            self.bank_select
        } as usize;
        let byte = self.wave_ram[bank][(self.sample_pos >> 1) as usize];
        if (self.sample_pos & 1) == 0 {
            byte >> 4
        } else {
            byte & 0x0F
        }
    }

    /// Instantaneous signed bipolar DAC sample in `-15..=+15` with volume scaling.
    #[inline]
    pub fn current_sample(&self) -> i16 {
        if !self.enabled || !self.dac_enabled {
            return 0;
        }
        let centered = (self.current_nibble() as i16) * 2 - 15;
        if self.force_volume {
            // GBA force 75% volume (SOUND3CNT_H bit 15)
            (centered * 3) / 4
        } else {
            match self.volume_code {
                0 => 0,            // 0% (mute)
                1 => centered,     // 100%
                2 => centered / 2, // 50%
                3 => centered / 4, // 25%
                _ => unreachable!(),
            }
        }
    }

    #[inline]
    fn advance_sample_pos(&mut self) {
        self.sample_pos += 1;
        if self.sample_pos >= 32 {
            self.sample_pos = 0;
            if self.dimension {
                self.playing_bank ^= 1;
            } else {
                self.playing_bank = self.bank_select;
            }
        }
    }

    #[inline]
    fn step_accumulate(&mut self, mut cycles: u32) -> i32 {
        if !self.enabled || !self.dac_enabled {
            return 0;
        }
        if self.timer > cycles {
            self.timer -= cycles;
            return self.current_sample() as i32 * cycles as i32;
        }
        let period = self.period();
        if self.timer == 0 {
            self.timer = period;
        }
        let mut acc = 0i32;
        while cycles > 0 {
            if self.timer > cycles {
                acc += self.current_sample() as i32 * cycles as i32;
                self.timer -= cycles;
                break;
            }
            let dt = self.timer;
            acc += self.current_sample() as i32 * dt as i32;
            cycles -= dt;
            self.timer = period;
            self.advance_sample_pos();
        }
        acc
    }

    fn clock_length(&mut self) {
        if self.length.clock() {
            self.enabled = false;
        }
    }

    pub fn write_nr30(&mut self, value: u8) {
        self.dimension = (value & 0x20) != 0;
        self.bank_select = (value >> 6) & 1;
        if !self.dimension {
            self.playing_bank = self.bank_select;
        }
        self.dac_enabled = (value & 0x80) != 0;
        if !self.dac_enabled {
            self.enabled = false;
        }
    }

    pub fn read_nr30(&self) -> u8 {
        ((self.dimension as u8) << 5) | (self.bank_select << 6) | ((self.dac_enabled as u8) << 7)
    }

    pub fn write_nr31(&mut self, value: u8) {
        self.length.load(value);
    }

    pub fn write_nr32(&mut self, value: u8) {
        self.volume_code = (value >> 5) & 0x03;
        self.force_volume = (value & 0x80) != 0;
    }

    pub fn read_nr32(&self) -> u8 {
        (self.volume_code << 5) | ((self.force_volume as u8) << 7)
    }

    pub fn write_nr33(&mut self, value: u8) {
        self.frequency = (self.frequency & 0x0700) | (value as u16);
    }

    pub fn write_nr34(&mut self, value: u8, next_step_clocks_length: bool) {
        self.frequency = (self.frequency & 0x00FF) | (((value & 0x07) as u16) << 8);
        let len_en = (value & 0x40) != 0;
        let trigger = (value & 0x80) != 0;

        if self
            .length
            .write_control(len_en, trigger, next_step_clocks_length)
        {
            self.enabled = false;
        }

        if trigger {
            self.enabled = self.dac_enabled;
            self.timer = self.period();
            self.sample_pos = 0;
            self.playing_bank = self.bank_select;
        }
    }

    pub fn read_nr34(&self) -> u8 {
        if self.length.enabled { 0x40 } else { 0x00 }
    }

    /// CPU reads from WAVE_RAM (`0x4000090..=0x400009F`) always access the inactive bank (`bank_select ^ 1`).
    pub fn read_wave_ram(&self, offset: usize) -> u8 {
        let cpu_bank = (self.bank_select ^ 1) as usize;
        self.wave_ram[cpu_bank][offset & 0x0F]
    }

    /// CPU writes to WAVE_RAM (`0x4000090..=0x400009F`) always target the inactive bank (`bank_select ^ 1`).
    pub fn write_wave_ram(&mut self, offset: usize, value: u8) {
        let cpu_bank = (self.bank_select ^ 1) as usize;
        self.wave_ram[cpu_bank][offset & 0x0F] = value;
    }
}

// ─── Channel 4: Noise ───────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
pub(crate) struct Channel4 {
    enabled: bool,
    dividing_ratio: u8,
    width_7bit: bool,
    shift_clock: u8,
    lfsr: u16,
    timer: u32,
    envelope: Envelope,
    length: LengthCounter,
}

impl Default for Channel4 {
    fn default() -> Self {
        Self {
            enabled: false,
            dividing_ratio: 0,
            width_7bit: false,
            shift_clock: 0,
            lfsr: 0x7FFF,
            timer: 0,
            envelope: Envelope::default(),
            length: LengthCounter::new(64),
        }
    }
}

impl Channel4 {
    fn reset(&mut self) {
        *self = Self::default();
    }

    #[inline]
    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// LFSR clock period in 16.78 MHz GBA CPU cycles. Only valid when `shift_clock < 14`.
    #[inline]
    fn period(&self) -> u32 {
        NOISE_DIVISORS[self.dividing_ratio as usize] << self.shift_clock
    }

    #[inline]
    fn clock_lfsr(&mut self) {
        let xor_bit = (self.lfsr & 1) ^ ((self.lfsr >> 1) & 1);
        self.lfsr = (self.lfsr >> 1) | (xor_bit << 14);
        if self.width_7bit {
            self.lfsr = (self.lfsr & !(1 << 6)) | (xor_bit << 6);
        }
    }

    /// Instantaneous signed bipolar DAC sample in `-15..=+15`.
    /// Output polarity is inverted bit 0 of LFSR (`0` => `+vol`, `1` => `-vol`).
    #[inline]
    pub fn current_sample(&self) -> i16 {
        if !self.enabled {
            return 0;
        }
        let vol = self.envelope.current_volume as i16;
        if (self.lfsr & 1) == 0 { vol } else { -vol }
    }

    #[inline]
    fn step_accumulate(&mut self, mut cycles: u32) -> i32 {
        if !self.enabled {
            return 0;
        }
        // Per GBA/CGB hardware behavior, shift_clock 14 and 15 do not clock the LFSR.
        if self.shift_clock >= 14 {
            return self.current_sample() as i32 * cycles as i32;
        }
        if self.timer > cycles {
            self.timer -= cycles;
            return self.current_sample() as i32 * cycles as i32;
        }
        let period = self.period();
        if self.timer == 0 {
            self.timer = period;
        }
        let mut acc = 0i32;
        while cycles > 0 {
            if self.timer > cycles {
                acc += self.current_sample() as i32 * cycles as i32;
                self.timer -= cycles;
                break;
            }
            let dt = self.timer;
            acc += self.current_sample() as i32 * dt as i32;
            cycles -= dt;
            self.timer = period;
            self.clock_lfsr();
        }
        acc
    }

    fn clock_length(&mut self) {
        if self.length.clock() {
            self.enabled = false;
        }
    }

    fn clock_envelope(&mut self) {
        self.envelope.clock();
    }

    pub fn write_nr41(&mut self, value: u8) {
        self.length.load(value & 0x3F);
    }

    pub fn write_nr42(&mut self, value: u8) {
        self.envelope.write(value);
        if !self.envelope.dac_enabled() {
            self.enabled = false;
        }
    }

    pub fn read_nr42(&self) -> u8 {
        self.envelope.read()
    }

    pub fn write_nr43(&mut self, value: u8) {
        self.dividing_ratio = value & 0x07;
        self.width_7bit = (value & 0x08) != 0;
        self.shift_clock = (value >> 4) & 0x0F;
    }

    pub fn read_nr43(&self) -> u8 {
        self.dividing_ratio | ((self.width_7bit as u8) << 3) | (self.shift_clock << 4)
    }

    pub fn write_nr44(&mut self, value: u8, next_step_clocks_length: bool) {
        let len_en = (value & 0x40) != 0;
        let trigger = (value & 0x80) != 0;

        if self
            .length
            .write_control(len_en, trigger, next_step_clocks_length)
        {
            self.enabled = false;
        }

        if trigger {
            self.enabled = self.envelope.dac_enabled();
            self.timer = if self.shift_clock < 14 {
                self.period()
            } else {
                0
            };
            self.lfsr = 0x7FFF;
            self.envelope.trigger();
        }
    }

    pub fn read_nr44(&self) -> u8 {
        if self.length.enabled { 0x40 } else { 0x00 }
    }
}

// ─── PSG Subsystem ──────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub(crate) struct Psg {
    pub frame_sequencer: FrameSequencer,
    pub ch1: Channel1,
    pub ch2: Channel2,
    pub ch3: Channel3,
    pub ch4: Channel4,
}

impl Psg {
    /// Reset all PSG channel registers and state when `SOUNDCNT_X` bit 7 is cleared.
    /// Wave RAM is preserved per GBATEK.
    pub fn power_off(&mut self) {
        self.frame_sequencer.reset();
        self.ch1.reset();
        self.ch2.reset();
        self.ch3.reset_preserve_wave_ram();
        self.ch4.reset();
    }

    /// Reset frame sequencer phase when `SOUNDCNT_X` bit 7 transitions 0 -> 1.
    pub fn power_on(&mut self) {
        self.frame_sequencer.reset();
    }

    #[inline]
    fn apply_frame_sequencer(&mut self, clocks: FrameSequencerClocks) {
        if clocks.length {
            self.ch1.clock_length();
            self.ch2.clock_length();
            self.ch3.clock_length();
            self.ch4.clock_length();
        }
        if clocks.sweep {
            self.ch1.clock_sweep();
        }
        if clocks.envelope {
            self.ch1.clock_envelope();
            self.ch2.clock_envelope();
            self.ch4.clock_envelope();
        }
    }

    /// Advance all PSG channels and the 512 Hz frame sequencer by `cycles` GBA CPU cycles.
    /// Returns the cycle-accumulated signed sample sums `[ch1, ch2, ch3, ch4]`, each in
    /// `-15 * cycles..=+15 * cycles`, enabling alias-free box-filtered downsampling.
    #[inline]
    pub fn step_accumulate(&mut self, mut cycles: u32) -> [i32; 4] {
        let mut acc = [0i32; 4];
        while cycles > 0 {
            let chunk = cycles.min(self.frame_sequencer.cycles_until_next());
            acc[0] += self.ch1.step_accumulate(chunk);
            acc[1] += self.ch2.step_accumulate(chunk);
            acc[2] += self.ch3.step_accumulate(chunk);
            acc[3] += self.ch4.step_accumulate(chunk);
            cycles -= chunk;
            if let Some(clocks) = self.frame_sequencer.advance(chunk) {
                self.apply_frame_sequencer(clocks);
            }
        }
        acc
    }

    /// Active status bits for `SOUNDCNT_X` bits 0-3.
    #[inline]
    pub fn status_bits(&self) -> u8 {
        (self.ch1.enabled() as u8)
            | ((self.ch2.enabled() as u8) << 1)
            | ((self.ch3.enabled() as u8) << 2)
            | ((self.ch4.enabled() as u8) << 3)
    }

    /// Read a PSG register byte at offset `0x00..=0x1F` (`0x0400_0060..=0x0400_007F`).
    /// Write-only and unused bits read as `0` per GBATEK.
    pub fn read_reg_8(&self, offset: u32) -> u8 {
        match offset {
            0x00 => self.ch1.read_nr10(), // SOUND1CNT_L lo (mask 0x7F)
            0x02 => self.ch1.read_nr11(), // SOUND1CNT_H lo (mask 0xC0)
            0x03 => self.ch1.read_nr12(), // SOUND1CNT_H hi (mask 0xFF)
            0x05 => self.ch1.read_nr14(), // SOUND1CNT_X hi (mask 0x40)
            0x08 => self.ch2.read_nr21(), // SOUND2CNT_L lo (mask 0xC0)
            0x09 => self.ch2.read_nr22(), // SOUND2CNT_L hi (mask 0xFF)
            0x0D => self.ch2.read_nr24(), // SOUND2CNT_H hi (mask 0x40)
            0x10 => self.ch3.read_nr30(), // SOUND3CNT_L lo (mask 0xE0)
            0x13 => self.ch3.read_nr32(), // SOUND3CNT_H hi (mask 0xE0)
            0x15 => self.ch3.read_nr34(), // SOUND3CNT_X hi (mask 0x40)
            0x19 => self.ch4.read_nr42(), // SOUND4CNT_L hi (mask 0xFF)
            0x1C => self.ch4.read_nr43(), // SOUND4CNT_H lo (mask 0xFF)
            0x1D => self.ch4.read_nr44(), // SOUND4CNT_H hi (mask 0x40)
            _ => 0,
        }
    }

    /// Write a PSG register byte at offset `0x00..=0x1F` (`0x0400_0060..=0x0400_007F`).
    /// Caller must gate this on `SOUNDCNT_X` master enable (bit 7).
    pub fn write_reg_8(&mut self, offset: u32, value: u8) {
        let next_len = self.frame_sequencer.next_step_clocks_length();
        match offset {
            0x00 => self.ch1.write_nr10(value),
            0x02 => self.ch1.write_nr11(value),
            0x03 => self.ch1.write_nr12(value),
            0x04 => self.ch1.write_nr13(value),
            0x05 => self.ch1.write_nr14(value, next_len),
            0x08 => self.ch2.write_nr21(value),
            0x09 => self.ch2.write_nr22(value),
            0x0C => self.ch2.write_nr23(value),
            0x0D => self.ch2.write_nr24(value, next_len),
            0x10 => self.ch3.write_nr30(value),
            0x12 => self.ch3.write_nr31(value),
            0x13 => self.ch3.write_nr32(value),
            0x14 => self.ch3.write_nr33(value),
            0x15 => self.ch3.write_nr34(value, next_len),
            0x18 => self.ch4.write_nr41(value),
            0x19 => self.ch4.write_nr42(value),
            0x1C => self.ch4.write_nr43(value),
            0x1D => self.ch4.write_nr44(value, next_len),
            _ => {}
        }
    }

    pub fn read_wave_ram(&self, offset: usize) -> u8 {
        self.ch3.read_wave_ram(offset)
    }

    pub fn write_wave_ram(&mut self, offset: usize, value: u8) {
        self.ch3.write_wave_ram(offset, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render_ch1_windows(ch: &mut Channel1, window_cycles: u32, count: usize) -> Vec<i16> {
        (0..count)
            .map(|_| (ch.step_accumulate(window_cycles) / window_cycles as i32) as i16)
            .collect()
    }

    // ─── Frame Sequencer ────────────────────────────────────────────

    #[test]
    fn frame_sequencer_512hz_cadence_and_steps() {
        let mut fs = FrameSequencer::default();
        assert!(fs.next_step_clocks_length());
        assert_eq!(fs.cycles_until_next(), FRAME_SEQUENCER_PERIOD);

        // One cycle short of 32,768 must not fire.
        assert_eq!(fs.advance(FRAME_SEQUENCER_PERIOD - 1), None);
        assert_eq!(fs.cycles_until_next(), 1);

        let expected = [
            (true, false, false),  // step 0: length
            (false, false, false), // step 1: none
            (true, true, false),   // step 2: length + sweep
            (false, false, false), // step 3: none
            (true, false, false),  // step 4: length
            (false, false, false), // step 5: none
            (true, true, false),   // step 6: length + sweep
            (false, false, true),  // step 7: envelope
        ];

        // Complete step 0 with the remaining 1 cycle, then full periods for steps 1..7 + wrap.
        let c0 = fs.advance(1).expect("step 0 should fire");
        assert_eq!((c0.length, c0.sweep, c0.envelope), expected[0]);
        assert!(!fs.next_step_clocks_length());

        for &(len, swp, env) in &expected[1..] {
            let c = fs
                .advance(FRAME_SEQUENCER_PERIOD)
                .expect("step should fire");
            assert_eq!((c.length, c.sweep, c.envelope), (len, swp, env));
        }

        // Wrapped back to step 0.
        assert!(fs.next_step_clocks_length());
        let c_wrap = fs
            .advance(FRAME_SEQUENCER_PERIOD)
            .expect("wrapped step 0 should fire");
        assert_eq!((c_wrap.length, c_wrap.sweep, c_wrap.envelope), expected[0]);
    }

    // ─── Channel 1 & 2: Square, Duty, Envelope, DAC, Length ─────────

    #[test]
    fn square_dac_power_and_trigger() {
        let mut ch = Channel1::default();
        assert!(!ch.enabled());

        // DAC off (vol=0, decrease): trigger must not enable channel.
        ch.write_nr12(0x00);
        ch.write_nr14(0x80, true);
        assert!(!ch.enabled());

        // DAC on via increase flag even with vol=0.
        ch.write_nr12(0x08);
        ch.write_nr14(0x80, true);
        assert!(ch.enabled());

        // Writing DAC off while playing immediately disables channel.
        ch.write_nr12(0x00);
        assert!(!ch.enabled());
    }

    #[test]
    fn square_duty_cycles_and_bipolar_output() {
        let expected_high_counts = [1usize, 2, 4, 6];
        for (duty, &expected_high) in expected_high_counts.iter().enumerate() {
            let mut ch = Channel2::default();
            // vol=12, no envelope change; freq=1920 => period = 16 * 128 = 2048 cycles/step.
            ch.write_nr21((duty as u8) << 6);
            ch.write_nr22(0xC0);
            ch.write_nr23(0x80); // 1920 = 0x780
            ch.write_nr24(0x87, true);

            let mut high = 0usize;
            let mut low = 0usize;
            for _ in 0..8 {
                let s = ch.current_sample();
                if s == 12 {
                    high += 1;
                } else if s == -12 {
                    low += 1;
                } else {
                    panic!("unexpected bipolar sample {}", s);
                }
                ch.step_accumulate(2048);
            }
            assert_eq!(high, expected_high, "duty {} high count mismatch", duty);
            assert_eq!(low, 8 - expected_high, "duty {} low count mismatch", duty);
        }
    }

    #[test]
    fn square_exact_frequency_period() {
        let mut ch = Channel1::default();
        // 50% duty, vol=15, freq=1920 => step=2048 cycles, full cycle=16384 cycles = 32 windows of 512.
        ch.write_nr11(0x80);
        ch.write_nr12(0xF0);
        ch.write_nr13(0x80);
        ch.write_nr14(0x87, true);

        let samples = render_ch1_windows(&mut ch, 512, 320); // 10 full cycles
        let rising_edges = samples.windows(2).filter(|w| w[0] < 0 && w[1] > 0).count();
        assert!(
            (9..=11).contains(&rising_edges),
            "got {} edges",
            rising_edges
        );
    }

    #[test]
    fn square_high_frequency_anti_aliased_window_average() {
        let mut ch = Channel2::default();
        // 50% duty, vol=10, freq=2044 => step = 16 * 4 = 64 cycles, full 8-step cycle = 512 cycles.
        // Over exactly one 512-cycle window, 4 steps are +10 and 4 steps are -10 => average is 0!
        ch.write_nr21(0x80);
        ch.write_nr22(0xA0);
        ch.write_nr23(0xFC);
        ch.write_nr24(0x87, true);

        let acc = ch.step_accumulate(512);
        assert_eq!(
            acc, 0,
            "exact full 50% cycle in 512 cycles should average to 0"
        );
    }

    #[test]
    fn envelope_decrease_increase_and_period_zero() {
        // Decrease from 15 to 0, period=1.
        let mut ch = Channel1::default();
        ch.write_nr12(0xF1);
        ch.write_nr14(0x80, true);
        assert_eq!(ch.core.envelope.current_volume, 15);
        for expected in (0..15).rev() {
            ch.clock_envelope();
            assert_eq!(ch.core.envelope.current_volume, expected);
        }
        ch.clock_envelope();
        assert_eq!(ch.core.envelope.current_volume, 0);

        // Increase from 0 to 15, period=2.
        ch.write_nr12(0x0A); // vol=0, increase=1, period=2
        ch.write_nr14(0x80, true);
        assert_eq!(ch.core.envelope.current_volume, 0);
        ch.clock_envelope(); // timer 2 -> 1
        assert_eq!(ch.core.envelope.current_volume, 0);
        ch.clock_envelope(); // timer 1 -> 0 -> reload 2, vol -> 1
        assert_eq!(ch.core.envelope.current_volume, 1);

        // Period 0 disables envelope clocking.
        ch.write_nr12(0x80); // vol=8, decrease, period=0
        ch.write_nr14(0x80, true);
        for _ in 0..16 {
            ch.clock_envelope();
        }
        assert_eq!(ch.core.envelope.current_volume, 8);
    }

    #[test]
    fn length_counter_normal_and_extra_clocking() {
        let mut ch = Channel1::default();
        ch.write_nr12(0xF0);
        // Load length = 63 => counter = 1.
        ch.write_nr11(63);
        // Trigger with length enabled on a step where next step DOES clock length => no extra clock.
        ch.write_nr14(0xC0, true);
        assert!(ch.enabled());
        ch.clock_length();
        assert!(!ch.enabled());

        // Extra length clocking: counter = 1, length was disabled, enabling when next step
        // does NOT clock length immediately decrements 1 -> 0 and disables channel.
        ch.write_nr11(63); // counter = 1
        ch.write_nr14(0x80, true); // trigger, length disabled
        assert!(ch.enabled());
        ch.write_nr14(0x40, false); // enable length when next_step_clocks_length == false
        assert!(
            !ch.enabled(),
            "extra length clock must immediately expire counter=1"
        );

        // Trigger with counter=0 and length enabled when next_step_clocks_length==false loads 63 (not 64).
        ch.write_nr14(0xC0, false);
        assert!(ch.enabled());
        assert_eq!(ch.core.length.counter, 63);
    }

    // ─── Channel 1: Sweep ───────────────────────────────────────────

    #[test]
    fn ch1_sweep_increase_decrease_and_shift_zero() {
        let mut ch = Channel1::default();
        ch.write_nr12(0xF0);

        // Increase: period=1, negate=0, shift=1, freq=400 => 400 + 200 = 600 (2nd check: 900 <= 2047).
        ch.write_nr10(0x11);
        ch.write_nr13((400 & 0xFF) as u8);
        ch.write_nr14(0x80 | ((400 >> 8) as u8), true);
        assert!(ch.enabled());
        ch.clock_sweep();
        assert_eq!(ch.core.frequency, 600);
        assert!(ch.enabled());

        // Decrease: period=1, negate=1, shift=1, freq=600 => 600 - 300 = 300.
        ch.write_nr10(0x19);
        ch.write_nr13((600 & 0xFF) as u8);
        ch.write_nr14(0x80 | ((600 >> 8) as u8), true);
        ch.clock_sweep();
        assert_eq!(ch.core.frequency, 300);
        assert!(ch.enabled());

        // Shift = 0: sweep enabled (period=1) but frequency does not change.
        ch.write_nr10(0x10);
        ch.write_nr13((500 & 0xFF) as u8);
        ch.write_nr14(0x80 | ((500 >> 8) as u8), true);
        ch.clock_sweep();
        assert_eq!(ch.core.frequency, 500);
        assert!(ch.enabled());
    }

    #[test]
    fn ch1_sweep_overflow_on_trigger_and_second_check() {
        let mut ch = Channel1::default();
        ch.write_nr12(0xF0);

        // Immediate overflow on trigger: 1500 + (1500 >> 1) = 2250 > 2047.
        ch.write_nr10(0x11);
        ch.write_nr13((1500 & 0xFF) as u8);
        ch.write_nr14(0x80 | ((1500 >> 8) as u8), true);
        assert!(!ch.enabled(), "overflow on trigger must disable channel 1");

        // Trigger succeeds (1000 + 500 = 1500 <= 2047), first sweep update updates to 1500,
        // then second overflow check (1500 + 750 = 2250 > 2047) disables channel!
        ch.write_nr10(0x11);
        ch.write_nr13((1000 & 0xFF) as u8);
        ch.write_nr14(0x80 | ((1000 >> 8) as u8), true);
        assert!(ch.enabled());
        ch.clock_sweep();
        assert_eq!(ch.core.frequency, 1500);
        assert!(
            !ch.enabled(),
            "second overflow check must disable channel 1"
        );
    }

    #[test]
    fn ch1_sweep_negate_to_positive_quirk_and_period_zero() {
        let mut ch = Channel1::default();
        ch.write_nr12(0xF0);

        // Trigger with negate=1, shift=1, period=0 (treated as timer=8):
        // Trigger immediately performs a subtraction calculation, setting negate_used=true!
        ch.write_nr10(0x09); // period=0, negate=1, shift=1
        ch.write_nr13(0x00);
        ch.write_nr14(0x84, true); // freq=1024
        assert!(ch.enabled());
        assert_eq!(ch.sweep.timer, 8);

        // Clearing negate after subtraction calculation immediately disables Channel 1.
        ch.write_nr10(0x01); // negate=0
        assert!(
            !ch.enabled(),
            "negate-to-positive after negate calc must disable ch1"
        );

        // Conversely, if shift=0 and period=2, trigger does NOT perform a negate calculation,
        // so clearing negate BEFORE a sweep clock must NOT disable Channel 1.
        ch.write_nr10(0x28); // period=2, negate=1, shift=0
        ch.write_nr14(0x84, true);
        assert!(ch.enabled());
        ch.write_nr10(0x20); // negate=0 before any sweep calc
        assert!(
            ch.enabled(),
            "clearing negate before any negate calc must keep ch1 enabled"
        );
    }

    // ─── Channel 3: Wave ────────────────────────────────────────────

    #[test]
    fn ch3_wave_ram_cpu_always_accesses_inactive_bank() {
        let mut ch = Channel3::default();

        // Single-bank mode (dim=0), bank_select=0 => CPU accesses Bank 1.
        ch.write_nr30(0x00);
        ch.write_wave_ram(0, 0xAB);
        assert_eq!(ch.read_wave_ram(0), 0xAB);

        // Switch bank_select=1 => CPU now accesses Bank 0 (still 0x00).
        ch.write_nr30(0x40);
        assert_eq!(ch.read_wave_ram(0), 0x00);
        ch.write_wave_ram(0, 0xCD);
        assert_eq!(ch.read_wave_ram(0), 0xCD);

        // Two-bank mode (dim=1), bank_select=0 => CPU STILL accesses Bank 1 (0xAB).
        ch.write_nr30(0x20);
        assert_eq!(ch.read_wave_ram(0), 0xAB);

        // Two-bank mode (dim=1), bank_select=1 => CPU STILL accesses Bank 0 (0xCD).
        ch.write_nr30(0x60);
        assert_eq!(ch.read_wave_ram(0), 0xCD);
    }

    #[test]
    fn ch3_single_bank_vs_two_bank_64_step_playback() {
        let mut ch = Channel3::default();

        // Write 0xFF into Bank 0 (by selecting bank_select=1).
        ch.write_nr30(0x40);
        for i in 0..16 {
            ch.write_wave_ram(i, 0xFF);
        }
        // Write 0x00 into Bank 1 (by selecting bank_select=0).
        ch.write_nr30(0x00);
        for i in 0..16 {
            ch.write_wave_ram(i, 0x00);
        }

        // Single-bank mode, play Bank 0 (bank_select=0, dim=0, DAC=1), vol=100%, freq=2040 (period=64).
        ch.write_nr30(0x80);
        ch.write_nr32(0x20); // volume_code = 1 (100%)
        ch.write_nr33(0xF8);
        ch.write_nr34(0x87, true);

        // All 64 steps in single-bank mode must stay on Bank 0 (nibble 15 => +15).
        for _ in 0..64 {
            assert_eq!(ch.current_sample(), 15);
            ch.step_accumulate(64);
        }

        // Two-bank mode (dim=1, bank_select=0, DAC=1): first 32 steps Bank 0 (+15), next 32 steps Bank 1 (-15), then wrap!
        ch.write_nr30(0xA0);
        ch.write_nr34(0x87, true);

        for step in 0..96 {
            let expected = if (step / 32) % 2 == 0 { 15 } else { -15 };
            assert_eq!(
                ch.current_sample(),
                expected,
                "64-step mismatch at step {}",
                step
            );
            ch.step_accumulate(64);
        }
    }

    #[test]
    fn ch3_all_five_volume_levels_and_wave_ram_preserved_on_power_off() {
        let mut ch = Channel3::default();
        // Write 0xF0 (nibbles 15 and 0) into Bank 0.
        ch.write_nr30(0x40);
        ch.write_wave_ram(0, 0xF0);

        // Play Bank 0, DAC on, freq=2040 (period=64).
        ch.write_nr30(0x80);
        ch.write_nr33(0xF8);

        let cases = [
            (0x00u8, 0i16, 0i16),    // 0% mute
            (0x20u8, 15i16, -15i16), // 100%
            (0x40u8, 7i16, -7i16),   // 50%
            (0x60u8, 3i16, -3i16),   // 25%
            (0x80u8, 11i16, -11i16), // Force 75% (overrides code 0!)
            (0xE0u8, 11i16, -11i16), // Force 75% (overrides code 3!)
        ];

        for (nr32, expected_hi, expected_lo) in cases {
            ch.write_nr32(nr32);
            ch.write_nr34(0x87, true);
            assert_eq!(
                ch.current_sample(),
                expected_hi,
                "nr32={:#04x} nibble 15",
                nr32
            );
            ch.step_accumulate(64);
            assert_eq!(
                ch.current_sample(),
                expected_lo,
                "nr32={:#04x} nibble 0",
                nr32
            );
        }

        // Power-off clears registers/state, preserves Wave RAM.
        ch.reset_preserve_wave_ram();
        assert!(!ch.enabled());
        assert_eq!(ch.read_nr30(), 0);
        assert_eq!(ch.read_nr32(), 0);
        // Select bank 1 so CPU reads Bank 0.
        ch.write_nr30(0x40);
        assert_eq!(ch.read_wave_ram(0), 0xF0, "Wave RAM must survive power-off");
    }

    // ─── Channel 4: Noise ───────────────────────────────────────────

    #[test]
    fn ch4_lfsr_7bit_has_exact_period_127_and_15bit_differs() {
        // 7-bit mode: period must be exactly 127.
        let mut ch7 = Channel4::default();
        ch7.write_nr42(0xF0);
        ch7.write_nr43(0x08); // r=0 (divisor 32), width=7-bit, s=0
        ch7.write_nr44(0x80, true);

        let initial_7 = ch7.lfsr & 0x7F;
        let mut seen_period = 0;
        for step in 1..=256 {
            ch7.step_accumulate(32);
            if (ch7.lfsr & 0x7F) == initial_7 {
                seen_period = step;
                break;
            }
        }
        assert_eq!(seen_period, 127, "7-bit LFSR must repeat every 127 steps");

        // 15-bit mode: must NOT repeat at 127 steps, and must produce both +15 and -15.
        let mut ch15 = Channel4::default();
        ch15.write_nr42(0xF0);
        ch15.write_nr43(0x00); // r=0 (divisor 32), width=15-bit, s=0
        ch15.write_nr44(0x80, true);

        let mut pos = 0;
        let mut neg = 0;
        for _ in 0..127 {
            ch15.step_accumulate(32);
            if ch15.current_sample() > 0 {
                pos += 1;
            } else if ch15.current_sample() < 0 {
                neg += 1;
            }
        }
        assert_ne!(
            ch15.lfsr, 0x7FFF,
            "15-bit LFSR must not repeat after 127 steps"
        );
        assert!(
            pos > 20 && neg > 20,
            "15-bit noise must produce both polarities"
        );
    }

    #[test]
    fn ch4_clock_rates_and_shift_14_15_stall() {
        let mut ch = Channel4::default();
        ch.write_nr42(0xF0);

        // r=0, s=0 => period = 32; r=1, s=0 => period = 64; r=3, s=2 => period = 192 << 2 = 768.
        ch.write_nr43(0x00);
        assert_eq!(ch.period(), 32);
        ch.write_nr43(0x01);
        assert_eq!(ch.period(), 64);
        ch.write_nr43(0x23);
        assert_eq!(ch.period(), 768);

        // Shift 14 and 15 must stall the LFSR completely.
        for shift in [14u8, 15u8] {
            ch.write_nr43(shift << 4);
            ch.write_nr44(0x80, true);
            let before = ch.lfsr;
            ch.step_accumulate(1_000_000);
            assert_eq!(ch.lfsr, before, "shift={} must not clock LFSR", shift);
        }
    }
}
