use super::Arm7tdmiCore;
use std::fmt;

pub type Addr = u32;

#[derive(Serialize, Deserialize, Debug, Copy, Clone, Default)]
pub enum MemoryAccess {
    #[default]
    NonSeq = 0,
    Seq,
}

impl fmt::Display for MemoryAccess {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}",
            match self {
                MemoryAccess::NonSeq => "N",
                MemoryAccess::Seq => "S",
            }
        )
    }
}

#[derive(Debug, PartialEq, Eq, Copy, Clone)]
#[repr(u8)]
pub enum MemoryAccessWidth {
    MemoryAccess8 = 0,
    MemoryAccess16,
    MemoryAccess32,
}

/// Snapshot of CPU state observable by the bus during a memory access
/// (used for BIOS read protection and open-bus reads without aliasing `&mut Arm7tdmiCore`).
#[derive(Clone, Copy, Debug, Default)]
pub struct CpuBusState {
    pub pc: u32,
    pub thumb: bool,
    pub decoded: u32,
    pub prefetched: u32,
}

/// A trait meant to abstract memory accesses and report the access type back to the user of the arm7tdmi::Arm7tdmiCore
///
/// ```ignore
/// struct Memory {
///     data: [u8; 0x4000]
/// }
///
/// impl MemoryInterface for Memory {
///     fn load_8(&mut self, addr: u32, access: MemoryAccess) {
///         debug!("CPU read {:?} cycle", access);
///         self.data[addr & 0x3fff]
///     }
///
///     fn store_8(&mut self, addr: u32, value: u8, access: MemoryAccess) {
///         debug!("CPU write {:?} cycle", access);
///         self.data[addr & 0x3fff] = value;
///     }
///
///     fn idle_cycle(&mut self) {
///         debug!("CPU idle cycle");
///     }
///
///     // implement rest of trait methods
/// }
///
/// let mem = Memory { ... };
/// let cpu = arm7tdmi::Arm7tdmiCore::new(mem);
/// ```
///
pub trait MemoryInterface {
    /// Read a byte
    fn load_8(&mut self, addr: u32, access: MemoryAccess) -> u8;
    /// Read a halfword
    fn load_16(&mut self, addr: u32, access: MemoryAccess) -> u16;
    /// Read a word
    fn load_32(&mut self, addr: u32, access: MemoryAccess) -> u32;

    /// Read a byte on behalf of the CPU with its current bus-visible state.
    #[inline]
    fn load_8_cpu(&mut self, addr: u32, access: MemoryAccess, _cpu: CpuBusState) -> u8 {
        self.load_8(addr, access)
    }
    /// Read a halfword on behalf of the CPU with its current bus-visible state.
    #[inline]
    fn load_16_cpu(&mut self, addr: u32, access: MemoryAccess, _cpu: CpuBusState) -> u16 {
        self.load_16(addr, access)
    }
    /// Read a word on behalf of the CPU with its current bus-visible state.
    #[inline]
    fn load_32_cpu(&mut self, addr: u32, access: MemoryAccess, _cpu: CpuBusState) -> u32 {
        self.load_32(addr, access)
    }

    /// Write a byte
    fn store_8(&mut self, addr: u32, value: u8, access: MemoryAccess);
    /// Write a halfword
    fn store_16(&mut self, addr: u32, value: u16, access: MemoryAccess);
    /// Write a word
    fn store_32(&mut self, addr: u32, value: u32, access: MemoryAccess);

    fn idle_cycle(&mut self);
}

impl<I: MemoryInterface> MemoryInterface for Arm7tdmiCore<I> {
    #[inline]
    fn load_8(&mut self, addr: u32, access: MemoryAccess) -> u8 {
        let cpu = self.bus_state();
        self.bus.load_8_cpu(addr, access, cpu)
    }

    #[inline]
    fn load_16(&mut self, addr: u32, access: MemoryAccess) -> u16 {
        let cpu = self.bus_state();
        self.bus.load_16_cpu(addr & !1, access, cpu)
    }

    #[inline]
    fn load_32(&mut self, addr: u32, access: MemoryAccess) -> u32 {
        let cpu = self.bus_state();
        self.bus.load_32_cpu(addr & !3, access, cpu)
    }

    #[inline]
    fn store_8(&mut self, addr: u32, value: u8, access: MemoryAccess) {
        self.bus.store_8(addr, value, access);
    }
    #[inline]
    fn store_16(&mut self, addr: u32, value: u16, access: MemoryAccess) {
        self.bus.store_16(addr & !1, value, access);
    }

    #[inline]
    fn store_32(&mut self, addr: u32, value: u32, access: MemoryAccess) {
        self.bus.store_32(addr & !3, value, access);
    }

    #[inline]
    fn idle_cycle(&mut self) {
        self.bus.idle_cycle();
    }
}

/// Implementation of memory access helpers
impl<I: MemoryInterface> Arm7tdmiCore<I> {
    #[inline]
    pub(super) fn store_aligned_32(&mut self, addr: Addr, value: u32, access: MemoryAccess) {
        self.store_32(addr & !0x3, value, access);
    }

    #[inline]
    pub(super) fn store_aligned_16(&mut self, addr: Addr, value: u16, access: MemoryAccess) {
        self.store_16(addr & !0x1, value, access);
    }

    /// Helper function for "ldr" instruction that handles misaligned addresses
    #[inline]
    pub(super) fn ldr_word(&mut self, addr: Addr, access: MemoryAccess) -> u32 {
        if addr & 0x3 != 0 {
            let rotation = (addr & 0x3) << 3;
            let value = self.load_32(addr & !0x3, access);
            value.rotate_right(rotation)
        } else {
            self.load_32(addr, access)
        }
    }

    /// Helper function for "ldrh" instruction that handles misaligned addresses
    #[inline]
    pub(super) fn ldr_half(&mut self, addr: Addr, access: MemoryAccess) -> u32 {
        if addr & 0x1 != 0 {
            let rotation = (addr & 0x1) << 3;
            let value = self.load_16(addr & !0x1, access);
            (value as u32).rotate_right(rotation)
        } else {
            self.load_16(addr, access) as u32
        }
    }

    /// Helper function for "ldrsh" instruction that handles misaligned addresses
    #[inline]
    pub(super) fn ldr_sign_half(&mut self, addr: Addr, access: MemoryAccess) -> u32 {
        if addr & 0x1 != 0 {
            self.load_8(addr, access) as i8 as i32 as u32
        } else {
            self.load_16(addr, access) as i16 as i32 as u32
        }
    }
}

/// Simple trait for accessing bus peripherals (higher level API than the low-level MemoryInterface)
pub trait BusIO {
    fn read_32(&mut self, addr: Addr) -> u32 {
        self.read_16(addr) as u32 | (self.read_16(addr + 2) as u32) << 16
    }

    fn read_16(&mut self, addr: Addr) -> u16 {
        self.default_read_16(addr)
    }

    #[inline(always)]
    fn default_read_16(&mut self, addr: Addr) -> u16 {
        self.read_8(addr) as u16 | (self.read_8(addr + 1) as u16) << 8
    }

    fn read_8(&mut self, addr: Addr) -> u8;

    fn write_32(&mut self, addr: Addr, value: u32) {
        self.write_16(addr, (value & 0xffff) as u16);
        self.write_16(addr + 2, (value >> 16) as u16);
    }

    fn write_16(&mut self, addr: Addr, value: u16) {
        self.default_write_16(addr, value)
    }

    #[inline(always)]
    fn default_write_16(&mut self, addr: Addr, value: u16) {
        self.write_8(addr, (value & 0xff) as u8);
        self.write_8(addr + 1, ((value >> 8) & 0xff) as u8);
    }

    fn write_8(&mut self, addr: Addr, value: u8);

    fn get_bytes(&mut self, range: std::ops::Range<u32>) -> Vec<u8> {
        let mut bytes = Vec::new();
        for b in range {
            bytes.push(self.read_8(b));
        }
        bytes
    }
}

/// Helper trait for reading memory as if we were an all-powerfull debugger
pub trait DebugRead: BusIO {
    fn debug_read_32(&mut self, addr: Addr) -> u32 {
        self.debug_read_16(addr) as u32 | (self.debug_read_16(addr + 2) as u32) << 16
    }

    fn debug_read_16(&mut self, addr: Addr) -> u16 {
        self.debug_read_8(addr) as u16 | (self.debug_read_8(addr + 1) as u16) << 8
    }

    fn debug_read_8(&mut self, addr: Addr) -> u8;

    fn debug_get_bytes(&mut self, range: std::ops::Range<Addr>) -> Vec<u8> {
        let mut bytes = Vec::new();
        for b in range {
            bytes.push(self.debug_read_8(b));
        }
        bytes
    }

    fn debug_get_into_bytes(&mut self, start_addr: Addr, bytes: &mut [u8]) {
        bytes
            .iter_mut()
            .enumerate()
            .for_each(|(idx, byte)| *byte = self.debug_read_8(start_addr + (idx as Addr)));
    }
}

/// The caller is assumed to handle out of bound accesses,
/// For performance reasons, this impl trusts that 'addr' is within the array range.
impl BusIO for Box<[u8]> {
    #[inline(always)]
    fn read_8(&mut self, addr: Addr) -> u8 {
        debug_assert!((addr as usize) < self.len());
        unsafe { *self.get_unchecked(addr as usize) }
    }

    #[inline(always)]
    fn read_16(&mut self, addr: Addr) -> u16 {
        let idx = addr as usize;
        debug_assert!(idx + 2 <= self.len());
        unsafe {
            let ptr = self.as_ptr().add(idx) as *const [u8; 2];
            u16::from_le_bytes(ptr.read_unaligned())
        }
    }

    #[inline(always)]
    fn read_32(&mut self, addr: Addr) -> u32 {
        let idx = addr as usize;
        debug_assert!(idx + 4 <= self.len());
        unsafe {
            let ptr = self.as_ptr().add(idx) as *const [u8; 4];
            u32::from_le_bytes(ptr.read_unaligned())
        }
    }

    #[inline(always)]
    fn write_8(&mut self, addr: Addr, value: u8) {
        debug_assert!((addr as usize) < self.len());
        unsafe {
            *self.get_unchecked_mut(addr as usize) = value;
        }
    }

    #[inline(always)]
    fn write_16(&mut self, addr: Addr, value: u16) {
        let idx = addr as usize;
        debug_assert!(idx + 2 <= self.len());
        unsafe {
            let ptr = self.as_mut_ptr().add(idx) as *mut [u8; 2];
            ptr.write_unaligned(value.to_le_bytes());
        }
    }

    #[inline(always)]
    fn write_32(&mut self, addr: Addr, value: u32) {
        let idx = addr as usize;
        debug_assert!(idx + 4 <= self.len());
        unsafe {
            let ptr = self.as_mut_ptr().add(idx) as *mut [u8; 4];
            ptr.write_unaligned(value.to_le_bytes());
        }
    }
}

impl DebugRead for Box<[u8]> {
    #[inline]
    fn debug_read_8(&mut self, addr: Addr) -> u8 {
        self[addr as usize]
    }
}
