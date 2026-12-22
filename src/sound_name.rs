//! Our name and icon in Windows' volume mixer. The app's sound is played by a
//! WebView2 process, so Windows lists it as "Microsoft Edge WebView2"; the
//! sound sessions of our own WebView2 are labelled here instead. Sessions of
//! other apps are never touched.

use crate::recorder::audio::{process_list, webview_process};
use std::collections::HashSet;
use std::time::Duration;
use windows::core::{Interface, Result, HSTRING, PWSTR};
use windows::Win32::Media::Audio::{
    eRender, IAudioSessionControl, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED};

const NAME: &str = "League Companion";
/// A session appears when sound first plays, or moves to another device.
const EVERY: Duration = Duration::from_secs(3);

/// Keeps our sessions labelled for as long as the app runs.
pub fn spawn() {
    let _ = std::thread::Builder::new().name("sound-name".into()).spawn(|| {
        let Ok(exe) = std::env::current_exe() else { return };
        let icon = HSTRING::from(format!("{},0", exe.display()));
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let mut others = HashSet::new();
        loop {
            let _ = label(&icon, &mut others);
            std::thread::sleep(EVERY);
        }
    });
}

/// Labels the new sessions of our processes; returns how many. `others`
/// remembers the processes that are not ours, so that the process list is
/// read only when an unknown one plays sound.
pub fn label(icon: &HSTRING, others: &mut HashSet<u32>) -> Result<usize> {
    let mut unknown: Vec<(u32, IAudioSessionControl)> = Vec::new();
    let mut playing = HashSet::new();
    unsafe {
        let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let devices = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
        for index in 0..devices.GetCount()? {
            let Ok(manager) = devices.Item(index).and_then(|device| device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None)) else { continue };
            let Ok(sessions) = manager.GetSessionEnumerator() else { continue };
            for index in 0..sessions.GetCount().unwrap_or(0) {
                let Ok(session) = sessions.GetSession(index) else { continue };
                let Ok(pid) = session.cast::<IAudioSessionControl2>().and_then(|session| session.GetProcessId()) else { continue };
                playing.insert(pid);
                if pid != 0 && !others.contains(&pid) && session.GetDisplayName().map(is_empty).unwrap_or(false) {
                    unknown.push((pid, session));
                }
            }
        }
    }
    // A closed process's number can be given to another one later.
    others.retain(|pid| playing.contains(pid));
    if unknown.is_empty() {
        return Ok(0);
    }
    // Nothing is judged before our WebView2 is known.
    let Some(webview) = webview_process() else { return Ok(0) };
    let Some(processes) = process_list() else { return Ok(0) };
    let mut labelled = 0;
    for (pid, session) in unknown {
        if !is_ours(pid, webview, &processes) {
            others.insert(pid);
            continue;
        }
        unsafe {
            session.SetDisplayName(&HSTRING::from(NAME), std::ptr::null())?;
            session.SetIconPath(icon, std::ptr::null())?;
        }
        labelled += 1;
    }
    Ok(labelled)
}

/// Whether the text is empty; frees it.
fn is_empty(text: PWSTR) -> bool {
    unsafe {
        let empty = text.is_null() || *text.0 == 0;
        CoTaskMemFree(Some(text.0 as *const _));
        empty
    }
}

/// This process, our WebView2, or one they started, directly or not.
fn is_ours(mut pid: u32, webview: u32, processes: &[(u32, u32, String)]) -> bool {
    let me = std::process::id();
    for _ in 0..8 {
        if pid == me || pid == webview {
            return true;
        }
        match processes.iter().find(|(id, _, _)| *id == pid) {
            Some((_, parent, _)) => pid = *parent,
            None => return false,
        }
    }
    false
}
