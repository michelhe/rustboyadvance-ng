use bit::BitIndex;
use js_sys::{Float32Array, Reflect, Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array};
use rustboyadvance_core::keypad as gba_keypad;
use rustboyadvance_core::prelude::*;
use rustboyadvance_utils::audio::SampleConsumer;
use rustboyadvance_utils::{Consumer, Observer};
use wasm_bindgen::Clamped;
use wasm_bindgen::prelude::*;
use web_sys::CanvasRenderingContext2d;

use crate::color_profile::{ColorLut, ColorProfile};

const BIOS_SIZE_BYTES: usize = 0x4000;
const DEFAULT_SAMPLE_RATE: u32 = 44_100;

#[wasm_bindgen]
pub struct Emulator {
    gba: GameBoyAdvance,
    audio_consumer: SampleConsumer,
    frame: Option<Box<[u8]>>,
    image_data: Option<(web_sys::ImageData, Uint8ClampedArray)>,
    color_lut: ColorLut,
}

fn translate_frame_to_u8(input_fb: &[u32], color_lut: &ColorLut, out_fb: &mut [u8]) {
    let (chunks, _) = out_fb.as_chunks_mut::<4>();
    for (&pixel, out) in input_fb.iter().zip(chunks.iter_mut()) {
        *out = color_lut.rgba(pixel);
    }
}

fn convert_sample(s: i16) -> f32 {
    (s as f32) / 32768.0
}

#[wasm_bindgen]
impl Emulator {
    #[wasm_bindgen(constructor)]
    pub fn new(bios: &[u8], rom: &[u8], sample_rate: u32) -> Result<Emulator, JsValue> {
        if bios.len() != BIOS_SIZE_BYTES {
            return Err(JsValue::from_str(&format!(
                "invalid BIOS size: {} bytes (expected {} bytes)",
                bios.len(),
                BIOS_SIZE_BYTES
            )));
        }

        let rate = if sample_rate == 0 {
            DEFAULT_SAMPLE_RATE
        } else {
            sample_rate
        };

        let (audio_device, audio_consumer) =
            SimpleAudioInterface::create_channel(rate as i32, None);

        let gamepak = GamepakBuilder::new()
            .take_buffer(rom.to_vec().into_boxed_slice())
            .without_backup_to_file()
            .build()
            .map_err(|e| JsValue::from_str(&e.to_string()))?;

        let gba = GameBoyAdvance::new(bios.to_vec().into_boxed_slice(), gamepak, audio_device);

        Ok(Emulator {
            gba,
            audio_consumer,
            frame: Some(vec![0; 240 * 160 * 4].into_boxed_slice()),
            image_data: None,
            color_lut: ColorLut::new(ColorProfile::default()),
        })
    }

    pub fn skip_bios(&mut self) {
        self.gba.skip_bios();
    }

    pub fn soft_reset(&mut self) {
        self.gba.soft_reset();
    }

    pub fn get_game_title(&self) -> String {
        self.gba
            .get_game_title()
            .trim_end_matches('\0')
            .trim()
            .to_string()
    }

    pub fn get_game_code(&self) -> String {
        self.gba
            .get_game_code()
            .trim_end_matches('\0')
            .trim()
            .to_string()
    }

    pub fn step_frame(&mut self) {
        self.gba.frame();
    }

    pub fn render_frame(&mut self, ctx: &CanvasRenderingContext2d) -> Result<(), JsValue> {
        let mut frame = self.frame.take().unwrap();
        translate_frame_to_u8(self.gba.get_frame_buffer(), &self.color_lut, &mut frame);

        let result = (|| -> Result<(), JsValue> {
            if let Some((image_data, data_view)) = &self.image_data {
                data_view.copy_from(&frame);
                ctx.put_image_data(image_data, 0.0, 0.0)?;
            } else {
                let image_data = web_sys::ImageData::new_with_u8_clamped_array_and_sh(
                    Clamped(&frame),
                    240,
                    160,
                )?;
                let data_view: Uint8ClampedArray =
                    Reflect::get(&image_data, &JsValue::from_str("data"))?.dyn_into()?;
                ctx.put_image_data(&image_data, 0.0, 0.0)?;
                self.image_data = Some((image_data, data_view));
            }
            Ok(())
        })();

        self.frame.replace(frame);
        result
    }

    /// Sets how `render_frame` colors the canvas. The framebuffer itself stays raw.
    pub fn set_color_profile(&mut self, profile: ColorProfile) {
        self.color_lut = ColorLut::new(profile);
    }

    /// Returns the active color table so rewind frames can be drawn exactly like live ones.
    pub fn get_color_lut(&self) -> Uint32Array {
        Uint32Array::from(self.color_lut.as_slice())
    }

    pub fn run_frame(&mut self, ctx: &CanvasRenderingContext2d) -> Result<(), JsValue> {
        self.step_frame();
        self.render_frame(ctx)
    }

    /// Sets all GBA buttons at once. Bit `k` = 1 means pressed (matches `gba_keypad::Keys`).
    pub fn set_pressed_keys(&mut self, pressed_mask: u16) {
        *self.gba.get_key_state_mut() = (!pressed_mask) & gba_keypad::KEYINPUT_ALL_RELEASED;
    }

    fn map_key(event_key: &str) -> Option<gba_keypad::Keys> {
        match event_key {
            "Enter" => Some(gba_keypad::Keys::Start),
            "Backspace" => Some(gba_keypad::Keys::Select),
            "ArrowUp" => Some(gba_keypad::Keys::Up),
            "ArrowDown" => Some(gba_keypad::Keys::Down),
            "ArrowLeft" => Some(gba_keypad::Keys::Left),
            "ArrowRight" => Some(gba_keypad::Keys::Right),
            "z" | "Z" => Some(gba_keypad::Keys::ButtonB),
            "x" | "X" => Some(gba_keypad::Keys::ButtonA),
            "a" | "A" => Some(gba_keypad::Keys::ButtonL),
            "s" | "S" => Some(gba_keypad::Keys::ButtonR),
            _ => None,
        }
    }

    pub fn key_down(&mut self, event_key: &str) {
        debug!("Key down: {}", event_key);
        if let Some(key) = Emulator::map_key(event_key) {
            self.gba.get_key_state_mut().set_bit(key as usize, false);
        }
    }

    pub fn key_up(&mut self, event_key: &str) {
        debug!("Key up: {}", event_key);
        if let Some(key) = Emulator::map_key(event_key) {
            self.gba.get_key_state_mut().set_bit(key as usize, true);
        }
    }

    pub fn has_backup(&self) -> bool {
        self.gba.has_backup()
    }

    pub fn is_backup_dirty(&self) -> bool {
        self.gba.is_backup_dirty()
    }

    pub fn clear_backup_dirty(&mut self) {
        self.gba.clear_backup_dirty();
    }

    pub fn export_backup(&self) -> Option<Uint8Array> {
        self.gba
            .export_backup()
            .map(|bytes| Uint8Array::from(bytes.as_slice()))
    }

    pub fn import_backup(&mut self, data: &[u8]) -> Result<(), JsValue> {
        self.gba
            .import_backup(data)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    pub fn save_state(&self) -> Result<Uint8Array, JsValue> {
        let bytes = self
            .gba
            .save_state()
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        Ok(Uint8Array::from(bytes.as_slice()))
    }

    pub fn restore_state(
        &mut self,
        state_data: &[u8],
        backup_data: Option<Vec<u8>>,
    ) -> Result<(), JsValue> {
        let previous_backup = if backup_data.is_none() {
            self.gba.export_backup()
        } else {
            None
        };

        self.gba
            .restore_state(state_data)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;

        if let Some(bytes) = backup_data.or(previous_backup) {
            self.gba
                .import_backup(&bytes)
                .map_err(|e| JsValue::from_str(&e.to_string()))?;
        }

        Ok(())
    }

    /// Restores an exact state snapshot (including cartridge backup RAM as of that snapshot)
    /// and flushes any pending audio samples. Used by deterministic gameplay rewind so
    /// in-game saves written during an abandoned future are rolled back consistently.
    pub fn restore_snapshot(&mut self, state_data: &[u8]) -> Result<(), JsValue> {
        self.gba
            .restore_state(state_data)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.discard_audio_samples();
        Ok(())
    }

    /// Sets `pressed_mask`, advances one frame, and discards generated audio samples.
    pub fn step_frame_headless(&mut self, pressed_mask: u16) {
        self.set_pressed_keys(pressed_mask);
        self.gba.frame();
        self.discard_audio_samples();
    }

    /// Replays a sequence of frame input masks without audio or canvas output.
    pub fn step_frames_headless(&mut self, pressed_masks: &[u16]) {
        for &mask in pressed_masks {
            self.set_pressed_keys(mask);
            self.gba.frame();
            self.discard_audio_samples();
        }
    }

    pub fn collect_audio_samples(&mut self) -> Result<Float32Array, JsValue> {
        let mut samples = Vec::with_capacity(self.audio_consumer.occupied_len());
        while let Some(sample) = self.audio_consumer.try_pop() {
            samples.push(convert_sample(sample));
        }

        Ok(Float32Array::from(samples.as_slice()))
    }

    pub fn discard_audio_samples(&mut self) {
        while self.audio_consumer.try_pop().is_some() {}
    }

    pub fn dump_cpu_registers_json(&self) -> String {
        self.gba.dump_cpu_registers_json()
    }

    pub fn dump_ppu_registers_json(&self) -> String {
        self.gba.dump_ppu_registers_json()
    }

    pub fn dump_apu_registers_json(&self) -> String {
        self.gba.dump_apu_registers_json()
    }

    pub fn dump_state_text(&self) -> String {
        self.gba.format_state_dump()
    }

    pub fn dump_iwram(&self) -> Uint8Array {
        Uint8Array::from(self.gba.get_iwram())
    }

    pub fn dump_ewram(&self) -> Uint8Array {
        Uint8Array::from(self.gba.get_ewram())
    }

    pub fn dump_vram(&self) -> Uint8Array {
        Uint8Array::from(self.gba.get_vram())
    }

    pub fn dump_oam(&self) -> Uint8Array {
        Uint8Array::from(self.gba.get_oam())
    }

    pub fn dump_palette_ram(&self) -> Uint8Array {
        Uint8Array::from(self.gba.get_palette_ram())
    }

    pub fn framebuffer_sha256(&self) -> String {
        self.gba.framebuffer_sha256_hex()
    }

    /// Return current 240x160 framebuffer packed as RGB24 (115,200 bytes) for fast screenshot capture.
    pub fn get_framebuffer_rgb24(&self) -> Uint8Array {
        let fb = self.gba.get_frame_buffer();
        let mut rgb = vec![0u8; fb.len() * 3];
        for (i, &px) in fb.iter().enumerate() {
            let base = i * 3;
            rgb[base] = ((px >> 16) & 0xff) as u8;
            rgb[base + 1] = ((px >> 8) & 0xff) as u8;
            rgb[base + 2] = (px & 0xff) as u8;
        }
        Uint8Array::from(rgb.as_slice())
    }

    /// Return current 240x160 framebuffer packed as RGB565 (76,800 bytes) for compact reverse frame caching.
    pub fn get_framebuffer_rgb565(&self) -> Uint16Array {
        let fb = self.gba.get_frame_buffer();
        let mut rgb565 = vec![0u16; fb.len()];
        for (out, &px) in rgb565.iter_mut().zip(fb.iter()) {
            let r = ((px >> 19) & 0x1f) as u16;
            let g = ((px >> 10) & 0x3f) as u16;
            let b = ((px >> 3) & 0x1f) as u16;
            *out = (r << 11) | (g << 5) | b;
        }
        Uint16Array::from(rgb565.as_slice())
    }
}
