//! A pasted list of songs becomes a playlist: one song per line, either a
//! Spotify song link (what Spotify copies with Ctrl+A, Ctrl+C in a playlist,
//! private ones too), a Deezer song link, or plain "Artist - Title" text.

use super::matcher::{self, match_all, parallel, short_title};
use super::{edit, new_id, spotify, split_url, Library, Playlist};
use std::sync::atomic::{AtomicUsize, Ordering};

/// Lines read at most.
const MAX_LINES: usize = 2000;

/// Whether a pasted text is a list (more than one non-empty line).
pub fn wants(input: &str) -> bool {
    input.lines().filter(|line| !line.trim().is_empty()).nth(1).is_some()
}

enum Line {
    Spotify(String),
    Deezer(u64),
    Text(String),
}

/// "12. Artist - Title 3:45" → "Artist - Title".
fn clean(line: &str) -> String {
    let mut text = line.trim();
    // Leading number ("12.", "12)", "12 -").
    let digits = text.chars().take_while(char::is_ascii_digit).count();
    if digits > 0 && digits < 5 {
        let rest = text[digits..].trim_start();
        if let Some(rest) = rest.strip_prefix(['.', ')', '-']) {
            text = rest.trim_start();
        }
    }
    // Trailing length ("3:45").
    if let Some((head, tail)) = text.rsplit_once(char::is_whitespace) {
        if tail.contains(':') && tail.chars().all(|c| c.is_ascii_digit() || c == ':') {
            text = head.trim_end();
        }
    }
    text.trim_matches(|c: char| c == '"' || c == '\t').trim().to_owned()
}

fn parse(line: &str) -> Option<Line> {
    let text = clean(line);
    if text.is_empty() {
        return None;
    }
    if spotify::wants(&text) {
        let (host, path, _) = split_url(&text);
        let found = if host.is_empty() { spotify::find_item(&text[spotify::PREFIX.len()..]) } else { spotify::find_item(&path) };
        return match found {
            Some((spotify::Kind::Track, id)) => Some(Line::Spotify(id)),
            _ => None,
        };
    }
    let link = text.contains("://") || text.starts_with("www.") || (!text.contains(' ') && text.contains('/'));
    if !link {
        return Some(Line::Text(text));
    }
    let (host, path, _) = split_url(&text);
    if host == "deezer.com" || host.ends_with(".deezer.com") {
        let parts: Vec<&str> = path.split('/').collect();
        return parts.windows(2).find(|pair| pair[0] == "track").and_then(|pair| pair[1].parse().ok()).map(Line::Deezer);
    }
    None
}

fn text_song(text: &str) -> matcher::Song {
    let (artist, title) = match text.split_once(" - ").or_else(|| text.split_once(" – ")).or_else(|| text.split_once(" — ")) {
        Some((artist, title)) if !artist.trim().is_empty() && !title.trim().is_empty() => (artist.trim().to_owned(), title.trim().to_owned()),
        _ => (String::new(), text.to_owned()),
    };
    matcher::Song {
        key: format!("tx:{}", text.to_lowercase()),
        // The order (artist first or title first) is not known: search all of it.
        short: format!("{artist} {}", short_title(&title)).trim().to_owned(),
        title,
        artist,
        main: String::new(),
        duration: 0,
    }
}

fn deezer_song(id: u64) -> Result<matcher::Song, &'static str> {
    let client = reqwest::blocking::Client::builder().timeout(std::time::Duration::from_secs(20)).build().map_err(|_| "network")?;
    let value: serde_json::Value = client
        .get(format!("https://api.deezer.com/track/{id}"))
        .send()
        .and_then(|response| response.text())
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .ok_or("network")?;
    let title = value["title"].as_str().ok_or("music_deezer_missing")?.to_owned();
    let artist = value["artist"]["name"].as_str().unwrap_or("").to_owned();
    let short = value["title_short"].as_str().filter(|short| !short.trim().is_empty()).map(str::to_owned).unwrap_or_else(|| short_title(&title));
    Ok(matcher::Song { key: id.to_string(), title, short, main: artist.clone(), artist, duration: value["duration"].as_u64().unwrap_or(0) as u32 })
}

/// The songs of a pasted list (song links are read first, `progress` counts
/// them), and the lines that could not be read.
fn read(input: &str, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<(Vec<matcher::Song>, Vec<String>), &'static str> {
    let lines: Vec<(String, Line)> = input
        .lines()
        .filter_map(|line| parse(line).map(|parsed| (line.trim().to_owned(), parsed)))
        .take(MAX_LINES)
        .collect();
    let links = lines.iter().filter(|(_, line)| !matches!(line, Line::Text(_))).count();
    progress(0, links);
    let network = AtomicUsize::new(0);
    let read = parallel(&lines, 3, &|_, _| {}, |(raw, line)| -> Result<matcher::Song, String> {
        let result = match line {
            Line::Text(text) => return Ok(text_song(text)),
            _ if network.load(Ordering::SeqCst) >= 3 => Err("network"),
            Line::Spotify(id) => spotify::read_track(id),
            Line::Deezer(id) => deezer_song(*id),
        };
        if matches!(result, Err("network")) {
            network.fetch_add(1, Ordering::SeqCst);
        }
        result.map_err(|_| raw.clone())
    });
    let mut songs = Vec::new();
    let mut failed = Vec::new();
    for result in read {
        match result {
            Ok(song) if !songs.iter().any(|known: &matcher::Song| known.key == song.key) => songs.push(song),
            Ok(_) => {}
            Err(raw) => failed.push(raw),
        }
    }
    if songs.is_empty() && network.load(Ordering::SeqCst) >= 3 {
        return Err("network");
    }
    Ok((songs, failed))
}

/// New playlist `name` from a pasted list. Returns the lines not found.
pub fn import(input: &str, name: &str, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<(Library, Vec<String>, bool), &'static str> {
    let (songs, mut missed) = read(input, progress)?;
    if songs.is_empty() {
        return Err("music_list_empty");
    }
    let (tracks, not_found) = match_all(&songs, progress)?;
    missed.extend(not_found);
    let name: String = name.trim().chars().take(80).collect();
    let library = edit(|library| {
        library.playlists.push(Playlist { id: new_id(), name: if name.is_empty() { "Songs".to_owned() } else { name }, source: String::new(), tracks, ..Default::default() });
        Ok(())
    })?
    .0;
    Ok((library, missed, false))
}

/// Add a pasted list to an existing playlist (Spotify songs past the first 100).
pub fn add(playlist: &str, input: &str, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<(Library, Vec<String>, usize), &'static str> {
    let (songs, mut missed) = read(input, progress)?;
    if songs.is_empty() {
        return Err("music_list_empty");
    }
    let (tracks, not_found) = match_all(&songs, progress)?;
    missed.extend(not_found);
    let (library, added) = edit(|library| {
        let target = super::playlist_mut(library, playlist)?;
        let before = target.tracks.len();
        for track in tracks {
            if !target.tracks.iter().any(|known| known.id == track.id) {
                target.tracks.push(track);
            }
        }
        Ok(target.tracks.len() - before)
    })?;
    Ok((library, missed, added))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines() {
        assert_eq!(clean("12. Daft Punk - One More Time 5:20"), "Daft Punk - One More Time");
        assert_eq!(clean("  Queen - Bohemian Rhapsody  "), "Queen - Bohemian Rhapsody");
        assert!(matches!(parse("https://open.spotify.com/track/6naxalmIoLFWR0siv8dnQQ"), Some(Line::Spotify(id)) if id == "6naxalmIoLFWR0siv8dnQQ"));
        assert!(matches!(parse("https://www.deezer.com/fr/track/3135556"), Some(Line::Deezer(3135556))));
        assert!(matches!(parse("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"), None));
        assert!(wants("a\n\nb"));
        assert!(!wants("https://open.spotify.com/playlist/x\n"));
        let song = text_song("Daft Punk - One More Time");
        assert_eq!((song.artist.as_str(), song.title.as_str()), ("Daft Punk", "One More Time"));
    }

    /// Network: `cargo test -p leagueaccounts textlist::tests::live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live() {
        let input = "https://open.spotify.com/track/6naxalmIoLFWR0siv8dnQQ?si=1
https://www.deezer.com/fr/track/3135556
1. Daft Punk - One More Time 5:20
Stromae - Alors on danse
not a real song zzqx qwvv";
        let (songs, failed) = read(input, &|_, _| {}).expect("read");
        println!("read {} songs, failed {:?}", songs.len(), failed);
        for song in &songs {
            match matcher::find(song).expect("search") {
                Some(track) => println!("OK   {} -> {} {} ({}s)", song.label(), track.id, track.title, track.duration),
                None => println!("MISS {}", song.label()),
            }
        }
    }
}
