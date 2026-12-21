//! Game overlay (Settings › Experimental, off by default): both teams of the
//! game being played (rank and season record, mastery, KDA, CS, items, each
//! team's damage mix and totals) in windows of our own, kept above other
//! programs, the way the music overlay is. Nothing is drawn inside the game
//! and no game process is touched: they are ordinary top-most windows, so they
//! show over Windowed and Borderless games, not over exclusive full screen.
//!
//! Two stages, each with its own look: the LOADING SCREEN (one big panel with
//! everyone, shown by itself while the match loads, gone when it starts) and
//! the GAME (shown or hidden with a key). Settings are profiles per match type
//! (`gameoverlay_model`): the default and optional ones for Ranked, Normal, ARAM
//! and Other. In game the overlay is one panel or split into two (your team and
//! the enemies), each its own window so each is placed on its own; windows
//! hold nothing but what they show, and the mouse goes through them until the
//! "move" key unlocks them.
//!
//! Windows exist only during a game (or while being placed from Settings), and
//! the live numbers are read only while a panel is on screen: the Live Client
//! Data API on 127.0.0.1:2999, a few small local requests every few seconds.
//! Ranks, mastery and the damage profile come once per game from the League
//! client (`live.rs`).

use leagueaccounts::gameoverlay_model::{self as model, Prefs, Stage};
use leagueaccounts::livegame::{self, LiveGame, LiveStats};
use leagueaccounts::recorder::hotkey;
use leagueaccounts::utils::app_data_dir;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewWindow};

/// The window of the combined panel (the others add `-allies` and `-enemies`).
pub const LABEL: &str = "game-overlay";

/// Numbers of this overlay's keys in the global key watcher (0 = bookmark, 1-7 = music overlay).
const KEY_SHOW: u32 = 8;
const KEY_INTERACT: u32 = 9;

fn label(panel: &str) -> String {
    match panel {
        "allies" => format!("{LABEL}-allies"),
        "enemies" => format!("{LABEL}-enemies"),
        _ => LABEL.to_owned(),
    }
}

fn panel_of(window_label: &str) -> &'static str {
    match window_label {
        l if l == format!("{LABEL}-allies") => "allies",
        l if l == format!("{LABEL}-enemies") => "enemies",
        _ => "all",
    }
}

static PREFS: Mutex<Option<Prefs>> = Mutex::new(None);

fn prefs_file() -> Option<std::path::PathBuf> {
    app_data_dir().ok().map(|directory| directory.join("gameoverlay.json"))
}

/// Keys another feature already has (the music overlay's and the bookmark's).
fn taken_keys() -> Vec<String> {
    let music = leagueaccounts::music::prefs().overlay;
    [
        music.key_interact,
        music.key_show,
        music.key_toggle,
        music.key_next,
        music.key_previous,
        music.key_volume_up,
        music.key_volume_down,
        crate::recorder::bookmark_key(),
    ]
    .into_iter()
    .filter(|key| !key.is_empty())
    .collect()
}

pub fn prefs() -> Prefs {
    let mut cached = PREFS.lock().unwrap_or_else(|poison| poison.into_inner());
    if let Some(prefs) = cached.as_ref() {
        return prefs.clone();
    }
    let mut prefs = prefs_file().and_then(|path| std::fs::read(path).ok()).map(|bytes| Prefs::from_json(&bytes)).unwrap_or_default();
    prefs.tidy(&taken_keys());
    *cached = Some(prefs.clone());
    prefs
}

fn store(mut prefs: Prefs) -> Result<Prefs, &'static str> {
    prefs.tidy(&taken_keys());
    let path = prefs_file().ok_or("file_write")?;
    let body = serde_json::to_vec_pretty(&prefs).map_err(|_| "file_write")?;
    std::fs::write(path, body).map_err(|_| "file_write")?;
    *PREFS.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(prefs.clone());
    Ok(prefs)
}

/// A game is being played (its players are known).
static IN_GAME: AtomicBool = AtomicBool::new(false);
/// The match has begun (past the loading screen).
static STARTED: AtomicBool = AtomicBool::new(false);
/// In game: shown with its key (toggle), or while the key is held.
static SHOWN: AtomicBool = AtomicBool::new(false);
static UNLOCKED: AtomicBool = AtomicBool::new(false);
static HOLDING: AtomicBool = AtomicBool::new(false);
static CREATING: [AtomicBool; 3] = [AtomicBool::new(false), AtomicBool::new(false), AtomicBool::new(false)];
static DRAG: Mutex<Option<(i32, i32)>> = Mutex::new(None);
static DRAGGING: AtomicBool = AtomicBool::new(false);
/// The profile of the game being played (its match type).
static ACTIVE: Mutex<String> = Mutex::new(String::new());
/// What is being placed from Settings outside a game: profile name and whether it is the loading stage.
static PREVIEW: Mutex<Option<(String, bool)>> = Mutex::new(None);

fn creating(panel: &str) -> &'static AtomicBool {
    &CREATING[match panel {
        "allies" => 1,
        "enemies" => 2,
        _ => 0,
    }]
}

/// What is on (or being placed): which profile, which stage, the stage's settings and its panels.
struct Plan {
    profile: String,
    loading: bool,
    /// The side the player is on (1 blue, 2 red), 1 until the game's players are known.
    side: i64,
    stage: Stage,
    panels: Vec<&'static str>,
}

fn plan(prefs: &Prefs) -> Option<Plan> {
    let (profile, loading) = if IN_GAME.load(Ordering::Relaxed) {
        (ACTIVE.lock().unwrap_or_else(|poison| poison.into_inner()).clone(), !STARTED.load(Ordering::Relaxed))
    } else if UNLOCKED.load(Ordering::Relaxed) {
        PREVIEW.lock().unwrap_or_else(|poison| poison.into_inner()).clone()?
    } else {
        return None;
    };
    let profile = if profile.is_empty() { "default".to_owned() } else { profile };
    let mut stage = prefs.profile(&profile).stage(loading).clone();
    let side = crate::live::my_side();
    stage.card = stage.card.seen_from(side);
    // While being placed the stage is shown even when it is switched off, so it can be set up.
    if !stage.enabled && !UNLOCKED.load(Ordering::Relaxed) {
        return None;
    }
    let panels = stage.panels();
    Some(Plan { profile, loading, side, stage, panels })
}

fn on() -> bool {
    prefs().enabled && crate::champselect::enabled()
}

/// A panel may exist (hidden or not).
fn usable() -> Option<Plan> {
    let prefs = prefs();
    if !(prefs.enabled && crate::champselect::enabled()) {
        return None;
    }
    plan(&prefs)
}

fn shown_now(plan: &Plan) -> bool {
    UNLOCKED.load(Ordering::Relaxed) || (IN_GAME.load(Ordering::Relaxed) && (plan.loading || SHOWN.load(Ordering::Relaxed)))
}

fn visible() -> bool {
    usable().is_some_and(|plan| shown_now(&plan))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    enabled: bool,
    /// Loading screen (true) or game (false).
    loading: bool,
    profile: String,
    /// The settings in use right now (the stage of the profile of this match type).
    config: Stage,
    panels: Vec<&'static str>,
    unlocked: bool,
    /// In a game (false while a panel is placed from Settings with sample players).
    in_game: bool,
    /// On screen; false while it fades out before the window is hidden.
    shown: bool,
    /// The game's area in physical pixels (width, height): the per card layout needs the cards' real size.
    area: (i32, i32),
}

fn state(app: &AppHandle) -> State {
    let prefs = prefs();
    let (_, _, area_w, area_h) = area(app);
    match usable() {
        Some(plan) => State {
            enabled: prefs.enabled,
            loading: plan.loading,
            profile: plan.profile.clone(),
            panels: plan.panels.clone(),
            unlocked: UNLOCKED.load(Ordering::Relaxed),
            in_game: IN_GAME.load(Ordering::Relaxed),
            shown: shown_now(&plan),
            config: plan.stage,
            area: (area_w, area_h),
        },
        None => State {
            enabled: prefs.enabled,
            loading: false,
            profile: "default".into(),
            config: prefs.default.ingame.clone(),
            panels: Vec::new(),
            unlocked: false,
            in_game: IN_GAME.load(Ordering::Relaxed),
            shown: false,
            area: (area_w, area_h),
        },
    }
}

/// What the overlay windows draw: the game's players and the live numbers.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Data {
    pub game: Option<LiveGame>,
    pub stats: Option<LiveStats>,
}

static DATA: Mutex<Option<Data>> = Mutex::new(None);

/// How long a number that was shown is kept when a poll comes back empty (a slow answer from the game, the client
/// reading its list again): the overlay never blanks for one failed read.
const KEEP: Duration = Duration::from_secs(30);

/// The fresh value, or the last one when this poll gave nothing and the last is not older than `max`.
fn keep<T: Clone>(kept: &mut Option<(Instant, T)>, fresh: Option<T>, max: Duration) -> Option<T> {
    match fresh {
        Some(value) => {
            *kept = Some((Instant::now(), value.clone()));
            Some(value)
        }
        None => kept.as_ref().filter(|(at, _)| at.elapsed() <= max).map(|(_, value)| value.clone()),
    }
}

/// The keys the watcher should listen to right now: only in a game, or while a panel is being placed.
pub fn keys() -> Vec<(u32, String)> {
    let prefs = prefs();
    if !prefs.enabled || !crate::champselect::enabled() || !(IN_GAME.load(Ordering::Relaxed) || UNLOCKED.load(Ordering::Relaxed)) {
        return Vec::new();
    }
    [(KEY_SHOW, prefs.key_show), (KEY_INTERACT, prefs.key_interact)].into_iter().filter(|(_, key)| !key.is_empty()).collect()
}

/// One of the overlay's keys was pressed.
pub fn key(app: &AppHandle, id: u32) {
    let prefs = prefs();
    match id {
        KEY_INTERACT => {
            let unlocked = !UNLOCKED.load(Ordering::Relaxed);
            UNLOCKED.store(unlocked, Ordering::Relaxed);
            if unlocked {
                SHOWN.store(true, Ordering::Relaxed);
            }
            sync(app);
        }
        KEY_SHOW if prefs.hold => {
            SHOWN.store(true, Ordering::Relaxed);
            sync(app);
            if !HOLDING.swap(true, Ordering::SeqCst) {
                let app = app.clone();
                std::thread::spawn(move || {
                    // The press was just seen: let Windows report it, then wait for the key to come up.
                    std::thread::sleep(Duration::from_millis(150));
                    while hotkey::is_held(&prefs.key_show) {
                        std::thread::sleep(Duration::from_millis(40));
                    }
                    SHOWN.store(false, Ordering::Relaxed);
                    HOLDING.store(false, Ordering::SeqCst);
                    sync(&app);
                });
            }
        }
        KEY_SHOW => {
            let shown = !SHOWN.load(Ordering::Relaxed);
            SHOWN.store(shown, Ordering::Relaxed);
            if !shown {
                UNLOCKED.store(false, Ordering::Relaxed);
            }
            sync(app);
        }
        _ => {}
    }
}

/// A game began or ended (called by the live game watcher).
pub fn on_game(app: &AppHandle, playing: bool) {
    let was = IN_GAME.swap(playing, Ordering::Relaxed);
    if playing {
        // The match type decides which profile is used.
        let key = crate::live::current_game().map(|game| model::profile_key(game.queue_id, &game.game_mode)).unwrap_or("default");
        *ACTIVE.lock().unwrap_or_else(|poison| poison.into_inner()) = key.to_owned();
        if !was {
            STARTED.store(false, Ordering::Relaxed);
            UNLOCKED.store(false, Ordering::Relaxed);
            // The loading screen shows by itself; the game stage starts shown (toggle) or hidden (hold to show).
            SHOWN.store(true, Ordering::Relaxed);
        }
    } else {
        STARTED.store(false, Ordering::Relaxed);
        UNLOCKED.store(false, Ordering::Relaxed);
        SHOWN.store(false, Ordering::Relaxed);
        *DATA.lock().unwrap_or_else(|poison| poison.into_inner()) = None;
    }
    if !playing || !was {
        // Spell timers belong to one game.
        clear_timers(app);
    }
    sync(app);
}

/// The loading screen is over: the game stage takes over.
fn on_started(app: &AppHandle) {
    STARTED.store(true, Ordering::Relaxed);
    SHOWN.store(!prefs().hold, Ordering::Relaxed);
    UNLOCKED.store(false, Ordering::Relaxed);
    sync(app);
}

/// The game's area on the screen (the game window, else the main screen's free area).
fn area(app: &AppHandle) -> model::Area {
    if let Some(area) = leagueaccounts::recorder::capture::game_area() {
        return area;
    }
    app.primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| {
            let rect = monitor.work_area();
            (rect.position.x, rect.position.y, rect.size.width as i32, rect.size.height as i32)
        })
        .unwrap_or((0, 0, 1920, 1080))
}

/// Puts a panel's window where its profile says (or its default place), inside the game's area.
fn place_window(app: &AppHandle, window: &WebviewWindow, panel: &str) {
    if DRAGGING.load(Ordering::Relaxed) {
        return;
    }
    let prefs = prefs();
    let Some(plan) = plan(&prefs) else { return };
    let Ok(size) = window.outer_size() else { return };
    let saved = plan.stage.positions.get(plan.stage.place_key(plan.loading, panel, plan.side)).copied();
    let (x, y) = model::place(area(app), (size.width as i32, size.height as i32), saved, panel, &plan.stage, plan.loading);
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

/// Bring the windows in line with the settings and the game: make them, hide them
/// with the key, close them when the game is over, lock or unlock them.
pub fn sync(app: &AppHandle) {
    let prefs = prefs();
    let plan = if prefs.enabled && crate::champselect::enabled() { plan(&prefs) } else { None };
    if plan.is_none() {
        UNLOCKED.store(false, Ordering::Relaxed);
    }
    let wanted = plan.as_ref().is_some_and(shown_now);
    let unlocked = UNLOCKED.load(Ordering::Relaxed);
    let current = state(app);
    for panel in model::PANELS {
        let name = label(panel);
        let window = app.get_webview_window(&name);
        let in_plan = plan.as_ref().is_some_and(|plan| plan.panels.contains(&panel));
        let Some(window) = window else {
            if in_plan && wanted && !creating(panel).swap(true, Ordering::SeqCst) {
                let app = app.clone();
                // Built off the event loop thread (creating a webview there can stall it).
                std::thread::spawn(move || {
                    create(&app, panel);
                    creating(panel).store(false, Ordering::SeqCst);
                    if app.get_webview_window(&label(panel)).is_some() {
                        sync(&app);
                    }
                });
            }
            continue;
        };
        if !in_plan {
            forget_zones(&name);
            let _ = window.close();
            continue;
        }
        if !wanted {
            forget_zones(&name);
            // It fades out first (the page does that when told it is not shown), then the window goes.
            let _ = app.emit_to(&name, "game-overlay-state", &current);
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(260));
                let Some(window) = app.get_webview_window(&label(panel)) else { return };
                if visible() {
                    return;
                }
                crate::overlay::hide(&window);
            });
            continue;
        }
        let hovered = window.hwnd().is_ok_and(|handle| handle.0 as isize == OVER.load(Ordering::Relaxed));
        crate::overlay::quiet(&window, !unlocked && !hovered);
        place_window(app, &window, panel);
        let _ = app.emit_to(&name, "game-overlay-state", &current);
        if let Some(data) = DATA.lock().unwrap_or_else(|poison| poison.into_inner()).clone() {
            let _ = app.emit_to(&name, "game-overlay-data", data);
        }
    }
}

fn create(app: &AppHandle, panel: &str) {
    let name = label(panel);
    let Ok(window) = tauri::WebviewWindowBuilder::new(app, &name, tauri::WebviewUrl::App("game-overlay.html".into()))
        .title("League Companion")
        .inner_size(420.0, 200.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .focused(false)
        .visible(false)
        .build()
    else {
        return;
    };
    place_window(app, &window, panel);
    // Once, before it shows (see `overlay::quiet`).
    let _ = window.set_ignore_cursor_events(true);
    crate::overlay::quiet(&window, !UNLOCKED.load(Ordering::Relaxed));
}

/// Reads the live numbers while a panel is on screen and sends them when they change.
pub fn spawn(app: AppHandle) {
    spawn_hits();
    std::thread::spawn(move || {
        let mut kept_game: Option<(Instant, LiveGame)> = None;
        let mut kept_stats: Option<(Instant, LiveStats)> = None;
        loop {
            if !on() || !IN_GAME.load(Ordering::Relaxed) {
                // Off or no game: nothing is read.
                kept_game = None;
                kept_stats = None;
                std::thread::sleep(Duration::from_millis(1500));
                continue;
            }
            // The loading screen ends when Riot's event list has the match start (one small local request).
            if !STARTED.load(Ordering::Relaxed) && livegame::match_started() {
                on_started(&app);
            }
            let started = STARTED.load(Ordering::Relaxed);
            if !visible() || !model::PANELS.iter().any(|panel| app.get_webview_window(&label(panel)).is_some()) {
                std::thread::sleep(Duration::from_millis(1500));
                continue;
            }
            // Before the match only the client's list (read once per game) is shown: nothing more to read.
            let fresh = if started { crate::live::joined(livegame::live_stats()) } else { None };
            let stats = if started { keep(&mut kept_stats, fresh, KEEP) } else { None };
            let game = keep(&mut kept_game, crate::live::current_game(), KEEP);
            let data = Data { game, stats };
            let changed = {
                let mut last = DATA.lock().unwrap_or_else(|poison| poison.into_inner());
                let changed = last.as_ref() != Some(&data);
                if changed {
                    *last = Some(data.clone());
                }
                changed
            };
            if changed {
                for panel in model::PANELS {
                    let _ = app.emit_to(label(panel), "game-overlay-data", data.clone());
                }
            }
            std::thread::sleep(Duration::from_millis(if started { 2500 } else { 2000 }));
        }
    });
}

#[tauri::command]
pub fn game_overlay_prefs() -> Prefs {
    prefs()
}

fn changed(app: &AppHandle, saved: &Prefs) {
    sync(app);
    let _ = app.emit("game-overlay-prefs", saved);
}

/// Saves a change made on a copy of what is on disk: the keys that cannot be used are dropped, the windows follow at
/// once. Every command below changes ONE part of the settings, never the whole file: a window that holds an older
/// copy (Settings left open, the editor) cannot undo what another part saved (styles, profiles, dragged places).
fn save(app: &AppHandle, change: impl FnOnce(&mut Prefs) -> bool) -> Result<Prefs, crate::views::AppError> {
    let mut next = prefs();
    if !change(&mut next) {
        return Ok(next);
    }
    let saved = store(next).map_err(crate::views::fail)?;
    changed(app, &saved);
    Ok(saved)
}

fn stage_flag(stage: &str) -> Option<bool> {
    match stage {
        "loading" => Some(true),
        "ingame" => Some(false),
        _ => None,
    }
}

/// The switch and the keys (only the fields that are given).
#[tauri::command]
pub fn set_game_overlay_general(app: AppHandle, general: model::General) -> Result<Prefs, crate::views::AppError> {
    save(&app, |next| {
        next.set_general(&general);
        true
    })
}

/// One stage of one profile: its look. Its saved places stay as they are.
#[tauri::command]
pub fn set_game_overlay_stage(app: AppHandle, profile: String, stage: String, config: Stage) -> Result<Prefs, crate::views::AppError> {
    let Some(loading) = stage_flag(&stage) else { return Ok(prefs()) };
    if !model::PROFILES.contains(&profile.as_str()) {
        return Ok(prefs());
    }
    save(&app, |next| next.set_stage(&profile, loading, config))
}

/// One stage's saved places (the editor's stage and the positioning window).
#[tauri::command]
pub fn set_game_overlay_positions(
    app: AppHandle,
    profile: String,
    stage: String,
    positions: std::collections::BTreeMap<String, model::Pos>,
) -> Result<Prefs, crate::views::AppError> {
    let Some(loading) = stage_flag(&stage) else { return Ok(prefs()) };
    if !model::PROFILES.contains(&profile.as_str()) {
        return Ok(prefs());
    }
    save(&app, |next| next.set_positions(&profile, loading, positions))
}

/// `copy` (a profile of its own from the default), `reset` (factory settings, or back to the default).
#[tauri::command]
pub fn game_overlay_profile(app: AppHandle, profile: String, action: String) -> Result<Prefs, crate::views::AppError> {
    if !matches!(action.as_str(), "copy" | "reset") || !model::PROFILES.contains(&profile.as_str()) {
        return Ok(prefs());
    }
    let mut next = prefs();
    next.act(&profile, &action, None);
    let saved = store(next).map_err(crate::views::fail)?;
    changed(&app, &saved);
    Ok(saved)
}

#[tauri::command]
pub fn game_overlay_state(app: AppHandle) -> State {
    state(&app)
}

/// The latest players and numbers (for a window's first paint).
#[tauri::command]
pub fn game_overlay_data() -> Option<Data> {
    let mut data = DATA.lock().unwrap_or_else(|poison| poison.into_inner()).clone();
    if data.is_none() {
        if let Some(game) = crate::live::current_game() {
            data = Some(Data { game: Some(game), stats: None });
        }
    }
    data
}

/// A window is as big as what it shows: the page tells its size (CSS pixels).
#[tauri::command]
pub fn game_overlay_fit(app: AppHandle, window: WebviewWindow, width: f64, height: f64) {
    if !window.label().starts_with(LABEL) || !(20.0..6000.0).contains(&width) || !(20.0..4000.0).contains(&height) {
        return;
    }
    let _ = window.set_size(tauri::LogicalSize::new(width.ceil(), height.ceil()));
    // Its default place depends on its size (centred, or against the right edge).
    place_window(&app, &window, panel_of(window.label()));
}

/// A drag of an unlocked panel: "start", then "move" with the pointer's travel in CSS pixels, then "end".
#[tauri::command]
pub fn game_overlay_drag(app: AppHandle, window: WebviewWindow, phase: String, dx: f64, dy: f64) {
    if !window.label().starts_with(LABEL) {
        return;
    }
    let mut drag = DRAG.lock().unwrap_or_else(|poison| poison.into_inner());
    let phase = if UNLOCKED.load(Ordering::Relaxed) { phase.as_str() } else { "end" };
    match phase {
        "start" => {
            *drag = window.outer_position().ok().map(|position| (position.x, position.y));
            DRAGGING.store(true, Ordering::Relaxed);
        }
        "move" => {
            if let Some((x, y)) = *drag {
                let scale = window.scale_factor().unwrap_or(1.0);
                let _ = window.set_position(PhysicalPosition::new(x + (dx * scale).round() as i32, y + (dy * scale).round() as i32));
            }
        }
        _ => {
            let moved = drag.take().is_some();
            DRAGGING.store(false, Ordering::Relaxed);
            drop(drag);
            if moved {
                remember(&app, &window);
            }
        }
    }
}

/// Saves where a panel was left, as fractions of the game's area, in the profile and stage on screen.
fn remember(app: &AppHandle, window: &WebviewWindow) {
    let Ok(position) = window.outer_position() else { return };
    let mut next = prefs();
    let Some(plan) = plan(&next) else { return };
    let spot = model::fraction(area(app), (position.x, position.y));
    let key = plan.stage.place_key(plan.loading, panel_of(window.label()), plan.side);
    next.profile_mut(&plan.profile).stage_mut(plan.loading).positions.insert(key.to_owned(), spot);
    if let Ok(saved) = store(next) {
        let _ = app.emit("game-overlay-prefs", &saved);
    }
}

/// Unlock (move and click) or lock again: a panel's own lock button and "Move it now" in Settings. Outside a
/// game the panels show sample players so they can be placed and sized; `profile` and `stage` say which.
#[tauri::command]
pub fn game_overlay_unlock(app: AppHandle, unlocked: bool, profile: Option<String>, stage: Option<String>) {
    let ready = unlocked && on();
    if ready && !IN_GAME.load(Ordering::Relaxed) {
        let profile = profile.filter(|name| model::PROFILES.contains(&name.as_str())).unwrap_or_else(|| "default".into());
        *PREVIEW.lock().unwrap_or_else(|poison| poison.into_inner()) = Some((profile, stage.as_deref() == Some("loading")));
    }
    UNLOCKED.store(ready, Ordering::Relaxed);
    if ready {
        SHOWN.store(true, Ordering::Relaxed);
    }
    sync(&app);
}

/// Forget the saved places of a profile (one stage, or both): back to the defaults.
#[tauri::command]
pub fn game_overlay_reset(app: AppHandle, profile: String, stage: Option<String>) -> Result<Prefs, crate::views::AppError> {
    if !model::PROFILES.contains(&profile.as_str()) {
        return Ok(prefs());
    }
    let mut next = prefs();
    next.act(&profile, "forget_positions", stage.as_deref().map(|name| name == "loading"));
    let saved = store(next).map_err(crate::views::fail)?;
    changed(&app, &saved);
    Ok(saved)
}

// ---------------------------------------------------------------- summoner spell timers
//
// A click on a player's summoner spell icon (any player, both teams) starts that spell's cooldown count over the icon;
// a click while it counts stops it. The windows are click-through, so a small watcher looks at where the pointer is
// (one cheap call every 35 ms, only while a game is on and spell icons are on screen) and lets the mouse reach a window
// only while the pointer is over one of its spell icons (the window never takes focus: it is made with the no-activate
// style, and the game window is brought back if anything did). Our own windows only: nothing is read from or drawn into
// the game, and the clicks never reach it while over an icon.

/// Running timers of the game: key (side, champion, spell) to the moment it ends (ms since 1970). Kept here so the
/// windows can be hidden, closed and made again without losing them.
static TIMERS: Mutex<BTreeMap<String, i64>> = Mutex::new(BTreeMap::new());
/// Where the spell icons of each window are: window label to (window handle, boxes in physical pixels inside the window).
type Zones = HashMap<String, (isize, Vec<[i32; 4]>)>;
static ZONES: Mutex<Option<Zones>> = Mutex::new(None);
/// The window that lets the mouse in right now (its handle), 0 for none.
static OVER: AtomicIsize = AtomicIsize::new(0);

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as i64)
}

fn live_timers() -> BTreeMap<String, i64> {
    let now = now_ms();
    let mut timers = TIMERS.lock().unwrap_or_else(|poison| poison.into_inner());
    timers.retain(|_, end| *end > now);
    timers.clone()
}

fn publish_timers(app: &AppHandle) {
    let timers = live_timers();
    for panel in model::PANELS {
        let _ = app.emit_to(label(panel), "game-overlay-timers", &timers);
    }
}

fn clear_timers(app: &AppHandle) {
    let had = {
        let mut timers = TIMERS.lock().unwrap_or_else(|poison| poison.into_inner());
        let had = !timers.is_empty();
        timers.clear();
        had
    };
    if had {
        publish_timers(app);
    }
}

fn forget_zones(label: &str) {
    if let Some(zones) = ZONES.lock().unwrap_or_else(|poison| poison.into_inner()).as_mut() {
        zones.remove(label);
    }
}

/// The running timers (a window's first paint, and after it was made again).
#[tauri::command]
pub fn game_overlay_timers() -> BTreeMap<String, i64> {
    live_timers()
}

/// A click on a spell icon: start its count (the spell's cooldown `base` shortened by the player's `haste`, minus the
/// stage's head start), or stop it when it is running. Only in a match, with the stage's switch on. Returns the running
/// timers (they are also sent to every window).
#[tauri::command]
pub fn game_overlay_spell_click(app: AppHandle, key: String, base: f64, haste: f64) -> BTreeMap<String, i64> {
    let plan = usable().filter(|plan| IN_GAME.load(Ordering::Relaxed) && STARTED.load(Ordering::Relaxed) && !plan.loading && plan.stage.spell_timers);
    if let Some(plan) = plan.filter(|_| !key.is_empty() && key.len() <= 96 && base.is_finite() && base > 0.0) {
        let seconds = model::spell_seconds(base, haste, plan.stage.spell_head_start);
        let now = now_ms();
        let mut timers = TIMERS.lock().unwrap_or_else(|poison| poison.into_inner());
        if timers.get(&key).is_some_and(|end| *end > now) {
            timers.remove(&key);
        } else {
            timers.insert(key, now + (seconds * 1000.0).round() as i64);
        }
    }
    publish_timers(&app);
    live_timers()
}

/// A right click on a player's spell icons: marks (or unmarks) that the player has a rune that shortens summoner spell
/// cooldowns, for the rest of the game. The marks live with the timers under keys `haste:<player>` (value far ahead).
#[tauri::command]
pub fn game_overlay_haste_mark(app: AppHandle, key: String) -> BTreeMap<String, i64> {
    let plan = usable().filter(|plan| IN_GAME.load(Ordering::Relaxed) && STARTED.load(Ordering::Relaxed) && !plan.loading && plan.stage.spell_timers);
    if plan.is_some() && key.starts_with("haste:") && key.len() <= 96 {
        let mut timers = TIMERS.lock().unwrap_or_else(|poison| poison.into_inner());
        if timers.remove(&key).is_none() {
            timers.insert(key, i64::MAX);
        }
    }
    publish_timers(&app);
    live_timers()
}

/// The page tells where its spell icons are (boxes in physical pixels inside the window); empty when there are none or
/// they must not take clicks (hidden, unlocked for moving, the loading screen).
#[tauri::command]
pub fn game_overlay_spell_zones(window: WebviewWindow, zones: Vec<[f64; 4]>) {
    if !window.label().starts_with(LABEL) {
        return;
    }
    let boxes: Vec<[i32; 4]> = zones.iter().take(40).map(|zone| zone.map(|value| value.round() as i32)).collect();
    let mut all = ZONES.lock().unwrap_or_else(|poison| poison.into_inner());
    let all = all.get_or_insert_with(HashMap::new);
    match (boxes.is_empty(), window.hwnd()) {
        (false, Ok(handle)) => {
            all.insert(window.label().to_owned(), (handle.0 as isize, boxes));
        }
        _ => {
            all.remove(window.label());
        }
    }
}

#[cfg(windows)]
fn spawn_hits() {
    use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetCursorPos, GetForegroundWindow, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, IsWindow, SetForegroundWindow, SetWindowLongPtrW,
        GWL_EXSTYLE, WS_EX_TRANSPARENT,
    };
    /// Let the mouse through the window (true) or reach it (false).
    fn through(hwnd: isize, through: bool) {
        unsafe {
            let handle = hwnd as HWND;
            let style = GetWindowLongPtrW(handle, GWL_EXSTYLE);
            let wanted = if through { style | WS_EX_TRANSPARENT as isize } else { style & !(WS_EX_TRANSPARENT as isize) };
            if wanted != style {
                SetWindowLongPtrW(handle, GWL_EXSTYLE, wanted);
            }
        }
    }
    std::thread::spawn(|| {
        let mut prior: isize = 0;
        loop {
            let zones: Vec<(isize, Vec<[i32; 4]>)> = if IN_GAME.load(Ordering::Relaxed) && STARTED.load(Ordering::Relaxed) && !UNLOCKED.load(Ordering::Relaxed) {
                ZONES.lock().unwrap_or_else(|poison| poison.into_inner()).as_ref().map_or_else(Vec::new, |all| all.values().cloned().collect())
            } else {
                Vec::new()
            };
            let over = OVER.load(Ordering::Relaxed);
            if zones.is_empty() {
                if over != 0 {
                    through(over, true);
                    OVER.store(0, Ordering::Relaxed);
                }
                std::thread::sleep(Duration::from_millis(400));
                continue;
            }
            let mut point = POINT { x: 0, y: 0 };
            let hit = if unsafe { GetCursorPos(&mut point) } != 0 {
                zones.iter().find_map(|(hwnd, boxes)| {
                    let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
                    if unsafe { GetWindowRect(*hwnd as HWND, &mut rect) } == 0 {
                        return None;
                    }
                    boxes
                        .iter()
                        .any(|[x, y, w, h]| (rect.left + x..rect.left + x + w).contains(&point.x) && (rect.top + y..rect.top + y + h).contains(&point.y))
                        .then_some(*hwnd)
                })
            } else {
                None
            };
            match (over, hit) {
                (0, Some(hwnd)) => {
                    prior = unsafe { GetForegroundWindow() } as isize;
                    through(hwnd, false);
                    OVER.store(hwnd, Ordering::Relaxed);
                }
                (current, Some(hwnd)) if current != hwnd => {
                    through(current, true);
                    through(hwnd, false);
                    OVER.store(hwnd, Ordering::Relaxed);
                }
                (current, None) if current != 0 => {
                    through(current, true);
                    OVER.store(0, Ordering::Relaxed);
                }
                _ => {}
            }
            // If anything of ours took the foreground (it should not: the windows never activate), the game gets it back.
            if prior != 0 {
                unsafe {
                    let foreground = GetForegroundWindow();
                    if foreground as isize != prior && !foreground.is_null() {
                        let mut pid = 0u32;
                        GetWindowThreadProcessId(foreground, &mut pid);
                        if pid == GetCurrentProcessId() && IsWindow(prior as HWND) != 0 {
                            SetForegroundWindow(prior as HWND);
                        }
                    }
                }
                if OVER.load(Ordering::Relaxed) == 0 {
                    prior = 0;
                }
            }
            std::thread::sleep(Duration::from_millis(35));
        }
    });
}

#[cfg(not(windows))]
fn spawn_hits() {}

// ---------------------------------------------------------------- placing without a game

/// Label of the positioning window: an ordinary, full-screen app window (not an overlay: it is not click-through
/// and not top-most), shown on one monitor to drag the panels where they should be in the game.
const PLACE: &str = "overlay-place";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    /// `x,y` of the monitor's corner on the desktop: stable between starts.
    pub id: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    /// Size in physical pixels.
    pub width: i32,
    pub height: i32,
    /// Physical pixels per CSS pixel.
    pub scale: f64,
    pub primary: bool,
}

fn monitor_info(monitor: &tauri::Monitor, primary: &Option<tauri::Monitor>) -> MonitorInfo {
    let position = monitor.position();
    let size = monitor.size();
    MonitorInfo {
        id: format!("{},{}", position.x, position.y),
        name: monitor.name().cloned().unwrap_or_default(),
        x: position.x,
        y: position.y,
        width: size.width as i32,
        height: size.height as i32,
        scale: monitor.scale_factor(),
        primary: primary.as_ref().is_some_and(|main| main.position() == position),
    }
}

/// Every monitor, the main one first.
fn monitors(app: &AppHandle) -> Vec<MonitorInfo> {
    let primary = app.primary_monitor().ok().flatten();
    let mut list: Vec<MonitorInfo> = app.available_monitors().unwrap_or_default().iter().map(|monitor| monitor_info(monitor, &primary)).collect();
    list.sort_by_key(|monitor| (!monitor.primary, monitor.x, monitor.y));
    list
}

#[tauri::command]
pub fn game_overlay_monitors(app: AppHandle) -> Vec<MonitorInfo> {
    monitors(&app)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceInfo {
    pub profile: String,
    pub stage: String,
    pub config: Stage,
    pub monitor: MonitorInfo,
}

static PLACING: Mutex<Option<PlaceInfo>> = Mutex::new(None);

/// What the positioning window shows (it asks when it starts).
#[tauri::command]
pub fn game_overlay_place_info() -> Option<PlaceInfo> {
    PLACING.lock().unwrap_or_else(|poison| poison.into_inner()).clone()
}

/// Opens the positioning window full screen on `monitor` (its id; the main monitor when unknown or empty).
#[tauri::command]
pub async fn game_overlay_place_open(app: AppHandle, profile: String, stage: String, monitor: String) -> Result<(), crate::views::AppError> {
    let Some(loading) = stage_flag(&stage) else { return Ok(()) };
    let next = prefs();
    if !model::PROFILES.contains(&profile.as_str()) || (profile != "default" && !next.has_own(&profile)) {
        return Ok(());
    }
    let list = monitors(&app);
    let Some(chosen) = list.iter().find(|entry| entry.id == monitor).or_else(|| list.first()).cloned() else { return Ok(()) };
    if let Some(old) = app.get_webview_window(PLACE) {
        let _ = old.destroy();
    }
    let config = next.profile(&profile).stage(loading).clone();
    *PLACING.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(PlaceInfo { profile, stage, config, monitor: chosen.clone() });
    let window = tauri::WebviewWindowBuilder::new(&app, PLACE, tauri::WebviewUrl::App("game-overlay-place.html".into()))
        .title("League Companion")
        .inner_size(960.0, 540.0)
        .decorations(false)
        .resizable(false)
        .shadow(false)
        .visible(false)
        .focused(true)
        .build()
        .map_err(|_| crate::views::fail("operation_failed"))?;
    // On the chosen monitor first (its own scale factor then applies), then full screen there.
    let _ = window.set_position(PhysicalPosition::new(chosen.x + 40, chosen.y + 40));
    let _ = window.set_size(tauri::PhysicalSize::new((chosen.width - 80).max(400) as u32, (chosen.height - 80).max(300) as u32));
    let _ = window.set_fullscreen(true);
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

/// Closes the positioning window (Done or Cancel; the page saves the places itself on Done).
#[tauri::command]
pub fn game_overlay_place_close(app: AppHandle) {
    *PLACING.lock().unwrap_or_else(|poison| poison.into_inner()) = None;
    if let Some(window) = app.get_webview_window(PLACE) {
        let _ = window.destroy();
    }
}

// ---------------------------------------------------------------- the editor's own background picture

#[derive(Clone, Debug, Serialize)]
pub struct Background {
    pub exists: bool,
    /// Changes with the file, so the page does not show an old cached picture.
    pub version: u64,
}

const BACKGROUND_TYPES: [(&str, &str); 4] = [("png", "image/png"), ("jpg", "image/jpeg"), ("jpeg", "image/jpeg"), ("webp", "image/webp")];
const BACKGROUND_MAX: u64 = 25 * 1024 * 1024;

fn background_file() -> Option<(std::path::PathBuf, &'static str)> {
    let directory = app_data_dir().ok()?;
    BACKGROUND_TYPES.iter().find_map(|(ext, mime)| {
        let file = directory.join(format!("overlay-background.{ext}"));
        file.is_file().then_some((file, *mime))
    })
}

fn background_state() -> Background {
    let version = background_file()
        .and_then(|(file, _)| std::fs::metadata(file).ok())
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| time.as_millis() as u64)
        .unwrap_or(0);
    Background { exists: version != 0, version }
}

/// The picture the user chose, for the `lacache` address `x-ovbg/background`.
pub fn background_bytes() -> Option<(Vec<u8>, &'static str)> {
    let (file, mime) = background_file()?;
    Some((std::fs::read(file).ok()?, mime))
}

#[tauri::command]
pub fn game_overlay_background() -> Background {
    background_state()
}

/// Asks for a picture (a screenshot of a game) and keeps a copy in the app's data folder. `None` = nothing picked.
#[tauri::command]
pub async fn game_overlay_background_choose(window: WebviewWindow, title: String) -> Result<Option<Background>, crate::views::AppError> {
    let picked = crate::views::file_dialog(window, move |dialog| dialog.set_title(title).add_filter("Pictures", &["png", "jpg", "jpeg", "webp"]).pick_file()).await?;
    let Some(path) = picked else { return Ok(None) };
    let extension = path.extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase).unwrap_or_default();
    if !BACKGROUND_TYPES.iter().any(|(ext, _)| *ext == extension) {
        return Err(crate::views::fail("overlay_background_type"));
    }
    if std::fs::metadata(&path).map_err(|_| crate::views::fail("overlay_background_read"))?.len() > BACKGROUND_MAX {
        return Err(crate::views::fail("overlay_background_big"));
    }
    let directory = app_data_dir().map_err(|_| crate::views::fail("overlay_background_read"))?;
    let bytes = std::fs::read(&path).map_err(|_| crate::views::fail("overlay_background_read"))?;
    for (ext, _) in BACKGROUND_TYPES {
        let _ = std::fs::remove_file(directory.join(format!("overlay-background.{ext}")));
    }
    std::fs::write(directory.join(format!("overlay-background.{extension}")), bytes).map_err(|_| crate::views::fail("overlay_background_read"))?;
    Ok(Some(background_state()))
}

#[tauri::command]
pub fn game_overlay_background_clear() -> Background {
    if let Ok(directory) = app_data_dir() {
        for (ext, _) in BACKGROUND_TYPES {
            let _ = std::fs::remove_file(directory.join(format!("overlay-background.{ext}")));
        }
    }
    background_state()
}
