//! Champion builds for champ select: runes, summoner spells, items and skill
//! order from OP.GG's champion statistics, and putting the chosen ones into
//! the League client.
//!
//! Everything here goes through the League client's own local API, the same
//! calls its interface makes and the ones Riot allows companion apps (OP.GG,
//! Blitz, Porofessor) to use: create or edit a rune page, pick summoner spells
//! for the local player, save an item set. Nothing picks, locks, bans or
//! dodges, nothing reads or touches the game process, and nothing reveals
//! information the client hides.

use crate::logging::{self, Event, Reason};
use crate::riot_client::LeagueApi;
use crate::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

const OPGG_API: &str = "https://lol-api-champion.op.gg/api/global/champions";
const GAME_DATA: &str = "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/";
/// Names of rune pages and item sets this app creates. Only pages with this
/// prefix are ever edited without asking.
pub const PREFIX: &str = "LC:";
/// The prefix earlier builds used; such pages and item sets are still ours and are replaced.
const OLD_PREFIX: &str = "Companion:";
/// A build is fetched again after this long (OP.GG updates a few times a day).
const BUILD_TTL: Duration = Duration::from_secs(30 * 60);
/// A build or the tier list on disk is used without asking OP.GG for this long.
const DISK_TTL: Duration = Duration::from_secs(2 * 3600);
const TIER_LIST_TTL: Duration = Duration::from_secs(6 * 3600);
/// Cached game data (rune, item and spell names) is refreshed after this long.
const GAME_DATA_TTL: Duration = Duration::from_secs(3 * 24 * 3600);

static CLIENT: LazyLock<Option<reqwest::blocking::Client>> = LazyLock::new(|| {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build()
        .ok()
});

/// Ranked (Summoner's Rift, any queue), ARAM or ARAM: Mayhem statistics. Mayhem has no runes: its items and
/// augments come from OP.GG's Mayhem pages (`mayhem.rs`), spells and skill order from the ARAM numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Ranked,
    Aram,
    Mayhem,
}

impl Mode {
    pub fn parse(value: &str) -> Self {
        if value.eq_ignore_ascii_case("mayhem") {
            Self::Mayhem
        } else if value.eq_ignore_ascii_case("aram") {
            Self::Aram
        } else {
            Self::Ranked
        }
    }
    /// ARAM or ARAM: Mayhem: the Howling Abyss, no lanes, no matchups.
    pub fn is_aram(self) -> bool {
        self != Self::Ranked
    }
    /// Whether the mode has rune pages (Mayhem has none: augments take their place).
    pub fn has_runes(self) -> bool {
        self != Self::Mayhem
    }
    fn path(self) -> &'static str {
        match self {
            Self::Ranked => "ranked",
            Self::Aram | Self::Mayhem => "aram",
        }
    }
}

/// OP.GG's lane names; the client's (`middle`, `bottom`, `utility`) map to them.
pub fn opgg_position(value: &str) -> &'static str {
    match value.to_ascii_lowercase().as_str() {
        "top" => "top",
        "jungle" => "jungle",
        "mid" | "middle" => "mid",
        "adc" | "bottom" | "bot" => "adc",
        "support" | "utility" => "support",
        _ => "",
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rates {
    pub games: u64,
    pub win_rate: f64,
    pub pick_rate: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionShare {
    pub position: String,
    pub role_rate: f64,
    pub win_rate: f64,
    pub games: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunePage {
    pub primary_style: i64,
    pub sub_style: i64,
    /// Keystone, three primary runes, two secondary runes, three shards.
    pub perks: Vec<i64>,
    #[serde(flatten)]
    pub rates: Rates,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdSet {
    pub ids: Vec<i64>,
    #[serde(flatten)]
    pub rates: Rates,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillOrder {
    /// Skill per level, `Q`/`W`/`E`/`R`.
    pub order: Vec<String>,
    /// Max order, e.g. `Q E W`.
    pub priority: Vec<String>,
    #[serde(flatten)]
    pub rates: Rates,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Matchup {
    pub champion_id: i64,
    pub games: u64,
    /// This champion's win rate in the matchup.
    pub win_rate: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChampionBuild {
    pub champion_id: i64,
    /// The opposing champion the numbers are for, 0 for no matchup.
    pub target: i64,
    /// How the champion did against `target` (from OP.GG's matchup list).
    pub matchup: Option<Matchup>,
    pub mode: Mode,
    /// OP.GG lane (`top`, `jungle`, `mid`, `adc`, `support`), empty for ARAM.
    pub position: String,
    pub positions: Vec<PositionShare>,
    pub tier: Option<i64>,
    pub rank: Option<i64>,
    pub win_rate: f64,
    pub pick_rate: f64,
    pub ban_rate: f64,
    pub games: u64,
    /// Empty in ARAM: Mayhem (no runes there).
    pub rune_pages: Vec<RunePage>,
    pub spells: Vec<IdSet>,
    pub starter_items: Vec<IdSet>,
    pub core_items: Vec<IdSet>,
    pub boots: Vec<IdSet>,
    /// Single items most often finished, minus the core and boots.
    pub situational: Vec<IdSet>,
    /// Max orders by how often they are played, each with its usual level order.
    pub skills: Vec<SkillOrder>,
    pub weak_against: Vec<Matchup>,
    pub strong_against: Vec<Matchup>,
    /// Every opponent with enough games, most played first (the matchup picker).
    pub opponents: Vec<Matchup>,
    /// ARAM: Mayhem: the champion's augments, best first (OP.GG's Mayhem page).
    pub augments: Vec<crate::mayhem::Augment>,
    /// Where the items and augments of a Mayhem build come from; empty when they are the ARAM numbers
    /// (Mayhem's own page could not be read).
    pub source: String,
}

fn rates(entry: &Value) -> Rates {
    let games = entry["play"].as_u64().unwrap_or(0);
    let wins = entry["win"].as_u64().unwrap_or(0);
    Rates {
        games,
        win_rate: if games > 0 { wins as f64 / games as f64 } else { 0.0 },
        pick_rate: entry["pick_rate"].as_f64().unwrap_or(0.0),
    }
}

fn ids(entry: &Value) -> Vec<i64> {
    entry.as_array().into_iter().flatten().filter_map(Value::as_i64).collect()
}

fn id_sets(list: &Value, limit: usize) -> Vec<IdSet> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter(|entry| !ids(&entry["ids"]).is_empty())
        .take(limit)
        .map(|entry| IdSet { ids: ids(&entry["ids"]), rates: rates(entry) })
        .collect()
}

/// OP.GG's champion statistics as a build. `target` is the opposing champion
/// the data was asked for (0 = none).
pub fn parse_build(champion_id: i64, mode: Mode, position: &str, target: i64, data: &Value) -> Option<ChampionBuild> {
    let summary = &data["summary"];
    let average = &summary["average_stats"];
    let positions: Vec<PositionShare> = summary["positions"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|entry| PositionShare {
            position: opgg_position(entry["name"].as_str().unwrap_or_default()).to_owned(),
            role_rate: entry["stats"]["role_rate"].as_f64().unwrap_or(0.0),
            win_rate: entry["stats"]["win_rate"].as_f64().unwrap_or(0.0),
            games: entry["stats"]["play"].as_u64().unwrap_or(0),
        })
        .filter(|entry| !entry.position.is_empty())
        .collect();
    // Stats for the lane itself when OP.GG lists it, else the champion's.
    let lane = summary["positions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| opgg_position(entry["name"].as_str().unwrap_or_default()) == position)
        .map(|entry| &entry["stats"]);
    let stats = lane.unwrap_or(average);
    let tier = &stats["tier_data"];

    // Rune pages: the most played variants of each rune-tree combination
    // (OP.GG groups them), then single pages as fallback.
    let mut rune_pages: Vec<RunePage> = data["rune_pages"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|group| group["builds"].as_array().into_iter().flatten().take(2).map(move |build| (build, group)))
        .chain(data["runes"].as_array().into_iter().flatten().map(|build| (build, build)))
        .filter_map(|(build, group)| {
            let mut perks = ids(&build["primary_rune_ids"]);
            perks.extend(ids(&build["secondary_rune_ids"]));
            perks.extend(ids(&build["stat_mod_ids"]));
            (perks.len() == 9).then(|| RunePage {
                primary_style: build["primary_page_id"].as_i64().unwrap_or(0),
                sub_style: build["secondary_page_id"].as_i64().unwrap_or(0),
                perks,
                rates: Rates { pick_rate: build["pick_rate"].as_f64().or_else(|| group["pick_rate"].as_f64()).unwrap_or(0.0), ..rates(build) },
            })
        })
        .filter(|page| page.rates.games > 0)
        .fold(Vec::<RunePage>::new(), |mut pages, page| {
            if pages.len() < 8 && !pages.iter().any(|known| known.perks == page.perks) {
                pages.push(page);
            }
            pages
        });
    if mode == Mode::Mayhem {
        // Mayhem has no runes (the ARAM answer still lists them).
        rune_pages.clear();
    } else if rune_pages.is_empty() {
        return None;
    }

    let core_items = id_sets(&data["core_items"], 8);
    let boots = id_sets(&data["boots"], 4);
    let taken: Vec<i64> = core_items.iter().take(1).chain(boots.iter().take(1)).flat_map(|set| set.ids.clone()).collect();
    let situational: Vec<IdSet> = id_sets(&data["last_items"], 24)
        .into_iter()
        .filter(|set| set.ids.iter().all(|id| !taken.contains(id)))
        .take(12)
        .collect();

    let skills: Vec<SkillOrder> = data["skill_masteries"]
        .as_array()
        .into_iter()
        .flatten()
        .take(3)
        .filter_map(|mastery| {
            let build = mastery["builds"].as_array().and_then(|builds| builds.first());
            let order: Vec<String> = build
                .map(|build| build["order"].as_array().into_iter().flatten().filter_map(|skill| skill.as_str().map(str::to_owned)).collect())
                .unwrap_or_default();
            (!order.is_empty()).then(|| SkillOrder {
                order,
                priority: mastery["ids"].as_array().into_iter().flatten().filter_map(|skill| skill.as_str().map(str::to_owned)).collect(),
                // The max order's own numbers, not those of its most played level order.
                rates: rates(mastery),
            })
        })
        .collect();

    // Matchups with enough games to mean something.
    let all: Vec<Matchup> = data["counters"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let games = entry["play"].as_u64()?;
            Some(Matchup {
                champion_id: entry["champion_id"].as_i64()?,
                games,
                win_rate: entry["win"].as_u64().unwrap_or(0) as f64 / games.max(1) as f64,
            })
        })
        .collect();
    let matchup = all.iter().find(|entry| entry.champion_id == target && target > 0).cloned();
    let mut matchups = all.clone();
    let most = matchups.iter().map(|matchup| matchup.games).max().unwrap_or(0);
    matchups.retain(|matchup| matchup.games >= (most / 40).max(30));
    matchups.sort_by(|left, right| left.win_rate.total_cmp(&right.win_rate));
    let weak_against = matchups.iter().take(5).cloned().collect();
    let strong_against = matchups.iter().rev().take(5).cloned().collect();
    let mut opponents = all;
    opponents.retain(|matchup| matchup.games >= 30);
    opponents.sort_by_key(|matchup| std::cmp::Reverse(matchup.games));
    opponents.truncate(40);

    Some(ChampionBuild {
        champion_id,
        target,
        matchup,
        mode,
        position: position.to_owned(),
        positions,
        tier: tier["tier"].as_i64().or_else(|| average["tier"].as_i64()),
        rank: tier["rank"].as_i64().or_else(|| average["rank"].as_i64()),
        win_rate: stats["win_rate"].as_f64().unwrap_or(0.0),
        pick_rate: stats["pick_rate"].as_f64().unwrap_or(0.0),
        ban_rate: stats["ban_rate"].as_f64().unwrap_or(0.0),
        games: stats["play"].as_u64().unwrap_or(0),
        rune_pages,
        spells: id_sets(&data["summoner_spells"], 4),
        starter_items: id_sets(&data["starter_items"], 5),
        core_items,
        boots,
        situational,
        skills,
        weak_against,
        strong_against,
        opponents,
        augments: Vec::new(),
        source: String::new(),
    })
}

/// The shared HTTP client (OP.GG pages and APIs), for the other modules that read OP.GG.
pub(crate) fn http() -> Option<&'static reqwest::blocking::Client> {
    CLIENT.as_ref()
}

fn get_json(url: &str) -> Result<Value, Reason> {
    let client = CLIENT.as_ref().ok_or(Reason::Request)?;
    let response = client.get(url).send().map_err(|error| Reason::from_request(&error))?;
    let response = response.error_for_status().map_err(|error| Reason::from_request(&error))?;
    let text = response.text().map_err(|_| Reason::ResponseBody)?;
    serde_json::from_str(&text).map_err(|_| Reason::ResponseBody)
}

/// An OP.GG answer kept on disk (`cache\builds`): used while younger than
/// `ttl`, and when OP.GG cannot be reached, whatever its age. One request per
/// champion, lane and matchup, never a bulk download.
fn get_json_cached(url: &str, name: &str, ttl: Duration) -> Result<Value, Reason> {
    let path = app_data_dir().ok().map(|directory| directory.join("cache").join("builds").join(name));
    let read = || path.as_ref().and_then(|path| serde_json::from_slice::<Value>(&std::fs::read(path).ok()?).ok());
    let fresh = path
        .as_ref()
        .and_then(|path| std::fs::metadata(path).ok()?.modified().ok())
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age < ttl);
    if fresh {
        if let Some(value) = read() {
            return Ok(value);
        }
    }
    match get_json(url) {
        Ok(value) => {
            if let Some(path) = &path {
                if let Some(directory) = path.parent() {
                    let _ = std::fs::create_dir_all(directory);
                }
                let _ = std::fs::write(path, value.to_string());
            }
            Ok(value)
        }
        Err(reason) => read().ok_or(reason),
    }
}

type BuildKey = (i64, Mode, String, i64);
static BUILDS: LazyLock<Mutex<HashMap<BuildKey, (Instant, ChampionBuild)>>> = LazyLock::new(Default::default);
/// OP.GG's tier list (every champion's lanes and numbers, ~190 KB) and when it was read.
static TIER_LIST: LazyLock<Mutex<Option<(Instant, Value)>>> = LazyLock::new(Default::default);

fn tier_list() -> Result<Value, Reason> {
    if let Ok(cache) = TIER_LIST.lock() {
        if let Some((at, list)) = cache.as_ref() {
            if at.elapsed() < Duration::from_secs(3600) {
                return Ok(list.clone());
            }
        }
    }
    let list = get_json_cached(&format!("{OPGG_API}/ranked"), "tier-list.json", TIER_LIST_TTL)?;
    if let Ok(mut cache) = TIER_LIST.lock() {
        *cache = Some((Instant::now(), list.clone()));
    }
    Ok(list)
}

/// OP.GG's ARAM list (every champion's tier and numbers, ~85 KB). ARAM: Mayhem has no list of its own.
static ARAM_LIST: LazyLock<Mutex<Option<(Instant, Value)>>> = LazyLock::new(Default::default);

fn aram_list() -> Result<Value, Reason> {
    if let Ok(cache) = ARAM_LIST.lock() {
        if let Some((at, list)) = cache.as_ref() {
            if at.elapsed() < Duration::from_secs(3600) {
                return Ok(list.clone());
            }
        }
    }
    let list = get_json_cached(&format!("{OPGG_API}/aram"), "aram-list.json", TIER_LIST_TTL)?;
    if let Ok(mut cache) = ARAM_LIST.lock() {
        *cache = Some((Instant::now(), list.clone()));
    }
    Ok(list)
}

/// ARAM champions ranked by OP.GG's ARAM tier list: the strongest 15, or when
/// `only` is not empty just those champions (the bench, or Mayhem's cards).
pub fn aram_suggestions(only: &[i64]) -> Result<Vec<Suggestion>, Reason> {
    Ok(aram_picks(&aram_list()?, only))
}

/// The ranking itself, from an answer already in hand.
pub fn aram_picks(list: &Value, only: &[i64]) -> Vec<Suggestion> {
    let mut picks: Vec<Suggestion> = list["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|champion| {
            let id = champion["id"].as_i64()?;
            if !only.is_empty() && !only.contains(&id) {
                return None;
            }
            let stats = &champion["average_stats"];
            let games = stats["play"].as_u64().unwrap_or(0);
            if games == 0 {
                return None;
            }
            Some(Suggestion {
                champion_id: id,
                tier: stats["tier_data"]["tier"].as_i64().unwrap_or(5),
                rank: stats["tier_data"]["rank"].as_i64().unwrap_or(999),
                games,
                win_rate: stats["win_rate"].as_f64().unwrap_or(0.0),
                pick_rate: stats["pick_rate"].as_f64().unwrap_or(0.0),
            })
        })
        .collect();
    picks.sort_by_key(|pick| pick.rank);
    if only.is_empty() {
        picks.truncate(15);
    }
    picks
}

// ---------------------------------------------------------------- ARAM: Mayhem

const MAYHEM_PAGES: &str = "https://op.gg/lol/modes/aram-mayhem";
/// Mayhem's pages change with the patch, a few times a week; each is 65 to 140 KB on the wire, so what was read is
/// kept a day (and used whatever its age when OP.GG cannot be reached).
const MAYHEM_TTL: Duration = Duration::from_secs(24 * 3600);
/// After a failed read of a page nothing asks for it again for this long (a slow or blocked line must not be hit on
/// every hover, sort or plan).
const RETRY_AFTER_FAILURE: Duration = Duration::from_secs(10 * 60);
static FAILED_PAGES: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);
/// One champion's two pages are read by one caller at a time: a second caller waits and then finds them cached.
static MAYHEM_FETCH: Mutex<()> = Mutex::new(());

fn get_text(url: &str) -> Result<String, Reason> {
    let client = CLIENT.as_ref().ok_or(Reason::Request)?;
    let response = client.get(url).send().map_err(|error| Reason::from_request(&error))?;
    let response = response.error_for_status().map_err(|error| Reason::from_request(&error))?;
    response.text().map_err(|_| Reason::ResponseBody)
}

/// A parsed OP.GG page kept on disk (a few KB; the page itself is 60 to 140 KB): fresh for `ttl`, and used
/// whatever its age when OP.GG cannot be reached.
fn cached_page<T: serde::Serialize + serde::de::DeserializeOwned>(url: &str, name: &str, ttl: Duration, parse: impl FnOnce(&str) -> Option<T>) -> Result<T, Reason> {
    let path = app_data_dir().ok().map(|directory| directory.join("cache").join("builds").join(name));
    let read = || path.as_ref().and_then(|path| serde_json::from_slice::<T>(&std::fs::read(path).ok()?).ok());
    let fresh = path.as_ref().and_then(|path| std::fs::metadata(path).ok()?.modified().ok()).and_then(|modified| SystemTime::now().duration_since(modified).ok()).is_some_and(|age| age < ttl);
    if fresh {
        if let Some(value) = read() {
            return Ok(value);
        }
    }
    let recently_failed = FAILED_PAGES.lock().ok().and_then(|failed| failed.get(url).map(|at| at.elapsed() < RETRY_AFTER_FAILURE)).unwrap_or(false);
    if recently_failed {
        return read().ok_or(Reason::Request);
    }
    match get_text(url).and_then(|html| parse(&html).ok_or(Reason::ResponseBody)) {
        Ok(value) => {
            if let Ok(mut failed) = FAILED_PAGES.lock() {
                failed.remove(url);
            }
            if let Some(path) = &path {
                if let Some(directory) = path.parent() {
                    let _ = std::fs::create_dir_all(directory);
                }
                if let Ok(text) = serde_json::to_vec(&value) {
                    let _ = std::fs::write(path, text);
                }
            }
            Ok(value)
        }
        Err(reason) => {
            if let Ok(mut failed) = FAILED_PAGES.lock() {
                failed.insert(url.to_owned(), Instant::now());
            }
            read().ok_or(reason)
        }
    }
}

type MayhemListCache = Mutex<Option<(Instant, Vec<crate::mayhem::ListEntry>)>>;
static MAYHEM_LIST: LazyLock<MayhemListCache> = LazyLock::new(Default::default);

/// OP.GG's Mayhem tier list (every champion's address key, tier and rank; one ~140 KB page, kept for hours).
pub fn mayhem_list() -> Result<Vec<crate::mayhem::ListEntry>, Reason> {
    if let Ok(cache) = MAYHEM_LIST.lock() {
        if let Some((at, list)) = cache.as_ref() {
            if at.elapsed() < Duration::from_secs(3600) {
                return Ok(list.clone());
            }
        }
    }
    let list = cached_page(MAYHEM_PAGES, "mayhem-list.json", TIER_LIST_TTL, |html| Some(crate::mayhem::parse_list(html)).filter(|list| !list.is_empty()))?;
    if let Ok(mut cache) = MAYHEM_LIST.lock() {
        *cache = Some((Instant::now(), list.clone()));
    }
    Ok(list)
}

/// Mayhem champions ranked by OP.GG's Mayhem tier list (the offered cards, or the strongest 15).
pub fn mayhem_suggestions(only: &[i64]) -> Result<Vec<Suggestion>, Reason> {
    let mut picks: Vec<Suggestion> = mayhem_list()?
        .into_iter()
        .filter(|entry| only.is_empty() || only.contains(&entry.id))
        .map(|entry| Suggestion { champion_id: entry.id, tier: entry.tier, rank: entry.rank, games: 0, win_rate: 0.0, pick_rate: 0.0 })
        .collect();
    picks.sort_by_key(|pick| pick.rank);
    if only.is_empty() {
        picks.truncate(15);
    }
    Ok(picks)
}

/// Mayhem's own items and augments for the champion, replacing the ARAM ones of `build`. When OP.GG's Mayhem pages
/// cannot be read the ARAM items stay (and `source` stays empty, so the page says so).
fn apply_mayhem(build: &mut ChampionBuild) {
    let Ok(list) = mayhem_list() else { return };
    let Some(key) = list.iter().find(|entry| entry.id == build.champion_id).map(|entry| entry.key.clone()) else { return };
    let _one_at_a_time = MAYHEM_FETCH.lock().unwrap_or_else(|poison| poison.into_inner());
    let items = cached_page(&format!("{MAYHEM_PAGES}/{key}/items"), &format!("mayhem-{}-items.json", build.champion_id), MAYHEM_TTL, crate::mayhem::parse_items);
    let augments = cached_page(&format!("{MAYHEM_PAGES}/{key}/augments"), &format!("mayhem-{}-augments.json", build.champion_id), MAYHEM_TTL, |html| {
        Some(crate::mayhem::parse_augments(html)).filter(|list| !list.is_empty())
    });
    if let Ok(items) = items {
        let sets = |rows: &[crate::mayhem::ItemRow], limit: usize| -> Vec<IdSet> {
            rows.iter().take(limit).map(|row| IdSet { ids: row.ids.clone(), rates: Rates { games: row.games, win_rate: row.win_rate, pick_rate: row.pick_rate } }).collect()
        };
        build.core_items = sets(&items.core, 8);
        build.boots = sets(&items.boots, 4);
        if !items.starter.is_empty() {
            build.starter_items = sets(&items.starter, 5);
        }
        let taken: Vec<i64> = build.core_items.iter().take(1).chain(build.boots.iter().take(1)).flat_map(|set| set.ids.clone()).collect();
        build.situational = sets(&items.items, 24).into_iter().filter(|set| set.ids.iter().all(|id| !taken.contains(id))).take(12).collect();
        build.source = "OP.GG".to_owned();
    }
    if let Ok(augments) = augments {
        build.augments = augments;
        build.source = "OP.GG".to_owned();
    }
}

/// Each champion's lanes, most played first.
fn main_positions(champion_id: i64) -> Vec<String> {
    let Ok(list) = tier_list() else { return Vec::new() };
    let champion = list["data"].as_array().into_iter().flatten().find(|champion| champion["id"].as_i64() == Some(champion_id));
    let Some(positions) = champion.and_then(|champion| champion["positions"].as_array()) else { return Vec::new() };
    let mut lanes: Vec<(f64, String)> = positions
        .iter()
        .map(|entry| (entry["stats"]["role_rate"].as_f64().unwrap_or(0.0), opgg_position(entry["name"].as_str().unwrap_or_default()).to_owned()))
        .filter(|(_, lane)| !lane.is_empty())
        .collect();
    lanes.sort_by(|left, right| right.0.total_cmp(&left.0));
    lanes.into_iter().map(|(_, lane)| lane).collect()
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    pub champion_id: i64,
    pub tier: i64,
    pub rank: i64,
    pub games: u64,
    pub win_rate: f64,
    pub pick_rate: f64,
}

/// The strongest champions in a lane right now, from OP.GG's tier list.
pub fn lane_suggestions(position: &str) -> Result<Vec<Suggestion>, Reason> {
    let lane = opgg_position(position);
    let list = tier_list()?;
    let mut picks: Vec<Suggestion> = list["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|champion| {
            let entry = champion["positions"].as_array()?.iter().find(|entry| lane.is_empty() || opgg_position(entry["name"].as_str().unwrap_or_default()) == lane)?;
            let stats = &entry["stats"];
            Some(Suggestion {
                champion_id: champion["id"].as_i64()?,
                tier: stats["tier_data"]["tier"].as_i64().unwrap_or(5),
                rank: stats["tier_data"]["rank"].as_i64().unwrap_or(999),
                games: stats["play"].as_u64().unwrap_or(0),
                win_rate: stats["win_rate"].as_f64().unwrap_or(0.0),
                pick_rate: stats["pick_rate"].as_f64().unwrap_or(0.0),
            })
        })
        .collect();
    picks.sort_by_key(|pick| pick.rank);
    picks.truncate(15);
    Ok(picks)
}

/// The build for a champion in a lane (or its main lane when `position` is
/// empty), optionally against one opposing champion (`target`, 0 = none).
pub fn champion_build(champion_id: i64, mode: Mode, position: &str, target: i64) -> Result<ChampionBuild, Reason> {
    let position = match mode {
        Mode::Aram | Mode::Mayhem => "none".to_owned(),
        Mode::Ranked => match opgg_position(position) {
            "" => main_positions(champion_id).into_iter().next().unwrap_or_else(|| "mid".to_owned()),
            lane => lane.to_owned(),
        },
    };
    // OP.GG has no matchups for ARAM, and a champion is not its own opponent.
    let target = if mode.is_aram() || target == champion_id || !(0..100_000).contains(&target) { 0 } else { target };
    let key = (champion_id, mode, position.clone(), target);
    if let Ok(cache) = BUILDS.lock() {
        if let Some((at, build)) = cache.get(&key) {
            if at.elapsed() < BUILD_TTL {
                return Ok(build.clone());
            }
        }
    }
    let (url, name) = if target > 0 {
        (format!("{OPGG_API}/{}/{champion_id}/{position}?target_champion={target}", mode.path()), format!("{}-{champion_id}-{position}-vs{target}.json", mode.path()))
    } else {
        (format!("{OPGG_API}/{}/{champion_id}/{position}", mode.path()), format!("{}-{champion_id}-{position}.json", mode.path()))
    };
    let result = get_json_cached(&url, &name, DISK_TTL)
        .and_then(|body| parse_build(champion_id, mode, if mode.is_aram() { "" } else { &position }, target, &body["data"]).ok_or(Reason::ResponseBody));
    match result {
        Ok(mut build) => {
            if mode == Mode::Mayhem {
                apply_mayhem(&mut build);
            }
            // The matchup's own numbers come from the plain build's list (the answer repeats it).
            if target > 0 && build.matchup.is_none() {
                build.matchup = champion_build(champion_id, mode, &position, 0).ok().and_then(|plain| plain.opponents.into_iter().find(|entry| entry.champion_id == target));
            }
            if let Ok(mut cache) = BUILDS.lock() {
                cache.insert(key, (Instant::now(), build.clone()));
            }
            Ok(build)
        }
        Err(reason) => {
            logging::record(Event::BuildFetchFailed, reason);
            Err(reason)
        }
    }
}

// ---------------------------------------------------------------- one build to follow

/// The enemy team as champ select shows it: how many deal mostly magic or
/// physical damage, are tanks, or heal a lot.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Threats {
    pub magic: u32,
    pub physical: u32,
    pub tanks: u32,
    pub healers: u32,
}

/// Which of the build's options the player picked (indexes into the lists as
/// OP.GG ordered them, most played first).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Selection {
    pub starter: usize,
    pub core: usize,
    pub boots: usize,
}

/// One build to follow: a start, the core in buying order, six items to
/// finish, and what to swap in.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalBuild {
    pub starter: Vec<i64>,
    /// The chosen core items in the order OP.GG lists them (the order players buy them).
    pub core: Vec<i64>,
    /// Six items in the order to buy them (boots second, like most players).
    pub order: Vec<i64>,
    /// Good replacements, best first.
    pub situational: Vec<i64>,
    /// The boots players take, the chosen ones first.
    pub boots: Vec<i64>,
    /// Items picked because of the enemy team.
    pub adapted: Vec<Adaptation>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Adaptation {
    pub item: i64,
    /// `magicResist`, `armor` or `antiHeal`.
    pub reason: String,
}

type ItemTest = fn(&ItemInfo) -> bool;

/// Turn OP.GG's lists into one build: the most played start and core, the
/// most played boots (or defensive boots against a mostly magic or physical
/// team), then finished items by popularity, with resistances and anti-heal
/// moved up when the enemy team calls for them. Only items this champion's
/// players actually build are used.
pub fn final_build(build: &ChampionBuild, items: &HashMap<i64, ItemInfo>, threats: Threats, pick: Selection) -> FinalBuild {
    let finished = |id: &i64| items.get(id).is_none_or(|info| info.finished && info.price >= 2000 && !info.has("Boots") && !info.has("Consumable"));
    let enemies = f64::from((threats.magic + threats.physical).max(1));
    let magic_heavy = threats.magic >= 3 && f64::from(threats.magic) / enemies >= 0.6;
    let physical_heavy = threats.physical >= 3 && f64::from(threats.physical) / enemies >= 0.6;

    let starter = build.starter_items.get(pick.starter).or(build.starter_items.first()).map(|set| set.ids.clone()).unwrap_or_default();
    let chosen = build.core_items.get(pick.core).or(build.core_items.first());
    let core_order: Vec<i64> = chosen.map(|set| set.ids.clone()).unwrap_or_default();
    let core: Vec<i64> = core_order.iter().copied().filter(finished).collect();
    let mut adapted = Vec::new();

    // Boots: the most played, or the defensive pair this champion's players also buy.
    let boot_options: Vec<i64> = build.boots.iter().filter_map(|set| set.ids.first().copied()).collect();
    let defensive_boots = |category: &str| boot_options.iter().copied().find(|id| items.get(id).is_some_and(|info| info.has(category)));
    let mut boots = boot_options.get(pick.boots).or(boot_options.first()).copied();
    let wanted_boots = if magic_heavy { Some(("SpellBlock", "magicResist")) } else if physical_heavy { Some(("Armor", "armor")) } else { None };
    if let Some((category, reason)) = wanted_boots {
        if let Some(id) = defensive_boots(category) {
            boots = Some(id);
            adapted.push(Adaptation { item: id, reason: reason.to_owned() });
        }
    }

    // Candidates after the core: the most finished items, then other cores' items.
    let mut candidates: Vec<(i64, f64)> = Vec::new();
    let mut push = |id: i64, score: f64| {
        if !candidates.iter().any(|(known, _)| *known == id) {
            candidates.push((id, score));
        }
    };
    for set in &build.situational {
        if let Some(id) = set.ids.first() {
            push(*id, set.rates.pick_rate);
        }
    }
    for (index, set) in build.core_items.iter().enumerate() {
        if index == pick.core.min(build.core_items.len().saturating_sub(1)) {
            continue;
        }
        for id in &set.ids {
            push(*id, set.rates.pick_rate * 0.5);
        }
    }
    let mut candidates: Vec<(i64, f64)> = candidates.into_iter().filter(|(id, _)| finished(id) && !core.contains(id)).collect();
    candidates.sort_by(|left, right| right.1.total_cmp(&left.1));

    let mut order: Vec<i64> = Vec::new();
    if let Some(first) = core.first() {
        order.push(*first);
    }
    if let Some(boots) = boots {
        order.push(boots);
    }
    order.extend(core.iter().skip(1));

    // One item for each need the enemy team creates.
    let mut needs: Vec<(&str, ItemTest)> = Vec::new();
    if threats.healers >= 2 {
        needs.push(("antiHeal", |info| info.anti_heal));
    }
    if magic_heavy {
        needs.push(("magicResist", |info| info.has("SpellBlock")));
    }
    if physical_heavy {
        needs.push(("armor", |info| info.has("Armor")));
    }
    let mut extra: Vec<i64> = Vec::new();
    for (reason, test) in needs {
        // Boots alone do not answer a whole team of one damage type.
        let covered = order.iter().chain(&extra).any(|id| items.get(id).is_some_and(|info| !info.has("Boots") && test(info)));
        if covered {
            continue;
        }
        let found = candidates.iter().map(|(id, _)| *id).find(|id| !extra.contains(id) && items.get(id).is_some_and(test));
        // No anti-heal among this champion's usual items: the standard one for its damage.
        let fallback = || {
            let core_has = |category: &str| core.iter().filter(|id| items.get(id).is_some_and(|info| info.has(category))).count() >= 2;
            let id = if core_has("SpellDamage") { 3165 } else if core_has("CriticalStrike") { 3033 } else { 6609 };
            (reason == "antiHeal" && items.contains_key(&id) && !order.contains(&id)).then_some(id)
        };
        if let Some(id) = found.or_else(fallback) {
            extra.push(id);
            adapted.push(Adaptation { item: id, reason: reason.to_owned() });
        }
    }
    // Adapted items right after the core, then the most built items.
    for id in extra.iter().chain(candidates.iter().map(|(id, _)| id)) {
        if order.len() >= 6 {
            break;
        }
        if !order.contains(id) {
            order.push(*id);
        }
    }
    let situational = candidates.iter().map(|(id, _)| *id).filter(|id| !order.contains(id)).take(8).collect();
    let mut boot_list: Vec<i64> = boots.into_iter().collect();
    for id in &boot_options {
        if !boot_list.contains(id) {
            boot_list.push(*id);
        }
    }
    boot_list.truncate(4);
    FinalBuild { starter, core: core_order, order, situational, boots: boot_list, adapted }
}

// ---------------------------------------------------------------- game data (names and icons)

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Asset {
    pub name: String,
    /// Image path for the `lacache` scheme (lower-case game-data path).
    pub icon: String,
    /// Total gold cost (items only; 0 otherwise and then left out).
    #[serde(skip_serializing_if = "is_zero")]
    pub price: i64,
    /// Runes: what the end-of-game screen shows ("Total Damage Dealt: @eogvar1@").
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub stats: Vec<String>,
    /// Summoner spells only: the cooldown in seconds the client lists (0 otherwise and then left out).
    #[serde(skip_serializing_if = "is_zero")]
    pub cooldown: i64,
}

fn is_zero(value: &i64) -> bool {
    *value == 0
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuneStyle {
    pub name: String,
    pub icon: String,
    /// Rune rows: keystones, three rows, then the shard rows.
    pub slots: Vec<Vec<i64>>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameAssets {
    pub perks: HashMap<i64, Asset>,
    pub styles: HashMap<i64, RuneStyle>,
    pub items: HashMap<i64, Asset>,
    pub spells: HashMap<i64, Asset>,
    /// What each item gives, for choosing items against the enemy team.
    #[serde(skip)]
    pub item_info: HashMap<i64, ItemInfo>,
    /// Items that give summoner spell haste (Ionian Boots of Lucidity ...): item id to the haste its text states.
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub summoner_haste: HashMap<i64, i64>,
    /// Runes that give summoner spell haste (Cosmic Insight): rune id to the haste its text states.
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub rune_haste: HashMap<i64, i64>,
    /// The rune trees holding such a rune: a player with one of them as a tree might have it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub haste_trees: Vec<i64>,
}

#[derive(Clone, Debug, Default)]
pub struct ItemInfo {
    pub categories: Vec<String>,
    pub price: i64,
    /// Builds into nothing: a finished item.
    pub finished: bool,
    /// Applies Grievous Wounds.
    pub anti_heal: bool,
}

impl ItemInfo {
    fn has(&self, category: &str) -> bool {
        self.categories.iter().any(|known| known == category)
    }
}

/// Items known to apply Grievous Wounds, if a description does not say so.
const ANTI_HEAL: [i64; 7] = [3033, 3075, 3165, 6609, 3011, 3123, 3916];

/// `/lol-game-data/assets/v1/perk-images/Styles/X.png` → `v1/perk-images/styles/x.png`.
fn icon_path(path: &str) -> String {
    let path = path.trim();
    let path = path.strip_prefix("/lol-game-data/assets/").unwrap_or(path.trim_start_matches('/'));
    path.to_ascii_lowercase()
}

/// The summoner spell haste an item's text states ("Gain 10 Summoner Spell Haste."), if any.
fn summoner_haste_of(text: &str) -> Option<i64> {
    let at = text.find("Summoner Spell Haste")?;
    let before = text[..at].trim_end();
    let digits: String = before.chars().rev().take_while(char::is_ascii_digit).collect::<Vec<_>>().into_iter().rev().collect();
    digits.parse().ok().filter(|haste| (1..=100).contains(haste))
}

/// A description without its tags (`+<attention>18</attention> Summoner Spell Haste` -> `+18 Summoner Spell Haste`).
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut inside = false;
    for ch in text.chars() {
        match ch {
            '<' => inside = true,
            '>' => inside = false,
            _ if !inside => out.push(ch),
            _ => {}
        }
    }
    out
}

fn assets_from(perks: &Value, styles: &Value, items: &Value, spells: &Value) -> GameAssets {
    let asset = |entry: &Value| Asset {
        name: entry["name"].as_str().unwrap_or_default().to_owned(),
        icon: icon_path(entry["iconPath"].as_str().unwrap_or_default()),
        price: entry["priceTotal"].as_i64().unwrap_or(0),
        stats: entry["endOfGameStatDescs"].as_array().into_iter().flatten().filter_map(|text| text.as_str().map(str::to_owned)).collect(),
        cooldown: entry["cooldown"].as_f64().map_or(0, |seconds| seconds.round() as i64),
    };
    let by_id = |list: &Value| -> HashMap<i64, Asset> {
        list.as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| Some((entry["id"].as_i64()?, asset(entry))))
            .collect()
    };
    let item_info = items
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let id = entry["id"].as_i64()?;
            Some((
                id,
                ItemInfo {
                    categories: entry["categories"].as_array().into_iter().flatten().filter_map(|value| value.as_str().map(str::to_owned)).collect(),
                    price: entry["priceTotal"].as_i64().unwrap_or(0),
                    finished: entry["to"].as_array().is_none_or(Vec::is_empty),
                    anti_heal: ANTI_HEAL.contains(&id) || entry["description"].as_str().is_some_and(|text| text.contains("Grievous")),
                },
            ))
        })
        .collect();
    let summoner_haste = items
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| Some((entry["id"].as_i64()?, summoner_haste_of(entry["description"].as_str()?)?)))
        .collect();
    let rune_haste: HashMap<i64, i64> = perks
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| Some((entry["id"].as_i64()?, summoner_haste_of(&plain(entry["shortDesc"].as_str()?))?)))
        .collect();
    let haste_trees = styles["styles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|style| {
            style["slots"].as_array().into_iter().flatten().any(|slot| slot["perks"].as_array().into_iter().flatten().any(|perk| perk.as_i64().is_some_and(|id| rune_haste.contains_key(&id))))
        })
        .filter_map(|style| style["id"].as_i64())
        .collect();
    GameAssets {
        item_info,
        summoner_haste,
        rune_haste,
        haste_trees,
        perks: by_id(perks),
        items: by_id(items),
        spells: by_id(spells),
        styles: styles["styles"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|style| {
                Some((
                    style["id"].as_i64()?,
                    RuneStyle {
                        name: style["name"].as_str().unwrap_or_default().to_owned(),
                        icon: icon_path(style["iconPath"].as_str().unwrap_or_default()),
                        slots: style["slots"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(|slot| ids(&slot["perks"]))
                            .collect(),
                    },
                ))
            })
            .collect(),
    }
}

static ASSETS: LazyLock<Mutex<Option<GameAssets>>> = LazyLock::new(Default::default);
const GAME_DATA_FILES: [&str; 4] = ["perks.json", "perkstyles.json", "items.json", "summoner-spells.json"];

/// One game-data file: from the running client (free), else the disk cache,
/// else CommunityDragon (downloaded once, then cached).
fn game_data_file(name: &str, client: Option<&LeagueApi>) -> Value {
    let directory = app_data_dir().ok().map(|directory| directory.join("cache").join("gamedata"));
    let cached = directory.as_ref().map(|directory| directory.join(name));
    let fresh = cached
        .as_ref()
        .and_then(|path| std::fs::metadata(path).ok()?.modified().ok())
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age < GAME_DATA_TTL);
    let read_cache = || cached.as_ref().and_then(|path| serde_json::from_slice::<Value>(&std::fs::read(path).ok()?).ok());
    if fresh {
        if let Some(value) = read_cache() {
            return value;
        }
    }
    let downloaded = client
        .and_then(|client| client.get_json(&format!("/lol-game-data/assets/v1/{name}")))
        .or_else(|| get_json(&format!("{GAME_DATA}{name}")).ok());
    match downloaded {
        Some(value) => {
            if let (Some(directory), Some(path)) = (directory, cached) {
                let _ = std::fs::create_dir_all(&directory);
                let _ = std::fs::write(path, value.to_string());
            }
            value
        }
        None => read_cache().unwrap_or_default(),
    }
}

/// One skin of a champion as the game data lists it (owned or not).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkinInfo {
    pub id: i64,
    pub name: String,
    /// Game-data image path of the square picture.
    pub tile: String,
    pub rarity: String,
    pub chromas: u32,
    /// The skin's chromas in the game's order.
    pub chroma_list: Vec<ChromaInfo>,
}

/// One chroma of a skin: its own id, name and the two colours of its swatch.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromaInfo {
    pub id: i64,
    pub name: String,
    pub colors: Vec<String>,
}

/// Every skin of a champion except the base one: from the running client
/// (free), else the disk cache, else CommunityDragon (once, then cached).
pub fn champion_skins(champion: i64, client: Option<&LeagueApi>) -> Vec<SkinInfo> {
    if !(1..100_000).contains(&champion) {
        return Vec::new();
    }
    let directory = app_data_dir().ok().map(|directory| directory.join("cache").join("gamedata"));
    let cached = directory.as_ref().map(|directory| directory.join(format!("champion-{champion}.json")));
    let fresh = cached
        .as_ref()
        .and_then(|path| std::fs::metadata(path).ok()?.modified().ok())
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age < GAME_DATA_TTL);
    let read_cache = || cached.as_ref().and_then(|path| serde_json::from_slice::<Value>(&std::fs::read(path).ok()?).ok());
    let data = fresh.then(read_cache).flatten().or_else(|| {
        let downloaded = client
            .and_then(|client| client.get_json(&format!("/lol-game-data/assets/v1/champions/{champion}.json")))
            .or_else(|| get_json(&format!("{GAME_DATA}champions/{champion}.json")).ok());
        match downloaded {
            Some(value) => {
                if let (Some(directory), Some(path)) = (&directory, &cached) {
                    let _ = std::fs::create_dir_all(directory);
                    let _ = std::fs::write(path, value.to_string());
                }
                Some(value)
            }
            None => read_cache(),
        }
    });
    let Some(data) = data else { return Vec::new() };
    let path = |value: &Value| value.as_str().unwrap_or_default().trim().strip_prefix("/lol-game-data/assets/").unwrap_or_default().to_lowercase();
    data["skins"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|skin| !skin["isBase"].as_bool().unwrap_or(false))
        .filter_map(|skin| {
            Some(SkinInfo {
                id: skin["id"].as_i64()?,
                name: skin["name"].as_str().unwrap_or_default().to_owned(),
                tile: path(&skin["tilePath"]),
                rarity: std::path::Path::new(&path(&skin["rarityGemPath"])).file_stem().map(|stem| stem.to_string_lossy().to_lowercase()).unwrap_or_default(),
                chromas: skin["chromas"].as_array().map_or(0, |chromas| chromas.len() as u32),
                chroma_list: skin["chromas"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|chroma| {
                        Some(ChromaInfo {
                            id: chroma["id"].as_i64()?,
                            name: chroma["name"].as_str().unwrap_or_default().to_owned(),
                            // Only plain "#rrggbb" values reach the page's styles.
                            colors: chroma["colors"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(Value::as_str)
                                .filter(|color| color.len() == 7 && color.starts_with('#') && color[1..].chars().all(|digit| digit.is_ascii_hexdigit()))
                                .map(str::to_owned)
                                .collect(),
                        })
                    })
                    .collect(),
            })
        })
        .collect()
}

/// Names and icons of runes, rune trees, items and summoner spells.
pub fn game_assets(client: Option<&LeagueApi>) -> GameAssets {
    if let Ok(cache) = ASSETS.lock() {
        if let Some(assets) = cache.as_ref() {
            return assets.clone();
        }
    }
    let [perks, styles, items, spells] = GAME_DATA_FILES.map(|name| game_data_file(name, client));
    let assets = assets_from(&perks, &styles, &items, &spells);
    if !assets.perks.is_empty() && !assets.items.is_empty() {
        if let Ok(mut cache) = ASSETS.lock() {
            *cache = Some(assets.clone());
        }
    }
    assets
}

// ---------------------------------------------------------------- putting a build into the client

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RuneOutcome {
    /// A new page was made (or this app's page was updated).
    Saved,
    /// Every page slot was taken, so the selected editable page was replaced.
    ReplacedCurrent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApplyError {
    /// The League client is not open or not signed in.
    NoClient,
    /// No free page and the selected page cannot be edited.
    RunePagesFull,
    /// Summoner spells can only be picked in champ select.
    NotInChampSelect,
    /// The client refused the change.
    Rejected,
}

impl ApplyError {
    pub fn code(self) -> &'static str {
        match self {
            Self::NoClient => "build_no_client",
            Self::RunePagesFull => "build_rune_pages_full",
            Self::NotInChampSelect => "build_not_in_champ_select",
            Self::Rejected => "build_rejected",
        }
    }
}

fn ok(status: u16) -> bool {
    (200..300).contains(&status)
}

fn failed(error: ApplyError) -> ApplyError {
    logging::record(Event::BuildApplyFailed, Reason::Other);
    error
}

/// A rune page or item set name this app wrote (current or older prefix).
pub fn is_ours(name: &str) -> bool {
    name.starts_with(PREFIX) || name.starts_with(OLD_PREFIX)
}

/// Save `page` as this app's rune page and select it.
pub fn apply_runes(client: &LeagueApi, name: &str, page: &RunePage) -> Result<RuneOutcome, ApplyError> {
    let body = json!({
        "name": name,
        "primaryStyleId": page.primary_style,
        "subStyleId": page.sub_style,
        "selectedPerkIds": page.perks,
        "current": true,
    });
    let pages = client.get_json("/lol-perks/v1/pages").ok_or_else(|| failed(ApplyError::NoClient))?;
    // Our own page, under the current or the older name: replace it (delete + create keeps the client's page
    // order valid), and never leave a second one of ours behind.
    for id in pages.as_array().into_iter().flatten().filter(|existing| {
        existing["isDeletable"].as_bool() == Some(true) && existing["name"].as_str().is_some_and(is_ours)
    }).filter_map(|existing| existing["id"].as_i64()) {
        let _ = client.send("DELETE", &format!("/lol-perks/v1/pages/{id}"), None);
    }
    match client.send("POST", "/lol-perks/v1/pages", Some(&body)) {
        Some((status, _)) if ok(status) => {
            logging::record(Event::BuildApplied, Reason::Other);
            return Ok(RuneOutcome::Saved);
        }
        None => return Err(failed(ApplyError::NoClient)),
        _ => {}
    }
    // Every slot is used: replace the selected page if the player may edit it.
    let current = client.get_json("/lol-perks/v1/currentpage").ok_or_else(|| failed(ApplyError::RunePagesFull))?;
    let editable = current["isEditable"].as_bool() == Some(true) && current["isDeletable"].as_bool() == Some(true);
    let id = current["id"].as_i64().filter(|_| editable).ok_or_else(|| failed(ApplyError::RunePagesFull))?;
    match client.send("PUT", &format!("/lol-perks/v1/pages/{id}"), Some(&body)) {
        Some((status, _)) if ok(status) => {
            logging::record(Event::BuildApplied, Reason::Other);
            Ok(RuneOutcome::ReplacedCurrent)
        }
        _ => Err(failed(ApplyError::Rejected)),
    }
}

/// Pick summoner spells for the local player. Flash stays on the key the
/// player already has it on.
pub fn apply_spells(client: &LeagueApi, spells: &[i64]) -> Result<(), ApplyError> {
    let [first, second] = spells[..] else { return Err(failed(ApplyError::Rejected)) };
    let session = client.get_json("/lol-champ-select/v1/session").ok_or_else(|| failed(ApplyError::NotInChampSelect))?;
    let cell = session["localPlayerCellId"].as_i64();
    let me = session["myTeam"].as_array().into_iter().flatten().find(|player| player["cellId"].as_i64() == cell);
    const FLASH: i64 = 4;
    let flash_on_f = me.is_some_and(|player| player["spell2Id"].as_i64() == Some(FLASH));
    let flash_on_d = me.is_some_and(|player| player["spell1Id"].as_i64() == Some(FLASH));
    let (spell1, spell2) = match (first == FLASH, second == FLASH) {
        (true, _) if flash_on_f => (second, first),
        (_, true) if flash_on_d => (second, first),
        _ => (first, second),
    };
    match client.send("PATCH", "/lol-champ-select/v1/session/my-selection", Some(&json!({"spell1Id": spell1, "spell2Id": spell2}))) {
        Some((status, _)) if ok(status) => Ok(()),
        Some(_) => Err(failed(ApplyError::NotInChampSelect)),
        None => Err(failed(ApplyError::NoClient)),
    }
}

/// Item ids with repeats folded into counts (two potions → one entry ×2).
fn block(title: String, ids: &[i64]) -> Value {
    let mut items: Vec<(i64, u32)> = Vec::new();
    for id in ids {
        match items.last_mut() {
            Some((last, count)) if last == id => *count += 1,
            _ => items.push((*id, 1)),
        }
    }
    json!({
        "type": title,
        "showIfSummonerSpell": "",
        "hideIfSummonerSpell": "",
        "items": items.iter().map(|(id, count)| json!({"id": id.to_string(), "count": count})).collect::<Vec<_>>(),
    })
}

/// Titles of an item set's blocks, translated by the caller.
pub struct ItemSetText {
    /// "Starting items"
    pub starter: String,
    /// "Core build order"
    pub core: String,
    /// "Core final build"
    pub final_build: String,
    /// "Situational items"
    pub situational: String,
    /// "Boots options"
    pub boots: String,
}

/// The item-set file this app writes in `Config/Global/Recommended`. The shop
/// lists that folder before the champion's own (and before the player's
/// account sets), file names in order, and opens on the first one; other apps
/// use `!!!` (`!!!blitz-0.json`), so this name starts with `!!!!`. The file is
/// tagged with the champion and rewritten for each game.
const ITEM_SET_FILE: &str = "!!!!LeagueCompanion";
/// The file name earlier builds of this app used.
const OLD_ITEM_SET_FILE: &str = "0_LeagueCompanion";

fn is_our_file(path: &std::path::Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with(ITEM_SET_FILE) || name.starts_with(OLD_ITEM_SET_FILE))
}

/// Delete other build apps' item-set files in a `Recommended` folder.
fn remove_other_files(directory: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(directory) else { return };
    for path in entries.flatten().map(|entry| entry.path()).filter(|path| !is_our_file(path)) {
        let title = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|set| set["title"].as_str().map(str::to_owned))
            .unwrap_or_default();
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default().to_lowercase();
        if from_other_app(&title) || OTHER_APPS.iter().any(|app| name.trim_start_matches('!').starts_with(app)) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// The champion's folder name under `Config/Champions` (`MonkeyKing` for Wukong).
fn champion_alias(client: &LeagueApi, champion_id: i64) -> Option<String> {
    client
        .get_json("/lol-game-data/assets/v1/champion-summary.json")?
        .as_array()?
        .iter()
        .find(|champion| champion["id"].as_i64() == Some(champion_id))?["alias"]
        .as_str()
        .filter(|alias| !alias.is_empty() && alias.chars().all(|letter| letter.is_ascii_alphanumeric()))
        .map(str::to_owned)
}

/// Title prefixes of item sets other build apps save. Their sets are listed
/// before this app's in the shop, so they are removed for champions this app
/// has a set for (the player asked for this app's build to be the default).
const OTHER_APPS: [&str; 13] = [
    "blitz", "porofessor", "op.gg", "opgg", "u.gg", "ugg", "mobalytics", "lolalytics", "itero", "champion.gg", "probuilds", "metasrc", "deeplol",
];

fn from_other_app(title: &str) -> bool {
    let title = title.trim().to_lowercase();
    OTHER_APPS.iter().any(|prefix| title.starts_with(prefix))
}

/// Remove other build apps' item sets, so this app's set is the one the shop
/// opens on: their files in the champion's `Recommended` folder, and their
/// sets saved to the account (plus this app's old account sets, `lc-*`).
/// Does nothing unless this app has a set for the champion. The player's own
/// item sets are never touched.
pub fn remove_other_item_sets(client: &LeagueApi, champion_id: i64) {
    let Some(config) = crate::game_settings::config_dir() else { return };
    let global = config.join("Global").join("Recommended");
    let ours = global.join(format!("{ITEM_SET_FILE}.json"));
    let tagged = std::fs::read(&ours)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|set| set["associatedChampions"].as_array()?.first()?.as_i64());
    match tagged {
        // Written for another champion (no build applied this game): it must not show.
        Some(other) if other != champion_id => {
            let _ = std::fs::remove_file(&ours);
            return;
        }
        Some(_) => {}
        None => return,
    }
    remove_other_files(&global);
    if let Some(alias) = champion_alias(client, champion_id) {
        remove_other_files(&config.join("Champions").join(alias).join("Recommended"));
    }
    let Some(summoner_id) = client.get_json("/lol-summoner/v1/current-summoner").and_then(|summoner| summoner["summonerId"].as_i64()) else { return };
    let path = format!("/lol-item-sets/v1/item-sets/{summoner_id}/sets");
    let Some(mut sets) = client.get_json(&path) else { return };
    let list = sets["itemSets"].as_array().cloned().unwrap_or_default();
    let kept: Vec<Value> = list
        .iter()
        .filter(|set| {
            let ours = set["uid"].as_str().is_some_and(|uid| uid.starts_with("lc-"));
            !ours && !from_other_app(set["title"].as_str().unwrap_or_default())
        })
        .cloned()
        .collect();
    if kept.len() != list.len() {
        sets["itemSets"] = Value::Array(kept);
        let _ = client.send("PUT", &path, Some(&sets));
    }
}

/// Save the build as an item set file at the top of
/// `Config/Global/Recommended`, tagged with the champion and map, so the shop
/// lists it first and opens on it. Applying again replaces it.
pub fn apply_item_set(client: &LeagueApi, title: &str, build: &ChampionBuild, items: &HashMap<i64, ItemInfo>, threats: Threats, pick: Selection, text: &ItemSetText) -> Result<(), ApplyError> {
    let config = crate::game_settings::config_dir().ok_or_else(|| failed(ApplyError::NoClient))?;
    let alias = champion_alias(client, build.champion_id).ok_or_else(|| failed(ApplyError::NoClient))?;
    let plan = final_build(build, items, threats, pick);
    let mut blocks = vec![
        block(text.starter.clone(), &plan.starter),
        block(text.core.clone(), &plan.core),
        block(text.final_build.clone(), &plan.order),
    ];
    if !plan.situational.is_empty() {
        blocks.push(block(text.situational.clone(), &plan.situational));
    }
    if !plan.boots.is_empty() {
        blocks.push(block(text.boots.clone(), &plan.boots));
    }
    write_item_set(client, title, build.champion_id, build.mode, &alias, config, blocks)
}

/// Save a set of titled item lists as this app's item set for a champion (the common end of every build source).
pub fn apply_item_blocks(client: &LeagueApi, title: &str, champion_id: i64, mode: Mode, blocks: &[(String, Vec<i64>)]) -> Result<(), ApplyError> {
    let config = crate::game_settings::config_dir().ok_or_else(|| failed(ApplyError::NoClient))?;
    let alias = champion_alias(client, champion_id).ok_or_else(|| failed(ApplyError::NoClient))?;
    let blocks = blocks.iter().map(|(name, ids)| block(name.clone(), ids)).collect();
    write_item_set(client, title, champion_id, mode, &alias, config, blocks)
}

fn write_item_set(client: &LeagueApi, title: &str, champion_id: i64, mode: Mode, alias: &str, config: std::path::PathBuf, mut blocks: Vec<Value>) -> Result<(), ApplyError> {
    blocks.retain(|block| block["items"].as_array().is_some_and(|items| !items.is_empty()));
    let map = match mode {
        Mode::Ranked => "SR",
        Mode::Aram | Mode::Mayhem => "HA",
    };
    let set = json!({
        "title": title,
        "type": "custom",
        "map": map,
        "mode": "any",
        "priority": true,
        "sortrank": 0,
        "champion": alias,
        "associatedChampions": [champion_id],
        "associatedMaps": [if mode.is_aram() { 12 } else { 11 }],
        "blocks": blocks,
    });
    // Earlier builds of this app wrote into the champion's folder.
    if let Ok(champions) = std::fs::read_dir(config.join("Champions")) {
        for folder in champions.flatten() {
            if let Ok(files) = std::fs::read_dir(folder.path().join("Recommended")) {
                for file in files.flatten().filter(|file| is_our_file(&file.path())) {
                    let _ = std::fs::remove_file(file.path());
                }
            }
        }
    }
    let directory = config.join("Global").join("Recommended");
    std::fs::create_dir_all(&directory).map_err(|_| failed(ApplyError::Rejected))?;
    let file = directory.join(format!("{ITEM_SET_FILE}.json"));
    let body = serde_json::to_vec_pretty(&set).map_err(|_| failed(ApplyError::Rejected))?;
    std::fs::write(&file, body).map_err(|_| failed(ApplyError::Rejected))?;
    remove_other_item_sets(client, champion_id);
    logging::record(Event::BuildApplied, Reason::Other);
    Ok(())
}

/// What champ select currently shows for the local player.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChampSelect {
    pub active: bool,
    /// Locked or hovered champion, 0 when none yet.
    pub champion_id: i64,
    /// The champion is locked in (not just hovered).
    pub locked: bool,
    /// OP.GG lane for the assigned position, empty when none was assigned.
    pub position: String,
    pub mode: Option<Mode>,
    pub queue_id: i64,
    /// Enemy champions shown so far (picked or revealed), in pick order.
    pub enemies: Vec<i64>,
    /// The enemy picked for the same lane as the player, 0 when not known yet.
    pub opponent: i64,
    /// ARAM: Mayhem (OP.GG's ARAM numbers are used for it).
    pub mayhem: bool,
    /// ARAM: the champions on the bench anyone may take.
    pub bench: Vec<i64>,
    /// ARAM: Mayhem: the champions offered to the player to pick from.
    pub choices: Vec<i64>,
    /// ARAM: rerolls left.
    pub rerolls: i64,
    /// Your team's slots as the client lists them: the pick (or hover) and the assigned lane. Nothing else about a
    /// teammate is read in champ select (their names can be hidden there and are never looked up).
    pub allies: Vec<PickSlot>,
}

/// One slot of your team in champ select.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickSlot {
    pub champion_id: i64,
    /// OP.GG lane for the assigned position, empty when none was assigned.
    pub position: String,
    pub is_me: bool,
}

/// ARAM: Mayhem is queue 2400 (3270 too), game mode KIWI.
pub fn is_mayhem(queue_id: i64, game_mode: &str) -> bool {
    matches!(queue_id, 2400 | 3270) || game_mode == "KIWI"
}

/// Read champ select from the client (`active: false` outside it).
pub fn champ_select(client: &LeagueApi) -> ChampSelect {
    let phase = client.get_json("/lol-gameflow/v1/gameflow-phase");
    if phase.as_ref().and_then(Value::as_str) != Some("ChampSelect") {
        return ChampSelect::default();
    }
    let Some(session) = client.get_json("/lol-champ-select/v1/session") else { return ChampSelect::default() };
    let cell = session["localPlayerCellId"].as_i64();
    let me = session["myTeam"].as_array().into_iter().flatten().find(|player| player["cellId"].as_i64() == cell);
    let locked_id = me.and_then(|player| player["championId"].as_i64()).unwrap_or(0);
    let hovered_id = me.and_then(|player| player["championPickIntent"].as_i64()).unwrap_or(0);
    // A pick action of ours that is completed means the champion is locked in; a mode with no pick action of ours
    // (ARAM hands the champion out) is locked as soon as there is one, and stays so through bench swaps.
    let my_picks: Vec<&Value> = session["actions"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|turn| turn.as_array().into_iter().flatten())
        .filter(|action| action["actorCellId"].as_i64() == cell && action["type"].as_str() == Some("pick"))
        .collect();
    let completed = my_picks.iter().any(|action| action["completed"].as_bool() == Some(true));
    let flow = client.get_json("/lol-gameflow/v1/session").unwrap_or_default();
    let queue = &flow["gameData"]["queue"];
    let game_mode = queue["gameMode"].as_str().unwrap_or_default();
    let queue_id = queue["id"].as_i64().unwrap_or(0);
    let mayhem = is_mayhem(queue_id, game_mode);
    let mode = match game_mode {
        // Mayhem (queue 2400/3270, game mode KIWI): OP.GG's Mayhem pages, no runes.
        "KIWI" => Some(Mode::Mayhem),
        "ARAM" => Some(if mayhem { Mode::Mayhem } else { Mode::Aram }),
        "CLASSIC" | "" => Some(if mayhem { Mode::Mayhem } else { Mode::Ranked }),
        // Arena and rotating modes have no OP.GG build of this kind.
        _ => None,
    };
    let list_ids = |value: Option<Value>| -> Vec<i64> {
        value.as_ref().and_then(Value::as_array).into_iter().flatten().filter_map(|id| id.as_i64().filter(|id| *id > 0)).collect()
    };
    let bench: Vec<i64> = if session["benchEnabled"].as_bool() == Some(true) {
        session["benchChampions"].as_array().into_iter().flatten().filter_map(|champion| champion["championId"].as_i64().filter(|id| *id > 0)).collect()
    } else {
        Vec::new()
    };
    // Mayhem's cards: only while the player still has to choose.
    let choices = if mayhem && !completed { list_ids(client.get_json("/lol-lobby-team-builder/champ-select/v1/subset-champion-list")) } else { Vec::new() };
    ChampSelect {
        active: true,
        champion_id: if locked_id > 0 { locked_id } else { hovered_id },
        locked: locked_id > 0 && (completed || my_picks.is_empty()),
        position: opgg_position(me.and_then(|player| player["assignedPosition"].as_str()).unwrap_or_default()).to_owned(),
        mode,
        queue_id,
        mayhem,
        bench,
        choices,
        rerolls: session["rerollsRemaining"].as_i64().unwrap_or(0),
        allies: session["myTeam"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|player| PickSlot {
                champion_id: player["championId"].as_i64().filter(|id| *id > 0).or_else(|| player["championPickIntent"].as_i64().filter(|id| *id > 0)).unwrap_or(0),
                position: opgg_position(player["assignedPosition"].as_str().unwrap_or_default()).to_owned(),
                is_me: player["cellId"].as_i64() == cell,
            })
            .collect(),
        enemies: session["theirTeam"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|player| player["championId"].as_i64().filter(|id| *id > 0))
            .collect(),
        opponent: {
            let lane = opgg_position(me.and_then(|player| player["assignedPosition"].as_str()).unwrap_or_default());
            session["theirTeam"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|player| !lane.is_empty() && opgg_position(player["assignedPosition"].as_str().unwrap_or_default()) == lane)
                .find_map(|player| player["championId"].as_i64().filter(|id| *id > 0))
                .unwrap_or(0)
        },
    }
}
