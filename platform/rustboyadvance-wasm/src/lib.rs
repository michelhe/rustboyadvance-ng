#![forbid(unsafe_code)]

mod utils;

use js_sys::Uint8Array;
use wasm_bindgen::prelude::*;

#[macro_use]
extern crate log;

use wasm_bindgen_console_logger::DEFAULT_LOGGER;

use rustboyadvance_core::cartridge;

pub mod color_profile;
pub mod emulator;

#[wasm_bindgen]
pub fn init() {
    utils::set_panic_hook();

    if log::set_logger(&DEFAULT_LOGGER).is_ok() {
        log::set_max_level(log::LevelFilter::Info);
    }

    info!("Initialized wasm module");
}

#[wasm_bindgen]
pub struct RomInfo {
    game_code: String,
    game_title: String,
}

#[wasm_bindgen]
impl RomInfo {
    pub fn get_game_code(&self) -> String {
        self.game_code.clone()
    }

    pub fn get_game_title(&self) -> String {
        self.game_title.clone()
    }
}

impl From<cartridge::header::CartridgeHeader> for RomInfo {
    fn from(header: cartridge::header::CartridgeHeader) -> RomInfo {
        RomInfo {
            game_code: header.game_code.trim_end_matches('\0').trim().to_string(),
            game_title: header.game_title.trim_end_matches('\0').trim().to_string(),
        }
    }
}

#[wasm_bindgen]
pub fn parse_rom_header(rom_bin: &[u8]) -> Result<RomInfo, JsValue> {
    let extracted = cartridge::loader::extract_rom_bytes(rom_bin)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
    let header =
        cartridge::header::parse(&extracted).map_err(|e| JsValue::from_str(&e.to_string()))?;
    Ok(header.into())
}

#[wasm_bindgen]
pub fn extract_rom(rom_bin: &[u8]) -> Result<Uint8Array, JsValue> {
    let extracted = cartridge::loader::extract_rom_bytes(rom_bin)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
    Ok(Uint8Array::from(extracted.as_slice()))
}

#[wasm_bindgen]
pub fn validate_and_normalize_backup(
    rom_bin: &[u8],
    save_data: &[u8],
) -> Result<Uint8Array, JsValue> {
    let mut cart = cartridge::GamepakBuilder::new()
        .take_buffer(rom_bin.to_vec().into_boxed_slice())
        .without_backup_to_file()
        .build()
        .map_err(|e| JsValue::from_str(&e.to_string()))?;

    cart.import_backup(save_data)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;

    let normalized = cart
        .export_backup()
        .ok_or_else(|| JsValue::from_str("cartridge has no detected backup save memory"))?;
    Ok(Uint8Array::from(normalized.as_slice()))
}
