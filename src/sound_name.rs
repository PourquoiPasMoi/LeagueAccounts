//! Our name and icon in Windows' volume mixer. The app's sound is played by a
//! WebView2 process, so Windows lists it as "Microsoft Edge WebView2"; the
//! sound sessions of our own WebView2 are labelled here instead. Sessions of
//! other apps are never touched.

use crate::recorder::audio::{device_id, process_list, webview_process};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use windows::core::{implement, Interface, Ref, Result, GUID, HSTRING, PWSTR};
use windows::Win32::Media::Audio::{
    eRender, IAudioSessionControl, IAudioSessionControl2, IAudioSessionManager2, IAudioSessionNotification,
    IAudioSessionNotification_Impl, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED};

const NAME: &str = "League Companion";
const GROUP: GUID = GUID::from_u128(0x6c1f0b52_9d0e_4b7a_a3c4_5e2d81f7a960);
/// Sessions are labelled the moment Windows creates them: an open volume mixer
/// reads the name once and never again. The slow round finds new output
/// devices and anything the notification missed.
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
        let mut watched: HashMap<String, Watch> = HashMap::new();
        loop {
            let _ = watch_devices(&icon, &mut watched);
            let _ = label(&icon, &mut others);
            std::thread::sleep(EVERY);
        }
    });
}

/// Told by Windows about every new session of one output device.
#[implement(IAudioSessionNotification)]
struct Created {
    icon: HSTRING,
}

impl IAudioSessionNotification_Impl for Created_Impl {
    fn OnSessionCreated(&self, session: Ref<IAudioSessionControl>) -> Result<()> {
        let Some(session) = session.as_ref() else { return Ok(()) };
        let details = session.cast::<IAudioSessionControl2>()?;
        let pid = unsafe { details.GetProcessId()? };
        // An open mixer reads the name at the same moment: this has to be
        // quicker than listing the processes. Only WebView2 is looked at,
        // never the process of another program or a game.
        if pid == std::process::id() || (is_webview(&details) && parent(pid).is_some_and(|parent| Some(parent) == webview_process())) {
            set_label(session, &self.icon)?;
        }
        Ok(())
    }
}

/// Whether the session belongs to a WebView2 process; its identifier holds the exe's path.
fn is_webview(session: &IAudioSessionControl2) -> bool {
    unsafe {
        let Ok(text) = session.GetSessionIdentifier() else { return false };
        let found = text.to_string().is_ok_and(|text| text.to_ascii_lowercase().contains("\\msedgewebview2.exe"));
        CoTaskMemFree(Some(text.0 as *const _));
        found
    }
}

/// The process that started this one.
fn parent(pid: u32) -> Option<u32> {
    use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: a query-only handle, closed below; the structure has the size given.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        // PROCESS_BASIC_INFORMATION: six pointer-sized fields, the last one is the parent's id.
        let mut info = [0usize; 6];
        let status = NtQueryInformationProcess(handle, ProcessBasicInformation, (&raw mut info).cast(), std::mem::size_of_val(&info) as u32, std::ptr::null_mut());
        CloseHandle(handle);
        (status >= 0).then_some(info[5] as u32)
    }
}

/// One device's notification, registered for as long as this lives.
struct Watch {
    manager: IAudioSessionManager2,
    created: IAudioSessionNotification,
}

impl Drop for Watch {
    fn drop(&mut self) {
        let _ = unsafe { self.manager.UnregisterSessionNotification(&self.created) };
    }
}

/// Registers the output devices that are not watched yet, forgets the gone ones.
fn watch_devices(icon: &HSTRING, watched: &mut HashMap<String, Watch>) -> Result<()> {
    unsafe {
        let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let devices = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
        let mut present = HashSet::new();
        for index in 0..devices.GetCount()? {
            let Ok(device) = devices.Item(index) else { continue };
            let id = device_id(&device);
            present.insert(id.clone());
            // A manager that stopped answering (the sound service restarted) is replaced.
            if watched.get(&id).is_some_and(|watch| watch.manager.GetSessionEnumerator().is_ok()) {
                continue;
            }
            watched.remove(&id);
            let Ok(manager) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
            let created: IAudioSessionNotification = Created { icon: icon.clone() }.into();
            // Windows sends nothing before the sessions were listed once.
            if manager.RegisterSessionNotification(&created).is_ok() && manager.GetSessionEnumerator().and_then(|sessions| sessions.GetCount()).is_ok() {
                watched.insert(id, Watch { manager, created });
            }
        }
        watched.retain(|id, _| present.contains(id));
    }
    Ok(())
}

fn set_label(session: &IAudioSessionControl, icon: &HSTRING) -> Result<()> {
    unsafe {
        session.SetDisplayName(&HSTRING::from(NAME), std::ptr::null())?;
        session.SetIconPath(icon, std::ptr::null())?;
        // One line in the mixer, not one per process of ours.
        session.SetGroupingParam(&GROUP, std::ptr::null())
    }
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
        set_label(&session, icon)?;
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
