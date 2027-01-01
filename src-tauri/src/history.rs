//! The account's whole game history: the full history load from OP.GG
//! (started from the account page, page after page until OP.GG has nothing
//! older), the capture of each game that ends on this PC (from the League
//! client's local API), and the figures over the archive for the page.

use crate::refresh::{now_ms, Shared};
use crate::views::{fail, CommandResult, Key};
use crate::{blocking, find_account, view_key, AppState};
use leagueaccounts::logging::{self, Event, Reason};
use leagueaccounts::models::{Account, AccountKey};
use leagueaccounts::profiles::{self, insights, MatchRecord};
use leagueaccounts::rank_fetcher::{cursor_at, OpggSession, RankFetcher, PAGE_SIZE};
use leagueaccounts::riot_client;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// Pages read in one run (20 games each); a longer history continues on the
/// next press from where this run stopped.
const PAGES_PER_RUN: u32 = 500;
/// Pause between two pages, to stay gentle with OP.GG and the connection.
const PAGE_PAUSE: Duration = Duration::from_millis(1500);
/// Tries per page before the run stops with an error (it can be resumed).
const PAGE_TRIES: u32 = 3;

/// Progress of the full history load, sent to the page as `full-history`.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackfillView {
    pub account_id: String,
    pub region: String,
    pub running: bool,
    /// Waiting for a game on this PC to end.
    pub waiting: bool,
    /// Pages and games read in this run, and how many were new.
    pub pages: u32,
    pub fetched: u32,
    pub added: u32,
    /// The oldest game reached so far (unix ms).
    pub oldest: u64,
    /// OP.GG has no older game.
    pub reached_end: bool,
    /// Why the last run stopped early (error code), empty when fine.
    pub error: String,
    /// Unix ms of the last page read in any run; 0 = never loaded.
    pub loaded_at: u64,
    /// Games stored and bytes they take on disk.
    pub stored: u32,
    pub bytes: u64,
}

struct Job {
    cancel: AtomicBool,
    view: Mutex<BackfillView>,
}

static JOBS: LazyLock<Mutex<HashMap<String, Arc<Job>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn job_id(key: &AccountKey) -> String {
    format!("{}:{}", key.region, key.account_id.to_lowercase())
}

fn running(key: &AccountKey) -> Option<Arc<Job>> {
    JOBS.lock().ok()?.get(&job_id(key)).cloned()
}

/// The state shown when no run is going: what the last runs left.
fn idle_view(key: &AccountKey, stored: usize) -> BackfillView {
    let sync = profiles::opgg_sync(key);
    BackfillView {
        account_id: key.account_id.clone(),
        region: key.region.clone(),
        oldest: sync.oldest,
        reached_end: sync.reached_end,
        error: sync.error,
        loaded_at: sync.loaded_at,
        stored: stored as u32,
        bytes: profiles::archive_size(key),
        ..BackfillView::default()
    }
}

fn view_of(key: &AccountKey, stored: usize) -> BackfillView {
    match running(key).and_then(|job| job.view.lock().ok().map(|view| view.clone())) {
        Some(view) => view,
        None => idle_view(key, stored),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InsightsView {
    insights: insights::Insights,
    backfill: BackfillView,
}

/// Figures over the stored games for one period (`recent`, `all` or a year);
/// `offset` = the page's minutes ahead of UTC.
#[tauri::command]
pub async fn archive_insights(state: AppState<'_>, key: Key, period: String, offset: i64) -> CommandResult<InsightsView> {
    let account = find_account(&state, key)?;
    blocking(move || {
        let key = account.key();
        let games = profiles::archive(&key);
        let figures = insights::compute(&games, insights::Period::parse(&period), offset.clamp(-14 * 60, 14 * 60), now_ms());
        Ok(InsightsView { backfill: view_of(&key, games.len()), insights: figures })
    })
    .await
}

/// Start reading the account's whole match list from OP.GG (nothing happens
/// when a run for it is already going).
#[tauri::command]
pub async fn full_history_start(app: AppHandle, state: AppState<'_>, key: Key) -> CommandResult<BackfillView> {
    let account = find_account(&state, key)?;
    if account.name.trim().is_empty() {
        return Err(fail("riot_id_missing"));
    }
    let key = account.key();
    if let Some(job) = running(&key) {
        return Ok(job.view.lock().map(|view| view.clone()).unwrap_or_default());
    }
    let stored = profiles::archive(&key).len();
    let mut view = idle_view(&key, stored);
    view.running = true;
    view.error.clear();
    let job = Arc::new(Job { cancel: AtomicBool::new(false), view: Mutex::new(view.clone()) });
    if let Ok(mut jobs) = JOBS.lock() {
        jobs.insert(job_id(&key), Arc::clone(&job));
    }
    thread::spawn(move || {
        run(&app, &account, &job);
        if let Ok(mut jobs) = JOBS.lock() {
            jobs.remove(&job_id(&account.key()));
        }
    });
    Ok(view)
}

/// Stop the account's run after the page being read (it can be resumed).
#[tauri::command]
pub async fn full_history_stop(state: AppState<'_>, key: Key) -> CommandResult<bool> {
    let account = find_account(&state, key)?;
    Ok(running(&account.key()).map(|job| job.cancel.store(true, Ordering::SeqCst)).is_some())
}

/// Sleep in small steps; false when the run was stopped meanwhile.
fn pause(job: &Job, length: Duration) -> bool {
    let until = Instant::now() + length;
    while Instant::now() < until {
        if job.cancel.load(Ordering::SeqCst) {
            return false;
        }
        thread::sleep(Duration::from_millis(250));
    }
    !job.cancel.load(Ordering::SeqCst)
}

fn publish(app: &AppHandle, job: &Job, change: impl FnOnce(&mut BackfillView)) {
    let view = match job.view.lock() {
        Ok(mut view) => {
            change(&mut view);
            view.clone()
        }
        Err(_) => return,
    };
    let _ = app.emit("full-history", view);
}

/// Where to continue: the stored cursor, else just below the oldest game the
/// archive has from OP.GG's match list (its own time, written as OP.GG does),
/// else the newest games. The second value says the start was worked out.
fn starting_point(key: &AccountKey, sync: &profiles::OpggSync) -> (String, bool) {
    if !sync.cursor.is_empty() && !sync.reached_end {
        return (sync.cursor.clone(), false);
    }
    let oldest = profiles::archive(key)
        .iter()
        .filter(|game| game.source == "opgg" && game.duration_seconds > 0)
        .map(|game| game.created)
        .min();
    match oldest {
        Some(at) => (cursor_at(at), true),
        None => (String::new(), false),
    }
}

fn run(app: &AppHandle, account: &Account, job: &Job) {
    let key = account.key();
    let fetcher = RankFetcher::default();
    let (mut cursor, mut guessed) = starting_point(&key, &profiles::opgg_sync(&key));
    let mut session: Option<OpggSession> = None;
    let mut error = String::new();
    let mut reached_end = false;
    let mut pages = 0u32;
    let mut first = true;
    publish(app, job, |_| {});
    'pages: while pages < PAGES_PER_RUN {
        if job.cancel.load(Ordering::SeqCst) {
            break;
        }
        // A game on this PC comes first: wait until it is over.
        let mut waited = false;
        while riot_client::status().in_game {
            if !waited {
                waited = true;
                publish(app, job, |view| view.waiting = true);
            }
            if !pause(job, Duration::from_secs(20)) {
                break 'pages;
            }
        }
        if waited {
            publish(app, job, |view| view.waiting = false);
        }
        let mut tries = 0;
        let page = loop {
            tries += 1;
            let attempt = match &session {
                Some(open) => fetcher.games_page(open, &cursor),
                None => fetcher.opgg_session(&account.region, &account.name).and_then(|open| {
                    let page = fetcher.games_page(&open, &cursor);
                    session = Some(open);
                    page
                }),
            };
            match attempt {
                Ok(page) => break Some(page),
                Err(reason) => {
                    logging::record(Event::ProfileSyncFailed, reason);
                    // OP.GG's action ids change with each of its releases: open the page again.
                    session = None;
                    if tries >= PAGE_TRIES || !pause(job, Duration::from_secs(5 * 3u64.pow(tries))) {
                        if tries >= PAGE_TRIES {
                            error = "opgg_history_failed".into();
                        }
                        break None;
                    }
                }
            }
        };
        let Some(page) = page else { break };
        if page.listed == 0 {
            if guessed && first {
                // The worked-out start found nothing: begin from the newest games instead.
                guessed = false;
                cursor.clear();
                continue;
            }
            reached_end = true;
            break;
        }
        first = false;
        pages += 1;
        let oldest_here = page.records.iter().map(|game| game.created).min().unwrap_or(0);
        let fetched = page.records.len() as u32;
        let added = profiles::merge_games(&key, page.records) as u32;
        let next = page.next.clone();
        // Read again: the light sync may have saved its own fields meanwhile.
        let mut sync = profiles::opgg_sync(&key);
        sync.pages += 1;
        sync.loaded_at = now_ms();
        if oldest_here > 0 && (sync.oldest == 0 || oldest_here < sync.oldest) {
            sync.oldest = oldest_here;
        }
        if let Some(next) = &next {
            sync.cursor = next.clone();
        }
        sync.error.clear();
        profiles::store_opgg_sync(&key, &sync);
        publish(app, job, |view| {
            view.pages += 1;
            view.fetched += fetched;
            view.added += added;
            view.oldest = sync.oldest;
            view.loaded_at = sync.loaded_at;
            view.stored += added;
        });
        // The page reloads its figures now and then, not after every page.
        if pages.is_multiple_of(10) {
            let _ = app.emit("profile-update", view_key(&key));
        }
        match next {
            Some(next) if page.listed >= PAGE_SIZE => cursor = next,
            _ => {
                reached_end = true;
                break;
            }
        }
        if !pause(job, PAGE_PAUSE) {
            break;
        }
    }
    let mut sync = profiles::opgg_sync(&key);
    sync.reached_end = reached_end;
    sync.error = error.clone();
    if reached_end {
        // A later press checks again from the oldest game.
        sync.cursor.clear();
    }
    profiles::store_opgg_sync(&key, &sync);
    let stored = profiles::archive(&key).len() as u32;
    let bytes = profiles::archive_size(&key);
    publish(app, job, |view| {
        view.running = false;
        view.waiting = false;
        view.reached_end = reached_end;
        view.error = error;
        view.stored = stored;
        view.bytes = bytes;
    });
    let _ = app.emit("profile-update", view_key(&key));
}

// ------------------------------------------------------------ game end capture

/// A game that ended on this PC, waiting for the client to list its details.
struct Ended {
    game_id: i64,
    since: Instant,
    last_try: Option<Instant>,
}

const CAPTURE_FOR: Duration = Duration::from_secs(30 * 60);
const CAPTURE_RETRY: Duration = Duration::from_secs(60);

/// The saved account whose Riot ID is `name`.
fn account_named(app: &AppHandle, name: &str) -> Option<AccountKey> {
    let wanted = profiles::riot_id_key(name);
    if wanted.is_empty() {
        return None;
    }
    let state = app.try_state::<Arc<Shared>>()?;
    let manager = state.manager.lock().ok()?;
    manager.accounts.iter().find(|account| profiles::riot_id_key(&account.name) == wanted).map(Account::key)
}

/// Read one finished game from the client and add it to the right account.
/// True when done (stored, or not this app's to store).
fn capture(app: &AppHandle, client: &riot_client::LeagueApi, game_id: i64) -> bool {
    let Some(summoner) = client.get_json("/lol-summoner/v1/current-summoner") else { return false };
    let puuid = summoner["puuid"].as_str().unwrap_or_default().to_owned();
    let name = format!("{}#{}", summoner["gameName"].as_str().unwrap_or_default(), summoner["tagLine"].as_str().unwrap_or_default());
    let Some(key) = account_named(app, &name) else { return true };
    let Some(game) = client.get_json(&format!("/lol-match-history/v1/games/{game_id}")) else { return false };
    if game["participants"].as_array().is_none_or(|list| list.len() < 2) {
        return false;
    }
    let Some(mut record) = profiles::parse_client_game(&game, &puuid) else { return false };
    if let Some(champion) = profiles::load(&key).and_then(|profile| profile.champions.into_iter().find(|champion| champion.id == record.champion_id)) {
        record.champion = champion.name;
    }
    store_captured(app, &key, record);
    true
}

fn store_captured(app: &AppHandle, key: &AccountKey, record: MatchRecord) {
    profiles::merge_games(key, vec![record]);
    let _ = app.emit("profile-update", view_key(key));
    crate::notify::loss_check(app);
}

/// Watch for games ending on this PC and keep each one in its account's
/// archive, with all ten players. Only the client's local API is read; when
/// League is not running this only looks for its process twice a minute.
pub fn spawn(app: AppHandle) {
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(25));
        let mut playing: Option<i64> = None;
        let mut ended: Vec<Ended> = Vec::new();
        loop {
            let Some(client) = riot_client::league_client() else {
                thread::sleep(Duration::from_secs(30));
                continue;
            };
            let phase = client.get_json("/lol-gameflow/v1/gameflow-phase").and_then(|value| value.as_str().map(str::to_owned)).unwrap_or_default();
            if matches!(phase.as_str(), "InProgress" | "Reconnect" | "GameStart") {
                // Watching a replay is its own phase (`WatchInProgress`): this is a real game.
                let session = client.get_json("/lol-gameflow/v1/session");
                if let Some(id) = session.as_ref().and_then(|session| session["gameData"]["gameId"].as_i64()).filter(|id| *id > 0) {
                    playing = Some(id);
                }
            } else {
                if let Some(id) = playing.take() {
                    if !ended.iter().any(|entry| entry.game_id == id) {
                        ended.push(Ended { game_id: id, since: Instant::now(), last_try: None });
                    }
                }
                ended.retain_mut(|entry| {
                    if entry.since.elapsed() > CAPTURE_FOR {
                        logging::record(Event::ProfileSyncFailed, Reason::Other);
                        return false;
                    }
                    if entry.last_try.is_some_and(|at| at.elapsed() < CAPTURE_RETRY) {
                        return true;
                    }
                    entry.last_try = Some(Instant::now());
                    !capture(&app, &client, entry.game_id)
                });
            }
            thread::sleep(Duration::from_secs(20));
        }
    });
}
