//! League's own mouse pointers, read from the game installed on this PC when
//! one is first shown. Nothing of Riot's is shipped with the app: the art is
//! unpacked from the game's archive, scaled to pointer size and kept as PNG in
//! the app's cache. Files are only read; the running game is never touched.

use crate::client_media::{entry, xxh64};
use crate::utils::app_data_dir;
use std::path::{Path, PathBuf};

const ARCHIVE: &str = r"Game\DATA\FINAL\UI.wad.client";
/// Design, shape and the picture's path in the archive: League's current
/// pointers and the ones of its "legacy cursor" option.
const ART: [(&str, &str, &str); 4] = [
    ("new", "arrow", "assets/ux/cursors/upscaled/hover_precise.tga"),
    ("new", "hand", "assets/ux/cursors/upscaled/usehover_precise.tga"),
    ("legacy", "arrow", "assets/ux/cursors/hand1.tga"),
    ("legacy", "hand", "assets/ux/cursors/hand2.tga"),
];
/// The pointer is 32 px on screen; the others serve 150 % and 200 % display scaling.
const SIZES: [u32; 3] = [32, 48, 64];
/// The art is 48 or 128 px square; anything far from that is not a pointer.
const MAX_SIDE: usize = 512;
const MAX_BYTES: u32 = 2 * 1024 * 1024;

/// True when every pointer of both designs can be shown.
pub fn available() -> bool {
    ART.iter().all(|art| SIZES.iter().all(|&size| load(art, size).is_some()))
}

/// The PNG of `<design>/<shape>-<size>.png`, or `None` when League or the art is not there.
pub fn picture(name: &str) -> Option<Vec<u8>> {
    ART.iter().find_map(|art| {
        let &size = SIZES.iter().find(|&&size| name == format!("{}/{}-{size}.png", art.0, art.1))?;
        load(art, size)
    })
}

fn cache_file(directory: &Path, art: &(&str, &str, &str), size: u32) -> PathBuf {
    directory.join(format!("{}-{}-{size}.png", art.0, art.1))
}

fn load(art: &(&str, &str, &str), size: u32) -> Option<Vec<u8>> {
    let directory = app_data_dir().ok()?.join("cache").join("cursors");
    let file = cache_file(&directory, art, size);
    let archive = crate::game_settings::install_dir().map(|install| install.join(ARCHIVE));
    let modified = |path: &Path| std::fs::metadata(path).and_then(|data| data.modified()).ok();
    // A game patch rewrites the archive: the kept picture is then made again.
    let outdated = archive.as_deref().and_then(modified).is_some_and(|patched| modified(&file).is_none_or(|kept| kept < patched));
    if !outdated {
        if let Some(bytes) = std::fs::read(&file).ok().filter(|bytes| !bytes.is_empty()) {
            return Some(bytes);
        }
    }
    let source = entry(&archive?, xxh64(art.2.as_bytes()), MAX_BYTES)?;
    let (side, pixels) = decode_tga(&source)?;
    let png = encode_png(&scale(&pixels, side, size as usize), size)?;
    // A failed write only means the picture is made again next time.
    if std::fs::create_dir_all(&directory).is_ok() {
        if let Ok(mut temporary) = tempfile::NamedTempFile::new_in(&directory) {
            use std::io::Write;
            if temporary.write_all(&png).is_ok() {
                let _ = temporary.persist(&file);
            }
        }
    }
    Some(png)
}

/// A square 32-bit TGA, plain or run-length packed, as top-down RGBA.
fn decode_tga(bytes: &[u8]) -> Option<(usize, Vec<u8>)> {
    let header = bytes.get(..18)?;
    let (kind, depth, descriptor) = (header[2], header[16], header[17]);
    let width = usize::from(u16::from_le_bytes([header[12], header[13]]));
    let height = usize::from(u16::from_le_bytes([header[14], header[15]]));
    // No colour map, not mirrored.
    if header[1] != 0 || !matches!(kind, 2 | 10) || depth != 32 || descriptor & 0x10 != 0 || width != height || width == 0 || width > MAX_SIDE {
        return None;
    }
    let length = width * height * 4;
    let mut data = bytes.get(18 + usize::from(header[0])..)?;
    let mut raw = Vec::with_capacity(length);
    if kind == 2 {
        raw.extend_from_slice(data.get(..length)?);
    } else {
        while raw.len() < length {
            let (&packet, rest) = data.split_first()?;
            let count = usize::from(packet & 0x7f) + 1;
            // A set top bit repeats one pixel, else the pixels follow one by one.
            let stored = if packet & 0x80 != 0 { 4 } else { count * 4 };
            let pixels = rest.get(..stored)?;
            if packet & 0x80 != 0 {
                (0..count).for_each(|_| raw.extend_from_slice(pixels));
            } else {
                raw.extend_from_slice(pixels);
            }
            data = &rest[stored..];
        }
        raw.truncate(length);
    }
    let top_down = descriptor & 0x20 != 0;
    let mut rgba = Vec::with_capacity(length);
    for y in 0..height {
        let row = if top_down { y } else { height - 1 - y } * width * 4;
        for &[blue, green, red, alpha] in raw[row..row + width * 4].as_chunks::<4>().0 {
            rgba.extend_from_slice(&[red, green, blue, alpha]);
        }
    }
    Some((width, rgba))
}

/// Area average to a `size` square, weighted by opacity so the clear
/// surroundings do not darken the edges.
fn scale(source: &[u8], side: usize, size: usize) -> Vec<u8> {
    let step = side as f32 / size as f32;
    // The source pixels under one target pixel, with how much of each is covered.
    let span = |index: usize| {
        let (from, to) = (index as f32 * step, (index + 1) as f32 * step);
        (from as usize..(to.ceil() as usize).min(side)).map(move |at| (at, to.min(at as f32 + 1.0) - from.max(at as f32)))
    };
    let mut target = Vec::with_capacity(size * size * 4);
    for y in 0..size {
        for x in 0..size {
            let (mut colour, mut alpha, mut area) = ([0.0f32; 3], 0.0f32, 0.0f32);
            for (row, tall) in span(y) {
                for (column, wide) in span(x) {
                    let pixel = &source[(row * side + column) * 4..][..4];
                    let weight = tall * wide;
                    let opacity = weight * f32::from(pixel[3]);
                    for (sum, &channel) in colour.iter_mut().zip(pixel) {
                        *sum += opacity * f32::from(channel);
                    }
                    alpha += opacity;
                    area += weight;
                }
            }
            for sum in colour {
                target.push(if alpha > 0.0 { (sum / alpha).round() as u8 } else { 0 });
            }
            target.push((alpha / area).round() as u8);
        }
    }
    target
}

fn encode_png(rgba: &[u8], size: u32) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, size, size);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().ok()?;
    writer.write_image_data(rgba).ok()?;
    writer.finish().ok()?;
    Some(bytes)
}
