use sdl2::image::{InitFlag, LoadSurface, Sdl2ImageContext};
use sdl2::pixels::{Color, PixelFormatEnum};
use sdl2::rect::Rect;
use sdl2::render::{Texture, TextureCreator, WindowCanvas};
use sdl2::surface::Surface;
use sdl2::video::WindowContext;
use sdl2::{Sdl, VideoSubsystem};

use rustboyadvance_core::gpu::{DISPLAY_HEIGHT, DISPLAY_WIDTH};

pub const SCREEN_WIDTH: u32 = DISPLAY_WIDTH as u32;
pub const SCREEN_HEIGHT: u32 = DISPLAY_HEIGHT as u32;

pub struct VideoContext {
    canvas: WindowCanvas,
    texture_creator: TextureCreator<WindowContext>,
    _video_subsystem: VideoSubsystem,
    _image_context: Sdl2ImageContext,
}

pub struct Renderer<'a> {
    texture: Texture<'a>,
    canvas: &'a mut WindowCanvas,
}

pub fn init(sdl_context: &Sdl) -> Result<VideoContext, Box<dyn std::error::Error>> {
    let video_subsystem = sdl_context.video()?;
    let image_context = sdl2::image::init(InitFlag::PNG | InitFlag::JPG)?;
    let mut window = video_subsystem
        .window("RustBoyAdvance", SCREEN_WIDTH * 3, SCREEN_HEIGHT * 3)
        .opengl()
        .position_centered()
        .resizable()
        .build()?;

    let window_icon = Surface::from_file("assets/icon.png")?;
    window.set_icon(window_icon);

    let mut canvas = window.into_canvas().accelerated().build()?;
    canvas.set_logical_size(SCREEN_WIDTH, SCREEN_HEIGHT)?;

    let texture_creator = canvas.texture_creator();

    Ok(VideoContext {
        canvas,
        texture_creator,
        _video_subsystem: video_subsystem,
        _image_context: image_context,
    })
}

impl VideoContext {
    pub fn renderer(&mut self) -> Result<Renderer<'_>, Box<dyn std::error::Error>> {
        let texture = self.texture_creator.create_texture_streaming(
            PixelFormatEnum::BGRA32,
            SCREEN_WIDTH,
            SCREEN_HEIGHT,
        )?;
        Ok(Renderer {
            texture,
            canvas: &mut self.canvas,
        })
    }
}

impl Renderer<'_> {
    pub fn set_window_title(&mut self, title: &str) {
        self.canvas.window_mut().set_title(title).unwrap();
    }

    pub fn render(&mut self, buffer: &[u32]) {
        self.texture
            .update(
                None,
                bytemuck::cast_slice::<u32, u8>(buffer),
                (SCREEN_WIDTH as usize) * 4,
            )
            .unwrap();
        self.canvas.set_draw_color(Color::RGB(0, 0, 0));
        self.canvas.clear();
        self.canvas
            .copy(
                &self.texture,
                None,
                Some(Rect::new(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT)),
            )
            .unwrap();
        self.canvas.present();
    }
}
