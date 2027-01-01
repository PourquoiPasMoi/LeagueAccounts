//! The post-game review: one game's figures against the player's own usual on
//! the same champion, and the deaths that came shortly before an objective the
//! enemy then took. Reads only what is already saved: the end-of-game details
//! (`.game.json`, or the cache of games opened from an account), the live
//! snapshots for lanes, and the account's game archive. No requests.

use super::library;
use super::queues;
use crate::profiles::{self, MatchRecord};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

/// A death this long before the enemy took an objective counts as costly.
pub const DEATH_WINDOW_MS: i64 = 30_000;
/// Games needed before a usual value is shown.
pub const MIN_SAMPLE: usize = 5;

/// A death shortly before the enemy took something.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CostlyDeath {
    /// Game seconds of the death.
    pub time: f64,
    /// What the enemy took right after, each kind once: dragon, baron, herald,
    /// grubs, tower, inhibitor.
    pub objectives: Vec<String>,
}

/// The player's figures of one game, read from its end-of-game details.
#[derive(Clone, Debug, Default)]
pub struct Figures {
    pub puuid: String,
    /// The player's Riot ID (`Name#Tag`).
    pub riot_id: String,
    pub game_id: i64,
    /// Unix ms the game was created.
    pub created: u64,
    pub queue_id: i64,
    pub champion_id: i64,
    pub win: bool,
    pub remake: bool,
    pub seconds: u64,
    pub cs: u32,
    pub vision: u32,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
    pub team_kills: u32,
    /// The lane opponent's champion (Summoner's Rift, when the lanes are clear); 0 = unknown.
    pub opponent: i64,
    pub enemies: Vec<i64>,
    /// Gold ahead of the lane opponent at 10 and 15 minutes.
    pub gold10: Option<i64>,
    pub gold15: Option<i64>,
    /// `None` without a timeline.
    pub costly: Option<Vec<CostlyDeath>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    /// csPerMin, gold10, gold15, vision, killParticipation, deaths, costlyDeaths.
    pub metric: &'static str,
    pub value: f64,
    /// `None` = not enough games.
    pub usual: Option<f64>,
    /// Games the usual value comes from (or how many there are, when too few).
    pub games: usize,
    /// The usual value covers the same kind of queue only (else every queue on the same map).
    pub same_queue: bool,
    /// better, worse, same or empty.
    pub verdict: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub champion_id: i64,
    /// The lane opponent's champion (0 = unknown).
    pub opponent: i64,
    /// ranked, normal, aram, arena, rotating, custom or other.
    pub family: &'static str,
    pub min_sample: usize,
    pub window_seconds: i64,
    pub lines: Vec<Line>,
    pub costly: Vec<CostlyDeath>,
}

/// English champion name keys and ids (the app's own list).
static CHAMPIONS: LazyLock<HashMap<String, i64>> = LazyLock::new(|| {
    let list: HashMap<String, i64> = serde_json::from_str(include_str!("../../ui/src/data/champion-ids.json")).unwrap_or_default();
    list.into_iter().map(|(name, id)| (crate::champions::key(&name), id)).collect()
});

/// The id of a champion by its English name ("Lee Sin", "LeeSin"); 0 = unknown.
pub fn champion_id(name: &str) -> i64 {
    let key = crate::champions::key(name);
    if key.is_empty() {
        return 0;
    }
    CHAMPIONS.get(&key).copied().unwrap_or(0)
}

/// Queues compared with each other.
pub fn family(queue_id: i64) -> &'static str {
    match queues::group(queue_id, "") {
        "ranked_solo" | "ranked_flex" | "clash" => "ranked",
        "aram" | "aram_mayhem" => "aram",
        other => other,
    }
}

/// Queue families played on the same map: the wider fallback of the usual value.
fn map(family: &str) -> &str {
    match family {
        "ranked" | "normal" => "rift",
        other => other,
    }
}

fn number(value: &Value) -> i64 {
    value.as_i64().or_else(|| value.as_f64().map(|value| value as i64)).unwrap_or(0)
}

/// The lane of each participant: the live snapshots' (exact), else the client's guess.
fn lanes(game: &Value, live: Option<&Value>) -> HashMap<i64, String> {
    let participants = game["participants"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut lanes = HashMap::new();
    for participant in participants {
        let id = number(&participant["participantId"]);
        let lane = profiles::position(participant["timeline"]["lane"].as_str().unwrap_or_default(), participant["timeline"]["role"].as_str().unwrap_or_default());
        let smite = number(&participant["spell1Id"]) == 11 || number(&participant["spell2Id"]) == 11;
        lanes.insert(id, if smite { "JUNGLE".to_owned() } else { lane });
    }
    for player in live.and_then(|live| live["players"].as_array()).into_iter().flatten() {
        let lane = player["position"].as_str().unwrap_or_default();
        let champion = champion_id(player["champion"].as_str().unwrap_or_default());
        let team = match player["team"].as_str() {
            Some("ORDER") => 100,
            Some("CHAOS") => 200,
            _ => continue,
        };
        if lane.is_empty() || champion == 0 {
            continue;
        }
        if let Some(participant) = participants.iter().find(|participant| number(&participant["teamId"]) == team && number(&participant["championId"]) == champion) {
            lanes.insert(number(&participant["participantId"]), lane.to_owned());
        }
    }
    lanes
}

/// The enemy in the player's lane, when exactly one enemy has it and the player
/// is alone in it on their own team.
fn lane_opponent(game: &Value, lanes: &HashMap<i64, String>, me: i64, team: i64) -> Option<(i64, i64)> {
    if number(&game["mapId"]) != 11 {
        return None;
    }
    let lane = lanes.get(&me).filter(|lane| !lane.is_empty())?;
    let participants = game["participants"].as_array()?;
    let same = |ally: bool| {
        participants
            .iter()
            .filter(move |participant| (number(&participant["teamId"]) == team) == ally && lanes.get(&number(&participant["participantId"])) == Some(lane))
    };
    let mut enemies = same(false);
    let opponent = enemies.next()?;
    if enemies.next().is_some() || same(true).count() != 1 {
        return None;
    }
    Some((number(&opponent["participantId"]), number(&opponent["championId"])))
}

/// Gold ahead of `them` at a minute, from the per-minute frames. `ids` = the
/// participant ids in the order of the frame arrays.
fn gold_at(details: &Value, ids: &[i64], me: i64, them: i64, minute: i64) -> Option<i64> {
    let wanted = minute * 60_000;
    let frame = details["timeline"]["frames"]
        .as_array()?
        .iter()
        .map(|frame| (frame, (number(&frame["t"]) - wanted).abs()))
        .filter(|(_, gap)| *gap <= 30_000)
        .min_by_key(|(_, gap)| *gap)?
        .0;
    let gold = |id: i64| ids.iter().position(|known| *known == id).and_then(|index| frame["gold"][index].as_i64());
    Some(gold(me)? - gold(them)?)
}

/// Deaths the enemy turned into an objective within [`DEATH_WINDOW_MS`].
fn costly_deaths(details: &Value, teams: &HashMap<i64, i64>, me: i64, team: i64) -> Option<Vec<CostlyDeath>> {
    let events = details["timeline"]["events"].as_array()?;
    if details["timeline"]["frames"].as_array().is_none_or(Vec::is_empty) {
        return None;
    }
    let taken: Vec<(i64, &str)> = events
        .iter()
        .filter_map(|event| {
            let at = number(&event["t"]);
            match event["type"].as_str()? {
                "ELITE_MONSTER_KILL" => {
                    let killer = *teams.get(&number(&event["killer"]))?;
                    let kind = match event["monster"].as_str()? {
                        "DRAGON" => "dragon",
                        "BARON_NASHOR" => "baron",
                        "RIFTHERALD" => "herald",
                        "HORDE" => "grubs",
                        _ => return None,
                    };
                    (killer != team).then_some((at, kind))
                }
                // A building's team is the one that lost it.
                "BUILDING_KILL" => {
                    let kind = match event["building"].as_str()? {
                        "INHIBITOR_BUILDING" => "inhibitor",
                        "TOWER_BUILDING" => "tower",
                        _ => return None,
                    };
                    (number(&event["team"]) == team).then_some((at, kind))
                }
                _ => None,
            }
        })
        .collect();
    Some(
        events
            .iter()
            .filter(|event| event["type"].as_str() == Some("CHAMPION_KILL") && number(&event["victim"]) == me)
            .filter_map(|event| {
                let died = number(&event["t"]);
                let mut after: Vec<(i64, &str)> = taken.iter().filter(|(at, _)| *at >= died && *at - died <= DEATH_WINDOW_MS).copied().collect();
                after.sort_unstable();
                let mut objectives: Vec<String> = Vec::new();
                for (_, kind) in after {
                    if !objectives.iter().any(|known| known == kind) {
                        objectives.push(kind.to_owned());
                    }
                }
                (!objectives.is_empty()).then(|| CostlyDeath { time: died as f64 / 1000.0, objectives })
            })
            .collect(),
    )
}

/// The player's figures from saved end-of-game details. `live` (the recording's
/// snapshots, for exact lanes) is read only when the client's lanes do not say
/// who the opponent was.
pub fn figures(details: &Value, live: impl FnOnce() -> Option<Value>) -> Option<Figures> {
    let puuid = details["puuid"].as_str().filter(|puuid| !puuid.is_empty())?;
    let game = &details["game"];
    let record = profiles::parse_client_game(game, puuid)?;
    let participants = game["participants"].as_array()?;
    let identity = game["participantIdentities"].as_array()?.iter().find(|identity| identity["player"]["puuid"].as_str() == Some(puuid))?;
    let me = number(&identity["participantId"]);
    let teams: HashMap<i64, i64> = participants.iter().map(|participant| (number(&participant["participantId"]), number(&participant["teamId"]))).collect();
    let team = *teams.get(&me)?;
    let mut ids: Vec<i64> = teams.keys().copied().collect();
    ids.sort_unstable();
    let mut positions = lanes(game, None);
    let mut opponent = lane_opponent(game, &positions, me, team);
    if opponent.is_none() && number(&game["mapId"]) == 11 {
        if let Some(live) = live() {
            positions = lanes(game, Some(&live));
            opponent = lane_opponent(game, &positions, me, team);
        }
    }
    let gold = |minute: i64| opponent.and_then(|(them, _)| (record.duration_seconds >= minute as u64 * 60).then(|| gold_at(details, &ids, me, them, minute)).flatten());
    let name = identity["player"]["gameName"].as_str().unwrap_or_default();
    let tag = identity["player"]["tagLine"].as_str().unwrap_or_default();
    Some(Figures {
        puuid: puuid.to_owned(),
        riot_id: if tag.is_empty() { name.to_owned() } else { format!("{name}#{tag}") },
        game_id: record.game_id,
        created: record.created,
        queue_id: record.queue_id,
        champion_id: record.champion_id,
        win: record.win,
        remake: record.remake,
        seconds: record.duration_seconds,
        cs: record.cs,
        vision: record.vision,
        kills: record.kills,
        deaths: record.deaths,
        assists: record.assists,
        team_kills: record.team_kills,
        opponent: opponent.map_or(0, |(_, champion)| champion),
        enemies: participants.iter().filter(|participant| number(&participant["teamId"]) != team).map(|participant| number(&participant["championId"])).filter(|champion| *champion > 0).collect(),
        gold10: gold(10),
        gold15: gold(15),
        costly: costly_deaths(details, &teams, me, team),
    })
}

/// Files already read, by path, with their size and time of change.
type FileCache = HashMap<PathBuf, (u64, SystemTime, Option<Arc<Figures>>)>;
static FILES: LazyLock<Mutex<FileCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// The figures of a saved details file, read once per change.
pub fn file_figures(path: &Path) -> Option<Arc<Figures>> {
    let metadata = std::fs::metadata(path).ok()?;
    let stamp = (metadata.len(), metadata.modified().ok()?);
    if let Some((size, modified, figures_read)) = FILES.lock().unwrap_or_else(|error| error.into_inner()).get(path) {
        if (*size, *modified) == stamp {
            return figures_read.clone();
        }
    }
    let read = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|details| {
            // `<stem>.game.json` → `<stem>.live.json` beside a recording.
            let live = path.to_string_lossy().strip_suffix(".game.json").map(|stem| PathBuf::from(format!("{stem}.live.json")));
            figures(&details, || live.and_then(|live| serde_json::from_slice(&std::fs::read(live).ok()?).ok()))
        })
        .map(Arc::new);
    FILES.lock().unwrap_or_else(|error| error.into_inner()).insert(path.to_path_buf(), (stamp.0, stamp.1, read.clone()));
    read
}

/// The player's other games that have a timeline on disk: the recordings'
/// details and the games opened from an account (`cache`).
pub fn timeline_games(root: &Path, cache: Option<&Path>, puuid: &str) -> Vec<Arc<Figures>> {
    let mut files: Vec<PathBuf> = Vec::new();
    for account in std::fs::read_dir(root).into_iter().flatten().flatten() {
        for file in std::fs::read_dir(account.path().join(library::GAMES)).into_iter().flatten().flatten() {
            let path = file.path();
            if path.to_string_lossy().ends_with(".game.json") {
                files.push(path);
            }
        }
    }
    for file in cache.and_then(|folder| std::fs::read_dir(folder).ok()).into_iter().flatten().flatten() {
        if file.path().extension().is_some_and(|extension| extension == "json") {
            files.push(file.path());
        }
    }
    let mut seen = HashSet::new();
    files
        .iter()
        .filter_map(|path| file_figures(path))
        .filter(|figures| figures.puuid == puuid && seen.insert(figures.game_id))
        .collect()
}

/// The average over the same kind of queue when it has [`MIN_SAMPLE`] games,
/// else over every queue on the same map, else nothing. Returns (average,
/// games, same kind of queue only).
fn usual(samples: &[(i64, f64)], family_wanted: &str) -> (Option<f64>, usize, bool) {
    let average = |list: &[f64]| list.iter().sum::<f64>() / list.len() as f64;
    let same: Vec<f64> = samples.iter().filter(|(queue, _)| family(*queue) == family_wanted).map(|(_, value)| *value).collect();
    if same.len() >= MIN_SAMPLE {
        return (Some(average(&same)), same.len(), true);
    }
    let wider: Vec<f64> = samples.iter().filter(|(queue, _)| map(family(*queue)) == map(family_wanted)).map(|(_, value)| *value).collect();
    if wider.len() >= MIN_SAMPLE {
        return (Some(average(&wider)), wider.len(), false);
    }
    (None, wider.len(), false)
}

fn cs_per_minute(cs: u32, seconds: u64) -> Option<f64> {
    (seconds >= 300).then(|| f64::from(cs) * 60.0 / seconds as f64)
}

fn participation(kills: u32, assists: u32, team_kills: u32) -> Option<f64> {
    (team_kills > 0).then(|| (f64::from(kills + assists) * 100.0 / f64::from(team_kills)).min(100.0))
}

fn line(metric: &'static str, value: f64, samples: &[(i64, f64)], family_wanted: &str) -> Line {
    let (usual_value, games, same_queue) = usual(samples, family_wanted);
    // Closer than this to the usual counts as the same.
    let tolerance = match metric {
        "csPerMin" => 0.25,
        "gold10" | "gold15" => 150.0,
        "vision" => 2.0,
        "killParticipation" => 3.0,
        "deaths" => 0.5,
        _ => 0.3,
    };
    let lower_is_better = matches!(metric, "deaths" | "costlyDeaths");
    let verdict = match usual_value {
        None => "",
        Some(usual_value) if (value - usual_value).abs() <= tolerance => "same",
        Some(usual_value) if (value < usual_value) == lower_is_better => "better",
        Some(_) => "worse",
    };
    Line { metric, value, usual: usual_value, games, same_queue, verdict }
}

/// This game is one of the archive's records: by id, or (OP.GG's records have
/// none) the same score a short while apart.
fn is_this_game(record: &MatchRecord, current: &Figures) -> bool {
    if record.game_id != 0 {
        return record.game_id == current.game_id;
    }
    record.created.abs_diff(current.created) < 3 * 3_600_000 && (record.kills, record.deaths, record.assists) == (current.kills, current.deaths, current.assists)
}

/// Compare a game with the player's other games on the same champion: `archive`
/// for the figures every game has, `timelines` for the ones that need a timeline.
pub fn review(current: &Figures, archive: &[MatchRecord], timelines: &[Arc<Figures>]) -> Review {
    let wanted = family(current.queue_id);
    let records: Vec<&MatchRecord> = archive
        .iter()
        .filter(|record| !record.remake && !is_this_game(record, current))
        .filter(|record| if record.champion_id != 0 { record.champion_id == current.champion_id } else { champion_id(&record.champion) == current.champion_id })
        .collect();
    let others: Vec<&Arc<Figures>> = timelines
        .iter()
        .filter(|game| !game.remake && game.game_id != current.game_id && game.champion_id == current.champion_id)
        .collect();
    let from_archive = |value: &dyn Fn(&MatchRecord) -> Option<f64>| -> Vec<(i64, f64)> { records.iter().filter_map(|record| Some((record.queue_id, value(record)?))).collect() };
    let from_timelines = |value: &dyn Fn(&Figures) -> Option<f64>| -> Vec<(i64, f64)> { others.iter().filter_map(|game| Some((game.queue_id, value(game)?))).collect() };

    let mut lines = Vec::new();
    if let Some(value) = cs_per_minute(current.cs, current.seconds) {
        lines.push(line("csPerMin", value, &from_archive(&|record| cs_per_minute(record.cs, record.duration_seconds)), wanted));
    }
    if let Some(value) = current.gold10 {
        lines.push(line("gold10", value as f64, &from_timelines(&|game| game.gold10.map(|gold| gold as f64)), wanted));
    }
    if let Some(value) = current.gold15 {
        lines.push(line("gold15", value as f64, &from_timelines(&|game| game.gold15.map(|gold| gold as f64)), wanted));
    }
    // The Howling Abyss gives no vision score.
    if wanted != "aram" {
        let seen = |record: &MatchRecord| (record.duration_seconds >= 300 && (record.source == "client" || record.vision > 0)).then_some(f64::from(record.vision));
        lines.push(line("vision", f64::from(current.vision), &from_archive(&seen), wanted));
    }
    if let Some(value) = participation(current.kills, current.assists, current.team_kills) {
        lines.push(line("killParticipation", value, &from_archive(&|record| participation(record.kills, record.assists, record.team_kills)), wanted));
    }
    lines.push(line("deaths", f64::from(current.deaths), &from_archive(&|record| Some(f64::from(record.deaths))), wanted));
    if let Some(costly) = &current.costly {
        lines.push(line("costlyDeaths", costly.len() as f64, &from_timelines(&|game| game.costly.as_ref().map(|list| list.len() as f64)), wanted));
    }
    Review {
        champion_id: current.champion_id,
        opponent: current.opponent,
        family: wanted,
        min_sample: MIN_SAMPLE,
        window_seconds: DEATH_WINDOW_MS / 1000,
        lines,
        costly: current.costly.clone().unwrap_or_default(),
    }
}
