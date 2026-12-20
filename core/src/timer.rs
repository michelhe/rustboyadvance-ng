use super::dma::DmaController;
use super::interrupt::{self, Interrupt, InterruptConnect, SharedInterruptFlags};
use super::iodev::consts::*;
use super::sched::{EventType, FutureEvent, Scheduler};
use super::sound::SoundController;

use num::FromPrimitive;
use serde::{Deserialize, Serialize};

const SHIFT_LUT: [usize; 4] = [0, 6, 8, 10];

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Timer {
    // registers
    pub ctl: TimerCtl,
    pub data: u16,
    pub initial_data: u16,

    start_time: usize,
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
            is_scheduled: false,
        }
    }

    #[inline]
    fn ticks_to_overflow(&self) -> u32 {
        0x1_0000 - (self.data as u32)
    }

    #[inline]
    fn sync_timer_data(&mut self, timestamp: usize) {
        let elapsed = timestamp.wrapping_sub(self.start_time) as isize;
        if elapsed > 0 {
            let ticks_passed = (elapsed as usize) >> self.prescalar_shift;
            self.data = self.data.wrapping_add(ticks_passed as u16);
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

    /// increments the timer with an amount of ticks
    /// returns the number of times it overflowed
    fn update(&mut self, ticks: usize) -> usize {
        let mut ticks = ticks as u32;
        let mut num_overflows = 0;

        let ticks_remaining = self.ticks_to_overflow();

        if ticks >= ticks_remaining {
            num_overflows += 1;
            ticks -= ticks_remaining;
            self.data = self.initial_data;

            let ticks_remaining = self.ticks_to_overflow();
            num_overflows += ticks / ticks_remaining;
            ticks %= ticks_remaining;

            if self.ctl.irq_enabled() {
                interrupt::signal_irq(&self.interrupt_flags, self.irq);
            }
        }

        self.data += ticks as u16;

        num_overflows as usize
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

    fn prepare_next_overflow_event(&mut self, id: usize, start_time: usize) -> FutureEvent {
        let timer = &mut self.timers[id];
        timer.is_scheduled = true;
        timer.start_time = start_time;
        let cycles = (timer.ticks_to_overflow() as usize) << timer.prescalar_shift;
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
            if next_timer.ctl.cascade() && next_timer.update(1) > 0 {
                self.handle_timer_overflow(next_timer_id, apu, dmac);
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

    pub fn write_timer_ctl(&mut self, id: usize, value: u16, sched: &mut Scheduler) {
        let timer = &mut self.timers[id];
        let new_ctl = TimerCtl(value);
        #[cfg(feature = "debugger")]
        let old_enabled = timer.ctl.enabled();
        let new_enabled = new_ctl.enabled();
        let cascade = new_ctl.cascade();
        timer.prescalar_shift = SHIFT_LUT[new_ctl.prescalar() as usize];
        timer.ctl = new_ctl;
        if new_enabled && !cascade {
            self.running_timers |= 1 << id;
            self.cancel_timer_event(id, sched);
            sched.schedule(self.prepare_next_overflow_event(id, sched.timestamp()));
        } else {
            self.running_timers &= !(1 << id);
            self.cancel_timer_event(id, sched);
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

    #[inline]
    fn read_timer_data(&mut self, id: usize, sched: &Scheduler) -> u16 {
        let timer = &mut self.timers[id];
        if timer.is_scheduled {
            // this timer is controlled by the sched so we need to manually calculate
            // the current value of the counter
            timer.sync_timer_data(sched.timestamp());
        }

        timer.data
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
        match io_addr {
            REG_TM0CNT_L => {
                self.timers[0].data = value;
                self.timers[0].initial_data = value;
            }
            REG_TM0CNT_H => self.write_timer_ctl(0, value, sched),

            REG_TM1CNT_L => {
                self.timers[1].data = value;
                self.timers[1].initial_data = value;
            }
            REG_TM1CNT_H => self.write_timer_ctl(1, value, sched),

            REG_TM2CNT_L => {
                self.timers[2].data = value;
                self.timers[2].initial_data = value;
            }
            REG_TM2CNT_H => self.write_timer_ctl(2, value, sched),

            REG_TM3CNT_L => {
                self.timers[3].data = value;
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

        // Advance 1,500 cycles (timestamp wraps to 500, before overflow at 1,048)
        sched.update(1_500);
        assert_eq!(sched.timestamp(), 500);
        assert_eq!(timers.handle_read(REG_TM0CNT_L, &sched), 0xF800 + 1_500);

        // Fire the overflow event at start.wrapping_add(2_048) (wrapped past 0)
        let overflow_time = start.wrapping_add(2_048);
        assert_eq!(overflow_time, 1_048);
        let (next_ev, next_delay) =
            timers.handle_overflow_event(0, overflow_time, &mut apu, &mut dmac);
        assert_eq!(next_ev, EventType::TimerOverflow(0));
        assert_eq!(next_delay, 2_048);
        assert!(irq_flags.get().Timer0_Overflow());
        assert_eq!(timers[0].data, 0xF800);

        // Disabled timer sitting across a wrap must keep its counter value untouched
        timers.handle_write(REG_TM1CNT_L, 0x1234, &mut sched);
        timers.handle_write(REG_TM1CNT_H, 0x0000, &mut sched);
        sched.update(usize::MAX - sched.timestamp() + 100);
        assert_eq!(timers.handle_read(REG_TM1CNT_L, &sched), 0x1234);
    }
}
