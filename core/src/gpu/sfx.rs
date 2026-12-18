use std::cmp;

use arrayvec::ArrayVec;

use super::regs::*;

use super::layer::*;
use super::*;

impl Rgb15 {
    fn blend_with(self, other: Rgb15, my_weight: u16, other_weight: u16) -> Rgb15 {
        let r = cmp::min(31, (self.r() * my_weight + other.r() * other_weight) >> 4);
        let g = cmp::min(31, (self.g() * my_weight + other.g() * other_weight) >> 4);
        let b = cmp::min(31, (self.b() * my_weight + other.b() * other_weight) >> 4);
        Rgb15::from_rgb(r, g, b)
    }
}

/// Filters a background indexes array by whether they're active
fn filter_window_backgrounds(
    backgrounds: &[usize],
    window_flags: WindowFlags,
) -> ArrayVec<usize, 4> {
    backgrounds
        .iter()
        .copied()
        .filter(|bg| window_flags.bg_enabled(*bg))
        .collect()
}

impl Gpu {
    #[allow(unused)]
    fn layer_to_pixel(&mut self, x: usize, y: usize, layer: &RenderLayer) -> Rgb15 {
        match layer.kind {
            RenderLayerKind::Background0 => self.bg_line[0][x],
            RenderLayerKind::Background1 => self.bg_line[1][x],
            RenderLayerKind::Background2 => self.bg_line[2][x],
            RenderLayerKind::Background3 => self.bg_line[3][x],
            RenderLayerKind::Objects => self.obj_buffer_get(x, y).color,
            RenderLayerKind::Backdrop => Rgb15(self.palette_ram.read_16(0) & 0x7FFF),
        }
    }

    /// Composes the render layers into a final scanline while applying needed special effects, and render it to the frame buffer
    pub fn finalize_scanline(&mut self, bg_range: std::ops::Range<usize>) {
        let backdrop_color = Rgb15(self.palette_ram.read_16(0) & 0x7FFF);

        // filter out disabled backgrounds and sort by priority
        // the backgrounds are sorted once for the entire scanline
        let mut sorted_backgrounds: ArrayVec<usize, 4> =
            bg_range.filter(|bg| self.is_bg_enabled(*bg)).collect();
        sorted_backgrounds.sort_by_key(|bg| (self.bgcnt[*bg].priority, *bg));

        let y = self.vcount;
        self.win0.update_vcount(y);
        self.win1.update_vcount(y);
        let mut line = [0u32; DISPLAY_WIDTH];

        if !self.dispcnt.is_using_windows() {
            let win = WindowInfo::new(WindowType::WinNone, WindowFlags::all());
            for (x, pixel) in line.iter_mut().enumerate() {
                *pixel = self
                    .finalize_pixel(x, y, &win, &sorted_backgrounds, backdrop_color)
                    .to_rgb24();
            }
        } else {
            let mut occupied = [false; DISPLAY_WIDTH];
            let mut occupied_count = 0;
            if self.dispcnt.enable_window0 && self.win0.in_window_y {
                let win = WindowInfo::new(WindowType::Win0, self.win0.flags);
                let backgrounds = filter_window_backgrounds(&sorted_backgrounds, win.flags);
                for (x, is_occupied) in occupied.iter_mut().enumerate() {
                    if !self.win0.contains_x(x) {
                        continue;
                    }
                    line[x] = self
                        .finalize_pixel(x, y, &win, &backgrounds, backdrop_color)
                        .to_rgb24();
                    *is_occupied = true;
                    occupied_count += 1;
                }
            }
            if occupied_count < DISPLAY_WIDTH
                && self.dispcnt.enable_window1
                && self.win1.in_window_y
            {
                let win = WindowInfo::new(WindowType::Win1, self.win1.flags);
                let backgrounds = filter_window_backgrounds(&sorted_backgrounds, win.flags);
                for (x, is_occupied) in occupied.iter_mut().enumerate() {
                    if *is_occupied || !self.win1.contains_x(x) {
                        continue;
                    }
                    line[x] = self
                        .finalize_pixel(x, y, &win, &backgrounds, backdrop_color)
                        .to_rgb24();
                    *is_occupied = true;
                    occupied_count += 1;
                }
            }
            if occupied_count < DISPLAY_WIDTH {
                let win_out = WindowInfo::new(WindowType::WinOut, self.winout_flags);
                let win_out_backgrounds =
                    filter_window_backgrounds(&sorted_backgrounds, win_out.flags);
                if self.dispcnt.enable_obj_window {
                    let win_obj = WindowInfo::new(WindowType::WinObj, self.winobj_flags);
                    let win_obj_backgrounds =
                        filter_window_backgrounds(&sorted_backgrounds, win_obj.flags);
                    for (x, is_occupied) in occupied.iter().enumerate().take(DISPLAY_WIDTH) {
                        if *is_occupied {
                            continue;
                        }
                        let obj_entry = self.obj_buffer_get(x, y);
                        if obj_entry.window {
                            // WinObj
                            line[x] = self
                                .finalize_pixel(
                                    x,
                                    y,
                                    &win_obj,
                                    &win_obj_backgrounds,
                                    backdrop_color,
                                )
                                .to_rgb24();
                        } else {
                            // WinOut
                            line[x] = self
                                .finalize_pixel(
                                    x,
                                    y,
                                    &win_out,
                                    &win_out_backgrounds,
                                    backdrop_color,
                                )
                                .to_rgb24();
                        }
                    }
                } else {
                    for (x, is_occupied) in occupied.iter().enumerate() {
                        if *is_occupied {
                            continue;
                        }
                        line[x] = self
                            .finalize_pixel(x, y, &win_out, &win_out_backgrounds, backdrop_color)
                            .to_rgb24();
                    }
                }
            }
        }

        let row_start = y * DISPLAY_WIDTH;
        self.frame_buffer[row_start..row_start + DISPLAY_WIDTH].copy_from_slice(&line);
    }

    #[must_use]
    fn finalize_pixel(
        &self,
        x: usize,
        y: usize,
        win: &WindowInfo,
        backgrounds: &[usize],
        backdrop_color: Rgb15,
    ) -> Rgb15 {
        // The backdrop layer is the default
        let backdrop_layer = RenderLayer::backdrop(backdrop_color);

        // Backgrounds are already sorted
        // lets start by taking the first 2 backgrounds that have an opaque pixel at x
        let mut it = backgrounds
            .iter()
            .filter(|i| !self.bg_line[**i][x].is_transparent())
            .take(2);

        let mut top_layer = it.next().map_or(backdrop_layer, |bg| {
            RenderLayer::background(*bg, self.bg_line[*bg][x], self.bgcnt[*bg].priority)
        });

        let mut bot_layer = it.next().map_or(backdrop_layer, |bg| {
            RenderLayer::background(*bg, self.bg_line[*bg][x], self.bgcnt[*bg].priority)
        });

        drop(it);

        // Now that backgrounds are taken care of, we need to check if there is an object pixel that takes priority of one of the layers
        let obj_entry = self.obj_buffer_get(x, y);
        if win.flags.obj_enabled() && self.dispcnt.enable_obj && !obj_entry.color.is_transparent() {
            let obj_layer = RenderLayer::objects(obj_entry.color, obj_entry.priority);
            if obj_layer.priority <= top_layer.priority {
                bot_layer = top_layer;
                top_layer = obj_layer;
            } else if obj_layer.priority <= bot_layer.priority {
                bot_layer = obj_layer;
            }
        }

        let top_flags = self.bldcnt.target1;
        let bot_flags = self.bldcnt.target2;

        let sfx_enabled =
            self.bldcnt.mode != BlendMode::BldNone && top_flags.contains_render_layer(&top_layer); // sfx must at least have a first target configured

        if top_layer.is_object() && obj_entry.alpha && bot_flags.contains_render_layer(&bot_layer) {
            self.do_alpha(top_layer.pixel, bot_layer.pixel)
        } else if win.flags.sfx_enabled() && sfx_enabled {
            let (top_layer, bot_layer) = (top_layer, bot_layer);
            match self.bldcnt.mode {
                BlendMode::BldAlpha => {
                    if bot_flags.contains_render_layer(&bot_layer) {
                        self.do_alpha(top_layer.pixel, bot_layer.pixel)
                    } else {
                        // alpha blending must have a 2nd target
                        top_layer.pixel
                    }
                }
                BlendMode::BldWhite => self.do_brighten(top_layer.pixel),

                BlendMode::BldBlack => self.do_darken(top_layer.pixel),

                BlendMode::BldNone => top_layer.pixel,
            }
        } else {
            // no blending, just use the top pixel
            top_layer.pixel
        }
    }

    #[inline]
    fn do_alpha(&self, upper: Rgb15, lower: Rgb15) -> Rgb15 {
        let eva = self.bldalpha.eva;
        let evb = self.bldalpha.evb;
        upper.blend_with(lower, eva, evb)
    }

    #[inline]
    fn do_brighten(&self, c: Rgb15) -> Rgb15 {
        let evy = self.bldy;
        c.blend_with(Rgb15::WHITE, 16 - evy, evy)
    }

    #[inline]
    fn do_darken(&self, c: Rgb15) -> Rgb15 {
        let evy = self.bldy;
        c.blend_with(Rgb15::BLACK, 16 - evy, evy)
    }
}
