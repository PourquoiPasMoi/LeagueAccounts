//! Where the recordings folder's space goes, and what the existing keeping
//! rules would delete right now. One pass over the folder; nothing is changed
//! here.

use super::library::{self, Entry};
use super::relocate;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Sum {
    pub bytes: u64,
    pub count: u32,
}

impl Sum {
    fn add(&mut self, bytes: u64) {
        self.bytes += bytes;
        self.count += 1;
    }
}

/// An account folder's space, or a mode group's, or a month's.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    /// Account folder, mode group or `YYYY-MM`.
    pub name: String,
    pub games: Sum,
    pub clips: Sum,
}

/// A recording the rules would delete.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Removal {
    pub path: String,
    pub name: String,
    pub account: String,
    /// Freed: the video and the files that go with it.
    pub bytes: u64,
    pub started_at: u64,
    /// "age" (past its keeping time) or "limit" (over the disk limit).
    pub why: &'static str,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub root: String,
    /// Free bytes on the recordings drive (`None` when Windows does not say).
    pub free: Option<u64>,
    /// The disk limit (0 = none). It counts the videos only.
    pub limit: u64,
    pub games: Sum,
    pub clips: Sum,
    /// The separate sound files of recordings (`.tracks`).
    pub tracks: Sum,
    /// Details beside the videos, replays and teammates' recordings.
    pub other: Sum,
    /// Locked recordings (part of games and clips).
    pub locked: Sum,
    pub accounts: Vec<Share>,
    /// Sound-track bytes per account folder (same names as `accounts`).
    pub account_tracks: BTreeMap<String, u64>,
    pub modes: Vec<Share>,
    /// Newest month first.
    pub months: Vec<Share>,
    pub removals: Vec<Removal>,
}

/// The files of a folder (not of its subfolders) with their sizes.
fn sizes(folder: &Path) -> impl Iterator<Item = (std::path::PathBuf, u64)> {
    std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|file| file.metadata().ok().filter(std::fs::Metadata::is_file).map(|metadata| (file.path(), metadata.len())))
}

/// `YYYY-MM` of a unix time in ms, shifted by the viewer's offset from UTC.
pub fn month(at: u64, offset_minutes: i64) -> String {
    let days = (at as i64 / 1000 + offset_minutes * 60).div_euclid(86_400);
    // Civil date from days since 1970-01-01.
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day = shifted - era * 146_097;
    let year_of_era = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let day_of_year = day - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let month = if month_index < 10 { month_index + 3 } else { month_index - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}")
}

fn started(entry: &Entry) -> u64 {
    entry.meta.as_ref().map(|meta| meta.started_at).filter(|at| *at > 0).unwrap_or(entry.modified)
}

fn share<'a>(list: &'a mut Vec<Share>, name: &str) -> &'a mut Share {
    let index = list.iter().position(|share| share.name == name).unwrap_or_else(|| {
        list.push(Share { name: name.to_owned(), ..Share::default() });
        list.len() - 1
    });
    &mut list[index]
}

/// The report of the folder. `keep_hours`, `limit` and `rank` are the rules
/// the automatic clean-up uses; `keep` is the recording being made.
pub fn report(
    root: &Path,
    offset_minutes: i64,
    keep_hours: &dyn Fn(&str) -> u32,
    limit: u64,
    rank: &dyn Fn(&str) -> usize,
    keep: Option<&Path>,
) -> Report {
    let entries = library::list(root);
    let mut report = Report { root: root.display().to_string(), free: relocate::free_space(root), limit, ..Report::default() };
    for entry in &entries {
        let clip = entry.kind == "clip";
        if clip { &mut report.clips } else { &mut report.games }.add(entry.size);
        if library::is_locked(entry) {
            report.locked.add(entry.size);
        }
        for (list, name) in [
            (&mut report.accounts, entry.account.clone()),
            (&mut report.modes, library::group_of(entry).to_owned()),
            (&mut report.months, month(started(entry), offset_minutes)),
        ] {
            let share = share(list, &name);
            if clip { &mut share.clips } else { &mut share.games }.add(entry.size);
        }
    }
    // Everything that is not a listed video: sound files, details, leftovers.
    for account in std::fs::read_dir(root).into_iter().flatten().flatten() {
        if !account.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let name = account.file_name().to_string_lossy().into_owned();
        let games = account.path().join(library::GAMES);
        let clips = account.path().join(library::CLIPS);
        if !games.is_dir() && !clips.is_dir() {
            // Kept replays and teammates' recordings (no Games or Clips inside).
            if name == library::TEAM || name == "Replays" {
                for (_, bytes) in sizes(&account.path()) {
                    report.other.add(bytes);
                }
            }
            continue;
        }
        for folder in [&games, &clips] {
            for (path, bytes) in sizes(folder) {
                if !path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("mp4")) {
                    report.other.add(bytes);
                }
            }
            for (_, bytes) in sizes(&folder.join(library::TRACKS)) {
                report.tracks.add(bytes);
                *report.account_tracks.entry(name.clone()).or_default() += bytes;
            }
        }
    }
    let total = |share: &Share| share.games.bytes + share.clips.bytes;
    report.accounts.sort_by_key(|share| std::cmp::Reverse(total(share)));
    report.modes.sort_by_key(|share| std::cmp::Reverse(total(share)));
    report.months.sort_by(|a, b| b.name.cmp(&a.name));
    let (expired, over) = library::preview_tidy(root, &entries, keep_hours, limit, rank, keep);
    report.removals = expired
        .iter()
        .map(|entry| (entry, "age"))
        .chain(over.iter().map(|entry| (entry, "limit")))
        .map(|(entry, why)| {
            let extra: u64 = library::resolve(root, &entry.path)
                .map(|video| library::companions(&video).iter().filter_map(|file| std::fs::metadata(file).ok()).map(|metadata| metadata.len()).sum())
                .unwrap_or(0);
            Removal { path: entry.path.clone(), name: entry.name.clone(), account: entry.account.clone(), bytes: entry.size + extra, started_at: started(entry), why }
        })
        .collect();
    report
}
