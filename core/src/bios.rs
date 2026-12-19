use arm7tdmi::memory::{Addr, BusIO, DebugRead};

/// Struct representing the sytem ROM
#[derive(Clone)]
pub struct Bios {
    /// Underlying memory
    rom: Box<[u8]>,
    /// Last read value
    last_opcode: u32,
}

impl Bios {
    pub fn new(bios_rom: Box<[u8]>) -> Bios {
        Bios {
            rom: bios_rom,
            last_opcode: 0xe129f000, // the opcode at [00DCh+8]
        }
    }

    #[inline]
    fn read_allowed(cpu_pc: u32) -> bool {
        cpu_pc < 0x4000
    }

    #[inline]
    pub fn read_32_with_pc(&mut self, addr: Addr, cpu_pc: u32) -> u32 {
        if Self::read_allowed(cpu_pc) {
            let value = self.rom.read_32(addr);
            // 32-bit read from bios is most probably an opcode fetch
            self.last_opcode = value;
            value
        } else {
            self.last_opcode
        }
    }

    #[inline]
    pub fn read_16_with_pc(&mut self, addr: Addr, cpu_pc: u32) -> u16 {
        if Self::read_allowed(cpu_pc) {
            self.rom.read_16(addr)
        } else {
            (self.last_opcode >> ((addr & 2) << 3)) as u16
        }
    }

    #[inline]
    pub fn read_8_with_pc(&mut self, addr: Addr, cpu_pc: u32) -> u8 {
        if Self::read_allowed(cpu_pc) {
            self.rom.read_8(addr)
        } else {
            (self.last_opcode >> ((addr & 3) << 3)) as u8
        }
    }

    #[inline]
    pub(crate) fn len(&self) -> usize {
        self.rom.len()
    }

    #[inline]
    pub(crate) fn last_opcode(&self) -> u32 {
        self.last_opcode
    }

    #[inline]
    pub(crate) fn set_last_opcode(&mut self, opcode: u32) {
        self.last_opcode = opcode;
    }
}

/// Impl of Bus trait for Bios
impl BusIO for Bios {
    #[inline]
    fn read_32(&mut self, addr: Addr) -> u32 {
        self.read_32_with_pc(addr, u32::MAX)
    }

    #[inline]
    fn read_16(&mut self, addr: Addr) -> u16 {
        self.read_16_with_pc(addr, u32::MAX)
    }

    #[inline]
    fn read_8(&mut self, addr: Addr) -> u8 {
        self.read_8_with_pc(addr, u32::MAX)
    }

    #[inline]
    fn write_8(&mut self, _addr: Addr, _value: u8) {
        // The bios is RO
    }
}

impl DebugRead for Bios {
    fn debug_read_8(&mut self, addr: Addr) -> u8 {
        self.rom[addr as usize]
    }
}
