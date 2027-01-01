//! The match archive on disk, sized for many years of games.
//!
//! `profiles\<stem>.games\` holds one gzip file per year (`2026.gz`) and one
//! table of player names (`names.gz`). A year file is JSON
//! `{"v":1,"cols":[...],"rows":[[...],...]}`: one array per game in the order
//! of `cols` (fields added later are new columns; unknown ones are ignored).
//! The other nine players of a game are one flat list of numbers:
//! `[name index, champion id, flags, ...]` (flags = position code, plus 8 when
//! on the player's team). Names are only ever appended, so an index written
//! once stays valid. Only the years that changed are written again, each
//! through a temporary file and a rename.
//!
//! The old single `<stem>.games.json` is moved in on first read: the new files
//! are written, read back and compared, and only then is the old file renamed
//! to `<stem>.games.json.bak`. Until that succeeds the old file is read too,
//! so nothing is lost when a step fails.

use super::{dedupe, MatchRecord, Player};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const FORMAT: u64 = 1;
const PLAYERS: &str = "players";
const POSITIONS: [&str; 6] = ["", "TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
const ALLY: i64 = 8;

fn folder(directory: &Path, stem: &str) -> PathBuf {
    directory.join(format!("{stem}.games"))
}

fn legacy(directory: &Path, stem: &str) -> PathBuf {
    directory.join(format!("{stem}.games.json"))
}

fn names_path(folder: &Path) -> PathBuf {
    folder.join("names.gz")
}

fn year_path(folder: &Path, year: i32) -> PathBuf {
    folder.join(format!("{year}.gz"))
}

/// Calendar year (UTC) of a unix ms time; the files are split by it.
pub fn year_of(ms: u64) -> i32 {
    i64::try_from(ms / 1000)
        .ok()
        .and_then(|seconds| time::OffsetDateTime::from_unix_timestamp(seconds).ok())
        .map(|at| at.year())
        .unwrap_or(1970)
}

fn read_gz(path: &Path) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    GzDecoder::new(file).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

fn write_gz(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().ok_or_else(|| std::io::Error::other("no parent directory"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    {
        let mut encoder = GzEncoder::new(&mut file, Compression::best());
        encoder.write_all(bytes)?;
        encoder.finish()?;
    }
    file.flush()?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

/// The table of player names, by index.
fn read_names(folder: &Path) -> Vec<String> {
    read_gz(&names_path(folder)).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

/// The years that have a file, oldest first.
fn years(folder: &Path) -> Vec<i32> {
    let mut list: Vec<i32> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.strip_suffix(".gz")?.parse().ok())
        .collect();
    list.sort_unstable();
    list
}

fn decode_players(value: &Value, names: &[String]) -> Vec<Player> {
    let numbers: Vec<i64> = value.as_array().into_iter().flatten().filter_map(Value::as_i64).collect();
    numbers
        .as_chunks::<3>()
        .0
        .iter()
        .filter_map(|chunk| {
            let name = names.get(usize::try_from(chunk[0]).ok()?)?.clone();
            Some(Player {
                name,
                champion_id: chunk[1],
                ally: chunk[2] & ALLY != 0,
                position: POSITIONS.get(usize::try_from(chunk[2] & 7).unwrap_or(0)).unwrap_or(&"").to_string(),
            })
        })
        .collect()
}

fn read_year(path: &Path, names: &[String]) -> Option<Vec<MatchRecord>> {
    let bytes = read_gz(path)?;
    let file: Value = serde_json::from_slice(&bytes).ok()?;
    let cols: Vec<String> = file["cols"].as_array()?.iter().filter_map(|col| col.as_str().map(str::to_owned)).collect();
    let rows = file["rows"].as_array()?;
    let mut games = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(cells) = row.as_array() else { continue };
        let mut fields = Map::new();
        let mut players = Vec::new();
        for (col, cell) in cols.iter().zip(cells) {
            if col == PLAYERS {
                players = decode_players(cell, names);
            } else {
                fields.insert(col.clone(), cell.clone());
            }
        }
        if let Ok(mut game) = serde_json::from_value::<MatchRecord>(Value::Object(fields)) {
            game.players = players;
            games.push(game);
        }
    }
    Some(games)
}

/// Names known to the table, by their compared form.
struct NameTable {
    names: Vec<String>,
    index: HashMap<String, usize>,
    changed: bool,
}

impl NameTable {
    fn new(names: Vec<String>) -> Self {
        let index = names.iter().enumerate().map(|(at, name)| (super::riot_id_key(name), at)).collect();
        Self { names, index, changed: false }
    }

    /// The index of a name, added when new. A newer spelling of a known Riot
    /// ID (case, spaces) replaces the old one when `fresh`.
    fn index_of(&mut self, name: &str, fresh: bool) -> usize {
        let key = super::riot_id_key(name);
        if let Some(&at) = self.index.get(&key) {
            if fresh && self.names[at] != name {
                self.names[at] = name.to_owned();
                self.changed = true;
            }
            return at;
        }
        self.names.push(name.to_owned());
        self.index.insert(key, self.names.len() - 1);
        self.changed = true;
        self.names.len() - 1
    }
}

fn encode_year(games: &[&MatchRecord], table: &mut NameTable, fresh_after: u64) -> Vec<u8> {
    let mut cols: Vec<String> = Vec::new();
    let mut rows = Vec::with_capacity(games.len());
    for game in games {
        let Ok(Value::Object(fields)) = serde_json::to_value(game) else { continue };
        if cols.is_empty() {
            cols = fields.keys().cloned().collect();
            cols.push(PLAYERS.into());
        }
        let mut row: Vec<Value> = cols.iter().filter(|col| *col != PLAYERS).map(|col| fields.get(col).cloned().unwrap_or(Value::Null)).collect();
        let fresh = game.created >= fresh_after;
        let players: Vec<i64> = game
            .players
            .iter()
            .flat_map(|player| {
                let position = POSITIONS.iter().position(|known| *known == player.position).unwrap_or(0) as i64;
                [table.index_of(&player.name, fresh) as i64, player.champion_id, position + if player.ally { ALLY } else { 0 }]
            })
            .collect();
        row.push(json!(players));
        rows.push(Value::Array(row));
    }
    serde_json::to_vec(&json!({ "v": FORMAT, "cols": cols, "rows": rows })).unwrap_or_default()
}

fn by_year(games: &[MatchRecord]) -> BTreeMap<i32, Vec<&MatchRecord>> {
    let mut groups: BTreeMap<i32, Vec<&MatchRecord>> = BTreeMap::new();
    for game in games {
        groups.entry(year_of(game.created)).or_default().push(game);
    }
    groups
}

/// Every year file of the new layout, newest game first.
fn read_folder(folder: &Path) -> Vec<MatchRecord> {
    let names = read_names(folder);
    let mut games: Vec<MatchRecord> = years(folder).into_iter().rev().filter_map(|year| read_year(&year_path(folder, year), &names)).flatten().collect();
    games.sort_by_key(|game| std::cmp::Reverse(game.created));
    games
}

/// Write the years whose games differ between `before` and `after`.
fn write_changed(folder: &Path, before: &[MatchRecord], after: &[MatchRecord]) -> std::io::Result<()> {
    std::fs::create_dir_all(folder)?;
    let old = by_year(before);
    let new = by_year(after);
    let mut table = NameTable::new(read_names(folder));
    // A Riot ID seen in a game of the last two weeks is its current spelling.
    let fresh_after = super::now_ms().saturating_sub(14 * 86_400_000);
    let mut pending: Vec<(PathBuf, Option<Vec<u8>>)> = Vec::new();
    for (year, games) in &new {
        if old.get(year) != Some(games) || !year_path(folder, *year).exists() {
            pending.push((year_path(folder, *year), Some(encode_year(games, &mut table, fresh_after))));
        }
    }
    for year in old.keys().filter(|year| !new.contains_key(year)) {
        pending.push((year_path(folder, *year), None));
    }
    // Names first: a year file never points past the table.
    if table.changed {
        write_gz(&names_path(folder), &serde_json::to_vec(&table.names).map_err(std::io::Error::other)?)?;
    }
    for (path, bytes) in pending {
        match bytes {
            Some(bytes) => write_gz(&path, &bytes)?,
            None => {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    Ok(())
}

/// The account's games, newest first (moves an old single-file archive in).
pub fn load(directory: &Path, stem: &str) -> Vec<MatchRecord> {
    let folder = folder(directory, stem);
    let mut games = read_folder(&folder);
    let old_path = legacy(directory, stem);
    if !old_path.exists() {
        return games;
    }
    let Some(old) = std::fs::read(&old_path).ok().and_then(|bytes| serde_json::from_slice::<Vec<MatchRecord>>(&bytes).ok()) else {
        // Unreadable: leave it where it is, untouched.
        return games;
    };
    let stored = games.clone();
    games.extend(old);
    dedupe(&mut games);
    if !migrate(&folder, &old_path, &stored, &games) {
        crate::logging::record(crate::logging::Event::ProfileSaveFailed, crate::logging::Reason::Other);
    }
    games
}

/// The games since `since` (unix ms), newest first. Only the year files that
/// can hold them are read.
pub fn load_since(directory: &Path, stem: &str, since: u64) -> Vec<MatchRecord> {
    let mut games = if legacy(directory, stem).exists() {
        load(directory, stem)
    } else {
        let folder = folder(directory, stem);
        let first = year_of(since);
        let recent: Vec<i32> = years(&folder).into_iter().filter(|year| *year >= first).collect();
        if recent.is_empty() {
            return Vec::new();
        }
        let names = read_names(&folder);
        recent.into_iter().filter_map(|year| read_year(&year_path(&folder, year), &names)).flatten().collect()
    };
    games.retain(|game| game.created >= since);
    games.sort_by_key(|game| std::cmp::Reverse(game.created));
    games
}

/// Write the merged games in the new layout, read them back, and retire the
/// old file only when both agree.
fn migrate(folder: &Path, old_path: &Path, stored: &[MatchRecord], games: &[MatchRecord]) -> bool {
    if write_changed(folder, stored, games).is_err() {
        return false;
    }
    if read_folder(folder) != games {
        return false;
    }
    std::fs::rename(old_path, old_path.with_extension("json.bak")).is_ok()
}

/// Store `after` (the account's whole archive), writing only what changed
/// since `before` (what [`load`] returned).
pub fn save(directory: &Path, stem: &str, before: &[MatchRecord], after: &[MatchRecord]) -> std::io::Result<()> {
    write_changed(&folder(directory, stem), before, after)
}

/// Forget an account's games (a deleted account).
pub fn remove(directory: &Path, stem: &str) {
    let _ = std::fs::remove_dir_all(folder(directory, stem));
    let _ = std::fs::remove_file(legacy(directory, stem));
    let _ = std::fs::remove_file(legacy(directory, stem).with_extension("json.bak"));
}

/// Bytes on disk of the account's archive (all year files and the names).
pub fn size(directory: &Path, stem: &str) -> u64 {
    std::fs::read_dir(folder(directory, stem))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.metadata().ok())
        .map(|meta| meta.len())
        .sum()
}
