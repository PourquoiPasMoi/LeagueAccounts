//! League's own replays (`.rofl` files): read who played what, keep a copy of
//! every replay so it is not lost when the client forgets it, start one in the
//! League client and drive its playback through Riot's Replay API.
//!
//! Only allowed sources are used: the files on disk, the League client's local
//! API (download, scan, watch) and the replay's own API on 127.0.0.1:2999,
//! which the game opens when `EnableReplayApi=1` is set in `game.cfg`.

use crate::riot_client::LeagueApi;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

/// The end-of-file stats block is a few tens of KB; anything bigger is not one.
const MAX_META: u64 = 4 * 1024 * 1024;
/// The client's own folder name for replays inside Documents.
const CLIENT_SUBFOLDER: [&str; 2] = ["League of Legends", "Replays"];

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayPlayer {
    pub name: String,
    pub tag: String,
    pub puuid: String,
    /// Champion's internal name (e.g. `MonkeyKing`).
    pub champion: String,
    pub team: u8,
    pub win: bool,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
    pub cs: u32,
    pub level: u32,
    pub gold: u32,
    pub damage: u64,
    pub vision: u32,
    pub items: Vec<u32>,
    pub spells: Vec<u32>,
    pub keystone: u32,
    pub sub_style: u32,
    pub position: String,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Replay {
    /// File name, e.g. `EUW1-8066584894.rofl` (the key used by every command).
    pub name: String,
    pub game_id: i64,
    pub platform: String,
    /// Game version written in the file, e.g. `16.23.841.8428`.
    pub version: String,
    /// The patch as players know it, e.g. `26.23`.
    pub patch: String,
    pub length_ms: u64,
    pub modified_ms: i64,
    pub size: u64,
    /// A copy is in the app's replays folder.
    pub kept: bool,
    /// The file is in the League client's replays folder.
    pub in_client: bool,
    pub players: Vec<ReplayPlayer>,
}

#[derive(Clone, Debug)]
struct Parsed {
    version: String,
    length_ms: u64,
    players: Vec<ReplayPlayer>,
}

/// Parsed files by path, with the size and modified time they were read at.
type ParsedCache = HashMap<PathBuf, (u64, i64, Parsed)>;
static PARSED: LazyLock<Mutex<ParsedCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn modified_ms(metadata: &std::fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| i64::try_from(duration.as_millis()).unwrap_or(0))
}

/// `16.23.841.8428` → `26.23` (Riot names patches by year since 2025).
pub fn patch_name(version: &str) -> String {
    let mut parts = version.split('.');
    match (parts.next().and_then(|major| major.parse::<u32>().ok()), parts.next()) {
        (Some(major), Some(minor)) if major >= 15 => format!("{}.{minor}", major + 10),
        (Some(major), Some(minor)) => format!("{major}.{minor}"),
        _ => String::new(),
    }
}

/// `16.23.841.8428` → `16.23`: replays only play in a game of the same patch.
pub fn patch_key(version: &str) -> String {
    version.split('.').take(2).collect::<Vec<_>>().join(".")
}

fn text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => String::new(),
    }
}

fn number(value: &Value) -> u64 {
    match value {
        Value::String(text) => text.trim().parse::<f64>().map_or(0, |number| number.max(0.0) as u64),
        Value::Number(number) => number.as_f64().map_or(0, |number| number.max(0.0) as u64),
        _ => 0,
    }
}

fn small(value: &Value) -> u32 {
    u32::try_from(number(value)).unwrap_or(u32::MAX)
}

fn player(stats: &Value) -> ReplayPlayer {
    let win = text(&stats["WIN"]);
    ReplayPlayer {
        name: text(&stats["RIOT_ID_GAME_NAME"]).if_empty(|| text(&stats["NAME"])),
        tag: text(&stats["RIOT_ID_TAG_LINE"]),
        puuid: text(&stats["PUUID"]),
        champion: text(&stats["SKIN"]),
        team: if text(&stats["TEAM"]) == "200" { 200 } else { 100 },
        win: win.eq_ignore_ascii_case("win"),
        kills: small(&stats["CHAMPIONS_KILLED"]),
        deaths: small(&stats["NUM_DEATHS"]),
        assists: small(&stats["ASSISTS"]),
        cs: small(&stats["MINIONS_KILLED"]).saturating_add(small(&stats["NEUTRAL_MINIONS_KILLED"])),
        level: small(&stats["LEVEL"]),
        gold: small(&stats["GOLD_EARNED"]),
        damage: number(&stats["TOTAL_DAMAGE_DEALT_TO_CHAMPIONS"]),
        vision: small(&stats["VISION_SCORE"]),
        items: (0..7).map(|slot| small(&stats[format!("ITEM{slot}")])).collect(),
        spells: [&stats["SUMMONER_SPELL_1"], &stats["SUMMONER_SPELL_2"]].into_iter().map(small).collect(),
        keystone: small(&stats["KEYSTONE_ID"]),
        sub_style: small(&stats["PERK_SUB_STYLE"]),
        position: text(&stats["TEAM_POSITION"]).if_empty(|| text(&stats["INDIVIDUAL_POSITION"])),
    }
}

trait IfEmpty {
    fn if_empty(self, other: impl FnOnce() -> String) -> String;
}

impl IfEmpty for String {
    fn if_empty(self, other: impl FnOnce() -> String) -> String {
        if self.is_empty() {
            other()
        } else {
            self
        }
    }
}

fn read_at(file: &mut std::fs::File, offset: u64, length: u64) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut bytes = vec![0; usize::try_from(length).ok()?];
    file.read_exact(&mut bytes).ok()?;
    Some(bytes)
}

fn u32_at(bytes: &[u8], offset: usize) -> Option<u64> {
    Some(u64::from(u32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?)))
}

/// Reads only the file's header and its stats block (never the game data).
fn parse(path: &Path) -> Option<Parsed> {
    let mut file = std::fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size < 300 {
        return None;
    }
    let head = read_at(&mut file, 0, 300)?;
    if !head.starts_with(b"RIOT") {
        return None;
    }
    let (mut version, meta) = if head[4] == 0 && head[5] == 0 {
        // First format: offsets after a 256-byte signature.
        let offset = u32_at(&head, 268)?;
        let length = u32_at(&head, 272)?;
        if length == 0 || length > MAX_META || offset + length > size {
            return None;
        }
        (String::new(), read_at(&mut file, offset, length)?)
    } else {
        // ROFL2: version after the magic, stats JSON at the end with its length last.
        let length = usize::from(head[14]).min(40);
        let version = String::from_utf8_lossy(head.get(15..15 + length)?).trim_matches(char::from(0)).to_owned();
        let tail = read_at(&mut file, size - 4, 4)?;
        let length = u32_at(&tail, 0)?;
        if length == 0 || length > MAX_META || length + 4 > size {
            return None;
        }
        (version, read_at(&mut file, size - 4 - length, length)?)
    };
    let meta: Value = serde_json::from_slice(&meta).ok()?;
    if version.is_empty() {
        version = text(&meta["gameVersion"]);
    }
    let stats: Value = match &meta["statsJson"] {
        Value::String(raw) => serde_json::from_str(raw).unwrap_or(Value::Null),
        other => other.clone(),
    };
    let players = stats.as_array().map(|players| players.iter().map(player).collect()).unwrap_or_default();
    Some(Parsed { version, length_ms: number(&meta["gameLength"]), players })
}

fn parsed(path: &Path, metadata: &std::fs::Metadata) -> Option<Parsed> {
    let stamp = (metadata.len(), modified_ms(metadata));
    let mut cache = PARSED.lock().unwrap_or_else(|error| error.into_inner());
    if let Some((size, modified, parsed)) = cache.get(path) {
        if (*size, *modified) == stamp {
            return Some(parsed.clone());
        }
    }
    let fresh = parse(path)?;
    cache.insert(path.to_path_buf(), (stamp.0, stamp.1, fresh.clone()));
    Some(fresh)
}

/// `EUW1-8066584894.rofl` → (`EUW1`, 8066584894).
pub fn split_name(name: &str) -> Option<(String, i64)> {
    let stem = name.strip_suffix(".rofl").or_else(|| name.strip_suffix(".ROFL"))?;
    let (platform, id) = stem.rsplit_once('-')?;
    Some((platform.to_owned(), id.parse().ok()?))
}

/// A plain file name of a replay (no folders, nothing odd).
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() < 120
        && !name.contains(['/', '\\', ':'])
        && !name.contains("..")
        && name.to_ascii_lowercase().ends_with(".rofl")
}

fn rofls(folder: &Path) -> Vec<(String, PathBuf, std::fs::Metadata)> {
    let Ok(entries) = std::fs::read_dir(folder) else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !valid_name(&name) {
                return None;
            }
            let metadata = entry.metadata().ok().filter(std::fs::Metadata::is_file)?;
            Some((name, entry.path(), metadata))
        })
        .collect()
}

/// Every replay in the app's folder (`kept`) and in the client's, newest first.
pub fn list(kept: &Path, client: Option<&Path>) -> Vec<Replay> {
    let mut found: HashMap<String, Replay> = HashMap::new();
    let sources = [(Some(kept), true), (client, false)];
    for (folder, is_kept) in sources {
        let Some(folder) = folder else { continue };
        for (name, path, metadata) in rofls(folder) {
            let key = name.to_ascii_lowercase();
            if let Some(existing) = found.get_mut(&key) {
                if is_kept {
                    existing.kept = true;
                } else {
                    existing.in_client = true;
                }
                continue;
            }
            let Some(parsed) = parsed(&path, &metadata) else { continue };
            let (platform, game_id) = split_name(&name).unwrap_or_default();
            found.insert(
                key,
                Replay {
                    name,
                    game_id,
                    platform,
                    patch: patch_name(&parsed.version),
                    version: parsed.version,
                    length_ms: parsed.length_ms,
                    modified_ms: modified_ms(&metadata),
                    size: metadata.len(),
                    kept: is_kept,
                    in_client: !is_kept,
                    players: parsed.players,
                },
            );
        }
    }
    let mut replays: Vec<Replay> = found.into_values().collect();
    replays.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms).then_with(|| b.game_id.cmp(&a.game_id)));
    replays
}

/// Copies the client's replays that the app's folder does not have yet.
/// Files changed in the last seconds may still be downloading: left for later.
pub fn keep_all(kept: &Path, client: &Path) -> usize {
    let mut copied = 0;
    let have: HashMap<String, u64> = rofls(kept).into_iter().map(|(name, _, metadata)| (name.to_ascii_lowercase(), metadata.len())).collect();
    for (name, path, metadata) in rofls(client) {
        if have.get(&name.to_ascii_lowercase()) == Some(&metadata.len()) {
            continue;
        }
        let settled = metadata.modified().ok().and_then(|time| time.elapsed().ok()).is_some_and(|age| age > Duration::from_secs(15));
        if !settled || parse(&path).is_none() {
            continue;
        }
        if copy_safely(&path, &kept.join(&name)) {
            copied += 1;
        }
    }
    copied
}

/// Copy to `<target>.part`, then rename: a half copy never looks like a replay.
fn copy_safely(source: &Path, target: &Path) -> bool {
    let Some(folder) = target.parent() else { return false };
    if std::fs::create_dir_all(folder).is_err() {
        return false;
    }
    let part = target.with_extension("rofl.part");
    let done = std::fs::copy(source, &part).is_ok_and(|bytes| std::fs::metadata(source).is_ok_and(|metadata| metadata.len() == bytes)) && {
        let _ = std::fs::remove_file(target);
        std::fs::rename(&part, target).is_ok()
    };
    if !done {
        let _ = std::fs::remove_file(&part);
    }
    done
}

/// Removes a replay from the app's folder and from the client's.
pub fn delete(kept: &Path, client: Option<&Path>, name: &str) -> bool {
    if !valid_name(name) {
        return false;
    }
    let mut removed = false;
    for folder in [Some(kept), client].into_iter().flatten() {
        let path = folder.join(name);
        if path.is_file() && std::fs::remove_file(&path).is_ok() {
            removed = true;
        }
    }
    if let Ok(mut cache) = PARSED.lock() {
        cache.retain(|path, _| path.file_name().is_none_or(|file| file.to_string_lossy() != name));
    }
    removed
}

/// Where the League client saves replays: its own answer, else Documents.
pub fn client_folder(client: Option<&LeagueApi>) -> Option<PathBuf> {
    if let Some(path) = client.and_then(|client| client.get_json("/lol-replays/v1/rofls/path")).and_then(|value| value.as_str().map(PathBuf::from)) {
        if path.is_dir() {
            return Some(path);
        }
    }
    let home = PathBuf::from(std::env::var_os("USERPROFILE")?);
    [home.join("Documents"), home.join("OneDrive").join("Documents")]
        .into_iter()
        .map(|documents| CLIENT_SUBFOLDER.iter().fold(documents, |path, part| path.join(part)))
        .find(|path| path.is_dir())
}

/// The installed game's version as the client reports it (`16.23.841.8428`).
pub fn game_version(client: &LeagueApi) -> Option<String> {
    client.get_json("/lol-patch/v1/game-version").and_then(|value| value.as_str().map(str::to_owned)).filter(|version| !version.is_empty())
}

/// The client's word about one game's replay: `watch`, `download`,
/// `incompatible`, `missingOrExpired`, `checking`…
pub fn state(client: &LeagueApi, game_id: i64) -> String {
    client.get_json(&format!("/lol-replays/v1/metadata/{game_id}")).map(|value| text(&value["state"])).unwrap_or_default()
}

const COMPONENT: &str = "replay-button_match-history";

/// Asks the client to download a game's replay into its folder.
pub fn download(client: &LeagueApi, game_id: i64) -> bool {
    client
        .send("POST", &format!("/lol-replays/v1/rofls/{game_id}/download"), Some(&json!({ "componentType": COMPONENT })))
        .is_some_and(|(status, _)| (200..300).contains(&status))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchError {
    InGame,
    OldPatch,
    Failed,
    /// League answered the watch request with an error (status and its message).
    Refused(String),
}

/// Opens a replay in the game through the client. The file must be in the
/// client's folder (copied back from the app's folder when needed).
pub fn watch(client: &LeagueApi, kept: &Path, client_dir: &Path, name: &str) -> Result<(), WatchError> {
    let (_, game_id) = split_name(name).ok_or(WatchError::Failed)?;
    let phase = client.get_json("/lol-gameflow/v1/gameflow-phase").map(|value| text(&value)).unwrap_or_default();
    if matches!(phase.as_str(), "InProgress" | "Reconnect" | "GameStart" | "ChampSelect" | "Matchmaking" | "ReadyCheck") {
        return Err(WatchError::InGame);
    }
    let in_client = client_dir.join(name);
    if !in_client.is_file() {
        let source = kept.join(name);
        if !source.is_file() || !copy_safely(&source, &in_client) {
            return Err(WatchError::Failed);
        }
        let _ = client.send("POST", "/lol-replays/v1/rofls/scan", Some(&json!({})));
    }
    let _ = enable_replay_api();
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        match state(client, game_id).as_str() {
            "incompatible" => return Err(WatchError::OldPatch),
            "checking" | "" if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(400)),
            _ => break,
        }
    }
    match client.send("POST", &format!("/lol-replays/v1/rofls/{game_id}/watch"), Some(&json!({ "componentType": COMPONENT }))) {
        Some((status, _)) if (200..300).contains(&status) => Ok(()),
        Some((status, body)) => {
            let message = body.get("message").and_then(|value| value.as_str()).unwrap_or_default();
            Err(WatchError::Refused(format!("{status} {message}").trim().to_owned()))
        }
        None => Err(WatchError::Failed),
    }
}

/// Turns on the replay's local API (`[General] EnableReplayApi=1` in game.cfg).
/// Done only outside a game: the game writes game.cfg when it closes.
pub fn enable_replay_api() -> Option<bool> {
    let path = crate::game_settings::config_dir()?.join("game.cfg");
    let original = std::fs::read_to_string(&path).ok()?;
    let newline = if original.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines: Vec<String> = original.lines().map(str::to_owned).collect();
    let mut section = String::new();
    let mut general_at = None;
    let mut found = false;
    for (index, line) in lines.iter_mut().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            section = trimmed[1..trimmed.len() - 1].to_owned();
            if section == "General" {
                general_at = Some(index);
            }
            continue;
        }
        if section == "General" {
            if let Some((key, value)) = trimmed.split_once('=') {
                if key.trim() == "EnableReplayApi" {
                    if value.trim() == "1" {
                        return Some(false);
                    }
                    *line = "EnableReplayApi=1".into();
                    found = true;
                }
            }
        }
    }
    if !found {
        match general_at {
            Some(index) => lines.insert(index + 1, "EnableReplayApi=1".into()),
            None => {
                lines.push("[General]".into());
                lines.push("EnableReplayApi=1".into());
            }
        }
    }
    let mut text = lines.join(newline);
    text.push_str(newline);
    let locked = std::fs::metadata(&path).is_ok_and(|metadata| metadata.permissions().readonly());
    if locked {
        crate::game_locale::set_read_only(&path, false);
    }
    let written = std::fs::write(&path, text).is_ok();
    if locked {
        crate::game_locale::set_read_only(&path, true);
    }
    written.then_some(true)
}

/// Where a replay running in the game is (Replay API).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Playback {
    pub time: f64,
    pub length: f64,
    pub paused: bool,
    pub speed: f64,
}

static REPLAY_API: LazyLock<Option<reqwest::blocking::Client>> = LazyLock::new(|| {
    reqwest::blocking::Client::builder()
        .danger_accept_invalid_certs(true)
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .ok()
});

const REPLAY_BASE: &str = "https://127.0.0.1:2999/replay";

fn replay_json(response: reqwest::blocking::Response) -> Option<Value> {
    if !response.status().is_success() {
        return None;
    }
    serde_json::from_str(&response.text().ok()?).ok()
}

fn playback_of(value: &Value) -> Option<Playback> {
    Some(Playback {
        time: value["time"].as_f64()?,
        length: value["length"].as_f64().unwrap_or_default(),
        paused: value["paused"].as_bool().unwrap_or_default(),
        speed: value["speed"].as_f64().unwrap_or(1.0),
    })
}

/// `None` when no replay is open (or its API is off).
pub fn playback() -> Option<Playback> {
    let response = REPLAY_API.as_ref()?.get(format!("{REPLAY_BASE}/playback")).send().ok()?;
    playback_of(&replay_json(response)?)
}

/// Seek (`time` in seconds), pause or set the speed of the open replay.
pub fn control(time: Option<f64>, paused: Option<bool>, speed: Option<f64>) -> Option<Playback> {
    let mut body = serde_json::Map::new();
    if let Some(time) = time.filter(|time| time.is_finite()) {
        body.insert("time".into(), json!(time.max(0.0)));
    }
    if let Some(paused) = paused {
        body.insert("paused".into(), json!(paused));
    }
    if let Some(speed) = speed.filter(|speed| speed.is_finite()) {
        body.insert("speed".into(), json!(speed.clamp(0.25, 8.0)));
    }
    let response = REPLAY_API.as_ref()?.post(format!("{REPLAY_BASE}/playback")).header("Content-Type", "application/json").body(Value::Object(body).to_string()).send().ok()?;
    playback_of(&replay_json(response)?)
}

/// Shows or hides the game's interface in the open replay.
pub fn interface(visible: bool) -> bool {
    REPLAY_API
        .as_ref()
        .and_then(|client| client.post(format!("{REPLAY_BASE}/render")).header("Content-Type", "application/json").body(json!({ "interfaceAll": visible }).to_string()).send().ok())
        .is_some_and(|response| response.status().is_success())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(patch_name("16.23.841.8428"), "26.23");
        assert_eq!(patch_name("14.5.1"), "14.5");
        assert_eq!(patch_key("16.23.841.8428"), "16.23");
        assert_eq!(split_name("EUW1-8066584894.rofl"), Some(("EUW1".into(), 8_066_584_894)));
        assert!(valid_name("EUW1-1.rofl"));
        assert!(!valid_name("..\\a.rofl"));
    }
}
