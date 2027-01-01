//! Skins the user wants, where each can be had right now, and what is worth a
//! notification. Works on what was last read from the client; it never asks the
//! store for anything by itself and never buys.

use crate::collection::Extra;
use crate::models::{Account, AccountKey};
use crate::profiles::{self, read_json, write_json};
use crate::shop::{Availability, MythicOffer, SharedShop, SKIN};
use crate::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;

/// A sign-in reminder comes after this long without a read, and at most this
/// often per account.
pub const REMIND_AFTER_MS: u64 = 14 * 86_400_000;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Wish {
    pub skin_id: i64,
    /// Account keys (`region:account_id`) the skin is wanted on; empty = all.
    pub accounts: Vec<String>,
    pub added_at: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Wishlist {
    pub items: Vec<Wish>,
    /// Offers already announced → when they end.
    pub alerted: BTreeMap<String, u64>,
    /// Account key → when a sign-in reminder was last shown.
    pub reminded: BTreeMap<String, u64>,
}

impl Wishlist {
    /// Add a skin or change the accounts it is wanted on.
    pub fn set(&mut self, skin_id: i64, accounts: Vec<String>, now: u64) {
        match self.items.iter_mut().find(|wish| wish.skin_id == skin_id) {
            Some(wish) => wish.accounts = accounts,
            None => self.items.push(Wish { skin_id, accounts, added_at: now }),
        }
    }

    pub fn remove(&mut self, skin_id: i64) {
        self.items.retain(|wish| wish.skin_id != skin_id);
    }
}

static WRITE: Mutex<()> = Mutex::new(());

fn path() -> std::io::Result<PathBuf> {
    Ok(app_data_dir()?.join("wishlist.json"))
}

pub fn load() -> Wishlist {
    path().map(|path| read_json(&path)).unwrap_or_default()
}

/// Change the wishlist file (one writer at a time).
pub fn update<T>(change: impl FnOnce(&mut Wishlist) -> T) -> std::io::Result<T> {
    let _lock = WRITE.lock().unwrap_or_else(|error| error.into_inner());
    let path = path()?;
    let mut wishlist: Wishlist = read_json(&path);
    let result = change(&mut wishlist);
    write_json(&path, &wishlist)?;
    Ok(result)
}

pub fn account_key(key: &AccountKey) -> String {
    format!("{}:{}", key.region, key.account_id)
}

/// One account as the wishlist sees it.
#[derive(Clone, Debug, Default)]
pub struct Holder {
    pub key: String,
    /// The account's name in the app.
    pub name: String,
    /// Owned skin ids.
    pub owned: HashSet<i64>,
    /// When the profile was last read; 0 = never.
    pub synced_at: u64,
    pub extra: Extra,
}

/// Every saved account with what is known about it.
pub fn holders(accounts: &[Account]) -> Vec<Holder> {
    accounts
        .iter()
        .map(|account| {
            let key = account.key();
            let profile = profiles::load(&key);
            Holder {
                key: account_key(&key),
                name: if account.name.is_empty() { account.account_id.clone() } else { account.name.clone() },
                owned: profile
                    .iter()
                    .flat_map(|profile| &profile.champions)
                    .flat_map(|champion| &champion.skins)
                    .map(|skin| skin.id)
                    .collect(),
                synced_at: profile.as_ref().map_or(0, |profile| profile.synced_at),
                extra: crate::collection::load(&key).unwrap_or_default(),
            }
        })
        .collect()
}

/// Somewhere a wished skin can be had now.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Chance {
    /// `sale`, `mythic` or `yourShop`.
    pub place: &'static str,
    /// The account it is offered to; None = every account.
    pub account: Option<String>,
    /// RP, or Mythic Essence in the Mythic Shop.
    pub price: i64,
    /// RP without the discount; 0 in the Mythic Shop.
    pub normal: i64,
    pub ends: u64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WishState {
    pub skin_id: i64,
    pub chances: Vec<Chance>,
    pub owners: Vec<String>,
    pub lacking: Vec<String>,
    /// Lacking accounts never read.
    pub unread: Vec<String>,
    /// Lacking accounts whose Mythic Shop has changed since it was read.
    pub stale: Vec<String>,
    /// Whether the store sells it for RP; None until it was checked.
    pub availability: Option<Availability>,
}

/// The personal Mythic Shop row that can hold a skin is the two-week one; once
/// it has turned over, what was read says nothing about today.
pub fn mythic_stale(rows: &[MythicOffer], now: u64) -> bool {
    let turns = |wanted: &str| {
        rows.iter()
            .filter(|offer| offer.row == wanted && offer.ends > 0)
            .map(|offer| offer.ends)
            .min()
    };
    ["biweekly", "weekly", "daily"]
        .into_iter()
        .find_map(turns)
        .is_some_and(|ends| ends <= now)
}

pub fn state(wish: &Wish, holders: &[Holder], shop: &SharedShop, now: u64) -> WishState {
    let id = wish.skin_id;
    let wanted = holders
        .iter()
        .filter(|holder| wish.accounts.is_empty() || wish.accounts.contains(&holder.key));
    let mut state = WishState {
        skin_id: id,
        availability: shop.availability.get(&id).copied(),
        ..WishState::default()
    };
    if let Some(sale) = shop
        .sales
        .iter()
        .find(|sale| sale.kind == SKIN && sale.item_id == id && sale.ends > now)
    {
        state.chances.push(Chance { place: "sale", account: None, price: sale.price, normal: sale.normal, ends: sale.ends });
    }
    let featured = shop
        .featured
        .iter()
        .find(|offer| offer.kind == SKIN && offer.item_id == id && offer.ends > now);
    if let Some(offer) = featured {
        state.chances.push(Chance { place: "mythic", account: None, price: offer.price, normal: 0, ends: offer.ends });
    }
    for holder in wanted {
        if holder.owned.contains(&id) {
            state.owners.push(holder.key.clone());
            continue;
        }
        state.lacking.push(holder.key.clone());
        match &holder.extra.mythic {
            None => state.unread.push(holder.key.clone()),
            Some(part) => {
                let offered = part.data.iter().find(|offer| {
                    offer.kind == SKIN && offer.item_id == id && offer.ends > now && offer.row != "featured"
                });
                if let Some(offer) = offered {
                    state.chances.push(Chance {
                        place: "mythic",
                        account: Some(holder.key.clone()),
                        price: offer.price,
                        normal: 0,
                        ends: offer.ends,
                    });
                } else if mythic_stale(&part.data, now) {
                    state.stale.push(holder.key.clone());
                }
            }
        }
        let yours = holder.extra.your_shop.as_ref().and_then(|part| {
            part.data.iter().find(|offer| offer.skin_id == id && offer.ends > now && !offer.owned)
        });
        if let Some(offer) = yours {
            state.chances.push(Chance {
                place: "yourShop",
                account: Some(holder.key.clone()),
                price: offer.price,
                normal: offer.original,
                ends: offer.ends,
            });
        }
    }
    state
}

pub fn states(wishlist: &Wishlist, holders: &[Holder], shop: &SharedShop, now: u64) -> Vec<WishState> {
    wishlist.items.iter().map(|wish| state(wish, holders, shop, now)).collect()
}

/// An offer not yet announced.
#[derive(Clone, Debug)]
pub struct Alert {
    pub key: String,
    pub skin_id: i64,
    pub chance: Chance,
}

/// Offers of wished skins that some wanted account lacks, each announced once
/// for as long as it runs.
pub fn new_alerts(wishlist: &Wishlist, states: &[WishState]) -> Vec<Alert> {
    let mut alerts = Vec::new();
    for state in states.iter().filter(|state| !state.lacking.is_empty()) {
        for chance in &state.chances {
            let key = format!(
                "{}:{}:{}:{}",
                chance.place,
                chance.account.as_deref().unwrap_or("*"),
                state.skin_id,
                chance.ends
            );
            if !wishlist.alerted.contains_key(&key) {
                alerts.push(Alert { key, skin_id: state.skin_id, chance: chance.clone() });
            }
        }
    }
    alerts
}

/// Remember announced offers and forget the ended ones.
pub fn record(wishlist: &mut Wishlist, alerts: &[Alert], now: u64) {
    for alert in alerts {
        wishlist.alerted.insert(alert.key.clone(), alert.chance.ends);
    }
    wishlist.alerted.retain(|_, ends| *ends > now);
}

/// The account most overdue for a sign-in: it lacks a wished skin, has not been
/// read for 14 days and was not reminded about in the last 14.
pub fn reminder_due(wishlist: &Wishlist, holders: &[Holder], now: u64) -> Option<String> {
    holders
        .iter()
        .filter(|holder| {
            wishlist.items.iter().any(|wish| {
                (wish.accounts.is_empty() || wish.accounts.contains(&holder.key))
                    && !holder.owned.contains(&wish.skin_id)
            })
        })
        .filter_map(|holder| {
            // Never read at all: nothing to go by, the page says so instead.
            let read = holder.extra.mythic.as_ref().map_or(holder.synced_at, |part| part.at);
            let reminded = wishlist.reminded.get(&holder.key).copied().unwrap_or(0);
            (read > 0
                && now.saturating_sub(read) >= REMIND_AFTER_MS
                && now.saturating_sub(reminded) >= REMIND_AFTER_MS)
                .then(|| (read, holder.key.clone()))
        })
        .min()
        .map(|(_, key)| key)
}
