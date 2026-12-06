//! League replays page: every `.rofl` the client saved, kept in the app's own
//! folder (`<recordings folder>\Replays`) so they stay after the client
//! forgets them, started in the game through the client, and driven through
//! the replay's local API. The keeper watches the client lightly (every 15 s,
//! nothing while it is off) and asks the client to download each finished
//! game's replay, the same call as the replay button in match history.

use crate::views::{fail, fail_with, CommandResult};
use leagueaccounts::replays::{self, Playback, Replay, WatchError};
use leagueaccounts::riot_client;
use leagueaccounts::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use leagueaccounts::recorder::{gameinfo, library::{self, Entry}};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> CommandResult<T> + Send + 'static) -> CommandResult<T> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|_| fail("operation_failed"))?
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Prefs {
    /// Download each game's replay after it ends and keep a copy.
    pub keep: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { keep: true }
    }
}

fn prefs_path() -> Option<PathBuf> {
    app_data_dir().ok().map(|directory| directory.join("replays.json"))
}

static PREFS: Mutex<Option<Prefs>> = Mutex::new(None);

fn prefs() -> Prefs {
    let mut cached = PREFS.lock().unwrap_or_else(|error| error.into_inner());
    *cached.get_or_insert_with(|| prefs_path().and_then(|path| std::fs::read(path).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default())
}

fn kept_folder() -> PathBuf {
    crate::recorder::recordings_root().join("Replays")
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaysView {
    pub replays: Vec<Replay>,
    pub kept_folder: String,
    pub client_folder: String,
    pub keep: bool,
    /// Watch replays in League (Settings › Recorder).
    pub watch: bool,
    /// The installed game's patch (`16.23`), empty when the client is closed.
    pub game_patch: String,
    pub client_running: bool,
    /// Replay file name → the game recording it belongs to (path inside the recordings folder).
    pub recordings: HashMap<String, String>,
}

/// Game id read from each recording's `.game.json`, cached by that file's time.
type GameIds = HashMap<PathBuf, (SystemTime, Option<i64>)>;
static GAME_IDS: Mutex<Option<GameIds>> = Mutex::new(None);

pub fn game_id_of(video: &Path) -> Option<i64> {
    let file = gameinfo::path(video);
    let modified = std::fs::metadata(&file).and_then(|meta| meta.modified()).ok()?;
    let mut cache = GAME_IDS.lock().unwrap_or_else(|error| error.into_inner());
    let cache = cache.get_or_insert_with(HashMap::new);
    if let Some((time, id)) = cache.get(&file) {
        if *time == modified {
            return *id;
        }
    }
    let id = gameinfo::load(video).and_then(|details| details.pointer("/game/gameId").and_then(serde_json::Value::as_i64)).filter(|id| *id > 0);
    cache.insert(file, (modified, id));
    id
}

/// Riot ID name without the tag, compared without case or spaces.
fn name_key(name: &str) -> String {
    name.split('#').next().unwrap_or_default().to_lowercase().split_whitespace().collect()
}

/// Each game recording's replay: same game id (from the game stats), else the
/// replay written while the recording ran (or up to 15 min after) with the
/// recorded player in it. Returns (recording path, replay name) pairs.
pub fn links(root: &Path, entries: &[Entry], replays: &[Replay]) -> Vec<(String, String)> {
    let by_id: HashMap<i64, &Replay> = replays.iter().map(|replay| (replay.game_id, replay)).collect();
    let mut used: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut found = Vec::new();
    let games: Vec<&Entry> = entries.iter().filter(|entry| entry.kind == "game").collect();
    // Game ids first, so a time match never takes a replay that has its own recording.
    let mut rest = Vec::new();
    for entry in games {
        let id = library::resolve(root, &entry.path).and_then(|video| game_id_of(&video));
        match id.and_then(|id| by_id.get(&id)) {
            Some(replay) if used.insert(replay.name.as_str()) => found.push((entry.path.clone(), replay.name.clone())),
            _ => rest.push(entry),
        }
    }
    for entry in rest {
        let Some(meta) = entry.meta.as_ref() else { continue };
        let player = name_key(&meta.riot_id);
        if player.is_empty() || meta.started_at == 0 {
            continue;
        }
        let start = meta.started_at as i64;
        let end = start + (meta.duration.max(0.0) * 1000.0) as i64 + 15 * 60 * 1000;
        let hit = replays.iter().find(|replay| {
            !used.contains(replay.name.as_str())
                && (start..=end).contains(&replay.modified_ms)
                && replay.players.iter().any(|one| name_key(&one.name) == player)
        });
        if let Some(replay) = hit {
            used.insert(replay.name.as_str());
            found.push((entry.path.clone(), replay.name.clone()));
        }
    }
    found
}

/// Every replay the app or the client has (for linking).
pub fn all_replays() -> Vec<Replay> {
    let client = riot_client::league_client();
    let client_dir = replays::client_folder(client.as_ref());
    replays::list(&kept_folder(), client_dir.as_deref())
}

/// Removes a replay from the app's folder and the client's.
pub fn remove(name: &str) -> bool {
    let client = riot_client::league_client();
    let client_dir = replays::client_folder(client.as_ref());
    replays::delete(&kept_folder(), client_dir.as_deref(), name)
}

#[tauri::command]
pub async fn replays_list() -> CommandResult<ReplaysView> {
    blocking(|| {
        let client = riot_client::league_client();
        let client_dir = replays::client_folder(client.as_ref());
        let kept = kept_folder();
        let game_patch = client.as_ref().and_then(replays::game_version).map(|version| replays::patch_key(&version)).unwrap_or_default();
        let list = replays::list(&kept, client_dir.as_deref());
        let root = crate::recorder::recordings_root();
        let recordings = links(&root, &library::list(&root), &list).into_iter().map(|(path, name)| (name, path)).collect();
        Ok(ReplaysView {
            recordings,
            replays: list,
            kept_folder: kept.to_string_lossy().into_owned(),
            client_folder: client_dir.map(|path| path.to_string_lossy().into_owned()).unwrap_or_default(),
            keep: prefs().keep,
            watch: crate::recorder::replay_watch(),
            game_patch,
            client_running: client.is_some(),
        })
    })
    .await
}

/// Settings › Recorder "Keep replays".
#[tauri::command]
pub fn replay_keep() -> bool {
    prefs().keep
}

#[tauri::command]
pub fn replay_set_keep(app: AppHandle, keep: bool) -> CommandResult<()> {
    let prefs = Prefs { keep };
    let path = prefs_path().ok_or_else(|| fail("save_failed"))?;
    let bytes = serde_json::to_vec_pretty(&prefs).map_err(|_| fail("save_failed"))?;
    std::fs::write(path, bytes).map_err(|_| fail("save_failed"))?;
    *PREFS.lock().unwrap_or_else(|error| error.into_inner()) = Some(prefs);
    if keep {
        thread::spawn(move || {
            if sweep() > 0 {
                let _ = app.emit("replays-changed", ());
            }
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn replay_watch(name: String) -> CommandResult<()> {
    blocking(move || {
        if !replays::valid_name(&name) {
            return Err(fail("replay_failed"));
        }
        if !crate::recorder::replay_watch() {
            return Err(fail("replay_watch_off"));
        }
        let client = riot_client::league_client().ok_or_else(|| fail("replay_client_needed"))?;
        let client_dir = replays::client_folder(Some(&client)).ok_or_else(|| fail("replay_failed"))?;
        replays::watch(&client, &kept_folder(), &client_dir, &name).map_err(|error| match error {
            WatchError::InGame => fail("replay_in_game"),
            WatchError::OldPatch => fail("replay_old_patch"),
            WatchError::Failed => fail("replay_failed"),
            WatchError::Refused(detail) => fail_with("replay_failed", detail),
        })
    })
    .await
}

#[tauri::command]
pub async fn replay_delete(name: String) -> CommandResult<bool> {
    blocking(move || {
        let client = riot_client::league_client();
        let client_dir = replays::client_folder(client.as_ref());
        Ok(replays::delete(&kept_folder(), client_dir.as_deref(), &name))
    })
    .await
}

/// Opens the app's replays folder in Explorer, with `name` selected when given.
#[tauri::command]
pub async fn replay_open_folder(name: Option<String>) -> CommandResult<()> {
    blocking(move || {
        use std::os::windows::process::CommandExt;
        let folder = kept_folder();
        std::fs::create_dir_all(&folder).map_err(|_| fail("operation_failed"))?;
        let mut command = std::process::Command::new("explorer.exe");
        match name.filter(|name| replays::valid_name(name)).map(|name| folder.join(name)).filter(|path| path.is_file()) {
            Some(path) => command.raw_arg(format!("/select,\"{}\"", path.display())),
            None => command.arg(&folder),
        };
        command.spawn().map(|_| ()).map_err(|_| fail("operation_failed"))
    })
    .await
}

#[tauri::command]
pub async fn replay_playback() -> CommandResult<Option<Playback>> {
    blocking(|| Ok(replays::playback())).await
}

#[tauri::command]
pub async fn replay_control(time: Option<f64>, paused: Option<bool>, speed: Option<f64>) -> CommandResult<Option<Playback>> {
    blocking(move || Ok(replays::control(time, paused, speed))).await
}

#[tauri::command]
pub async fn replay_interface(visible: bool) -> CommandResult<bool> {
    blocking(move || Ok(replays::interface(visible))).await
}

/// Copies the client's replays the app does not have yet.
fn sweep() -> usize {
    let client = riot_client::league_client();
    match replays::client_folder(client.as_ref()) {
        Some(client_dir) => replays::keep_all(&kept_folder(), &client_dir),
        None => 0,
    }
}

/// A finished game whose replay is wanted.
struct Pending {
    game_id: i64,
    since: Instant,
    asked: Option<Instant>,
}

const PENDING_FOR: Duration = Duration::from_secs(40 * 60);
const ASK_AGAIN: Duration = Duration::from_secs(120);
const SWEEP_EVERY: Duration = Duration::from_secs(10 * 60);

pub fn spawn(app: AppHandle) {
    thread::spawn(move || {
        // Let the app start first.
        thread::sleep(Duration::from_secs(20));
        let mut playing: Option<i64> = None;
        let mut pending: Vec<Pending> = Vec::new();
        let mut last_sweep: Option<Instant> = None;
        loop {
            if !prefs().keep {
                playing = None;
                pending.clear();
                thread::sleep(Duration::from_secs(15));
                continue;
            }
            let Some(client) = riot_client::league_client() else {
                thread::sleep(Duration::from_secs(15));
                continue;
            };
            let phase = client.get_json("/lol-gameflow/v1/gameflow-phase").and_then(|value| value.as_str().map(str::to_owned)).unwrap_or_default();
            let in_game = matches!(phase.as_str(), "InProgress" | "Reconnect" | "GameStart");
            if in_game {
                // Watching a replay is its own phase (`WatchInProgress`), so this is a real game.
                let session = client.get_json("/lol-gameflow/v1/session");
                if let Some(id) = session.as_ref().and_then(|session| session["gameData"]["gameId"].as_i64()).filter(|id| *id > 0) {
                    playing = Some(id);
                }
            } else {
                if let Some(id) = playing.take() {
                    if !pending.iter().any(|item| item.game_id == id) {
                        pending.push(Pending { game_id: id, since: Instant::now(), asked: None });
                    }
                }
                let mut changed = false;
                pending.retain_mut(|item| {
                    if item.since.elapsed() > PENDING_FOR {
                        return false;
                    }
                    match replays::state(&client, item.game_id).as_str() {
                        "download" | "retryDownload" | "lost" => {
                            if item.asked.is_none_or(|asked| asked.elapsed() > ASK_AGAIN) {
                                item.asked = Some(Instant::now());
                                let _ = replays::download(&client, item.game_id);
                            }
                            true
                        }
                        "watch" => {
                            changed |= sweep() > 0;
                            false
                        }
                        "incompatible" | "unsupported" | "missingOrExpired" | "error" => false,
                        _ => true,
                    }
                });
                if last_sweep.is_none_or(|time| time.elapsed() > SWEEP_EVERY) {
                    last_sweep = Some(Instant::now());
                    changed |= sweep() > 0;
                }
                if changed {
                    let _ = app.emit("replays-changed", ());
                }
            }
            thread::sleep(Duration::from_secs(15));
        }
    });
}
