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
    fn layer_to_pixel(&mut self, x: usize, layer: &RenderLayer) -> Rgb15 {
        match layer.kind {
            RenderLayerKind::Background0 => self.bg_line[0][x],
            RenderLayerKind::Background1 => self.bg_line[1][x],
            RenderLayerKind::Background2 => self.bg_line[2][x],
            RenderLayerKind::Background3 => self.bg_line[3][x],
            RenderLayerKind::Objects => self.obj_buffer_get(x).color,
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
                    .finalize_pixel(x, &win, &sorted_backgrounds, backdrop_color)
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
                        .finalize_pixel(x, &win, &backgrounds, backdrop_color)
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
                        .finalize_pixel(x, &win, &backgrounds, backdrop_color)
                        .to_rgb24();
                    *is_occupied = true;
                    occupied_count += 1;
                }
            }
            if occupied_count < DISPLAY_WIDTH {
                let win_out = WindowInfo::new(WindowType::WinOut, self.winout_flags);
                let win_out_backgrounds =
                    filter_window_backgrounds(&sorted_backgrounds, win_out.flags);
                if self.dispcnt.enable_obj_window && self.dispcnt.enable_obj {
                    let win_obj = WindowInfo::new(WindowType::WinObj, self.winobj_flags);
                    let win_obj_backgrounds =
                        filter_window_backgrounds(&sorted_backgrounds, win_obj.flags);
                    for (x, is_occupied) in occupied.iter().enumerate().take(DISPLAY_WIDTH) {
                        if *is_occupied {
                            continue;
                        }
                        let obj_entry = self.obj_buffer_get(x);
                        if obj_entry.window {
                            // WinObj
                            line[x] = self
                                .finalize_pixel(x, &win_obj, &win_obj_backgrounds, backdrop_color)
                                .to_rgb24();
                        } else {
                            // WinOut
                            line[x] = self
                                .finalize_pixel(x, &win_out, &win_out_backgrounds, backdrop_color)
                                .to_rgb24();
                        }
                    }
                } else {
                    for (x, is_occupied) in occupied.iter().enumerate() {
                        if *is_occupied {
                            continue;
                        }
                        line[x] = self
                            .finalize_pixel(x, &win_out, &win_out_backgrounds, backdrop_color)
                            .to_rgb24();
                    }
                }
            }
        }

        let row_start = y * DISPLAY_WIDTH;
        self.frame_buffer[row_start..row_start + DISPLAY_WIDTH].copy_from_slice(&line);
    }

    #[inline(always)]
    #[must_use]
    fn finalize_pixel(
        &self,
        x: usize,
        win: &WindowInfo,
        backgrounds: &[usize],
        backdrop_color: Rgb15,
    ) -> Rgb15 {
        let obj_entry = self.obj_buffer_get(x);
        let has_obj =
            win.flags.obj_enabled() && self.dispcnt.enable_obj && !obj_entry.color.is_transparent();

        // Fast path when no blending can occur on this pixel: return the top-most opaque layer directly
        if (self.bldcnt.mode == BlendMode::BldNone || !win.flags.sfx_enabled())
            && (!has_obj || !obj_entry.alpha)
        {
            let mut top_pixel = backdrop_color;
            let mut top_prio = 4u16;
            for &bg in backgrounds {
                let px = self.bg_line[bg][x];
                if !px.is_transparent() {
                    top_pixel = px;
                    top_prio = self.bgcnt[bg].priority;
                    break;
                }
            }
            if has_obj && obj_entry.priority <= top_prio {
                return obj_entry.color;
            }
            return top_pixel;
        }

        // The backdrop layer is the default
        let backdrop_layer = RenderLayer::backdrop(backdrop_color);

        // Backgrounds are already sorted: take the first 2 opaque backgrounds at x
        let mut top_layer = backdrop_layer;
        let mut bot_layer = backdrop_layer;
        let mut found = 0u8;
        for &bg in backgrounds {
            let px = self.bg_line[bg][x];
            if !px.is_transparent() {
                let layer = RenderLayer::background(bg, px, self.bgcnt[bg].priority);
                if found == 0 {
                    top_layer = layer;
                    found = 1;
                } else {
                    bot_layer = layer;
                    break;
                }
            }
        }

        // Check if an object pixel takes priority over one of the background layers
        if has_obj {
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
                    if top_layer.kind != RenderLayerKind::Backdrop
                        && bot_flags.contains_render_layer(&bot_layer)
                    {
                        self.do_alpha(top_layer.pixel, bot_layer.pixel)
                    } else {
                        // alpha blending must have a 2nd target (backdrop cannot blend with itself)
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
        let eva = self.bldalpha.eva.min(16);
        let evb = self.bldalpha.evb.min(16);
        upper.blend_with(lower, eva, evb)
    }

    #[inline]
    fn do_brighten(&self, c: Rgb15) -> Rgb15 {
        let evy = self.bldy.min(16);
        c.blend_with(Rgb15::WHITE, 16 - evy, evy)
    }

    #[inline]
    fn do_darken(&self, c: Rgb15) -> Rgb15 {
        let evy = self.bldy.min(16);
        let r = c.r() - ((c.r() * evy) >> 4);
        let g = c.g() - ((c.g() * evy) >> 4);
        let b = c.b() - ((c.b() * evy) >> 4);
        Rgb15::from_rgb(r, g, b)
    }
}
