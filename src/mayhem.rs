//! ARAM: Mayhem builds from OP.GG's public Mayhem pages (`op.gg/lol/modes/aram-mayhem/<champion>/items` and
//! `/augments`), the same pages a browser reads. Mayhem has no runes: its champion pages list items and augments
//! instead. The pages are server-rendered with the numbers inside Next.js's streamed data (`self.__next_f.push`);
//! this module only reads that text, it fetches nothing (the caller does, one champion at a time, cached on disk).

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One item row of OP.GG's Mayhem page: the ids (a build, a pair of starter items or one item) and its numbers.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ItemRow {
    pub ids: Vec<i64>,
    pub games: u64,
    /// 0..1.
    pub win_rate: f64,
    /// 0..1.
    pub pick_rate: f64,
}

/// A champion's Mayhem items as OP.GG lists them.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Items {
    pub core: Vec<ItemRow>,
    pub boots: Vec<ItemRow>,
    pub starter: Vec<ItemRow>,
    /// Single items, most finished first.
    pub items: Vec<ItemRow>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Augment {
    pub id: i64,
    pub name: String,
    /// `silver`, `gold` or `prismatic`.
    pub rarity: String,
    /// OP.GG's tier for this champion: 0 = OP, then 1 (best) to 5.
    pub tier: i64,
    /// OP.GG's performance score for the champion, 0..100.
    pub performance: f64,
    /// How often the champion takes it, 0..1.
    pub pick_rate: f64,
    /// Picture path for the `lacache` address (`x-aug/<file>`).
    pub icon: String,
    /// What it does, plain text.
    pub description: String,
}

/// The text of every `self.__next_f.push([1,"..."])` chunk, joined (the page's streamed data).
pub fn flight(html: &str) -> String {
    let mut out = String::new();
    let mut rest = html;
    let start = "self.__next_f.push([1,\"";
    while let Some(index) = rest.find(start) {
        let body = &rest[index + start.len()..];
        // The string ends at the first quote not escaped by a backslash.
        let bytes = body.as_bytes();
        let mut end = None;
        let mut position = 0;
        while position < bytes.len() {
            match bytes[position] {
                b'\\' => position += 2,
                b'"' => {
                    end = Some(position);
                    break;
                }
                _ => position += 1,
            }
        }
        let Some(end) = end else { break };
        if let Ok(text) = serde_json::from_str::<String>(&format!("\"{}\"", &body[..end])) {
            out.push_str(&text);
        }
        rest = &body[end..];
    }
    out
}

/// Every `"data":[ ... ]` array of the streamed text that parses as JSON, in the order they appear.
fn data_arrays(flight: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(found) = flight[from..].find("\"data\":[") {
        let start = from + found + "\"data\":".len();
        let bytes = flight.as_bytes();
        let (mut depth, mut in_string, mut escaped) = (0_i32, false, false);
        let mut end = None;
        for (offset, &byte) in bytes[start..].iter().enumerate() {
            if in_string {
                if escaped {
                    escaped = false;
                } else if byte == b'\\' {
                    escaped = true;
                } else if byte == b'"' {
                    in_string = false;
                }
                continue;
            }
            match byte {
                b'"' => in_string = true,
                b'[' => depth += 1,
                b']' => {
                    depth -= 1;
                    if depth == 0 {
                        end = Some(start + offset + 1);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(end) = end else { break };
        if let Ok(value) = serde_json::from_str::<Value>(&flight[start..end]) {
            out.push(value);
        }
        from = end;
    }
    out
}

fn row(entry: &Value) -> Option<ItemRow> {
    let ids: Vec<i64> = entry["ids"].as_array()?.iter().filter_map(Value::as_i64).collect();
    let games = entry["play"].as_u64()?;
    (!ids.is_empty() && games > 0).then(|| ItemRow {
        ids,
        games,
        win_rate: entry["win_rate"].as_f64().unwrap_or(0.0) / 100.0,
        pick_rate: entry["pick_rate"].as_f64().unwrap_or(0.0) / 100.0,
    })
}

/// The champion's Mayhem items from the `/items` page. `None` when the page carries no item data.
pub fn parse_items(html: &str) -> Option<Items> {
    let flight = flight(html);
    let mut items = Items::default();
    // The single-item tables come as boots first, then the finished items.
    let mut single_tables = 0;
    for table in data_arrays(&flight) {
        let Some(list) = table.as_array() else { continue };
        let Some(first) = list.first() else { continue };
        let rows: Vec<ItemRow> = list.iter().filter_map(row).collect();
        if first.get("metaBuildItems").is_some() {
            items.core = rows;
        } else if first.get("metaStarterItems").is_some() {
            items.starter = rows;
        } else if first.get("metaItem").is_some() {
            if single_tables == 0 {
                items.boots = rows;
            } else if single_tables == 1 {
                items.items = rows;
            }
            single_tables += 1;
        }
    }
    (!items.core.is_empty() || !items.items.is_empty()).then_some(items)
}

/// Removes OP.GG's markup tags from an augment's description (a line break becomes a space).
fn plain(text: &str) -> String {
    let mut out = String::new();
    let mut tag = String::new();
    let mut in_tag = false;
    for letter in text.chars() {
        match letter {
            '<' => {
                in_tag = true;
                tag.clear();
            }
            '>' if in_tag => {
                in_tag = false;
                if tag.starts_with("br") {
                    out.push(' ');
                }
            }
            _ if in_tag => tag.push(letter),
            _ => out.push(letter),
        }
    }
    let joined = out.split_whitespace().filter(|word| *word != "?").collect::<Vec<_>>().join(" ");
    // A tag around a number leaves a gap before the full stop.
    joined.replace(" .", ".").replace(" ,", ",")
}

fn rarity(code: i64) -> &'static str {
    match code {
        1 => "silver",
        4 => "gold",
        8 => "prismatic",
        _ => "",
    }
}

/// Every augment OP.GG ranks for the champion on its `/augments` page, best first. Entries the page gives no name
/// for are left out.
pub fn parse_augments(html: &str) -> Vec<Augment> {
    let flight = flight(html);
    let mut list: Vec<Augment> = data_arrays(&flight)
        .into_iter()
        .filter_map(|table| {
            let rows = table.as_array()?;
            rows.iter().any(|entry| entry.get("performance").is_some() && entry.get("smallIcon").is_some()).then(|| rows.clone())
        })
        .next()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let icon = entry["smallIcon"].as_str()?.rsplit('/').next()?.to_owned();
            let rarity = rarity(entry["rarity"].as_i64()?);
            Some(Augment {
                id: entry["id"].as_i64()?,
                name: entry["name"].as_str()?.to_owned(),
                rarity: if rarity.is_empty() { return None } else { rarity.to_owned() },
                tier: entry["tier"].as_i64().unwrap_or(5),
                performance: entry["performance"].as_f64().unwrap_or(0.0),
                pick_rate: entry["popular"].as_f64().unwrap_or(0.0) / 100.0,
                icon: format!("x-aug/{icon}"),
                description: plain(entry["desc"].as_str().filter(|text| !text.is_empty()).or_else(|| entry["tooltip"].as_str()).unwrap_or_default()),
            })
        })
        .collect();
    list.sort_by(|left, right| left.tier.cmp(&right.tier).then(right.performance.total_cmp(&left.performance)));
    list
}

/// A champion on OP.GG's Mayhem tier list: its address key and tier.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ListEntry {
    pub id: i64,
    /// OP.GG's name for the champion in its addresses (`ahri`, `wukong`).
    pub key: String,
    /// 0 = OP, then 1 (best) to 5.
    pub tier: i64,
    pub rank: i64,
}

/// The tier list on `op.gg/lol/modes/aram-mayhem`: every champion, its address key, tier and rank.
pub fn parse_list(html: &str) -> Vec<ListEntry> {
    let flight = flight(html);
    let Some(found) = flight.find("\"champions\":[{\"key\"") else { return Vec::new() };
    let start = found + "\"champions\":".len();
    let bytes = flight.as_bytes();
    let (mut depth, mut in_string, mut escaped) = (0_i32, false, false);
    let mut end = None;
    for (offset, &byte) in bytes[start..].iter().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'[' => depth += 1,
            b']' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(start + offset + 1);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(end) = end else { return Vec::new() };
    let Ok(Value::Array(list)) = serde_json::from_str::<Value>(&flight[start..end]) else { return Vec::new() };
    list.iter()
        .filter_map(|entry| {
            Some(ListEntry {
                id: entry["champion_id"].as_i64().or_else(|| entry["id"].as_i64())?,
                key: entry["key"].as_str().filter(|key| !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric()))?.to_ascii_lowercase(),
                tier: entry["tier"].as_i64().unwrap_or(5),
                rank: entry["rank"].as_i64().unwrap_or(999),
            })
        })
        .collect()
}
