//! Commands of the champion and matchup notes (kept by `leagueaccounts::notes`).

use crate::views::{fail, CommandResult};
use leagueaccounts::notes::{self, Note};

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> CommandResult<T> + Send + 'static) -> CommandResult<T> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|_| fail("operation_failed"))?
}

#[tauri::command]
pub async fn notes_list() -> CommandResult<Vec<Note>> {
    blocking(|| Ok(notes::load().notes)).await
}

/// Write or (with an empty text) remove one note; returns every note.
#[tauri::command]
pub async fn notes_save(champion: i64, versus: i64, lane: String, text: String) -> CommandResult<Vec<Note>> {
    blocking(move || {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64);
        notes::set(champion, versus, &lane, &text, now).map(|saved| saved.notes).map_err(fail)
    })
    .await
}

/// `champions`: those whose name (in the page's language) matches the query.
#[tauri::command]
pub async fn notes_search(query: String, champions: Vec<i64>) -> CommandResult<Vec<Note>> {
    blocking(move || Ok(notes::search(&notes::load().notes, &query, &champions))).await
}
