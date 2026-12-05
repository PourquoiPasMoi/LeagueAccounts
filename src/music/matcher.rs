//! Finds a song from another service (Deezer, Spotify, a pasted list) on
//! YouTube: the closest upload is kept (same length, the artist's "Topic" copy
//! first, no live/cover/sped-up versions unless the title says so). Matches
//! are cached on disk, so an update only searches for new songs.

use super::{cache_dir, search_items, Track};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

/// YouTube searches at the same time.
const WORKERS: usize = 3;

/// A song to look for.
#[derive(Clone)]
pub struct Song {
    /// Cache key, unique per service (`123`, `sp:<id>`, `tx:<line>`).
    pub key: String,
    /// Full title as the service shows it.
    pub title: String,
    /// Title without "(feat. …)", "- Remastered" and such (searched).
    pub short: String,
    /// Every artist as shown ("A, B").
    pub artist: String,
    /// Main artist (searched and checked).
    pub main: String,
    /// Seconds, 0 = unknown.
    pub duration: u32,
}

impl Song {
    pub fn label(&self) -> String {
        if self.artist.is_empty() {
            self.title.clone()
        } else {
            format!("{} - {}", self.artist, self.title)
        }
    }
}

/// A title without the parts after " (", " [" or " - " (when something is left).
pub fn short_title(title: &str) -> String {
    let cut = [" (", " [", " - "].iter().filter_map(|mark| title.find(mark)).filter(|&at| at > 0).min();
    match cut {
        Some(at) if !title[..at].trim().is_empty() => title[..at].trim().to_owned(),
        _ => title.trim().to_owned(),
    }
}

// ---------------------------------------------------------------- cache

/// Song key → the YouTube video picked for it (`None` = nothing good).
type Matches = HashMap<String, Option<Track>>;

static MATCHES: Mutex<()> = Mutex::new(());

fn matches_file() -> Option<std::path::PathBuf> {
    // Kept in the Deezer folder of v5.18.1 so its matches stay known.
    Some(cache_dir("deezer")?.join("matches.json"))
}

fn load_matches() -> Matches {
    matches_file().and_then(|path| std::fs::read(path).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn save_matches(new: &Matches) {
    let _guard = MATCHES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut all = load_matches();
    all.extend(new.iter().map(|(key, track)| (key.clone(), track.clone())));
    if let (Some(path), Ok(bytes)) = (matches_file(), serde_json::to_vec(&all)) {
        let _ = std::fs::write(path, bytes);
    }
}

// ---------------------------------------------------------------- scoring

/// Lowercase words (letters and digits of any script).
fn words(text: &str) -> Vec<String> {
    text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty()).map(str::to_owned).collect()
}

/// Versions nobody wants by accident.
const UNWANTED: &[&str] = &[
    "live", "cover", "remix", "sped", "speed", "slowed", "reverb", "nightcore", "karaoke", "instrumental", "8d", "reaction",
    "acoustic", "piano", "tutorial", "bass", "boosted", "extended", "loop", "hour",
];

/// How well a YouTube result fits a song (higher is better), or `None` when it
/// is clearly another recording.
fn score(song: &Song, track: &Track, topic: bool) -> Option<i32> {
    let gap = song.duration.abs_diff(track.duration) as i32;
    if song.duration > 0 && gap > 30 {
        return None;
    }
    let wanted = words(&song.short);
    let full = words(&song.title);
    let found = words(&format!("{} {}", track.title, track.artist));
    if wanted.is_empty() || found.is_empty() {
        return None;
    }
    let hits = wanted.iter().filter(|word| found.contains(word)).count();
    // At least half of the title's words.
    if hits * 2 < wanted.len() {
        return None;
    }
    let mut points = (hits * 20 / wanted.len()) as i32 * 2;
    let artist = words(&song.main);
    if !artist.is_empty() && artist.iter().all(|word| found.contains(word)) {
        points += 25;
    }
    if topic {
        points += 20;
    }
    for word in UNWANTED {
        if found.iter().any(|found| found == word) && !full.iter().any(|title| title == word) {
            points -= 30;
        }
    }
    let lower = track.title.to_lowercase();
    if lower.contains("official audio") || lower.contains("audio officiel") {
        points += 8;
    } else if lower.contains("official video") || lower.contains("official music video") || lower.contains("clip officiel") {
        points += 4;
    }
    if song.duration > 0 {
        points -= gap.min(30) * 2;
        if gap <= 2 {
            points += 10;
        }
    }
    Some(points)
}

/// The YouTube video for one song (`None` = nothing close enough).
pub fn find(song: &Song) -> Result<Option<Track>, &'static str> {
    let query = format!("{} {}", song.main, song.short).trim().to_owned();
    let results = search_items(&query)?;
    let best = results
        .into_iter()
        .take(12)
        .filter_map(|(track, topic)| score(song, &track, topic).map(|points| (points, track)))
        .max_by_key(|(points, _)| *points);
    Ok(best.filter(|(points, _)| *points >= 20).map(|(_, track)| Track {
        id: track.id,
        // The service's names are clean ("Song", "Artist"), YouTube's are not;
        // a pasted line without an artist keeps YouTube's.
        title: song.title.clone(),
        artist: if song.artist.is_empty() { track.artist } else { song.artist.clone() },
        duration: track.duration,
    }))
}

/// Run `work` over `items` with a few threads, `progress(done, total)` after
/// each. Results keep the order of `items`.
pub fn parallel<I: Sync, O: Send>(
    items: &[I],
    workers: usize,
    progress: &(dyn Fn(usize, usize) + Sync),
    work: impl Fn(&I) -> O + Sync,
) -> Vec<O> {
    let total = items.len();
    let next = AtomicUsize::new(0);
    let done = AtomicUsize::new(0);
    let results: Mutex<Vec<(usize, O)>> = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..workers.clamp(1, total.max(1)) {
            scope.spawn(|| loop {
                let index = next.fetch_add(1, Ordering::SeqCst);
                let Some(item) = items.get(index) else { break };
                let out = work(item);
                results.lock().unwrap_or_else(|p| p.into_inner()).push((index, out));
                progress(done.fetch_add(1, Ordering::SeqCst) + 1, total);
            });
        }
    });
    let mut results = results.into_inner().unwrap_or_else(|p| p.into_inner());
    results.sort_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, out)| out).collect()
}

/// Look every song up (cached ones first). Returns the YouTube tracks (no
/// doubles) and the songs not found ("Artist - Title").
pub fn match_all(songs: &[Song], progress: &(dyn Fn(usize, usize) + Sync)) -> Result<(Vec<Track>, Vec<String>), &'static str> {
    let cached = load_matches();
    let mut found: Vec<Option<Option<Track>>> = songs.iter().map(|song| cached.get(&song.key).cloned()).collect();
    let todo: Vec<usize> = (0..songs.len()).filter(|&index| found[index].is_none()).collect();
    // Counted over the whole list: songs already matched before count as done.
    let known = songs.len() - todo.len();
    let progress = |done: usize, _: usize| progress(known + done, songs.len());
    progress(0, 0);
    if !todo.is_empty() {
        let network = AtomicUsize::new(0);
        let results = parallel(&todo, WORKERS, &progress, |&index| {
            // A dead line: stop instead of failing every song.
            if network.load(Ordering::SeqCst) >= 3 {
                return None;
            }
            match find(&songs[index]) {
                Ok(track) => Some(track),
                Err(_) => {
                    network.fetch_add(1, Ordering::SeqCst);
                    None
                }
            }
        });
        let mut new = Matches::new();
        for (&index, result) in todo.iter().zip(results) {
            if let Some(track) = result {
                new.insert(songs[index].key.clone(), track.clone());
                found[index] = Some(track);
            }
        }
        save_matches(&new);
        if network.load(Ordering::SeqCst) >= 3 && found.iter().all(|entry| !matches!(entry, Some(Some(_)))) {
            return Err("network");
        }
    }
    let mut tracks = Vec::new();
    let mut missed = Vec::new();
    for (song, entry) in songs.iter().zip(found) {
        match entry {
            Some(Some(track)) if !tracks.iter().any(|known: &Track| known.id == track.id) => tracks.push(track),
            Some(Some(_)) => {}
            _ => missed.push(song.label()),
        }
    }
    Ok((tracks, missed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_titles() {
        assert_eq!(short_title("Flower In A Hurricane (feat. SZA) [From GTAVI]"), "Flower In A Hurricane");
        assert_eq!(short_title("Yesterday - Remastered 2009"), "Yesterday");
        assert_eq!(short_title("Oops!...I Did It Again"), "Oops!...I Did It Again");
        assert_eq!(short_title("(I Can't Get No) Satisfaction"), "(I Can't Get No) Satisfaction");
    }
}
