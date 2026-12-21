//! The app's global keys: the bookmark key (Settings › Recorder, listened to
//! only while a game is being recorded) and the music overlay's keys (Settings
//! › Music, only while the overlay is on). A key works as usual the rest of
//! the time. Nothing touches the game process.
//!
//! Two ways at once, a press is counted once:
//! - Raw keyboard input sent to a hidden window of ours even when another
//!   window is in front (`RIDEV_INPUTSINK`, as push-to-talk in voice apps).
//!   The game takes its keys as raw input with `RIDEV_NOHOTKEYS`, which turns
//!   off every `RegisterHotKey` key while it is in front: that is why the
//!   key never worked in a game.
//! - A normal Windows hotkey (`RegisterHotKey`) for the desktop.

use std::collections::HashSet;
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::System::Diagnostics::Debug::MessageBeep;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT};
use windows_sys::Win32::UI::Input::{
    GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER, RIDEV_INPUTSINK, RIDEV_REMOVE, RID_INPUT,
    RIM_TYPEKEYBOARD,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DispatchMessageW, PeekMessageW, HWND_MESSAGE, MB_OK, MSG, PM_REMOVE, WM_HOTKEY, WM_INPUT,
};

const ID: i32 = 0x4C43;

/// "Ctrl+Shift+F8" → (modifiers, virtual key). Keys: F1-F24, A-Z, 0-9,
/// Numpad0-9, NumpadAdd/Subtract/Multiply/Divide/Decimal, Insert, Delete, Home, End, PageUp, PageDown, Pause,
/// ScrollLock, CapsLock, NumLock, Tab, PrintScreen. A toggle key (Caps Lock) still toggles in Windows: only watched.
pub fn parse(text: &str) -> Option<(u32, u32)> {
    let mut modifiers = 0;
    let mut key = None;
    for part in text.split('+').map(str::trim).filter(|part| !part.is_empty()) {
        match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => modifiers |= MOD_CONTROL,
            "alt" => modifiers |= MOD_ALT,
            "shift" => modifiers |= MOD_SHIFT,
            _ => key = Some(virtual_key(part)?),
        }
    }
    key.map(|key| (modifiers, key))
}

fn virtual_key(name: &str) -> Option<u32> {
    let upper = name.to_ascii_uppercase();
    if let Some(number) = upper.strip_prefix('F').and_then(|rest| rest.parse::<u32>().ok()) {
        return (1..=24).contains(&number).then_some(0x70 + number - 1);
    }
    if let Some(number) = upper.strip_prefix("NUMPAD").and_then(|rest| rest.parse::<u32>().ok()) {
        return (number <= 9).then_some(0x60 + number);
    }
    if upper.len() == 1 {
        let byte = upper.as_bytes()[0];
        return (byte.is_ascii_uppercase() || byte.is_ascii_digit()).then_some(u32::from(byte));
    }
    Some(match upper.as_str() {
        "INSERT" => 0x2D,
        "DELETE" => 0x2E,
        "HOME" => 0x24,
        "END" => 0x23,
        "PAGEUP" => 0x21,
        "PAGEDOWN" => 0x22,
        "PAUSE" => 0x13,
        "SCROLLLOCK" => 0x91,
        "CAPSLOCK" => 0x14,
        "NUMLOCK" => 0x90,
        "TAB" => 0x09,
        "PRINTSCREEN" => 0x2C,
        "NUMPADMULTIPLY" => 0x6A,
        "NUMPADADD" => 0x6B,
        "NUMPADSUBTRACT" => 0x6D,
        "NUMPADDECIMAL" => 0x6E,
        "NUMPADDIVIDE" => 0x6F,
        _ => return None,
    })
}

/// The Windows "OK" sound: the player hears that the bookmark was taken.
pub fn beep() {
    unsafe {
        MessageBeep(MB_OK);
    }
}

/// A hidden message-only window that receives the raw keyboard input.
fn sink_window() -> HWND {
    let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
    unsafe {
        CreateWindowExW(
            0,
            class.as_ptr(),
            std::ptr::null(),
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null(),
        )
    }
}

/// Raw keyboard input to `window` (None = stop it).
fn listen(window: Option<HWND>) -> bool {
    let device = RAWINPUTDEVICE {
        usUsagePage: 0x01,
        usUsage: 0x06,
        dwFlags: if window.is_some() { RIDEV_INPUTSINK } else { RIDEV_REMOVE },
        hwndTarget: window.unwrap_or(std::ptr::null_mut()),
    };
    unsafe { RegisterRawInputDevices(&device, 1, std::mem::size_of::<RAWINPUTDEVICE>() as u32) != 0 }
}

/// Key down/up from a WM_INPUT message: (virtual key, down).
fn raw_key(message: &MSG) -> Option<(u32, bool)> {
    let mut input: RAWINPUT = unsafe { std::mem::zeroed() };
    let mut size = std::mem::size_of::<RAWINPUT>() as u32;
    let read = unsafe {
        GetRawInputData(
            message.lParam as HRAWINPUT,
            RID_INPUT,
            (&raw mut input).cast(),
            &mut size,
            std::mem::size_of::<RAWINPUTHEADER>() as u32,
        )
    };
    if read == u32::MAX || read == 0 || input.header.dwType != RIM_TYPEKEYBOARD {
        return None;
    }
    let keyboard = unsafe { input.data.keyboard };
    // 0xFF: the extra half of some keys (Pause, Print Screen).
    (keyboard.VKey != 0xFF).then_some((u32::from(keyboard.VKey), keyboard.Flags & 1 == 0))
}

/// Is the key down right now, as Windows itself sees it.
fn is_down(key: u32) -> bool {
    unsafe { GetAsyncKeyState(key as i32) < 0 }
}

/// Is the main key of a shortcut ("Shift+F11" → F11) held right now? For "hold to show": the watcher says when
/// a key goes down, this says when it comes up. It only asks Windows about that key.
pub fn is_held(text: &str) -> bool {
    parse(text).is_some_and(|(_, key)| is_down(key))
}

/// Which modifiers are held: from the keys seen going down, and from Windows
/// (a key-down that was missed must not make the shortcut dead).
fn held(down: &HashSet<u32>) -> u32 {
    let any = |keys: &[u32]| keys.iter().any(|key| down.contains(key) || is_down(*key));
    let mut modifiers = 0;
    if any(&[0x11, 0xA2, 0xA3]) {
        modifiers |= MOD_CONTROL;
    }
    if any(&[0x12, 0xA4, 0xA5]) {
        modifiers |= MOD_ALT;
    }
    if any(&[0x10, 0xA0, 0xA1]) {
        modifiers |= MOD_SHIFT;
    }
    modifiers
}

/// One key being listened to.
struct Key {
    id: u32,
    combo: (u32, u32),
    hotkey: bool,
    last: Option<Instant>,
}

impl Key {
    /// The same press can come by both ways: count it once.
    fn fresh(&mut self) -> bool {
        if self.last.is_none_or(|at| at.elapsed() > Duration::from_millis(400)) {
            self.last = Some(Instant::now());
            return true;
        }
        false
    }
}

/// Run forever on a new thread: `wanted` says which keys should be active right
/// now, each with a number of the caller's choice (below 256; empty = none),
/// `pressed` runs on each press with that number. Raw input goes to one window
/// per program, so every global key of the app goes through this one watcher.
pub fn watch(wanted: impl Fn() -> Vec<(u32, String)> + Send + 'static, pressed: impl Fn(u32) + Send + 'static) {
    thread::Builder::new()
        .name("global-keys".into())
        .spawn(move || {
            let window = sink_window();
            let mut active: Vec<(u32, String)> = Vec::new();
            let mut keys: Vec<Key> = Vec::new();
            let mut raw = false;
            let mut down: HashSet<u32> = HashSet::new();
            let mut turn = 0u32;
            loop {
                // Settings are read from disk: about twice a second is enough.
                if active.is_empty() || turn.is_multiple_of(16) {
                    let mut want = wanted();
                    want.retain(|(id, key)| *id < 256 && parse(key).is_some());
                    if want != active {
                        for key in keys.iter().filter(|key| key.hotkey) {
                            unsafe { UnregisterHotKey(std::ptr::null_mut(), ID + key.id as i32) };
                        }
                        if raw && want.is_empty() {
                            listen(None);
                            raw = false;
                        }
                        down.clear();
                        keys = want
                            .iter()
                            .filter_map(|(id, key)| Some(Key { id: *id, combo: parse(key)?, hotkey: false, last: None }))
                            .collect();
                        active = want;
                    }
                    // Taken by another program: tried again on the next turn.
                    for key in keys.iter_mut().filter(|key| !key.hotkey) {
                        key.hotkey =
                            unsafe { RegisterHotKey(std::ptr::null_mut(), ID + key.id as i32, key.combo.0 | MOD_NOREPEAT, key.combo.1) } != 0;
                    }
                    if !keys.is_empty() && !raw && !window.is_null() {
                        raw = listen(Some(window));
                    }
                }
                turn = turn.wrapping_add(1);
                // A key whose release was missed would stay "down" and never
                // count again: forget the ones Windows says are up.
                down.retain(|key| is_down(*key));
                let mut message: MSG = unsafe { std::mem::zeroed() };
                while unsafe { PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_REMOVE) } != 0 {
                    if message.message == WM_HOTKEY {
                        let id = (message.wParam as i64 - ID as i64) as u32;
                        if let Some(key) = keys.iter_mut().find(|key| key.id == id) {
                            if key.fresh() {
                                pressed(id);
                            }
                        }
                        continue;
                    }
                    if message.message == WM_INPUT {
                        if let Some((code, pressed_now)) = raw_key(&message) {
                            if pressed_now {
                                // Held keys repeat: only the first time down counts.
                                if down.insert(code) {
                                    let modifiers = held(&down);
                                    if let Some(key) = keys.iter_mut().find(|key| key.combo == (modifiers, code)) {
                                        if key.fresh() {
                                            pressed(key.id);
                                        }
                                    }
                                }
                            } else {
                                down.remove(&code);
                            }
                        }
                    }
                    // WM_INPUT must reach DefWindowProc so Windows frees the input.
                    unsafe { DispatchMessageW(&message) };
                }
                thread::sleep(Duration::from_millis(if active.is_empty() { 500 } else { 30 }));
            }
        })
        .ok();
}
