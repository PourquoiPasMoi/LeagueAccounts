//! Season win-loss records of the other players in a game. The League client sends the real losses only for the
//! signed-in player (for everyone else a `losses` of 0 next to real wins, in every ranked endpoint), so a record
//! for the rest comes from the one place that has it: the summary line OP.GG puts in the head of a player's page
//! ("Name#TAG / Platinum 1 28 LP / 145Win 144Lose Win rate 50% / ..."). Only the start of the page is read (the
//! answer stops at the end of the head, about 2 % of the page, roughly 4 KB on the wire), one player at a time per
//! worker, two workers at most, every answer kept on disk for a day. Only players the client already names in a
//! running game are asked about; never a hidden name, never a bot.

use crate::livegame::{LiveGame, LivePlayer, QueueRank};
use html_escape::decode_html_entities;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// How long an answer is kept (seconds).
const KEEP: u64 = 24 * 3600;
/// After a refusal (too many requests, blocked) nothing is asked for this long (seconds).
const BACKOFF: u64 = 15 * 60;
/// The most that is read of a page while looking for the summary line.
const READ_LIMIT: usize = 96 * 1024;
/// Wins the client and OP.GG may differ by (OP.GG's copy can be a few games old) before the record is not used.
const WINS_TOLERANCE: i64 = 5;

/// One player's season record in the queue OP.GG's summary names.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub tier: String,
    /// Roman numeral, "" for the apex tiers (OP.GG gives none).
    pub division: String,
    pub wins: u32,
    pub losses: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Entry {
    /// `None`: looked up, the page has no ranked record (unranked, not found).
    record: Option<Record>,
    at: u64,
}

#[derive(Default)]
struct Store {
    loaded: bool,
    map: HashMap<String, Entry>,
}

static STORE: LazyLock<Mutex<Store>> = LazyLock::new(|| Mutex::new(Store::default()));
static BLOCKED_UNTIL: AtomicU64 = AtomicU64::new(0);

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_secs()).unwrap_or(0)
}

fn path() -> Option<std::path::PathBuf> {
    let directory = crate::utils::app_data_dir().ok()?.join("cache");
    std::fs::create_dir_all(&directory).ok()?;
    Some(directory.join("records.json"))
}

fn with_store<T>(action: impl FnOnce(&mut Store) -> T) -> T {
    let mut store = STORE.lock().unwrap_or_else(|poison| poison.into_inner());
    if !store.loaded {
        store.loaded = true;
        if let Some(map) = path().and_then(|file| std::fs::read(file).ok()).and_then(|bytes| serde_json::from_slice::<HashMap<String, Entry>>(&bytes).ok()) {
            store.map = map;
        }
    }
    action(&mut store)
}

fn save(store: &mut Store) {
    let horizon = now().saturating_sub(KEEP);
    store.map.retain(|_, entry| entry.at >= horizon);
    if let (Some(file), Ok(bytes)) = (path(), serde_json::to_vec(&store.map)) {
        let _ = std::fs::write(file, bytes);
    }
}

/// The key a player is kept under: region, name and tag, lower case.
fn key(region: &str, name: &str, tag: &str) -> String {
    format!("{}/{}#{}", region.to_lowercase(), name.trim().to_lowercase(), tag.trim().to_lowercase())
}

/// OP.GG's region name for the client's region code ("EUW", "EUW1", "EUNE", "LA2", "OC1"...); "" when unknown.
pub fn opgg_region(code: &str) -> String {
    let code = code.trim().to_lowercase();
    let plain = code.trim_end_matches(|character: char| character.is_ascii_digit());
    match (plain, code.as_str()) {
        ("la", "la1") | ("lan", _) => "lan".into(),
        ("la", "la2") | ("las", _) => "las".into(),
        ("eun", _) | ("eune", _) => "eune".into(),
        ("oc", _) | ("oce", _) => "oce".into(),
        ("euw" | "na" | "kr" | "br" | "jp" | "tr" | "ru" | "me" | "sg" | "tw" | "vn" | "ph" | "th", _) => plain.into(),
        _ => String::new(),
    }
}

/// The summary line's record: "Name#TAG / Platinum 1 28 LP / 145Win 144Lose Win rate 50% / ...".
pub fn parse_summary(text: &str) -> Option<Record> {
    static LINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"/\s*(?P<tier>[A-Za-z]+)(?:\s+(?P<division>[1-4]))?\s+\d+\s*LP\s*/\s*(?P<wins>\d+)\s*Win\s+(?P<losses>\d+)\s*Lose").expect("valid summary regex")
    });
    let found = LINE.captures(text)?;
    let tier = found["tier"].to_uppercase();
    let division = match found.name("division").map(|value| value.as_str()) {
        Some("1") => "I",
        Some("2") => "II",
        Some("3") => "III",
        Some("4") => "IV",
        _ => "",
    };
    Some(Record { tier, division: division.into(), wins: found["wins"].parse().ok()?, losses: found["losses"].parse().ok()? })
}

/// The page's `<meta name="description" content="...">`, once it has been read far enough (None while the tag is
/// not complete yet).
fn description(head: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(head);
    let start = text.find("name=\"description\"")?;
    let after = &text[start..];
    let content = after.find("content=\"")? + "content=\"".len();
    let end = after[content..].find('"')?;
    Some(decode_html_entities(&after[content..content + end]).into_owned())
}

enum Failure {
    /// Too many requests or refused: stop asking for a while.
    Blocked,
    Failed,
}

static CLIENT: LazyLock<Option<reqwest::blocking::Client>> = LazyLock::new(|| {
    reqwest::blocking::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36")
        .timeout(Duration::from_secs(15))
        .build()
        .ok()
});

/// Reads the start of a player's OP.GG page, stops as soon as the summary line is in and drops the connection.
/// Returns the bytes read (after decompression) next to the record.
fn fetch(region: &str, name: &str, tag: &str) -> Result<(Option<Record>, usize), Failure> {
    let client = CLIENT.as_ref().ok_or(Failure::Failed)?;
    let url = format!("https://op.gg/lol/summoners/{region}/{}-{}", urlencoding::encode(name.trim()), urlencoding::encode(tag.trim()));
    let mut response = client.get(url).header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9").send().map_err(|_| Failure::Failed)?;
    match response.status() {
        status if status == reqwest::StatusCode::NOT_FOUND => return Ok((None, 0)),
        status if status == reqwest::StatusCode::TOO_MANY_REQUESTS || status == reqwest::StatusCode::FORBIDDEN => return Err(Failure::Blocked),
        status if !status.is_success() => return Err(Failure::Failed),
        _ => {}
    }
    let mut head: Vec<u8> = Vec::with_capacity(24 * 1024);
    let mut chunk = [0_u8; 4096];
    loop {
        let read = response.read(&mut chunk).map_err(|_| Failure::Failed)?;
        if read == 0 {
            break;
        }
        head.extend_from_slice(&chunk[..read]);
        if let Some(text) = description(&head) {
            return Ok((parse_summary(&text), head.len()));
        }
        if head.len() >= READ_LIMIT {
            break;
        }
    }
    // The head ended without a summary line: nothing to use, and asking again would not help.
    Ok((None, head.len()))
}

/// Whether the queue's losses are unknown (the client sent wins with a `losses` of 0).
fn needs(queue: &Option<QueueRank>) -> bool {
    queue.as_ref().is_some_and(|rank| rank.wins > 0 && rank.losses == 0)
}

fn needs_record(player: &LivePlayer) -> bool {
    !player.is_me && !player.game_name.trim().is_empty() && !player.tag_line.trim().is_empty() && (needs(&player.solo) || needs(&player.flex))
}

fn apex(tier: &str) -> bool {
    matches!(tier, "MASTER" | "GRANDMASTER" | "CHALLENGER")
}

/// Puts a record's losses into the queue entry it describes (same tier and division, wins within a few of the
/// client's). Returns whether it did.
fn fit(queue: &mut Option<QueueRank>, record: &Record) -> bool {
    let Some(rank) = queue.as_mut() else { return false };
    let same = rank.tier.eq_ignore_ascii_case(&record.tier) && (apex(&record.tier) || rank.division == record.division);
    if rank.wins == 0 || rank.losses != 0 || !same || (i64::from(rank.wins) - i64::from(record.wins)).abs() > WINS_TOLERANCE {
        return false;
    }
    rank.losses = record.losses;
    true
}

/// Fills the losses the client did not send from the answers kept (no request is made here).
pub fn apply(game: &mut LiveGame, region: &str) {
    if region.is_empty() {
        return;
    }
    with_store(|store| {
        let horizon = now().saturating_sub(KEEP);
        for player in game.players.iter_mut().filter(|player| needs_record(player)) {
            let Some(record) = store.map.get(&key(region, &player.game_name, &player.tag_line)).filter(|entry| entry.at >= horizon).and_then(|entry| entry.record.clone()) else { continue };
            if !fit(&mut player.solo, &record) {
                fit(&mut player.flex, &record);
            }
        }
    });
}

/// The players of a game whose record has to be asked for (no fresh answer kept).
fn pending(game: &LiveGame, region: &str) -> VecDeque<(String, String)> {
    with_store(|store| {
        let horizon = now().saturating_sub(KEEP);
        game.players
            .iter()
            .filter(|player| needs_record(player))
            .filter(|player| !store.map.get(&key(region, &player.game_name, &player.tag_line)).is_some_and(|entry| entry.at >= horizon))
            .map(|player| (player.game_name.trim().to_owned(), player.tag_line.trim().to_owned()))
            .collect()
    })
}

/// Asks for the records of a game's players, at most two at a time, calling `changed` after each answer so the
/// numbers can fill in as they arrive. Ends when everyone was asked, when `stop` says so (the game is over) or when
/// OP.GG refuses (then nothing is asked for a quarter of an hour). Returns how many bytes of pages were read.
pub fn look_up(game: &LiveGame, region: &str, stop: &(dyn Fn() -> bool + Sync), changed: &(dyn Fn() + Sync)) -> usize {
    if region.is_empty() || now() < BLOCKED_UNTIL.load(Ordering::Relaxed) {
        return 0;
    }
    let queue = Mutex::new(pending(game, region));
    let total = AtomicU64::new(0);
    std::thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| loop {
                if stop() || now() < BLOCKED_UNTIL.load(Ordering::Relaxed) {
                    return;
                }
                let Some((name, tag)) = queue.lock().unwrap_or_else(|poison| poison.into_inner()).pop_front() else { return };
                match fetch(region, &name, &tag) {
                    Ok((record, bytes)) => {
                        total.fetch_add(bytes as u64, Ordering::Relaxed);
                        with_store(|store| {
                            store.map.insert(key(region, &name, &tag), Entry { record, at: now() });
                            save(store);
                        });
                        changed();
                    }
                    Err(Failure::Blocked) => {
                        BLOCKED_UNTIL.store(now() + BACKOFF, Ordering::Relaxed);
                        return;
                    }
                    Err(Failure::Failed) => {}
                }
            });
        }
    });
    total.load(Ordering::Relaxed) as usize
}

/// A saved answer, for checks.
pub fn kept(region: &str, name: &str, tag: &str) -> Option<Option<Record>> {
    with_store(|store| store.map.get(&key(region, name, tag)).map(|entry| entry.record.clone()))
}

/// Reads one player's record now (a check or a one-off): the record and the bytes of page read.
pub fn fetch_now(region: &str, name: &str, tag: &str) -> Option<(Option<Record>, usize)> {
    fetch(region, name, tag).ok()
}

/// Reads the summary line from the start of a page, as `fetch` does from the wire (for checks on saved pages).
pub fn summary_of_head(head: &[u8]) -> Option<Record> {
    parse_summary(&description(head)?)
}

/// Gives a game's players the losses of a record, for checks.
pub fn fit_player(player: &mut LivePlayer, record: &Record) -> bool {
    fit(&mut player.solo, record) || fit(&mut player.flex, record)
}
