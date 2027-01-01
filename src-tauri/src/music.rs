//! Music player commands (Settings › Music, off by default), the `lamusic`
//! scheme for cover pictures (`http://lamusic.localhost/thumb/<id>/<hi|lo>`)
//! and the sound wave meter. Work is in `leagueaccounts::music`; the sound
//! itself plays in the page (YouTube's embedded player).

use crate::views::{fail, CommandResult};
use leagueaccounts::music::{self, CacheInfo, Library, Prefs, Track};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

async fn run<T: Send + 'static>(work: impl FnOnce() -> Result<T, &'static str> + Send + 'static) -> CommandResult<T> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|_| fail("operation_failed"))?.map_err(fail)
}

/// Everything but the settings needs the feature turned on.
fn enabled() -> Result<(), &'static str> {
    if music::prefs().enabled {
        Ok(())
    } else {
        Err("music_off")
    }
}

#[tauri::command]
pub async fn music_prefs() -> CommandResult<Prefs> {
    run(|| Ok(music::prefs())).await
}

#[tauri::command]
pub async fn set_music_prefs(app: AppHandle, prefs: Prefs) -> CommandResult<Prefs> {
    let saved = run(move || {
        // The overlay's place is set by dragging it, never by the settings page.
        let stored = music::prefs();
        let mut prefs = prefs;
        prefs.overlay.x = stored.overlay.x;
        prefs.overlay.y = stored.overlay.y;
        // MP3 settings have their own command.
        prefs.mp3 = stored.mp3;
        music::set_prefs(prefs)
    })
    .await?;
    if !saved.enabled {
        set_wave(&app, false);
    }
    crate::refresh_tray(&app);
    crate::overlay::sync(&app);
    #[cfg(windows)]
    gentle::apply(&app);
    Ok(saved)
}

/// Gentle downloads. YouTube's player fetches a song in bursts (measured
/// 0.6-1.1 MB within one second, 5 MB in the first 30 s), which floods a slow
/// line: packet loss and ping spikes in game at every song change. The
/// player's frame gets a DevTools network rule that caps only YouTube's media
/// server (googlevideo; the player's scripts load at full speed). The player
/// then streams evenly and picks a lighter stream: at 256 kbit/s it plays
/// without breaks and used 0.9 MB in 30 s. Our own WebView only: nothing
/// is bypassed, YouTube just sees a slower line.
#[cfg(windows)]
pub mod gentle {
    use serde_json::{json, Value};
    use std::sync::Mutex;
    use tauri::{AppHandle, Manager, WebviewWindow};
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2DevToolsProtocolEventReceivedEventArgs, ICoreWebView2_11};
    use webview2_com::{take_pwstr, CallDevToolsProtocolMethodCompletedHandler, DevToolsProtocolEventReceivedEventHandler};
    use windows_core::{Interface, HSTRING, PWSTR};

    /// DevTools sessions of the frames in the main window (the player's frame).
    static SESSIONS: Mutex<Vec<String>> = Mutex::new(Vec::new());

    /// kbit/s, 0 = no cap (also while the player is off).
    fn speed() -> u32 {
        let prefs = leagueaccounts::music::prefs();
        if prefs.enabled {
            prefs.speed
        } else {
            0
        }
    }

    fn call(core: &ICoreWebView2, session: Option<&str>, method: &str, params: &str, done: impl FnOnce(bool) + 'static) {
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |result, _| {
            done(result.is_ok());
            Ok(())
        }));
        // SAFETY: COM calls on the WebView's own thread (inside with_webview or
        // its event handlers); the strings live until the call returns.
        unsafe {
            let _ = match session {
                Some(session) => match core.cast::<ICoreWebView2_11>() {
                    Ok(core) => core.CallDevToolsProtocolMethodForSession(&HSTRING::from(session), &HSTRING::from(method), &HSTRING::from(params), &handler),
                    Err(_) => return,
                },
                None => core.CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params), &handler),
            };
        }
    }

    /// Sets the current cap on one frame's session.
    fn limit(core: &ICoreWebView2, session: &str) {
        let kbps = speed();
        let bytes = f64::from(kbps) * 125.0;
        let rules = if kbps == 0 {
            json!([])
        } else {
            json!([{ "urlPattern": "*://*.googlevideo.com/*", "latency": 0, "downloadThroughput": bytes, "uploadThroughput": -1 }])
        };
        let params = json!({ "offline": false, "matchedNetworkConditions": rules }).to_string();
        let fallback = (core.clone(), session.to_owned());
        call(core, Some(session), "Network.enable", "{}", |_| {});
        call(core, Some(session), "Network.emulateNetworkConditionsByRule", &params, move |ok| {
            // WebView2 runtimes older than the rules API: cap the whole frame.
            if !ok {
                let (core, session) = fallback;
                let whole = json!({ "offline": false, "latency": 0, "downloadThroughput": if kbps == 0 { -1.0 } else { bytes }, "uploadThroughput": -1 });
                call(&core, Some(&session), "Network.emulateNetworkConditions", &whole.to_string(), |_| {});
            }
        });
    }

    fn params(args: Option<ICoreWebView2DevToolsProtocolEventReceivedEventArgs>) -> Value {
        let Some(args) = args else { return Value::Null };
        let mut text = PWSTR::null();
        // SAFETY: the string is owned by us after the call and freed by take_pwstr.
        if unsafe { args.ParameterObjectAsJson(&mut text) }.is_err() {
            return Value::Null;
        }
        serde_json::from_str(&take_pwstr(text)).unwrap_or(Value::Null)
    }

    fn listen(core: &ICoreWebView2, event: &str, attached: bool) {
        let owner = core.clone();
        let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
            let params = params(args);
            let Some(session) = params["sessionId"].as_str() else { return Ok(()) };
            let mut sessions = SESSIONS.lock().unwrap_or_else(|poison| poison.into_inner());
            if !attached {
                sessions.retain(|known| known != session);
            } else if params["targetInfo"]["type"] == "iframe" {
                sessions.push(session.to_owned());
                limit(&owner, session);
            }
            Ok(())
        }));
        let mut token = 0i64;
        // SAFETY: WebView thread; the receiver keeps the handler alive.
        unsafe {
            if let Ok(receiver) = core.GetDevToolsProtocolEventReceiver(&HSTRING::from(event)) {
                let _ = receiver.add_DevToolsProtocolEventReceived(&handler, &mut token);
            }
        }
    }

    /// Main window at start: every frame it opens (the player) gets the cap.
    pub fn setup(window: &WebviewWindow) {
        let _ = window.with_webview(|webview| {
            // SAFETY: WebView thread.
            let Ok(core) = (unsafe { webview.controller().CoreWebView2() }) else { return };
            listen(&core, "Target.attachedToTarget", true);
            listen(&core, "Target.detachedFromTarget", false);
            call(&core, None, "Target.setAutoAttach", r#"{"autoAttach":true,"waitForDebuggerOnStart":false,"flatten":true}"#, |_| {});
        });
    }

    /// The setting changed: new cap on the open player frame.
    pub fn apply(app: &AppHandle) {
        let Some(window) = app.get_webview_window("main") else { return };
        let _ = window.with_webview(|webview| {
            // SAFETY: WebView thread.
            let Ok(core) = (unsafe { webview.controller().CoreWebView2() }) else { return };
            let sessions = SESSIONS.lock().unwrap_or_else(|poison| poison.into_inner()).clone();
            for session in sessions {
                limit(&core, &session);
            }
        });
    }
}

/// The length of a song, learned by the player, saved where it was unknown.
#[tauri::command]
pub async fn music_set_duration(id: String, seconds: u32) -> CommandResult<()> {
    run(move || {
        music::remember_duration(&id, seconds);
        Ok(())
    })
    .await
}

/// The running wave meter's stop flag, and the windows that asked for it
/// (the music page "main", the tray player "tray-player").
static WAVE: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);
static WAVE_USERS: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// Start or stop the sound wave meter (`music-wave` events, 48 levels ~30/s)
/// for the calling window. It runs while at least one window wants it.
#[tauri::command]
pub fn music_wave(app: AppHandle, window: tauri::Window, on: bool) {
    wave_user(&app, window.label(), on && music::prefs().enabled);
}

fn wave_user(app: &AppHandle, label: &str, on: bool) {
    let any = {
        let mut users = WAVE_USERS.lock().unwrap_or_else(|poison| poison.into_inner());
        let users = users.get_or_insert_with(HashSet::new);
        if on {
            users.insert(label.to_owned());
        } else {
            users.remove(label);
        }
        !users.is_empty()
    };
    set_wave(app, any);
}

pub fn set_wave(app: &AppHandle, on: bool) {
    let mut running = WAVE.lock().unwrap_or_else(|poison| poison.into_inner());
    if !on {
        if let Some(stop) = running.take() {
            stop.store(true, Ordering::Relaxed);
        }
        if !music::prefs().enabled {
            if let Some(users) = WAVE_USERS.lock().unwrap_or_else(|poison| poison.into_inner()).as_mut() {
                users.clear();
            }
        }
        return;
    }
    if running.is_some() {
        return;
    }
    let stop = Arc::new(AtomicBool::new(false));
    *running = Some(Arc::clone(&stop));
    let app = app.clone();
    std::thread::spawn(move || {
        let flag = Arc::clone(&stop);
        leagueaccounts::music_wave::run(stop, |levels| {
            let _ = app.emit("music-wave", levels);
        });
        // Ended by itself (no sound device): forget it so it can start again.
        let mut running = WAVE.lock().unwrap_or_else(|poison| poison.into_inner());
        if running.as_ref().is_some_and(|current| Arc::ptr_eq(current, &flag)) {
            *running = None;
        }
    });
}

// ---------------------------------------------------------------- tray player

/// The song in the player, told by the page (None = nothing loaded).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NowPlaying {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub playing: bool,
    /// Seconds into the song when `at` (Unix ms) was set.
    pub time: f64,
    pub duration: f64,
    /// 0-100 (0 when muted): the tray wave lifts quiet sound back up.
    pub volume: f64,
    #[serde(default)]
    pub at: u64,
}

static NOW: Mutex<Option<NowPlaying>> = Mutex::new(None);
/// When the tray player last closed (a click on the tray icon closes it by
/// taking the focus; that same click must not open it again).
static TRAY_CLOSED: AtomicU64 = AtomicU64::new(0);
pub const TRAY_PLAYER: &str = "tray-player";
const TRAY_SIZE: (f64, f64) = (344.0, 230.0);

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

/// A song is loaded: right-click on the tray opens the tray player instead of the menu.
pub fn has_song() -> bool {
    music::prefs().enabled && NOW.lock().map(|now| now.is_some()).unwrap_or(false)
}

/// Music was started since the app opened. The song restored from the last
/// run sits paused in the player and does not count.
static PLAYED: AtomicBool = AtomicBool::new(false);

pub fn played() -> bool {
    PLAYED.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn music_now_playing(app: AppHandle, now: Option<NowPlaying>) {
    let had = has_song();
    let first_play = now.as_ref().is_some_and(|now| now.playing) && !PLAYED.swap(true, Ordering::Relaxed);
    let now = now.map(|mut now| {
        now.at = now_ms();
        now
    });
    *NOW.lock().unwrap_or_else(|poison| poison.into_inner()) = now.clone();
    if had != has_song() {
        crate::refresh_tray(&app);
        crate::overlay::sync(&app);
    } else if first_play {
        crate::overlay::sync(&app);
    }
    if app.get_webview_window(crate::overlay::LABEL).is_some() {
        let _ = app.emit_to(crate::overlay::LABEL, "music-now", now.clone());
    }
    if app.get_webview_window(TRAY_PLAYER).is_some() {
        let _ = app.emit_to(TRAY_PLAYER, "music-now", now);
    }
}

#[tauri::command]
pub fn music_now() -> Option<NowPlaying> {
    NOW.lock().ok().and_then(|now| now.clone())
}

/// Sends a button or key of the music controls to the page that plays the
/// music. Starting, pausing or skipping first wakes the page when the window
/// sits in the tray (a hidden page cannot load a song).
pub fn control(app: &AppHandle, action: &str) {
    if matches!(action, "toggle" | "next" | "previous") {
        crate::wake_page(app);
    }
    let _ = app.emit_to("main", "music-control", action);
}

/// The page tells that the song started or paused: a page woken for it sleeps again.
#[tauri::command]
pub fn music_settled(app: AppHandle) {
    crate::settle_page(&app);
}

/// Buttons of the tray player.
#[tauri::command]
pub fn music_tray(app: AppHandle, action: String) {
    match action.as_str() {
        "toggle" | "next" | "previous" | "mute" => control(&app, &action),
        // "volume:0".."volume:100" from the tray player's slider.
        volume if volume.strip_prefix("volume:").and_then(|value| value.parse::<u8>().ok()).is_some_and(|value| value <= 100) => {
            control(&app, &action)
        }
        "open" => {
            close_tray_player(&app);
            crate::show_main(&app);
        }
        "quit" => crate::quit(&app),
        _ => close_tray_player(&app),
    }
}

fn close_tray_player(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(TRAY_PLAYER) {
        let _ = window.close();
    }
}

/// Right-click on the tray icon while a song is loaded: a small player above
/// the cursor. It is made now and destroyed when it loses focus, so it costs
/// nothing the rest of the time.
pub fn open_tray_player(app: &AppHandle, x: f64, y: f64) {
    if app.get_webview_window(TRAY_PLAYER).is_some() {
        close_tray_player(app);
        return;
    }
    if now_ms().saturating_sub(TRAY_CLOSED.load(Ordering::Relaxed)) < 400 {
        return;
    }
    let app = app.clone();
    // Built off the event loop thread (creating a webview there can stall it).
    std::thread::spawn(move || {
        let Ok(window) = tauri::WebviewWindowBuilder::new(&app, TRAY_PLAYER, tauri::WebviewUrl::App("tray.html".into()))
            .title("League Companion")
            .inner_size(TRAY_SIZE.0, TRAY_SIZE.1)
            .resizable(false)
            .decorations(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .visible(false)
            .shadow(true)
            .background_color(tauri::window::Color(22, 22, 24, 255))
            .build()
        else {
            return;
        };
        // Bottom-right corner at the cursor, inside the screen's free area.
        if let Ok(Some(monitor)) = app.monitor_from_point(x, y) {
            let scale = monitor.scale_factor();
            let (width, height) = ((TRAY_SIZE.0 * scale) as i32, (TRAY_SIZE.1 * scale) as i32);
            let area = monitor.work_area();
            let (left, top) = (area.position.x, area.position.y);
            let (right, bottom) = (left + area.size.width as i32, top + area.size.height as i32);
            let px = (x as i32 - width).clamp(left + 8, (right - width - 8).max(left + 8));
            let py = (y as i32 - height - 12).clamp(top + 8, (bottom - height - 8).max(top + 8));
            let _ = window.set_position(tauri::PhysicalPosition::new(px, py));
        }
        crate::round_corners(&window);
        let handle = app.clone();
        let target = window.clone();
        window.on_window_event(move |event| match event {
            tauri::WindowEvent::Focused(false) => {
                let _ = target.close();
            }
            tauri::WindowEvent::Destroyed => {
                TRAY_CLOSED.store(now_ms(), Ordering::Relaxed);
                wave_user(&handle, TRAY_PLAYER, false);
            }
            _ => {}
        });
        let _ = window.show();
        let _ = window.set_focus();
    });
}

#[tauri::command]
pub async fn music_library() -> CommandResult<Library> {
    run(|| enabled().map(|()| music::library())).await
}

#[tauri::command]
pub async fn music_create_playlist(name: String) -> CommandResult<Library> {
    run(move || enabled().and_then(|()| music::create_playlist(&name))).await
}

#[tauri::command]
pub async fn music_rename_playlist(id: String, name: String) -> CommandResult<Library> {
    run(move || enabled().and_then(|()| music::rename_playlist(&id, &name))).await
}

/// Pick a picture for the playlist's cover. `None` = nothing picked.
#[tauri::command]
pub async fn music_set_cover(window: tauri::WebviewWindow, id: String, title: String) -> CommandResult<Option<Library>> {
    run(enabled).await?;
    let picked = crate::views::file_dialog(window, move |dialog| {
        dialog.set_title(title).add_filter("Pictures", &["png", "jpg", "jpeg", "webp", "gif"]).pick_file()
    })
    .await?;
    let Some(path) = picked else {
        return Ok(None);
    };
    run(move || music::set_cover(&id, &path).map(Some)).await
}

#[tauri::command]
pub async fn music_clear_cover(id: String) -> CommandResult<Library> {
    run(move || enabled().and_then(|()| music::clear_cover(&id))).await
}

#[tauri::command]
pub async fn music_delete_playlist(id: String) -> CommandResult<Library> {
    run(move || enabled().and_then(|()| music::delete_playlist(&id))).await
}

/// A playlist read from YouTube or Deezer, and the Deezer songs that were
/// not found on YouTube ("Artist - Title").
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    library: Library,
    missed: Vec<String>,
    /// Spotify showed only the first 100 songs of the playlist.
    cut: bool,
}

/// Progress of a Deezer import: songs looked up on YouTube so far.
fn import_progress(app: AppHandle) -> impl Fn(usize, usize) + Sync {
    move |done, total| {
        let _ = app.emit("music-import-progress", serde_json::json!({ "done": done, "total": total }));
    }
}

#[tauri::command]
pub async fn music_import_playlist(app: AppHandle, link: String, name: Option<String>) -> CommandResult<Imported> {
    run(move || {
        enabled()?;
        let progress = import_progress(app);
        music::import_playlist(&link, name.as_deref().unwrap_or(""), &progress).map(|(library, missed, cut)| Imported { library, missed, cut })
    })
    .await
}

#[tauri::command]
pub async fn music_sync_playlist(app: AppHandle, id: String) -> CommandResult<Imported> {
    run(move || {
        enabled()?;
        let progress = import_progress(app);
        music::sync_playlist(&id, &progress).map(|(library, missed, cut)| Imported { library, missed, cut })
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Added {
    library: Library,
    added: usize,
}

/// Songs added from a pasted list, and the lines not found.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddedList {
    library: Library,
    added: usize,
    missed: Vec<String>,
}

#[tauri::command]
pub async fn music_add_list(app: AppHandle, id: String, input: String) -> CommandResult<AddedList> {
    run(move || {
        enabled()?;
        let progress = import_progress(app);
        music::add_list(&id, &input, &progress).map(|(library, missed, added)| AddedList { library, added, missed })
    })
    .await
}

#[tauri::command]
pub async fn music_add_links(id: String, input: String) -> CommandResult<Added> {
    run(move || enabled().and_then(|()| music::add_links(&id, &input)).map(|(library, added)| Added { library, added })).await
}

#[tauri::command]
pub async fn music_add_tracks(id: String, tracks: Vec<Track>) -> CommandResult<Library> {
    run(move || enabled().and_then(|()| music::add_tracks(&id, tracks))).await
}

#[tauri::command]
pub async fn music_remove_track(id: String, index: usize) -> CommandResult<Library> {
    run(move || enabled().and_then(|()| music::remove_track(&id, index))).await
}

#[tauri::command]
pub async fn music_move_track(id: String, from: usize, to: usize) -> CommandResult<Library> {
    run(move || enabled().and_then(|()| music::move_track(&id, from, to))).await
}

#[tauri::command]
pub async fn music_search(query: String) -> CommandResult<Vec<Track>> {
    run(move || enabled().and_then(|()| music::search(&query))).await
}

#[tauri::command]
pub async fn music_cache() -> CommandResult<CacheInfo> {
    run(|| Ok(music::cache_info())).await
}

#[tauri::command]
pub async fn music_clear_cache() -> CommandResult<CacheInfo> {
    run(|| Ok(music::clear_cache())).await
}

/// Answer for `http://lamusic.localhost/...`.
pub fn serve(path: &str) -> tauri::http::Response<Vec<u8>> {
    let empty = |status: u16| {
        tauri::http::Response::builder()
            .status(status)
            .header("Access-Control-Allow-Origin", "*")
            .body(Vec::new())
            .unwrap_or_default()
    };
    if !music::prefs().enabled {
        return empty(404);
    }
    let mut parts = path.trim_start_matches('/').split('/');
    match (parts.next(), parts.next(), parts.next()) {
        (Some("cover"), Some(name), _) => match music::cover_file(name) {
            Some((bytes, kind)) => tauri::http::Response::builder()
                .header("Content-Type", kind)
                .header("Access-Control-Allow-Origin", "*")
                .header("Cache-Control", "max-age=31536000")
                .body(bytes)
                .unwrap_or_default(),
            None => empty(404),
        },
        (Some("thumb"), Some(id), size) => match music::thumb(id, size.unwrap_or("lo")) {
            Some(bytes) => tauri::http::Response::builder()
                .header("Content-Type", "image/jpeg")
                // The page reads the cover's colours (canvas), so it must be allowed to.
                .header("Access-Control-Allow-Origin", "*")
                .header("Cache-Control", "max-age=604800")
                .body(bytes)
                .unwrap_or_default(),
            None => empty(404),
        },
        _ => empty(404),
    }
}

// ---------------------------------------------------------------- MP3 files

/// Songs waiting to be saved as MP3, one at a time in its own thread.
struct SaveJob {
    track: Track,
    /// The playlist's name ("" = a search result): the album tag and a folder.
    album: String,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveStatus {
    /// The song being saved now.
    current: Option<Track>,
    /// 0 = downloading, 1 = making the MP3.
    step: u8,
    /// 0..1 of the current step.
    share: f64,
    queued: usize,
    /// Ids of the songs waiting, in order.
    queue: Vec<String>,
    done: usize,
    failed: usize,
    /// Ids of the songs that could not be saved since the queue started.
    failed_ids: Vec<String>,
    /// The queue is being worked on (done and failed count from its start).
    running: bool,
    /// The last error code, for a failed song.
    error: String,
    /// The folder of the last saved song.
    folder: String,
}

static SAVE_QUEUE: Mutex<Vec<SaveJob>> = Mutex::new(Vec::new());
static SAVE_STATUS: Mutex<Option<SaveStatus>> = Mutex::new(None);
static SAVE_CANCEL: AtomicBool = AtomicBool::new(false);
static SAVE_EMITTED: AtomicU64 = AtomicU64::new(0);

fn save_status() -> SaveStatus {
    SAVE_STATUS.lock().map(|status| status.clone().unwrap_or_default()).unwrap_or_default()
}

fn update_status(app: &AppHandle, force: bool, change: impl FnOnce(&mut SaveStatus)) {
    let status = {
        let mut guard = SAVE_STATUS.lock().unwrap_or_else(|poison| poison.into_inner());
        let status = guard.get_or_insert_with(SaveStatus::default);
        change(status);
        status.queue = SAVE_QUEUE.lock().map(|queue| queue.iter().map(|job| job.track.id.clone()).collect()).unwrap_or_default();
        status.queued = status.queue.len();
        status.clone()
    };
    // A few updates a second at most.
    let now = now_ms();
    if !force && now.saturating_sub(SAVE_EMITTED.load(Ordering::Relaxed)) < 250 {
        return;
    }
    SAVE_EMITTED.store(now, Ordering::Relaxed);
    let _ = app.emit_to("main", "music-save", status);
}

/// The folder a song of `album` goes to.
fn save_folder(album: &str) -> std::path::PathBuf {
    let root = music::prefs().mp3.root();
    let name: String = album
        .chars()
        .map(|character| if matches!(character, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || character.is_control() { ' ' } else { character })
        .collect();
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let name = name.trim_end_matches(['.', ' ']);
    if name.is_empty() {
        root
    } else {
        root.join(name)
    }
}

fn save_worker(app: AppHandle) {
    loop {
        let job = {
            let mut queue = SAVE_QUEUE.lock().unwrap_or_else(|poison| poison.into_inner());
            if queue.is_empty() {
                None
            } else {
                Some(queue.remove(0))
            }
        };
        let Some(job) = job else {
            update_status(&app, true, |status| {
                status.current = None;
                status.running = false;
            });
            return;
        };
        SAVE_CANCEL.store(false, Ordering::Relaxed);
        update_status(&app, true, |status| {
            status.current = Some(job.track.clone());
            status.step = 0;
            status.share = 0.0;
        });
        let folder = save_folder(&job.album);
        let quality = music::prefs().mp3.quality;
        let result = music::mp3::save(&job.track, &job.album, &folder, quality, &SAVE_CANCEL, &|step, share| {
            update_status(&app, false, |status| {
                status.step = step;
                status.share = share;
            });
        });
        update_status(&app, true, |status| match &result {
            Ok(_) => {
                status.done += 1;
                status.folder = folder.display().to_string();
            }
            Err("cancelled") => {}
            Err(code) => {
                status.failed += 1;
                status.failed_ids.push(job.track.id.clone());
                status.error = (*code).to_owned();
            }
        });
    }
}

/// Adds songs to the save queue (songs already waiting are not added twice).
#[tauri::command]
pub async fn music_save(app: AppHandle, tracks: Vec<Track>, album: String) -> CommandResult<SaveStatus> {
    enabled().map_err(fail)?;
    let start = {
        let mut queue = SAVE_QUEUE.lock().map_err(|_| fail("operation_failed"))?;
        let current = save_status().current.map(|track| track.id);
        for track in tracks.into_iter().filter(|track| music::valid_id(&track.id)) {
            if current.as_deref() != Some(&track.id) && !queue.iter().any(|job| job.track.id == track.id) {
                queue.push(SaveJob { track, album: album.clone() });
            }
        }
        let mut status = SAVE_STATUS.lock().map_err(|_| fail("operation_failed"))?;
        let status = status.get_or_insert_with(SaveStatus::default);
        let start = !status.running && !queue.is_empty();
        if start {
            *status = SaveStatus { running: true, ..SaveStatus::default() };
        } else {
            // Tried again: no longer counted as failed.
            status.failed_ids.retain(|id| !queue.iter().any(|job| &job.track.id == id));
        }
        start
    };
    if start {
        let app = app.clone();
        std::thread::spawn(move || save_worker(app));
    }
    update_status(&app, true, |_| {});
    Ok(save_status())
}

#[tauri::command]
pub fn music_save_status() -> SaveStatus {
    save_status()
}

/// Stops the song being saved and empties the queue.
#[tauri::command]
pub fn music_save_cancel(app: AppHandle) {
    if let Ok(mut queue) = SAVE_QUEUE.lock() {
        queue.clear();
    }
    SAVE_CANCEL.store(true, Ordering::Relaxed);
    update_status(&app, true, |_| {});
}

/// Which of these songs already have an MP3 file.
#[tauri::command]
pub async fn music_saved(tracks: Vec<Track>, album: String) -> CommandResult<Vec<String>> {
    run(move || {
        let folder = save_folder(&album);
        Ok(tracks
            .into_iter()
            .filter(|track| folder.join(format!("{}.mp3", music::mp3::file_name(track))).is_file())
            .map(|track| track.id)
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn set_music_mp3(folder: String, quality: u32) -> CommandResult<Prefs> {
    run(move || {
        let mut prefs = music::prefs();
        prefs.mp3.folder = folder.trim().to_owned();
        prefs.mp3.quality = quality;
        music::set_prefs(prefs)
    })
    .await
}

/// The folder actually used for MP3 files.
#[tauri::command]
pub fn music_mp3_root() -> String {
    music::prefs().mp3.root().display().to_string()
}

#[tauri::command]
pub async fn pick_music_folder(window: tauri::WebviewWindow, title: String) -> CommandResult<Option<String>> {
    crate::views::file_dialog(window, move |dialog| dialog.set_title(title).pick_folder().map(|path| path.display().to_string())).await
}

/// Opens the MP3 folder (or a playlist's folder inside it) in Explorer.
#[tauri::command]
pub fn open_music_folder(album: String) -> CommandResult<()> {
    let folder = save_folder(&album);
    let folder = if folder.is_dir() { folder } else { music::prefs().mp3.root() };
    std::fs::create_dir_all(&folder).map_err(|_| fail("file_write"))?;
    std::process::Command::new("explorer.exe").arg(&folder).spawn().map(|_| ()).map_err(|_| fail("browser"))
}
