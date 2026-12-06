//! The bookmark hotkey (Settings › Recorder), listened to only while a game is
//! being recorded, so the key works as usual the rest of the time. Nothing
//! touches the game process.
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
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT};
use windows_sys::Win32::UI::Input::{
    GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER, RIDEV_INPUTSINK, RIDEV_REMOVE, RID_INPUT,
    RIM_TYPEKEYBOARD,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DispatchMessageW, PeekMessageW, HWND_MESSAGE, MB_OK, MSG, PM_REMOVE, WM_HOTKEY, WM_INPUT,
};

const ID: i32 = 0x4C43;

/// "Ctrl+Shift+F8" → (modifiers, virtual key). Keys: F1-F24, A-Z, 0-9,
/// Numpad0-9, Insert, Delete, Home, End, PageUp, PageDown, Pause, ScrollLock.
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

/// Which modifiers are held, from the keys seen going down.
fn held(down: &HashSet<u32>) -> u32 {
    let any = |keys: &[u32]| keys.iter().any(|key| down.contains(key));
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

/// Run forever on a new thread: `wanted` says which key should be active right
/// now (None = none: no recording), `pressed` runs on each press.
pub fn watch(wanted: impl Fn() -> Option<String> + Send + 'static, pressed: impl Fn() + Send + 'static) {
    thread::Builder::new()
        .name("bookmark-key".into())
        .spawn(move || {
            let window = sink_window();
            let mut active: Option<String> = None;
            let mut combo: Option<(u32, u32)> = None;
            let mut hotkey = false;
            let mut raw = false;
            let mut down: HashSet<u32> = HashSet::new();
            let mut last_press: Option<Instant> = None;
            let fire = |last_press: &mut Option<Instant>| {
                // The same press can come by both ways: count it once.
                if last_press.is_none_or(|at| at.elapsed() > Duration::from_millis(400)) {
                    *last_press = Some(Instant::now());
                    pressed();
                }
            };
            let mut turn = 0u32;
            loop {
                // Settings are read from disk: about twice a second is enough.
                if active.is_none() || turn.is_multiple_of(16) {
                    let want = wanted().filter(|key| parse(key).is_some());
                    if want != active || (active.is_some() && (!hotkey || !raw)) {
                        if want != active {
                            if hotkey {
                                unsafe { UnregisterHotKey(std::ptr::null_mut(), ID) };
                                hotkey = false;
                            }
                            if raw {
                                listen(None);
                                raw = false;
                            }
                            down.clear();
                            active = want;
                            combo = active.as_deref().and_then(parse);
                        }
                        if let Some((modifiers, key)) = combo {
                            // Taken by another program: tried again on the next turn.
                            if !hotkey {
                                hotkey = unsafe { RegisterHotKey(std::ptr::null_mut(), ID, modifiers | MOD_NOREPEAT, key) } != 0;
                            }
                            if !raw && !window.is_null() {
                                raw = listen(Some(window));
                            }
                        }
                    }
                }
                turn = turn.wrapping_add(1);
                let mut message: MSG = unsafe { std::mem::zeroed() };
                while unsafe { PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_REMOVE) } != 0 {
                    if message.message == WM_HOTKEY && message.wParam == ID as usize {
                        fire(&mut last_press);
                        continue;
                    }
                    if message.message == WM_INPUT {
                        if let (Some((key, is_down)), Some((modifiers, wanted_key))) = (raw_key(&message), combo) {
                            if is_down {
                                // Held keys repeat: only the first time down counts.
                                if down.insert(key) && key == wanted_key && held(&down) == modifiers {
                                    fire(&mut last_press);
                                }
                            } else {
                                down.remove(&key);
                            }
                        }
                    }
                    // WM_INPUT must reach DefWindowProc so Windows frees the input.
                    unsafe { DispatchMessageW(&message) };
                }
                thread::sleep(Duration::from_millis(if active.is_some() { 30 } else { 500 }));
            }
        })
        .ok();
}
