//! The weekly recap: what one account, or all of them together, did in the
//! last seven days or in the week from Monday to Sunday before this one.
//! Everything comes from the match archive and the rank history on disk;
//! nothing is fetched. Days run from 04:00 to 04:00, as in `daily`.

use crate::daily;
use crate::models::Account;
use crate::profiles::{self, insights, MatchRecord, RankPoint};
use serde::Serialize;
use std::collections::HashMap;

const DAY_MS: u64 = 86_400_000;
const DAYS: u64 = 7;
/// Champions listed.
const CHAMPIONS: usize = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Period {
    /// Today and the six days before it.
    Recent,
    /// Monday to Sunday of the week before this one.
    LastWeek,
}

impl Period {
    pub fn parse(text: &str) -> Self {
        if text == "last" {
            Self::LastWeek
        } else {
            Self::Recent
        }
    }
}

/// The period's first moment and the first one after it, from the start of the
/// day going on and its weekday (Monday = 0).
pub fn bounds(period: Period, day_start: u64, weekday: u64) -> (u64, u64) {
    let from = match period {
        Period::Recent => day_start.saturating_sub((DAYS - 1) * DAY_MS),
        Period::LastWeek => day_start.saturating_sub((weekday % DAYS + DAYS) * DAY_MS),
    };
    (from, from + DAYS * DAY_MS)
}

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DayBar {
    /// Unix ms the day began (04:00).
    pub start: u64,
    pub games: u32,
    pub wins: u32,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Who {
    pub account_id: String,
    pub region: String,
    pub games: u32,
    pub wins: u32,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Standing {
    pub tier: String,
    pub division: String,
    pub lp: i64,
}

/// One ranked queue of one account.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueueWeek {
    /// Position in [`Recap::accounts`].
    pub account: usize,
    /// `solo` or `flex`.
    pub queue: String,
    pub games: u32,
    pub wins: u32,
    /// The rank the week began and ended with; `None` when never seen.
    pub start: Option<Standing>,
    pub end: Option<Standing>,
    /// LP won or lost, `None` when unknown (not placed, or nothing seen).
    pub change: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChampionWeek {
    /// 0 when only the name is known (OP.GG games).
    pub champion_id: i64,
    pub champion: String,
    pub games: u32,
    pub wins: u32,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BestGame {
    pub account: usize,
    pub champion_id: i64,
    pub champion: String,
    pub at: u64,
    pub win: bool,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
    pub cs: u32,
    pub damage: u32,
    pub duration_seconds: u64,
    pub queue_id: i64,
    pub queue: String,
    pub mode: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recap {
    pub from: u64,
    /// The first moment after the period.
    pub to: u64,
    /// The accounts that played or whose rank was seen, most games first.
    pub accounts: Vec<Who>,
    pub games: u32,
    pub wins: u32,
    pub losses: u32,
    /// Seconds played (games with a known length).
    pub seconds: u64,
    pub days: Vec<DayBar>,
    pub queues: Vec<QueueWeek>,
    pub champions: Vec<ChampionWeek>,
    pub best: Option<BestGame>,
    /// The longest runs of wins and of losses, across the chosen accounts.
    pub win_streak: u32,
    pub loss_streak: u32,
}

/// What is known about one account.
pub struct Facts<'a> {
    pub account: &'a Account,
    /// Any order.
    pub games: Vec<MatchRecord>,
    /// Oldest first.
    pub points: Vec<RankPoint>,
}

fn standing(point: &RankPoint) -> Standing {
    Standing { tier: point.tier.clone(), division: point.division.clone(), lp: point.lp }
}

/// How good one game was: kills and assists count, deaths take away.
fn score(game: &MatchRecord) -> i64 {
    3 * i64::from(game.kills) + 2 * i64::from(game.assists) - 3 * i64::from(game.deaths)
}

/// The standout game: a win before a loss, then the higher score.
fn better(game: &MatchRecord, than: &MatchRecord) -> bool {
    (game.win, score(game), game.kills, game.damage) > (than.win, score(than), than.kills, than.damage)
}

fn queue_of(game: &MatchRecord) -> Option<&'static str> {
    if game.queue_id == 420 || game.queue == "SOLORANKED" {
        Some("solo")
    } else if game.queue_id == 440 || game.queue == "FLEXRANKED" {
        Some("flex")
    } else {
        None
    }
}

/// The figures for `[from, to)`.
pub fn compute(facts: &[Facts], from: u64, to: u64) -> Recap {
    let in_period = |game: &&MatchRecord| {
        let at = insights::start(game);
        at >= from && at < to && daily::counts(game)
    };

    // The accounts with something to say, the busiest first.
    let mut chosen: Vec<(usize, Vec<&MatchRecord>)> = facts
        .iter()
        .enumerate()
        .map(|(index, entry)| (index, entry.games.iter().filter(in_period).collect::<Vec<_>>()))
        .filter(|(index, games)| {
            let points = &facts[*index].points;
            !games.is_empty() || ["lol", "flex"].iter().any(|mode| daily::standings(points, mode, from, to).is_some_and(|(first, last)| (first.tier.as_str(), first.division.as_str(), first.lp) != (last.tier.as_str(), last.division.as_str(), last.lp)))
        })
        .collect();
    chosen.sort_by_key(|(index, games)| (std::cmp::Reverse(games.len()), *index));

    let mut recap = Recap {
        from,
        to,
        days: (0..DAYS).map(|day| DayBar { start: from + day * DAY_MS, ..DayBar::default() }).collect(),
        ..Recap::default()
    };
    let mut champions: HashMap<(i64, String), ChampionWeek> = HashMap::new();
    let mut everything: Vec<(&MatchRecord, usize)> = Vec::new();

    for (position, (index, games)) in chosen.iter().enumerate() {
        let entry = &facts[*index];
        recap.accounts.push(Who {
            account_id: entry.account.account_id.clone(),
            region: entry.account.region.clone(),
            games: games.len() as u32,
            wins: games.iter().filter(|game| game.win).count() as u32,
        });
        for (mode, queue) in [("lol", "solo"), ("flex", "flex")] {
            let ranked: Vec<&&MatchRecord> = games.iter().filter(|game| queue_of(game) == Some(queue)).collect();
            let seen = daily::standings(&entry.points, mode, from, to);
            let ladder = |point: &RankPoint| crate::overview::ladder(&point.tier, &point.division, point.lp);
            let change = seen.and_then(|(first, last)| Some(ladder(last)? - ladder(first)?));
            if ranked.is_empty() && change.unwrap_or(0) == 0 {
                continue;
            }
            recap.queues.push(QueueWeek {
                account: position,
                queue: queue.to_owned(),
                games: ranked.len() as u32,
                wins: ranked.iter().filter(|game| game.win).count() as u32,
                start: seen.map(|(first, _)| standing(first)),
                end: seen.map(|(_, last)| standing(last)),
                change,
            });
        }
        everything.extend(games.iter().map(|game| (*game, position)));
    }

    // Oldest first, for the streaks.
    everything.sort_by_key(|(game, _)| insights::start(game));
    let mut best: Option<(&MatchRecord, usize)> = None;
    let (mut winning, mut losing) = (0u32, 0u32);
    for &(game, account) in &everything {
        recap.games += 1;
        recap.wins += u32::from(game.win);
        recap.seconds += game.duration_seconds;
        if game.win {
            winning += 1;
            losing = 0;
        } else {
            losing += 1;
            winning = 0;
        }
        recap.win_streak = recap.win_streak.max(winning);
        recap.loss_streak = recap.loss_streak.max(losing);
        let day = ((insights::start(game) - from) / DAY_MS) as usize;
        if let Some(bar) = recap.days.get_mut(day) {
            bar.games += 1;
            bar.wins += u32::from(game.win);
        }
        let name = if game.champion_id > 0 { String::new() } else { game.champion.to_lowercase() };
        let champion = champions.entry((game.champion_id, name)).or_insert_with(|| ChampionWeek { champion_id: game.champion_id, ..ChampionWeek::default() });
        if champion.champion.is_empty() {
            champion.champion = game.champion.clone();
        }
        champion.games += 1;
        champion.wins += u32::from(game.win);
        champion.kills += game.kills;
        champion.deaths += game.deaths;
        champion.assists += game.assists;
        if best.is_none_or(|(held, _)| better(game, held)) {
            best = Some((game, account));
        }
    }
    recap.losses = recap.games - recap.wins;
    let mut champions: Vec<ChampionWeek> = champions.into_values().collect();
    champions.sort_by(|a, b| b.games.cmp(&a.games).then(b.wins.cmp(&a.wins)).then((b.kills + b.assists).cmp(&(a.kills + a.assists))).then(a.champion_id.cmp(&b.champion_id)));
    champions.truncate(CHAMPIONS);
    recap.champions = champions;
    recap.best = best.map(|(game, account)| BestGame {
        account,
        champion_id: game.champion_id,
        champion: game.champion.clone(),
        at: insights::start(game),
        win: game.win,
        kills: game.kills,
        deaths: game.deaths,
        assists: game.assists,
        cs: game.cs,
        damage: game.damage,
        duration_seconds: game.duration_seconds,
        queue_id: game.queue_id,
        queue: game.queue.clone(),
        mode: game.mode.clone(),
    });
    recap
}

/// The recap of the given accounts from the files on disk.
pub fn load(accounts: &[Account], period: Period, now: u64) -> Recap {
    let (from, to) = bounds(period, daily::day_start(now), daily::weekday(now));
    let facts: Vec<Facts> = accounts
        .iter()
        .map(|account| {
            let key = account.key();
            // A day of margin: OP.GG's times are about when a game ended.
            Facts { account, games: profiles::games_since(&key, from.saturating_sub(DAY_MS)), points: profiles::history(&key) }
        })
        .collect();
    compute(&facts, from, to)
}

/// Whether any account played in the last seven days (the weekly reminder
/// says nothing about an empty week).
pub fn anything_to_show(accounts: &[Account], now: u64) -> bool {
    load(accounts, Period::Recent, now).games > 0
}
