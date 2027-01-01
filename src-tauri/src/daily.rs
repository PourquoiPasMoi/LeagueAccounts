//! Commands of the main screen's day strip, the account tags and the check for
//! shared passwords.

use crate::refresh::Shared;
use crate::views::{account_view, fail, fail_with, AccountView, CommandResult, Key};
use leagueaccounts::daily::{self, Board};
use leagueaccounts::models::AccountKey;
use std::sync::Arc;
use tauri::State;

type AppState<'a> = State<'a, Arc<Shared>>;

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> CommandResult<T> + Send + 'static) -> CommandResult<T> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|_| fail("operation_failed"))?
}

/// Which accounts need a game and what was played today, from the disk.
#[tauri::command]
pub async fn daily_board(state: AppState<'_>) -> CommandResult<Board> {
    let state = Arc::clone(&state);
    blocking(move || {
        let accounts = state.manager.lock().map_err(|_| fail("operation_failed"))?.accounts.clone();
        Ok(daily::board(&accounts, now_ms()))
    })
    .await
}

/// Accounts that use the same password. Only their ids leave this process's
/// memory, never a password.
#[tauri::command]
pub async fn shared_passwords(state: AppState<'_>) -> CommandResult<Vec<Vec<Key>>> {
    let state = Arc::clone(&state);
    blocking(move || {
        let groups = state.manager.lock().map_err(|_| fail("operation_failed"))?.shared_passwords();
        Ok(groups
            .into_iter()
            .map(|group| group.into_iter().map(|key| Key { account_id: key.account_id, region: key.region }).collect())
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn set_account_tags(state: AppState<'_>, key: Key, tags: Vec<String>) -> CommandResult<AccountView> {
    let state = Arc::clone(&state);
    blocking(move || {
        let key = AccountKey::from(key);
        let updated = state
            .manager
            .lock()
            .map_err(|_| fail("operation_failed"))?
            .set_tags(&key, &tags)
            .map_err(|error| fail_with("save_failed", error))?;
        Ok(account_view(&updated))
    })
    .await
}
