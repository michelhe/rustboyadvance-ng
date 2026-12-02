use super::super::regs::*;
use super::super::*;

use num_derive::{FromPrimitive, ToPrimitive};
use rustboyadvance_utils::index2d;

const OVRAM: u32 = 0x0601_0000;
const PALRAM_OFS_FG: u32 = 0x200;
const ATTRS_SIZE: u32 = 2 * 3 + 2;

struct ObjAttrs(Attribute0, Attribute1, Attribute2);

const AFFINE_FILL: u32 = 2 * 3;

impl ObjAttrs {
    fn size(&self) -> Option<(i32, i32)> {
        match (self.1.size(), self.0.shape()) {
            (0, 0) /* Square */  => Some((8, 8)),
            (1, 0) /* Square */  => Some((16, 16)),
            (2, 0) /* Square */  => Some((32, 32)),
            (3, 0) /* Square */  => Some((64, 64)),
            (0, 1) /* Wide */    => Some((16, 8)),
            (1, 1) /* Wide */    => Some((32, 8)),
            (2, 1) /* Wide */    => Some((32, 16)),
            (3, 1) /* Wide */    => Some((64, 32)),
            (0, 2) /* Tall */    => Some((8, 16)),
            (1, 2) /* Tall */    => Some((8, 32)),
            (2, 2) /* Tall */    => Some((16, 32)),
            (3, 2) /* Tall */    => Some((32, 64)),
            _ => None, // shape == 3 is prohibited and hidden on GBA hardware
        }
    }
    fn x_coord_signed(&self) -> i32 {
        let mut x = self.1.x_coord() as i16 as i32;
        if x >= (DISPLAY_WIDTH as i32) {
            x -= 1 << 9;
        }
        x
    }
    fn pixel_format(&self) -> PixelFormat {
        if self.0.is_8bpp() {
            PixelFormat::BPP8
        } else {
            PixelFormat::BPP4
        }
    }
    fn affine_index(&self) -> u32 {
        let attr1 = (self.1).0;
        ((attr1 >> 9) & 0x1f) as u32
    }
    fn is_obj_window(&self) -> bool {
        self.0.objmode() == ObjMode::Window
    }
}

impl Gpu {
    fn get_affine_matrix(&mut self, affine_index: u32) -> AffineMatrix {
        let mut offset = AFFINE_FILL + affine_index * 16 * 2;
        let pa = self.oam.read_16(offset) as i16 as i32;
        offset += 2 + AFFINE_FILL;
        let pb = self.oam.read_16(offset) as i16 as i32;
        offset += 2 + AFFINE_FILL;
        let pc = self.oam.read_16(offset) as i16 as i32;
        offset += 2 + AFFINE_FILL;
        let pd = self.oam.read_16(offset) as i16 as i32;

        AffineMatrix { pa, pb, pc, pd }
    }

    fn read_obj_attrs(&mut self, obj: usize) -> ObjAttrs {
        let addr = ATTRS_SIZE * (obj as u32);
        let attr0 = Attribute0(self.oam.read_16(addr));
        let attr1 = Attribute1(self.oam.read_16(addr + 2));
        let attr2 = Attribute2(self.oam.read_16(addr + 4));
        ObjAttrs(attr0, attr1, attr2)
    }

    #[inline]
    fn read_obj_pixel_index_bpp8(&mut self, tile_addr: u32, x: u32, y: u32) -> usize {
        let ofs = (OVRAM - VRAM_ADDR) | ((tile_addr + index2d!(u32, x, y, 8)) & 0x7FFF);
        self.vram.read_8(ofs) as usize
    }

    fn render_affine_obj(&mut self, attrs: ObjAttrs, _obj_num: usize) {
        let screen_y = self.vcount as i32;

        let ref_x = attrs.x_coord_signed();
        let Some((obj_w, obj_h)) = attrs.size() else {
            return;
        };

        let (bbox_w, bbox_h) = match attrs.0.objtype() {
            ObjType::AffineDoubleSize => (2 * obj_w, 2 * obj_h),
            _ => (obj_w, obj_h),
        };

        // Unsigned 8-bit wrapped vertical offset handles 128px double-size sprites wrapping past Y=255.
        let dy = (screen_y - attrs.0.y_coord() as i32) & 0xFF;
        if dy >= bbox_h {
            return;
        }

        if attrs.0.objmode() == ObjMode::Forbidden {
            return;
        }

        let is_8bpp = attrs.0.is_8bpp();
        let is_1d = self.dispcnt.obj_character_vram_mapping;
        let base_tile = if !is_1d && is_8bpp {
            (attrs.2.tile() & !1) as u32
        } else {
            attrs.2.tile() as u32
        };
        let tile_step: u32 = if is_8bpp { 2 } else { 1 };

        let pixel_format = attrs.pixel_format();
        let palette_bank = match pixel_format {
            PixelFormat::BPP4 => attrs.2.palette(),
            _ => 0u32,
        };

        let tile_array_width = match self.dispcnt.obj_mapping() {
            ObjMapping::OneDimension => obj_w / 8,
            ObjMapping::TwoDimension => {
                if is_8bpp {
                    16
                } else {
                    32
                }
            }
        };

        let affine_matrix = self.get_affine_matrix(attrs.affine_index());

        let half_width = bbox_w / 2;
        let half_height = bbox_h / 2;
        let screen_width = DISPLAY_WIDTH as i32;
        let obj_vsize = (self.mosaic.obj_vsize() + 1) as i32;
        let sample_dy = if attrs.0.mosaic() && obj_vsize > 1 {
            (dy - (screen_y % obj_vsize)).clamp(0, bbox_h - 1)
        } else {
            dy
        };
        let iy = sample_dy - half_height;

        macro_rules! render_loop {
            ($read_pixel_index_fn:ident) => {
                for ix in (-half_width)..(half_width) {
                    let screen_x = ref_x + half_width + ix;
                    if screen_x < 0 {
                        continue;
                    }
                    if screen_x >= screen_width {
                        break;
                    }
                    let cur = self.obj_buffer_get(screen_x as usize, screen_y as usize);
                    if cur.priority <= attrs.2.priority()
                        && !cur.color.is_transparent()
                        && !attrs.is_obj_window()
                    {
                        continue;
                    }

                    let transformed_x = (affine_matrix.pa * ix + affine_matrix.pb * iy) >> 8;
                    let transformed_y = (affine_matrix.pc * ix + affine_matrix.pd * iy) >> 8;
                    let texture_x = transformed_x + obj_w / 2;
                    let texture_y = transformed_y + obj_h / 2;
                    if texture_x >= 0 && texture_x < obj_w && texture_y >= 0 && texture_y < obj_h {
                        let tile_x = texture_x % 8;
                        let tile_y = texture_y % 8;
                        let tile_num = (base_tile
                            + index2d!(u32, texture_x / 8, texture_y / 8, tile_array_width)
                                * tile_step)
                            & 0x3FF;
                        let tile_addr = (OVRAM - VRAM_ADDR) + tile_num * 0x20;
                        if tile_addr < self.vram_obj_tiles_start {
                            continue;
                        }
                        let pixel_index =
                            self.$read_pixel_index_fn(tile_addr, tile_x as u32, tile_y as u32);
                        let pixel_color =
                            self.get_palette_color(pixel_index as u32, palette_bank, PALRAM_OFS_FG);
                        self.write_obj_pixel(
                            screen_x as usize,
                            screen_y as usize,
                            pixel_color,
                            &attrs,
                        );
                    }
                }
            };
        }

        match pixel_format {
            PixelFormat::BPP4 => render_loop!(read_pixel_index_bpp4),
            PixelFormat::BPP8 => render_loop!(read_obj_pixel_index_bpp8),
        }
    }

    fn render_normal_obj(&mut self, attrs: ObjAttrs, _obj_num: usize) {
        let screen_y = self.vcount as i32;

        let ref_x = attrs.x_coord_signed();
        let Some((obj_w, obj_h)) = attrs.size() else {
            return;
        };

        // Unsigned 8-bit wrapped vertical offset.
        let dy = (screen_y - attrs.0.y_coord() as i32) & 0xFF;
        if dy >= obj_h {
            return;
        }

        if attrs.0.objmode() == ObjMode::Forbidden {
            return;
        }

        let is_8bpp = attrs.0.is_8bpp();
        let is_1d = self.dispcnt.obj_character_vram_mapping;
        let base_tile = if !is_1d && is_8bpp {
            (attrs.2.tile() & !1) as u32
        } else {
            attrs.2.tile() as u32
        };
        let tile_step: u32 = if is_8bpp { 2 } else { 1 };

        let pixel_format = attrs.pixel_format();
        let palette_bank = match pixel_format {
            PixelFormat::BPP4 => attrs.2.palette(),
            _ => 0u32,
        };

        let tile_array_width = match self.dispcnt.obj_mapping() {
            ObjMapping::OneDimension => obj_w / 8,
            ObjMapping::TwoDimension => {
                if is_8bpp {
                    16
                } else {
                    32
                }
            }
        };

        // render the pixels
        let screen_width = DISPLAY_WIDTH as i32;
        let end_x = ref_x + obj_w;
        let obj_vsize = (self.mosaic.obj_vsize() + 1) as i32;
        let sample_dy = if attrs.0.mosaic() && obj_vsize > 1 {
            (dy - (screen_y % obj_vsize)).clamp(0, obj_h - 1)
        } else {
            dy
        };
        let sprite_y = if attrs.1.v_flip() {
            obj_h - sample_dy - 1
        } else {
            sample_dy
        };
        let tile_y = sprite_y % 8;

        macro_rules! render_loop {
            ($read_pixel_index_fn:ident) => {
                for screen_x in ref_x..end_x {
                    if screen_x < 0 {
                        continue;
                    }
                    if screen_x >= screen_width {
                        break;
                    }
                    let cur = self.obj_buffer_get(screen_x as usize, screen_y as usize);
                    if cur.priority <= attrs.2.priority()
                        && !cur.color.is_transparent()
                        && !attrs.is_obj_window()
                    {
                        continue;
                    }
                    let mut sprite_x = screen_x - ref_x;
                    sprite_x = if attrs.1.h_flip() {
                        obj_w - sprite_x - 1
                    } else {
                        sprite_x
                    };
                    let tile_x = sprite_x % 8;
                    let tile_num = (base_tile
                        + index2d!(u32, sprite_x / 8, sprite_y / 8, tile_array_width) * tile_step)
                        & 0x3FF;
                    let tile_addr = (OVRAM - VRAM_ADDR) + tile_num * 0x20;
                    if tile_addr < self.vram_obj_tiles_start {
                        continue;
                    }
                    let pixel_index =
                        self.$read_pixel_index_fn(tile_addr, tile_x as u32, tile_y as u32);
                    let pixel_color =
                        self.get_palette_color(pixel_index as u32, palette_bank, PALRAM_OFS_FG);
                    self.write_obj_pixel(screen_x as usize, screen_y as usize, pixel_color, &attrs);
                }
            };
        }

        match pixel_format {
            PixelFormat::BPP4 => render_loop!(read_pixel_index_bpp4),
            PixelFormat::BPP8 => render_loop!(read_obj_pixel_index_bpp8),
        }
    }

    fn write_obj_pixel(&mut self, x: usize, y: usize, pixel_color: Rgb15, attrs: &ObjAttrs) {
        let current_obj = self.obj_buffer_get_mut(x, y);
        let obj_mode = attrs.0.objmode();
        match obj_mode {
            ObjMode::Normal | ObjMode::Sfx => {
                if attrs.2.priority() < current_obj.priority || current_obj.color.is_transparent() {
                    if pixel_color != Rgb15::TRANSPARENT {
                        current_obj.color = pixel_color;
                        current_obj.alpha = obj_mode == ObjMode::Sfx;
                        current_obj.mosaic = attrs.0.mosaic();
                    }
                    current_obj.priority = attrs.2.priority();
                }
            }
            ObjMode::Window => {
                if pixel_color != Rgb15::TRANSPARENT {
                    current_obj.window = true;
                }
            }
            ObjMode::Forbidden => unreachable!(),
        }
    }

    pub(in super::super) fn render_objs(&mut self) {
        for obj_num in 0..128 {
            let obj = self.read_obj_attrs(obj_num);
            match obj.0.objtype() {
                ObjType::Hidden => continue,
                ObjType::Normal => self.render_normal_obj(obj, obj_num),
                ObjType::Affine | ObjType::AffineDoubleSize => self.render_affine_obj(obj, obj_num),
            }
        }
        self.apply_obj_horizontal_mosaic();
    }
}

#[derive(Debug, FromPrimitive, ToPrimitive, Copy, Clone, PartialEq, Eq)]
#[repr(u16)]
pub enum ObjMode {
    Normal = 0b00,
    Sfx = 0b01,
    Window = 0b10,
    Forbidden = 0b11,
}

impl From<u16> for ObjMode {
    fn from(v: u16) -> ObjMode {
        ObjMode::from_u16(v).unwrap()
    }
}

#[derive(Debug, FromPrimitive, ToPrimitive, Copy, Clone, PartialEq)]
enum ObjType {
    Normal = 0b00,
    Affine = 0b01,
    Hidden = 0b10,
    AffineDoubleSize = 0b11,
}

impl From<u16> for ObjType {
    fn from(v: u16) -> ObjType {
        ObjType::from_u16(v).unwrap()
    }
}

bitfield! {
    pub struct Attribute0(u16);
    u16;
    y_coord, _ : 7, 0;
    into ObjType, objtype, _: 9, 8;
    into ObjMode, objmode, _: 11, 10;
    pub mosaic, _: 12;
    is_8bpp, _: 13;
    shape, _: 15, 14;
}

bitfield! {
    pub struct Attribute1(u16);
    u16;
    x_coord, _ : 8, 0;
    h_flip, _: 12;
    v_flip, _: 13;
    size, _: 15, 14;
}

bitfield! {
    pub struct Attribute2(u16);
    u16;
    tile, _: 9, 0;
    priority, _: 11, 10;
    into u32, palette, _: 15, 12;
}
