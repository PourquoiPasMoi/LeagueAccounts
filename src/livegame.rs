//! The current game for the app's live view: everyone's rank, season win rate
//! and recent form (once per game, from the League client's local API: game
//! session, ranked stats and match history by player id), and live stats
//! (from Riot's Live Client Data API on 127.0.0.1:2999, read-only, published by
//! Riot for this purpose). Everything is local: no internet traffic, and
//! nothing reads or touches the game process.

use crate::riot_client::LeagueApi;
use serde::Serialize;
use serde_json::Value;
use std::sync::LazyLock;
use std::time::Duration;

#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueueRank {
    pub tier: String,
    pub division: String,
    pub lp: i64,
    pub wins: u32,
    pub losses: u32,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LivePlayer {
    pub game_name: String,
    pub tag_line: String,
    pub champion_id: i64,
    /// 1 or 2 (Summoner's Rift sides), or the Arena team number.
    pub team: i64,
    pub is_me: bool,
    pub position: String,
    pub solo: Option<QueueRank>,
    pub flex: Option<QueueRank>,
    /// Last season's final Solo/Duo tier, when the player is unranked now.
    pub previous_tier: String,
    pub recent_games: u32,
    pub recent_wins: u32,
    /// Games and wins on the champion they play now, among the recent games.
    pub champion_games: u32,
    pub champion_wins: u32,
    /// The client had no data for this player (hidden name, bot).
    pub unknown: bool,
    /// Mastery level and points on the champion they play (the client's own list, any player).
    pub mastery_level: u32,
    pub mastery_points: u64,
    /// The champion's damage type from the client's game data: `physical`, `magic` or `mixed` ("" unknown).
    pub damage_type: String,
    /// How much of the team's damage the champion is meant to deal, 1 (little) to 3 (a lot).
    pub damage_weight: u8,
    /// Summoner spells chosen in champ select (0 when the session has none).
    pub spell1_id: i64,
    pub spell2_id: i64,
    /// The session's party number (`teamParticipantId`): players of a team with the same number queued together.
    pub party: i64,
    /// The three champions with the most mastery points (the client's own list), most first.
    pub top_champions: Vec<i64>,
    /// Where the game lists the player within the team (0 first), from Riot's live player list: the loading
    /// screen shows each team's cards in that order. `None` until that list can be read.
    pub slot: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveGame {
    pub game_id: i64,
    pub queue_id: i64,
    pub game_mode: String,
    pub my_team: i64,
    pub players: Vec<LivePlayer>,
}

/// Recent games looked at per player.
const RECENT: usize = 20;

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn queue_rank(entry: &Value) -> Option<QueueRank> {
    let tier = entry["tier"].as_str().unwrap_or_default();
    if tier.is_empty() || tier == "NONE" {
        return None;
    }
    Some(QueueRank {
        tier: tier.to_owned(),
        division: text(&entry["division"]).replace("NA", ""),
        lp: entry["leaguePoints"].as_i64().unwrap_or(0),
        wins: entry["wins"].as_u64().unwrap_or(0) as u32,
        losses: entry["losses"].as_u64().unwrap_or(0) as u32,
    })
}

/// The ids of the three champions with the most mastery points.
fn top_champions(list: &[Value]) -> Vec<i64> {
    let mut rows: Vec<(u64, i64)> = list
        .iter()
        .filter_map(|row| Some((row["championPoints"].as_u64().filter(|points| *points > 0)?, row["championId"].as_i64().filter(|id| *id > 0)?)))
        .collect();
    rows.sort_by_key(|left| std::cmp::Reverse(left.0));
    rows.into_iter().take(3).map(|(_, id)| id).collect()
}

/// Fill in one player's rank and recent games from the client.
fn enrich(client: &LeagueApi, player: &mut LivePlayer, puuid: &str) {
    if puuid.is_empty() {
        player.unknown = true;
        return;
    }
    if player.game_name.is_empty() {
        if let Some(summoner) = client.get_json(&format!("/lol-summoner/v2/summoners/puuid/{puuid}")) {
            player.game_name = text(&summoner["gameName"]);
            player.tag_line = text(&summoner["tagLine"]);
        }
    }
    match client.get_json(&format!("/lol-ranked/v1/ranked-stats/{puuid}")) {
        Some(stats) => {
            player.solo = queue_rank(&stats["queueMap"]["RANKED_SOLO_5x5"]);
            player.flex = queue_rank(&stats["queueMap"]["RANKED_FLEX_SR"]);
            let previous = stats["queueMap"]["RANKED_SOLO_5x5"]["previousSeasonEndTier"].as_str().unwrap_or_default();
            if previous != "NONE" {
                player.previous_tier = previous.to_owned();
            }
        }
        None => player.unknown = true,
    }
    // Mastery on the champion played now: the client answers for any player's id. The same list gives the three
    // champions they have the most points on (nothing more is asked).
    if player.champion_id > 0 {
        let mastery = client.get_json(&format!("/lol-champion-mastery/v1/{puuid}/champion-mastery"));
        let list = mastery.as_ref().and_then(Value::as_array);
        if let Some(row) = list.and_then(|list| list.iter().find(|row| row["championId"].as_i64() == Some(player.champion_id))) {
            player.mastery_level = row["championLevel"].as_u64().unwrap_or(0) as u32;
            player.mastery_points = row["championPoints"].as_u64().unwrap_or(0);
        }
        player.top_champions = top_champions(list.map(Vec::as_slice).unwrap_or(&[]));
    }
    let history = client.get_json(&format!("/lol-match-history/v1/products/lol/{puuid}/matches?begIndex=0&endIndex={RECENT}"));
    for game in history.as_ref().and_then(|history| history["games"]["games"].as_array()).into_iter().flatten() {
        // Remakes say nothing about the player.
        if game["gameDuration"].as_i64().unwrap_or(0) < 300 {
            continue;
        }
        let Some(me) = game["participants"].as_array().and_then(|list| list.first()) else { continue };
        let win = me["stats"]["win"].as_bool().unwrap_or(false);
        player.recent_games += 1;
        player.recent_wins += u32::from(win);
        if me["championId"].as_i64() == Some(player.champion_id) {
            player.champion_games += 1;
            player.champion_wins += u32::from(win);
        }
    }
}

/// A champion's damage type and weight from the client's static game data (nothing is downloaded).
fn damage_profile(client: &LeagueApi, champion_id: i64) -> (String, u8) {
    let Some(data) = client.get_json(&format!("/lol-game-data/assets/v1/champions/{champion_id}.json")) else { return (String::new(), 2) };
    let kind = match data["tacticalInfo"]["damageType"].as_str().unwrap_or_default() {
        "kPhysical" => "physical",
        "kMagic" => "magic",
        "kMixed" => "mixed",
        _ => "",
    };
    (kind.to_owned(), data["playstyleInfo"]["damage"].as_u64().unwrap_or(2).clamp(1, 3) as u8)
}

/// Riot's Live Client Data API (in-game only, loopback, self-signed).
static LIVE_CLIENT: LazyLock<Option<reqwest::blocking::Client>> = LazyLock::new(|| {
    reqwest::blocking::Client::builder()
        .danger_accept_invalid_certs(true)
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .ok()
});

pub(crate) fn live_client(path: &str) -> Option<Value> {
    let response = LIVE_CLIENT.as_ref()?.get(format!("https://127.0.0.1:2999{path}")).send().ok()?;
    if !response.status().is_success() {
        return None;
    }
    serde_json::from_str(&response.text().ok()?).ok()
}

/// The match has started (the loading screen is over).
pub fn game_started() -> bool {
    live_client("/liveclientdata/gamestats")
        .and_then(|stats| stats["gameTime"].as_f64())
        .is_some_and(|time| time > 0.0)
}

/// The match itself has begun (Riot's event list has `GameStart`), as opposed to the loading screen, when
/// Riot's live data is not up yet or its clock already runs.
pub fn match_started() -> bool {
    live_client("/liveclientdata/eventdata")
        .and_then(|events| events["Events"].as_array().map(|list| list.iter().any(|event| event["EventName"].as_str() == Some("GameStart"))))
        .unwrap_or(false)
}

/// Everyone in the current game with their stats, or `None` outside a game.
pub fn live_game(client: &LeagueApi) -> Option<LiveGame> {
    let session = client.get_json("/lol-gameflow/v1/session")?;
    let data = &session["gameData"];
    let me = client.get_json("/lol-summoner/v1/current-summoner").map(|summoner| text(&summoner["puuid"])).unwrap_or_default();
    let mut entries: Vec<(LivePlayer, String)> = Vec::new();
    for (team, key) in [(1, "teamOne"), (2, "teamTwo")] {
        for player in data[key].as_array().into_iter().flatten() {
            let puuid = text(&player["puuid"]);
            entries.push((
                LivePlayer {
                    game_name: text(&player["gameName"]).trim().to_owned(),
                    tag_line: text(&player["tagLine"]),
                    champion_id: player["championId"].as_i64().unwrap_or(0),
                    team,
                    is_me: !me.is_empty() && puuid == me,
                    position: text(&player["selectedPosition"]).to_ascii_lowercase(),
                    spell1_id: player["spell1Id"].as_i64().unwrap_or(0),
                    spell2_id: player["spell2Id"].as_i64().unwrap_or(0),
                    party: player["teamParticipantId"].as_i64().unwrap_or(0),
                    ..LivePlayer::default()
                },
                puuid,
            ));
        }
    }
    fill_spells(&mut entries, &data["playerChampionSelections"]);
    // Modes whose session lists no teams (Arena): Riot's live game data has everyone.
    if entries.is_empty() {
        let players = live_client("/liveclientdata/playerlist")?;
        for player in players.as_array().into_iter().flatten() {
            let game_name = text(&player["riotIdGameName"]);
            let tag_line = text(&player["riotIdTagLine"]);
            let puuid = client
                .get_json(&format!(
                    "/lol-summoner/v1/alias/lookup?gameName={}&tagLine={}",
                    urlencoding::encode(&game_name),
                    urlencoding::encode(&tag_line)
                ))
                .map(|summoner| text(&summoner["puuid"]))
                .unwrap_or_default();
            entries.push((
                LivePlayer {
                    game_name,
                    tag_line,
                    team: if player["team"].as_str() == Some("CHAOS") { 2 } else { 1 },
                    is_me: !me.is_empty() && puuid == me,
                    ..LivePlayer::default()
                },
                puuid,
            ));
        }
    }
    if entries.is_empty() {
        return None;
    }
    // Ten lookups at once: each waits on Riot's servers through the client.
    std::thread::scope(|scope| {
        for (player, puuid) in entries.iter_mut() {
            scope.spawn(move || {
                enrich(client, player, puuid);
                if player.champion_id > 0 {
                    (player.damage_type, player.damage_weight) = damage_profile(client, player.champion_id);
                }
            });
        }
    });
    let players: Vec<LivePlayer> = entries.into_iter().map(|(player, _)| player).collect();
    let my_team = players.iter().find(|player| player.is_me).map(|player| player.team).unwrap_or(1);
    Some(LiveGame {
        game_id: data["gameId"].as_i64().unwrap_or(0),
        queue_id: data["queue"]["id"].as_i64().unwrap_or(0),
        game_mode: text(&data["queue"]["gameMode"]),
        my_team,
        players,
    })
}

/// The id of a summoner spell from the name key Riot's live data gives it (`GeneratedTip_SummonerSpell_SummonerFlash_DisplayName`).
pub fn spell_id_of(raw: &str) -> i64 {
    let key = raw.trim_start_matches("GeneratedTip_SummonerSpell_").trim_end_matches("_DisplayName").trim_end_matches("_Description");
    let key = key.strip_prefix("S5_").unwrap_or(key);
    match key {
        "SummonerBoost" => 1,
        "SummonerExhaust" => 3,
        "SummonerFlash" => 4,
        "SummonerHaste" => 6,
        "SummonerHeal" => 7,
        "SummonerSmite" | "SummonerSmitePlayerGanker" | "SummonerSmiteAvatarOffensive" | "SummonerSmiteAvatarUtility" | "SummonerSmiteAvatarDefensive" => 11,
        "SummonerTeleport" => 12,
        "SummonerMana" => 13,
        "SummonerDot" => 14,
        "SummonerBarrier" => 21,
        "SummonerPoroRecall" => 30,
        "SummonerPoroThrow" => 31,
        "SummonerSnowball" => 32,
        "SummonerSnowURFSnowball_Mark" => 39,
        _ => 0,
    }
}

/// The summoner spells of everyone who has none yet. In a running game the session's team lists carry no spells:
/// they sit in `playerChampionSelections` (by puuid, a bot by its champion), and Riot's live player list names them
/// for everyone, bots too (only asked when one is still missing).
pub fn fill_spells(entries: &mut [(LivePlayer, String)], selections: &Value) {
    let list: Vec<&Value> = selections.as_array().into_iter().flatten().collect();
    let known: Vec<String> = entries.iter().map(|(_, puuid)| puuid.clone()).filter(|puuid| !puuid.is_empty()).collect();
    for (player, puuid) in entries.iter_mut() {
        if player.spell1_id > 0 || player.spell2_id > 0 {
            continue;
        }
        let pick = list
            .iter()
            .find(|entry| !puuid.is_empty() && text(&entry["puuid"]) == *puuid)
            .or_else(|| list.iter().find(|entry| player.champion_id > 0 && entry["championId"].as_i64() == Some(player.champion_id) && !known.contains(&text(&entry["puuid"]))));
        if let Some(entry) = pick {
            player.spell1_id = entry["spell1Id"].as_i64().unwrap_or(0);
            player.spell2_id = entry["spell2Id"].as_i64().unwrap_or(0);
        }
    }
    if entries.iter().all(|(player, _)| player.spell1_id > 0 || player.spell2_id > 0) {
        return;
    }
    let Some(live) = live_client("/liveclientdata/playerlist") else { return };
    let live_players = parse_players(&live);
    for (player, _) in entries.iter_mut().filter(|(player, _)| player.spell1_id == 0 && player.spell2_id == 0) {
        let index = live_players.iter().position(|entry| {
            if player.game_name.is_empty() { entry.bot && player.champion_id > 0 && champion_id_of(entry) == player.champion_id } else { same_text(&entry.game_name, &player.game_name) }
        });
        if let Some(entry) = index.and_then(|index| live.as_array().and_then(|list| list.get(index))) {
            let spells = &entry["summonerSpells"];
            player.spell1_id = spell_id_of(&text(&spells["summonerSpellOne"]["rawDisplayName"]));
            player.spell2_id = spell_id_of(&text(&spells["summonerSpellTwo"]["rawDisplayName"]));
        }
    }
}

/// Riot's live player list in its own order (a loopback request, a few KB): the order the loading screen shows
/// each team's cards in. Empty when the live data is not up yet.
pub fn live_order() -> Vec<LiveStatsPlayer> {
    live_client("/liveclientdata/playerlist").map(|list| parse_players(&list)).unwrap_or_default()
}

/// Gives every player of the game the place Riot's live list has him in (`slot`, per team), and the side that list
/// says. A player is found by Riot ID, then by name, then (no name: a bot) by champion. Returns how many were found.
pub fn attach_order(game: &mut LiveGame, live: &[LiveStatsPlayer]) -> usize {
    let mut used = vec![false; game.players.len()];
    let mut next = [0_i64; 2];
    let mut found = 0;
    for entry in live {
        let champion_id = champion_id_of(entry);
        let pick = |used: &[bool], test: &dyn Fn(&LivePlayer) -> bool| game.players.iter().enumerate().position(|(index, player)| !used[index] && test(player));
        let index = pick(&used, &|player| same_text(&player.game_name, &entry.game_name) && (player.tag_line.is_empty() || entry.tag_line.is_empty() || same_text(&player.tag_line, &entry.tag_line)))
            .or_else(|| pick(&used, &|player| same_text(&player.game_name, &entry.game_name)))
            .or_else(|| pick(&used, &|player| player.game_name.trim().is_empty() && champion_id > 0 && player.champion_id == champion_id));
        let team = usize::from(entry.team == 2);
        let slot = next[team];
        next[team] += 1;
        if let Some(index) = index {
            used[index] = true;
            found += 1;
            let player = &mut game.players[index];
            player.slot = Some(slot);
            player.team = entry.team;
        }
    }
    if found > 0 {
        if let Some(me) = game.players.iter().find(|player| player.is_me) {
            game.my_team = me.team;
        }
    }
    found
}

// ---------------------------------------------------------------- live stats

/// One player's live numbers, as Riot's Live Client Data API reports them.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveStatsPlayer {
    pub game_name: String,
    pub tag_line: String,
    /// Champion display name (the API gives no id).
    pub champion: String,
    /// 1 = blue side (ORDER), 2 = red side (CHAOS).
    pub team: i64,
    pub position: String,
    pub level: i64,
    pub kills: i64,
    pub deaths: i64,
    pub assists: i64,
    pub cs: i64,
    pub vision: f64,
    /// Item ids in inventory order (trinket last).
    pub items: Vec<i64>,
    pub dead: bool,
    pub respawn: f64,
    /// A computer-controlled champion (custom games, Practice Tool): no Riot ID, rank or mastery.
    pub bot: bool,
    /// The champion's internal name from `rawChampionName` (`Zaahen`, `MonkeyKing`): the same in every language.
    #[serde(skip)]
    pub champion_alias: String,
    /// The two rune trees (primary, secondary) Riot's live list shows for every player; the single runes inside are
    /// only listed for the player at the keyboard.
    pub rune_styles: Vec<i64>,
    /// Every rune, known only for the player at the keyboard (empty for everyone else).
    pub perks: Vec<i64>,
}

/// The match clock, every player's numbers and objectives per side.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveStats {
    pub game_time: f64,
    pub players: Vec<LiveStatsPlayer>,
    /// `[blue, red]` counts.
    pub dragons: [u32; 2],
    pub barons: [u32; 2],
    pub heralds: [u32; 2],
    pub towers: [u32; 2],
    pub inhibitors: [u32; 2],
    /// Everyone once, on the right team, with the client's data joined (filled in by the app, see `roster`).
    pub roster: Roster,
}

fn side(team: &str) -> i64 {
    if team == "CHAOS" { 2 } else { 1 }
}

/// The players of Riot's `playerlist` answer.
pub fn parse_players(list: &Value) -> Vec<LiveStatsPlayer> {
    list.as_array()
        .into_iter()
        .flatten()
        .map(|player| {
            let scores = &player["scores"];
            let mut items: Vec<(i64, i64)> = player["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|item| Some((item["slot"].as_i64().unwrap_or(9), item["itemID"].as_i64()?)))
                .collect();
            items.sort_unstable();
            let game_name = text(&player["riotIdGameName"]);
            LiveStatsPlayer {
                bot: player["isBot"].as_bool().unwrap_or(false),
                game_name,
                tag_line: text(&player["riotIdTagLine"]),
                champion: text(&player["championName"]),
                champion_alias: text(&player["rawChampionName"]).rsplit('_').next().unwrap_or_default().to_owned(),
                team: side(player["team"].as_str().unwrap_or_default()),
                position: text(&player["position"]).to_ascii_lowercase(),
                level: player["level"].as_i64().unwrap_or(0),
                kills: scores["kills"].as_i64().unwrap_or(0),
                deaths: scores["deaths"].as_i64().unwrap_or(0),
                assists: scores["assists"].as_i64().unwrap_or(0),
                cs: scores["creepScore"].as_i64().unwrap_or(0),
                vision: scores["wardScore"].as_f64().unwrap_or(0.0),
                items: items.into_iter().map(|(_, id)| id).collect(),
                dead: player["isDead"].as_bool().unwrap_or(false),
                respawn: player["respawnTimer"].as_f64().unwrap_or(0.0),
                rune_styles: ["primaryRuneTree", "secondaryRuneTree"].iter().filter_map(|tree| player["runes"][tree]["id"].as_i64()).collect(),
                perks: Vec::new(),
            }
        })
        .collect()
}

/// The runes of the player at the keyboard (`activeplayer.fullRunes`): the one list that names every rune.
pub fn active_perks(active: &Value) -> Vec<i64> {
    let runes = &active["fullRunes"];
    let mut list: Vec<i64> = ["generalRunes"].iter().flat_map(|key| runes[key].as_array().into_iter().flatten()).filter_map(|rune| rune["id"].as_i64()).collect();
    list.extend(runes["keystone"]["id"].as_i64());
    list
}

/// Live numbers for everyone (three small local requests), or `None` outside a match.
pub fn live_stats() -> Option<LiveStats> {
    let list = live_client("/liveclientdata/playerlist")?;
    let game_time = live_client("/liveclientdata/gamestats").and_then(|stats| stats["gameTime"].as_f64()).unwrap_or(0.0);
    let mut players = parse_players(&list);
    // Only the player at the keyboard has their single runes listed (the others show their two trees).
    if let Some(active) = live_client("/liveclientdata/activeplayer") {
        let perks = active_perks(&active);
        let ids = [text(&active["riotIdGameName"]), text(&active["summonerName"])];
        let me = list.as_array().into_iter().flatten().position(|player| {
            let name = text(&player["riotIdGameName"]);
            let legacy = text(&player["summonerName"]);
            (!name.is_empty() && ids.iter().any(|id| id.eq_ignore_ascii_case(&name))) || (!legacy.is_empty() && ids.iter().any(|id| id.eq_ignore_ascii_case(&legacy)))
        });
        if let Some(player) = me.and_then(|index| players.get_mut(index)) {
            player.perks = perks;
        }
    }
    let mut stats = LiveStats { game_time, players, ..LiveStats::default() };
    // Objectives: the killer's side, or for structures the side that lost them.
    let team_of = |name: &str| {
        list.as_array().into_iter().flatten().find_map(|player| {
            let game_name = player["riotIdGameName"].as_str().unwrap_or_default();
            let riot_id = format!("{game_name}#{}", player["riotIdTagLine"].as_str().unwrap_or_default());
            let matches = !name.is_empty()
                && (name.eq_ignore_ascii_case(game_name) || name.eq_ignore_ascii_case(&riot_id) || player["summonerName"].as_str() == Some(name));
            matches.then(|| side(player["team"].as_str().unwrap_or_default()))
        })
    };
    let index = |team: i64| usize::from(team == 2);
    let events = live_client("/liveclientdata/eventdata");
    for event in events.as_ref().and_then(|events| events["Events"].as_array()).into_iter().flatten() {
        let killer = event["KillerName"].as_str().unwrap_or_default();
        match event["EventName"].as_str().unwrap_or_default() {
            "DragonKill" => {
                if let Some(team) = team_of(killer) {
                    stats.dragons[index(team)] += 1;
                }
            }
            "BaronKill" => {
                if let Some(team) = team_of(killer) {
                    stats.barons[index(team)] += 1;
                }
            }
            "HeraldKill" => {
                if let Some(team) = team_of(killer) {
                    stats.heralds[index(team)] += 1;
                }
            }
            name @ ("TurretKilled" | "InhibKilled") => {
                // "Turret_T1_…" / "Barracks_T1_…": T1 belongs to blue, so red took it.
                let structure = event[name].as_str().unwrap_or_default();
                let taker = if structure.contains("_T1_") {
                    1
                } else if structure.contains("_T2_") {
                    0
                } else {
                    continue;
                };
                if name == "TurretKilled" {
                    stats.towers[taker] += 1;
                } else {
                    stats.inhibitors[taker] += 1;
                }
            }
            _ => {}
        }
    }
    Some(stats)
}

// ---------------------------------------------------------------- roster

/// One player of the game, once: team and live numbers from Riot's Live Client Data (the truth while the
/// match runs), rank, mastery and damage profile from the League client's game session.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RosterPlayer {
    /// 1 = blue side, 2 = red side.
    pub team: i64,
    pub is_me: bool,
    /// Computer-controlled (no Riot ID, no rank).
    pub bot: bool,
    pub game_name: String,
    pub tag_line: String,
    /// 0 when unknown.
    pub champion_id: i64,
    /// English champion name from Riot's live data ("" before the match starts).
    pub champion: String,
    /// The client's data for this player; `None` for a bot or a player the client did not list.
    pub rank: Option<LivePlayer>,
    pub stats: Option<LiveStatsPlayer>,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Roster {
    pub my_team: i64,
    pub players: Vec<RosterPlayer>,
    /// The client's list matched nobody in the running match: it belongs to another game.
    pub stale: bool,
}

/// A champion name as a key: letters and digits only, lowercase ("Bel'Veth" is "belveth").
fn name_key(name: &str) -> String {
    name.chars().filter(|character| character.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

static CHAMPION_IDS: LazyLock<std::collections::HashMap<String, i64>> = LazyLock::new(|| {
    let list: std::collections::HashMap<String, i64> = serde_json::from_str(include_str!("../ui/src/data/champion-ids.json")).unwrap_or_default();
    let mut keys = std::collections::HashMap::new();
    for (name, id) in list {
        if let Some((first, _)) = name.split_once(" & ") {
            keys.insert(name_key(first), id);
        }
        keys.insert(name_key(&name), id);
    }
    keys
});

/// A champion's id from its English name in the table bundled with the app (0 when unknown).
pub fn champion_id_by_name(name: &str) -> i64 {
    CHAMPION_IDS.get(&name_key(name)).copied().unwrap_or(0)
}

/// A live player's champion id: the running client's own list first (it knows champions newer than this
/// build, by internal name or display name in any language), then the bundled table.
pub fn champion_id_of(player: &LiveStatsPlayer) -> i64 {
    match crate::champions::id_by_names(&player.champion_alias, &player.champion) {
        0 => champion_id_by_name(&player.champion).max(champion_id_by_name(&player.champion_alias)),
        id => id,
    }
}

fn same_text(left: &str, right: &str) -> bool {
    !left.trim().is_empty() && left.trim().eq_ignore_ascii_case(right.trim())
}

/// Every player once. While the match runs, Riot's live list says who is in it and on which side; the
/// client's session (read once per game) adds rank and mastery to the entries that match. An entry the
/// live list does not know (an old game's, a hidden name) is dropped, never shown on a side. A live
/// player the client does not know (a bot) is shown by champion with its live numbers. Without live
/// data (loading screen) the client's session is used as it is.
pub fn roster(game: Option<&LiveGame>, stats: Option<&LiveStats>) -> Roster {
    let live: &[LiveStatsPlayer] = stats.map(|stats| stats.players.as_slice()).unwrap_or(&[]);
    let Some(game) = game else {
        let players = live
            .iter()
            .map(|player| RosterPlayer {
                team: player.team,
                bot: player.bot,
                game_name: player.game_name.clone(),
                tag_line: player.tag_line.clone(),
                champion_id: champion_id_of(player),
                champion: player.champion.clone(),
                stats: Some(player.clone()),
                ..RosterPlayer::default()
            })
            .collect();
        return Roster { my_team: 0, players, stale: false };
    };
    if live.is_empty() {
        let players = game
            .players
            .iter()
            .map(|player| RosterPlayer {
                team: player.team,
                is_me: player.is_me,
                bot: player.unknown && player.game_name.is_empty(),
                game_name: player.game_name.clone(),
                tag_line: player.tag_line.clone(),
                champion_id: player.champion_id,
                rank: Some(player.clone()),
                ..RosterPlayer::default()
            })
            .collect();
        return Roster { my_team: game.my_team, players, stale: false };
    }
    let mut used = vec![false; game.players.len()];
    let mut matched = 0;
    let mut players = Vec::with_capacity(live.len());
    for player in live {
        let champion_id = champion_id_of(player);
        let pick = |used: &[bool], test: &dyn Fn(&LivePlayer) -> bool| game.players.iter().enumerate().position(|(index, entry)| !used[index] && test(entry));
        // Riot ID, then name alone, then (only for entries without a name: bots) the champion.
        let found = pick(&used, &|entry| same_text(&entry.game_name, &player.game_name) && (entry.tag_line.is_empty() || player.tag_line.is_empty() || same_text(&entry.tag_line, &player.tag_line)))
            .or_else(|| pick(&used, &|entry| same_text(&entry.game_name, &player.game_name)))
            .or_else(|| pick(&used, &|entry| entry.game_name.trim().is_empty() && champion_id > 0 && entry.champion_id == champion_id));
        let rank = found.map(|index| {
            used[index] = true;
            matched += 1;
            let mut entry = game.players[index].clone();
            entry.team = player.team;
            entry
        });
        players.push(RosterPlayer {
            team: player.team,
            is_me: rank.as_ref().is_some_and(|entry| entry.is_me),
            bot: player.bot || (rank.is_none() && player.game_name.trim().is_empty()),
            game_name: if player.game_name.is_empty() { rank.as_ref().map(|entry| entry.game_name.clone()).unwrap_or_default() } else { player.game_name.clone() },
            tag_line: if player.tag_line.is_empty() { rank.as_ref().map(|entry| entry.tag_line.clone()).unwrap_or_default() } else { player.tag_line.clone() },
            champion_id: if champion_id > 0 { champion_id } else { rank.as_ref().map(|entry| entry.champion_id).unwrap_or(0) },
            champion: player.champion.clone(),
            rank,
            stats: Some(player.clone()),
        });
    }
    let my_team = players.iter().find(|player| player.is_me).map(|player| player.team).unwrap_or(game.my_team);
    Roster { my_team, players, stale: matched == 0 && !game.players.is_empty() }
}
