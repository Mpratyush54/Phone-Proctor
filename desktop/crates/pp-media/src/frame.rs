//! Video frames as WebRTC takes them: I420 (BT.601, studio range), even dimensions.

/// One I420 frame: a full-size luma plane and quarter-size chroma planes.
#[derive(Debug, Clone, PartialEq)]
pub struct VideoFrame {
    pub width: u32,
    pub height: u32,
    pub y: Vec<u8>,
    pub u: Vec<u8>,
    pub v: Vec<u8>,
}

/// One 10 ms chunk of 48 kHz mono 16-bit audio (480 samples), as the microphone track takes it.
#[derive(Debug, Clone, PartialEq)]
pub struct AudioChunk {
    pub samples: Vec<i16>,
}

pub const AUDIO_RATE: u32 = 48_000;
pub const AUDIO_CHUNK: usize = 480;

fn luma(r: i32, g: i32, b: i32) -> u8 {
    (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16).clamp(0, 255) as u8
}
fn chroma(r: i32, g: i32, b: i32) -> (u8, u8) {
    let u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
    let v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
    (u.clamp(0, 255) as u8, v.clamp(0, 255) as u8)
}

impl VideoFrame {
    /// Convert packed pixels (`channels` = 3 for RGB, 4 for RGBA; alpha ignored). Odd widths and
    /// heights lose their last column or row. None when the buffer is too small or the image empty.
    pub fn from_packed(width: u32, height: u32, channels: usize, pixels: &[u8]) -> Option<VideoFrame> {
        if !(channels == 3 || channels == 4) || pixels.len() < width as usize * height as usize * channels {
            return None;
        }
        let (w, h) = (width & !1, height & !1);
        if w == 0 || h == 0 {
            return None;
        }
        let (wu, hu) = (w as usize, h as usize);
        let stride = width as usize * channels;
        let mut y = vec![0u8; wu * hu];
        let mut u = vec![0u8; wu / 2 * hu / 2];
        let mut v = vec![0u8; wu / 2 * hu / 2];
        let px = |row: usize, col: usize| {
            let i = row * stride + col * channels;
            (pixels[i] as i32, pixels[i + 1] as i32, pixels[i + 2] as i32)
        };
        for row in 0..hu {
            for col in 0..wu {
                let (r, g, b) = px(row, col);
                y[row * wu + col] = luma(r, g, b);
            }
        }
        for row in (0..hu).step_by(2) {
            for col in (0..wu).step_by(2) {
                let mut sum = (0, 0, 0);
                for (dr, dc) in [(0, 0), (0, 1), (1, 0), (1, 1)] {
                    let (r, g, b) = px(row + dr, col + dc);
                    sum = (sum.0 + r, sum.1 + g, sum.2 + b);
                }
                let (cu, cv) = chroma(sum.0 / 4, sum.1 / 4, sum.2 / 4);
                let i = row / 2 * (wu / 2) + col / 2;
                u[i] = cu;
                v[i] = cv;
            }
        }
        Some(VideoFrame { width: w, height: h, y, u, v })
    }
}

/// Nearest-neighbour downscale of packed pixels so the result fits `max_w` x `max_h` (aspect kept).
/// Screens are captured at full resolution; the screen track is sent at most 1280 x 720.
pub fn fit(width: u32, height: u32, channels: usize, pixels: &[u8], max_w: u32, max_h: u32) -> (u32, u32, Vec<u8>) {
    if width <= max_w && height <= max_h {
        return (width, height, pixels.to_vec());
    }
    let scale = (max_w as f64 / width as f64).min(max_h as f64 / height as f64);
    let (nw, nh) = (((width as f64 * scale).round() as u32).max(2), ((height as f64 * scale).round() as u32).max(2));
    let mut out = Vec::with_capacity(nw as usize * nh as usize * channels);
    for row in 0..nh {
        let sr = ((row as f64 + 0.5) / scale) as usize;
        let sr = sr.min(height as usize - 1);
        for col in 0..nw {
            let sc = (((col as f64 + 0.5) / scale) as usize).min(width as usize - 1);
            let i = (sr * width as usize + sc) * channels;
            out.extend_from_slice(&pixels[i..i + channels]);
        }
    }
    (nw, nh, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_convert_to_bt601_i420() {
        let white = VideoFrame::from_packed(2, 2, 3, &[255; 12]).unwrap();
        assert_eq!((white.y[0], white.u[0], white.v[0]), (235, 128, 128));
        let black = VideoFrame::from_packed(2, 2, 4, &[0, 0, 0, 255].repeat(4)).unwrap();
        assert_eq!((black.y[0], black.u[0], black.v[0]), (16, 128, 128));
        let red = VideoFrame::from_packed(2, 2, 3, &[255, 0, 0].repeat(4)).unwrap();
        assert_eq!((red.y[0], red.u[0], red.v[0]), (82, 90, 240));
    }

    #[test]
    fn odd_sizes_are_cropped_to_even_and_short_buffers_refused() {
        let f = VideoFrame::from_packed(5, 3, 3, &[10; 45]).unwrap();
        assert_eq!((f.width, f.height, f.y.len(), f.u.len()), (4, 2, 8, 2));
        assert!(VideoFrame::from_packed(4, 4, 3, &[0; 47]).is_none());
        assert!(VideoFrame::from_packed(1, 1, 3, &[0; 3]).is_none());
        assert!(VideoFrame::from_packed(2, 2, 2, &[0; 8]).is_none());
    }

    #[test]
    fn chroma_is_the_average_of_each_two_by_two_block() {
        // Left column red, right column blue: one chroma sample from their average.
        let px = [255, 0, 0, 0, 0, 255, 255, 0, 0, 0, 0, 255];
        let f = VideoFrame::from_packed(2, 2, 3, &px).unwrap();
        let (u, v) = chroma(127, 0, 127);
        assert_eq!((f.u[0], f.v[0]), (u, v));
        assert_ne!(f.y[0], f.y[1]);
    }

    #[test]
    fn screens_are_fitted_keeping_their_shape() {
        let (w, h, px) = fit(2560, 1440, 4, &vec![7; 2560 * 1440 * 4], 1280, 720);
        assert_eq!((w, h, px.len()), (1280, 720, 1280 * 720 * 4));
        let (w, h, _) = fit(1920, 1200, 4, &vec![0; 1920 * 1200 * 4], 1280, 720);
        assert_eq!((w, h), (1152, 720));
        let (w, h, px) = fit(640, 480, 3, &[1; 640 * 480 * 3], 1280, 720);
        assert_eq!((w, h, px.len()), (640, 480, 640 * 480 * 3));
    }
}
