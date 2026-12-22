use super::dma::DmaController;
use super::interrupt::{self, Interrupt, InterruptConnect, SharedInterruptFlags};
use super::iodev::consts::*;
use super::sched::{EventType, FutureEvent, Scheduler};
use super::sound::SoundController;

use num::FromPrimitive;
use serde::{Deserialize, Serialize};

const SHIFT_LUT: [usize; 4] = [0, 6, 8, 10];
/// GBA timers have a 2-cycle startup delay when enabled (0 -> 1).
const TIMER_ENABLE_DELAY: usize = 2;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Timer {
    // registers
    pub ctl: TimerCtl,
    pub data: u16,
    pub initial_data: u16,

    /// Cycle at which the timer actively begins counting (after enable delay).
    start_time: usize,
    /// Aligned prescaler tick origin (`start_time & !((1 << prescalar_shift) - 1)`).
    tick_base: usize,
    is_scheduled: bool,

    irq: Interrupt,
    interrupt_flags: SharedInterruptFlags,
    timer_id: usize,
    prescalar_shift: usize,
}

impl Timer {
    pub fn new(timer_id: usize, interrupt_flags: SharedInterruptFlags) -> Timer {
        if timer_id > 3 {
            panic!("invalid timer id {}", timer_id);
        }
        Timer {
            timer_id,
            irq: Interrupt::from_usize(timer_id + 3).unwrap(),
            interrupt_flags,
            data: 0,
            ctl: TimerCtl(0),
            initial_data: 0,
            prescalar_shift: 0,
            start_time: 0,
            tick_base: 0,
            is_scheduled: false,
        }
    }

    #[inline]
    fn ticks_to_overflow(&self) -> usize {
        0x1_0000 - (self.data as usize)
    }

    /// Advance `data` by `ticks_passed` ticks, returning `(new_data, num_overflows)`.
    #[inline]
    fn advance_counter_with_overflows(
        data: u16,
        initial_data: u16,
        ticks_passed: usize,
    ) -> (u16, usize) {
        let to_overflow = 0x1_0000usize - (data as usize);
        if ticks_passed < to_overflow {
            ((data as usize + ticks_passed) as u16, 0)
        } else {
            let period = 0x1_0000usize - (initial_data as usize);
            let after_first = ticks_passed - to_overflow;
            let overflows = 1 + after_first / period;
            let rem = after_first % period;
            ((initial_data as usize + rem) as u16, overflows)
        }
    }

    /// Return `(live_data, unpopped_overflows)` at `timestamp` without mutating state.
    #[inline]
    fn eval_at(&self, timestamp: usize) -> (u16, usize) {
        if !self.is_scheduled {
            return (self.data, 0);
        }
        // Before startup delay completes, counter still holds its initial/latched value.
        if (timestamp.wrapping_sub(self.start_time) as isize) <= 0 {
            return (self.data, 0);
        }
        let mask = (1usize << self.prescalar_shift) - 1;
        let aligned_now = timestamp & !mask;
        let elapsed = aligned_now.wrapping_sub(self.tick_base) as isize;
        if elapsed > 0 {
            let ticks_passed = (elapsed as usize) >> self.prescalar_shift;
            Self::advance_counter_with_overflows(self.data, self.initial_data, ticks_passed)
        } else {
            (self.data, 0)
        }
    }

    /// Commit elapsed ticks up to `timestamp` into `self.data`, returning the number of overflows.
    #[inline]
    fn sync_timer_data(&mut self, timestamp: usize) -> usize {
        if !self.is_scheduled {
            return 0;
        }
        if (timestamp.wrapping_sub(self.start_time) as isize) <= 0 {
            return 0;
        }
        let mask = (1usize << self.prescalar_shift) - 1;
        let aligned_now = timestamp & !mask;
        let elapsed = aligned_now.wrapping_sub(self.tick_base) as isize;
        if elapsed > 0 {
            let ticks_passed = (elapsed as usize) >> self.prescalar_shift;
            let (new_data, overflows) =
                Self::advance_counter_with_overflows(self.data, self.initial_data, ticks_passed);
            self.data = new_data;
            self.tick_base = aligned_now;
            self.start_time = timestamp;
            overflows
        } else {
            0
        }
    }

    #[inline]
    fn overflow(&mut self) {
        // reload counter
        self.data = self.initial_data;
        if self.ctl.irq_enabled() {
            interrupt::signal_irq(&self.interrupt_flags, self.irq);
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Timers {
    timers: [Timer; 4],
    running_timers: u8,

    #[cfg(feature = "debugger")]
    pub trace: bool,
}

impl InterruptConnect for Timers {
    fn connect_irq(&mut self, interrupt_flags: SharedInterruptFlags) {
        for timer in &mut self.timers {
            timer.interrupt_flags = interrupt_flags.clone();
        }
    }
}

impl std::ops::Index<usize> for Timers {
    type Output = Timer;
    fn index(&self, index: usize) -> &Self::Output {
        &self.timers[index]
    }
}

impl std::ops::IndexMut<usize> for Timers {
    fn index_mut(&mut self, index: usize) -> &mut Self::Output {
        &mut self.timers[index]
    }
}

impl Timers {
    pub fn new(interrupt_flags: SharedInterruptFlags) -> Timers {
        Timers {
            timers: [
                Timer::new(0, interrupt_flags.clone()),
                Timer::new(1, interrupt_flags.clone()),
                Timer::new(2, interrupt_flags.clone()),
                Timer::new(3, interrupt_flags.clone()),
            ],
            running_timers: 0,

            #[cfg(feature = "debugger")]
            trace: false,
        }
    }

    fn schedule_overflow_from(&mut self, id: usize, start_time: usize, sched: &mut Scheduler) {
        let timer = &mut self.timers[id];
        let mask = (1usize << timer.prescalar_shift) - 1;
        let tick_base = start_time & !mask;
        timer.is_scheduled = true;
        timer.start_time = start_time;
        timer.tick_base = tick_base;
        let overflow_time =
            tick_base.wrapping_add(timer.ticks_to_overflow() << timer.prescalar_shift);
        sched.schedule_at(EventType::TimerOverflow(id), overflow_time);
    }

    fn prepare_next_overflow_event(&mut self, id: usize, overflow_time: usize) -> FutureEvent {
        let timer = &mut self.timers[id];
        let mask = (1usize << timer.prescalar_shift) - 1;
        let tick_base = overflow_time & !mask;
        timer.is_scheduled = true;
        timer.start_time = overflow_time;
        timer.tick_base = tick_base;
        let cycles = timer.ticks_to_overflow() << timer.prescalar_shift;
        (EventType::TimerOverflow(id), cycles)
    }

    fn cancel_timer_event(&mut self, id: usize, sched: &mut Scheduler) {
        sched.cancel_pending(EventType::TimerOverflow(id));
        self[id].is_scheduled = false;
    }

    fn handle_timer_overflow(
        &mut self,
        id: usize,
        apu: &mut SoundController,
        dmac: &mut DmaController,
    ) {
        self[id].overflow();
        if id != 3 {
            let next_timer_id = id + 1;
            let next_timer = &mut self.timers[next_timer_id];
            if next_timer.ctl.enabled() && next_timer.ctl.cascade() {
                let (new_data, overflowed) = next_timer.data.overflowing_add(1);
                if overflowed {
                    self.handle_timer_overflow(next_timer_id, apu, dmac);
                } else {
                    next_timer.data = new_data;
                }
            }
        }
        if id == 0 || id == 1 {
            apu.handle_timer_overflow(dmac, id, 1);
        }
    }

    pub fn handle_overflow_event(
        &mut self,
        id: usize,
        overflow_time: usize,
        apu: &mut SoundController,
        dmac: &mut DmaController,
    ) -> FutureEvent {
        self.handle_timer_overflow(id, apu, dmac);
        self.prepare_next_overflow_event(id, overflow_time)
    }

    fn propagate_cascade_overflows(&mut self, id: usize, overflows: usize) {
        if overflows == 0 || id == 3 {
            return;
        }
        let next_id = id + 1;
        let next = &mut self.timers[next_id];
        if next.ctl.enabled() && next.ctl.cascade() {
            let (new_data, next_ovf) =
                Timer::advance_counter_with_overflows(next.data, next.initial_data, overflows);
            next.data = new_data;
            if next_ovf > 0 {
                if next.ctl.irq_enabled() {
                    interrupt::signal_irq(&next.interrupt_flags, next.irq);
                }
                self.propagate_cascade_overflows(next_id, next_ovf);
            }
        }
    }

    /// Flush any overdue overflows on timer `id` (and reschedule it if still running).
    fn flush_overdue(&mut self, id: usize, now: usize, sched: &mut Scheduler) {
        if !self.timers[id].is_scheduled {
            return;
        }
        let (_, overflows) = self.timers[id].eval_at(now);
        if overflows > 0 {
            let ovf = self.timers[id].sync_timer_data(now);
            if self.timers[id].ctl.irq_enabled() {
                interrupt::signal_irq(&self.timers[id].interrupt_flags, self.timers[id].irq);
            }
            self.propagate_cascade_overflows(id, ovf);
            self.cancel_timer_event(id, sched);
            self.schedule_overflow_from(id, now, sched);
        }
    }

    pub fn write_timer_ctl(&mut self, id: usize, value: u16, sched: &mut Scheduler) {
        let now = sched.timestamp();
        // Flush any overdue parent overflows so cascade state is exact before modifying `id`.
        for parent in 0..id {
            self.flush_overdue(parent, now, sched);
        }

        let old_enabled = self.timers[id].ctl.enabled();
        let old_scheduled = self.timers[id].is_scheduled;

        // Sync active counter (and propagate any overdue overflows) before changing state.
        if old_scheduled {
            let overflows = self.timers[id].sync_timer_data(now);
            if overflows > 0 {
                if self.timers[id].ctl.irq_enabled() {
                    interrupt::signal_irq(&self.timers[id].interrupt_flags, self.timers[id].irq);
                }
                self.propagate_cascade_overflows(id, overflows);
            }
            self.cancel_timer_event(id, sched);
        }

        let new_ctl = TimerCtl(value & 0x00C7);
        let new_enabled = new_ctl.enabled();
        let effective_cascade = id != 0 && new_ctl.cascade();

        {
            let timer = &mut self.timers[id];
            timer.prescalar_shift = SHIFT_LUT[new_ctl.prescalar() as usize];
            timer.ctl = new_ctl;
            if !old_enabled && new_enabled {
                timer.data = timer.initial_data;
            }
        }

        if new_enabled && !effective_cascade {
            self.running_timers |= 1 << id;
            let start_time = if !old_enabled {
                now.wrapping_add(TIMER_ENABLE_DELAY)
            } else {
                now
            };
            self.schedule_overflow_from(id, start_time, sched);
        } else {
            self.running_timers &= !(1 << id);
        }

        #[cfg(feature = "debugger")]
        {
            if self.trace && old_enabled != new_enabled {
                trace!(
                    "TMR{} {}",
                    id,
                    if new_enabled { "enabled" } else { "disabled" }
                );
            }
        }
    }

    /// Evaluate live `(data, pending_overflows)` for timer `id`, accounting for unpopped
    /// parent overflows in cascade chains.
    fn eval_timer_with_cascade(&self, id: usize, now: usize) -> (u16, usize) {
        let timer = &self.timers[id];
        if id > 0 && timer.ctl.enabled() && timer.ctl.cascade() {
            let (_, parent_ovf) = self.eval_timer_with_cascade(id - 1, now);
            if parent_ovf > 0 {
                Timer::advance_counter_with_overflows(timer.data, timer.initial_data, parent_ovf)
            } else {
                (timer.data, 0)
            }
        } else {
            timer.eval_at(now)
        }
    }

    #[inline]
    fn read_timer_data(&self, id: usize, sched: &Scheduler) -> u16 {
        self.eval_timer_with_cascade(id, sched.timestamp()).0
    }

    pub fn handle_read(&mut self, io_addr: u32, sched: &Scheduler) -> u16 {
        match io_addr {
            REG_TM0CNT_H => self.timers[0].ctl.0,
            REG_TM1CNT_H => self.timers[1].ctl.0,
            REG_TM2CNT_H => self.timers[2].ctl.0,
            REG_TM3CNT_H => self.timers[3].ctl.0,
            REG_TM0CNT_L => self.read_timer_data(0, sched),
            REG_TM1CNT_L => self.read_timer_data(1, sched),
            REG_TM2CNT_L => self.read_timer_data(2, sched),
            REG_TM3CNT_L => self.read_timer_data(3, sched),
            _ => unreachable!(),
        }
    }

    pub fn handle_write(&mut self, io_addr: u32, value: u16, sched: &mut Scheduler) {
        let now = sched.timestamp();
        match io_addr {
            REG_TM0CNT_L => {
                self.flush_overdue(0, now, sched);
                self.timers[0].initial_data = value;
            }
            REG_TM0CNT_H => self.write_timer_ctl(0, value, sched),

            REG_TM1CNT_L => {
                self.flush_overdue(1, now, sched);
                self.timers[1].initial_data = value;
            }
            REG_TM1CNT_H => self.write_timer_ctl(1, value, sched),

            REG_TM2CNT_L => {
                self.flush_overdue(2, now, sched);
                self.timers[2].initial_data = value;
            }
            REG_TM2CNT_H => self.write_timer_ctl(2, value, sched),

            REG_TM3CNT_L => {
                self.flush_overdue(3, now, sched);
                self.timers[3].initial_data = value;
            }
            REG_TM3CNT_H => self.write_timer_ctl(3, value, sched),
            _ => unreachable!(),
        }
    }
}

bitfield! {
    #[derive(Serialize, Deserialize, Clone, Default)]
    pub struct TimerCtl(u16);
    impl Debug;
    u16;
    prescalar, _ : 1, 0;
    cascade, _ : 2;
    irq_enabled, _ : 6;
    enabled, set_enabled : 7;
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::rc::Rc;

    use super::*;
    use crate::interrupt::IrqBitmask;

    #[test]
    fn test_timer_sync_and_overflow_across_usize_max() {
        let irq_flags = Rc::new(Cell::new(IrqBitmask(0)));
        let mut sched = Scheduler::new();
        let mut timers = Timers::new(irq_flags.clone());
        let mut dmac = DmaController::new(irq_flags.clone());
        let mut apu = SoundController::new(&mut sched, 48_000.0);

        // Start 1,000 cycles below usize::MAX
        let start = usize::MAX - 999;
        sched.update(start);

        // Reload = 0xF800 => 0x0800 (2,048) cycles to overflow, wrapping past 0
        timers.handle_write(REG_TM0CNT_L, 0xF800, &mut sched);
        timers.handle_write(REG_TM0CNT_H, 0x00C0, &mut sched); // enable + IRQ, prescaler /1

        // Advance 1,500 cycles (timestamp wraps to 500, before overflow at 1,050 including 2-cycle startup delay)
        sched.update(1_500);
        assert_eq!(sched.timestamp(), 500);
        let expected_after_1500 = 0xF800 + (1_500 - TIMER_ENABLE_DELAY) as u16;
        assert_eq!(
            timers.handle_read(REG_TM0CNT_L, &sched),
            expected_after_1500
        );
        // Repeated read at the same timestamp must NOT double-count elapsed cycles
        assert_eq!(
            timers.handle_read(REG_TM0CNT_L, &sched),
            expected_after_1500
        );

        // Fire the overflow event at start.wrapping_add(TIMER_ENABLE_DELAY + 2_048) (wrapped past 0)
        let overflow_time = start.wrapping_add(TIMER_ENABLE_DELAY + 2_048);
        assert_eq!(overflow_time, 1_050);
        let (next_ev, next_delay) =
            timers.handle_overflow_event(0, overflow_time, &mut apu, &mut dmac);
        assert_eq!(next_ev, EventType::TimerOverflow(0));
        assert_eq!(next_delay, 2_048);
        assert!(irq_flags.get().Timer0_Overflow());
        assert_eq!(timers[0].data, 0xF800);

        // Disabled timer sitting across a wrap must keep its latched counter value untouched
        timers.handle_write(REG_TM1CNT_L, 0x1234, &mut sched);
        timers.handle_write(REG_TM1CNT_H, 0x0080, &mut sched); // 0 -> 1 loads 0x1234
        timers.handle_write(REG_TM1CNT_H, 0x0000, &mut sched); // 1 -> 0 latches counter before delay expires
        sched.update(usize::MAX - sched.timestamp() + 100);
        assert_eq!(timers.handle_read(REG_TM1CNT_L, &sched), 0x1234);
    }
}
