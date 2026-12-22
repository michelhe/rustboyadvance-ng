use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use arm7tdmi::memory::{Addr, BusIO, DebugRead};

pub mod header;
use header::CartridgeHeader;

mod backup;
pub use backup::BackupType;
use backup::eeprom::EepromController;
use backup::flash::Flash;
use backup::{BackupFile, BackupMemoryInterface};

mod gpio;
mod rtc;
use gpio::Gpio;

mod builder;
pub mod loader;
pub use builder::GamepakBuilder;

pub const GPIO_PORT_DATA: u32 = 0xC4;
pub const GPIO_PORT_DIRECTION: u32 = 0xC6;
pub const GPIO_PORT_CONTROL: u32 = 0xC8;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub enum BackupMedia {
    Sram(BackupFile),
    Flash(Flash),
    Eeprom(EepromController),
    Undetected,
}

impl BackupMedia {
    pub fn is_present(&self) -> bool {
        !matches!(self, BackupMedia::Undetected)
    }

    pub fn export_bytes(&self) -> Option<Vec<u8>> {
        match self {
            BackupMedia::Sram(memory) => Some(memory.bytes().to_vec()),
            BackupMedia::Flash(flash) => Some(flash.bytes().to_vec()),
            BackupMedia::Eeprom(eeprom) => Some(eeprom.bytes()),
            BackupMedia::Undetected => None,
        }
    }

    pub fn import_bytes(&mut self, data: &[u8]) -> crate::GBAResult<()> {
        match self {
            BackupMedia::Sram(memory) => {
                let expected = memory.size();
                if data.is_empty() {
                    return Err(crate::GBAError::CartridgeLoadError(format!(
                        "save file is empty (0 bytes); expected {} bytes (32 KB SRAM)",
                        expected
                    )));
                }
                let normalized: &[u8] = if data.len() == expected
                    || data.len() == expected + backup::RTC_FOOTER_SIZE
                {
                    &data[..expected]
                } else if data.len() == expected * 2
                    || data.len() == expected * 2 + backup::RTC_FOOTER_SIZE
                {
                    let upper = &data[expected..expected * 2];
                    if backup::is_uniform_padding(upper) || upper == &data[..expected] {
                        &data[..expected]
                    } else {
                        return Err(crate::GBAError::CartridgeLoadError(format!(
                            "invalid SRAM save size: {} bytes with non-empty upper 32 KB (expected {} bytes / 32 KB)",
                            data.len(),
                            expected
                        )));
                    }
                } else {
                    return Err(crate::GBAError::CartridgeLoadError(format!(
                        "invalid SRAM save size: {} bytes (expected {} bytes / 32 KB)",
                        data.len(),
                        expected
                    )));
                };
                memory.load_bytes(normalized);
                Ok(())
            }
            BackupMedia::Flash(flash) => flash.load_bytes(data),
            BackupMedia::Eeprom(eeprom) => eeprom.load_bytes(data),
            BackupMedia::Undetected => Err(crate::GBAError::CartridgeLoadError(
                "cartridge has no detected backup save memory (SRAM/Flash/EEPROM)".to_string(),
            )),
        }
    }

    pub fn is_dirty(&self) -> bool {
        match self {
            BackupMedia::Sram(memory) => memory.is_dirty(),
            BackupMedia::Flash(flash) => flash.is_dirty(),
            BackupMedia::Eeprom(eeprom) => eeprom.is_dirty(),
            BackupMedia::Undetected => false,
        }
    }

    pub fn clear_dirty(&mut self) {
        match self {
            BackupMedia::Sram(memory) => memory.clear_dirty(),
            BackupMedia::Flash(flash) => flash.clear_dirty(),
            BackupMedia::Eeprom(eeprom) => eeprom.clear_dirty(),
            BackupMedia::Undetected => {}
        }
    }
}

pub type SymbolTable = HashMap<String, u32>;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Cartridge {
    pub header: CartridgeHeader,
    #[serde(skip)]
    bytes: Box<[u8]>,
    #[serde(skip)]
    size: usize,
    gpio: Option<Gpio>,
    symbols: Option<SymbolTable>, // TODO move it somewhere else
    pub(crate) backup: BackupMedia,
}

impl Cartridge {
    pub fn get_symbols(&self) -> &Option<SymbolTable> {
        &self.symbols
    }
    pub fn get_gpio(&self) -> &Option<Gpio> {
        &self.gpio
    }

    pub fn set_rom_bytes(&mut self, bytes: Box<[u8]>) {
        self.size = bytes.len();
        self.bytes = bytes;
    }

    pub fn get_rom_bytes(&self) -> &[u8] {
        &self.bytes
    }

    // 'Clones' the cartridge without the ROM buffer
    pub fn thin_copy(&self) -> Cartridge {
        Cartridge {
            header: self.header.clone(),
            bytes: Default::default(),
            size: 0,
            gpio: self.gpio.clone(),
            symbols: self.symbols.clone(),
            backup: self.backup.clone(),
        }
    }

    pub fn update_from(&mut self, other: Cartridge) {
        self.header = other.header;
        self.gpio = other.gpio;
        self.symbols = other.symbols;
        self.backup = other.backup;
    }

    pub fn has_backup(&self) -> bool {
        self.backup.is_present()
    }

    pub fn export_backup(&self) -> Option<Vec<u8>> {
        self.backup.export_bytes()
    }

    pub fn import_backup(&mut self, data: &[u8]) -> crate::GBAResult<()> {
        self.backup.import_bytes(data)
    }

    pub fn is_backup_dirty(&self) -> bool {
        self.backup.is_dirty()
    }

    pub fn clear_backup_dirty(&mut self) {
        self.backup.clear_dirty();
    }

    #[inline]
    /// From GBATEK:
    /// Reading from GamePak ROM when no Cartridge is inserted -
    ///     Because Gamepak uses the same signal-lines for both 16bit data and for lower 16bit halfword address,
    ///     the entire gamepak ROM area is effectively filled by incrementing 16bit values (Address/2 AND FFFFh).
    fn read_unused(&self, addr: Addr) -> u8 {
        let x = (addr / 2) & 0xffff;
        if addr & 1 != 0 {
            (x >> 8) as u8
        } else {
            x as u8
        }
    }
}

use super::sysbus::consts::*;

pub const EEPROM_BASE_ADDR: u32 = 0x0DFF_FF00;

fn is_gpio_access(addr: u32) -> bool {
    matches!(
        addr & 0x1ff_ffff,
        GPIO_PORT_DATA | GPIO_PORT_DIRECTION | GPIO_PORT_CONTROL
    )
}

impl BusIO for Cartridge {
    fn read_8(&mut self, addr: Addr) -> u8 {
        let offset = (addr & 0x01ff_ffff) as usize;
        match addr & 0xff000000 {
            SRAM_LO | SRAM_HI => match &self.backup {
                BackupMedia::Sram(memory) => memory.read((addr & 0x7FFF) as usize),
                BackupMedia::Flash(flash) => flash.read(addr),
                // Unpopulated Game Pak SRAM/Flash space pulls high and reads as 0xFF per GBATEK.
                _ => 0xFF,
            },
            _ => {
                if offset >= self.size {
                    self.read_unused(addr)
                } else {
                    unsafe { *self.bytes.get_unchecked(offset) }
                }
            }
        }
    }

    fn read_16(&mut self, addr: u32) -> u16 {
        // Game Pak SRAM/Flash sits on an 8-bit bus: 16-bit reads fetch the single byte at the
        // exact (possibly unaligned) address and replicate it across both byte lanes (per GBATEK).
        if matches!(addr & 0xff00_0000, SRAM_LO | SRAM_HI) {
            let b = self.read_8(addr) as u16;
            return b | (b << 8);
        }

        let addr = addr & !1;
        if is_gpio_access(addr)
            && let Some(gpio) = &self.gpio
        {
            if !(gpio.is_readable()) {
                warn!("trying to read GPIO when reads are not allowed");
            }
            return gpio.read(addr & 0x1ff_ffff);
        }

        if addr & 0xff000000 == GAMEPAK_WS2_HI
            && (self.bytes.len() <= 16 * 1024 * 1024 || addr >= EEPROM_BASE_ADDR)
            && let BackupMedia::Eeprom(spi) = &self.backup
        {
            return spi.read_half(addr);
        }
        self.default_read_16(addr)
    }

    fn read_32(&mut self, addr: u32) -> u32 {
        // Game Pak SRAM/Flash sits on an 8-bit bus: 32-bit reads fetch the single byte at the
        // exact (possibly unaligned) address and replicate it across all four byte lanes.
        if matches!(addr & 0xff00_0000, SRAM_LO | SRAM_HI) {
            let b = self.read_8(addr) as u32;
            return b * 0x0101_0101;
        }
        let addr = addr & !3;
        self.read_16(addr) as u32 | (self.read_16(addr + 2) as u32) << 16
    }

    fn write_8(&mut self, addr: u32, value: u8) {
        match addr & 0xff000000 {
            SRAM_LO | SRAM_HI => match &mut self.backup {
                BackupMedia::Flash(flash) => flash.write(addr, value),
                BackupMedia::Sram(memory) => memory.write((addr & 0x7FFF) as usize, value),
                _ => {}
            },
            _ => {} // TODO allow the debugger to write
        };
    }

    fn write_16(&mut self, addr: u32, value: u16) {
        // Game Pak SRAM/Flash sits on an 8-bit bus: 16-bit writes store only the single byte
        // lane matching `(addr & 1)` at the exact byte address, leaving adjacent bytes untouched.
        if matches!(addr & 0xff00_0000, SRAM_LO | SRAM_HI) {
            let byte = (value >> ((addr & 1) << 3)) as u8;
            self.write_8(addr, byte);
            return;
        }

        let addr = addr & !1;
        if is_gpio_access(addr)
            && let Some(gpio) = &mut self.gpio
        {
            gpio.write(addr & 0x1ff_ffff, value);
            return;
        }

        if addr & 0xff000000 == GAMEPAK_WS2_HI
            && (self.bytes.len() <= 16 * 1024 * 1024 || addr >= EEPROM_BASE_ADDR)
            && let BackupMedia::Eeprom(spi) = &mut self.backup
        {
            return spi.write_half(addr, value);
        }
        self.default_write_16(addr, value);
    }

    fn write_32(&mut self, addr: u32, value: u32) {
        // Game Pak SRAM/Flash sits on an 8-bit bus: 32-bit writes store only the single byte
        // lane matching `(addr & 3)` at the exact byte address, leaving adjacent bytes untouched.
        if matches!(addr & 0xff00_0000, SRAM_LO | SRAM_HI) {
            let byte = (value >> ((addr & 3) << 3)) as u8;
            self.write_8(addr, byte);
            return;
        }
        let addr = addr & !3;
        self.write_16(addr, (value & 0xffff) as u16);
        self.write_16(addr + 2, (value >> 16) as u16);
    }
}

impl DebugRead for Cartridge {
    fn debug_read_8(&mut self, addr: Addr) -> u8 {
        let offset = (addr & 0x01ff_ffff) as usize;
        if offset >= self.size {
            self.read_unused(addr)
        } else {
            self.bytes[offset]
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    use zip::ZipWriter;
    use zip::write::SimpleFileOptions;

    fn make_test_rom(title: &str, code: &str, id_tag: Option<&[u8]>) -> Vec<u8> {
        let mut rom = vec![0u8; 0x200];
        let title_bytes = title.as_bytes();
        rom[0xa0..0xa0 + title_bytes.len().min(12)]
            .copy_from_slice(&title_bytes[..title_bytes.len().min(12)]);
        let code_bytes = code.as_bytes();
        rom[0xac..0xac + code_bytes.len().min(4)]
            .copy_from_slice(&code_bytes[..code_bytes.len().min(4)]);
        rom[0xb0..0xb2].copy_from_slice(b"01");
        rom[0xb2] = 0x96;
        let checksum = rom[0xa0..=0xbc]
            .iter()
            .copied()
            .fold(0u8, u8::wrapping_sub)
            .wrapping_sub(0x19);
        rom[0xbd] = checksum;
        if let Some(tag) = id_tag {
            rom[0x100..0x100 + tag.len()].copy_from_slice(tag);
        }
        rom
    }

    fn flash_write_byte(cart: &mut Cartridge, offset: u32, value: u8) {
        cart.write_8(0x0E00_5555, 0xAA);
        cart.write_8(0x0E00_2AAA, 0x55);
        cart.write_8(0x0E00_5555, 0xA0);
        cart.write_8(0x0E00_0000 | (offset & 0xFFFF), value);
    }

    fn flash_select_bank(cart: &mut Cartridge, bank: u8) {
        cart.write_8(0x0E00_5555, 0xAA);
        cart.write_8(0x0E00_2AAA, 0x55);
        cart.write_8(0x0E00_5555, 0xB0);
        cart.write_8(0x0E00_0000, bank);
    }

    #[test]
    fn test_sram_backup_export_import_and_dirty_flag() {
        let rom = make_test_rom("SRAMTEST", "BSRE", Some(b"SRAM_V113"));
        let mut cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build SRAM cartridge");

        assert!(cart.has_backup());
        assert!(!cart.is_backup_dirty());

        cart.write_8(0x0E00_0010, 0x42);
        cart.write_8(0x0E00_0011, 0x99);
        assert!(cart.is_backup_dirty());

        let exported = cart.export_backup().expect("export SRAM");
        assert_eq!(exported.len(), 0x8000);
        assert_eq!(exported[0x10], 0x42);
        assert_eq!(exported[0x11], 0x99);

        cart.clear_backup_dirty();
        assert!(!cart.is_backup_dirty());

        let mut fresh_cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build fresh SRAM cartridge");
        fresh_cart.import_backup(&exported).expect("import SRAM");
        assert!(!fresh_cart.is_backup_dirty());
        assert_eq!(fresh_cart.read_8(0x0E00_0010), 0x42);
        assert_eq!(fresh_cart.read_8(0x0E00_0011), 0x99);
    }

    #[test]
    fn test_flash128k_backup_export_import_across_banks() {
        let rom = make_test_rom("FLASHTEST", "BFLE", Some(b"FLASH1M_V103"));
        let mut cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build Flash128k cartridge");

        assert!(cart.has_backup());
        assert!(!cart.is_backup_dirty());

        flash_write_byte(&mut cart, 0x0020, 0xAB);
        flash_select_bank(&mut cart, 1);
        flash_write_byte(&mut cart, 0x0030, 0xCD);
        assert!(cart.is_backup_dirty());

        let exported = cart.export_backup().expect("export Flash128k");
        assert_eq!(exported.len(), 128 * 1024);
        assert_eq!(exported[0x0020], 0xAB);
        assert_eq!(exported[0x10030], 0xCD);

        let mut fresh_cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build fresh Flash128k cartridge");
        fresh_cart
            .import_backup(&exported)
            .expect("import Flash128k");
        assert!(!fresh_cart.is_backup_dirty());
        assert_eq!(fresh_cart.read_8(0x0E00_0020), 0xAB);
        flash_select_bank(&mut fresh_cart, 1);
        assert_eq!(fresh_cart.read_8(0x0E00_0030), 0xCD);
    }

    #[test]
    fn test_eeprom_backup_export_import_and_size_validation() {
        let rom = make_test_rom("EEPTEST", "BEEE", Some(b"EEPROM_V122"));
        let mut cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build EEPROM cartridge");

        assert!(cart.has_backup());
        assert!(!cart.is_backup_dirty());

        // Reject invalid EEPROM size
        assert!(cart.import_backup(&[0u8; 100]).is_err());

        // Import 512-byte EEPROM save
        let mut save_512 = vec![0xffu8; 512];
        save_512[0..4].copy_from_slice(b"SAVE");
        cart.import_backup(&save_512).expect("import 512B EEPROM");
        assert!(!cart.is_backup_dirty());
        assert_eq!(cart.export_backup().unwrap(), save_512);

        // Import 8KB EEPROM save
        let mut save_8k = vec![0xffu8; 8192];
        save_8k[0x1ff0..0x1ff4].copy_from_slice(b"8K!!");
        cart.import_backup(&save_8k).expect("import 8KB EEPROM");
        assert!(!cart.is_backup_dirty());
        assert_eq!(cart.export_backup().unwrap(), save_8k);
    }

    #[test]
    fn test_undetected_backup_returns_none_and_import_error() {
        let rom = make_test_rom("NOBACKUP", "BNBE", None);
        let mut cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build cartridge without backup");

        assert!(!cart.has_backup());
        assert!(!cart.is_backup_dirty());
        assert!(cart.export_backup().is_none());
        assert!(cart.import_backup(&[0u8; 32]).is_err());
    }

    #[test]
    fn test_zip_rom_extraction_skips_macos_metadata_and_matches_case_insensitively() {
        let rom = make_test_rom("ZIPGAME", "BZPE", Some(b"SRAM_V113"));
        let mut zip_buf = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut zip_buf);
            writer
                .start_file("__MACOSX/._GAME.GBA", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"junk metadata").unwrap();
            writer
                .start_file("folder/GAME.GBA", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(&rom).unwrap();
            writer.finish().unwrap();
        }

        let extracted = loader::extract_rom_bytes(zip_buf.get_ref()).expect("extract zip rom");
        assert_eq!(extracted, rom);
        let parsed = header::parse(&extracted).expect("parse extracted header");
        assert_eq!(parsed.game_title.trim_end_matches('\0'), "ZIPGAME");
        assert_eq!(parsed.game_code, "BZPE");
    }

    #[test]
    fn test_zip_without_gba_returns_error() {
        let mut zip_buf = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut zip_buf);
            writer
                .start_file("readme.txt", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"not a rom").unwrap();
            writer.finish().unwrap();
        }

        assert!(loader::extract_rom_bytes(zip_buf.get_ref()).is_err());
    }

    #[test]
    fn test_sram_import_legacy_formats_and_no_overwrite_on_error() {
        let rom = make_test_rom("SRAMLEG", "BSLE", Some(b"SRAM_V113"));
        let mut cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build SRAM cartridge");

        // Seed existing save data.
        cart.write_8(0x0E00_0000, 0x11);
        cart.write_8(0x0E00_0001, 0x22);
        let original = cart.export_backup().unwrap();
        assert!(cart.is_backup_dirty());

        // Reject empty, truncated, oversized, and non-padding 64KB saves without overwriting.
        assert!(cart.import_backup(&[]).is_err());
        assert!(cart.import_backup(&[0xaa; 1024]).is_err());
        assert!(cart.import_backup(&[0xaa; 128 * 1024]).is_err());
        let mut bad_64k = vec![0xffu8; 64 * 1024];
        bad_64k[0x8000] = 0x55; // distinct data in upper 32KB
        assert!(cart.import_backup(&bad_64k).is_err());

        // Existing save and dirty flag must remain completely intact.
        assert!(cart.is_backup_dirty());
        assert_eq!(cart.export_backup().unwrap(), original);

        // Accept 32KB + 16-byte RTC footer.
        let mut sram_with_rtc = vec![0xffu8; 0x8000 + 16];
        sram_with_rtc[0x20] = 0x77;
        sram_with_rtc[0x8000..].copy_from_slice(&[0xde; 16]);
        cart.import_backup(&sram_with_rtc)
            .expect("import SRAM + 16B RTC footer");
        assert!(!cart.is_backup_dirty());
        assert_eq!(cart.export_backup().unwrap().len(), 0x8000);
        assert_eq!(cart.read_8(0x0E00_0020), 0x77);

        // Accept 64KB zero-padded legacy SRAM.
        let mut sram_64k_padded = vec![0x00u8; 0x10000];
        sram_64k_padded[0x30] = 0x88;
        cart.import_backup(&sram_64k_padded)
            .expect("import 64KB padded SRAM");
        assert_eq!(cart.read_8(0x0E00_0030), 0x88);

        // Accept 64KB mirrored legacy SRAM.
        let mut sram_32k = vec![0xffu8; 0x8000];
        sram_32k[0x40] = 0x99;
        let mut sram_64k_mirrored = Vec::with_capacity(0x10000);
        sram_64k_mirrored.extend_from_slice(&sram_32k);
        sram_64k_mirrored.extend_from_slice(&sram_32k);
        cart.import_backup(&sram_64k_mirrored)
            .expect("import 64KB mirrored SRAM");
        assert_eq!(cart.read_8(0x0E00_0040), 0x99);
    }

    #[test]
    fn test_flash64k_import_validation_legacy_padding_and_no_overwrite() {
        let rom = make_test_rom("FLASH64", "BF6E", Some(b"FLASH512_V130"));
        let mut cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build Flash64k cartridge");

        flash_write_byte(&mut cart, 0x0010, 0x33);
        let original = cart.export_backup().unwrap();
        assert!(cart.is_backup_dirty());

        // Reject empty, 32KB SRAM, and 128KB Flash with non-empty bank 1.
        assert!(cart.import_backup(&[]).is_err());
        assert!(cart.import_backup(&vec![0xff; 32 * 1024]).is_err());
        let mut flash128_with_bank1 = vec![0xffu8; 128 * 1024];
        flash128_with_bank1[0x10000] = 0x44;
        assert!(cart.import_backup(&flash128_with_bank1).is_err());

        // Existing Flash64k bytes and dirty flag must remain intact.
        assert!(cart.is_backup_dirty());
        assert_eq!(cart.export_backup().unwrap(), original);

        // Accept 64KB + 16-byte RTC footer.
        let mut flash64_rtc = vec![0xffu8; 64 * 1024 + 16];
        flash64_rtc[0x0010] = 0x5A;
        cart.import_backup(&flash64_rtc)
            .expect("import Flash64k + RTC footer");
        assert!(!cart.is_backup_dirty());
        assert_eq!(cart.read_8(0x0E00_0010), 0x5A);

        // Accept 128KB padded Flash64k when upper 64KB is erased (0xFF).
        let mut flash128_padded = vec![0xffu8; 128 * 1024];
        flash128_padded[0x0010] = 0xA5;
        cart.import_backup(&flash128_padded)
            .expect("import 128KB padded Flash64k");
        assert_eq!(cart.read_8(0x0E00_0010), 0xA5);
    }

    #[test]
    fn test_flash128k_import_rtc_footer_resets_bank_and_no_overwrite() {
        let rom = make_test_rom("FLASH128", "BPEE", Some(b"FLASH1M_V103"));
        let mut cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build Flash128k cartridge");

        flash_write_byte(&mut cart, 0x0020, 0x12);
        flash_select_bank(&mut cart, 1);
        flash_write_byte(&mut cart, 0x0030, 0x34);
        let original = cart.export_backup().unwrap();

        // Reject empty, 64KB (missing bank 1), and oversized savestate-like files.
        assert!(cart.import_backup(&[]).is_err());
        assert!(cart.import_backup(&vec![0xff; 64 * 1024]).is_err());
        assert!(cart.import_backup(&vec![0x00; 300 * 1024]).is_err());

        // Existing save data must remain intact.
        assert_eq!(cart.export_backup().unwrap(), original);

        // Accept 128KB + 16-byte RTC footer and verify bank resets to 0.
        let mut save_with_rtc = vec![0xffu8; 128 * 1024 + 16];
        save_with_rtc[0x0020] = 0xAA;
        save_with_rtc[0x10030] = 0xBB;
        save_with_rtc[128 * 1024..].copy_from_slice(&[0x01; 16]);

        cart.import_backup(&save_with_rtc)
            .expect("import Flash128k + 16B RTC footer");
        assert!(!cart.is_backup_dirty());
        assert_eq!(cart.export_backup().unwrap().len(), 128 * 1024);
        // Bank was reset to 0 on import, so reading 0x0020 reads bank 0 directly.
        assert_eq!(cart.read_8(0x0E00_0020), 0xAA);
        flash_select_bank(&mut cart, 1);
        assert_eq!(cart.read_8(0x0E00_0030), 0xBB);
    }

    #[test]
    fn test_eeprom_import_rtc_footer_and_no_overwrite_on_error() {
        let rom = make_test_rom("EEPLEG", "BELE", Some(b"EEPROM_V122"));
        let mut cart = GamepakBuilder::new()
            .buffer(&rom)
            .without_backup_to_file()
            .build()
            .expect("build EEPROM cartridge");

        let mut initial = vec![0xffu8; 512];
        initial[0..4].copy_from_slice(b"INIT");
        cart.import_backup(&initial).expect("seed 512B EEPROM");

        // Reject empty and invalid sizes without overwriting existing save.
        assert!(cart.import_backup(&[]).is_err());
        assert!(cart.import_backup(&vec![0x00; 32 * 1024]).is_err());
        assert_eq!(cart.export_backup().unwrap(), initial);

        // Accept 512B + 16-byte RTC footer.
        let mut eep512_rtc = vec![0xffu8; 512 + 16];
        eep512_rtc[0..4].copy_from_slice(b"R512");
        cart.import_backup(&eep512_rtc)
            .expect("import 512B EEPROM + RTC footer");
        assert_eq!(cart.export_backup().unwrap().len(), 512);
        assert_eq!(&cart.export_backup().unwrap()[0..4], b"R512");

        // Accept 8KB + 16-byte RTC footer.
        let mut eep8k_rtc = vec![0xffu8; 8192 + 16];
        eep8k_rtc[0x1ff0..0x1ff4].copy_from_slice(b"R8K!");
        cart.import_backup(&eep8k_rtc)
            .expect("import 8KB EEPROM + RTC footer");
        assert_eq!(cart.export_backup().unwrap().len(), 8192);
        assert_eq!(&cart.export_backup().unwrap()[0x1ff0..0x1ff4], b"R8K!");
    }
}
