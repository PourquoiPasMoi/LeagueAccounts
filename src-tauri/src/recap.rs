//! Commands of the weekly recap. The figures come from `leagueaccounts::recap`;
//! the page draws the picture and hands it back to be copied or posted.

use crate::patchnotes::percent_decode;
use crate::refresh::Shared;
use crate::views::{fail, CommandResult};
use leagueaccounts::logging::{self, Event, Reason};
use leagueaccounts::recap::{self, Period, Recap};
use leagueaccounts::utils::app_data_dir;
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

/// The largest picture the page may hand over (it aims under 9.7 MB).
const MAX_IMAGE_BYTES: usize = 12 * 1024 * 1024;

/// One account (by id and region) or, without one, all of them together.
#[tauri::command]
pub async fn weekly_recap(shared: State<'_, Arc<Shared>>, account_id: Option<String>, region: Option<String>, period: String) -> CommandResult<Recap> {
    let shared = Arc::clone(&shared);
    tauri::async_runtime::spawn_blocking(move || {
        let mut accounts = shared.manager.lock().map_err(|_| fail("operation_failed"))?.accounts.clone();
        if let (Some(id), Some(region)) = (account_id, region) {
            accounts.retain(|account| account.account_id == id && account.region == region);
            if accounts.is_empty() {
                return Err(fail("account_not_found"));
            }
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64);
        Ok(recap::load(&accounts, Period::parse(&period), now))
    })
    .await
    .map_err(|_| fail("operation_failed"))?
}

/// The request's raw body, checked to be a picture of a sensible size.
fn picture(request: &tauri::ipc::Request<'_>) -> CommandResult<(Vec<u8>, &'static str)> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err(fail("report_save_failed")) };
    let extension = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "png"
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "jpg"
    } else {
        return Err(fail("report_save_failed"));
    };
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(fail("report_save_failed"));
    }
    Ok((bytes.clone(), extension))
}

fn header(request: &tauri::ipc::Request<'_>, name: &str) -> String {
    request.headers().get(name).and_then(|value| value.to_str().ok()).map(percent_decode).unwrap_or_default()
}

/// Put the picture on the clipboard as a file (paste it into Discord or a
/// folder), as "Copy clip" does.
#[tauri::command]
pub async fn copy_report_image(request: tauri::ipc::Request<'_>) -> CommandResult<()> {
    let (bytes, extension) = picture(&request)?;
    tauri::async_runtime::spawn_blocking(move || {
        let folder = app_data_dir().map_err(|_| fail("report_save_failed"))?.join("cache").join("recap");
        std::fs::create_dir_all(&folder).map_err(|_| fail("report_save_failed"))?;
        let file = folder.join(format!("weekly-recap.{extension}"));
        std::fs::write(&file, bytes).map_err(|_| fail("report_save_failed"))?;
        let copied = arboard::Clipboard::new().and_then(|mut clipboard| clipboard.set().file_list(&[file.as_path()]));
        if copied.is_err() {
            logging::record(Event::ClipboardFailed, Reason::Other);
            return Err(fail("clipboard_failed"));
        }
        Ok(())
    })
    .await
    .map_err(|_| fail("operation_failed"))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostResult {
    name: String,
    error: Option<String>,
}

/// Post the picture with a message to the chosen webhooks, one after the
/// other. The webhook ids are in `x-ids` (comma separated), the message in
/// `x-message` (percent-encoded).
#[tauri::command]
pub async fn post_report_image(request: tauri::ipc::Request<'_>) -> CommandResult<Vec<PostResult>> {
    let (bytes, _) = picture(&request)?;
    let ids: Vec<String> = header(&request, "x-ids").split(',').filter(|id| !id.is_empty()).map(str::to_owned).collect();
    let message = header(&request, "x-message");
    tauri::async_runtime::spawn_blocking(move || {
        let hooks = leagueaccounts::discord::load();
        Ok(ids
            .iter()
            .filter_map(|id| hooks.iter().find(|hook| &hook.id == id))
            .map(|hook| PostResult { name: hook.name.clone(), error: leagueaccounts::discord::post_image(&hook.url, &bytes, &message).err().map(str::to_owned) })
            .collect())
    })
    .await
    .map_err(|_| fail("operation_failed"))?
}
