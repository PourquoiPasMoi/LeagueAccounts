//! Pro builds from OP.GG's esports site (`esports.op.gg/probuilds`): the recent solo queue games of
//! professional players on a champion, with their runes, summoner spells, items, and (one request per
//! game, when it is picked) the full rune page, the order the items were bought and the skill order.
//!
//! The site is public: its `robots.txt` only closes `/summoners`, and no sign-in or check stands in front
//! of the pages. Its pages are Next.js pages: the data is the page's own JSON (`/_next/data/<build>/...`),
//! read the way a browser's page navigation reads it; when the build id is not known or has moved on, the
//! HTML page is read once and carries the same JSON in `__NEXT_DATA__`. A game's build comes from the
//! page's own call `/api/probuilds/build` (2 KB). Nothing about the player of this app is sent, and
//! nothing is read from the game: these are other people's finished games, listed by OP.GG.
//!
//! On the wire (measured): a champion's list 19 to 29 KB (gzip), 57 KB for the HTML page when the build id
//! has to be learned; one game 21 KB (its page, for the pro's account key) + 2 KB (its build). Everything
//! is kept on disk (`cache\builds`): a list for half an hour, a game's build for a month.

use crate::builds::http;
use crate::logging::Reason;
use crate::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

const SITE: &str = "https://esports.op.gg";
/// Regions the site lists games for (the ones with real numbers of pro games first).
pub const REGIONS: [&str; 13] = ["kr", "euw", "na", "eune", "br", "jp", "tr", "vn", "oce", "lan", "las", "ru", "tw"];
const POSITIONS: [&str; 5] = ["top", "jungle", "mid", "adc", "support"];
/// A champion's list is read again after this long.
const LIST_TTL: Duration = Duration::from_secs(30 * 60);
/// A finished game never changes: its build is kept a month.
const DETAIL_TTL: Duration = Duration::from_secs(30 * 24 * 3600);
/// After a failed read nothing asks again for this long.
const RETRY_AFTER_FAILURE: Duration = Duration::from_secs(5 * 60);
/// Purchases up to this game time are the starting items.
const STARTER_MS: i64 = 60_000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProOpponent {
    pub champion_id: i64,
    pub kills: i64,
    pub deaths: i64,
    pub assists: i64,
}

/// One game of a pro player. The player is shown by the name OP.GG lists (the in-game nickname), the team
/// when there is one; no account key, real name or picture is kept.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProGame {
    pub game_id: String,
    pub created_at_ms: i64,
    pub participant_id: i64,
    pub region: String,
    /// The patch, `16.24`.
    pub patch: String,
    pub length_secs: i64,
    pub win: bool,
    pub nickname: String,
    /// Empty for a pro playing on their own.
    pub team: String,
    pub streamer: bool,
    /// `top`, `jungle`, `mid`, `adc`, `support` (the lane played in this game).
    pub position: String,
    pub champion_id: i64,
    pub level: i64,
    pub spells: Vec<i64>,
    pub keystone: i64,
    pub primary_style: i64,
    pub secondary_style: i64,
    /// Items at the end of the game.
    pub items: Vec<i64>,
    pub trinket: i64,
    pub kills: i64,
    pub deaths: i64,
    pub assists: i64,
    pub cs: i64,
    pub cs_per_min: f64,
    pub kill_participation: i64,
    pub opponent: Option<ProOpponent>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Counted {
    pub id: i64,
    pub count: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProSummary {
    pub games: i64,
    pub wins: i64,
    pub win_rate: i64,
    pub kills: f64,
    pub deaths: f64,
    pub assists: f64,
    pub kda: f64,
    pub keystones: Vec<Counted>,
    pub items: Vec<Counted>,
    pub spells: Vec<i64>,
    pub spells_count: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProList {
    pub champion_id: i64,
    pub region: String,
    /// The lane asked for, empty for every lane.
    pub position: String,
    pub games: Vec<ProGame>,
    pub summary: Option<ProSummary>,
    /// When the list was read (ms since 1970), for "updated" and the cache.
    pub read_at_ms: i64,
}

/// The build of one pro game: the full rune page, how the items were bought and how the skills were levelled.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProDetail {
    pub game_id: String,
    pub primary_style: i64,
    pub sub_style: i64,
    /// Keystone, three primary runes, two secondary runes, three shards (the order the client wants).
    pub perks: Vec<i64>,
    /// Bought in the first minute.
    pub starter: Vec<i64>,
    /// The items the game ended with, in the order they were first bought.
    pub order: Vec<i64>,
    /// `Q`, `W`, `E` or `R` for each level, as many as the game reached (max 18).
    pub skills: Vec<String>,
    /// The order the three basic skills were maxed in, `Q E W`.
    pub priority: Vec<String>,
}

// ---------------------------------------------------------------- reading the page data

/// The JSON a Next.js page carries (`__NEXT_DATA__`), from its HTML.
pub fn parse_next_data(html: &str) -> Option<Value> {
    let marker = "<script id=\"__NEXT_DATA__\" type=\"application/json\">";
    let start = html.find(marker)? + marker.len();
    let end = html[start..].find("</script>")? + start;
    serde_json::from_str(&html[start..end]).ok()
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().trim().to_owned()
}

fn number(value: &Value) -> i64 {
    value.as_i64().or_else(|| value.as_f64().map(|float| float.round() as i64)).unwrap_or(0)
}

fn ids(value: &Value) -> Vec<i64> {
    value.as_array().into_iter().flatten().map(number).filter(|id| *id > 0).collect()
}

fn lane(value: &str) -> String {
    match value.to_ascii_lowercase().as_str() {
        "top" => "top",
        "jungle" => "jungle",
        "mid" | "middle" => "mid",
        "adc" | "bottom" | "bot" => "adc",
        "support" | "utility" => "support",
        _ => "",
    }
    .to_owned()
}

/// One row of a champion's list.
pub fn parse_game(row: &Value) -> Option<ProGame> {
    let game_id = text(&row["gameId"]);
    let champion_id = number(&row["championId"]);
    let nickname = text(&row["pro"]["nickname"]);
    if game_id.is_empty() || champion_id <= 0 || nickname.is_empty() {
        return None;
    }
    let opponent = &row["opponent"];
    Some(ProGame {
        game_id,
        created_at_ms: number(&row["createdAtMs"]),
        participant_id: number(&row["participantId"]),
        region: text(&row["region"]),
        patch: text(&row["metaVersion"]),
        length_secs: number(&row["gameLengthSecond"]),
        win: text(&row["result"]).eq_ignore_ascii_case("win"),
        nickname,
        team: text(&row["pro"]["team"]["name"]),
        streamer: row["pro"]["isStreamer"].as_bool().unwrap_or(false),
        position: lane(&text(&row["position"])),
        champion_id,
        level: number(&row["championLevel"]),
        spells: ids(&row["spells"]),
        keystone: number(&row["keystoneId"]),
        primary_style: number(&row["primaryPageId"]),
        secondary_style: number(&row["secondaryPageId"]),
        items: ids(&row["items"]),
        trinket: number(&row["trinketId"]),
        kills: number(&row["kills"]),
        deaths: number(&row["deaths"]),
        assists: number(&row["assists"]),
        cs: number(&row["cs"]),
        cs_per_min: row["csPerMinute"].as_f64().unwrap_or(0.0),
        kill_participation: number(&row["killParticipation"]),
        opponent: (number(&opponent["championId"]) > 0).then(|| ProOpponent {
            champion_id: number(&opponent["championId"]),
            kills: number(&opponent["kills"]),
            deaths: number(&opponent["deaths"]),
            assists: number(&opponent["assists"]),
        }),
    })
}

fn counted(value: &Value) -> Vec<Counted> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .map(|entry| Counted { id: number(&entry["id"]), count: number(&entry["count"]) })
        .filter(|entry| entry.id > 0)
        .collect()
}

fn parse_summary(value: &Value) -> Option<ProSummary> {
    let games = number(&value["games"]);
    if games <= 0 {
        return None;
    }
    let kda = &value["kda"];
    Some(ProSummary {
        games,
        wins: number(&value["wins"]),
        win_rate: number(&value["winRate"]),
        kills: kda["kills"].as_f64().unwrap_or(0.0),
        deaths: kda["deaths"].as_f64().unwrap_or(0.0),
        assists: kda["assists"].as_f64().unwrap_or(0.0),
        kda: kda["ratio"].as_f64().unwrap_or(0.0),
        keystones: counted(&value["keystones"]),
        items: counted(&value["completedItems"]),
        spells: ids(&value["spellPair"]["ids"]),
        spells_count: number(&value["spellPair"]["count"]),
    })
}

/// A champion's list from the page's `pageProps`. `None` when it is not a list (the site answered with
/// something else), an empty list when the champion has no pro games there.
pub fn parse_list(props: &Value, champion_id: i64, region: &str, position: &str) -> Option<ProList> {
    let rows = props["list"]["rows"].as_array()?;
    if props["list"]["status"].as_str().is_some_and(|status| status != "ok") {
        return None;
    }
    let mut games: Vec<ProGame> = rows.iter().filter_map(parse_game).filter(|game| game.champion_id == champion_id).collect();
    games.sort_by_key(|game| std::cmp::Reverse(game.created_at_ms));
    Some(ProList {
        champion_id,
        region: region.to_owned(),
        position: position.to_owned(),
        games,
        summary: parse_summary(&props["summary"]),
        read_at_ms: now_ms(),
    })
}

/// The pro's account key from a game's page (the site's own build call asks for it; it is never shown or kept).
pub fn parse_account_key(props: &Value) -> Option<String> {
    props["match"]["header"]["row"]["puuid"].as_str().filter(|key| !key.is_empty()).map(str::to_owned)
}

/// A game's build from the site's `build` answer. `game_end_items` are the items the game ended with.
pub fn parse_detail(game_id: &str, answer: &Value, game_end_items: &[i64]) -> Option<ProDetail> {
    if answer["status"].as_str() != Some("ok") {
        return None;
    }
    let build = &answer["build"];
    let runes = &build["runeBuild"];
    let primary = ids(&runes["primaryRuneIds"]);
    let secondary = ids(&runes["secondaryRuneIds"]);
    let shards = ids(&runes["statModIds"]);
    if primary.len() != 4 || secondary.len() != 2 || shards.len() != 3 {
        return None;
    }
    let perks: Vec<i64> = primary.iter().chain(&secondary).chain(&shards).copied().collect();

    // Purchases in time order; an undone purchase takes the last one of that item away again.
    let mut events: Vec<&Value> = build["itemEvents"].as_array().into_iter().flatten().collect();
    events.sort_by_key(|event| number(&event["timestamp"]));
    let mut bought: Vec<(i64, i64)> = Vec::new();
    for event in events {
        let item = number(&event["itemId"]);
        match event["type"].as_str() {
            Some("ITEM_PURCHASED") if item > 0 => bought.push((item, number(&event["timestamp"]))),
            Some("ITEM_UNDO") => {
                let undone = number(&event["beforeId"]);
                if let Some(index) = bought.iter().rposition(|(id, _)| *id == undone) {
                    bought.remove(index);
                }
            }
            _ => {}
        }
    }
    let mut starter: Vec<i64> = bought.iter().filter(|(_, at)| *at <= STARTER_MS).map(|(id, _)| *id).collect();
    starter.truncate(6);
    let first_bought = |id: &i64| bought.iter().find(|(item, _)| item == id).map_or(i64::MAX, |(_, at)| *at);
    let mut order: Vec<i64> = Vec::new();
    for id in game_end_items {
        if !order.contains(id) {
            order.push(*id);
        }
    }
    order.sort_by_key(first_bought);

    // Skills: one entry per level up (the evolve of Kai'Sa, Viktor and the like is not a level).
    let skills: Vec<String> = {
        let mut events: Vec<&Value> = build["skillEvents"].as_array().into_iter().flatten().filter(|event| event["levelUpType"].as_str() != Some("EVOLVE")).collect();
        events.sort_by_key(|event| number(&event["timestamp"]));
        events
            .iter()
            .filter_map(|event| ["", "Q", "W", "E", "R"].get(number(&event["skillSlot"]) as usize).copied().filter(|key| !key.is_empty()))
            .take(18)
            .map(str::to_owned)
            .collect()
    };
    let mut priority: Vec<(String, usize, usize)> = ["Q", "W", "E"]
        .iter()
        .map(|key| {
            let total = skills.iter().filter(|skill| skill == key).count();
            let mut seen = 0;
            let maxed_at = skills.iter().position(|skill| {
                if skill == key {
                    seen += 1;
                }
                seen == 5 && skill == key
            });
            ((*key).to_owned(), maxed_at.unwrap_or(usize::MAX), total)
        })
        .collect();
    priority.sort_by(|left, right| left.1.cmp(&right.1).then(right.2.cmp(&left.2)));
    Some(ProDetail {
        game_id: game_id.to_owned(),
        primary_style: 0,
        sub_style: 0,
        perks,
        starter,
        order,
        skills,
        priority: priority.into_iter().map(|(key, _, _)| key).collect(),
    })
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

// ---------------------------------------------------------------- disk cache

fn cache_path(name: &str) -> Option<std::path::PathBuf> {
    app_data_dir().ok().map(|directory| directory.join("cache").join("builds").join(name))
}

fn fresh(path: &std::path::Path, ttl: Duration) -> bool {
    std::fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age < ttl)
}

fn read_cached<T: serde::de::DeserializeOwned>(path: &Option<std::path::PathBuf>) -> Option<T> {
    path.as_ref().and_then(|path| serde_json::from_slice(&std::fs::read(path).ok()?).ok())
}

fn write_cached<T: Serialize>(path: &Option<std::path::PathBuf>, value: &T) {
    let Some(path) = path else { return };
    if let Some(directory) = path.parent() {
        let _ = std::fs::create_dir_all(directory);
    }
    if let Ok(body) = serde_json::to_vec(value) {
        let _ = std::fs::write(path, body);
    }
}

/// A short stable name for a file out of anything (FNV-1a).
fn short(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

static FAILED: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);

fn recently_failed(key: &str) -> bool {
    FAILED.lock().ok().and_then(|failed| failed.get(key).map(|at| at.elapsed() < RETRY_AFTER_FAILURE)).unwrap_or(false)
}

fn note_result(key: &str, ok: bool) {
    if let Ok(mut failed) = FAILED.lock() {
        if ok {
            failed.remove(key);
        } else {
            failed.insert(key.to_owned(), Instant::now());
        }
    }
}

// ---------------------------------------------------------------- reading the site

static BUILD_ID: Mutex<Option<String>> = Mutex::new(None);
static DETAIL_LOCK: Mutex<()> = Mutex::new(());

fn build_id() -> Option<String> {
    let mut known = BUILD_ID.lock().ok()?;
    if known.is_none() {
        *known = cache_path("pro-build-id.txt").and_then(|path| std::fs::read_to_string(path).ok()).map(|id| id.trim().to_owned()).filter(|id| !id.is_empty());
    }
    known.clone()
}

fn remember_build_id(id: &str) {
    if let Ok(mut known) = BUILD_ID.lock() {
        if known.as_deref() != Some(id) {
            *known = Some(id.to_owned());
            if let Some(path) = cache_path("pro-build-id.txt") {
                if let Some(directory) = path.parent() {
                    let _ = std::fs::create_dir_all(directory);
                }
                let _ = std::fs::write(path, id);
            }
        }
    }
}

fn get(url: &str, json: bool) -> Result<String, Reason> {
    let client = http().ok_or(Reason::Request)?;
    let mut request = client.get(url);
    if json {
        request = request.header("accept", "application/json").header("x-nextjs-data", "1");
    }
    let response = request.send().map_err(|error| Reason::from_request(&error))?;
    let response = response.error_for_status().map_err(|error| Reason::from_request(&error))?;
    response.text().map_err(|_| Reason::ResponseBody)
}

/// A page's own data (`pageProps`): the data address with the site's build id (20 to 29 KB for a list), else
/// the HTML page (57 KB), which also tells the build id for the next time.
fn page_props(path: &str, query: &str) -> Result<Value, Reason> {
    if let Some(id) = build_id() {
        let url = format!("{SITE}/_next/data/{id}{path}.json?{query}");
        if let Some(props) = get(&url, true).ok().and_then(|body| serde_json::from_str::<Value>(&body).ok()).map(|value| value["pageProps"].clone()).filter(Value::is_object) {
            return Ok(props);
        }
    }
    let html = get(&format!("{SITE}{path}?{query}"), false)?;
    let data = parse_next_data(&html).ok_or(Reason::ResponseBody)?;
    if let Some(id) = data["buildId"].as_str() {
        remember_build_id(id);
    }
    let props = data["props"]["pageProps"].clone();
    if props.is_object() {
        Ok(props)
    } else {
        Err(Reason::ResponseBody)
    }
}

/// OP.GG's name for a champion on this site: the internal name in lower case (`monkeyking`, `nunu`, `renata`).
fn slug(champion_id: i64) -> Option<String> {
    crate::champions::list(false)
        .into_iter()
        .find(|champion| champion.id == champion_id)
        .map(|champion| champion.alias.to_ascii_lowercase())
        .filter(|alias| !alias.is_empty() && alias.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

fn clean_region(region: &str) -> &'static str {
    REGIONS.iter().copied().find(|known| known.eq_ignore_ascii_case(region)).unwrap_or("kr")
}

fn clean_position(position: &str) -> &'static str {
    POSITIONS.iter().copied().find(|known| known.eq_ignore_ascii_case(position)).unwrap_or("")
}

/// The recent pro games on a champion in a region (and a lane, empty for all), 50 at most, newest first.
pub fn list(champion_id: i64, region: &str, position: &str) -> Result<ProList, Reason> {
    let region = clean_region(region);
    let position = clean_position(position);
    let slug = slug(champion_id).ok_or(Reason::Request)?;
    let name = format!("pro-list-{slug}-{region}-{}.json", if position.is_empty() { "all" } else { position });
    let path = cache_path(&name);
    if path.as_ref().is_some_and(|path| fresh(path, LIST_TTL)) {
        if let Some(list) = read_cached::<ProList>(&path) {
            return Ok(list);
        }
    }
    if recently_failed(&name) {
        return read_cached(&path).ok_or(Reason::Request);
    }
    let query = format!("championKey={slug}&region={region}{}", if position.is_empty() { String::new() } else { format!("&position={position}") });
    let result = page_props(&format!("/probuilds/champions/{slug}"), &query)
        .and_then(|props| parse_list(&props, champion_id, region, position).ok_or(Reason::ResponseBody));
    note_result(&name, result.is_ok());
    match result {
        Ok(list) => {
            write_cached(&path, &list);
            Ok(list)
        }
        Err(reason) => read_cached(&path).ok_or(reason),
    }
}

fn encode(value: &str) -> String {
    value.bytes().map(|byte| if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') { (byte as char).to_string() } else { format!("%{byte:02X}") }).collect()
}

/// The full build of one listed game (the rune page, item order and skill order), kept on disk for good.
pub fn detail(game: &ProGame) -> Result<ProDetail, Reason> {
    let region = clean_region(&game.region);
    let name = format!("pro-game-{}.json", short(&format!("{region}/{}/{}/{}", game.game_id, game.created_at_ms, game.participant_id)));
    let path = cache_path(&name);
    if path.as_ref().is_some_and(|path| fresh(path, DETAIL_TTL)) {
        if let Some(detail) = read_cached::<ProDetail>(&path) {
            return Ok(detail);
        }
    }
    // One game is read by one caller at a time: a second one waits and then finds it on disk.
    let _turn = DETAIL_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    if path.as_ref().is_some_and(|path| fresh(path, DETAIL_TTL)) {
        if let Some(detail) = read_cached::<ProDetail>(&path) {
            return Ok(detail);
        }
    }
    if recently_failed(&name) {
        return read_cached(&path).ok_or(Reason::Request);
    }
    let result = (|| {
        let gid = encode(&game.game_id);
        let route = format!("/probuilds/matches/{region}/{gid}/{}/{}", game.created_at_ms, game.participant_id);
        let query = format!("region={region}&gameId={gid}&createdAt={}&participantId={}", game.created_at_ms, game.participant_id);
        let key = parse_account_key(&page_props(&route, &query)?).ok_or(Reason::ResponseBody)?;
        let url = format!("{SITE}/api/probuilds/build?region={region}&gameId={gid}&createdAt={}&puuid={}&hl=en_US", game.created_at_ms, encode(&key));
        let answer: Value = serde_json::from_str(&get(&url, true)?).map_err(|_| Reason::ResponseBody)?;
        let mut detail = parse_detail(&game.game_id, &answer, &game.items).ok_or(Reason::ResponseBody)?;
        detail.primary_style = game.primary_style;
        detail.sub_style = game.secondary_style;
        Ok(detail)
    })();
    note_result(&name, result.is_ok());
    match result {
        Ok(detail) => {
            write_cached(&path, &detail);
            Ok(detail)
        }
        Err(reason) => read_cached(&path).ok_or(reason),
    }
}
