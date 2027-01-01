//! Windows notifications: LP decay coming up, a suspension that ended, a
//! recording saved (or rescued after a crash), a backup that failed, a wished
//! skin that can be had, the weekly recap. Each kind
//! has its switch in Settings; a light check runs once an hour (disk only).

use crate::refresh::Shared;
use crate::views::{fail, CommandResult};
use leagueaccounts::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

pub enum Kind {
    /// Recordings rescued after a crash.
    Recovered(usize),
    /// A game was recorded (its name).
    RecordingSaved(String),
    Decay { account: String, days: i64 },
    BanEnded(String),
    BackupFailed,
    /// Games lost in a row today.
    LossStreak(u32),
    /// Wished skins: on sale, in the Mythic Shop, in Your Shop, or several at once.
    WishSale { skin: String, price: i64, normal: i64 },
    WishMythic { skin: String, account: Option<String>, price: i64 },
    WishYourShop { skin: String, account: String, price: i64 },
    WishMany(usize),
    /// An account's Mythic Shop has not been read for two weeks.
    CheckShop(String),
    /// The week's recap can be made; a click opens it.
    Recap,
    Test,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Prefs {
    decay: bool,
    ban: bool,
    recording: bool,
    /// Say something after this many losses in a row (0 = never).
    loss_streak: u8,
    /// Wished skins that can be had, and the reminder to look.
    wishlist: bool,
    /// When the streak last reported began, so it is reported once.
    loss_reported: u64,
    /// Decay warnings already shown: account and queue → the step shown (3 or 1 days).
    sent: HashMap<String, i64>,
    /// Suspensions seen while they ran: account → Unix ms of their end.
    bans: HashMap<String, u64>,
    /// Day (Unix days) a failed backup was last reported.
    backup_failed_day: u64,
    /// Weekday of the weekly recap reminder: 1 Monday to 7 Sunday, 0 off.
    recap_day: u8,
    /// The week (its Monday, Unix days) already reminded about.
    recap_reported: u64,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { decay: true, ban: true, recording: true, loss_streak: 0, wishlist: true, loss_reported: 0, sent: HashMap::new(), bans: HashMap::new(), backup_failed_day: 0, recap_day: 0, recap_reported: 0 }
    }
}

fn prefs_path() -> Option<PathBuf> {
    app_data_dir().ok().map(|directory| directory.join("notify.json"))
}

static PREFS: Mutex<Option<Prefs>> = Mutex::new(None);

fn prefs() -> Prefs {
    let mut cached = PREFS.lock().unwrap_or_else(|error| error.into_inner());
    cached.get_or_insert_with(|| prefs_path().and_then(|path| std::fs::read(path).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()).clone()
}

fn save(prefs: &Prefs) {
    if let Ok(mut cached) = PREFS.lock() {
        *cached = Some(prefs.clone());
    }
    if let (Some(path), Ok(body)) = (prefs_path(), serde_json::to_vec_pretty(prefs)) {
        let _ = std::fs::write(path, body);
    }
}

/// The notification texts in the interface language (the page sends them at
/// start and when the language changes); English until then.
static TEXTS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn text(key: &str, values: &[(&str, &str)]) -> String {
    let fallback = match key {
        "decayTitle" => "LP decay soon",
        "decayBody" => "{account}: {days} days left before LP decay. Play a ranked game to reset it.",
        "decayNowBody" => "{account}: LP decay has started. Play a ranked game to stop it.",
        "banTitle" => "Suspension ended",
        "banBody" => "{account} can play again.",
        "recordingTitle" => "Recording saved",
        "recoveredTitle" => "Recording recovered",
        "recoveredBody" => "{count} recording interrupted by a crash was repaired and is in your library.",
        "backupFailedTitle" => "Backup failed",
        "backupFailedBody" => "The accounts backup could not be written. Check the folder in Settings.",
        "wishTitle" => "Wished skin available",
        "wishSaleBody" => "{skin}: {price} RP instead of {normal} RP.",
        "wishMythicBody" => "{skin} is in the Mythic Shop on {account} for {price} Mythic Essence.",
        "wishFeaturedBody" => "{skin} is in the Mythic Shop for {price} Mythic Essence.",
        "wishYourBody" => "{skin} is in Your Shop on {account} for {price} RP.",
        "wishManyBody" => "{count} wished skins can be had now. See the wishlist.",
        "checkShopTitle" => "Check the Mythic Shop",
        "checkShopBody" => "Sign in to {account} to see its current Mythic Shop.",
        "recapTitle" => "Weekly recap",
        "recapBody" => "Your weekly recap is ready. Click to open it.",
        "testTitle" => "Notifications work",
        "testBody" => "This is how League Companion will tell you things.",
        _ => "",
    };
    let mut result = TEXTS.lock().ok().and_then(|texts| texts.as_ref().and_then(|texts| texts.get(key).cloned())).filter(|text| !text.is_empty()).unwrap_or_else(|| fallback.to_owned());
    for (name, value) in values {
        result = result.replace(&format!("{{{name}}}"), value);
    }
    result
}

/// The app's picture for Windows, kept in the cache folder (rewritten when the app's icon changes).
fn icon() -> Option<PathBuf> {
    const ICON: &[u8] = include_bytes!("../icons/128x128.png");
    let path = app_data_dir().ok()?.join("cache").join("toast-icon.png");
    if std::fs::read(&path).ok().as_deref() != Some(ICON) {
        std::fs::create_dir_all(path.parent()?).ok()?;
        std::fs::write(&path, ICON).ok()?;
    }
    Some(path)
}

pub fn wishlist_enabled() -> bool {
    prefs().wishlist
}

pub fn send(app: &AppHandle, kind: Kind) {
    let prefs = prefs();
    let (title, body) = match &kind {
        Kind::Recovered(count) => (text("recoveredTitle", &[]), text("recoveredBody", &[("count", &count.to_string())])),
        Kind::RecordingSaved(_) if !prefs.recording => return,
        Kind::RecordingSaved(name) => (text("recordingTitle", &[]), name.clone()),
        Kind::Decay { .. } if !prefs.decay => return,
        Kind::Decay { account, days } if *days <= 0 => (text("decayTitle", &[]), text("decayNowBody", &[("account", account)])),
        Kind::Decay { account, days } => (text("decayTitle", &[]), text("decayBody", &[("account", account), ("days", &days.to_string())])),
        Kind::BanEnded(_) if !prefs.ban => return,
        Kind::BanEnded(account) => (text("banTitle", &[]), text("banBody", &[("account", account)])),
        Kind::BackupFailed => (text("backupFailedTitle", &[]), text("backupFailedBody", &[])),
        Kind::LossStreak(count) => (text("lossTitle", &[]), text("lossBody", &[("count", &count.to_string())])),
        Kind::WishSale { .. } | Kind::WishMythic { .. } | Kind::WishYourShop { .. } | Kind::WishMany(_) | Kind::CheckShop(_) if !prefs.wishlist => return,
        Kind::WishSale { skin, price, normal } => (text("wishTitle", &[]), text("wishSaleBody", &[("price", &price.to_string()), ("normal", &normal.to_string()), ("skin", skin)])),
        Kind::WishMythic { skin, account: Some(account), price } => (text("wishTitle", &[]), text("wishMythicBody", &[("price", &price.to_string()), ("skin", skin), ("account", account)])),
        Kind::WishMythic { skin, account: None, price } => (text("wishTitle", &[]), text("wishFeaturedBody", &[("price", &price.to_string()), ("skin", skin)])),
        Kind::WishYourShop { skin, account, price } => (text("wishTitle", &[]), text("wishYourBody", &[("price", &price.to_string()), ("skin", skin), ("account", account)])),
        Kind::WishMany(count) => (text("wishTitle", &[]), text("wishManyBody", &[("count", &count.to_string())])),
        Kind::CheckShop(account) => (text("checkShopTitle", &[]), text("checkShopBody", &[("account", account)])),
        Kind::Recap if prefs.recap_day == 0 => return,
        Kind::Recap => (text("recapTitle", &[]), text("recapBody", &[])),
        Kind::Test => (text("testTitle", &[]), text("testBody", &[])),
    };
    let recap = matches!(kind, Kind::Recap);
    let app = app.clone();
    // Its own thread: Windows' notification service can take a moment.
    thread::spawn(move || {
        let _ = leagueaccounts::toast::show(&title, &body, icon().as_deref(), move || {
            crate::show_main(&app);
            if recap {
                let _ = app.emit("open-recap", ());
            }
        });
    });
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

/// Called after a game ends on this PC: says so once when the day's losses in
/// a row reach the number chosen in Settings.
pub fn loss_check(app: &AppHandle) {
    let limit = u32::from(prefs().loss_streak);
    if limit == 0 {
        return;
    }
    let shared = app.state::<Arc<Shared>>();
    let Some(accounts) = shared.manager.lock().ok().map(|manager| manager.accounts.clone()) else { return };
    let (lost, since) = leagueaccounts::daily::losing_streak_of(&accounts, now_ms());
    if lost < limit {
        return;
    }
    let mut state = prefs();
    if state.loss_reported == since {
        return;
    }
    state.loss_reported = since;
    save(&state);
    send(app, Kind::LossStreak(lost));
}

/// Once a week, on or after the chosen weekday (the app may not have been open
/// on it), when there are games to sum up.
fn recap_reminder(app: &AppHandle, accounts: &[leagueaccounts::models::Account], now: u64) {
    let chosen = u64::from(prefs().recap_day);
    if chosen == 0 {
        return;
    }
    let weekday = leagueaccounts::daily::weekday(now);
    let week = (leagueaccounts::daily::day_start(now) / 86_400_000).saturating_sub(weekday);
    if weekday + 1 < chosen || prefs().recap_reported == week || !leagueaccounts::recap::anything_to_show(accounts, now) {
        return;
    }
    let mut state = prefs();
    state.recap_reported = week;
    save(&state);
    send(app, Kind::Recap);
}

/// Decay warnings, ended suspensions, the weekly recap and the automatic backup. Reads files only.
fn check(app: &AppHandle, shared: &Shared) {
    let Some(accounts) = shared.manager.lock().ok().map(|manager| manager.accounts.clone()) else { return };
    let mut state = prefs();
    let before = (state.sent.clone(), state.bans.clone(), state.backup_failed_day);
    let now = now_ms();
    let label = |account_id: &str, region: &str| {
        accounts
            .iter()
            .find(|account| account.account_id == account_id && account.region == region)
            .map(|account| if account.name.is_empty() { account.account_id.clone() } else { account.name.clone() })
            .unwrap_or_default()
    };

    if state.decay {
        let decays = leagueaccounts::overview::decay(&accounts);
        let mut live = Vec::new();
        for decay in &decays {
            let key = format!("{}:{}:{}", decay.region, decay.account_id, decay.queue);
            let left = decay.left(now);
            if left > 3 {
                continue;
            }
            live.push(key.clone());
            // Once at three days, once more on the last day.
            let step = if left <= 1 { 1 } else { 3 };
            if state.sent.get(&key).is_none_or(|shown| *shown > step) {
                state.sent.insert(key, step);
                send(app, Kind::Decay { account: label(&decay.account_id, &decay.region), days: left });
            }
        }
        state.sent.retain(|key, _| live.contains(key));
    }

    for account in &accounts {
        let key = format!("{}:{}", account.region, account.account_id);
        match account.ban.and_then(|ban| ban.until) {
            Some(until) if until > now => {
                state.bans.insert(key, until);
            }
            // Seen running before, over now.
            Some(until) if state.bans.get(&key) == Some(&until) => {
                state.bans.remove(&key);
                send(app, Kind::BanEnded(label(&account.account_id, &account.region)));
            }
            _ => {
                state.bans.remove(&key);
            }
        }
    }

    crate::collection::remind(app, &accounts);
    recap_reminder(app, &accounts, now);

    if leagueaccounts::backup::due() {
        let exported = shared.manager.lock().ok().and_then(|mut manager| manager.export_accounts().ok());
        let written = exported.is_some_and(|json| leagueaccounts::backup::write(&json).is_ok());
        let day = now / 86_400_000;
        if !written && state.backup_failed_day != day {
            state.backup_failed_day = day;
            send(app, Kind::BackupFailed);
        }
    }

    if before != (state.sent.clone(), state.bans.clone(), state.backup_failed_day) {
        // Switches may have changed meanwhile: only the bookkeeping is written.
        let mut current = prefs();
        current.sent = state.sent;
        current.bans = state.bans;
        current.backup_failed_day = state.backup_failed_day;
        save(&current);
    }
}

pub fn spawn(app: AppHandle, shared: Arc<Shared>) {
    thread::spawn(move || {
        // After startup settles (the page has sent its texts by then).
        thread::sleep(Duration::from_secs(40));
        loop {
            check(&app, &shared);
            thread::sleep(Duration::from_secs(3600));
        }
    });
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyView {
    decay: bool,
    ban: bool,
    recording: bool,
    #[serde(default)]
    loss_streak: u8,
    #[serde(default = "on")]
    wishlist: bool,
    #[serde(default)]
    recap_day: u8,
}

fn on() -> bool {
    true
}

#[tauri::command]
pub async fn notify_prefs() -> CommandResult<NotifyView> {
    let prefs = prefs();
    Ok(NotifyView { decay: prefs.decay, ban: prefs.ban, recording: prefs.recording, loss_streak: prefs.loss_streak, wishlist: prefs.wishlist, recap_day: prefs.recap_day })
}

#[tauri::command]
pub async fn set_notify_prefs(view: NotifyView) -> CommandResult<NotifyView> {
    let mut prefs = prefs();
    prefs.decay = view.decay;
    prefs.ban = view.ban;
    prefs.recording = view.recording;
    prefs.loss_streak = view.loss_streak.min(10);
    prefs.wishlist = view.wishlist;
    prefs.recap_day = view.recap_day.min(7);
    save(&prefs);
    Ok(view)
}

#[tauri::command]
pub async fn set_notify_texts(texts: HashMap<String, String>) -> CommandResult<()> {
    let texts: HashMap<String, String> = texts.into_iter().filter(|(key, value)| key.len() <= 40 && value.chars().count() <= 400).take(40).collect();
    *TEXTS.lock().map_err(|_| fail("operation_failed"))? = Some(texts);
    Ok(())
}

#[tauri::command]
pub async fn test_notification(app: AppHandle) -> CommandResult<()> {
    send(&app, Kind::Test);
    Ok(())
}
