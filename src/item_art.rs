//! The picture (and proper name) of what is not a skin: emotes, summoner icons,
//! ward skins, Little Legends and the like in the Mythic Shop and in loot. They
//! come from the client's own catalogues (GET requests only), and what was found
//! is kept on this PC, so it still shows when no client is running.

use crate::collection::Loot;
use crate::image_cache;
use crate::profiles::{game_data_path, read_json, write_json};
use crate::riot_client::LeagueApi;
use crate::shop::{int, text, MythicOffer, SKIN};
use crate::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ItemArt {
    pub name: String,
    /// Picture path for the image cache.
    pub picture: String,
}

/// `<inventory type>:<item id>` → what the client calls it and shows for it.
pub type Book = BTreeMap<String, ItemArt>;

pub fn key(kind: &str, item_id: i64) -> String {
    format!("{kind}:{item_id}")
}

/// Where the client lists one kind of item: file, and the fields of the id, the
/// name and the picture.
struct Catalogue {
    file: &'static str,
    id: &'static str,
    name: &'static str,
    picture: &'static str,
}

fn catalogue(kind: &str) -> Option<Catalogue> {
    let of = |file, id, name, picture| Some(Catalogue { file, id, name, picture });
    match kind {
        "EMOTE" => of("summoner-emotes.json", "id", "name", "inventoryIcon"),
        "SUMMONER_ICON" => of("summoner-icons.json", "id", "title", "imagePath"),
        "WARD_SKIN" => of("ward-skins.json", "id", "name", "wardImagePath"),
        "COMPANION" => of("companions.json", "itemId", "name", "loadoutsIcon"),
        "TFT_MAP_SKIN" => of("tftmapskins.json", "itemId", "name", "loadoutsIcon"),
        "TFT_DAMAGE_SKIN" => of("tftdamageskins.json", "itemId", "name", "loadoutsIcon"),
        "NEXUS_FINISHER" => of("nexusfinishers.json", "itemId", "translatedName", "iconPath"),
        "HEXTECH_CRAFTING" => of("loot.json", "mappedStoreId", "name", "image"),
        "CHAMPION" => of("champion-summary.json", "id", "name", "squarePortraitPath"),
        _ => None,
    }
}

/// The wanted entries of one catalogue.
pub fn parse_catalogue(kind: &str, value: &Value, wanted: &BTreeSet<i64>) -> Book {
    let Some(fields) = catalogue(kind) else {
        return Book::new();
    };
    // `loot.json` keeps its items one level down.
    let rows = value.get("LootItems").unwrap_or(value);
    rows.as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let id = int(&row[fields.id]);
            if !wanted.contains(&id) {
                return None;
            }
            let art = ItemArt {
                name: text(&row[fields.name]),
                picture: game_data_path(&text(&row[fields.picture])),
            };
            (image_cache::valid_path(&art.picture) || !art.name.is_empty()).then(|| (key(kind, id), art))
        })
        .collect()
}

static BOOK: Mutex<()> = Mutex::new(());

fn book_path() -> Option<PathBuf> {
    Some(app_data_dir().ok()?.join("cache").join("gamedata").join("item-art.json"))
}

/// What is known about the wanted items. With a client, unknown ones are looked
/// up in its catalogues (each read once; its own files, so no internet).
pub fn find(api: Option<&LeagueApi>, wanted: &[(String, i64)]) -> Book {
    let _lock = BOOK.lock().unwrap_or_else(|error| error.into_inner());
    let path = book_path();
    let mut book: Book = path.as_ref().map(|path| read_json(path)).unwrap_or_default();
    let Some(api) = api else {
        return book;
    };
    let mut missing: BTreeMap<&str, BTreeSet<i64>> = BTreeMap::new();
    for (kind, id) in wanted {
        if *id > 0 && !book.contains_key(&key(kind, *id)) {
            missing.entry(kind.as_str()).or_default().insert(*id);
        }
    }
    let mut changed = false;
    for (kind, ids) in missing {
        let Some(fields) = catalogue(kind) else { continue };
        let Some(value) = api.get_json(&format!("/lol-game-data/assets/v1/{}", fields.file)) else {
            continue;
        };
        let found = parse_catalogue(kind, &value, &ids);
        changed |= !found.is_empty();
        book.extend(found);
    }
    if let Some(path) = path.filter(|_| changed) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = write_json(&path, &book);
    }
    book
}

/// The store sometimes names an item by its internal name (`dj_sona_..._icon`).
fn internal(name: &str) -> bool {
    name.is_empty() || (name.contains('_') && !name.contains(' '))
}

fn offer_needs(offer: &MythicOffer) -> bool {
    offer.kind != SKIN && offer.item_id > 0 && (offer.picture.is_empty() || internal(&offer.name))
}

/// The loot types that are also a store inventory type.
fn store_kind(client_type: &str) -> Option<&'static str> {
    match client_type.trim_end_matches("_RENTAL").trim_end_matches("_PERMANENT") {
        "EMOTE" => Some("EMOTE"),
        "SUMMONERICON" => Some("SUMMONER_ICON"),
        "WARDSKIN" => Some("WARD_SKIN"),
        "COMPANION" => Some("COMPANION"),
        "CHAMPION" => Some("CHAMPION"),
        _ => None,
    }
}

/// Skins and champions have their picture from the skin list and champion icons.
fn loot_needs(item: &Loot) -> bool {
    item.picture.is_empty() && !matches!(item.kind.as_str(), "skinShard" | "skin")
}

/// Whether anything here still lacks a picture or a proper name.
pub fn needed(offers: &[MythicOffer], loot: &[Loot]) -> bool {
    offers.iter().any(offer_needs) || loot.iter().any(loot_needs)
}

/// Give every offer and loot entry the picture the client has for it.
pub fn fill(api: Option<&LeagueApi>, offers: &mut [MythicOffer], loot: &mut [Loot]) {
    if !needed(offers, loot) {
        return;
    }
    let wanted: Vec<(String, i64)> = offers
        .iter()
        .filter(|offer| offer_needs(offer))
        .map(|offer| (offer.kind.clone(), offer.item_id))
        .chain(
            loot.iter()
                .filter(|item| loot_needs(item))
                .filter_map(|item| Some((store_kind(&item.client_type)?.to_owned(), item.item_id))),
        )
        .collect();
    let book = find(api, &wanted);
    apply(&book, offers, loot);
}

/// [`fill`] with the look-up done.
pub fn apply(book: &Book, offers: &mut [MythicOffer], loot: &mut [Loot]) {
    for offer in offers.iter_mut().filter(|offer| offer_needs(offer)) {
        let Some(art) = book.get(&key(&offer.kind, offer.item_id)) else { continue };
        if !art.picture.is_empty() {
            offer.picture.clone_from(&art.picture);
        }
        if internal(&offer.name) && !art.name.is_empty() {
            offer.name.clone_from(&art.name);
        }
    }
    for item in loot.iter_mut().filter(|item| loot_needs(item)) {
        let art = store_kind(&item.client_type).and_then(|kind| book.get(&key(kind, item.item_id)));
        if let Some(art) = art.filter(|art| !art.picture.is_empty()) {
            item.picture.clone_from(&art.picture);
            continue;
        }
        // Keys, fragments, tokens and logos: the client names the picture after the loot id.
        if ["MATERIAL_", "TOURNAMENTLOGO_", "CHEST_"].iter().any(|prefix| item.id.starts_with(prefix)) {
            let path = format!("x-loot/assets/loot_item_icons/{}.png", item.id.to_lowercase());
            if image_cache::valid_path(&path) {
                item.picture = path;
            }
        }
    }
}
