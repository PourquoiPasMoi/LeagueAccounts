//! Music overlay (Settings › Music, off by default): a small now playing box
//! of our own, kept above other programs, as OBS "now playing" widgets are.
//! It is a normal top-most window: nothing is drawn inside a game and no
//! game process is touched, so it shows over windowed and borderless games,
//! not over exclusive full screen.
//!
//! Locked (the usual state) the mouse goes through it. The "move and click"
//! key unlocks it: it can then be dragged and its buttons work, without
//! taking the keyboard from the program in front.
//!
//! The window exists only while it is shown (a song is loaded, or it is
//! unlocked), so it costs nothing the rest of the time.

use leagueaccounts::music;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewWindow};

pub const LABEL: &str = "music-overlay";
/// The window is never narrower than the buttons shown on the box while
/// it is unlocked (the cover design grows to this width then).
const ROW: f64 = 260.0;

/// Numbers of the overlay's keys in the global key watcher (0 = bookmark).
const KEY_INTERACT: u32 = 1;
const KEY_SHOW: u32 = 2;
const KEY_TOGGLE: u32 = 3;
const KEY_NEXT: u32 = 4;
const KEY_PREVIOUS: u32 = 5;
const KEY_VOLUME_UP: u32 = 6;
const KEY_VOLUME_DOWN: u32 = 7;

/// Hidden with its key until the key is pressed again (not saved).
static HIDDEN: AtomicBool = AtomicBool::new(false);
static UNLOCKED: AtomicBool = AtomicBool::new(false);
/// Asked for with one of its keys since the app opened. Until then, or until
/// music is started, the song restored from the last run does not show it.
static ASKED: AtomicBool = AtomicBool::new(false);
static CREATING: AtomicBool = AtomicBool::new(false);
/// The window's corner when a drag began.
/// The box was dragged since its corner was last saved.
static MOVED: AtomicBool = AtomicBool::new(false);
static DRAG: Mutex<Option<(i32, i32)>> = Mutex::new(None);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    design: String,
    opacity: u8,
    unlocked: bool,
}

fn state(overlay: &music::Overlay) -> State {
    State { design: overlay.design.clone(), opacity: overlay.opacity, unlocked: UNLOCKED.load(Ordering::Relaxed) }
}

/// The box's size for a design, in CSS pixels.
fn size(design: &str) -> (f64, f64) {
    match design {
        "bar" => (280.0, 46.0),
        "card" => (260.0, 64.0),
        "cover" => (64.0, 64.0),
        _ => (260.0, 38.0),
    }
}

/// The keys the watcher should listen to right now.
pub fn keys() -> Vec<(u32, String)> {
    let prefs = music::prefs();
    if !prefs.enabled || !prefs.overlay.enabled {
        return Vec::new();
    }
    let overlay = prefs.overlay;
    [
        (KEY_INTERACT, overlay.key_interact),
        (KEY_SHOW, overlay.key_show),
        (KEY_TOGGLE, overlay.key_toggle),
        (KEY_NEXT, overlay.key_next),
        (KEY_PREVIOUS, overlay.key_previous),
        (KEY_VOLUME_UP, overlay.key_volume_up),
        (KEY_VOLUME_DOWN, overlay.key_volume_down),
    ]
    .into_iter()
    .filter(|(_, key)| !key.is_empty())
    .collect()
}

/// One of the overlay's keys was pressed.
pub fn key(app: &AppHandle, id: u32) {
    match id {
        KEY_INTERACT => {
            let unlocked = !UNLOCKED.load(Ordering::Relaxed);
            UNLOCKED.store(unlocked, Ordering::Relaxed);
            if unlocked {
                HIDDEN.store(false, Ordering::Relaxed);
                ASKED.store(true, Ordering::Relaxed);
            }
            sync(app);
        }
        KEY_SHOW => {
            // Not shown yet in this run: the first press shows it.
            let waiting = !ASKED.swap(true, Ordering::Relaxed) && !crate::music::played();
            let hidden = !waiting && !HIDDEN.load(Ordering::Relaxed);
            HIDDEN.store(hidden, Ordering::Relaxed);
            if hidden {
                UNLOCKED.store(false, Ordering::Relaxed);
            }
            sync(app);
        }
        KEY_TOGGLE | KEY_NEXT | KEY_PREVIOUS | KEY_VOLUME_UP | KEY_VOLUME_DOWN => {
            let action = match id {
                KEY_TOGGLE => "toggle",
                KEY_NEXT => "next",
                KEY_PREVIOUS => "previous",
                KEY_VOLUME_UP => "volumeUp",
                _ => "volumeDown",
            };
            crate::music::control(app, action);
        }
        _ => {}
    }
}

/// Bring the window in line with the settings and the player: make it, close
/// it, lock or unlock it, resize it for the design.
pub fn sync(app: &AppHandle) {
    let prefs = music::prefs();
    let overlay = prefs.overlay;
    if !prefs.enabled || !overlay.enabled {
        UNLOCKED.store(false, Ordering::Relaxed);
        HIDDEN.store(false, Ordering::Relaxed);
    }
    let unlocked = UNLOCKED.load(Ordering::Relaxed);
    let started = crate::music::played() || ASKED.load(Ordering::Relaxed);
    let wanted = prefs.enabled && overlay.enabled && !HIDDEN.load(Ordering::Relaxed) && (unlocked || (started && crate::music::has_song()));
    let Some(window) = app.get_webview_window(LABEL) else {
        if wanted && !CREATING.swap(true, Ordering::SeqCst) {
            let app = app.clone();
            // Built off the event loop thread (creating a webview there can stall it).
            std::thread::spawn(move || {
                create(&app, &overlay);
                CREATING.store(false, Ordering::SeqCst);
                // The settings may have changed while it was being made.
                if app.get_webview_window(LABEL).is_some() {
                    sync(&app);
                }
            });
        }
        return;
    };
    // Whatever happens next (lock, hide, close), a moved box keeps its place.
    keep(&window);
    if !wanted {
        // Hidden by its key: the window stays, so it is back at once and
        // where it was. Closed only when the overlay is turned off.
        if prefs.enabled && overlay.enabled {
            hide(&window);
        } else {
            let _ = window.close();
        }
        return;
    }
    let (width, height) = size(&overlay.design);
    let _ = window.set_size(tauri::LogicalSize::new(width.max(ROW), height));
    quiet(&window, !unlocked);
    let _ = app.emit_to(LABEL, "overlay-state", state(&overlay));
}

fn create(app: &AppHandle, overlay: &music::Overlay) {
    let (width, height) = size(&overlay.design);
    let Ok(window) = tauri::WebviewWindowBuilder::new(app, LABEL, tauri::WebviewUrl::App("overlay.html".into()))
        .title("League Companion")
        .inner_size(width.max(ROW), height)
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
    let position = match (overlay.x, overlay.y) {
        (Some(x), Some(y)) if on_a_screen(app, x, y) => Some((x, y)),
        _ => default_position(app, width.max(ROW)),
    };
    if let Some((x, y)) = position {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    // Once, before it shows: the window library makes it a see-through layer
    // the mouse passes. Never called again (see `quiet`).
    let _ = window.set_ignore_cursor_events(true);
    quiet(&window, !UNLOCKED.load(Ordering::Relaxed));
}

/// Shows the box above everything without taking the keyboard from the
/// program in front, out of Alt+Tab, and lets the mouse pass (`through`) or
/// not. Done on the window itself: the window library keeps its own idea of
/// the styles and of "visible" (false, it never showed this window), so its
/// `set_ignore_cursor_events` after the start hid the box.
#[cfg(windows)]
pub(crate) fn quiet(window: &WebviewWindow, through: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE, GWL_STYLE, HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE, WS_CAPTION, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_MAXIMIZEBOX, WS_MINIMIZEBOX,
        WS_SYSMENU, WS_THICKFRAME,
    };
    let Ok(handle) = window.hwnd() else {
        let _ = window.show();
        return;
    };
    let hwnd = handle.0 as windows_sys::Win32::Foundation::HWND;
    unsafe {
        // Never a title bar or a frame (one showed up over the box).
        let frame = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let bare = frame & !((WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX) as isize);
        if bare != frame {
            SetWindowLongPtrW(hwnd, GWL_STYLE, bare);
        }
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let mut wanted = style | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as isize;
        if through {
            wanted |= WS_EX_TRANSPARENT as isize;
        } else {
            wanted &= !(WS_EX_TRANSPARENT as isize);
        }
        if wanted != style {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, wanted);
        }
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
}

#[cfg(not(windows))]
pub(crate) fn quiet(window: &WebviewWindow, through: bool) {
    let _ = window.set_ignore_cursor_events(through);
    let _ = window.show();
}

#[cfg(windows)]
pub(crate) fn hide(window: &WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    if let Ok(handle) = window.hwnd() {
        unsafe { ShowWindow(handle.0 as windows_sys::Win32::Foundation::HWND, SW_HIDE) };
    }
}

#[cfg(not(windows))]
pub(crate) fn hide(window: &WebviewWindow) {
    let _ = window.hide();
}

/// Saves the box's corner when it was dragged since the last save.
fn keep(window: &WebviewWindow) {
    if !MOVED.swap(false, Ordering::SeqCst) {
        return;
    }
    if let Ok(position) = window.outer_position() {
        let mut prefs = music::prefs();
        prefs.overlay.x = Some(position.x);
        prefs.overlay.y = Some(position.y);
        let _ = music::set_prefs(prefs);
    }
}

/// A saved corner is used only while a screen still holds it.
pub(crate) fn on_a_screen(app: &AppHandle, x: i32, y: i32) -> bool {
    app.available_monitors().is_ok_and(|monitors| {
        monitors.iter().any(|monitor| {
            let (position, size) = (monitor.position(), monitor.size());
            x >= position.x - 40 && y >= position.y - 10 && x < position.x + size.width as i32 - 40 && y < position.y + size.height as i32 - 20
        })
    })
}

/// Top right of the main screen's free area.
fn default_position(app: &AppHandle, width: f64) -> Option<(i32, i32)> {
    let monitor = app.primary_monitor().ok()??;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let margin = (24.0 * scale) as i32;
    Some((area.position.x + area.size.width as i32 - (width * scale) as i32 - margin, area.position.y + margin))
}

#[tauri::command]
pub fn overlay_state() -> State {
    state(&music::prefs().overlay)
}

/// A drag of the unlocked box: "start", then "move" with the pointer's travel
/// in CSS pixels since the start, then "end" (the corner is saved).
#[tauri::command]
pub fn overlay_drag(window: WebviewWindow, phase: String, dx: f64, dy: f64) {
    if window.label() != LABEL {
        return;
    }
    let mut drag = DRAG.lock().unwrap_or_else(|poison| poison.into_inner());
    // Locked in the middle of a drag: it ends there, and is still saved.
    let phase = if UNLOCKED.load(Ordering::Relaxed) { phase.as_str() } else { "end" };
    match phase {
        "start" => *drag = window.outer_position().ok().map(|position| (position.x, position.y)),
        "move" => {
            if let Some((x, y)) = *drag {
                let scale = window.scale_factor().unwrap_or(1.0);
                let _ = window.set_position(PhysicalPosition::new(x + (dx * scale).round() as i32, y + (dy * scale).round() as i32));
                MOVED.store(true, Ordering::SeqCst);
            }
        }
        _ => {
            *drag = None;
            keep(&window);
        }
    }
}

/// Unlock (move and click) or lock again: the overlay's own lock button and
/// "Move it now" in Settings.
#[tauri::command]
pub fn overlay_unlock(app: AppHandle, unlocked: bool) {
    UNLOCKED.store(unlocked, Ordering::Relaxed);
    if unlocked {
        HIDDEN.store(false, Ordering::Relaxed);
    }
    sync(&app);
}

/// Back to the top right corner of the main screen.
#[tauri::command]
pub fn overlay_reset(app: AppHandle) {
    let mut prefs = music::prefs();
    MOVED.store(false, Ordering::SeqCst);
    prefs.overlay.x = None;
    prefs.overlay.y = None;
    let Ok(prefs) = music::set_prefs(prefs) else {
        return;
    };
    if let Some(window) = app.get_webview_window(LABEL) {
        if let Some((x, y)) = default_position(&app, size(&prefs.overlay.design).0.max(ROW)) {
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
    }
}
