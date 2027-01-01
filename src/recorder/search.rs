//! What the library search needs beyond each recording's own details: who the
//! enemies were, from the end-of-game details saved beside the game. Built once
//! when the page opens; each file is read again only after it changes.

use super::library::{self, Entry};
use super::review::file_figures;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// The recording (path inside the recordings folder).
    pub path: String,
    /// The lane opponent's champion (0 = unknown).
    pub opponent: i64,
    pub enemies: Vec<i64>,
}

/// The details file of a recording: its own, or for a clip that of the game it
/// was cut from.
fn details_file(root: &Path, entry: &Entry) -> Option<PathBuf> {
    let video = if entry.kind == "game" {
        root.join(&entry.account).join(library::GAMES).join(&entry.name)
    } else {
        let source = entry.meta.as_ref().map(|meta| meta.source.as_str()).filter(|source| !source.is_empty())?;
        let stem = source.strip_suffix(".mp4").unwrap_or(source);
        // A file name only, never a path out of the account's folder.
        if stem.contains(['/', '\\']) || stem.contains("..") {
            return None;
        }
        root.join(&entry.account).join(library::GAMES).join(stem)
    };
    // Appended, not `with_extension`: names may hold dots ("Dr. Mundo").
    let mut file = video.into_os_string();
    file.push(".game.json");
    Some(PathBuf::from(file))
}

/// The entries that have end-of-game details.
pub fn index(root: &Path, entries: &[Entry]) -> Vec<Found> {
    entries
        .iter()
        .filter_map(|entry| {
            let figures = file_figures(&details_file(root, entry)?)?;
            Some(Found { path: entry.path.clone(), opponent: figures.opponent, enemies: figures.enemies.clone() })
        })
        .collect()
}
