use super::{BackupFile, BackupMemoryInterface};

use num::FromPrimitive;
use num_derive::{FromPrimitive, ToPrimitive};
use serde::{Deserialize, Serialize};

use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Debug)]
enum FlashWriteSequence {
    Initial,
    Magic,
    Command,
    Argument,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
enum FlashMode {
    Initial,
    ChipId,
    Erase,
    Write,
    Select,
}

#[derive(Debug, ToPrimitive, FromPrimitive)]
enum FlashCommand {
    EnterIdMode = 0x90,
    TerminateIdMode = 0xf0,
    Erase = 0x80,
    EraseEntireChip = 0x10,
    EraseSector = 0x30,
    WriteByte = 0xa0,
    SelectBank = 0xb0,
}

#[derive(Debug)]
pub enum FlashSize {
    Flash64k,
    Flash128k,
}

impl From<FlashSize> for usize {
    fn from(val: FlashSize) -> Self {
        match val {
            FlashSize::Flash64k => 64 * 1024,
            FlashSize::Flash128k => 128 * 1024,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Flash {
    chip_id: u16,
    size: usize,
    wrseq: FlashWriteSequence,
    mode: FlashMode,
    bank: usize,

    memory: BackupFile,
}

const MACRONIX_64K_CHIP_ID: u16 = 0x1CC2;
const MACRONIX_128K_CHIP_ID: u16 = 0x09c2;

const SECTOR_SIZE: usize = 0x1000;
const BANK_SIZE: usize = 0x10000;

impl Flash {
    pub fn new(flash_path: Option<PathBuf>, flash_size: FlashSize) -> Flash {
        let chip_id = match flash_size {
            FlashSize::Flash64k => MACRONIX_64K_CHIP_ID,
            FlashSize::Flash128k => MACRONIX_128K_CHIP_ID,
        };

        let size: usize = flash_size.into();
        let memory = BackupFile::new(size, flash_path);

        Flash {
            chip_id,
            wrseq: FlashWriteSequence::Initial,
            mode: FlashMode::Initial,
            size,
            bank: 0,
            memory,
        }
    }

    fn reset_sequence(&mut self) {
        self.wrseq = FlashWriteSequence::Initial;
    }

    fn command(&mut self, addr: u32, value: u8) {
        const COMMAND_OFFSET: u32 = 0x5555;
        let offset = addr & 0xFFFF;
        if let Some(command) = FlashCommand::from_u8(value) {
            match (offset, command) {
                (COMMAND_OFFSET, FlashCommand::EnterIdMode) => {
                    self.mode = FlashMode::ChipId;
                    self.reset_sequence();
                }
                (COMMAND_OFFSET, FlashCommand::TerminateIdMode) => {
                    self.mode = FlashMode::Initial;
                    self.reset_sequence();
                }
                (COMMAND_OFFSET, FlashCommand::Erase) => {
                    self.mode = FlashMode::Erase;
                    self.reset_sequence();
                }
                (COMMAND_OFFSET, FlashCommand::EraseEntireChip) => {
                    if self.mode == FlashMode::Erase {
                        for i in 0..self.size {
                            self.memory.write(i, 0xff);
                        }
                    }
                    self.reset_sequence();
                    self.mode = FlashMode::Initial;
                }
                (sector_n, FlashCommand::EraseSector) => {
                    if self.mode == FlashMode::Erase {
                        let sector_offset = self.flash_offset((sector_n & 0xf000) as usize);

                        for i in 0..SECTOR_SIZE {
                            self.memory.write(sector_offset + i, 0xff);
                        }
                    }
                    self.reset_sequence();
                    self.mode = FlashMode::Initial;
                }
                (COMMAND_OFFSET, FlashCommand::WriteByte) => {
                    self.mode = FlashMode::Write;
                    self.wrseq = FlashWriteSequence::Argument;
                }
                (COMMAND_OFFSET, FlashCommand::SelectBank) => {
                    self.mode = FlashMode::Select;
                    self.wrseq = FlashWriteSequence::Argument;
                }
                (off, command) => {
                    warn!("[FLASH] Invalid command {:?} offset {:#x}", command, off);
                    self.reset_sequence();
                }
            };
        } else {
            warn!("[FLASH] unknown command {:x}", value);
            self.reset_sequence();
        }
    }

    /// Returns the phyiscal offset inside the flash file according to the selected bank
    #[inline]
    fn flash_offset(&self, offset: usize) -> usize {
        let offset = offset & 0xffff;
        self.bank * BANK_SIZE + offset
    }

    pub fn read(&self, addr: u32) -> u8 {
        let offset = (addr & 0xffff) as usize;

        if self.mode == FlashMode::ChipId {
            match offset {
                0 => (self.chip_id & 0xff) as u8,
                1 => (self.chip_id >> 8) as u8,
                _ => self.memory.read(self.flash_offset(offset)),
            }
        } else {
            self.memory.read(self.flash_offset(offset))
        }
    }

    pub fn write(&mut self, addr: u32, value: u8) {
        trace!("[FLASH] write {:#x}={:#x}", addr, value);
        let offset = addr & 0xFFFF;
        match self.wrseq {
            FlashWriteSequence::Initial => {
                if offset == 0x5555 && value == 0xAA {
                    self.wrseq = FlashWriteSequence::Magic;
                }
            }
            FlashWriteSequence::Magic => {
                if offset == 0x2AAA && value == 0x55 {
                    self.wrseq = FlashWriteSequence::Command;
                } else {
                    self.reset_sequence();
                }
            }
            FlashWriteSequence::Command => {
                self.command(addr, value);
            }
            FlashWriteSequence::Argument => {
                match self.mode {
                    FlashMode::Write => {
                        self.memory.write(self.flash_offset(offset as usize), value);
                    }
                    FlashMode::Select => {
                        if offset == 0x0000 {
                            self.bank = if self.size > BANK_SIZE {
                                (value & 1) as usize
                            } else {
                                0
                            };
                        }
                    }
                    _ => warn!("Flash sequence is invalid"),
                };
                self.mode = FlashMode::Initial;
                self.reset_sequence();
            }
        }
    }

    pub fn bytes(&self) -> &[u8] {
        self.memory.bytes()
    }

    pub fn size(&self) -> usize {
        self.size
    }

    pub fn load_bytes(&mut self, data: &[u8]) -> crate::GBAResult<()> {
        let expected = self.size;
        let label = if expected == 64 * 1024 {
            "Flash 64 KB"
        } else {
            "Flash 128 KB"
        };

        if data.is_empty() {
            return Err(crate::GBAError::CartridgeLoadError(format!(
                "save file is empty (0 bytes); expected {} bytes ({})",
                expected, label
            )));
        }

        let normalized: &[u8] = if data.len() == expected
            || data.len() == expected + super::RTC_FOOTER_SIZE
        {
            &data[..expected]
        } else if expected == 64 * 1024
            && (data.len() == 128 * 1024 || data.len() == 128 * 1024 + super::RTC_FOOTER_SIZE)
        {
            let upper_bank = &data[expected..128 * 1024];
            if super::is_uniform_padding(upper_bank) {
                &data[..expected]
            } else {
                return Err(crate::GBAError::CartridgeLoadError(format!(
                    "invalid {} save size: {} bytes with non-empty upper 64 KB bank (expected {} bytes)",
                    label,
                    data.len(),
                    expected
                )));
            }
        } else {
            return Err(crate::GBAError::CartridgeLoadError(format!(
                "invalid {} save size: {} bytes (expected {} bytes)",
                label,
                data.len(),
                expected
            )));
        };

        self.memory.load_bytes(normalized);
        self.bank = 0;
        self.mode = FlashMode::Initial;
        self.reset_sequence();
        Ok(())
    }

    pub fn is_dirty(&self) -> bool {
        self.memory.is_dirty()
    }

    pub fn clear_dirty(&mut self) {
        self.memory.clear_dirty();
    }
}
