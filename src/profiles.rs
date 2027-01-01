//! Per-account profile snapshots read from the League client, plus the rank
//! history recorded at every rank refresh.
//!
//! Owned champions and skins are only known to the League client while that
//! account is signed in, so a snapshot is taken after each login through the
//! app (and on demand). Files live in `%APPDATA%\LeagueAccounts\profiles\`,
//! named by a hash of `region:account_id` so no account data appears in paths.

use crate::logging::{self, Event, Reason};
use crate::models::{Account, AccountKey, OpggGame, OpggLpPoint, SeasonRank};
use crate::riot_client::LeagueApi;
use crate::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub mod insights;
mod store;

/// Rank history points kept per account (oldest dropped first).
const HISTORY_LIMIT: usize = 2_000;
/// Recent games kept from the client's match history.
pub const MATCH_COUNT: usize = 20;
/// Games asked from the client's match history at each sync.
const HISTORY_REQUEST: usize = 50;
/// Detailed game lookups per sync (each is one local request).
const DETAIL_LOOKUPS: usize = 30;
/// Games kept in the archive per account (newest kept): a safety cap far above
/// what years of play reach.
const ARCHIVE_LIMIT: usize = 60_000;
/// A standing that has not changed is still recorded this often, so the rank
/// chart has a timeline instead of waiting for the next LP change.
const HISTORY_HEARTBEAT_MS: u64 = 12 * 3_600_000;

/// Real champion ids are below this. The client's inventory also lists game-mode
/// copies of champions (e.g. `Jade_Ahri`, id 60103) that must not be counted.
pub const MAX_CHAMPION_ID: i64 = 1_000;

pub fn is_real_champion(id: i64) -> bool {
    id > 0 && id < MAX_CHAMPION_ID
}

/// Serializes writes: refresh workers and login threads may record at once.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Profile {
    /// Unix ms of the last successful snapshot.
    pub synced_at: u64,
    pub summoner_level: u32,
    pub profile_icon_id: i64,
    pub ranked: Vec<RankedQueue>,
    pub champions: Vec<OwnedChampion>,
    pub matches: Vec<MatchSummary>,
    pub wallet: Wallet,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct RankedQueue {
    /// Riot's queue type, e.g. `RANKED_SOLO_5x5`, `RANKED_FLEX_SR`, `RANKED_TFT`.
    pub queue: String,
    pub tier: String,
    pub division: String,
    pub lp: i64,
    pub wins: u32,
    pub losses: u32,
    /// Diamond and above: days left before LP decay when the snapshot was taken
    /// (Riot's `warnings.daysUntilDecay`); `None` when Riot gave no warning.
    pub decay_days: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct OwnedChampion {
    pub id: i64,
    pub name: String,
    pub alias: String,
    pub title: String,
    pub mastery_level: u32,
    pub mastery_points: u64,
    /// This season's mastery milestone (the client's "Seasonal Mastery").
    pub season_milestone: u32,
    /// Best grade of the season ("S+", "A-", ...), empty when none.
    pub highest_grade: String,
    /// Unix ms of the last game on the champion; 0 when unknown.
    pub last_played: u64,
    /// Unix ms when the champion was unlocked, when Riot reports it.
    pub purchased: u64,
    /// Owned non-default skins.
    pub skins: Vec<OwnedSkin>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct OwnedSkin {
    pub id: i64,
    pub name: String,
    /// Image path relative to CommunityDragon's game-data root, lower-cased.
    pub tile: String,
    /// `epic`, `legendary`, `mythic`, `ultimate`, ... or empty.
    pub rarity: String,
    pub chromas_owned: u32,
    pub chromas_total: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MatchSummary {
    pub game_id: i64,
    /// Unix ms when the game started.
    pub created: u64,
    pub duration_seconds: u64,
    pub queue_id: i64,
    pub mode: String,
    pub champion_id: i64,
    pub win: bool,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
    pub cs: u32,
    pub champion_level: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Wallet {
    pub rp: Option<i64>,
    pub blue_essence: Option<i64>,
}

/// One game in the account's archive. Client games and OP.GG match-list games
/// carry every field; games read from an OP.GG page's summary carry the result,
/// K/D/A, CS and OP Score only (their `duration_seconds` is 0).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MatchRecord {
    /// `client` or `opgg`.
    pub source: String,
    /// The client's game id; 0 for OP.GG games.
    pub game_id: i64,
    /// Unix ms when the game was created / started.
    pub created: u64,
    pub duration_seconds: u64,
    pub queue_id: i64,
    /// OP.GG's queue type (`SOLORANKED`, ...); empty for client games.
    pub queue: String,
    pub mode: String,
    pub champion_id: i64,
    /// Champion display name (always set for OP.GG games).
    pub champion: String,
    pub win: bool,
    pub remake: bool,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
    pub cs: u32,
    pub champion_level: u32,
    pub gold: u32,
    pub damage: u32,
    pub damage_taken: u32,
    pub damage_mitigated: u32,
    pub healing: u32,
    pub vision: u32,
    pub wards_placed: u32,
    pub wards_killed: u32,
    pub control_wards: u32,
    pub cc_seconds: u32,
    pub turret_kills: u32,
    /// The player's team totals, for kill participation and damage share.
    pub team_kills: u32,
    pub team_damage: u32,
    /// `TOP`, `JUNGLE`, `MIDDLE`, `BOTTOM`, `UTILITY` or empty.
    pub position: String,
    pub items: Vec<i64>,
    pub spells: Vec<i64>,
    pub largest_multi_kill: u32,
    pub double_kills: u32,
    pub triple_kills: u32,
    pub quadra_kills: u32,
    pub penta_kills: u32,
    pub first_blood: bool,
    /// OP Score times ten, OP.GG games only.
    pub op_score_x10: Option<u32>,
    /// `blue`, `red` or empty when unknown.
    pub side: String,
    /// Patch the game was played on, e.g. `16.24`.
    pub version: String,
    /// The game's average rank on OP.GG, e.g. `gold 3`.
    pub average_tier: String,
    pub killing_spree: u32,
    pub damage_objectives: u32,
    pub damage_turrets: u32,
    pub inhibitor_kills: u32,
    /// OP.GG's lane score, OP.GG games only.
    pub lane_score: Option<u32>,
    pub gold_spent: u32,
    /// Longest time alive in seconds.
    pub longest_life: u32,
    /// The client's end-of-game stats are in (exact double to penta kill
    /// counts, first blood, gold spent, longest life). OP.GG gives only the
    /// largest multikill.
    pub client_stats: bool,
    /// The player's team's objectives (client details only).
    pub objectives: Option<TeamObjectives>,
    /// The other nine players. Kept in the archive files only (never sent to
    /// the page in full): see [`insights`].
    #[serde(skip)]
    pub players: Vec<Player>,
}

/// What the player's team took in a game.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct TeamObjectives {
    pub dragons: u32,
    pub barons: u32,
    pub heralds: u32,
    pub grubs: u32,
    pub towers: u32,
    pub inhibitors: u32,
}

/// One of the other players of a game.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Player {
    /// Riot ID `Name#Tag`.
    pub name: String,
    pub champion_id: i64,
    /// On the player's team.
    pub ally: bool,
    /// `TOP`, `JUNGLE`, `MIDDLE`, `BOTTOM`, `UTILITY` or empty.
    pub position: String,
}

/// A Riot ID compared without case or spaces.
pub fn riot_id_key(name: &str) -> String {
    name.chars().filter(|c| !c.is_whitespace()).flat_map(char::to_lowercase).collect()
}

impl MatchRecord {
    /// Has full stats (damage, gold, length), not just the K/D/A summary.
    fn detailed(&self) -> bool {
        self.duration_seconds > 0
    }

    /// How much this copy of a game knows; the richer copy is kept as the base
    /// when two copies merge (the client's over OP.GG's).
    fn richness(&self) -> u32 {
        u32::from(self.source == "client") * 16
            + u32::from(self.detailed()) * 4
            + u32::from(self.objectives.is_some()) * 2
            + u32::from(self.team_kills > 0)
            + u32::from(!self.players.is_empty())
    }

    /// Fill what this copy lacks from another copy of the same game.
    fn absorb(&mut self, other: MatchRecord) {
        fn number<T: Default + PartialEq>(mine: &mut T, other: T) {
            if *mine == T::default() {
                *mine = other;
            }
        }
        number(&mut self.game_id, other.game_id);
        number(&mut self.duration_seconds, other.duration_seconds);
        number(&mut self.queue_id, other.queue_id);
        number(&mut self.queue, other.queue);
        number(&mut self.mode, other.mode);
        number(&mut self.champion_id, other.champion_id);
        number(&mut self.champion, other.champion);
        number(&mut self.cs, other.cs);
        number(&mut self.champion_level, other.champion_level);
        number(&mut self.gold, other.gold);
        number(&mut self.damage, other.damage);
        number(&mut self.damage_taken, other.damage_taken);
        number(&mut self.damage_mitigated, other.damage_mitigated);
        number(&mut self.healing, other.healing);
        number(&mut self.vision, other.vision);
        number(&mut self.wards_placed, other.wards_placed);
        number(&mut self.wards_killed, other.wards_killed);
        number(&mut self.control_wards, other.control_wards);
        number(&mut self.cc_seconds, other.cc_seconds);
        number(&mut self.turret_kills, other.turret_kills);
        number(&mut self.team_kills, other.team_kills);
        number(&mut self.team_damage, other.team_damage);
        number(&mut self.position, other.position);
        number(&mut self.items, other.items);
        number(&mut self.spells, other.spells);
        number(&mut self.largest_multi_kill, other.largest_multi_kill);
        number(&mut self.op_score_x10, other.op_score_x10);
        number(&mut self.side, other.side);
        number(&mut self.version, other.version);
        number(&mut self.average_tier, other.average_tier);
        number(&mut self.killing_spree, other.killing_spree);
        number(&mut self.damage_objectives, other.damage_objectives);
        number(&mut self.damage_turrets, other.damage_turrets);
        number(&mut self.inhibitor_kills, other.inhibitor_kills);
        number(&mut self.lane_score, other.lane_score);
        number(&mut self.objectives, other.objectives);
        number(&mut self.players, other.players);
        if !self.client_stats && other.client_stats {
            self.client_stats = true;
            self.double_kills = other.double_kills;
            self.triple_kills = other.triple_kills;
            self.quadra_kills = other.quadra_kills;
            self.penta_kills = other.penta_kills;
            self.first_blood = other.first_blood;
            self.gold_spent = other.gold_spent;
            self.longest_life = other.longest_life;
        }
    }
}

/// Two copies of one game become one: the richer copy is the base, the other
/// fills its gaps.
fn combine(existing: &mut MatchRecord, incoming: MatchRecord) {
    if incoming.richness() > existing.richness() {
        let old = std::mem::replace(existing, incoming);
        existing.absorb(old);
    } else {
        existing.absorb(incoming);
    }
}

/// When OP.GG's season history was last read for an account.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct OpggSync {
    /// Unix ms of the last successful read.
    pub at: u64,
    /// The whole match list was read once (later reads only add new games).
    pub complete: bool,
    /// Full history load: OP.GG's cursor to continue from (its own time text).
    pub cursor: String,
    /// Full history load: OP.GG has no older game.
    pub reached_end: bool,
    /// Full history load: the oldest game reached (unix ms).
    pub oldest: u64,
    /// Full history load: pages read in all runs.
    pub pages: u32,
    /// Full history load: unix ms of the last page read.
    pub loaded_at: u64,
    /// Full history load: why the last run stopped early (error code), empty when fine.
    pub error: String,
}

/// One rank observation, recorded when the standing changes.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct RankPoint {
    /// Unix ms.
    pub at: u64,
    /// `lol` (Solo/Duo), `flex` or `tft`.
    pub mode: String,
    pub tier: String,
    pub division: String,
    pub lp: i64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
}

fn directory() -> std::io::Result<PathBuf> {
    let directory = app_data_dir()?.join("profiles");
    std::fs::create_dir_all(&directory)?;
    Ok(directory)
}

fn file_stem(key: &AccountKey) -> String {
    let digest = Sha256::digest(format!("{}:{}", key.region, key.account_id.to_lowercase()));
    digest.iter().take(12).map(|byte| format!("{byte:02x}")).collect()
}

fn profile_path(directory: &Path, key: &AccountKey) -> PathBuf {
    directory.join(format!("{}.json", file_stem(key)))
}

fn history_path(directory: &Path, key: &AccountKey) -> PathBuf {
    directory.join(format!("{}.ranks.json", file_stem(key)))
}

fn seasons_path(directory: &Path, key: &AccountKey) -> PathBuf {
    directory.join(format!("{}.seasons.json", file_stem(key)))
}

/// Past seasons' ranks, newest first.
pub fn seasons(key: &AccountKey) -> Vec<SeasonRank> {
    directory()
        .map(|directory| read_json(&seasons_path(&directory, key)))
        .unwrap_or_default()
}

fn ladder_path(directory: &Path, key: &AccountKey) -> PathBuf {
    directory.join(format!("{}.ladder.json", file_stem(key)))
}

/// The account's place on its server's ladder, as last read from OP.GG.
pub fn ladder(key: &AccountKey) -> Option<crate::models::LadderRank> {
    let ladder: crate::models::LadderRank = directory().map(|directory| read_json(&ladder_path(&directory, key))).unwrap_or_default();
    (ladder.rank > 0).then_some(ladder)
}

/// Keep the ladder place OP.GG shows (nothing changes when the page gave none).
pub fn store_ladder(key: &AccountKey, ladder: Option<&crate::models::LadderRank>) {
    let Some(ladder) = ladder else { return };
    let _lock = WRITE_LOCK.lock();
    let Ok(directory) = directory() else { return };
    if let Err(error) = write_json(&ladder_path(&directory, key), ladder) {
        logging::record(Event::ProfileSaveFailed, Reason::from_error(&error));
    }
}

/// Keep OP.GG's latest list of past seasons.
pub fn store_seasons(key: &AccountKey, seasons: &[SeasonRank]) {
    if seasons.is_empty() {
        return;
    }
    let _lock = WRITE_LOCK.lock();
    let Ok(directory) = directory() else { return };
    let path = seasons_path(&directory, key);
    if read_json::<Vec<SeasonRank>>(&path) == seasons {
        return;
    }
    if let Err(error) = write_json(&path, &seasons) {
        logging::record(Event::ProfileSaveFailed, Reason::from_error(&error));
    }
}

/// Add OP.GG's recorded LP points to the rank history (points this app already
/// has for about the same moment are kept as they are).
pub fn record_opgg_lp(key: &AccountKey, points: &[OpggLpPoint]) {
    if points.is_empty() {
        return;
    }
    let _lock = WRITE_LOCK.lock();
    let Ok(directory) = directory() else { return };
    let path = history_path(&directory, key);
    let mut history: Vec<RankPoint> = read_json(&path);
    let mut added = false;
    for point in points {
        let known = history.iter().any(|existing| existing.mode == "lol" && existing.at.abs_diff(point.at) < 5 * 60_000);
        if known {
            continue;
        }
        history.push(RankPoint { at: point.at, mode: "lol".into(), tier: point.tier.clone(), division: point.division.clone(), lp: point.lp });
        added = true;
    }
    if !added {
        return;
    }
    history.sort_by_key(|point| point.at);
    if history.len() > HISTORY_LIMIT {
        let excess = history.len() - HISTORY_LIMIT;
        history.drain(..excess);
    }
    if let Err(error) = write_json(&path, &history) {
        logging::record(Event::ProfileSaveFailed, Reason::from_error(&error));
    }
}

/// Every archived game, newest first.
pub fn archive(key: &AccountKey) -> Vec<MatchRecord> {
    let _lock = WRITE_LOCK.lock();
    let Ok(directory) = directory() else { return Vec::new() };
    store::load(&directory, &file_stem(key))
}

/// The account's games since `since` (unix ms), newest first.
pub fn games_since(key: &AccountKey, since: u64) -> Vec<MatchRecord> {
    let _lock = WRITE_LOCK.lock();
    let Ok(directory) = directory() else { return Vec::new() };
    store::load_since(&directory, &file_stem(key), since)
}

/// The same game reported twice: by id, or (across sources) by a close start
/// time with the same K/D/A.
fn same_game(a: &MatchRecord, b: &MatchRecord) -> bool {
    if a.game_id != 0 && a.game_id == b.game_id {
        return true;
    }
    if a.game_id != 0 && b.game_id != 0 {
        return false;
    }
    // OP.GG games have no id: about the same start time and the same champion
    // (the page summary and the match list round start times differently).
    if a.source == "opgg" && b.source == "opgg" {
        return a.champion.eq_ignore_ascii_case(&b.champion)
            && (a.created.abs_diff(b.created) < 120_000
                || (a.created.abs_diff(b.created) < 20 * 60_000 && (a.kills, a.deaths, a.assists) == (b.kills, b.deaths, b.assists)));
    }
    // The client gives the time the game was created, OP.GG a time up to a whole
    // game later: the same score and CS within three hours is the same game.
    let gap = a.created.abs_diff(b.created);
    (a.kills, a.deaths, a.assists) == (b.kills, b.deaths, b.assists)
        && (gap < 20 * 60_000 || (gap < 3 * 3_600_000 && a.cs == b.cs))
}

/// Farthest apart two copies of one game can be (see [`same_game`]).
const SAME_GAME_WINDOW: u64 = 3 * 3_600_000;

/// Merge copies of the same game (an OP.GG copy beside the client's, or a game
/// read twice), newest first. Sorted by time, so each game is compared only
/// with the games of the few hours around it.
fn dedupe(archive: &mut Vec<MatchRecord>) {
    let mut games = std::mem::take(archive);
    games.sort_by_key(|game| std::cmp::Reverse(game.created));
    let mut kept: Vec<MatchRecord> = Vec::with_capacity(games.len());
    for game in games {
        let mut hit = None;
        for index in (0..kept.len()).rev() {
            // A merged copy can carry the other source's time: look a little further.
            if kept[index].created > game.created + 2 * SAME_GAME_WINDOW {
                break;
            }
            if same_game(&kept[index], &game) {
                hit = Some(index);
                break;
            }
        }
        match hit {
            Some(index) => combine(&mut kept[index], game),
            None => kept.push(game),
        }
    }
    kept.sort_by_key(|game| std::cmp::Reverse(game.created));
    kept.truncate(ARCHIVE_LIMIT);
    *archive = kept;
}

/// Add games to the archive; copies of a game already there fill in what it
/// lacks. Returns how many games were new.
fn merge_into(archive: &mut Vec<MatchRecord>, incoming: Vec<MatchRecord>) -> usize {
    let before = archive.len();
    archive.extend(incoming);
    dedupe(archive);
    archive.len().saturating_sub(before)
}

pub fn merge_games(key: &AccountKey, incoming: Vec<MatchRecord>) -> usize {
    if incoming.is_empty() {
        return 0;
    }
    let _lock = WRITE_LOCK.lock();
    let Ok(directory) = directory() else { return 0 };
    let stem = file_stem(key);
    let before = store::load(&directory, &stem);
    let mut games = before.clone();
    let added = merge_into(&mut games, incoming);
    if games != before {
        if let Err(error) = store::save(&directory, &stem, &before, &games) {
            logging::record(Event::ProfileSaveFailed, Reason::from_error(&error));
            return 0;
        }
    }
    added
}

/// Bytes the account's game archive takes on disk.
pub fn archive_size(key: &AccountKey) -> u64 {
    directory().map(|directory| store::size(&directory, &file_stem(key))).unwrap_or(0)
}

/// OP.GG's `queueType` as the client's queue id, so both sources filter alike.
pub(crate) fn opgg_queue_id(queue: &str) -> i64 {
    match queue {
        "SOLORANKED" => 420,
        "FLEXRANKED" => 440,
        "NORMAL" | "DRAFT" => 400,
        "BLIND" => 430,
        "QUICKPLAY" | "SWIFTPLAY" => 490,
        "ARAM" => 450,
        "ARENA" | "CHERRY" => 1700,
        "URF" | "ARURF" => 900,
        "BOT" => 800,
        _ => 0,
    }
}

/// Games listed on the account's OP.GG page, recorded at every rank refresh.
pub fn record_opgg_games(key: &AccountKey, games: &[OpggGame]) -> usize {
    let records = games
        .iter()
        .map(|game| MatchRecord {
            source: "opgg".into(),
            created: game.start,
            queue_id: opgg_queue_id(&game.queue),
            queue: game.queue.clone(),
            champion: game.champion.clone(),
            win: game.win == Some(true),
            remake: game.win.is_none(),
            kills: game.kills,
            deaths: game.deaths,
            assists: game.assists,
            cs: game.cs,
            op_score_x10: game.op_score_x10,
            ..MatchRecord::default()
        })
        .collect();
    merge_games(key, records)
}

fn opgg_sync_path(directory: &Path, key: &AccountKey) -> PathBuf {
    directory.join(format!("{}.opgg.json", file_stem(key)))
}

pub fn opgg_sync(key: &AccountKey) -> OpggSync {
    directory()
        .map(|directory| read_json(&opgg_sync_path(&directory, key)))
        .unwrap_or_default()
}

pub fn store_opgg_sync(key: &AccountKey, sync: &OpggSync) {
    let _lock = WRITE_LOCK.lock();
    let Ok(directory) = directory() else { return };
    if let Err(error) = write_json(&opgg_sync_path(&directory, key), sync) {
        logging::record(Event::ProfileSaveFailed, Reason::from_error(&error));
    }
}

/// The archive already has this game with full stats.
pub fn has_detailed(archive: &[MatchRecord], game: &MatchRecord) -> bool {
    archive.iter().any(|existing| existing.detailed() && same_game(existing, game))
}

pub(crate) fn read_json<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> T {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub(crate) fn write_json(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    let parent = path.parent().ok_or_else(|| std::io::Error::other("no parent directory"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer(&mut file, value).map_err(std::io::Error::other)?;
    file.flush()?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn extra_path(directory: &Path, key: &AccountKey) -> PathBuf {
    directory.join(format!("{}.extra.json", file_stem(key)))
}

/// Loot, mastery, challenges and shops of one account (see `collection`).
pub(crate) fn load_extra(key: &AccountKey) -> Option<crate::collection::Extra> {
    let path = extra_path(&directory().ok()?, key);
    path.exists().then(|| read_json(&path))
}

pub(crate) fn save_extra(key: &AccountKey, extra: &crate::collection::Extra) -> std::io::Result<()> {
    let _lock = WRITE_LOCK.lock();
    write_json(&extra_path(&directory()?, key), extra)
}

pub fn load(key: &AccountKey) -> Option<Profile> {
    let path = profile_path(&directory().ok()?, key);
    path.exists().then(|| read_json(&path))
}

pub fn history(key: &AccountKey) -> Vec<RankPoint> {
    directory()
        .map(|directory| read_json(&history_path(&directory, key)))
        .unwrap_or_default()
}

pub fn save(key: &AccountKey, profile: &Profile) -> std::io::Result<()> {
    let _lock = WRITE_LOCK.lock();
    let result = directory().and_then(|directory| write_json(&profile_path(&directory, key), profile));
    if let Err(error) = &result {
        logging::record(Event::ProfileSaveFailed, Reason::from_error(error));
    }
    result
}

/// Forget everything stored for a deleted account.
pub fn remove(key: &AccountKey) {
    let _lock = WRITE_LOCK.lock();
    if let Ok(directory) = directory() {
        let _ = std::fs::remove_file(profile_path(&directory, key));
        let _ = std::fs::remove_file(history_path(&directory, key));
        store::remove(&directory, &file_stem(key));
        let _ = std::fs::remove_file(seasons_path(&directory, key));
        let _ = std::fs::remove_file(opgg_sync_path(&directory, key));
        let _ = std::fs::remove_file(extra_path(&directory, key));
    }
}

/// Every stored profile, for searching skins across accounts.
pub fn load_all(accounts: &[Account]) -> Vec<(AccountKey, Profile)> {
    accounts
        .iter()
        .filter_map(|account| load(&account.key()).map(|profile| (account.key(), profile)))
        .collect()
}

/// Append a point when the standing differs from the last one for that mode.
fn push_point(points: &mut Vec<RankPoint>, point: RankPoint) -> bool {
    let unchanged = points.iter().rev().find(|last| last.mode == point.mode).is_some_and(|last| {
        last.tier.eq_ignore_ascii_case(&point.tier)
            && last.division.eq_ignore_ascii_case(&point.division)
            && last.lp == point.lp
            && point.at.saturating_sub(last.at) < HISTORY_HEARTBEAT_MS
    });
    if unchanged {
        return false;
    }
    points.push(point);
    if points.len() > HISTORY_LIMIT {
        let excess = points.len() - HISTORY_LIMIT;
        points.drain(..excess);
    }
    true
}

fn rankable(tier: &str) -> bool {
    !tier.is_empty() && !tier.eq_ignore_ascii_case("Error")
}

/// Record the account's current LoL and TFT standing after a rank refresh.
pub fn record_ranks(account: &Account) {
    let mut candidates = Vec::new();
    let at = now_ms();
    if rankable(&account.tier) && account.rank_provenance.as_ref().is_none_or(|p| p.error.is_none()) {
        candidates.push(RankPoint {
            at,
            mode: "lol".into(),
            tier: account.tier.clone(),
            division: account.division.clone(),
            lp: account.lp.trim().parse().unwrap_or(0),
        });
    }
    if rankable(&account.tft.tier) && account.tft_provenance.as_ref().is_none_or(|p| p.error.is_none()) {
        candidates.push(RankPoint {
            at,
            mode: "tft".into(),
            tier: account.tft.tier.clone(),
            division: account.tft.division.clone(),
            lp: account.tft.lp.trim().parse().unwrap_or(0),
        });
    }
    append_points(&account.key(), candidates);
}

fn append_points(key: &AccountKey, candidates: Vec<RankPoint>) {
    if candidates.is_empty() {
        return;
    }
    let _lock = WRITE_LOCK.lock();
    let Ok(directory) = directory() else { return };
    let path = history_path(&directory, key);
    let mut points: Vec<RankPoint> = read_json(&path);
    let mut changed = false;
    for point in candidates {
        changed |= push_point(&mut points, point);
    }
    if changed {
        if let Err(error) = write_json(&path, &points) {
            logging::record(Event::ProfileSaveFailed, Reason::from_error(&error));
        }
    }
}

// ------------------------------------------------------------------ parsing

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().trim().to_owned()
}

fn int(value: &Value) -> i64 {
    value.as_i64().or_else(|| value.as_f64().map(|v| v as i64)).unwrap_or(0)
}

fn uint(value: &Value) -> u32 {
    u32::try_from(int(value).max(0)).unwrap_or(u32::MAX)
}

/// `/lol-game-data/assets/ASSETS/Characters/Ahri/Skins/Skin14/Images/x.jpg`
/// → `assets/characters/ahri/skins/skin14/images/x.jpg` (CommunityDragon's layout).
pub fn game_data_path(path: &str) -> String {
    path.trim()
        .strip_prefix("/lol-game-data/assets/")
        .unwrap_or_default()
        .to_lowercase()
}

/// `.../rarity-gem-icons/legendary.png` → `legendary`.
fn rarity_from_gem(path: &str) -> String {
    Path::new(path)
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

fn owned(value: &Value) -> bool {
    value["ownership"]["owned"].as_bool().unwrap_or(false)
}

pub fn parse_champions(inventory: &Value, mastery: Option<&Value>) -> Vec<OwnedChampion> {
    let mastery: HashMap<i64, (u32, u64, u32, String, u64)> = mastery
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .map(|entry| {
                    (
                        int(&entry["championId"]),
                        (
                            uint(&entry["championLevel"]),
                            int(&entry["championPoints"]).max(0) as u64,
                            uint(&entry["championSeasonMilestone"]),
                            text(&entry["highestGrade"]),
                            int(&entry["lastPlayTime"]).max(0) as u64,
                        ),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let mut champions: Vec<OwnedChampion> = inventory
        .as_array()
        .into_iter()
        .flatten()
        .filter(|champion| is_real_champion(int(&champion["id"])) && owned(champion))
        // A free-rotation or trial champion is not owned.
        .filter(|champion| !champion["ownership"]["rental"]["rented"].as_bool().unwrap_or(false))
        .map(|champion| {
            let id = int(&champion["id"]);
            let (mastery_level, mastery_points, season_milestone, highest_grade, last_played) = mastery.get(&id).cloned().unwrap_or_default();
            let skins = champion["skins"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|skin| !skin["isBase"].as_bool().unwrap_or(false) && owned(skin))
                .map(|skin| {
                    let chromas = skin["chromas"].as_array().map(Vec::as_slice).unwrap_or_default();
                    OwnedSkin {
                        id: int(&skin["id"]),
                        name: text(&skin["name"]),
                        tile: game_data_path(skin["tilePath"].as_str().unwrap_or_default()),
                        rarity: rarity_from_gem(skin["rarityGemPath"].as_str().unwrap_or_default()),
                        chromas_owned: chromas.iter().filter(|chroma| owned(chroma)).count() as u32,
                        chromas_total: chromas.len() as u32,
                    }
                })
                .collect();
            OwnedChampion {
                id,
                name: text(&champion["name"]),
                alias: text(&champion["alias"]),
                title: text(&champion["title"]),
                mastery_level,
                mastery_points,
                season_milestone,
                highest_grade,
                last_played,
                purchased: int(&champion["purchased"]).max(0) as u64,
                skins,
            }
        })
        .collect();
    champions.sort_by_key(|champion| champion.name.to_lowercase());
    champions
}

pub fn parse_ranked(stats: &Value) -> Vec<RankedQueue> {
    stats["queues"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|queue| {
            let name = text(&queue["queueType"]);
            if name.is_empty() {
                return None;
            }
            let tier = text(&queue["tier"]);
            let division = text(&queue["division"]);
            Some(RankedQueue {
                queue: name,
                tier: if tier.is_empty() || tier == "NONE" { "Unranked".into() } else { title_case(&tier) },
                division: if division == "NA" { String::new() } else { division },
                lp: int(&queue["leaguePoints"]),
                wins: uint(&queue["wins"]),
                losses: uint(&queue["losses"]),
                decay_days: decay_days(&queue["warnings"]),
            })
        })
        .collect()
}

/// Days before decay from a ranked queue's `warnings` (null below Diamond).
/// Shown only when Riot says so (`displayDecayWarning`) or the count is low.
fn decay_days(warnings: &Value) -> Option<i64> {
    let days = warnings["daysUntilDecay"].as_i64()?;
    // Kept even when Riot hides the warning: without it the card falls back
    // to an estimate from an older game and shows a wrong date.
    (days >= 0).then_some(days)
}

fn title_case(value: &str) -> String {
    let lower = value.to_lowercase();
    let mut chars = lower.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

pub fn parse_matches(history: &Value) -> Vec<MatchSummary> {
    history["games"]["games"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|game| {
            // The current-summoner endpoint lists only the player's own participant.
            let player = game["participants"].as_array()?.first()?;
            let stats = &player["stats"];
            Some(MatchSummary {
                game_id: int(&game["gameId"]),
                created: int(&game["gameCreation"]).max(0) as u64,
                duration_seconds: int(&game["gameDuration"]).max(0) as u64,
                queue_id: int(&game["queueId"]),
                mode: text(&game["gameMode"]),
                champion_id: int(&player["championId"]),
                win: stats["win"].as_bool().unwrap_or(false),
                kills: uint(&stats["kills"]),
                deaths: uint(&stats["deaths"]),
                assists: uint(&stats["assists"]),
                cs: uint(&stats["totalMinionsKilled"]) + uint(&stats["neutralMinionsKilled"]),
                champion_level: uint(&stats["champLevel"]),
            })
        })
        .take(MATCH_COUNT)
        .collect()
}

/// The player's lane from the client's legacy `timeline` fields.
pub(crate) fn position(lane: &str, role: &str) -> String {
    match (lane, role) {
        ("TOP", _) => "TOP",
        ("JUNGLE", _) => "JUNGLE",
        ("MIDDLE" | "MID", _) => "MIDDLE",
        ("BOTTOM" | "BOT", "DUO_SUPPORT") => "UTILITY",
        ("BOTTOM" | "BOT", _) => "BOTTOM",
        _ => "",
    }
    .to_owned()
}

/// One client game as an archive record. `puuid` picks the player in a full
/// game (all ten participants); the history list holds only the player.
pub fn parse_client_game(game: &Value, puuid: &str) -> Option<MatchRecord> {
    let identities = game["participantIdentities"].as_array();
    let participants = game["participants"].as_array()?;
    let participant_id = identities
        .and_then(|list| {
            list.iter()
                .find(|identity| !puuid.is_empty() && identity["player"]["puuid"].as_str() == Some(puuid))
        })
        .map(|identity| int(&identity["participantId"]));
    let player = match participant_id {
        Some(id) => participants.iter().find(|participant| int(&participant["participantId"]) == id)?,
        None if participants.len() == 1 => participants.first()?,
        None => return None,
    };
    let stats = &player["stats"];
    let team = int(&player["teamId"]);
    let teammates = || participants.iter().filter(move |participant| int(&participant["teamId"]) == team);
    let full = participants.len() > 1;
    let duration = int(&game["gameDuration"]).max(0) as u64;
    Some(MatchRecord {
        source: "client".into(),
        game_id: int(&game["gameId"]),
        created: int(&game["gameCreation"]).max(0) as u64,
        duration_seconds: duration,
        queue_id: int(&game["queueId"]),
        queue: String::new(),
        mode: text(&game["gameMode"]),
        champion_id: int(&player["championId"]),
        champion: String::new(),
        win: stats["win"].as_bool().unwrap_or(false),
        remake: duration > 0 && duration < 300 || stats["gameEndedInEarlySurrender"].as_bool().unwrap_or(false),
        kills: uint(&stats["kills"]),
        deaths: uint(&stats["deaths"]),
        assists: uint(&stats["assists"]),
        cs: uint(&stats["totalMinionsKilled"]) + uint(&stats["neutralMinionsKilled"]),
        champion_level: uint(&stats["champLevel"]),
        gold: uint(&stats["goldEarned"]),
        damage: uint(&stats["totalDamageDealtToChampions"]),
        damage_taken: uint(&stats["totalDamageTaken"]),
        damage_mitigated: uint(&stats["damageSelfMitigated"]),
        healing: uint(&stats["totalHeal"]),
        vision: uint(&stats["visionScore"]),
        wards_placed: uint(&stats["wardsPlaced"]),
        wards_killed: uint(&stats["wardsKilled"]),
        control_wards: uint(&stats["visionWardsBoughtInGame"]),
        cc_seconds: uint(&stats["timeCCingOthers"]),
        turret_kills: uint(&stats["turretKills"]),
        team_kills: if full { teammates().map(|mate| uint(&mate["stats"]["kills"])).sum() } else { 0 },
        team_damage: if full { teammates().map(|mate| uint(&mate["stats"]["totalDamageDealtToChampions"])).sum() } else { 0 },
        position: position(
            player["timeline"]["lane"].as_str().unwrap_or_default(),
            player["timeline"]["role"].as_str().unwrap_or_default(),
        ),
        items: (0..7).map(|slot| int(&stats[format!("item{slot}")])).filter(|item| *item > 0).collect(),
        spells: [int(&player["spell1Id"]), int(&player["spell2Id"])].into_iter().filter(|spell| *spell > 0).collect(),
        largest_multi_kill: uint(&stats["largestMultiKill"]),
        double_kills: uint(&stats["doubleKills"]),
        triple_kills: uint(&stats["tripleKills"]),
        quadra_kills: uint(&stats["quadraKills"]),
        penta_kills: uint(&stats["pentaKills"]),
        first_blood: stats["firstBloodKill"].as_bool().unwrap_or(false) || stats["firstBloodAssist"].as_bool().unwrap_or(false),
        op_score_x10: None,
        side: match team {
            100 => "blue".into(),
            200 => "red".into(),
            _ => String::new(),
        },
        version: patch(game["gameVersion"].as_str().unwrap_or_default()),
        average_tier: String::new(),
        killing_spree: uint(&stats["largestKillingSpree"]),
        damage_objectives: uint(&stats["damageDealtToObjectives"]),
        damage_turrets: uint(&stats["damageDealtToTurrets"]),
        inhibitor_kills: uint(&stats["inhibitorKills"]),
        lane_score: None,
        gold_spent: uint(&stats["goldSpent"]),
        longest_life: uint(&stats["longestTimeSpentLiving"]),
        client_stats: true,
        objectives: if full {
            game["teams"].as_array().and_then(|teams| teams.iter().find(|entry| int(&entry["teamId"]) == team)).map(|entry| TeamObjectives {
                dragons: uint(&entry["dragonKills"]),
                barons: uint(&entry["baronKills"]),
                heralds: uint(&entry["riftHeraldKills"]),
                grubs: uint(&entry["hordeKills"]),
                towers: uint(&entry["towerKills"]),
                inhibitors: uint(&entry["inhibitorKills"]),
            })
        } else {
            None
        },
        players: if full { client_players(game, participants, int(&player["participantId"]), team) } else { Vec::new() },
    })
}

/// `16.24.734.1234` → `16.24`.
fn patch(version: &str) -> String {
    version.split('.').take(2).collect::<Vec<_>>().join(".")
}

/// The other players of a full client game, with their Riot IDs.
fn client_players(game: &Value, participants: &[Value], me: i64, team: i64) -> Vec<Player> {
    let identities = game["participantIdentities"].as_array().map(Vec::as_slice).unwrap_or_default();
    participants
        .iter()
        .filter(|participant| int(&participant["participantId"]) != me)
        .filter_map(|participant| {
            let id = int(&participant["participantId"]);
            let identity = identities.iter().find(|identity| int(&identity["participantId"]) == id)?;
            let game_name = text(&identity["player"]["gameName"]);
            let tag = text(&identity["player"]["tagLine"]);
            let name = if game_name.is_empty() { text(&identity["player"]["summonerName"]) } else if tag.is_empty() { game_name } else { format!("{game_name}#{tag}") };
            // Bots have no name.
            (!name.is_empty()).then(|| Player {
                name,
                champion_id: int(&participant["championId"]),
                ally: int(&participant["teamId"]) == team,
                position: position(
                    participant["timeline"]["lane"].as_str().unwrap_or_default(),
                    participant["timeline"]["role"].as_str().unwrap_or_default(),
                ),
            })
        })
        .collect()
}

/// `{"RP": 1350}` or `{"lol_blue_essence": 4200}`: the first number in the body.
fn wallet_amount(body: Option<Value>) -> Option<i64> {
    let body = body?;
    body.as_i64()
        .or_else(|| body.as_object()?.values().find_map(Value::as_i64))
}

/// What a sync could read: the snapshot and the games for the archive.
/// `None` = the client is not ready (no summoner or no champion inventory
/// yet); the caller retries.
pub fn collect(api: &LeagueApi, previous: Option<&Profile>, key: &AccountKey) -> Option<(Profile, Vec<MatchRecord>)> {
    let summoner = api.get_json("/lol-summoner/v1/current-summoner")?;
    let summoner_id = int(&summoner["summonerId"]);
    if summoner_id <= 0 {
        return None;
    }
    let inventory = api.get_json(&format!("/lol-champions/v1/inventories/{summoner_id}/champions"))?;
    if inventory.as_array().is_none_or(Vec::is_empty) {
        return None;
    }
    let mastery = api.get_json("/lol-champion-mastery/v1/local-player/champion-mastery");
    let champions = parse_champions(&inventory, mastery.as_ref());
    let ranked = api.get_json("/lol-ranked/v1/current-ranked-stats").map(|stats| parse_ranked(&stats));
    let history = api.get_json(&format!(
        "/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex={}",
        HISTORY_REQUEST - 1
    ));
    let matches = history.as_ref().map(parse_matches);
    let puuid = text(&summoner["puuid"]);
    let known: std::collections::HashSet<i64> = archive(key)
        .into_iter()
        // Games read in full already (ten players, team objectives).
        .filter(|game| game.source == "client" && game.team_kills > 0 && game.objectives.is_some())
        .map(|game| game.game_id)
        .collect();
    let mut lookups = 0;
    let records: Vec<MatchRecord> = history
        .as_ref()
        .and_then(|history| history["games"]["games"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|game| {
            let id = int(&game["gameId"]);
            // The full game adds team totals (kill participation, damage share).
            if !known.contains(&id) && lookups < DETAIL_LOOKUPS {
                lookups += 1;
                if let Some(full) = api.get_json(&format!("/lol-match-history/v1/games/{id}")) {
                    if let Some(record) = parse_client_game(&full, &puuid) {
                        return Some(record);
                    }
                }
            }
            parse_client_game(game, &puuid)
        })
        .collect();
    let wallet = Wallet {
        rp: wallet_amount(api.get_json("/lol-inventory/v1/wallet/RP")),
        blue_essence: wallet_amount(api.get_json("/lol-inventory/v1/wallet/lol_blue_essence")),
    };
    // A part that failed to load keeps what the last sync saw.
    let profile = Profile {
        synced_at: now_ms(),
        summoner_level: uint(&summoner["summonerLevel"]),
        profile_icon_id: int(&summoner["profileIconId"]),
        ranked: ranked
            .or_else(|| previous.map(|profile| profile.ranked.clone()))
            .unwrap_or_default(),
        champions,
        matches: matches
            .filter(|matches| !matches.is_empty())
            .or_else(|| previous.map(|profile| profile.matches.clone()))
            .unwrap_or_default(),
        wallet: Wallet {
            rp: wallet.rp.or(previous.and_then(|profile| profile.wallet.rp)),
            blue_essence: wallet.blue_essence.or(previous.and_then(|profile| profile.wallet.blue_essence)),
        },
    };
    Some((profile, records))
}

/// Store a fresh snapshot and add its ranked standing to the rank history.
pub fn store_snapshot(key: &AccountKey, profile: &Profile, games: Vec<MatchRecord>) -> std::io::Result<()> {
    save(key, profile)?;
    // Client games know the champion id only; name it from the inventory.
    let names: HashMap<i64, String> = profile.champions.iter().map(|c| (c.id, c.name.clone())).collect();
    let games = games
        .into_iter()
        .map(|mut game| {
            if let Some(name) = names.get(&game.champion_id) {
                game.champion = name.clone();
            }
            game
        })
        .collect();
    merge_games(key, games);
    let points = profile
        .ranked
        .iter()
        .filter_map(|queue| {
            let mode = match queue.queue.as_str() {
                "RANKED_SOLO_5x5" => "lol",
                "RANKED_FLEX_SR" => "flex",
                "RANKED_TFT" => "tft",
                _ => return None,
            };
            (queue.tier != "Unranked").then(|| RankPoint {
                at: profile.synced_at,
                mode: mode.into(),
                tier: queue.tier.clone(),
                division: queue.division.clone(),
                lp: queue.lp,
            })
        })
        .collect();
    append_points(key, points);
    logging::record(Event::ProfileSynced, Reason::None);
    Ok(())
}
