// The last build a player picked by hand, per champion, lane and mode: rune page, spells, items, and (for the Pro
// builds tab) the pro game. A small file in the app's data folder (`last-picks.json`), at most `MAX_ENTRIES` entries,
// the oldest dropped first. Nothing here is read from or sent to the game; it only remembers a choice.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const FILE: &str = "last-picks.json";
const MAX_ENTRIES: usize = 300;
const MAX_IDS: usize = 12;
const MAX_GAME_BYTES: usize = 6_000;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct LastRune {
    pub primary_style: i64,
    pub sub_style: i64,
    /// Keystone, three primary, two secondary, three shards.
    pub perks: Vec<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LastPick {
    /// When it was picked, milliseconds since 1970 (set here, not by the page).
    pub at: i64,
    /// `builds` (the Builds tab) or `pro` (a pro game).
    pub source: String,
    pub rune: Option<LastRune>,
    pub spells: Vec<i64>,
    pub starter: Vec<i64>,
    pub core: Vec<i64>,
    pub boots: Vec<i64>,
    /// The pro game as the page got it (only for `pro`).
    pub game: Option<Value>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Store {
    picks: HashMap<String, LastPick>,
}

/// A key is `champion:lane:mode`, short and plain.
fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 48 && key.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '-'))
}

/// Cuts a pick down to what is allowed; `None` when it is nothing to remember.
fn clean(mut pick: LastPick) -> Option<LastPick> {
    if !matches!(pick.source.as_str(), "builds" | "pro") {
        return None;
    }
    for ids in [&mut pick.spells, &mut pick.starter, &mut pick.core, &mut pick.boots] {
        ids.truncate(MAX_IDS);
    }
    if let Some(rune) = pick.rune.as_mut() {
        rune.perks.truncate(MAX_IDS);
    }
    if pick.source == "pro" {
        let game = pick.game.take()?;
        if !game.is_object() || game.to_string().len() > MAX_GAME_BYTES {
            return None;
        }
        pick.game = Some(game);
    } else {
        pick.game = None;
        if pick.core.is_empty() && pick.spells.is_empty() && pick.rune.is_none() {
            return None;
        }
    }
    Some(pick)
}

fn read(path: &Path) -> Store {
    std::fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn write(path: &Path, store: &Store) -> bool {
    serde_json::to_vec(store).ok().is_some_and(|body| std::fs::write(path, body).is_ok())
}

fn path() -> Option<PathBuf> {
    crate::utils::app_data_dir().ok().map(|directory| directory.join(FILE))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|time| time.as_millis() as i64).unwrap_or(0)
}

/// Same as `get`, for a given file (the check program uses its own).
pub fn get_in(file: &Path, key: &str) -> Option<LastPick> {
    if !valid_key(key) {
        return None;
    }
    read(file).picks.remove(key)
}

/// Same as `set`, for a given file. Returns the stored pick.
pub fn set_in(file: &Path, key: &str, pick: LastPick, at: i64) -> Option<LastPick> {
    if !valid_key(key) {
        return None;
    }
    let mut pick = clean(pick)?;
    pick.at = at;
    let mut store = read(file);
    store.picks.insert(key.to_owned(), pick.clone());
    while store.picks.len() > MAX_ENTRIES {
        let Some(oldest) = store.picks.iter().min_by_key(|(_, entry)| entry.at).map(|(key, _)| key.clone()) else { break };
        store.picks.remove(&oldest);
    }
    write(file, &store).then_some(pick)
}

pub fn get(key: &str) -> Option<LastPick> {
    get_in(&path()?, key)
}

pub fn set(key: &str, pick: LastPick) -> Option<LastPick> {
    set_in(&path()?, key, pick, now_ms())
}
