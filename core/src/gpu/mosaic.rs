use super::*;

impl Gpu {
    pub(super) fn apply_bg_horizontal_mosaic(&mut self, bg: usize) {
        if !self.bgcnt[bg].mosaic {
            return;
        }
        let hsize = (self.mosaic.bg_hsize() + 1) as usize;
        if hsize <= 1 {
            return;
        }
        let line = &mut self.bg_line[bg];
        let mut src = 0usize;
        let mut count = 0usize;
        for x in 0..DISPLAY_WIDTH {
            if count == 0 {
                src = x;
            } else {
                line[x] = line[src];
            }
            count += 1;
            if count == hsize {
                count = 0;
            }
        }
    }

    pub(super) fn apply_obj_horizontal_mosaic(&mut self) {
        let hsize = (self.mosaic.obj_hsize() + 1) as usize;
        if hsize <= 1 {
            return;
        }
        let y = self.vcount;
        let mut latched = ObjBufferEntry::default();
        let mut count = 0usize;
        for x in 0..DISPLAY_WIDTH {
            if count == 0 {
                let entry = *self.obj_buffer_get(x, y);
                latched = if entry.mosaic {
                    entry
                } else {
                    ObjBufferEntry::default()
                };
            } else {
                let cur = self.obj_buffer_get_mut(x, y);
                if cur.mosaic {
                    if latched.mosaic {
                        cur.color = latched.color;
                        cur.alpha = latched.alpha;
                        cur.priority = latched.priority;
                    } else {
                        latched = *cur;
                    }
                } else {
                    latched = ObjBufferEntry::default();
                }
            }
            count += 1;
            if count == hsize {
                count = 0;
            }
        }
    }
}
