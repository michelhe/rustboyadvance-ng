use serde::{Deserialize, Serialize};

use super::WindowFlags;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Window {
    pub left: u8,
    pub right: u8,
    pub top: u8,
    pub bottom: u8,
    pub flags: WindowFlags,
    pub in_window_y: bool,
}

impl Window {
    pub fn inside(&self, x: usize, y: usize) -> bool {
        self.contains_x(x) && self.contains_y(y)
    }

    #[inline]
    pub fn left(&self) -> usize {
        self.left as usize
    }

    #[inline]
    pub fn right(&self) -> usize {
        self.right as usize
    }

    #[inline]
    pub fn top(&self) -> usize {
        self.top as usize
    }

    #[inline]
    pub fn bottom(&self) -> usize {
        self.bottom as usize
    }

    #[inline]
    pub fn update_vcount(&mut self, vcount: usize) {
        if vcount == self.top as usize {
            self.in_window_y = true;
        }
        if vcount == self.bottom as usize {
            self.in_window_y = false;
        }
    }

    #[inline]
    pub fn contains_x(&self, x: usize) -> bool {
        let left = self.left as usize;
        let right = self.right as usize;
        if left <= right {
            x >= left && x < right
        } else {
            x >= left || x < right
        }
    }

    #[inline]
    pub fn contains_y(&self, y: usize) -> bool {
        let top = self.top as usize;
        let bottom = self.bottom as usize;
        if top <= bottom {
            y >= top && y < bottom
        } else {
            y >= top || y < bottom
        }
    }
}

#[derive(Debug, PartialEq, Eq, Copy, Clone)]
pub enum WindowType {
    Win0,
    Win1,
    WinObj,
    WinOut,
    WinNone,
}

#[derive(Debug)]
pub struct WindowInfo {
    pub typ: WindowType,
    pub flags: WindowFlags,
}

impl WindowInfo {
    pub fn new(typ: WindowType, flags: WindowFlags) -> WindowInfo {
        WindowInfo { typ, flags }
    }

    #[inline]
    pub fn is_none(&self) -> bool {
        self.typ == WindowType::WinNone
    }
}
