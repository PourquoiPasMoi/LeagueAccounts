//! The player's own notes about champions ("ward hop over the dragon wall")
//! and matchups (my champion against theirs), for every lane or for one.
//! Plain text in `notes.json` in the app folder, on this PC only.

use crate::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

/// Characters kept per note.
pub const MAX_TEXT: usize = 2000;
/// Notes kept at most (new ones are refused above it).
pub const MAX_NOTES: usize = 1500;
/// Lanes as the League client names them; empty = any lane.
pub const LANES: [&str; 6] = ["", "top", "jungle", "middle", "bottom", "utility"];

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Note {
    /// My champion.
    pub champion: i64,
    /// The enemy champion of a matchup note; 0 for a note about the champion.
    pub versus: i64,
    /// One of [`LANES`].
    pub lane: String,
    pub text: String,
    /// Unix ms of the last change.
    pub updated: u64,
}

impl Note {
    fn is(&self, champion: i64, versus: i64, lane: &str) -> bool {
        self.champion == champion && self.versus == versus && self.lane == lane
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Notes {
    pub notes: Vec<Note>,
}

static LOCK: Mutex<()> = Mutex::new(());

fn path() -> Result<PathBuf, &'static str> {
    app_data_dir().map(|directory| directory.join("notes.json")).map_err(|_| "file_write")
}

fn read(path: &PathBuf) -> Result<Notes, &'static str> {
    match std::fs::read(path) {
        // A file that cannot be understood is left alone rather than written over.
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "notes_damaged"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Notes::default()),
        Err(_) => Err("file_write"),
    }
}

pub fn load() -> Notes {
    let _lock = LOCK.lock().unwrap_or_else(|error| error.into_inner());
    path().ok().and_then(|path| read(&path).ok()).unwrap_or_default()
}

/// When the file last changed (Unix ms, 0 without one): the phone page asks
/// for the notes again when it moves. Cheap enough for every state read.
pub fn stamp() -> u64 {
    let modified = path().ok().and_then(|path| std::fs::metadata(path).ok()).and_then(|data| data.modified().ok());
    modified.and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |time| time.as_millis() as u64)
}

fn write(path: &PathBuf, notes: &Notes) -> Result<(), &'static str> {
    let body = serde_json::to_vec_pretty(notes).map_err(|_| "file_write")?;
    let parent = path.parent().ok_or("file_write")?;
    std::fs::create_dir_all(parent).map_err(|_| "file_write")?;
    let temporary = path.with_extension("tmp");
    std::fs::write(&temporary, body).map_err(|_| "file_write")?;
    std::fs::rename(&temporary, path).map_err(|_| "file_write")
}

/// Line endings made the same, ends trimmed, cut at [`MAX_TEXT`] characters.
pub fn tidy(text: &str) -> String {
    let text = text.replace("\r\n", "\n");
    let kept: String = text.trim().chars().filter(|c| !c.is_control() || *c == '\n').take(MAX_TEXT).collect();
    kept.trim_end().to_owned()
}

/// Write one note (champion, enemy champion or 0, lane). An empty text removes
/// it. Returns every note.
pub fn set(champion: i64, versus: i64, lane: &str, text: &str, now: u64) -> Result<Notes, &'static str> {
    if champion <= 0 || versus < 0 || !LANES.contains(&lane) {
        return Err("notes_invalid");
    }
    let _lock = LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let path = path()?;
    let mut notes = read(&path)?;
    let text = tidy(text);
    let at = notes.notes.iter().position(|note| note.is(champion, versus, lane));
    match (at, text.is_empty()) {
        (Some(at), true) => {
            notes.notes.remove(at);
        }
        (Some(at), false) => {
            notes.notes[at].text = text;
            notes.notes[at].updated = now;
        }
        (None, true) => return Ok(notes),
        (None, false) => {
            if notes.notes.len() >= MAX_NOTES {
                return Err("notes_full");
            }
            notes.notes.push(Note { champion, versus, lane: lane.to_owned(), text, updated: now });
        }
    }
    write(&path, &notes)?;
    Ok(notes)
}

/// The notes whose text holds `query`, or whose champion or enemy champion is
/// one of `named` (the champions whose name matches, in the page's language).
/// An empty query gives all of them.
pub fn search(notes: &[Note], query: &str, named: &[i64]) -> Vec<Note> {
    let query = query.trim().to_lowercase();
    notes
        .iter()
        .filter(|note| query.is_empty() || note.text.to_lowercase().contains(&query) || named.contains(&note.champion) || (note.versus > 0 && named.contains(&note.versus)))
        .cloned()
        .collect()
}

/// What matters for a pick: the champion's own notes, then the matchup notes
/// against the enemies seen (in the order given). A note tied to a lane only
/// shows in that lane (or when the lane is not known).
pub fn for_pick(notes: &[Note], champion: i64, enemies: &[i64], lane: &str) -> Vec<Note> {
    if champion <= 0 {
        return Vec::new();
    }
    let fits = |note: &&Note| note.champion == champion && (note.lane.is_empty() || lane.is_empty() || note.lane == lane);
    // Within one opponent: this lane's note before the general one.
    let ordered = |versus: i64| {
        let mut found: Vec<&Note> = notes.iter().filter(fits).filter(|note| note.versus == versus).collect();
        found.sort_by_key(|note| (note.lane.is_empty(), note.lane.clone()));
        found
    };
    let mut seen = Vec::new();
    let mut result: Vec<Note> = ordered(0).into_iter().cloned().collect();
    for &enemy in enemies.iter().filter(|enemy| **enemy > 0) {
        if seen.contains(&enemy) {
            continue;
        }
        seen.push(enemy);
        result.extend(ordered(enemy).into_iter().cloned());
    }
    result
}
