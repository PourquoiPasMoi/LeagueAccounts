//! What one account holds besides its profile: currencies, loot, mastery,
//! challenges, Your Shop and its Mythic Shop. Read from the League client while
//! that account is signed in (GET requests only) and kept beside its profile.

use crate::models::AccountKey;
use crate::{image_cache, item_art};
use crate::profiles::{self, game_data_path};
use crate::riot_client::LeagueApi;
use crate::shop::{self, int, text, ItemKey, MythicOffer, YourOffer};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

/// One part of the snapshot with the time it was read. A part that could not be
/// read keeps its older copy and older date.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Part<T: Default> {
    pub at: u64,
    pub data: T,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Balances {
    pub rp: Option<i64>,
    pub blue: Option<i64>,
    pub orange: Option<i64>,
    pub mythic: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Loot {
    pub id: String,
    /// `championShard`, `champion`, `skinShard`, `skin`, `chest`, `key`,
    /// `keyFragment`, `currency` or `other`.
    pub kind: String,
    /// The client's own type, shown for the unknown ones.
    pub client_type: String,
    pub name: String,
    pub count: i64,
    /// Essence for disenchanting one, and which essence.
    pub disenchant: i64,
    pub disenchant_to: String,
    /// Essence for unlocking one, and which essence.
    pub upgrade: i64,
    pub upgrade_to: String,
    /// Champion or skin id.
    pub item_id: i64,
    pub owned: bool,
    /// A skin shard's champion is owned.
    pub parent_owned: bool,
    /// Picture path for the image cache.
    pub picture: String,
    /// Worked out for the page, not kept: a shard of something already owned,
    /// and one whose unlock the account can pay today.
    pub spare: bool,
    pub affordable: bool,
}

/// Mark the spare shards (owned already: can be disenchanted) and the ones the
/// account can unlock now (each on its own). Only advice for the page.
pub fn annotate(loot: &mut [Loot], balances: &Balances, champions: &HashSet<i64>, skins: &HashSet<i64>) {
    for entry in loot {
        let (champion, skin) = match entry.kind.as_str() {
            "championShard" | "champion" => (true, false),
            "skinShard" | "skin" => (false, true),
            _ => (false, false),
        };
        if !champion && !skin {
            continue;
        }
        entry.owned = entry.owned
            || (champion && champions.contains(&entry.item_id))
            || (skin && skins.contains(&entry.item_id));
        entry.spare = entry.owned && entry.disenchant > 0;
        let held = match entry.upgrade_to.as_str() {
            "CURRENCY_champion" => balances.blue,
            "CURRENCY_cosmetic" => balances.orange,
            "CURRENCY_mythic" => balances.mythic,
            _ => None,
        };
        // A skin also needs its champion.
        entry.affordable = !entry.owned
            && entry.upgrade > 0
            && held.is_some_and(|held| held >= entry.upgrade)
            && (champion || entry.parent_owned);
    }
}

fn loot_kind(id: &str, client_type: &str) -> &'static str {
    match (id, client_type) {
        ("MATERIAL_key", _) => "key",
        ("MATERIAL_key_fragment", _) => "keyFragment",
        (_, "CHAMPION_RENTAL") => "championShard",
        (_, "CHAMPION") => "champion",
        (_, "SKIN_RENTAL") => "skinShard",
        (_, "SKIN") => "skin",
        (_, kind) if kind.starts_with("CHEST") => "chest",
        (id, "CURRENCY") if id.starts_with("CURRENCY_") => "currency",
        (id, "") if id.starts_with("CURRENCY_") => "currency",
        (id, "") if id.starts_with("CHEST") => "chest",
        _ => "other",
    }
}

/// The image cache path of a loot picture: game data, or a file of the client's
/// loot screen (`x-loot/`). Empty when the client names no real file.
pub fn loot_picture(path: &str) -> String {
    let path = path.trim();
    let found = match path.strip_prefix("/fe/lol-loot/") {
        Some(rest) => format!("x-loot/{}", rest.to_lowercase()),
        None => game_data_path(path),
    };
    let named = found.rsplit('/').next().is_some_and(|file| !file.starts_with('.'));
    if named && image_cache::valid_path(&found) {
        found
    } else {
        String::new()
    }
}

/// `/lol-loot/v1/player-loot`, trimmed. Entries of an unknown type are kept.
pub fn parse_loot(value: &Value) -> Vec<Loot> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let id = text(&entry["lootId"]);
            let count = int(&entry["count"]);
            if id.is_empty() || count <= 0 {
                return None;
            }
            let client_type = text(&entry["type"]);
            let name = [&entry["localizedName"], &entry["itemDesc"], &entry["lootName"]]
                .into_iter()
                .map(text)
                .find(|name| !name.is_empty())
                .unwrap_or_else(|| id.clone());
            Some(Loot {
                kind: loot_kind(&id, &client_type).to_owned(),
                client_type,
                name,
                count,
                disenchant: int(&entry["disenchantValue"]).max(0),
                disenchant_to: text(&entry["disenchantLootName"]),
                upgrade: int(&entry["upgradeEssenceValue"]).max(0),
                upgrade_to: text(&entry["upgradeEssenceName"]),
                item_id: int(&entry["storeItemId"]).max(0),
                owned: entry["itemStatus"].as_str() == Some("OWNED"),
                parent_owned: entry["parentItemStatus"].as_str() == Some("OWNED"),
                picture: Some(loot_picture(&text(&entry["tilePath"])))
                    .filter(|picture| !picture.is_empty())
                    .unwrap_or_else(|| loot_picture(&text(&entry["splashPath"]))),
                spare: false,
                affordable: false,
                id,
            })
        })
        .collect()
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MasteryChampion {
    pub id: i64,
    pub level: i64,
    pub points: i64,
    /// Points got since this level began.
    pub since: i64,
    /// Points to the next level; 0 or less when only marks are missing.
    pub until: i64,
    pub marks_required: i64,
    pub tokens: i64,
    pub milestone: i64,
    pub grade: String,
    /// Grades still asked for by the next season milestone (`A-` × 1).
    pub grades: Vec<(String, i64)>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Mastery {
    pub score: i64,
    pub champions: Vec<MasteryChampion>,
}

pub fn parse_mastery(value: &Value, score: Option<&Value>) -> Mastery {
    let champions: Vec<MasteryChampion> = value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| int(&entry["championId"]) > 0)
        .map(|entry| MasteryChampion {
            id: int(&entry["championId"]),
            level: int(&entry["championLevel"]),
            points: int(&entry["championPoints"]),
            since: int(&entry["championPointsSinceLastLevel"]),
            until: int(&entry["championPointsUntilNextLevel"]),
            marks_required: int(&entry["markRequiredForNextLevel"]),
            tokens: int(&entry["tokensEarned"]),
            milestone: int(&entry["championSeasonMilestone"]),
            grade: text(&entry["highestGrade"]),
            grades: entry["nextSeasonMilestone"]["requireGradeCounts"]
                .as_object()
                .map(|grades| grades.iter().map(|(grade, count)| (grade.clone(), int(count))).collect())
                .unwrap_or_default(),
        })
        .collect();
    let levels = champions.iter().map(|champion| champion.level).sum();
    Mastery {
        score: score.map(int).filter(|score| *score > 0).unwrap_or(levels),
        champions,
    }
}

impl MasteryChampion {
    /// Marks still missing once the points are done.
    pub fn marks_missing(&self) -> i64 {
        (self.marks_required - self.tokens).max(0)
    }
}

/// Champions closest to their next level first: those still earning points by
/// the points left, then those waiting for marks by the marks left.
pub fn closest_champions(champions: &[MasteryChampion]) -> (Vec<&MasteryChampion>, Vec<&MasteryChampion>) {
    let mut points: Vec<&MasteryChampion> = champions.iter().filter(|champion| champion.until > 0).collect();
    points.sort_by_key(|champion| (champion.until, -champion.level, champion.id));
    let mut marks: Vec<&MasteryChampion> = champions
        .iter()
        .filter(|champion| champion.until <= 0 && champion.marks_missing() > 0)
        .collect();
    marks.sort_by_key(|champion| (champion.marks_missing(), -champion.level, champion.id));
    (points, marks)
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Challenge {
    pub id: i64,
    /// Name and description in the League client's language.
    pub name: String,
    pub description: String,
    pub level: String,
    pub next_level: String,
    pub value: f64,
    pub next_threshold: f64,
    /// 0..=100 of the way from this level to the next.
    pub percent: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Challenges {
    /// The account's overall challenge level and points.
    pub level: String,
    pub score: i64,
    /// Closest to the next level first.
    pub list: Vec<Challenge>,
}

/// The challenges that can still move up by playing, closest first. Retired,
/// legacy, capstone and count-down ones are left out, and so are the steps into
/// the two leaderboard levels, whose cut-offs move.
pub fn parse_challenges(value: &Value, summary: Option<&Value>) -> Challenges {
    let entries: Vec<&Value> = match value.as_object() {
        Some(map) => map.values().collect(),
        None => value.as_array().map(|list| list.iter().collect()).unwrap_or_default(),
    };
    let mut list: Vec<Challenge> = entries
        .into_iter()
        .filter_map(|entry| {
            let category = text(&entry["category"]);
            let next_level = text(&entry["nextLevel"]);
            let low = entry["currentThreshold"].as_f64().unwrap_or(0.0);
            let high = entry["nextThreshold"].as_f64()?;
            let current = entry["currentValue"].as_f64()?;
            if int(&entry["retireTimestamp"]) != 0
                || matches!(category.as_str(), "" | "NONE" | "LEGACY")
                || entry["isCapstone"].as_bool() == Some(true)
                || entry["isReverseDirection"].as_bool() == Some(true)
                || matches!(next_level.as_str(), "" | "NONE" | "GRANDMASTER" | "CHALLENGER")
                || high <= low
            {
                return None;
            }
            Some(Challenge {
                id: int(&entry["id"]),
                name: text(&entry["name"]),
                description: text(&entry["description"]),
                level: text(&entry["currentLevel"]),
                next_level,
                value: current,
                next_threshold: high,
                percent: ((current - low) / (high - low)).clamp(0.0, 1.0) * 100.0,
            })
        })
        .collect();
    list.sort_by(|a, b| b.percent.total_cmp(&a.percent).then_with(|| a.id.cmp(&b.id)));
    let summary = summary.unwrap_or(&Value::Null);
    Challenges {
        level: text(&summary["overallChallengeLevel"]),
        score: int(&summary["totalChallengeScore"]),
        list,
    }
}

/// `/lol-inventory/v1/wallet?currencyTypes=[…]`.
pub fn parse_balances(value: &Value) -> Balances {
    let read = |key: &str| value.get(key).map(int);
    Balances {
        rp: read("RP"),
        blue: read("lol_blue_essence"),
        orange: read("lol_orange_essence"),
        mythic: read("lol_mythic_essence"),
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Extra {
    pub wallet: Option<Part<Balances>>,
    pub loot: Option<Part<Vec<Loot>>>,
    pub mastery: Option<Part<Mastery>>,
    pub challenges: Option<Part<Challenges>>,
    pub your_shop: Option<Part<Vec<YourOffer>>>,
    pub mythic: Option<Part<Vec<MythicOffer>>>,
}

impl Extra {
    /// Whether some part was not read at or after `since`.
    pub fn incomplete(&self, since: u64) -> bool {
        fn old<T: Default>(part: &Option<Part<T>>, since: u64) -> bool {
            part.as_ref().is_none_or(|part| part.at < since)
        }
        old(&self.wallet, since)
            || old(&self.loot, since)
            || old(&self.mastery, since)
            || old(&self.challenges, since)
            || old(&self.your_shop, since)
            || old(&self.mythic, since)
    }
}

pub fn load(key: &AccountKey) -> Option<Extra> {
    profiles::load_extra(key)
}

pub fn save(key: &AccountKey, extra: &Extra) -> std::io::Result<()> {
    profiles::save_extra(key, extra)
}

/// Read every part not already read at or after `since` into `extra`.
pub fn collect(api: &LeagueApi, extra: &mut Extra, keys: &mut BTreeMap<String, ItemKey>, since: u64, now: u64) {
    fn due<T: Default>(part: &Option<Part<T>>, since: u64) -> bool {
        part.as_ref().is_none_or(|part| part.at < since)
    }
    let part = |data| Some(Part { at: now, data });

    if due(&extra.wallet, since) {
        let types = r#"["RP","lol_blue_essence","lol_orange_essence","lol_mythic_essence"]"#;
        let path = format!("/lol-inventory/v1/wallet?currencyTypes={}", urlencoding::encode(types));
        if let Some(value) = api.get_json(&path).filter(Value::is_object) {
            extra.wallet = part(parse_balances(&value));
        }
    }
    if due(&extra.loot, since) && api.get_json("/lol-loot/v1/ready").and_then(|ready| ready.as_bool()) == Some(true) {
        if let Some(value) = api.get_json("/lol-loot/v1/player-loot").filter(Value::is_array) {
            let mut loot = parse_loot(&value);
            item_art::fill(Some(api), &mut [], &mut loot);
            extra.loot = Some(Part { at: now, data: loot });
        }
    }
    if due(&extra.mastery, since) {
        let value = api
            .get_json("/lol-champion-mastery/v1/local-player/champion-mastery")
            .filter(Value::is_array);
        if let Some(value) = value {
            let score = api.get_json("/lol-champion-mastery/v1/local-player/champion-mastery-score");
            extra.mastery = Some(Part { at: now, data: parse_mastery(&value, score.as_ref()) });
        }
    }
    if due(&extra.challenges, since) {
        let value = api
            .get_json("/lol-challenges/v1/challenges/local-player")
            .filter(Value::is_object);
        if let Some(value) = value {
            let summary = api.get_json("/lol-challenges/v1/summary-player-data/local-player");
            let challenges = parse_challenges(&value, summary.as_ref());
            if !challenges.list.is_empty() {
                extra.challenges = Some(Part { at: now, data: challenges });
            }
        }
    }
    if due(&extra.your_shop, since) {
        let status = api.get_json("/lol-yourshop/v1/status");
        let offers = api.get_json("/lol-yourshop/v1/offers");
        if let Some(offers) = shop::parse_your_shop(status.as_ref(), offers.as_ref(), now) {
            extra.your_shop = Some(Part { at: now, data: offers });
        }
    }
    if due(&extra.mythic, since) {
        if let Some(offers) = shop::read_mythic(api, keys, now) {
            extra.mythic = Some(Part { at: now, data: offers });
        }
    }
}
