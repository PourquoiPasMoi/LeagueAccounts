//! Champion and skin pictures, downloaded from CommunityDragon the first time
//! they are shown and kept on disk afterwards, so each image costs bandwidth
//! once. Served to the web view through the `lacache` URI scheme.

use crate::logging::{self, Event, Reason};
use crate::utils::app_data_dir;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::Duration;

const ORIGIN: &str = "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/";
/// Pictures the client does not serve over its API, from CommunityDragon's copy
/// of the game files: `x-ux/` = the game's own interface (in-game scoreboard
/// and minimap icons), `x-mh/` = the client's match history screen, `x-aug/` = OP.GG's ARAM: Mayhem augment icons,
/// `x-loot/` = the client's loot screen (read from the installed client first).
const EXTRA: [(&str, &str); 4] = [
    ("x-loot/", "https://raw.communitydragon.org/latest/plugins/rcp-fe-lol-loot/global/default/"),
    ("x-aug/", "https://opgg-static.akamaized.net/meta/images/lol/latest/aram-augment/"),
    ("x-ux/", "https://raw.communitydragon.org/latest/game/assets/ux/"),
    ("x-mh/", "https://raw.communitydragon.org/latest/plugins/rcp-fe-lol-match-history/global/default/"),
];
/// Larger answers are refused: no picture the app shows is this big.
const MAX_BYTES: u64 = 8 * 1024 * 1024;

static CLIENT: LazyLock<Option<reqwest::blocking::Client>> = LazyLock::new(|| {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .ok()
});

/// Only lower-case game-data paths to pictures: nothing that could reach
/// another host, climb directories or fetch something that is not an image.
pub fn valid_path(path: &str) -> bool {
    let path = path.trim_start_matches('/');
    // ARAM: Mayhem augment pictures keep their capitals (OP.GG's file names).
    let capitals = path.starts_with("x-aug/");
    !path.is_empty()
        && path.len() <= 300
        && !path.contains("..")
        && path.bytes().all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'/' | b'_' | b'-' | b'.') || (capitals && byte.is_ascii_uppercase()))
        && content_type(path).is_some()
}

pub fn content_type(path: &str) -> Option<&'static str> {
    let extension = path.rsplit('.').next()?;
    match extension {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// Whether the bytes are a picture, by their first bytes. An error page or a cut
/// file must never be kept: it would stay broken for good.
pub fn is_picture(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x89, b'P', b'N', b'G'])
        || bytes.starts_with(&[0xff, 0xd8, 0xff])
        || bytes.starts_with(b"GIF8")
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))
        || bytes.get(4..8) == Some(b"ftyp")
}

fn cache_file(path: &str) -> Option<PathBuf> {
    let directory = app_data_dir().ok()?.join("cache").join("images");
    std::fs::create_dir_all(&directory).ok()?;
    let digest = Sha256::digest(path.as_bytes());
    let name: String = digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect();
    let extension = path.rsplit('.').next().unwrap_or("img");
    Some(directory.join(format!("{name}.{extension}")))
}

/// The picture's bytes and content type, from disk or downloaded once.
pub fn load(path: &str) -> Option<(Vec<u8>, &'static str)> {
    let path = path.trim_start_matches('/');
    if !valid_path(path) {
        return None;
    }
    let mime = content_type(path)?;
    let file = cache_file(path)?;
    // Only pictures are kept; anything else in the file is fetched again. A failed
    // fetch is not remembered, so the next view tries once more.
    if let Ok(bytes) = std::fs::read(&file) {
        if is_picture(&bytes) {
            return Some((bytes, mime));
        }
    }
    // The running League client has every picture of its patch locally (no
    // bandwidth); CommunityDragon otherwise (it sometimes times out, 522).
    // `x-pn/`: a picture of League's patch notes, from the address the notes' reader kept for it.
    let extra = if path.starts_with("x-pn/") {
        Some(crate::patchnotes::image_url(path)?)
    } else {
        EXTRA.iter().find_map(|(prefix, origin)| path.strip_prefix(prefix).map(|rest| format!("{origin}{rest}")))
    };
    let local = path.strip_prefix("x-loot/").and_then(crate::client_media::loot_picture);
    let bytes = match extra {
        Some(url) => match local {
            Some(bytes) => bytes,
            None => download(&url)?,
        },
        None => match crate::riot_client::league_client().and_then(|client| client.game_asset(&client_path(&client, path), MAX_BYTES)) {
            Some(bytes) => bytes,
            // Wide splashes only come from the client (CommunityDragon has no such short path,
            // and they are large): the page shows the champion tile instead.
            None if path.starts_with("v1/champion-splashes/") || path.starts_with("v1/champion-loadscreens/") => return None,
            None => download(&format!("{ORIGIN}{path}"))?,
        },
    };
    if !is_picture(&bytes) {
        return None;
    }
    // A failed write only means the next view downloads it again.
    if let Ok(mut temporary) = tempfile::NamedTempFile::new_in(file.parent()?) {
        use std::io::Write;
        if temporary.write_all(&bytes).is_ok() {
            let _ = temporary.persist(&file);
        }
    }
    Some((bytes, mime))
}

/// One picture from CommunityDragon, tried twice (it sometimes answers 522).
fn download(url: &str) -> Option<Vec<u8>> {
    for attempt in 0..2 {
        let response = CLIENT.as_ref()?.get(url).send();
        match response {
            Ok(response) if response.status().is_success() => {
                let mut bytes = Vec::new();
                response.take(MAX_BYTES).read_to_end(&mut bytes).ok()?;
                return (!bytes.is_empty()).then_some(bytes);
            }
            Ok(response) if response.status().is_server_error() && attempt == 0 => std::thread::sleep(Duration::from_millis(800)),
            Ok(_) => return None,
            Err(error) => {
                logging::record(Event::ImageCacheFailed, Reason::from_request(&error));
                return None;
            }
        }
    }
    None
}

/// The client's own file for a picture. `v1/champion-tiles/<champion>/<skin>.jpg`
/// is a CommunityDragon shortcut the client does not serve: the real path is the
/// skin's `tilePath` in the champion's data.
fn client_path(client: &crate::riot_client::LeagueApi, path: &str) -> String {
    let mut parts = path.trim_start_matches('/').split('/');
    if let (Some("v1"), Some("champion-tiles"), Some(champion), Some(file)) = (parts.next(), parts.next(), parts.next(), parts.next()) {
        let skin = file.trim_end_matches(".jpg");
        if let Some(data) = client.get_json(&format!("/lol-game-data/assets/v1/champions/{champion}.json")) {
            let tile = data["skins"].as_array().into_iter().flatten().find(|entry| entry["id"].as_i64().is_some_and(|id| id.to_string() == skin)).and_then(|entry| entry["tilePath"].as_str());
            if let Some(tile) = tile {
                return tile.trim_start_matches("/lol-game-data/assets/").to_ascii_lowercase();
            }
        }
    }
    // A skin's loading screen picture (the tall portrait of the client's collection).
    let mut parts = path.trim_start_matches('/').split('/');
    if let (Some("v1"), Some("champion-loadscreens"), Some(champion), Some(file)) = (parts.next(), parts.next(), parts.next(), parts.next()) {
        let skin = file.trim_end_matches(".jpg");
        if let Some(data) = client.get_json(&format!("/lol-game-data/assets/v1/champions/{champion}.json")) {
            let picture = data["skins"].as_array().into_iter().flatten().find(|entry| entry["id"].as_i64().is_some_and(|id| id.to_string() == skin)).and_then(|entry| entry["loadScreenPath"].as_str());
            if let Some(picture) = picture {
                return picture.trim_start_matches("/lol-game-data/assets/").to_ascii_lowercase();
            }
        }
    }
    // The centred splash of a skin, asked for by the same short path CommunityDragon serves.
    let mut parts = path.trim_start_matches('/').split('/');
    if let (Some("v1"), Some("champion-splashes"), Some(champion), Some(file)) = (parts.next(), parts.next(), parts.next(), parts.next()) {
        let skin = file.trim_end_matches(".jpg");
        if let Some(data) = client.get_json(&format!("/lol-game-data/assets/v1/champions/{champion}.json")) {
            let splash = data["skins"].as_array().into_iter().flatten().find(|entry| entry["id"].as_i64().is_some_and(|id| id.to_string() == skin)).and_then(|entry| entry["splashPath"].as_str());
            if let Some(splash) = splash {
                return splash.trim_start_matches("/lol-game-data/assets/").to_ascii_lowercase();
            }
        }
    }
    path.to_owned()
}
