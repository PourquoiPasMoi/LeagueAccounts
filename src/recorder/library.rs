//! The recordings folder: `<root>/<account>/Games/*.mp4` (full games) and
//! `<root>/<account>/Clips/*.mp4`, each with a `.json` of the same name that
//! holds the key moments and game facts. Listing, deleting, the disk limit
//! (oldest full games go first, clips are never deleted automatically) and
//! safe path checks for playback.

use super::moments::Moment;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const GAMES: &str = "Games";
pub const CLIPS: &str = "Clips";
pub const UNKNOWN: &str = "Unknown";

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordingMeta {
    /// "game" or "clip".
    pub kind: String,
    /// The account's folder name.
    pub account: String,
    pub riot_id: String,
    pub puuid: String,
    pub champion: String,
    pub queue: String,
    /// Riot's queue id (0 when unknown, e.g. older recordings).
    pub queue_id: i64,
    /// "Win", "Loss" or empty.
    pub result: String,
    /// Unix ms.
    pub started_at: u64,
    /// Seconds.
    pub duration: f64,
    /// Video seconds at game time 0.
    pub game_start: Option<f64>,
    /// Video seconds where the game picture starts (champ select before it); 0 = none.
    pub champ_select: f64,
    /// Video seconds where the end-of-game screen starts (after the game); 0 = none.
    pub post_game: f64,
    /// Clips: a highlight reel made from the game's moments.
    pub highlights: bool,
    /// Video format: "h264" (also when empty: older files) or "av1".
    pub codec: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub encoder: String,
    /// "window" or "screen".
    pub capture: String,
    pub audio: bool,
    /// "game" (game sound only), "pc" (all PC sound), plus "+mic".
    pub audio_source: String,
    /// Audio tracks in order: one source ("game", "pc", "mic", "discord"), or
    /// "mix" followed by each source. Empty in older files: one mixed track.
    pub audio_tracks: Vec<String>,
    pub moments: Vec<Moment>,
    /// Clips: the game recording they come from (file name) and where they start in it.
    pub source: String,
    pub clip_start: f64,
    /// Clips: made small enough for Discord.
    pub discord: bool,
    /// The name the player gave it (shown instead of champion and mode).
    pub title: String,
    /// Clips: where it was posted on Discord (oldest first).
    pub posts: Vec<DiscordPost>,
    /// The player's own notes on moments of the video (review), by time.
    pub notes: Vec<Note>,
    /// Locked by the player: never deleted (by hand, by the disk limit or by "keep for").
    pub locked: bool,
    /// Only parts of the game were kept ("key moments only", or a clip of several
    /// parts): where each part is in this file and where it was in the full
    /// recording. With segments, `game_start` is in the full recording's time.
    pub segments: Vec<Segment>,
}

/// One kept part of a recording.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Segment {
    /// Seconds in this file.
    pub start: f64,
    pub end: f64,
    /// Seconds in the full recording where `start` was.
    pub from: f64,
}

/// A time of this file in the full recording's time (the same without segments).
pub fn full_time(meta: &RecordingMeta, time: f64) -> f64 {
    meta.segments
        .iter()
        .find(|segment| time >= segment.start - 0.01 && time <= segment.end + 0.01)
        .or_else(|| meta.segments.iter().rev().find(|segment| segment.start <= time))
        .or(meta.segments.first())
        .map_or(time, |segment| segment.from + time - segment.start)
}

/// The part `start..end` of this file as pieces of the full recording:
/// (start here, end here, start in the full recording).
pub fn full_pieces(meta: &RecordingMeta, start: f64, end: f64) -> Vec<(f64, f64, f64)> {
    if meta.segments.is_empty() {
        return vec![(start, end, start)];
    }
    meta.segments
        .iter()
        .filter(|segment| segment.end > start && segment.start < end)
        .map(|segment| {
            let (from, to) = (start.max(segment.start), end.min(segment.end));
            (from, to, segment.from + from - segment.start)
        })
        .collect()
}

/// A note the player wrote at a moment of the video.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Note {
    /// Video seconds.
    pub time: f64,
    pub text: String,
}

/// One successful post of a clip to a Discord webhook.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscordPost {
    /// The webhook's id in `discord.json` (to show its current name).
    pub webhook: String,
    /// The webhook's name when it was posted.
    pub channel: String,
    /// Unix ms.
    pub at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// Relative to the root, with `/`.
    pub path: String,
    /// File name without `.mp4`.
    pub name: String,
    pub account: String,
    /// "game" or "clip".
    pub kind: String,
    pub size: u64,
    /// Unix ms of the last change.
    pub modified: u64,
    pub meta: Option<RecordingMeta>,
}

/// Characters Windows refuses in file names become spaces; no leading/trailing dots or spaces.
pub fn safe_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim_matches(|c: char| c == '.' || c == ' ');
    if trimmed.is_empty() { UNKNOWN.to_owned() } else { trimmed.chars().take(120).collect() }
}

/// `directory/name.mp4`, or `name (2).mp4`… when it exists.
pub fn unique_file(directory: &Path, name: &str) -> PathBuf {
    let first = directory.join(format!("{name}.mp4"));
    if !first.exists() {
        return first;
    }
    (2..1000).map(|n| directory.join(format!("{name} ({n}).mp4"))).find(|path| !path.exists()).unwrap_or(first)
}

pub fn meta_path(video: &Path) -> PathBuf {
    video.with_extension("json")
}

pub fn read_meta(video: &Path) -> Option<RecordingMeta> {
    serde_json::from_slice(&std::fs::read(meta_path(video)).ok()?).ok()
}

pub fn write_meta(video: &Path, meta: &RecordingMeta) -> std::io::Result<()> {
    let body = serde_json::to_vec_pretty(meta).map_err(std::io::Error::other)?;
    std::fs::write(meta_path(video), body)
}

fn modified_ms(metadata: &std::fs::Metadata) -> u64 {
    metadata.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map_or(0, |time| time.as_millis() as u64)
}

/// Remove the unfinished files (`.part`) that a stopped or frozen save left in
/// the accounts' folders. Only at start, before anything is being saved.
/// Returns how many were removed.
pub fn sweep(root: &Path) -> usize {
    let mut removed = 0;
    let Ok(accounts) = std::fs::read_dir(root) else { return removed };
    for account in accounts.flatten() {
        for folder in [account.path().join(GAMES), account.path().join(CLIPS), account.path().join(GAMES).join(TRACKS)] {
            let Ok(files) = std::fs::read_dir(folder) else { continue };
            for file in files.flatten() {
                let path = file.path();
                if path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("part")) && std::fs::remove_file(&path).is_ok() {
                    removed += 1;
                }
            }
        }
    }
    removed
}

/// Teammates' recordings brought in for the team view (`<root>/Team views`).
/// Not an account folder (no `Games`/`Clips` inside), so `list` skips it.
pub const TEAM: &str = "Team views";

/// The teammates' recordings in the team folder (kind "team").
pub fn list_team(root: &Path) -> Vec<Entry> {
    let mut entries = Vec::new();
    let Ok(files) = std::fs::read_dir(root.join(TEAM)) else { return entries };
    for file in files.flatten() {
        let path = file.path();
        if !path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("mp4")) {
            continue;
        }
        let Ok(metadata) = file.metadata() else { continue };
        let name = path.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
        let meta = read_meta(&path);
        entries.push(Entry {
            path: format!("{TEAM}/{name}.mp4"),
            name,
            account: meta.as_ref().map(|meta| meta.riot_id.clone()).unwrap_or_default(),
            kind: "team".to_owned(),
            size: metadata.len(),
            modified: modified_ms(&metadata),
            meta,
        });
    }
    entries
}

/// Video seconds at game time 0: saved by the recorder, else worked out from
/// the moments (video time minus game time).
pub fn game_zero(meta: &RecordingMeta) -> Option<f64> {
    if !meta.segments.is_empty() {
        // Only parts of the game: no single video time for the game's start.
        return None;
    }
    if let Some(start) = meta.game_start.filter(|start| start.is_finite() && *start >= 0.0) {
        return Some(start);
    }
    meta.moments
        .iter()
        .filter(|moment| moment.game_time > 0.0)
        .map(|moment| moment.time - moment.game_time)
        .min_by(f64::total_cmp)
}

/// Every recording under the root, newest first.
pub fn list(root: &Path) -> Vec<Entry> {
    let mut entries = Vec::new();
    let Ok(accounts) = std::fs::read_dir(root) else { return entries };
    for account in accounts.flatten() {
        if !account.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let account_name = account.file_name().to_string_lossy().into_owned();
        for (folder, kind) in [(GAMES, "game"), (CLIPS, "clip")] {
            let Ok(files) = std::fs::read_dir(account.path().join(folder)) else { continue };
            for file in files.flatten() {
                let path = file.path();
                if !path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("mp4")) {
                    continue;
                }
                let Ok(metadata) = file.metadata() else { continue };
                let name = path.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
                entries.push(Entry {
                    path: format!("{account_name}/{folder}/{name}.mp4"),
                    name,
                    account: account_name.clone(),
                    kind: kind.to_owned(),
                    size: metadata.len(),
                    modified: modified_ms(&metadata),
                    meta: read_meta(&path),
                });
            }
        }
    }
    entries.sort_by_key(|entry| std::cmp::Reverse(started(entry)));
    entries
}

fn started(entry: &Entry) -> u64 {
    entry.meta.as_ref().map(|meta| meta.started_at).filter(|time| *time > 0).unwrap_or(entry.modified)
}

/// A recording's full path from its relative path, only when it is an `.mp4`
/// inside the root (no climbing out, no other files).
pub fn resolve(root: &Path, relative: &str) -> Option<PathBuf> {
    if relative.is_empty() || relative.contains("..") || relative.contains(':') {
        return None;
    }
    let root = std::fs::canonicalize(root).ok()?;
    let path = std::fs::canonicalize(root.join(relative.replace('/', "\\"))).ok()?;
    let is_video = path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("mp4"));
    (is_video && path.starts_with(&root) && path.is_file()).then(|| plain(path))
}

/// `\\?\C:\…` (what canonicalize returns) → `C:\…`: Media Foundation and
/// Explorer do not take the long form.
fn plain(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with(r"UNC\") => PathBuf::from(rest.to_owned()),
        _ => path,
    }
}

/// The same check for a `larec://` URL path (percent-encoded).
pub fn resolve_url(root: &Path, url_path: &str) -> Option<PathBuf> {
    let decoded = urlencoding::decode(url_path.trim_start_matches('/')).ok()?;
    resolve(root, &decoded)
}

/// A recording still in fragments (see `defrag`).
pub fn is_fragmented(path: &Path) -> bool {
    super::defrag::is_fragmented(path)
}

/// Hidden folder next to the games with each sound source of a recording as
/// its own audio-only MP4 (made when the recording is first played).
pub const TRACKS: &str = ".tracks";
/// Sound sources that can have their own track.
pub const SOURCES: [&str; 5] = ["game", "pc", "mic", "discord", "music"];

/// `<folder>/.tracks/<name>.<source>.mp4`.
pub fn track_file(video: &Path, source: &str) -> PathBuf {
    let stem = video.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    video.parent().unwrap_or(Path::new(".")).join(TRACKS).join(format!("{stem}.{source}.mp4"))
}

/// Give a recording a new file name (`stem`, no extension), with its moments,
/// game details and sound track files. Returns the new path.
pub fn rename(path: &Path, stem: &str) -> std::io::Result<PathBuf> {
    let directory = path.parent().unwrap_or(Path::new("."));
    let wanted = safe_name(stem);
    if path.file_stem().is_some_and(|current| current.to_string_lossy() == wanted) {
        return Ok(path.to_path_buf());
    }
    let target = unique_file(directory, &wanted);
    std::fs::rename(path, &target)?;
    let _ = std::fs::rename(meta_path(path), meta_path(&target));
    let _ = std::fs::rename(path.with_extension("game.json"), target.with_extension("game.json"));
    let _ = std::fs::rename(path.with_extension("live.json"), target.with_extension("live.json"));
    for source in SOURCES {
        let _ = std::fs::rename(track_file(path, source), track_file(&target, source));
    }
    let _ = std::fs::rename(waves_file(path), waves_file(&target));
    Ok(target)
}

/// `<folder>/.tracks/<name>.waves.json`: the sound levels drawn under the player.
pub fn waves_file(video: &Path) -> PathBuf {
    let stem = video.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    video.parent().unwrap_or(Path::new(".")).join(TRACKS).join(format!("{stem}.waves.json"))
}

/// Delete a recording, its moments file and its sound track files.
/// A champ select recording an older version kept although the game never
/// started (dodge): no champion, no moment, no game part, nothing the player
/// added, and short.
/// The player locked this recording.
pub fn is_locked(entry: &Entry) -> bool {
    entry.meta.as_ref().is_some_and(|meta| meta.locked)
}

pub fn is_dodged(meta: &RecordingMeta) -> bool {
    !meta.locked
        && meta.kind == "game"
        && meta.champion.is_empty()
        && meta.moments.is_empty()
        && meta.champ_select == 0.0
        && meta.game_start.is_none()
        && meta.title.is_empty()
        && meta.notes.is_empty()
        && meta.duration > 0.0
        && meta.duration < 600.0
}

/// The files that belong to a recording besides the video itself (they go when
/// it is deleted; not all of them exist).
pub fn companions(path: &Path) -> Vec<PathBuf> {
    let mut files = vec![meta_path(path), path.with_extension("game.json"), path.with_extension("live.json"), path.with_extension("recovery.json"), waves_file(path)];
    files.extend(SOURCES.iter().map(|source| track_file(path, source)));
    files
}

pub fn delete(path: &Path) -> std::io::Result<()> {
    std::fs::remove_file(path)?;
    for file in companions(path) {
        let _ = std::fs::remove_file(file);
    }
    Ok(())
}

/// Total size of all recordings (games and clips).
pub fn total_size(entries: &[Entry]) -> u64 {
    entries.iter().map(|entry| entry.size).sum()
}

/// Delete the oldest full games until everything fits in `limit` bytes.
/// Clips and `keep` (the game being recorded) are never deleted. Returns the
/// number of deleted games.
/// The mode group of a recording (see `queues::group`).
pub fn group_of(entry: &Entry) -> &'static str {
    let (id, queue) = entry.meta.as_ref().map_or((0, ""), |meta| (meta.queue_id, meta.queue.as_str()));
    super::queues::group(id, queue)
}

/// The "keep for" rule over `entries`: `remove` is asked to take each expired
/// game away (true when it did). Returns how many went.
fn retention_pass(root: &Path, entries: &[Entry], keep_hours: &dyn Fn(&str) -> u32, keep: Option<&Path>, remove: &mut dyn FnMut(&Entry, &Path) -> bool) -> usize {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64);
    let keep = keep.and_then(|path| std::fs::canonicalize(path).ok()).map(plain);
    let mut deleted = 0;
    for entry in entries.iter().filter(|entry| entry.kind == "game") {
        let hours = keep_hours(group_of(entry));
        if hours == 0 || now.saturating_sub(started(entry)) < u64::from(hours) * 3_600_000 {
            continue;
        }
        let Some(path) = resolve(root, &entry.path) else { continue };
        if keep.as_ref().is_some_and(|keep| *keep == path) || is_locked(entry) {
            continue;
        }
        if remove(entry, &path) {
            deleted += 1;
        }
    }
    deleted
}

/// The disk limit over `entries`, with `remove` as in [`retention_pass`].
fn limit_pass(root: &Path, entries: &[Entry], limit: u64, keep: Option<&Path>, rank: &dyn Fn(&str) -> usize, remove: &mut dyn FnMut(&Entry, &Path) -> bool) -> usize {
    if limit == 0 {
        return 0;
    }
    let mut total = total_size(entries);
    if total <= limit {
        return 0;
    }
    let keep = keep.and_then(|path| std::fs::canonicalize(path).ok()).map(plain);
    let mut games: Vec<&Entry> = entries.iter().filter(|entry| entry.kind == "game").collect();
    games.sort_by_key(|entry| (std::cmp::Reverse(rank(group_of(entry))), started(entry)));
    let mut deleted = 0;
    for game in games {
        if total <= limit {
            break;
        }
        let Some(path) = resolve(root, &game.path) else { continue };
        if keep.as_ref().is_some_and(|keep| *keep == path) || is_locked(game) {
            continue;
        }
        if remove(game, &path) {
            total = total.saturating_sub(game.size);
            deleted += 1;
        }
    }
    deleted
}

/// Delete game recordings older than their mode's keeping time (`keep_hours`
/// gives hours per group; 0 or missing = forever). Clips are never deleted.
pub fn apply_retention(root: &Path, keep_hours: &dyn Fn(&str) -> u32, keep: Option<&Path>) -> usize {
    retention_pass(root, &list(root), keep_hours, keep, &mut |_, path| delete(path).is_ok())
}

/// Over the disk limit: delete game recordings, least important mode first
/// (`rank` = place in the priority list, higher = deleted sooner), oldest
/// first within a mode. Clips are never deleted.
pub fn enforce_limit(root: &Path, limit: u64, keep: Option<&Path>) -> usize {
    enforce_limit_by(root, limit, keep, &|_| 0)
}

pub fn enforce_limit_by(root: &Path, limit: u64, keep: Option<&Path>, rank: &dyn Fn(&str) -> usize) -> usize {
    if limit == 0 {
        return 0;
    }
    limit_pass(root, &list(root), limit, keep, rank, &mut |_, path| delete(path).is_ok())
}

/// What [`apply_retention`] followed by [`enforce_limit_by`] would delete now:
/// (past its keeping time, over the disk limit). Nothing is touched.
pub fn preview_tidy(
    root: &Path,
    entries: &[Entry],
    keep_hours: &dyn Fn(&str) -> u32,
    limit: u64,
    rank: &dyn Fn(&str) -> usize,
    keep: Option<&Path>,
) -> (Vec<Entry>, Vec<Entry>) {
    let mut expired = Vec::new();
    retention_pass(root, entries, keep_hours, keep, &mut |entry, _| {
        expired.push(entry.clone());
        true
    });
    let left: Vec<Entry> = entries.iter().filter(|entry| !expired.iter().any(|gone| gone.path == entry.path)).cloned().collect();
    let mut over = Vec::new();
    limit_pass(root, &left, limit, keep, rank, &mut |entry, _| {
        over.push(entry.clone());
        true
    });
    (expired, over)
}
