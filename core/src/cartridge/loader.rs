use super::super::{GBAError, GBAResult};

#[cfg(feature = "elf_support")]
use std::collections::HashMap;
use std::io::Cursor;
use std::io::prelude::*;
use std::path::Path;

#[cfg(feature = "elf_support")]
use rustboyadvance_utils::elf::{GoblinError, load_elf};
use rustboyadvance_utils::read_bin_file;
use zip::ZipArchive;

#[cfg(feature = "elf_support")]
use crate::sysbus::consts::CART_BASE;

pub enum LoadRom {
    #[cfg(feature = "elf_support")]
    Elf {
        data: Vec<u8>,
        symbols: HashMap<String, u32>,
    },
    Raw(Vec<u8>),
}
type LoadRomResult = GBAResult<LoadRom>;

#[cfg(feature = "elf_support")]
impl From<GoblinError> for GBAError {
    fn from(err: GoblinError) -> GBAError {
        GBAError::CartridgeLoadError(format!("elf parsing error: {}", err))
    }
}

#[cfg(feature = "elf_support")]
pub(super) fn try_load_elf(elf_bytes: &[u8]) -> LoadRomResult {
    let elf = load_elf(elf_bytes, CART_BASE as usize)?;
    Ok(LoadRom::Elf {
        data: elf.data,
        symbols: elf.symbols,
    })
}

fn is_zip_archive(data: &[u8]) -> bool {
    data.len() >= 4
        && (data.starts_with(b"PK\x03\x04")
            || data.starts_with(b"PK\x05\x06")
            || data.starts_with(b"PK\x07\x08"))
}

fn try_load_zip(data: &[u8]) -> LoadRomResult {
    let reader = Cursor::new(data);
    let mut archive = ZipArchive::new(reader)?;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i)?;
        if file.is_dir() {
            continue;
        }
        let name = file.name();
        if name.starts_with("__MACOSX/") {
            continue;
        }
        let base_name = name.rsplit('/').next().unwrap_or(name);
        if base_name.starts_with("._") {
            continue;
        }
        if base_name.to_ascii_lowercase().ends_with(".gba") {
            let mut buf = Vec::new();
            file.read_to_end(&mut buf)?;
            return Ok(LoadRom::Raw(buf));
        }
    }
    Err(GBAError::CartridgeLoadError(
        "no .gba files found within the zip archive".to_owned(),
    ))
}

pub fn load_from_file(path: &Path) -> LoadRomResult {
    let bytes = read_bin_file(path)?;

    match path.extension() {
        Some(extension) => match extension.to_str() {
            Some("zip") => try_load_zip(&bytes),
            #[cfg(feature = "elf_support")]
            Some("elf") => try_load_elf(&bytes),
            Some("gba") => Ok(LoadRom::Raw(bytes)),
            _ => {
                warn!("unknown file extension, loading as raw binary file");
                Ok(LoadRom::Raw(bytes))
            }
        },
        None => Ok(LoadRom::Raw(bytes)),
    }
}

pub fn load_from_bytes(bytes: Vec<u8>) -> LoadRomResult {
    // first try as zip
    if is_zip_archive(&bytes) {
        return try_load_zip(&bytes);
    }

    // else, try as elf
    #[cfg(feature = "elf_support")]
    {
        if let Ok(result) = try_load_elf(&bytes) {
            return Ok(result);
        }
    }

    // if everything else failed, load the rom as raw binary
    Ok(LoadRom::Raw(bytes))
}

pub fn extract_rom_bytes(bytes: &[u8]) -> GBAResult<Vec<u8>> {
    match load_from_bytes(bytes.to_vec())? {
        #[cfg(feature = "elf_support")]
        LoadRom::Elf { data, .. } => Ok(data),
        LoadRom::Raw(data) => Ok(data),
    }
}
