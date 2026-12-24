//! Presentation-only color profiles that mimic how GBA screens display RGB555 output.
//!
//! The emulator framebuffer always stays raw. Profiles only change the RGBA pixels written to
//! the canvas, through a lookup table shared by live and rewind rendering.

use wasm_bindgen::prelude::*;

const RGB555_COLORS: usize = 1 << 15;
const CHANNEL_LEVELS: usize = 1 << 5;
const CHANNEL_MASK: u32 = 0x1f;
const LCD_GAMMA: f64 = 2.2;

#[wasm_bindgen]
#[derive(Debug, Default, Copy, Clone, PartialEq, Eq)]
pub enum ColorProfile {
    #[default]
    Raw,
    /// Original GBA, reflective screen
    Agb001,
    /// GBA SP, backlit screen
    Ags101,
}

/// Linear-light color response of a GBA screen, with output channels in rows.
struct LcdResponse {
    matrix: [[f64; 3]; 3],
    luminance: f64,
}

// sRGB matrices by Pokefan531 and hunterk (public domain), from libretro/slang-shaders:
// gba-color.slang and sp101-color.slang.
const AGB_001: LcdResponse = LcdResponse {
    matrix: [
        [0.905, 0.195, -0.1],
        [0.1, 0.65, 0.25],
        [0.1575, 0.1425, 0.7],
    ],
    luminance: 0.91,
};
const AGS_101: LcdResponse = LcdResponse {
    matrix: [
        [0.96, 0.11, -0.07],
        [0.0325, 0.89, 0.0775],
        [0.001, -0.03, 1.029],
    ],
    luminance: 0.935,
};

/// Maps every RGB555 color (red in the low bits) to a canvas pixel in R, G, B, A byte order.
pub(crate) struct ColorLut(Box<[u32]>);

impl ColorLut {
    pub(crate) fn new(profile: ColorProfile) -> ColorLut {
        ColorLut(match profile {
            ColorProfile::Raw => build_lut(|rgb5| rgb5.map(|c| (c << 3) as u8)),
            ColorProfile::Agb001 => build_lcd_lut(&AGB_001),
            ColorProfile::Ags101 => build_lcd_lut(&AGS_101),
        })
    }

    pub(crate) fn as_slice(&self) -> &[u32] {
        &self.0
    }

    /// Looks up a framebuffer pixel (`0x00RRGGBB`, with 5 significant bits per channel).
    #[inline]
    pub(crate) fn rgba(&self, pixel: u32) -> [u8; 4] {
        let r = (pixel >> 19) & CHANNEL_MASK;
        let g = (pixel >> 11) & CHANNEL_MASK;
        let b = (pixel >> 3) & CHANNEL_MASK;
        self.0[(r | (g << 5) | (b << 10)) as usize].to_le_bytes()
    }
}

fn build_lut(to_rgb8: impl Fn([u32; 3]) -> [u8; 3]) -> Box<[u32]> {
    (0..RGB555_COLORS as u32)
        .map(|color| {
            let [r, g, b] = to_rgb8([0, 5, 10].map(|shift| (color >> shift) & CHANNEL_MASK));
            u32::from_le_bytes([r, g, b, u8::MAX])
        })
        .collect()
}

fn build_lcd_lut(lcd: &LcdResponse) -> Box<[u32]> {
    let mut linear = [0.0; CHANNEL_LEVELS];
    for (level, out) in linear.iter_mut().enumerate() {
        *out = (level as f64 / CHANNEL_MASK as f64).powf(LCD_GAMMA);
    }

    build_lut(|rgb5| {
        let [r, g, b] = rgb5.map(|c| linear[c as usize]);
        lcd.matrix.map(|row| {
            let light = (row[0] * r + row[1] * g + row[2] * b) * lcd.luminance;
            // Saturated colors can fall outside sRGB, so clamp before encoding.
            let encoded = light.clamp(0.0, 1.0).powf(1.0 / LCD_GAMMA);
            (encoded * 255.0).round() as u8
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LCD_PROFILES: [ColorProfile; 2] = [ColorProfile::Agb001, ColorProfile::Ags101];

    fn framebuffer_pixel(r: u32, g: u32, b: u32) -> u32 {
        (r << 19) | (g << 11) | (b << 3)
    }

    #[test]
    fn raw_profile_keeps_every_framebuffer_color() {
        let lut = ColorLut::new(ColorProfile::Raw);
        for color in 0..RGB555_COLORS as u32 {
            let pixel = framebuffer_pixel(color & 0x1f, (color >> 5) & 0x1f, color >> 10);
            let [_, r, g, b] = pixel.to_be_bytes();
            assert_eq!(lut.rgba(pixel), [r, g, b, 255], "color {color:#06x}");
        }
    }

    #[test]
    fn lcd_profiles_brighten_greys_from_black_to_the_screen_white_point() {
        for (profile, white) in LCD_PROFILES.into_iter().zip([244, 247]) {
            let lut = ColorLut::new(profile);
            let greys: Vec<[u8; 4]> = (0..CHANNEL_LEVELS as u32)
                .map(|level| lut.rgba(framebuffer_pixel(level, level, level)))
                .collect();

            assert_eq!(greys[0], [0, 0, 0, 255], "{profile:?} black");
            assert_eq!(greys[31], [white, white, white, 255], "{profile:?} white");
            for pair in greys.windows(2) {
                for channel in 0..3 {
                    assert!(pair[0][channel] < pair[1][channel], "{profile:?} {pair:?}");
                }
            }
        }
    }

    #[test]
    fn lcd_profiles_match_reference_primaries() {
        let primaries = [(31, 0, 0), (0, 31, 0), (0, 0, 31)];
        let expected = [
            [
                [233, 86, 105, 255],
                [116, 201, 101, 255],
                [0, 130, 208, 255],
            ],
            [[243, 52, 11, 255], [91, 235, 0, 255], [0, 77, 251, 255]],
        ];
        for (profile, expected) in LCD_PROFILES.into_iter().zip(expected) {
            let lut = ColorLut::new(profile);
            let actual = primaries.map(|(r, g, b)| lut.rgba(framebuffer_pixel(r, g, b)));
            assert_eq!(actual, expected, "{profile:?}");
        }
    }
}
