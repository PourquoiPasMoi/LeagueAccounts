//! Spotify playlists, albums and songs. Spotify's own API needs a registered
//! app and a sign-in, so the song list is read from Spotify's public embed
//! player page (the small player other sites show), which carries the names,
//! artists and lengths of a public list and an anonymous key. That page shows
//! a playlist's first 100 songs; the rest come from Spotify's player servers
//! with the same key. Each song is then found on YouTube.

use super::matcher::{self, match_all, short_title};
use super::{edit, new_id, playlist_mut, split_url, Library, Playlist};
use serde_json::Value;
use std::sync::LazyLock;
use std::time::Duration;

/// `Playlist.source` of an imported Spotify list: `spotify:playlist:<id>` or
/// `spotify:album:<id>`.
pub const PREFIX: &str = "spotify:";
/// Songs the embed page shows of a playlist at most.
pub const EMBED_LIMIT: usize = 100;

static CLIENT: LazyLock<Option<reqwest::blocking::Client>> = LazyLock::new(|| {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(25))
        .connect_timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")
        .build()
        .ok()
});

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Playlist,
    Album,
    Track,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Playlist => "playlist",
            Kind::Album => "album",
            Kind::Track => "track",
        }
    }
}

/// Whether a pasted text is a Spotify link (or `spotify:` address).
pub fn wants(input: &str) -> bool {
    let input = input.trim();
    if input.starts_with(PREFIX) {
        return true;
    }
    let (host, _, _) = split_url(input);
    host == "open.spotify.com" || host == "spotify.link" || host.ends_with(".app.link") && input.contains("spotify")
}

/// Kind and id from a path like `/intl-fr/playlist/<id>` or `playlist:<id>`.
pub fn find_item(path: &str) -> Option<(Kind, String)> {
    let parts: Vec<&str> = path.split(['/', ':', '?', '#', '&']).filter(|part| !part.is_empty()).collect();
    for pair in parts.windows(2) {
        let kind = match pair[0] {
            "playlist" => Kind::Playlist,
            "album" => Kind::Album,
            "track" => Kind::Track,
            _ => continue,
        };
        let id = pair[1];
        if (16..=32).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Some((kind, id.to_owned()));
        }
    }
    None
}

/// The list a link points at (short `spotify.link` addresses are followed).
pub fn resolve(input: &str) -> Result<(Kind, String), &'static str> {
    let mut link = input.split_whitespace().find(|word| wants(word)).unwrap_or(input.trim()).to_owned();
    for _ in 0..5 {
        if let Some(rest) = link.strip_prefix(PREFIX) {
            return find_item(rest).ok_or("music_spotify_link");
        }
        let (host, path, _) = split_url(&link);
        if host == "open.spotify.com" {
            return find_item(&path).ok_or("music_spotify_link");
        }
        if !(host == "spotify.link" || host.ends_with(".app.link")) {
            break;
        }
        let client = CLIENT.as_ref().ok_or("network")?;
        let response = client.get(&link).send().map_err(|_| "network")?;
        match response.headers().get(reqwest::header::LOCATION).and_then(|value| value.to_str().ok()) {
            Some(next) => link = next.to_owned(),
            None => {
                // Some short links answer with a page that holds the address.
                let page = response.text().unwrap_or_default();
                let at = page.find("https://open.spotify.com/").ok_or("music_spotify_link")?;
                link = page[at..].split(['"', '\'', '<', ' ']).next().unwrap_or_default().to_owned();
            }
        }
    }
    Err("music_spotify_link")
}

/// The data object of an embed page (`__NEXT_DATA__` → entity).
/// The embed page's data: the item, and the anonymous key Spotify gives
/// every visitor of the page (empty when missing).
fn embed(kind: Kind, id: &str) -> Result<(Value, String), &'static str> {
    let client = CLIENT.as_ref().ok_or("network")?;
    let response = client.get(format!("https://open.spotify.com/embed/{}/{id}", kind.name())).send().map_err(|_| "network")?;
    if response.status().as_u16() == 429 || response.status().is_server_error() {
        return Err("network");
    }
    if !response.status().is_success() {
        return Err("music_spotify_missing");
    }
    let page = response.text().map_err(|_| "network")?;
    let start = page.find(r#"<script id="__NEXT_DATA__" type="application/json">"#).ok_or("music_spotify_missing")?;
    let json = &page[start..];
    let json = &json[json.find('>').map(|at| at + 1).unwrap_or(0)..];
    let json = &json[..json.find("</script>").ok_or("music_spotify_missing")?];
    let data: Value = serde_json::from_str(json).map_err(|_| "music_spotify_missing")?;
    let entity = data.pointer("/props/pageProps/state/data/entity").cloned().unwrap_or(Value::Null);
    if !entity.is_object() {
        return Err("music_spotify_missing");
    }
    let key = data.pointer("/props/pageProps/state/settings/session/accessToken").and_then(Value::as_str).unwrap_or("").to_owned();
    Ok((entity, key))
}

/// Songs read at most from one playlist.
const MAX_SONGS: usize = 2000;
/// Parallel requests for song details.
const WORKERS: usize = 4;

/// Spotify song id (base 62) → the 32-hex-digit id its servers use.
fn hex_id(id: &str) -> Option<String> {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let mut value: u128 = 0;
    for byte in id.bytes() {
        let digit = DIGITS.iter().position(|d| *d == byte)? as u128;
        value = value.checked_mul(62)?.checked_add(digit)?;
    }
    Some(format!("{value:032x}"))
}

fn spclient(url: &str, key: &str) -> Option<Value> {
    let client = CLIENT.as_ref()?;
    let response = client.get(url).bearer_auth(key).header("Accept", "application/json").send().ok()?;
    if !response.status().is_success() {
        return None;
    }
    serde_json::from_str(&response.text().ok()?).ok()
}

/// One song's details from Spotify's player servers (~2 KB).
fn track_details(id: &str, key: &str) -> Option<matcher::Song> {
    let data = spclient(&format!("https://spclient.wg.spotify.com/metadata/4/track/{}?market=from_token", hex_id(id)?), key)?;
    let title = data["name"].as_str()?;
    let artists: Vec<String> = data["artist"]
        .as_array()
        .map(|list| list.iter().filter_map(|artist| artist["name"].as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    Some(song(id, title, &artists, data["duration"].as_u64().unwrap_or(0)))
}

/// A song stored only on its owner's PC: `spotify:local:artist:album:title:seconds`.
fn local_song(uri: &str) -> Option<matcher::Song> {
    let parts: Vec<String> = uri.splitn(6, ':').skip(2).map(|part| part.replace('+', " ")).collect();
    let [artist, _album, title, seconds] = parts.as_slice() else { return None };
    let decode = |text: &str| -> String {
        let bytes = text.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut at = 0;
        while at < bytes.len() {
            if bytes[at] == b'%' && at + 2 < bytes.len() {
                if let Ok(byte) = u8::from_str_radix(&text[at + 1..at + 3], 16) {
                    out.push(byte);
                    at += 3;
                    continue;
                }
            }
            out.push(bytes[at]);
            at += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    };
    let title = decode(title);
    if title.trim().is_empty() {
        return None;
    }
    let artist = decode(artist);
    let artists: Vec<String> = if artist.trim().is_empty() { Vec::new() } else { vec![artist] };
    Some(song(&format!("local-{}", title.trim()), &title, &artists, seconds.parse::<u64>().unwrap_or(0) * 1000))
}

/// All the songs of a playlist, read from Spotify's player servers with the
/// embed page's anonymous key: the list of song ids in one request, then the
/// details of each song the embed page did not show. `known` = the songs the
/// embed page gave (reused). None when Spotify refuses.
fn whole_playlist(id: &str, key: &str, known: &[matcher::Song]) -> Option<Vec<matcher::Song>> {
    if key.is_empty() {
        return None;
    }
    let list = spclient(&format!("https://spclient.wg.spotify.com/playlist/v2/playlist/{id}?decorate=length&from=0&length={MAX_SONGS}"), key)?;
    let uris: Vec<String> = list["contents"]["items"]
        .as_array()?
        .iter()
        .filter_map(|item| item["uri"].as_str().map(str::to_owned))
        .take(MAX_SONGS)
        .collect();
    let mut slots: Vec<Option<matcher::Song>> = vec![None; uris.len()];
    let mut wanted = Vec::new();
    for (at, uri) in uris.iter().enumerate() {
        if let Some(id) = uri.strip_prefix("spotify:track:") {
            let key_name = format!("sp:{id}");
            match known.iter().find(|song| song.key == key_name) {
                Some(song) => slots[at] = Some(song.clone()),
                None => wanted.push((at, id.to_owned())),
            }
        } else if uri.starts_with("spotify:local:") {
            slots[at] = local_song(uri);
        }
    }
    let next = std::sync::atomic::AtomicUsize::new(0);
    let failed = std::sync::atomic::AtomicUsize::new(0);
    let found = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..WORKERS.min(wanted.len()) {
            scope.spawn(|| loop {
                let index = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let Some((at, id)) = wanted.get(index) else { break };
                if failed.load(std::sync::atomic::Ordering::Relaxed) >= 5 {
                    break;
                }
                match track_details(id, key) {
                    Some(song) => found.lock().unwrap_or_else(|e| e.into_inner()).push((*at, song)),
                    None => {
                        failed.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                }
            });
        }
    });
    if failed.into_inner() >= 5 {
        return None;
    }
    for (at, song) in found.into_inner().unwrap_or_else(|e| e.into_inner()) {
        slots[at] = Some(song);
    }
    Some(slots.into_iter().flatten().collect())
}

/// "A,\u{a0}B" (embed lists) → ["A", "B"].
fn artists_of(text: &str) -> Vec<String> {
    text.split(',').map(|name| name.replace('\u{a0}', " ").trim().to_owned()).filter(|name| !name.is_empty()).collect()
}

fn song(id: &str, title: &str, artists: &[String], millis: u64) -> matcher::Song {
    let title = title.trim().to_owned();
    matcher::Song {
        key: format!("sp:{id}"),
        short: short_title(&title),
        title,
        artist: artists.join(", "),
        main: artists.first().cloned().unwrap_or_default(),
        duration: ((millis + 500) / 1000) as u32,
    }
}

fn track_id(uri: &str) -> &str {
    uri.rsplit(':').next().unwrap_or(uri)
}

/// One song from its embed page.
pub fn read_track(id: &str) -> Result<matcher::Song, &'static str> {
    let (entity, _) = embed(Kind::Track, id)?;
    let artists: Vec<String> = entity["artists"]
        .as_array()
        .map(|list| list.iter().filter_map(|artist| artist["name"].as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    let title = entity["name"].as_str().or(entity["title"].as_str()).ok_or("music_spotify_missing")?;
    Ok(song(id, title, &artists, entity["duration"].as_u64().unwrap_or(0)))
}

/// Name and songs of a Spotify playlist, album or song, and whether only
/// the first 100 songs of a playlist could be read.
pub fn read_list(kind: Kind, id: &str) -> Result<(String, Vec<matcher::Song>, bool), &'static str> {
    if kind == Kind::Track {
        let one = read_track(id)?;
        return Ok((one.title.chars().take(80).collect(), vec![one], false));
    }
    let (entity, key) = embed(kind, id)?;
    let name = entity["name"].as_str().or(entity["title"].as_str()).unwrap_or("Spotify").trim().to_owned();
    let songs: Vec<matcher::Song> = entity["trackList"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter(|item| item["entityType"].as_str().is_none_or(|kind| kind == "track"))
                .filter_map(|item| {
                    let title = item["title"].as_str()?;
                    let uri = item["uri"].as_str().unwrap_or(title);
                    Some(song(track_id(uri), title, &artists_of(item["subtitle"].as_str().unwrap_or("")), item["duration"].as_u64().unwrap_or(0)))
                })
                .collect()
        })
        .unwrap_or_default();
    let name = if name.is_empty() { "Spotify".to_owned() } else { name.chars().take(80).collect() };
    // The embed page lists 100 songs at most: read the rest from the web API.
    if kind == Kind::Playlist && songs.len() >= EMBED_LIMIT {
        return Ok(match whole_playlist(id, &key, &songs) {
            Some(all) if all.len() >= songs.len() => (name, all, false),
            _ => (name, songs, true),
        });
    }
    Ok((name, songs, false))
}

/// Whether the list may have more songs than Spotify showed.
/// New playlist from a Spotify link. Returns the songs not found on YouTube
/// and whether Spotify showed only part of the list.
pub fn import(input: &str, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<(Library, Vec<String>, bool), &'static str> {
    let (kind, id) = resolve(input)?;
    let (title, songs, cut) = read_list(kind, &id)?;
    if songs.is_empty() {
        return Err("music_spotify_empty");
    }
    let (tracks, missed) = match_all(&songs, progress)?;
    // A single song cannot be updated: no source.
    let source = if kind == Kind::Track { String::new() } else { format!("{PREFIX}{}:{id}", kind.name()) };
    let library = edit(|library| {
        library.playlists.push(Playlist { id: new_id(), name: title, source, tracks, ..Default::default() });
        Ok(())
    })?
    .0;
    Ok((library, missed, cut))
}

/// Re-read an imported Spotify list. Songs beyond what Spotify shows (added
/// by pasting links) are kept.
pub fn sync(playlist: &str, source: &str, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<(Library, Vec<String>, bool), &'static str> {
    let (kind, id) = find_item(&source[PREFIX.len()..]).ok_or("music_spotify_link")?;
    let (_, songs, cut) = read_list(kind, &id)?;
    let (tracks, missed) = match_all(&songs, progress)?;
    let library = edit(|library| {
        let target = playlist_mut(library, playlist)?;
        if cut {
            // Keep the songs past the first 100 that were added by hand.
            let extra: Vec<_> = target.tracks.iter().skip(EMBED_LIMIT).filter(|old| !tracks.iter().any(|new| new.id == old.id)).cloned().collect();
            target.tracks = tracks;
            target.tracks.extend(extra);
        } else {
            target.tracks = tracks;
        }
        Ok(())
    })?
    .0;
    Ok((library, missed, cut))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links() {
        assert!(wants("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc"));
        assert!(wants("spotify:album:4aawyAB9vmqN3uQ7FjRGTy"));
        assert!(!wants("https://www.deezer.com/playlist/1"));
        assert_eq!(find_item("/intl-fr/playlist/37i9dQZF1DXcBWIGoYBM5M"), Some((Kind::Playlist, "37i9dQZF1DXcBWIGoYBM5M".into())));
        assert_eq!(find_item("album:4aawyAB9vmqN3uQ7FjRGTy"), Some((Kind::Album, "4aawyAB9vmqN3uQ7FjRGTy".into())));
        assert_eq!(find_item("/track/6naxalmIoLFWR0siv8dnQQ?si=1"), Some((Kind::Track, "6naxalmIoLFWR0siv8dnQQ".into())));
        assert_eq!(find_item("/playlist/short"), None);
        assert_eq!(artists_of("Justin Bieber,\u{a0}Nicki Minaj"), vec!["Justin Bieber", "Nicki Minaj"]);
    }

    /// Network: `SPOTIFY=<link> COUNT=20 cargo test -p leagueaccounts spotify::tests::live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live() {
        let link = std::env::var("SPOTIFY").unwrap_or_else(|_| "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M".into());
        let count: usize = std::env::var("COUNT").ok().and_then(|n| n.parse().ok()).unwrap_or(20);
        let (kind, id) = resolve(&link).expect("resolve");
        let (title, songs, cut) = read_list(kind, &id).expect("read");
        println!("{title}: {} songs (cut: {cut})", songs.len());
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
