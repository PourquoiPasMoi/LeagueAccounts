//! Figures over an account's whole archive for the account page: time played,
//! hours of the day, most played with, multikills, objectives and records.
//! Computed here so the page receives a small summary instead of every game
//! with its nine other players.

use super::{riot_id_key, MatchRecord};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet};

/// Which games: the last twelve months, one calendar year, or all of them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Period {
    Recent,
    Year(i32),
    All,
}

impl Period {
    pub fn parse(text: &str) -> Self {
        match text {
            "all" => Self::All,
            other => other.parse().map(Self::Year).unwrap_or(Self::Recent),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub games: u32,
    pub wins: u32,
    /// Seconds played (games with a known length).
    pub seconds: u64,
}

impl Bucket {
    fn add(&mut self, game: &MatchRecord) {
        self.games += 1;
        self.wins += u32::from(game.win);
        self.seconds += game.duration_seconds;
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Month {
    pub year: i32,
    /// 1-12.
    pub month: u8,
    #[serde(flatten)]
    pub bucket: Bucket,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Day {
    /// Days since 1970-01-01 in the page's time zone.
    pub day: i64,
    #[serde(flatten)]
    pub bucket: Bucket,
}

/// Someone played with (or against) several times.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Companion {
    pub name: String,
    pub games: u32,
    /// Games won together (with) or won against them (against).
    pub wins: u32,
    /// Unix ms of the last game together.
    pub last: u64,
    /// Their champion played most in those games.
    pub champion_id: i64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Multikills {
    pub double: u32,
    pub triple: u32,
    pub quadra: u32,
    pub penta: u32,
    /// Games counted exactly (the client's counts).
    pub exact: u32,
    /// Games where only the largest multikill is known (OP.GG): each adds one
    /// of its largest, so the totals are "at least".
    pub estimated: u32,
    /// Each penta: champion and time.
    pub pentas: Vec<Moment>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Moment {
    pub champion_id: i64,
    pub champion: String,
    pub at: u64,
    pub win: bool,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Objectives {
    /// Games whose team objectives are known (client details).
    pub games: u32,
    pub dragons: u32,
    pub barons: u32,
    pub heralds: u32,
    pub grubs: u32,
    pub towers: u32,
    pub inhibitors: u32,
    /// The player's own: towers and inhibitors destroyed, damage to objectives.
    pub turret_kills: u32,
    pub inhibitor_kills: u32,
    pub objective_damage: u64,
    /// Games with a known damage to objectives.
    pub damage_games: u32,
}

/// A best single game.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    /// `kills`, `assists`, `cs`, `damage`, `gold`, `vision`, `spree`, `life`, `longest`.
    pub kind: String,
    pub value: u64,
    pub champion_id: i64,
    pub champion: String,
    pub at: u64,
    pub win: bool,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Insights {
    /// `recent`, `all` or the year.
    pub period: String,
    /// Calendar years (page's time zone) holding games, newest first.
    pub years: Vec<i32>,
    /// Every stored game, all periods.
    pub stored: u32,
    pub oldest: u64,
    pub newest: u64,
    /// The period's games (remakes left out of every figure below).
    pub games: u32,
    pub wins: u32,
    pub remakes: u32,
    /// Seconds played and the games whose length is known.
    pub seconds: u64,
    pub timed: u32,
    /// Days with at least one game, and the days the period spans.
    pub days_played: u32,
    pub span_days: u32,
    pub busiest: Option<Day>,
    /// The most games in a row without a break of an hour or more.
    pub longest_session: u32,
    pub hours: Vec<Bucket>,
    /// Monday first.
    pub weekdays: Vec<Bucket>,
    pub months: Vec<Month>,
    /// Played with most (same team), then against most.
    pub with: Vec<Companion>,
    pub against: Vec<Companion>,
    /// Games that list the other players.
    pub with_players: u32,
    pub multikills: Multikills,
    pub objectives: Objectives,
    pub first_bloods: u32,
    /// Games where first blood is known (client stats).
    pub first_blood_games: u32,
    /// Average longest life in seconds over the games that have it.
    pub life_average: u32,
    pub life_games: u32,
    pub records: Vec<Record>,
}

const DAY_MS: i64 = 86_400_000;

/// Keep `game` as the best of `kind` when its value is higher.
fn consider<'a>(best: &mut HashMap<&'static str, (u64, &'a MatchRecord)>, kind: &'static str, value: u64, game: &'a MatchRecord) {
    if value == 0 {
        return;
    }
    let entry = best.entry(kind).or_insert((value, game));
    if value > entry.0 {
        *entry = (value, game);
    }
}

/// When the game started: OP.GG's time is about when it ended.
pub fn start(game: &MatchRecord) -> u64 {
    if game.source == "opgg" {
        game.created.saturating_sub(game.duration_seconds * 1000)
    } else {
        game.created
    }
}

fn local_ms(game: &MatchRecord, offset_minutes: i64) -> i64 {
    i64::try_from(start(game)).unwrap_or(0) + offset_minutes * 60_000
}

fn year_month(local: i64) -> (i32, u8) {
    time::OffsetDateTime::from_unix_timestamp(local.div_euclid(1000))
        .map(|at| (at.year(), u8::from(at.month())))
        .unwrap_or((1970, 1))
}

fn moment(game: &MatchRecord) -> Moment {
    Moment { champion_id: game.champion_id, champion: game.champion.clone(), at: start(game), win: game.win }
}

/// Per player key: shown name, games, wins, last game, games per champion.
type Tally = HashMap<String, (String, u32, u32, u64, HashMap<i64, u32>)>;

fn top(map: Tally, count: usize) -> Vec<Companion> {
    let mut list: Vec<Companion> = map
        .into_values()
        .filter(|(_, games, ..)| *games >= 2)
        .map(|(name, games, wins, last, champions)| Companion {
            name,
            games,
            wins,
            last,
            champion_id: champions.into_iter().max_by_key(|(id, count)| (*count, -*id)).map(|(id, _)| id).unwrap_or(0),
        })
        .collect();
    list.sort_by(|a, b| b.games.cmp(&a.games).then(b.last.cmp(&a.last)));
    list.truncate(count);
    list
}

/// The figures for `period`. `games` is the whole archive (any order);
/// `offset_minutes` is the page's time zone (local = UTC + offset).
pub fn compute(games: &[MatchRecord], period: Period, offset_minutes: i64, now: u64) -> Insights {
    let mut years: BTreeSet<i32> = BTreeSet::new();
    let mut insights = Insights {
        period: match period {
            Period::Recent => "recent".into(),
            Period::All => "all".into(),
            Period::Year(year) => year.to_string(),
        },
        stored: games.len() as u32,
        oldest: games.iter().map(start).filter(|at| *at > 0).min().unwrap_or(0),
        newest: games.iter().map(start).max().unwrap_or(0),
        hours: vec![Bucket::default(); 24],
        weekdays: vec![Bucket::default(); 7],
        ..Insights::default()
    };
    let recent_from = i64::try_from(now).unwrap_or(0) + offset_minutes * 60_000 - 365 * DAY_MS;
    let mut chosen: Vec<(&MatchRecord, i64)> = Vec::new();
    for game in games.iter().filter(|game| game.created > 0) {
        let local = local_ms(game, offset_minutes);
        let (year, _) = year_month(local);
        years.insert(year);
        let wanted = match period {
            Period::All => true,
            Period::Year(want) => year == want,
            Period::Recent => local >= recent_from,
        };
        if !wanted {
            continue;
        }
        if game.remake {
            insights.remakes += 1;
        } else {
            chosen.push((game, local));
        }
    }
    insights.years = years.into_iter().rev().collect();
    chosen.sort_by_key(|(_, local)| *local);

    let mut days: HashMap<i64, Bucket> = HashMap::new();
    let mut months: HashMap<(i32, u8), Bucket> = HashMap::new();
    let mut with: Tally = HashMap::new();
    let mut against: Tally = HashMap::new();
    let mut best: HashMap<&'static str, (u64, &MatchRecord)> = HashMap::new();
    let mut life_total: u64 = 0;
    let mut session = 0u32;
    let mut last_end: Option<i64> = None;
    for &(game, local) in &chosen {
        insights.games += 1;
        insights.wins += u32::from(game.win);
        if game.duration_seconds > 0 {
            insights.seconds += game.duration_seconds;
            insights.timed += 1;
        }
        let day = local.div_euclid(DAY_MS);
        let hour = usize::try_from(local.rem_euclid(DAY_MS) / 3_600_000).unwrap_or(0).min(23);
        // 1970-01-01 was a Thursday: Monday = 0.
        let weekday = usize::try_from((day + 3).rem_euclid(7)).unwrap_or(0);
        insights.hours[hour].add(game);
        insights.weekdays[weekday].add(game);
        days.entry(day).or_default().add(game);
        months.entry(year_month(local)).or_default().add(game);

        // Sessions: games less than an hour apart (end of one to start of the next).
        let length = i64::try_from(game.duration_seconds.max(20 * 60) * 1000).unwrap_or(0);
        session = match last_end {
            Some(end) if local - end < 3_600_000 => session + 1,
            _ => 1,
        };
        insights.longest_session = insights.longest_session.max(session);
        last_end = Some(local + length);

        let mut seen = HashSet::new();
        if !game.players.is_empty() {
            insights.with_players += 1;
        }
        for player in &game.players {
            let key = riot_id_key(&player.name);
            if !seen.insert(key.clone()) {
                continue;
            }
            let tally = if player.ally { &mut with } else { &mut against };
            let entry = tally.entry(key).or_insert_with(|| (player.name.clone(), 0, 0, 0, HashMap::new()));
            entry.1 += 1;
            entry.2 += u32::from(game.win);
            if start(game) >= entry.3 {
                entry.3 = start(game);
                entry.0 = player.name.clone();
            }
            *entry.4.entry(player.champion_id).or_default() += 1;
        }

        let multis = &mut insights.multikills;
        if game.client_stats {
            multis.exact += 1;
            multis.double += game.double_kills;
            multis.triple += game.triple_kills;
            multis.quadra += game.quadra_kills;
            multis.penta += game.penta_kills;
            for _ in 0..game.penta_kills {
                multis.pentas.push(moment(game));
            }
            insights.first_blood_games += 1;
            insights.first_bloods += u32::from(game.first_blood);
        } else if game.largest_multi_kill >= 2 {
            multis.estimated += 1;
            match game.largest_multi_kill {
                2 => multis.double += 1,
                3 => multis.triple += 1,
                4 => multis.quadra += 1,
                _ => {
                    multis.penta += 1;
                    multis.pentas.push(moment(game));
                }
            }
        }

        let objectives = &mut insights.objectives;
        if let Some(team) = game.objectives {
            objectives.games += 1;
            objectives.dragons += team.dragons;
            objectives.barons += team.barons;
            objectives.heralds += team.heralds;
            objectives.grubs += team.grubs;
            objectives.towers += team.towers;
            objectives.inhibitors += team.inhibitors;
        }
        objectives.turret_kills += game.turret_kills;
        objectives.inhibitor_kills += game.inhibitor_kills;
        if game.damage_objectives > 0 {
            objectives.objective_damage += u64::from(game.damage_objectives);
            objectives.damage_games += 1;
        }
        if game.longest_life > 0 {
            insights.life_games += 1;
            life_total += u64::from(game.longest_life);
        }

        consider(&mut best, "kills", u64::from(game.kills), game);
        consider(&mut best, "assists", u64::from(game.assists), game);
        consider(&mut best, "cs", u64::from(game.cs), game);
        consider(&mut best, "damage", u64::from(game.damage), game);
        consider(&mut best, "gold", u64::from(game.gold), game);
        consider(&mut best, "vision", u64::from(game.vision), game);
        consider(&mut best, "spree", u64::from(game.killing_spree), game);
        consider(&mut best, "life", u64::from(game.longest_life), game);
        consider(&mut best, "longest", game.duration_seconds, game);
    }
    insights.life_average = if insights.life_games > 0 { (life_total / u64::from(insights.life_games)) as u32 } else { 0 };
    insights.days_played = days.len() as u32;
    insights.busiest = days.iter().max_by_key(|(day, bucket)| (bucket.games, bucket.seconds, **day)).map(|(day, bucket)| Day { day: *day, bucket: *bucket });
    insights.span_days = match (chosen.first(), chosen.last()) {
        (Some((_, first)), Some((_, last))) => {
            let end = match period {
                Period::Recent | Period::All => (i64::try_from(now).unwrap_or(0) + offset_minutes * 60_000).max(*last),
                Period::Year(_) => *last,
            };
            let begin = match period {
                Period::Recent => recent_from,
                _ => *first,
            };
            u32::try_from((end.div_euclid(DAY_MS) - begin.div_euclid(DAY_MS) + 1).max(1)).unwrap_or(1)
        }
        _ => 0,
    };
    let mut month_list: Vec<Month> = months.into_iter().map(|((year, month), bucket)| Month { year, month, bucket }).collect();
    month_list.sort_by_key(|entry| (entry.year, entry.month));
    insights.months = month_list;
    insights.with = top(with, 8);
    insights.against = top(against, 5);
    const ORDER: [&str; 9] = ["kills", "assists", "cs", "damage", "gold", "vision", "spree", "life", "longest"];
    insights.records = ORDER
        .iter()
        .filter_map(|kind| {
            let (value, game) = best.get(kind)?;
            Some(Record {
                kind: (*kind).to_owned(),
                value: *value,
                champion_id: game.champion_id,
                champion: game.champion.clone(),
                at: start(game),
                win: game.win,
                kills: game.kills,
                deaths: game.deaths,
                assists: game.assists,
            })
        })
        .collect();
    insights
}
