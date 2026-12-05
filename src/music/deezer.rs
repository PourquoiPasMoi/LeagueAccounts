//! Deezer playlists and albums: the song list comes from Deezer's free public
//! API (no key, no sign-in), then each song is looked up on YouTube and the
//! closest upload is kept (same length, the artist's "Topic" copy first, no
//! live/cover/sped-up versions unless the Deezer title says so). Matches are
//! cached on disk, so an update only searches for new songs.

use super::matcher::{self, match_all};
use super::{edit, new_id, playlist_mut, split_url, Library, Playlist};
use serde::Deserialize;
use serde_json::Value;
use std::sync::LazyLock;
use std::time::Duration;

/// `Playlist.source` of an imported Deezer list: `deezer:playlist:<id>` or
/// `deezer:album:<id>`.
pub const PREFIX: &str = "deezer:";
/// Songs read from one list at most.
const MAX_SONGS: usize = 2000;

static CLIENT: LazyLock<Option<reqwest::blocking::Client>> = LazyLock::new(|| {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(25))
        .connect_timeout(Duration::from_secs(12))
        // Short links are followed by hand (only the address is needed).
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()
});

/// Whether a pasted text is a Deezer link.
pub fn wants(input: &str) -> bool {
    let input = input.trim().to_lowercase();
    input.starts_with(PREFIX) || input.contains("deezer.com") || input.contains("deezer.page.link")
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Playlist,
    Album,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Playlist => "playlist",
            Kind::Album => "album",
        }
    }
}

/// `playlist/123` or `album/123` inside an address path.
fn find_list(path: &str) -> Option<(Kind, String)> {
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    parts.windows(2).find_map(|pair| {
        let kind = match pair[0] {
            "playlist" => Kind::Playlist,
            "album" => Kind::Album,
            _ => return None,
        };
        let id: String = pair[1].chars().take_while(char::is_ascii_digit).collect();
        (!id.is_empty() && id.len() <= 20).then_some((kind, id))
    })
}

/// The list a pasted link points at; short links (link.deezer.com/s/…,
/// deezer.page.link/…) are followed through their redirects.
fn resolve(input: &str) -> Result<(Kind, String), &'static str> {
    let word = input.split_whitespace().find(|word| wants(word)).ok_or("music_deezer_link")?;
    if let Some(rest) = word.strip_prefix(PREFIX) {
        return find_list(&rest.replace(':', "/")).ok_or("music_deezer_link");
    }
    let mut address = if word.starts_with("http") { word.to_owned() } else { format!("https://{word}") };
    for _ in 0..5 {
        let (host, path, _) = split_url(&address);
        if !(host == "deezer.com" || host.ends_with(".deezer.com") || host == "deezer.page.link") {
            return Err("music_deezer_link");
        }
        if let Some(found) = find_list(&path) {
            return Ok(found);
        }
        let client = CLIENT.as_ref().ok_or("network")?;
        let response = client.get(&address).send().map_err(|_| "network")?;
        let Some(next) = response.headers().get(reqwest::header::LOCATION).and_then(|value| value.to_str().ok()) else {
            return Err("music_deezer_link");
        };
        address = if next.starts_with('/') { format!("https://www.deezer.com{next}") } else { next.to_owned() };
    }
    Err("music_deezer_link")
}

#[derive(Deserialize, Clone)]
struct Song {
    id: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    title_short: String,
    #[serde(default)]
    duration: u32,
    #[serde(default)]
    artist: Artist,
}

#[derive(Deserialize, Clone, Default)]
struct Artist {
    #[serde(default)]
    name: String,
}

impl Song {
    fn short(&self) -> &str {
        if self.title_short.trim().is_empty() {
            &self.title
        } else {
            &self.title_short
        }
    }

    fn song(&self) -> matcher::Song {
        matcher::Song {
            key: self.id.to_string(),
            title: self.title.clone(),
            short: self.short().to_owned(),
            artist: self.artist.name.clone(),
            main: self.artist.name.clone(),
            duration: self.duration,
        }
    }
}

fn get(path: &str) -> Result<Value, &'static str> {
    let client = CLIENT.as_ref().ok_or("network")?;
    let response = client.get(format!("https://api.deezer.com/{path}")).send().map_err(|_| "network")?;
    if !response.status().is_success() {
        return Err("music_deezer_missing");
    }
    let value: Value = serde_json::from_slice(&response.bytes().map_err(|_| "network")?).map_err(|_| "music_deezer_missing")?;
    if value.get("error").is_some() {
        // Code 800 = no such list (or a private one); 4 = too many requests.
        return Err(if value["error"]["code"].as_u64() == Some(4) { "network" } else { "music_deezer_missing" });
    }
    Ok(value)
}

/// Name and songs of a Deezer list.
fn read_list(kind: Kind, id: &str) -> Result<(String, Vec<matcher::Song>), &'static str> {
    let info = get(&format!("{}/{id}", kind.name()))?;
    let title = info["title"].as_str().unwrap_or("Deezer").trim().to_owned();
    let mut songs: Vec<Song> = Vec::new();
    let mut index = 0;
    loop {
        let page = get(&format!("{}/{id}/tracks?index={index}&limit=100", kind.name()))?;
        let data = page["data"].as_array().cloned().unwrap_or_default();
        if data.is_empty() {
            break;
        }
        index += data.len();
        songs.extend(data.into_iter().filter_map(|song| serde_json::from_value::<Song>(song).ok()));
        if page.get("next").and_then(Value::as_str).is_none() || songs.len() >= MAX_SONGS {
            break;
        }
    }
    songs.truncate(MAX_SONGS);
    let name = if title.is_empty() { "Deezer".to_owned() } else { title.chars().take(80).collect() };
    Ok((name, songs.iter().map(Song::song).collect()))
}

// ---------------------------------------------------------------- import

pub fn import(input: &str, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<(Library, Vec<String>), &'static str> {
    let (kind, id) = resolve(input)?;
    let (title, songs) = read_list(kind, &id)?;
    if songs.is_empty() {
        return Err("music_deezer_empty");
    }
    let (tracks, missed) = match_all(&songs, progress)?;
    let library = edit(|library| {
        library.playlists.push(Playlist { id: new_id(), name: title, source: format!("{PREFIX}{}:{id}", kind.name()), tracks, ..Default::default() });
        Ok(())
    })?
    .0;
    Ok((library, missed))
}

pub fn sync(playlist: &str, source: &str, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<(Library, Vec<String>), &'static str> {
    let (kind, id) = find_list(&source[PREFIX.len()..].replace(':', "/")).ok_or("music_deezer_link")?;
    let (_, songs) = read_list(kind, &id)?;
    let (tracks, missed) = match_all(&songs, progress)?;
    let library = edit(|library| {
        playlist_mut(library, playlist)?.tracks = tracks;
        Ok(())
    })?
    .0;
    Ok((library, missed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links() {
        assert!(wants("https://www.deezer.com/fr/playlist/3155776842"));
        assert!(find_list("/fr/playlist/3155776842?utm=1").is_some_and(|(k, id)| k == Kind::Playlist && id == "3155776842"));
        assert!(find_list("/en/album/6155526").is_some_and(|(k, _)| k == Kind::Album));
        assert!(find_list("playlist:42").is_none());
        assert!(find_list("playlist/42").is_some());
    }

    /// Network: `cargo test -p leagueaccounts deezer::tests::live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live() {
        let link = std::env::var("DEEZER").unwrap_or_else(|_| "https://www.deezer.com/playlist/3155776842".into());
        let count: usize = std::env::var("COUNT").ok().and_then(|n| n.parse().ok()).unwrap_or(25);
        let (kind, id) = resolve(&link).expect("resolve");
        let (title, songs) = read_list(kind, &id).expect("read");
        println!("{title}: {} songs", songs.len());
        let mut hit = 0;
        for song in songs.iter().take(count) {
            match matcher::find(song).expect("search") {
                Some(track) => {
                    hit += 1;
                    println!("OK   {} ({}s) -> {} ({}s)", song.label(), song.duration, track.id, track.duration);
                }
                None => println!("MISS {} ({}s)", song.label(), song.duration),
            }
        }
        println!("{hit}/{} matched", count.min(songs.len()));
    }
}
