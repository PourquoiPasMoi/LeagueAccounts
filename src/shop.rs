//! The League store as the signed-in client sees it: this week's sales, the
//! Mythic Shop, Your Shop, and the client's own list of every skin.
//!
//! Everything here is read with GET requests. Nothing in this module, or in the
//! ones built on it, can buy, craft, open or claim anything.

use crate::profiles::{game_data_path, read_json, write_json};
use crate::riot_client::LeagueApi;
use crate::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Mutex;

pub const SKIN: &str = "CHAMPION_SKIN";
pub const CHAMPION: &str = "CHAMPION";
const MYTHIC_ESSENCE: &str = "lol_mythic_essence";
const DAY_MS: u64 = 86_400_000;
/// A sale row without a normal price is only worth asking about when it is
/// short: the store also lists thousands of long-running rows at full price.
const SHORT_SALE_MS: u64 = 21 * DAY_MS;
/// The skin list is read again after this long (the client patches every two weeks).
const INDEX_AGE_MS: u64 = 3 * DAY_MS;
/// Raised when the kept list gains a field, so an older copy is read again.
const INDEX_VERSION: u32 = 2;
const ID_CHUNK: usize = 60;

pub(crate) fn int(value: &Value) -> i64 {
    value
        .as_i64()
        .or_else(|| value.as_f64().map(|number| number as i64))
        .unwrap_or(0)
}

pub(crate) fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().trim().to_owned()
}

/// `2026-12-28T18:00:00.000+00:00` → Unix ms; 0 when there is no date.
pub fn time_ms(value: &Value) -> u64 {
    use time::format_description::well_known::Rfc3339;
    value
        .as_str()
        .and_then(|text| time::OffsetDateTime::parse(text, &Rfc3339).ok())
        .and_then(|at| u64::try_from(at.unix_timestamp_nanos() / 1_000_000).ok())
        .unwrap_or(0)
}

fn rp(prices: &Value) -> Option<i64> {
    prices
        .as_array()?
        .iter()
        .find(|price| price["currency"].as_str() == Some("RP"))
        .map(|price| int(&price["cost"]))
}

// ---------------------------------------------------------------- the skin list

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Skin {
    pub id: i64,
    pub name: String,
    /// `epic`, `legendary`, `mythic`, …; empty for the common ones.
    pub rarity: String,
    /// Picture path for the image cache: the skin's tile, or the chroma's preview.
    pub tile: String,
    /// For a chroma, its skin's tile: shown if the preview cannot be.
    pub base_tile: String,
    /// The skin a chroma belongs to; 0 for a skin.
    pub chroma_of: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SkinIndex {
    pub version: u32,
    pub read_at: u64,
    pub skins: Vec<Skin>,
}

/// The client's `skins.json` (every skin with its chromas), trimmed.
pub fn parse_skins(value: &Value) -> Vec<Skin> {
    let Some(entries) = value.as_object() else {
        return Vec::new();
    };
    let mut skins = Vec::new();
    for entry in entries.values() {
        let id = int(&entry["id"]);
        if id <= 0 || entry["isBase"].as_bool() == Some(true) {
            continue;
        }
        let rarity = text(&entry["rarity"]);
        let rarity = rarity.strip_prefix('k').unwrap_or(&rarity).to_lowercase();
        let skin = Skin {
            id,
            name: text(&entry["name"]),
            rarity: if rarity == "norarity" { String::new() } else { rarity },
            tile: game_data_path(&text(&entry["tilePath"])),
            base_tile: String::new(),
            chroma_of: 0,
        };
        for chroma in entry["chromas"].as_array().into_iter().flatten() {
            let chroma_id = int(&chroma["id"]);
            if chroma_id > 0 {
                let preview = game_data_path(&text(&chroma["chromaPath"]));
                skins.push(Skin {
                    id: chroma_id,
                    name: text(&chroma["name"]),
                    tile: if preview.is_empty() { skin.tile.clone() } else { preview },
                    base_tile: skin.tile.clone(),
                    chroma_of: id,
                    ..skin.clone()
                });
            }
        }
        skins.push(skin);
    }
    skins.sort_by_key(|skin| skin.id);
    skins
}

fn index_path() -> Option<PathBuf> {
    Some(app_data_dir().ok()?.join("cache").join("gamedata").join("skin-index.json"))
}

static INDEX: Mutex<Option<std::sync::Arc<SkinIndex>>> = Mutex::new(None);

/// The skin list kept on this PC (empty until a client has been read once).
pub fn skin_index() -> std::sync::Arc<SkinIndex> {
    let mut cached = INDEX.lock().unwrap_or_else(|error| error.into_inner());
    cached
        .get_or_insert_with(|| {
            std::sync::Arc::new(index_path().map(|path| read_json(&path)).unwrap_or_default())
        })
        .clone()
}

/// Read the skin list from the client when ours is missing or old. The client
/// serves it from its own files, so this costs no internet.
pub fn refresh_skin_index(api: &LeagueApi, now: u64) {
    let current = skin_index();
    let fresh = current.version == INDEX_VERSION && now.saturating_sub(current.read_at) < INDEX_AGE_MS;
    if !current.skins.is_empty() && fresh {
        return;
    }
    let Some(value) = api.get_json("/lol-game-data/assets/v1/skins.json") else {
        return;
    };
    let index = SkinIndex {
        version: INDEX_VERSION,
        read_at: now,
        skins: parse_skins(&value),
    };
    if index.skins.is_empty() {
        return;
    }
    if let Some(path) = index_path() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = write_json(&path, &index);
    }
    *INDEX.lock().unwrap_or_else(|error| error.into_inner()) = Some(std::sync::Arc::new(index));
}

// ---------------------------------------------------------------- sales

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Sale {
    pub item_id: i64,
    /// `CHAMPION_SKIN` or `CHAMPION`.
    pub kind: String,
    pub price: i64,
    /// The price without the sale.
    pub normal: i64,
    pub starts: u64,
    pub ends: u64,
}

/// Rows of `/lol-store/v1/catalog/sales` running now. A sale is real only when
/// its price is below the normal one (the `discount` field is always 0). Rows
/// that carry no normal price come back second, to be priced by the catalog.
pub fn parse_sales(value: &Value, now: u64) -> (Vec<Sale>, Vec<Sale>) {
    let (mut real, mut unpriced) = (Vec::new(), Vec::new());
    for row in value.as_array().into_iter().flatten() {
        let item = if row["item"].is_object() { &row["item"] } else { row };
        let kind = text(&item["inventoryType"]);
        if kind != SKIN && kind != CHAMPION {
            continue;
        }
        let Some(price) = rp(&row["sale"]["prices"]) else {
            continue;
        };
        let sale = Sale {
            item_id: int(&item["itemId"]),
            kind,
            price,
            normal: rp(&row["prices"]).unwrap_or(0),
            starts: time_ms(&row["sale"]["startDate"]),
            ends: time_ms(&row["sale"]["endDate"]),
        };
        if sale.item_id <= 0 || price <= 0 || sale.starts > now || sale.ends <= now {
            continue;
        }
        if sale.normal > 0 {
            if price < sale.normal {
                real.push(sale);
            }
        } else if sale.ends.saturating_sub(sale.starts) <= SHORT_SALE_MS {
            unpriced.push(sale);
        }
    }
    (real, unpriced)
}

/// Give unpriced rows their normal price and keep the real discounts.
pub fn price_sales(rows: Vec<Sale>, normal: &HashMap<i64, i64>) -> Vec<Sale> {
    rows.into_iter()
        .filter_map(|mut sale| {
            sale.normal = *normal.get(&sale.item_id)?;
            (sale.price < sale.normal).then_some(sale)
        })
        .collect()
}

/// Whether the store sells something for RP today.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Availability {
    pub sold: bool,
    pub rp: i64,
    pub checked_at: u64,
}

/// A targeted catalog answer: for every asked id, whether it is sold for RP
/// (listed, active, RP cost above 0). An id left out of the answer is not sold.
/// Dates in these entries can be the largest 64-bit number: never read as i64.
pub fn parse_availability(value: &Value, asked: &[i64], now: u64) -> HashMap<i64, Availability> {
    let Some(rows) = value.as_array() else {
        return HashMap::new();
    };
    let mut result: HashMap<i64, Availability> = asked
        .iter()
        .map(|id| (*id, Availability { sold: false, rp: 0, checked_at: now }))
        .collect();
    for row in rows {
        let price = rp(&row["prices"]).unwrap_or(0);
        if let Some(entry) = result.get_mut(&int(&row["itemId"])) {
            entry.rp = price;
            entry.sold = row["active"].as_bool() == Some(true) && price > 0;
        }
    }
    result
}

fn catalog(api: &LeagueApi, kind: &str, ids: &[i64], now: u64) -> HashMap<i64, Availability> {
    let mut result = HashMap::new();
    for chunk in ids.chunks(ID_CHUNK) {
        let list = serde_json::to_string(chunk).unwrap_or_default();
        let path = format!(
            "/lol-store/v1/catalog/{kind}?itemIds={}",
            urlencoding::encode(&list)
        );
        if let Some(value) = api.get_json(&path) {
            result.extend(parse_availability(&value, chunk, now));
        }
    }
    result
}

// ---------------------------------------------------------------- Mythic Shop

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MythicOffer {
    /// The store's own id of the item, mapped to `item_id` by the client.
    pub uuid: String,
    pub name: String,
    /// Mythic Essence.
    pub price: i64,
    /// `featured`, `biweekly`, `weekly`, `daily` or `other`.
    pub row: String,
    pub ends: u64,
    /// When the row changes; 0 for rows without a fixed rotation.
    pub next: u64,
    pub owned: bool,
    pub item_id: i64,
    /// `CHAMPION_SKIN`, `EMOTE`, `SUMMONER_ICON`, …; empty until mapped.
    pub kind: String,
    /// A second item sold together with the one before it.
    pub extra: bool,
    /// Picture path for the image cache; empty for skins (the skin list has them).
    pub picture: String,
}

/// `/lol-shoppefront/v1/stores`: every offer of the stores that make up the
/// Mythic Shop. Store names are not used, only the shop id and row.
pub fn parse_mythic(value: &Value, now: u64) -> Vec<MythicOffer> {
    let stores = value["data"].as_array().or_else(|| value.as_array());
    let mut offers: Vec<MythicOffer> = Vec::new();
    for store in stores.into_iter().flatten() {
        let front = &store["displayMetadata"]["shoppefront"];
        if front["id"].as_str() != Some("MYTHIC_SHOP") {
            continue;
        }
        let row = match front["categories"][0].as_str().unwrap_or_default() {
            "FEATURED" => "featured",
            "BIWEEKLY" => "biweekly",
            "WEEKLY" => "weekly",
            "DAILY" => "daily",
            _ => "other",
        };
        let next = time_ms(&store["rotatingStoreMetadata"]["nextRotationStartTime"]);
        for entry in store["catalogEntries"].as_array().into_iter().flatten() {
            let ends = match time_ms(&entry["endTime"]) {
                0 => time_ms(&store["endTime"]),
                at => at,
            };
            if ends != 0 && ends <= now {
                continue;
            }
            let units: Vec<&Value> = entry["purchaseUnits"].as_array().into_iter().flatten().collect();
            let Some(price) = units.iter().find_map(|unit| {
                unit["paymentOptions"]
                    .as_array()?
                    .iter()
                    .flat_map(|option| option["payments"].as_array().into_iter().flatten())
                    .find(|payment| payment["name"].as_str() == Some(MYTHIC_ESSENCE))
                    .map(|payment| int(&payment["finalDelta"]))
            }) else {
                continue;
            };
            for (index, unit) in units.iter().enumerate() {
                let item = &unit["fulfillment"];
                let uuid = text(&item["itemId"]);
                if uuid.is_empty() || offers.iter().any(|offer| offer.uuid == uuid && offer.row == row) {
                    continue;
                }
                offers.push(MythicOffer {
                    uuid,
                    name: text(&item["name"]),
                    price,
                    row: row.to_owned(),
                    ends,
                    next,
                    owned: int(&item["ownedQuantity"]) > 0,
                    extra: index > 0,
                    ..MythicOffer::default()
                });
            }
        }
    }
    offers
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ItemKey {
    pub kind: String,
    pub item_id: i64,
}

/// `itemKeysFromInstanceIds`: store id → inventory type and item id.
pub fn parse_item_keys(value: &Value) -> HashMap<String, ItemKey> {
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(uuid, entry)| {
            let item_id = int(&entry["itemId"]);
            let kind = text(&entry["inventoryType"]);
            (item_id > 0 && !kind.is_empty()).then(|| (uuid.clone(), ItemKey { kind, item_id }))
        })
        .collect()
}

/// Put item ids on the offers, and drop second items of a bundle that are not skins.
pub fn apply_keys(offers: &mut Vec<MythicOffer>, keys: &BTreeMap<String, ItemKey>) {
    for offer in offers.iter_mut() {
        if let Some(key) = keys.get(&offer.uuid) {
            offer.item_id = key.item_id;
            offer.kind = key.kind.clone();
        }
    }
    offers.retain(|offer| !offer.extra || offer.kind == SKIN);
}

/// The Mythic Shop of the signed-in account, or None when the client cannot
/// tell yet. `keys` is the kept id map; only unknown ids are asked.
pub fn read_mythic(api: &LeagueApi, keys: &mut BTreeMap<String, ItemKey>, now: u64) -> Option<Vec<MythicOffer>> {
    if api.get_json("/lol-shoppefront/v1/ready")?.as_bool() != Some(true) {
        return None;
    }
    let mut offers = parse_mythic(&api.get_json("/lol-shoppefront/v1/stores")?, now);
    if offers.is_empty() {
        return None;
    }
    let unknown: Vec<&str> = offers
        .iter()
        .map(|offer| offer.uuid.as_str())
        .filter(|uuid| !keys.contains_key(*uuid))
        .collect();
    for chunk in unknown.chunks(ID_CHUNK) {
        let list = serde_json::to_string(chunk).unwrap_or_default();
        let path = format!(
            "/lol-store/v1/itemKeysFromInstanceIds?instanceIds={}",
            urlencoding::encode(&list)
        );
        if let Some(value) = api.get_json(&path) {
            keys.extend(parse_item_keys(&value));
        }
    }
    apply_keys(&mut offers, keys);
    crate::item_art::fill(Some(api), &mut offers, &mut []);
    Some(offers)
}

// ---------------------------------------------------------------- Your Shop

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YourOffer {
    pub skin_id: i64,
    pub name: String,
    pub original: i64,
    pub price: i64,
    pub ends: u64,
    pub owned: bool,
    /// Not turned over in the client yet: nothing about the skin is kept.
    pub hidden: bool,
}

/// Your Shop's state and offers. An empty list means no Your Shop is running;
/// None means the client gave no usable answer (keep what was known).
pub fn parse_your_shop(status: Option<&Value>, offers: Option<&Value>, now: u64) -> Option<Vec<YourOffer>> {
    let status = status?;
    let running = !text(&status["name"]).is_empty()
        && status["hubEnabled"].as_bool() != Some(false)
        && time_ms(&status["endTime"]) > now;
    if !running {
        return Some(Vec::new());
    }
    Some(
        offers?
            .as_array()?
            .iter()
            .filter(|offer| int(&offer["skinId"]) > 0)
            .map(|offer| {
                let ends = match time_ms(&offer["expirationDate"]) {
                    0 => time_ms(&status["endTime"]),
                    at => at,
                };
                // Anything but a clear "revealed" keeps the surprise.
                if offer["revealed"].as_bool() != Some(true) {
                    return YourOffer { ends, hidden: true, ..YourOffer::default() };
                }
                YourOffer {
                    skin_id: int(&offer["skinId"]),
                    name: text(&offer["skinName"]),
                    original: int(&offer["originalPrice"]),
                    price: int(&offer["discountPrice"]),
                    ends,
                    owned: offer["owned"].as_bool() == Some(true),
                    hidden: false,
                }
            })
            .collect(),
    )
}

// ---------------------------------------------------------------- shared file

/// What is the same for every account, kept once (the newest read wins).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SharedShop {
    pub sales_at: u64,
    pub sales: Vec<Sale>,
    pub featured_at: u64,
    pub featured: Vec<MythicOffer>,
    /// Store availability of the wished skins.
    pub availability: BTreeMap<i64, Availability>,
    pub keys: BTreeMap<String, ItemKey>,
}

static SHARED: Mutex<()> = Mutex::new(());

fn shared_path() -> std::io::Result<PathBuf> {
    Ok(app_data_dir()?.join("shop.json"))
}

pub fn shared() -> SharedShop {
    shared_path().map(|path| read_json(&path)).unwrap_or_default()
}

/// Change the shared file (one writer at a time).
pub fn update_shared(change: impl FnOnce(&mut SharedShop)) -> std::io::Result<()> {
    let _lock = SHARED.lock().unwrap_or_else(|error| error.into_inner());
    let path = shared_path()?;
    let mut shop: SharedShop = read_json(&path);
    change(&mut shop);
    write_json(&path, &shop)
}

/// The sales running now, or None when the client did not answer.
pub fn read_sales(api: &LeagueApi, now: u64) -> Option<Vec<Sale>> {
    let value = api.get_json("/lol-store/v1/catalog/sales")?;
    value.as_array()?;
    let (mut sales, unpriced) = parse_sales(&value, now);
    for kind in [SKIN, CHAMPION] {
        let ids: Vec<i64> = unpriced
            .iter()
            .filter(|sale| sale.kind == kind)
            .map(|sale| sale.item_id)
            .collect();
        if ids.is_empty() {
            continue;
        }
        let normal = catalog(api, kind, &ids, now)
            .into_iter()
            .filter(|(_, entry)| entry.rp > 0)
            .map(|(id, entry)| (id, entry.rp))
            .collect();
        let rows = unpriced.iter().filter(|sale| sale.kind == kind).cloned().collect();
        sales.extend(price_sales(rows, &normal));
    }
    sales.sort_by_key(|sale| (sale.kind.clone(), sale.item_id));
    sales.dedup_by(|a, b| a.kind == b.kind && a.item_id == b.item_id);
    Some(sales)
}

/// Whether the wished skins are sold for RP (one small request per 60 skins).
pub fn check_availability(api: &LeagueApi, ids: &[i64], now: u64) {
    if ids.is_empty() {
        return;
    }
    let checked = catalog(api, SKIN, ids, now);
    if !checked.is_empty() {
        let _ = update_shared(|shop| shop.availability.extend(checked));
    }
}
