//! Champ select helper: watches the League client for champ select, tells the
//! interface which champion and lane the player has, and puts the chosen
//! OP.GG build into the client (rune page, summoner spells, item set).
//!
//! Only the client's local API is used, read every two seconds while the
//! client runs; changes are made only for the local player, either when the
//! player presses Apply or, if they turned it on, once their pick is locked.

use crate::views::{fail, CommandResult};
use leagueaccounts::builds::{self, ApplyError, ChampSelect, ChampionBuild, FinalBuild, GameAssets, ItemSetText, Mode, RuneOutcome, Selection, Suggestion, Threats};
use leagueaccounts::lastpick::{self, LastPick};
use leagueaccounts::probuilds::{self, ProDetail, ProGame, ProList};
use leagueaccounts::riot_client;
use leagueaccounts::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Champ select preferences, kept in `%APPDATA%\LeagueAccounts\champselect.json`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct BuildPrefs {
    /// Experimental features (champ select builds, live game view). Off by default.
    pub experimental: bool,
    /// Bring the window up with the build when champ select starts.
    pub open_on_champ_select: bool,
    /// Put the chosen runes into the client once the pick is locked, and again when the choice changes.
    pub auto_runes: bool,
    /// The same for the summoner spells.
    pub auto_spells: bool,
    /// The same for the item set.
    pub auto_items: bool,
}

impl Default for BuildPrefs {
    fn default() -> Self {
        Self { experimental: false, open_on_champ_select: true, auto_runes: true, auto_spells: true, auto_items: true }
    }
}

pub(crate) fn save_prefs(prefs: &BuildPrefs) -> bool {
    let (Some(path), Ok(body)) = (prefs_path(), serde_json::to_vec_pretty(prefs)) else { return false };
    std::fs::write(path, body).is_ok()
}

fn prefs_path() -> Option<std::path::PathBuf> {
    app_data_dir().ok().map(|directory| directory.join("champselect.json"))
}

pub(crate) fn load_prefs() -> BuildPrefs {
    let raw = prefs_path().and_then(|path| std::fs::read(path).ok()).and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    let Some(raw) = raw else { return BuildPrefs::default() };
    let mut prefs: BuildPrefs = serde_json::from_value(raw.clone()).unwrap_or_default();
    // Earlier versions had one switch above the three: it off meant nothing was applied by itself.
    if raw["autoApply"].as_bool() == Some(false) {
        prefs.auto_runes = false;
        prefs.auto_spells = false;
        prefs.auto_items = false;
    }
    prefs
}

static STATE: Mutex<Option<ChampSelect>> = Mutex::new(None);
/// Whether the experimental features are on (Settings); read by both watchers.
static ENABLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn enabled() -> bool {
    ENABLED.load(std::sync::atomic::Ordering::Relaxed)
}
/// The champion picked in the latest champ select (kept after it ends).
static LAST_PICK: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

/// Remove other build apps' item sets for the last picked champion, in the background.
pub(crate) fn clean_item_sets() {
    let champion_id = LAST_PICK.load(std::sync::atomic::Ordering::Relaxed);
    if champion_id <= 0 {
        return;
    }
    thread::spawn(move || {
        // Once as the game starts, once more while it loads (other apps may write late).
        for wait in [2, 12] {
            thread::sleep(Duration::from_secs(wait));
            if let Some(client) = riot_client::league_client() {
                builds::remove_other_item_sets(&client, champion_id);
            }
        }
    });
}

/// Poll the client; emit `champ-select` whenever what the player has changes.
pub fn spawn_watcher(app: AppHandle) {
    ENABLED.store(load_prefs().experimental, std::sync::atomic::Ordering::Relaxed);
    thread::spawn(move || {
        let mut last = ChampSelect::default();
        loop {
            if !enabled() {
                // Turned off: nothing is read from the client.
                if last != ChampSelect::default() {
                    last = ChampSelect::default();
                    if let Ok(mut state) = STATE.lock() {
                        *state = Some(last.clone());
                    }
                    let _ = app.emit("champ-select", &last);
                }
                thread::sleep(Duration::from_secs(3));
                continue;
            }
            let client = riot_client::league_client();
            let current = client.as_ref().map(builds::champ_select).unwrap_or_default();
            if current != last {
                if current.active && !last.active && load_prefs().open_on_champ_select {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
                if current.active && current.champion_id > 0 {
                    LAST_PICK.store(current.champion_id, std::sync::atomic::Ordering::Relaxed);
                }
                if let Ok(mut state) = STATE.lock() {
                    *state = Some(current.clone());
                }
                let _ = app.emit("champ-select", &current);
                last = current;
            }
            thread::sleep(Duration::from_secs(if client.is_some() { 2 } else { 6 }));
        }
    });
}

#[tauri::command]
pub async fn champ_select_state() -> CommandResult<ChampSelect> {
    Ok(STATE.lock().ok().and_then(|state| state.clone()).unwrap_or_default())
}

#[tauri::command]
pub async fn build_prefs() -> CommandResult<BuildPrefs> {
    Ok(load_prefs())
}

#[tauri::command]
pub async fn set_build_prefs(prefs: BuildPrefs) -> CommandResult<BuildPrefs> {
    super::blocking(move || {
        if !save_prefs(&prefs) {
            return Err(fail("settings_save_failed"));
        }
        ENABLED.store(prefs.experimental, std::sync::atomic::Ordering::Relaxed);
        Ok(prefs)
    })
    .await
}

/// The build picked last time for a key `champion:lane:mode`, if any.
#[tauri::command]
pub async fn last_pick_get(key: String) -> CommandResult<Option<LastPick>> {
    super::blocking(move || Ok(lastpick::get(&key))).await
}

/// Remembers a hand-picked build (the time is set here); returns what was stored.
#[tauri::command]
pub async fn last_pick_set(key: String, pick: LastPick) -> CommandResult<Option<LastPick>> {
    super::blocking(move || Ok(lastpick::set(&key, pick))).await
}

/// Rune, rune tree, item and summoner spell names and icons.
#[tauri::command]
pub async fn build_assets() -> CommandResult<GameAssets> {
    super::blocking(|| {
        let client = riot_client::league_client();
        Ok(builds::game_assets(client.as_ref()))
    })
    .await
}

/// OP.GG's statistics and the single build to follow against these enemies.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildView {
    #[serde(flatten)]
    build: ChampionBuild,
    plan: FinalBuild,
}

fn plan_for(build: &ChampionBuild, threats: Threats, pick: Selection) -> FinalBuild {
    let client = riot_client::league_client();
    let assets = builds::game_assets(client.as_ref());
    builds::final_build(build, &assets.item_info, threats, pick)
}

#[tauri::command]
pub async fn champion_build(champion_id: i64, mode: String, position: String, target: Option<i64>, threats: Option<Threats>, selection: Option<Selection>) -> CommandResult<BuildView> {
    super::blocking(move || {
        let build = builds::champion_build(champion_id, Mode::parse(&mode), &position, target.unwrap_or(0)).map_err(|_| fail("build_fetch_failed"))?;
        let plan = plan_for(&build, threats.unwrap_or_default(), selection.unwrap_or_default());
        Ok(BuildView { build, plan })
    })
    .await
}

/// The items to follow for another choice of start, core or boots (no network: the build is cached).
#[tauri::command]
pub async fn build_plan(champion_id: i64, mode: String, position: String, target: Option<i64>, threats: Option<Threats>, selection: Option<Selection>) -> CommandResult<FinalBuild> {
    super::blocking(move || {
        let build = builds::champion_build(champion_id, Mode::parse(&mode), &position, target.unwrap_or(0)).map_err(|_| fail("build_fetch_failed"))?;
        Ok(plan_for(&build, threats.unwrap_or_default(), selection.unwrap_or_default()))
    })
    .await
}

/// The strongest champions in a lane, for before the pick.
#[tauri::command]
pub async fn lane_suggestions(position: String, mode: String, only: Vec<i64>) -> CommandResult<Vec<Suggestion>> {
    super::blocking(move || {
        match Mode::parse(&mode) {
            // ARAM: OP.GG's ARAM list, or just the bench. Mayhem: OP.GG's Mayhem tier list, or just the offered cards.
            Mode::Aram => builds::aram_suggestions(&only),
            Mode::Mayhem => builds::mayhem_suggestions(&only),
            Mode::Ranked => builds::lane_suggestions(&position),
        }
        .map_err(|_| fail("build_fetch_failed"))
    })
    .await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemSetTextInput {
    title: String,
    starter: String,
    core: String,
    final_build: String,
    situational: String,
    boots: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyRequest {
    champion_id: i64,
    mode: String,
    position: String,
    /// Opposing champion the build is for, 0 or none for no matchup.
    #[serde(default)]
    target: i64,
    /// Index into the build's rune pages, or none to leave runes alone.
    rune_page: Option<usize>,
    rune_name: String,
    /// Index into the build's summoner spell pairs.
    spells: Option<usize>,
    /// Item set texts, or none to skip the item set.
    item_set: Option<ItemSetTextInput>,
    #[serde(default)]
    selection: Selection,
    #[serde(default)]
    threats: Threats,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResult {
    runes: Option<RuneOutcome>,
    spells: bool,
    item_set: bool,
    /// Error codes for the parts that failed.
    errors: Vec<String>,
}

#[tauri::command]
pub async fn apply_build(request: ApplyRequest) -> CommandResult<ApplyResult> {
    if !enabled() {
        return Err(fail("operation_failed"));
    }
    super::blocking(move || {
        let client = riot_client::league_client().ok_or_else(|| fail(ApplyError::NoClient.code()))?;
        let build = builds::champion_build(request.champion_id, Mode::parse(&request.mode), &request.position, request.target)
            .map_err(|_| fail("build_fetch_failed"))?;
        let mut result = ApplyResult::default();
        // ARAM: Mayhem has no runes: a rune page is never made there.
        if let Some(page) = request.rune_page.filter(|_| build.mode.has_runes()).and_then(|index| build.rune_pages.get(index)) {
            match builds::apply_runes(&client, &request.rune_name, page) {
                Ok(outcome) => result.runes = Some(outcome),
                Err(error) => result.errors.push(error.code().to_owned()),
            }
        }
        if let Some(spells) = request.spells.and_then(|index| build.spells.get(index)) {
            match builds::apply_spells(&client, &spells.ids) {
                Ok(()) => result.spells = true,
                Err(error) => result.errors.push(error.code().to_owned()),
            }
        }
        if let Some(text) = request.item_set {
            let blocks = ItemSetText { starter: text.starter, core: text.core, final_build: text.final_build, situational: text.situational, boots: text.boots };
            let assets = builds::game_assets(Some(&client));
            match builds::apply_item_set(&client, &text.title, &build, &assets.item_info, request.threats, request.selection, &blocks) {
                Ok(()) => result.item_set = true,
                Err(error) => result.errors.push(error.code().to_owned()),
            }
        }
        Ok(result)
    })
    .await
}

/// The recent pro games on a champion (OP.GG's esports site), one request, kept on disk for half an hour.
#[tauri::command]
pub async fn pro_builds(champion_id: i64, region: String, position: String) -> CommandResult<ProList> {
    if !enabled() {
        return Err(fail("operation_failed"));
    }
    super::blocking(move || probuilds::list(champion_id, &region, &position).map_err(|_| fail("pro_builds_failed"))).await
}

/// The full build of one pro game: rune page, how the items were bought, the skill order.
#[tauri::command]
pub async fn pro_detail(game: ProGame) -> CommandResult<ProDetail> {
    if !enabled() {
        return Err(fail("operation_failed"));
    }
    super::blocking(move || probuilds::detail(&game).map_err(|_| fail("pro_builds_failed"))).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProApplyRequest {
    game: ProGame,
    /// Which parts to put into the client.
    runes: bool,
    spells: bool,
    items: bool,
    rune_name: String,
    item_set: ProItemText,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProItemText {
    title: String,
    starter: String,
    core: String,
    final_build: String,
    boots: String,
}

/// Put a pro game's build into the client: its rune page, its summoner spells, its items as the item set.
#[tauri::command]
pub async fn apply_pro_build(request: ProApplyRequest) -> CommandResult<ApplyResult> {
    if !enabled() {
        return Err(fail("operation_failed"));
    }
    super::blocking(move || {
        let client = riot_client::league_client().ok_or_else(|| fail(ApplyError::NoClient.code()))?;
        let detail = probuilds::detail(&request.game).map_err(|_| fail("pro_builds_failed"))?;
        let mut result = ApplyResult::default();
        if request.runes && detail.perks.len() == 9 {
            let page = builds::RunePage {
                primary_style: detail.primary_style,
                sub_style: detail.sub_style,
                perks: detail.perks.clone(),
                rates: builds::Rates { games: 0, win_rate: 0.0, pick_rate: 0.0 },
            };
            match builds::apply_runes(&client, &request.rune_name, &page) {
                Ok(outcome) => result.runes = Some(outcome),
                Err(error) => result.errors.push(error.code().to_owned()),
            }
        }
        if request.spells && request.game.spells.len() == 2 {
            match builds::apply_spells(&client, &request.game.spells) {
                Ok(()) => result.spells = true,
                Err(error) => result.errors.push(error.code().to_owned()),
            }
        }
        if request.items {
            let assets = builds::game_assets(Some(&client));
            let is_boots = |id: &i64| assets.item_info.get(id).is_some_and(|info| info.categories.iter().any(|category| category == "Boots"));
            let boots: Vec<i64> = detail.order.iter().copied().filter(is_boots).collect();
            let core: Vec<i64> = detail.order.iter().copied().filter(|id| !is_boots(id)).take(3).collect();
            let text = &request.item_set;
            let blocks = vec![
                (text.starter.clone(), detail.starter.clone()),
                (text.core.clone(), core),
                (text.final_build.clone(), detail.order.clone()),
                (text.boots.clone(), boots),
            ];
            match builds::apply_item_blocks(&client, &text.title, request.game.champion_id, Mode::Ranked, &blocks) {
                Ok(()) => result.item_set = true,
                Err(error) => result.errors.push(error.code().to_owned()),
            }
        }
        Ok(result)
    })
    .await
}
