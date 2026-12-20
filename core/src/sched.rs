use std::cmp::Ordering;
use std::collections::BinaryHeap;

use serde::{Deserialize, Serialize};

const NUM_EVENTS: usize = 32;

#[repr(u32)]
#[derive(Serialize, Deserialize, Debug, Ord, PartialOrd, PartialEq, Eq, Copy, Clone)]
pub enum GpuEvent {
    HDraw,
    HBlank,
    VBlankHDraw,
    VBlankHBlank,
}

#[repr(u32)]
#[derive(Serialize, Deserialize, Debug, Ord, PartialOrd, PartialEq, Eq, Copy, Clone)]
pub enum ApuEvent {
    Sample,
}

#[repr(u32)]
#[derive(Serialize, Deserialize, Debug, Ord, PartialOrd, PartialEq, Eq, Copy, Clone)]
pub enum EventType {
    RunLimitReached,
    Gpu(GpuEvent),
    Apu(ApuEvent),
    DmaActivateChannel(usize),
    TimerOverflow(usize),
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Event {
    typ: EventType,
    /// Timestamp in cycles
    time: u64,
}

impl Event {
    pub fn new(typ: EventType, time: u64) -> Event {
        Event { typ, time }
    }

    #[inline]
    fn get_type(&self) -> EventType {
        self.typ
    }
}

/// Future event is an event to be scheduled in x cycles from now
pub type FutureEvent = (EventType, u64);

impl Ord for Event {
    #[inline]
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .time
            .cmp(&self.time)
            .then_with(|| other.typ.cmp(&self.typ))
    }
}

impl PartialOrd for Event {
    #[inline]
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Event scheduler for cycle aware components.
/// Owned directly by `SysBus` and passed by `&Scheduler` / `&mut Scheduler` to event-generating components.
/// Each event generator software component can call `Scheduler::schedule` to generate an event later in the emulation.
/// The scheduler should be updated for each increment in CPU cycles.
///
/// The main emulation loop can then call `Scheduler::pop_pending_event` to handle the events.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Scheduler {
    timestamp: u64,
    events: BinaryHeap<Event>,
}

impl Default for Scheduler {
    fn default() -> Self {
        Self {
            timestamp: 0,
            events: BinaryHeap::with_capacity(NUM_EVENTS),
        }
    }
}

impl Scheduler {
    pub fn new() -> Self {
        Self::default()
    }

    #[inline]
    #[allow(unused)]
    pub fn num_pending_events(&self) -> usize {
        self.events.len()
    }

    #[inline]
    #[allow(unused)]
    pub fn peek_next(&self) -> Option<EventType> {
        self.events.peek().map(|e| e.typ)
    }

    #[inline]
    pub fn peek_next_with_time(&self) -> Option<(EventType, u64)> {
        self.events.peek().map(|e| (e.typ, e.time))
    }

    /// Schedule an event to be executed in `when` cycles from now
    pub fn schedule(&mut self, event: FutureEvent) {
        let (typ, when) = event;
        let event = Event::new(typ, self.timestamp + when);
        self.events.push(event);
    }

    /// Schedule an event to be executed at an exact timestamp, can be used to schedule "past" events.
    pub fn schedule_at(&mut self, event_typ: EventType, timestamp: u64) {
        self.events.push(Event::new(event_typ, timestamp));
    }

    /// Cancel all events with type `typ`
    /// This method is rather expansive to call since we are reallocating the entire event tree
    pub fn cancel_pending(&mut self, typ: EventType) {
        let mut new_events = BinaryHeap::with_capacity(NUM_EVENTS);
        self.events
            .iter()
            .filter(|e| e.typ != typ)
            .for_each(|e| new_events.push(e.clone()));
        self.events = new_events;
    }

    /// Updates the scheduler timestamp
    #[inline]
    pub fn update(&mut self, cycles: u64) {
        self.timestamp += cycles;
    }

    pub fn pop_pending_event(&mut self) -> Option<(EventType, u64)> {
        if let Some(event) = self.events.peek() {
            if self.timestamp >= event.time {
                // remove the event
                let event = self.events.pop().unwrap_or_else(|| unreachable!());
                Some((event.get_type(), event.time))
            } else {
                None
            }
        } else {
            None
        }
    }

    #[inline]
    pub fn fast_forward_to_next(&mut self) {
        self.timestamp += self.get_cycles_to_next_event();
    }

    #[inline]
    pub fn get_cycles_to_next_event(&self) -> u64 {
        if let Some(event) = self.events.peek() {
            event.time.saturating_sub(self.timestamp)
        } else {
            0
        }
    }

    #[inline]
    /// Safety - Onyl safe to call when we know the event queue is not empty
    pub unsafe fn timestamp_of_next_event_unchecked(&self) -> u64 {
        self.events
            .peek()
            .unwrap_or_else(|| unsafe { std::hint::unreachable_unchecked() })
            .time
    }

    #[inline]
    pub fn timestamp(&self) -> u64 {
        self.timestamp
    }

    #[allow(unused)]
    fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    pub fn measure_cycles<F: FnMut()>(&mut self, mut f: F) -> u64 {
        let start = self.timestamp;
        f();
        self.timestamp.saturating_sub(start)
    }
}

#[cfg(test)]
mod test {

    use super::*;

    /// Example struct owning a `Scheduler` directly alongside its own state
    struct Holder {
        sched: Scheduler,
        event_bitmask: u32,
    }

    const BIT_GPU_VBLANKHDRAW: u32 = 1 << 0;
    const BIT_DMA_CH0: u32 = 1 << 1;
    const BIT_DMA_CH1: u32 = 1 << 2;
    const BIT_TIMER0: u32 = 1 << 3;
    const BIT_APU_SAMPLE: u32 = 1 << 4;

    #[inline]
    fn get_event_bit(e: EventType) -> u32 {
        match e {
            EventType::Gpu(GpuEvent::VBlankHDraw) => BIT_GPU_VBLANKHDRAW,
            EventType::DmaActivateChannel(0) => BIT_DMA_CH0,
            EventType::DmaActivateChannel(1) => BIT_DMA_CH1,
            EventType::TimerOverflow(0) => BIT_TIMER0,
            EventType::Apu(ApuEvent::Sample) => BIT_APU_SAMPLE,
            _ => unimplemented!("unsupported event for this test"),
        }
    }

    impl Holder {
        fn new() -> Holder {
            Holder {
                sched: Scheduler::new(),
                event_bitmask: 0,
            }
        }

        fn is_event_done(&self, e: EventType) -> bool {
            (self.event_bitmask & get_event_bit(e)) != 0
        }
        fn handle_event(&mut self, e: EventType, extra_cycles: u64) {
            println!("[holder] got event {:?} extra_cycles {}", e, extra_cycles);
            self.event_bitmask |= get_event_bit(e);
        }
    }

    #[test]
    fn test_scheduler_ordering() {
        let mut holder = Holder::new();
        holder
            .sched
            .schedule((EventType::Gpu(GpuEvent::VBlankHDraw), 240));
        holder
            .sched
            .schedule((EventType::DmaActivateChannel(0), 60));
        holder
            .sched
            .schedule((EventType::Apu(ApuEvent::Sample), 512));
        holder
            .sched
            .schedule((EventType::DmaActivateChannel(1), 13));
        holder.sched.schedule((EventType::TimerOverflow(0), 72));

        assert_eq!(
            holder.sched.events.pop(),
            Some(Event::new(EventType::DmaActivateChannel(1), 13))
        );
    }

    #[test]
    fn test_scheduler() {
        let mut holder = Holder::new();

        holder
            .sched
            .schedule((EventType::Gpu(GpuEvent::VBlankHDraw), 240));
        holder
            .sched
            .schedule((EventType::DmaActivateChannel(0), 60));
        holder
            .sched
            .schedule((EventType::Apu(ApuEvent::Sample), 512));
        holder
            .sched
            .schedule((EventType::DmaActivateChannel(1), 13));
        holder.sched.schedule((EventType::TimerOverflow(0), 72));

        println!("all events");
        for e in holder.sched.events.iter() {
            let typ = e.get_type();
            println!("{:?}", typ);
        }

        macro_rules! run_for {
            ($cycles:expr) => {
                println!("running the scheduler for {} cycles", $cycles);
                holder.sched.update($cycles);
                while let Some((event, cycles_late)) = holder.sched.pop_pending_event() {
                    holder.handle_event(event, cycles_late);
                }
                if !holder.sched.is_empty() {
                    println!(
                        "cycles for next event: {}",
                        holder.sched.get_cycles_to_next_event()
                    );
                }
            };
        }

        run_for!(100);

        println!("{:?}", holder.sched);
        assert!(holder.is_event_done(EventType::DmaActivateChannel(0)));
        assert!(holder.is_event_done(EventType::DmaActivateChannel(1)));
        assert!(holder.is_event_done(EventType::TimerOverflow(0)));
        assert!(!holder.is_event_done(EventType::Apu(ApuEvent::Sample)));
        assert!(!holder.is_event_done(EventType::Gpu(GpuEvent::VBlankHDraw)));

        run_for!(100);

        assert!(!holder.is_event_done(EventType::Gpu(GpuEvent::VBlankHDraw)));
        assert!(!holder.is_event_done(EventType::Apu(ApuEvent::Sample)));

        run_for!(100);

        assert!(holder.is_event_done(EventType::Gpu(GpuEvent::VBlankHDraw)));
        assert!(!holder.is_event_done(EventType::Apu(ApuEvent::Sample)));

        run_for!(211);

        assert!(!holder.is_event_done(EventType::Apu(ApuEvent::Sample)));

        run_for!(1);

        assert!(holder.is_event_done(EventType::Apu(ApuEvent::Sample)));

        println!("all events (holder)");
        for e in holder.sched.events.iter() {
            let typ = e.get_type();
            println!("{:?}", typ);
        }
    }

    #[test]
    fn test_scheduler_crosses_u32_max() {
        let mut sched = Scheduler::new();
        // Exact frame-15290 timestamp right below u32::MAX (4_294_967_295)
        let base: u64 = 15_290 * 280_896;
        sched.update(base + 2);
        assert!(sched.timestamp() < u32::MAX as u64);

        let limit = sched.timestamp() + 280_896;
        assert!(limit > u32::MAX as u64);
        sched.schedule_at(EventType::RunLimitReached, limit);
        sched.schedule((EventType::Gpu(GpuEvent::VBlankHBlank), 100));

        // GPU event must fire before RunLimitReached across the 32-bit boundary
        assert_eq!(sched.pop_pending_event(), None);
        assert_eq!(sched.get_cycles_to_next_event(), 100);
        sched.fast_forward_to_next();
        assert_eq!(
            sched.pop_pending_event(),
            Some((EventType::Gpu(GpuEvent::VBlankHBlank), base + 102))
        );

        // RunLimitReached fires strictly above u32::MAX
        sched.fast_forward_to_next();
        assert_eq!(sched.timestamp(), limit);
        assert_eq!(
            sched.pop_pending_event(),
            Some((EventType::RunLimitReached, limit))
        );
    }
}
