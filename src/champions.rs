//! Champion ids and names from the running League client (`champion-summary.json`), kept in memory and on disk.
//! The table bundled with the app is only a fallback: a champion released after this build (a new patch) is
//! known to the client but not to the bundled list, so names from the game's live list would not find an id.

use crate::riot_client::league_client;
use crate::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Champion {
    pub id: i64,
    pub name: String,
    pub alias: String,
}

#[derive(Default)]
struct Cache {
    list: Vec<Champion>,
    /// The disk copy was read (once).
    disk: bool,
    /// Last time the client was asked.
    asked: Option<Instant>,
}

static CACHE: Mutex<Cache> = Mutex::new(Cache { list: Vec::new(), disk: false, asked: None });

/// Letters and digits only, lowercase ("Bel'Veth" is "belveth").
pub fn key(name: &str) -> String {
    name.chars().filter(|character| character.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

fn disk_file() -> Option<std::path::PathBuf> {
    app_data_dir().ok().map(|directory| directory.join("cache").join("gamedata").join("champion-summary.json"))
}

/// What the client says (id 0 and the empty "None" entry left out).
pub fn parse(value: &serde_json::Value) -> Vec<Champion> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let id = entry["id"].as_i64().filter(|id| *id > 0)?;
            Some(Champion { id, name: entry["name"].as_str().unwrap_or_default().to_owned(), alias: entry["alias"].as_str().unwrap_or_default().to_owned() })
        })
        .collect()
}

fn ask_client(cache: &mut Cache) {
    cache.asked = Some(Instant::now());
    let Some(client) = league_client() else { return };
    let Some(value) = client.get_json("/lol-game-data/assets/v1/champion-summary.json") else { return };
    let list = parse(&value);
    if list.is_empty() {
        return;
    }
    if let Some(file) = disk_file() {
        if let (Some(parent), Ok(body)) = (file.parent(), serde_json::to_vec(&list)) {
            let _ = std::fs::create_dir_all(parent);
            let _ = std::fs::write(file, body);
        }
    }
    cache.list = list;
}

/// Every champion the client (or its last disk copy) knows. Asks the client once per session start, and again
/// (at most once a minute) when `unknown` says something was not found.
pub fn list(unknown: bool) -> Vec<Champion> {
    let mut cache = CACHE.lock().unwrap_or_else(|poison| poison.into_inner());
    if !cache.disk {
        cache.disk = true;
        if let Some(list) = disk_file().and_then(|file| std::fs::read(file).ok()).and_then(|bytes| serde_json::from_slice::<Vec<Champion>>(&bytes).ok()) {
            cache.list = list;
        }
    }
    let due = cache.asked.is_none_or(|at| at.elapsed() > Duration::from_secs(if cache.list.is_empty() || unknown { 60 } else { 6 * 3600 }));
    if due {
        ask_client(&mut cache);
    }
    cache.list.clone()
}

/// A champion in a list by internal name (`Zaahen`, `MonkeyKing`) or by display name (any language the list is in).
pub fn find(list: &[Champion], alias: &str, name: &str) -> Option<i64> {
    let alias = key(alias);
    let name = key(name);
    list.iter()
        .find(|champion| (!alias.is_empty() && key(&champion.alias) == alias) || (!name.is_empty() && (key(&champion.name) == name || key(&champion.alias) == name)))
        .map(|champion| champion.id)
}

/// The id for a champion from the client's list; 0 when unknown (the client is asked again, at most once a minute).
pub fn id_by_names(alias: &str, name: &str) -> i64 {
    find(&list(false), alias, name).or_else(|| find(&list(true), alias, name)).unwrap_or(0)
}
