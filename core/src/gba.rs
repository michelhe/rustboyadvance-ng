/// Struct containing everything
use std::cell::Cell;
use std::rc::Rc;

use bincode;
use serde::{Deserialize, Serialize};

use crate::gdb_support::{DebuggerRequestHandler, gdb_thread::start_gdb_server_thread};

use super::cartridge::Cartridge;
use super::dma::DmaController;
use super::gpu::*;
use super::interrupt::*;
use super::iodev::*;
use super::sched::{EventType, Scheduler, SchedulerConnect, SharedScheduler};
use super::sound::SoundController;
use super::sysbus::SysBus;
use super::timer::Timers;

use super::sound::interface::DynAudioInterface;

use arm7tdmi::{self, Arm7tdmiCore};
use rustboyadvance_utils::Shared;

pub const CONFIG: bincode::config::Configuration<
    bincode::config::LittleEndian,
    bincode::config::Fixint,
> = bincode::config::legacy();

pub struct GameBoyAdvance {
    pub cpu: Box<Arm7tdmiCore<SysBus>>,
    pub(crate) sysbus: Shared<SysBus>,
    pub(crate) io_devs: Shared<IoDevices>,
    pub(crate) scheduler: SharedScheduler,
    interrupt_flags: SharedInterruptFlags,
    audio_interface: DynAudioInterface,
    overshoot: usize,
    pub(crate) debugger: Option<DebuggerRequestHandler>,
}

#[derive(Serialize, Deserialize)]
struct SaveState {
    scheduler: Scheduler,
    io_devs: IoDevices,
    cartridge: Cartridge,
    ewram: Box<[u8]>,
    iwram: Box<[u8]>,
    interrupt_flags: u16,
    cpu_state: arm7tdmi::SavedCpuState,
    overshoot: u64,
    bios_last_opcode: u32,
}

#[derive(Debug, PartialEq)]
pub(crate) enum BusMaster {
    Dma,
    Cpu,
}

/// Checks if the bios provided is the real one
fn check_real_bios(bios: &[u8]) -> bool {
    use sha2::{Digest, Sha256};

    let mut hasher = Sha256::new();
    hasher.update(bios);
    let digest = hasher.finalize();

    let expected_hash = hex!("fd2547724b505f487e6dcb29ec2ecff3af35a841a77ab2e85fd87350abd36570");

    digest.as_slice() == &expected_hash[..]
}

impl GameBoyAdvance {
    pub fn new(
        bios_rom: Box<[u8]>,
        gamepak: Cartridge,
        audio_interface: DynAudioInterface,
    ) -> GameBoyAdvance {
        // Warn the user if the bios is not the real one
        match check_real_bios(&bios_rom) {
            true => info!("Verified bios rom"),
            false => warn!("This is not the real bios rom, some games may not be compatible"),
        };

        let interrupt_flags = Rc::new(Cell::new(IrqBitmask(0)));
        let mut scheduler = Scheduler::new_shared();

        let intc = InterruptController::new(interrupt_flags.clone());
        let gpu = Box::new(Gpu::new(&mut scheduler, interrupt_flags.clone()));
        let dmac = DmaController::new(interrupt_flags.clone());
        let timers = Timers::new(interrupt_flags.clone());
        let sound_controller = Box::new(SoundController::new(
            &mut scheduler,
            audio_interface.get_sample_rate() as f32,
        ));
        let io_devs = Shared::new(IoDevices::new(
            intc,
            gpu,
            dmac,
            timers,
            sound_controller,
            scheduler.clone(),
        ));
        let sysbus = Shared::new(SysBus::new(
            scheduler.clone(),
            io_devs.clone(),
            bios_rom,
            gamepak,
        ));

        // Dynarec is opt-in: callers that want it call
        // gba.cpu.enable_dynarec() after GameBoyAdvance::new. Leaving it
        // off by default because on pokeemerald the PGO-optimized cached
        // interpreter currently beats the compiled dispatch path end to
        // end (the per-block fetch_n trampoline + extern C call overhead
        // eats more than the compiled body saves on short blocks). The
        // infrastructure is live and gba tests + differential unit tests
        // all pass under --features dynarec so integration stays shippable.
        let cpu = Box::new(Arm7tdmiCore::new(sysbus.clone()));

        GameBoyAdvance {
            cpu,
            sysbus,
            io_devs,
            audio_interface,
            scheduler,
            interrupt_flags,
            overshoot: 0,
            debugger: None,
        }
    }

    pub fn from_saved_state(
        savestate: &[u8],
        bios: Box<[u8]>,
        rom: Box<[u8]>,
        audio_interface: DynAudioInterface,
    ) -> Result<GameBoyAdvance, bincode::error::DecodeError> {
        let (decoded, _n): (Box<SaveState>, usize) =
            bincode::serde::borrow_decode_from_slice(savestate, CONFIG)?;

        let interrupts = Rc::new(Cell::new(IrqBitmask(decoded.interrupt_flags)));
        let scheduler = decoded.scheduler.make_shared();
        let mut io_devs = Shared::new(decoded.io_devs);
        io_devs.gpu.sync_front_buffer();
        let mut cartridge = decoded.cartridge;
        cartridge.set_rom_bytes(rom);
        io_devs.connect_irq(interrupts.clone());
        io_devs.connect_scheduler(scheduler.clone());
        let mut sysbus = Shared::new(SysBus::new_with_memories(
            scheduler.clone(),
            io_devs.clone(),
            cartridge,
            bios,
            decoded.ewram,
            decoded.iwram,
        ));
        sysbus.bios.set_last_opcode(decoded.bios_last_opcode);
        let arm7tdmi = Box::new(Arm7tdmiCore::from_saved_state(
            sysbus.clone(),
            decoded.cpu_state,
        ));

        Ok(GameBoyAdvance {
            cpu: arm7tdmi,
            sysbus,
            io_devs,
            interrupt_flags: interrupts,
            audio_interface,
            scheduler,
            overshoot: decoded.overshoot as usize,
            debugger: None,
        })
    }

    pub fn save_state(&self) -> Result<Vec<u8>, bincode::error::EncodeError> {
        let s = SaveState {
            cpu_state: self.cpu.save_state(),
            io_devs: self.io_devs.clone_inner(),
            cartridge: self.sysbus.cartridge.thin_copy(),
            iwram: Box::from(self.sysbus.get_iwram()),
            ewram: Box::from(self.sysbus.get_ewram()),
            interrupt_flags: self.interrupt_flags.get().value(),
            scheduler: self.scheduler.clone_inner(),
            overshoot: self.overshoot as u64,
            bios_last_opcode: self.sysbus.bios.last_opcode(),
        };

        bincode::serde::encode_to_vec(&s, CONFIG)
    }

    pub fn restore_state(&mut self, bytes: &[u8]) -> Result<(), bincode::error::DecodeError> {
        let (decoded, _n): (Box<SaveState>, usize) =
            bincode::serde::borrow_decode_from_slice(bytes, CONFIG)?;

        self.cpu.restore_state(decoded.cpu_state);
        self.scheduler = Scheduler::make_shared(decoded.scheduler);
        self.interrupt_flags = Rc::new(Cell::new(IrqBitmask(decoded.interrupt_flags)));
        self.io_devs = Shared::new(decoded.io_devs);
        self.io_devs.gpu.sync_front_buffer();
        // Restore memory state
        self.cpu.set_memory_interface(self.sysbus.clone());
        self.sysbus.set_iwram(decoded.iwram);
        self.sysbus.set_ewram(decoded.ewram);
        self.sysbus.bios.set_last_opcode(decoded.bios_last_opcode);
        // Redistribute shared pointers (attach new io_devs before connecting scheduler)
        self.io_devs.connect_irq(self.interrupt_flags.clone());
        self.sysbus.set_io_devices(self.io_devs.clone());
        self.sysbus.connect_scheduler(self.scheduler.clone());
        self.sysbus.on_waitcnt_written(self.io_devs.waitcnt);
        self.sysbus.cartridge.update_from(decoded.cartridge);
        self.overshoot = decoded.overshoot as usize;

        Ok(())
    }

    pub fn get_game_title(&self) -> String {
        self.sysbus.cartridge.header.game_title.clone()
    }

    pub fn get_game_code(&self) -> String {
        self.sysbus.cartridge.header.game_code.clone()
    }

    #[inline]
    pub fn get_key_state(&mut self) -> &u16 {
        &self.sysbus.io.keyinput
    }

    #[inline]
    pub fn get_key_state_mut(&mut self) -> &mut u16 {
        &mut self.sysbus.io.keyinput
    }

    /// Emulated-cycle count since power-on. Advances monotonically with each
    /// memory access. Used by the input record/replay harness to time inputs
    /// to the emulator's own clock (deterministic across hosts) rather than
    /// wall time (which varies with interpreter speed).
    #[inline]
    pub fn cycles(&self) -> usize {
        self.scheduler.timestamp()
    }

    /// Advance the emulation for one frame worth of time
    pub fn frame(&mut self) {
        let cycles_to_run = CYCLES_FULL_REFRESH.saturating_sub(self.overshoot);
        let cycles_ran = self.run::<false>(cycles_to_run);
        self.overshoot = cycles_ran.saturating_sub(cycles_to_run);
    }

    /// like frame() but stop if a breakpoint is reached
    fn frame_interruptible(&mut self) {
        let cycles_to_run = CYCLES_FULL_REFRESH.saturating_sub(self.overshoot);
        let cycles_ran = self.run::<true>(cycles_to_run);
        self.overshoot = cycles_ran.saturating_sub(cycles_to_run);
    }

    pub fn start_gdbserver(&mut self, port: u16) {
        if self.is_debugger_attached() {
            warn!("debugger already attached!");
        } else {
            match start_gdb_server_thread(self, port) {
                Ok(debugger) => {
                    info!("attached to the debugger, have fun!");
                    self.debugger = Some(debugger)
                }
                Err(e) => {
                    error!("failed to start the debugger: {:?}", e);
                }
            }
        }
    }

    #[inline]
    pub fn is_debugger_attached(&self) -> bool {
        self.debugger.is_some()
    }

    /// Recv & handle messages from the debugger, and return if we are stopped or not
    pub fn debugger_run(&mut self) {
        let debugger = self.debugger.take().expect("debugger should be None here");
        self.debugger = debugger.handle_incoming_requests(self);
        self.frame_interruptible();
    }

    #[cfg(feature = "debugger")]
    pub fn step_debugger(&mut self) -> Option<u32> {
        self.single_step();
        self.check_breakpoint()
    }

    #[cfg(feature = "debugger")]
    pub fn key_poll(&mut self) {
        //TODO
    }

    #[inline]
    pub(crate) fn dma_step(&mut self) {
        self.sysbus.set_dma_cpu_state(self.cpu.bus_state());
        DmaController::perform_work(&mut self.sysbus);
    }

    #[inline]
    pub(crate) fn cpu_interrupt(&mut self) {
        self.cpu.irq();
        self.io_devs.haltcnt = HaltState::Running; // Clear out from low power mode
    }

    #[inline]
    fn cpu_step(&mut self) {
        if self.io_devs.intc.irq_pending() {
            self.cpu_interrupt();
        }
        #[cfg(feature = "cached_interp")]
        self.cpu.step_block();
        #[cfg(not(feature = "cached_interp"))]
        self.cpu.step();
    }

    #[inline]
    pub(crate) fn get_bus_master(&mut self) -> Option<BusMaster> {
        match (self.io_devs.dmac.is_active(), self.io_devs.haltcnt) {
            (true, _) => Some(BusMaster::Dma),
            (false, HaltState::Running) => Some(BusMaster::Cpu),
            (false, HaltState::Halt) => None,
        }
    }

    #[inline]
    pub(crate) fn single_step(&mut self) {
        // 3 Options:
        // 1. DMA is active - thus CPU is blocked
        // 2. DMA inactive and halt state is RUN - CPU can run
        // 3. DMA inactive and halt state is HALT - CPU is blocked
        match self.get_bus_master() {
            Some(BusMaster::Dma) => self.dma_step(),
            Some(BusMaster::Cpu) => self.cpu_step(),
            None => {
                // Halt mode - system is in a low-power mode, only (IE and IF) can release CPU from this state.
                if self.io_devs.intc.irq_pending() {
                    self.cpu_interrupt();
                } else {
                    // Fast-forward to next pending HW event so we don't waste time idle-looping when we know the only way
                    // To get out of Halt mode is through an interrupt.
                    self.scheduler.fast_forward_to_next();
                }
            }
        }
    }

    /// Runs the emulation for a given amount of cycles
    /// @return number of cycle actually ran
    #[inline]
    pub(super) fn run<const CHECK_BREAKPOINTS: bool>(&mut self, cycles_to_run: usize) -> usize {
        let start_time = self.scheduler.timestamp();
        let end_time = start_time + cycles_to_run;

        // Register an event to mark the end of this run
        self.scheduler
            .schedule_at(EventType::RunLimitReached, end_time);

        'running: loop {
            // The tricky part is to avoid unnecessary calls for Scheduler::handle_events,
            // performance-wise it would be best to run as many cycles as fast as possible while we know there are no pending events.
            // Safety: Since we pushed a RunLimitReached event, we know this check has a hard limit
            while self.scheduler.timestamp()
                <= unsafe { self.scheduler.timestamp_of_next_event_unchecked() }
            {
                self.single_step();
                if CHECK_BREAKPOINTS && let Some(bp) = self.cpu.check_breakpoint() {
                    debug!("Arm7tdmi breakpoint hit 0x{:08x}", bp);
                    self.scheduler.cancel_pending(EventType::RunLimitReached);
                    let _ = self.handle_events();
                    if let Some(debugger) = &mut self.debugger {
                        debugger.notify_breakpoint(bp);
                    }
                    break 'running;
                }
            }

            if self.handle_events() {
                break 'running;
            }
        }

        self.scheduler.timestamp() - start_time
    }

    /// Handle all pending scheduler events and return if run limit was reached.
    #[inline]
    pub(super) fn handle_events(&mut self) -> bool {
        while let Some((event, event_time)) = self.scheduler.pop_pending_event() {
            // Since we only examine the scheduler queue every so often, most events will be handled late by a few cycles.
            // We sacrifice accuricy in favor of performance, otherwise we would have to check the event queue
            // every cpu cycle, where in 99% of cases it will always be empty.
            let new_event = match event {
                EventType::RunLimitReached => {
                    // If we have pending events, we handle by the next frame.
                    return true;
                }
                EventType::DmaActivateChannel(channel_id) => {
                    self.io_devs.dmac.activate_channel(channel_id);
                    None
                }
                EventType::TimerOverflow(channel_id) => {
                    let io = &mut (*self.io_devs);
                    let timers = &mut io.timers;
                    let dmac = &mut io.dmac;
                    let apu = &mut io.sound;
                    Some(timers.handle_overflow_event(channel_id, event_time, apu, dmac))
                }
                EventType::Gpu(gpu_event) => {
                    let io = &mut (*self.io_devs);
                    Some(io.gpu.on_event(gpu_event, &mut io.dmac))
                }
                EventType::Apu(event) => Some(
                    self.io_devs
                        .sound
                        .on_event(event, &mut self.audio_interface),
                ),
            };
            if let Some((new_event, when)) = new_event {
                // We schedule events added by event handlers relative to the handled event time
                self.scheduler.schedule_at(new_event, event_time + when)
            }
        }
        false
    }

    pub fn skip_bios(&mut self) {
        self.cpu.banks.gpr_banked_r13[0] = 0x0300_7f00; // USR/SYS
        self.cpu.banks.gpr_banked_r13[1] = 0x0300_7f00; // FIQ
        self.cpu.banks.gpr_banked_r13[2] = 0x0300_7fa0; // IRQ
        self.cpu.banks.gpr_banked_r13[3] = 0x0300_7fe0; // SVC
        self.cpu.banks.gpr_banked_r13[4] = 0x0300_7f00; // ABT
        self.cpu.banks.gpr_banked_r13[5] = 0x0300_7f00; // UND
        self.cpu.gpr[13] = 0x0300_7f00;
        self.cpu.pc = 0x0800_0000;
        self.cpu.cpsr.set(0x5f);
        self.sysbus.io.gpu.skip_bios();
    }

    #[cfg(feature = "debugger")]
    pub fn add_breakpoint(&mut self, addr: u32) -> Option<usize> {
        let breakpoints = &mut self.cpu.dbg.breakpoints;
        if !breakpoints.contains(&addr) {
            let new_index = breakpoints.len();
            breakpoints.push(addr);
            Some(new_index)
        } else {
            None
        }
    }

    #[cfg(feature = "debugger")]
    pub fn check_breakpoint(&self) -> Option<u32> {
        let next_pc = self.cpu.get_next_pc();
        for bp in &self.cpu.dbg.breakpoints {
            if (*bp & !1) == next_pc {
                return Some(*bp);
            }
        }

        None
    }

    pub fn get_frame_buffer(&self) -> &[u32] {
        self.sysbus.io.gpu.get_frame_buffer()
    }

    pub fn get_iwram(&self) -> &[u8] {
        self.sysbus.get_iwram()
    }

    pub fn get_ewram(&self) -> &[u8] {
        self.sysbus.get_ewram()
    }

    pub fn get_vram(&self) -> &[u8] {
        &self.io_devs.gpu.vram
    }

    pub fn get_oam(&self) -> &[u8] {
        &self.io_devs.gpu.oam
    }

    pub fn get_palette_ram(&self) -> &[u8] {
        &self.io_devs.gpu.palette_ram
    }

    /// Reset the emulator
    pub fn soft_reset(&mut self) {
        self.cpu.reset();
    }

    pub fn has_backup(&self) -> bool {
        self.sysbus.cartridge.has_backup()
    }

    pub fn export_backup(&self) -> Option<Vec<u8>> {
        self.sysbus.cartridge.export_backup()
    }

    pub fn import_backup(&mut self, data: &[u8]) -> crate::GBAResult<()> {
        self.sysbus.cartridge.import_backup(data)
    }

    pub fn is_backup_dirty(&self) -> bool {
        self.sysbus.cartridge.is_backup_dirty()
    }

    pub fn clear_backup_dirty(&mut self) {
        self.sysbus.cartridge.clear_backup_dirty();
    }
}
