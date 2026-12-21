//! The current game for the app's live view. A light watcher checks the game
//! phase every 2 seconds (one local request); when a game starts it reads
//! everyone's rank once and tells the interface (`live-game`), and when it
//! ends it clears that. Live stats are read only when the interface asks
//! (`live_stats`), which it does every few seconds while the view is on
//! screen. Everything stays on this computer.

use crate::views::{fail, CommandResult};
use leagueaccounts::livegame::{self, LiveGame, LiveStats};
use leagueaccounts::{records, riot_client};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

static GAME: Mutex<Option<LiveGame>> = Mutex::new(None);
/// The id of the game that just ended: the client's session may still describe it when the next game starts.
static ENDED_ID: AtomicI64 = AtomicI64::new(0);
/// The client's list matched nobody in the running match: read it again.
static STALE: AtomicBool = AtomicBool::new(false);
/// Riot's live player list was read for this game (every player it could name has his place).
static ORDERED: AtomicBool = AtomicBool::new(false);
static ORDER_AT: Mutex<Option<Instant>> = Mutex::new(None);
/// The client's region as OP.GG names it ("euw"), read once.
static REGION: Mutex<String> = Mutex::new(String::new());

/// Live numbers with everyone joined once on the right team (the client's list matched to Riot's live list).
pub(crate) fn joined(stats: Option<LiveStats>) -> Option<LiveStats> {
    let mut stats = stats?;
    let game = current_game();
    stats.roster = livegame::roster(game.as_ref(), Some(&stats));
    if stats.roster.stale {
        STALE.store(true, Ordering::Relaxed);
    }
    Some(stats)
}

fn set_game(app: &AppHandle, game: Option<LiveGame>) {
    let playing = game.is_some();
    STALE.store(false, Ordering::Relaxed);
    ORDERED.store(false, Ordering::Relaxed);
    if game.is_none() {
        if let Some(old) = current_game() {
            ENDED_ID.store(old.game_id, Ordering::Relaxed);
        }
    }
    if let Ok(mut state) = GAME.lock() {
        *state = game.clone();
    }
    let id = game.as_ref().map(|game| game.game_id);
    let _ = app.emit("live-game", current_game());
    crate::gameoverlay::on_game(app, playing);
    if let Some(id) = id {
        look_up_records(app.clone(), id);
    }
}

/// The side (1 blue, 2 red) the player is on; 1 until a game is known.
pub(crate) fn my_side() -> i64 {
    GAME.lock().ok().and_then(|state| state.as_ref().map(|game| game.my_team)).filter(|team| matches!(team, 1 | 2)).unwrap_or(1)
}

/// Gives the players the place Riot's live list has them in (every 2 s at most, until it could be read). The list
/// is a few KB on the loopback; before the match is up it does not answer and the players stay without a place.
fn read_order() {
    if ORDERED.load(Ordering::Relaxed) {
        return;
    }
    let pending = GAME.lock().ok().is_some_and(|state| state.as_ref().is_some_and(|game| game.players.iter().any(|player| player.slot.is_none())));
    if !pending {
        return;
    }
    {
        let mut at = ORDER_AT.lock().unwrap_or_else(|poison| poison.into_inner());
        if at.is_some_and(|last| last.elapsed() < Duration::from_secs(2)) {
            return;
        }
        *at = Some(Instant::now());
    }
    let live = livegame::live_order();
    if live.is_empty() {
        return;
    }
    if let Ok(mut state) = GAME.lock() {
        if let Some(game) = state.as_mut() {
            if livegame::attach_order(game, &live) > 0 {
                ORDERED.store(true, Ordering::Relaxed);
            }
        }
    }
}

/// OP.GG's name for the client's region, once the client has told it ("" until then).
fn region() -> String {
    let mut cached = REGION.lock().unwrap_or_else(|poison| poison.into_inner());
    if cached.is_empty() {
        let found = riot_client::league_client().and_then(|client| client.get_json("/riotclient/region-locale")).and_then(|value| value["region"].as_str().map(records::opgg_region));
        if let Some(region) = found {
            *cached = region;
        }
    }
    cached.clone()
}

fn look_up_on() -> bool {
    crate::gameoverlay::prefs().look_up && crate::champselect::enabled()
}

/// The game being played, with everyone's rank, mastery and damage profile, the place Riot's list gives each
/// player and the season records found so far.
pub(crate) fn current_game() -> Option<LiveGame> {
    read_order();
    let mut game = GAME.lock().ok().and_then(|state| state.clone())?;
    if look_up_on() {
        records::apply(&mut game, &region());
    }
    Some(game)
}

/// Asks for the other players' season records (two at a time, a few KB each) while the game lasts, and sends the
/// game again after each answer so the numbers fill in. Nothing when the switch is off or the region is unknown.
fn look_up_records(app: AppHandle, id: i64) {
    if !look_up_on() {
        return;
    }
    thread::spawn(move || {
        // After the overlay is on screen, not before.
        thread::sleep(Duration::from_millis(1500));
        let region = region();
        let Some(game) = GAME.lock().ok().and_then(|state| state.clone()) else { return };
        let stop = move || !look_up_on() || !GAME.lock().ok().is_some_and(|state| state.as_ref().is_some_and(|game| game.game_id == id));
        let changed = || {
            let _ = app.emit("live-game", current_game());
        };
        records::look_up(&game, &region, &stop, &changed);
    });
}

fn has_game() -> bool {
    GAME.lock().is_ok_and(|state| state.is_some())
}

pub fn spawn(app: AppHandle) {
    thread::spawn(move || {
        let mut in_game = false;
        let mut fetched = Instant::now().checked_sub(Duration::from_secs(60)).unwrap_or_else(Instant::now);
        loop {
            if !crate::champselect::enabled() {
                // Turned off in Settings: no polling at all.
                if in_game || has_game() {
                    in_game = false;
                    set_game(&app, None);
                }
                thread::sleep(Duration::from_secs(3));
                continue;
            }
            let client = riot_client::league_client();
            let phase = client
                .as_ref()
                .and_then(|client| client.get_json("/lol-gameflow/v1/gameflow-phase"))
                .and_then(|phase| phase.as_str().map(str::to_owned))
                .unwrap_or_default();
            let now_in_game = matches!(phase.as_str(), "GameStart" | "InProgress" | "Reconnect");
            if now_in_game && !in_game {
                fetched = Instant::now().checked_sub(Duration::from_secs(60)).unwrap_or_else(Instant::now);
                // Other apps' item sets must not hide this app's (Blitz may write late).
                crate::champselect::clean_item_sets();
            }
            if !now_in_game && in_game {
                set_game(&app, None);
            }
            in_game = now_in_game;
            // The list read at the start matched nobody in the running match (an old game's): drop it quietly and read again.
            if in_game && STALE.swap(false, Ordering::Relaxed) {
                if let Ok(mut state) = GAME.lock() {
                    *state = None;
                }
                fetched = Instant::now().checked_sub(Duration::from_secs(60)).unwrap_or_else(Instant::now);
            }
            // Everyone's rank, once per game (retried every 10 s until the client has them).
            if in_game && !has_game() && fetched.elapsed() >= Duration::from_secs(10) {
                fetched = Instant::now();
                // A session that still describes the game that just ended is not this game.
                let fresh = |game: &LiveGame| game.game_id == 0 || game.game_id != ENDED_ID.load(Ordering::Relaxed);
                if let Some(game) = client.as_ref().and_then(livegame::live_game).filter(fresh) {
                    set_game(&app, Some(game));
                }
            }
            thread::sleep(Duration::from_secs(if client.is_some() { 2 } else { 6 }));
        }
    });
}

#[tauri::command]
pub async fn live_game_state() -> CommandResult<Option<LiveGame>> {
    tauri::async_runtime::spawn_blocking(current_game).await.map_err(|_| fail("operation_failed"))
}

/// The running client's champion list (ids and names), for names and pictures of champions newer than this build.
#[tauri::command]
pub async fn champion_summary() -> CommandResult<Vec<leagueaccounts::champions::Champion>> {
    tauri::async_runtime::spawn_blocking(|| leagueaccounts::champions::list(false)).await.map_err(|_| fail("operation_failed"))
}

/// Live numbers for everyone (local requests only); `None` before the match starts.
#[tauri::command]
pub async fn live_stats() -> CommandResult<Option<LiveStats>> {
    if !crate::champselect::enabled() {
        return Ok(None);
    }
    let stats = tauri::async_runtime::spawn_blocking(livegame::live_stats).await.map_err(|_| fail("operation_failed"))?;
    Ok(joined(stats))
}
