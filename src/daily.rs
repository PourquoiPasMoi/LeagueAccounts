//! The day at a glance: what was played since the day began, which account
//! needs a game, and which accounts share a password. Everything comes from
//! what is already on disk; nothing is fetched.
//!
//! A day runs from 04:00 local time to 04:00, so a session that goes past
//! midnight stays one day.

use crate::models::{Account, AccountKey};
use crate::overview::{self, Decay};
use crate::profiles::{self, MatchRecord, RankPoint};
use serde::Serialize;
use std::collections::HashMap;

const HOUR_MS: u64 = 3_600_000;
const DAY_MS: u64 = 24 * HOUR_MS;

/// Local hour at which a new day begins.
pub const DAY_STARTS_AT: u64 = 4;
/// LP decay is urgent from this many days left.
pub const DECAY_SOON_DAYS: i64 = 7;
/// A suspension that ended this recently is worth pointing out.
pub const BAN_ENDED_DAYS: u64 = 3;
/// Close to promotion: at least this much LP in a division below Master.
pub const PROMOTION_LP: i64 = 80;
/// Close to promotion only counts for a queue played (or moved) this recently.
pub const PROMOTION_ACTIVE_DAYS: u64 = 14;
/// "No win yet today" is only said about accounts played this recently.
pub const FIRST_WIN_ACTIVE_DAYS: u64 = 7;

/// How far back games are read: the longest rule above, and a day of margin.
const READ_DAYS: u64 = PROMOTION_ACTIVE_DAYS + 1;
/// An older standing than this says too little about what was won today.
const BASELINE_DAYS: u64 = 7;

/// Why an account is listed, most urgent first.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum Why {
    Decay,
    BanEnded,
    Promotion,
    FirstWin,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Urgent {
    pub account_id: String,
    pub region: String,
    pub why: Why,
    /// `solo` or `flex` for decay and promotion, else empty.
    pub queue: String,
    /// Days left before decay.
    pub days: i64,
    pub tier: String,
    pub division: String,
    pub lp: i64,
    /// Unix ms: when the suspension ended, or the last game played.
    pub at: u64,
    /// Games lost today (first win).
    pub losses: u32,
}

/// One account's games and LP since the day began.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountDay {
    pub account_id: String,
    pub region: String,
    pub games: u32,
    pub wins: u32,
    pub losses: u32,
    /// Wins (positive) or losses (negative) in a row, up to the last game.
    pub streak: i32,
    /// Solo/Duo and Flex LP won or lost today; `None` when unknown.
    pub lp: Option<i64>,
    pub flex_lp: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub day_start: u64,
    pub urgent: Vec<Urgent>,
    /// Accounts with games today, the most recently played first.
    pub days: Vec<AccountDay>,
    /// All accounts together (its `account_id` and `region` are empty).
    pub total: AccountDay,
}

/// What is known about one account.
pub struct Facts<'a> {
    pub account: &'a Account,
    /// Newest first, at least the last two weeks.
    pub games: Vec<MatchRecord>,
    /// Oldest first.
    pub points: Vec<RankPoint>,
    /// This account's decay countdowns.
    pub decay: Vec<Decay>,
}

/// The start of the day `now` belongs to, given the local time of day.
pub fn day_start_from(now: u64, local_time_of_day_ms: u64) -> u64 {
    let since = (local_time_of_day_ms % DAY_MS + DAY_MS - DAY_STARTS_AT * HOUR_MS) % DAY_MS;
    now.saturating_sub(since)
}

#[cfg(windows)]
pub fn day_start(now: u64) -> u64 {
    // SAFETY: no arguments, the time is returned by value.
    let local = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    let time = u64::from(local.wHour) * HOUR_MS + u64::from(local.wMinute) * 60_000 + u64::from(local.wSecond) * 1000 + u64::from(local.wMilliseconds);
    day_start_from(now, time)
}

#[cfg(not(windows))]
pub fn day_start(now: u64) -> u64 {
    day_start_from(now, now % DAY_MS)
}

/// The weekday (Monday = 0) of the day going on, given the local weekday and
/// time: before 04:00 it is still the day before.
pub fn weekday_from(local_monday_based: u64, local_time_of_day_ms: u64) -> u64 {
    let early = (local_time_of_day_ms % DAY_MS) < DAY_STARTS_AT * HOUR_MS;
    (local_monday_based % 7 + if early { 6 } else { 0 }) % 7
}

#[cfg(windows)]
pub fn weekday(_now: u64) -> u64 {
    // SAFETY: no arguments, the time is returned by value.
    let local = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    // Windows counts from Sunday.
    let time = u64::from(local.wHour) * HOUR_MS + u64::from(local.wMinute) * 60_000;
    weekday_from((u64::from(local.wDayOfWeek) + 6) % 7, time)
}

#[cfg(not(windows))]
pub fn weekday(now: u64) -> u64 {
    // 1970-01-01 was a Thursday.
    weekday_from((now / DAY_MS + 3) % 7, now % DAY_MS)
}

/// Remakes and custom games (practice tool included) do not count.
pub fn counts(game: &MatchRecord) -> bool {
    !game.remake && !(game.source == "client" && game.queue_id == 0)
}

/// Wins (positive) or losses (negative) in a row at the start of a newest-first list.
fn streak(games: &[&MatchRecord]) -> i32 {
    let Some(first) = games.first() else { return 0 };
    let length = games.iter().take_while(|game| game.win == first.win).count() as i32;
    if first.win {
        length
    } else {
        -length
    }
}

fn tally(day: &mut AccountDay, games: &[&MatchRecord]) {
    day.games = games.len() as u32;
    day.wins = games.iter().filter(|game| game.win).count() as u32;
    day.losses = day.games - day.wins;
    day.streak = streak(games);
}

fn in_mode<'a>(points: &'a [RankPoint], mode: &'a str) -> impl DoubleEndedIterator<Item = &'a RankPoint> {
    // Points from before the queues were told apart have no mode: Solo/Duo.
    points.iter().filter(move |point| point.mode == mode || (mode == "lol" && point.mode.is_empty()))
}

/// The standing one queue began a period with and the one it ended with
/// (`from` inclusive, `to` exclusive). The first is the last one seen in the
/// week before the period, else the first one inside it. `None` when no
/// standing was seen inside the period.
pub fn standings<'a>(points: &'a [RankPoint], mode: &'a str, from: u64, to: u64) -> Option<(&'a RankPoint, &'a RankPoint)> {
    let latest = in_mode(points, mode).rfind(|point| point.at >= from && point.at < to)?;
    let before = in_mode(points, mode).rfind(|point| point.at < from).filter(|point| from - point.at <= BASELINE_DAYS * DAY_MS);
    let first = before.or_else(|| in_mode(points, mode).find(|point| point.at >= from))?;
    Some((first, latest))
}

/// LP won or lost in one queue since the day began.
fn lp_change(points: &[RankPoint], mode: &str, day_start: u64) -> Option<i64> {
    let (baseline, latest) = standings(points, mode, day_start, u64::MAX)?;
    if std::ptr::eq(baseline, latest) {
        return None;
    }
    let value = |point: &RankPoint| overview::ladder(&point.tier, &point.division, point.lp);
    Some(value(latest)? - value(baseline)?)
}

/// One account's day.
pub fn account_day(account: &Account, games: &[MatchRecord], points: &[RankPoint], day_start: u64) -> AccountDay {
    let mut day = AccountDay { account_id: account.account_id.clone(), region: account.region.clone(), ..AccountDay::default() };
    let today: Vec<&MatchRecord> = games.iter().filter(|game| game.created >= day_start && counts(game)).collect();
    tally(&mut day, &today);
    // Without a game today, a change in rank belongs to an earlier day.
    if !today.is_empty() {
        day.lp = lp_change(points, "lol", day_start);
        day.flex_lp = lp_change(points, "flex", day_start);
    }
    day
}

fn blank(account: &Account, why: Why) -> Urgent {
    Urgent {
        account_id: account.account_id.clone(),
        region: account.region.clone(),
        why,
        queue: String::new(),
        days: 0,
        tier: String::new(),
        division: String::new(),
        lp: 0,
        at: 0,
        losses: 0,
    }
}

/// The queue (Solo/Duo first) that is within reach of a promotion.
fn promotion(facts: &Facts, now: u64) -> Option<Urgent> {
    let since = now.saturating_sub(PROMOTION_ACTIVE_DAYS * DAY_MS);
    for (mode, queue, queue_id, opgg) in [("lol", "solo", 420, "SOLORANKED"), ("flex", "flex", 440, "FLEXRANKED")] {
        let points: Vec<&RankPoint> = in_mode(&facts.points, mode).collect();
        let standing = match points.last() {
            Some(point) => (point.tier.clone(), point.division.clone(), point.lp),
            None if mode == "lol" => (facts.account.tier.clone(), facts.account.division.clone(), facts.account.lp.trim().parse().unwrap_or(0)),
            None => continue,
        };
        let (tier, division, lp) = standing;
        // Master and above have no divisions to be promoted through.
        let divided = ["iron", "bronze", "silver", "gold", "platinum", "emerald", "diamond"].contains(&tier.to_ascii_lowercase().as_str());
        if !divided || lp < PROMOTION_LP {
            continue;
        }
        let played = facts.games.iter().any(|game| game.created >= since && counts(game) && (game.queue_id == queue_id || game.queue == opgg));
        let moved = points.windows(2).any(|pair| pair[1].at >= since && (pair[0].lp != pair[1].lp || pair[0].division != pair[1].division || pair[0].tier != pair[1].tier));
        if played || moved {
            return Some(Urgent { queue: queue.into(), tier, division, lp, ..blank(facts.account, Why::Promotion) });
        }
    }
    None
}

/// The most urgent thing about one account, if anything is.
fn urgency(facts: &Facts, now: u64, day_start: u64) -> Option<Urgent> {
    let account = facts.account;
    // A suspended account cannot be played.
    if account.ban.is_some_and(|ban| ban.active(now)) {
        return None;
    }
    let soonest = facts.decay.iter().map(|entry| (entry.left(now), entry)).filter(|(left, _)| *left <= DECAY_SOON_DAYS).min_by_key(|(left, _)| *left);
    if let Some((days, entry)) = soonest {
        let queue = if entry.queue == "RANKED_FLEX_SR" { "flex" } else { "solo" };
        return Some(Urgent { queue: queue.into(), days, tier: entry.tier.clone(), division: entry.division.clone(), lp: entry.lp, ..blank(account, Why::Decay) });
    }
    if let Some(until) = account.ban.and_then(|ban| ban.until) {
        let recent = now.saturating_sub(until) <= BAN_ENDED_DAYS * DAY_MS;
        if recent && !facts.games.iter().any(|game| game.created > until) {
            return Some(Urgent { at: until, ..blank(account, Why::BanEnded) });
        }
    }
    if let Some(found) = promotion(facts, now) {
        return Some(found);
    }
    let since = now.saturating_sub(FIRST_WIN_ACTIVE_DAYS * DAY_MS);
    let last = facts.games.iter().find(|game| counts(game)).filter(|game| game.created >= since)?;
    let today: Vec<&MatchRecord> = facts.games.iter().filter(|game| game.created >= day_start && counts(game)).collect();
    if today.iter().any(|game| game.win) {
        return None;
    }
    Some(Urgent { at: last.created, losses: today.len() as u32, ..blank(account, Why::FirstWin) })
}

/// Turn what is known about every account into the board.
pub fn assemble(facts: &[Facts], now: u64, day_start: u64) -> Board {
    let mut urgent: Vec<Urgent> = facts.iter().filter_map(|entry| urgency(entry, now, day_start)).collect();
    urgent.sort_by_key(|entry| {
        let within = match entry.why {
            // Fewest days first.
            Why::Decay => entry.days,
            // Highest LP first.
            Why::Promotion => -entry.lp,
            // Most recent first.
            Why::BanEnded | Why::FirstWin => -(entry.at as i64),
        };
        (entry.why, within)
    });

    let mut days: Vec<(u64, AccountDay)> = Vec::new();
    let mut everything: Vec<&MatchRecord> = Vec::new();
    let mut lp: Option<i64> = None;
    for entry in facts {
        let day = account_day(entry.account, &entry.games, &entry.points, day_start);
        if day.games == 0 {
            continue;
        }
        let today: Vec<&MatchRecord> = entry.games.iter().filter(|game| game.created >= day_start && counts(game)).collect();
        for change in [day.lp, day.flex_lp].into_iter().flatten() {
            lp = Some(lp.unwrap_or(0) + change);
        }
        days.push((today.first().map(|game| game.created).unwrap_or(0), day));
        everything.extend(today);
    }
    days.sort_by_key(|(last, _)| std::cmp::Reverse(*last));
    everything.sort_by_key(|game| std::cmp::Reverse(game.created));
    let mut total = AccountDay { lp, ..AccountDay::default() };
    tally(&mut total, &everything);
    Board { day_start, urgent, days: days.into_iter().map(|(_, day)| day).collect(), total }
}

/// The board for the saved accounts, from the files on disk.
pub fn board(accounts: &[Account], now: u64) -> Board {
    let since = now.saturating_sub(READ_DAYS * DAY_MS);
    let mut decay: HashMap<AccountKey, Vec<Decay>> = HashMap::new();
    for entry in overview::decay(accounts) {
        decay.entry(AccountKey { account_id: entry.account_id.clone(), region: entry.region.clone() }).or_default().push(entry);
    }
    let facts: Vec<Facts> = accounts
        .iter()
        .map(|account| {
            let key = account.key();
            Facts { account, games: profiles::games_since(&key, since), points: profiles::history(&key), decay: decay.remove(&key).unwrap_or_default() }
        })
        .collect();
    assemble(&facts, now, day_start(now))
}

/// Losses in a row today across all accounts, and when the first of them
/// started (it names the streak, so one streak is only reported once).
pub fn losing_streak(games: &[MatchRecord], day_start: u64) -> (u32, u64) {
    let mut today: Vec<&MatchRecord> = games.iter().filter(|game| game.created >= day_start && counts(game)).collect();
    today.sort_by_key(|game| std::cmp::Reverse(game.created));
    let lost: Vec<&&MatchRecord> = today.iter().take_while(|game| !game.win).collect();
    (lost.len() as u32, lost.last().map(|game| game.created).unwrap_or(0))
}

/// [`losing_streak`] of the saved accounts, from the files on disk.
pub fn losing_streak_of(accounts: &[Account], now: u64) -> (u32, u64) {
    let start = day_start(now);
    let games: Vec<MatchRecord> = accounts.iter().flat_map(|account| profiles::games_since(&account.key(), start)).collect();
    losing_streak(&games, start)
}

/// Accounts that use the same password: groups of two or more, in the order
/// given. The passwords are only compared here; they are not returned.
pub fn shared_groups(entries: &[(AccountKey, String)]) -> Vec<Vec<AccountKey>> {
    let mut seen: HashMap<&str, usize> = HashMap::new();
    let mut groups: Vec<Vec<AccountKey>> = Vec::new();
    for (key, password) in entries.iter().filter(|(_, password)| !password.is_empty()) {
        let at = *seen.entry(password.as_str()).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[at].push(key.clone());
    }
    groups.retain(|group| group.len() > 1);
    groups
}
