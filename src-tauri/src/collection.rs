//! Loot, mastery, challenges, shops and the skin wishlist for the pages, and the
//! one read of them after an account's profile snapshot. Only GET requests go
//! to the League client: nothing is bought, crafted or claimed.

use crate::notify::{self, Kind};
use crate::refresh::Shared;
use crate::views::{fail, fail_with, CommandResult};
use leagueaccounts::collection::{self, Extra, MasteryChampion};
use leagueaccounts::models::{Account, AccountKey};
use leagueaccounts::riot_client::{self, LeagueApi};
use leagueaccounts::shop::{self, MythicOffer, Sale, Skin};
use leagueaccounts::wishlist::{self, Alert, Wish, WishState};
use leagueaccounts::{champions, item_art, profiles};
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

/// The client's shop and loot parts can be late after a login.
const ATTEMPTS: u32 = 6;
const RETRY: Duration = Duration::from_secs(10);
/// More new offers than this are announced as one notification.
const SINGLE_ALERTS: usize = 3;
const SEARCH_LIMIT: usize = 40;

type AppState<'a> = State<'a, Arc<Shared>>;

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> CommandResult<T> + Send + 'static) -> CommandResult<T> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|_| fail("operation_failed"))?
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

fn accounts(app: &AppHandle) -> Vec<Account> {
    app.state::<Arc<Shared>>().manager.lock().map(|manager| manager.accounts.clone()).unwrap_or_default()
}

fn signed_in(api: &LeagueApi) -> Option<String> {
    Some(api.get_json("/lol-summoner/v1/current-summoner")?["puuid"].as_str()?.to_owned())
}

/// One read at a time: a second one waits, so their files never cross.
static READING: Mutex<()> = Mutex::new(());

/// Called once an account's profile snapshot is stored: read the rest while the
/// client is still signed in as that account, then say what is new for the
/// wishlist. Runs on its own thread.
pub fn after_snapshot(app: &AppHandle, api: LeagueApi, key: AccountKey) {
    let app = app.clone();
    thread::spawn(move || {
        let _one = READING.lock().unwrap_or_else(|error| error.into_inner());
        read(&app, &api, &key);
    });
}

fn read(app: &AppHandle, api: &LeagueApi, key: &AccountKey) {
    let Some(summoner) = signed_in(api) else { return };
    let since = now_ms();
    for attempt in 1..=ATTEMPTS {
        let mut extra = collection::load(key).unwrap_or_default();
        let mut keys = shop::shared().keys;
        collection::collect(api, &mut extra, &mut keys, since, now_ms());
        // Another account signed in meanwhile: what was read is not this one's.
        if signed_in(api).as_deref() != Some(summoner.as_str()) {
            return;
        }
        let _ = collection::save(key, &extra);
        let _ = shop::update_shared(|shared| {
            shared.keys.extend(keys);
            if let Some(mythic) = extra.mythic.as_ref().filter(|part| part.at >= since) {
                shared.featured = mythic.data.iter().filter(|offer| offer.row == "featured").cloned().collect();
                shared.featured_at = mythic.at;
            }
        });
        if !extra.incomplete(since) || attempt == ATTEMPTS {
            break;
        }
        let _ = app.emit("collection-update", ());
        thread::sleep(RETRY);
    }
    shop::refresh_skin_index(api, now_ms());
    if let Some(sales) = shop::read_sales(api, now_ms()) {
        let at = now_ms();
        let _ = shop::update_shared(|shared| {
            shared.sales = sales;
            shared.sales_at = at;
        });
    }
    let wished: Vec<i64> = wishlist::load().items.iter().map(|wish| wish.skin_id).collect();
    shop::check_availability(api, &wished, now_ms());
    announce(app);
    let _ = app.emit("collection-update", ());
}

fn skin_name(index: &shop::SkinIndex, id: i64) -> String {
    index.skins.iter().find(|skin| skin.id == id).map(|skin| skin.name.clone()).unwrap_or_else(|| format!("#{id}"))
}

fn kind_of(alert: &Alert, skin: String, account: Option<String>) -> Kind {
    let chance = &alert.chance;
    match chance.place {
        "sale" => Kind::WishSale { skin, price: chance.price, normal: chance.normal },
        "mythic" => Kind::WishMythic { skin, account, price: chance.price },
        _ => Kind::WishYourShop { skin, account: account.unwrap_or_default(), price: chance.price },
    }
}

/// Notify about wished skins that can be had now, each offer once.
fn announce(app: &AppHandle) {
    if !notify::wishlist_enabled() {
        return;
    }
    let accounts = accounts(app);
    if wishlist::load().items.is_empty() {
        return;
    }
    let holders = wishlist::holders(&accounts);
    let shared = shop::shared();
    let now = now_ms();
    let alerts = wishlist::update(|list| {
        let states = wishlist::states(list, &holders, &shared, now);
        let alerts = wishlist::new_alerts(list, &states);
        wishlist::record(list, &alerts, now);
        alerts
    })
    .unwrap_or_default();
    let skins: HashSet<i64> = alerts.iter().map(|alert| alert.skin_id).collect();
    if alerts.len() > SINGLE_ALERTS {
        notify::send(app, Kind::WishMany(skins.len()));
        return;
    }
    let index = shop::skin_index();
    for alert in &alerts {
        let account = alert
            .chance
            .account
            .as_ref()
            .and_then(|key| holders.iter().find(|holder| &holder.key == key))
            .map(|holder| holder.name.clone());
        notify::send(app, kind_of(alert, skin_name(&index, alert.skin_id), account));
    }
}

/// The hourly check's part: ask for a sign-in when an account's Mythic Shop has
/// not been read for two weeks. One account per check. Reads files only.
pub fn remind(app: &AppHandle, accounts: &[Account]) {
    if !notify::wishlist_enabled() || wishlist::load().items.is_empty() {
        return;
    }
    let holders = wishlist::holders(accounts);
    let now = now_ms();
    let due = wishlist::update(|list| {
        let due = wishlist::reminder_due(list, &holders, now)?;
        list.reminded.insert(due.clone(), now);
        Some(due)
    })
    .ok()
    .flatten();
    if let Some(holder) = due.and_then(|key| holders.iter().find(|holder| holder.key == key)) {
        notify::send(app, Kind::CheckShop(holder.name.clone()));
    }
}

// ---------------------------------------------------------------- the pages

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    /// `region:account_id`.
    id: String,
    account_id: String,
    region: String,
    name: String,
    /// When the profile was last read; 0 = never.
    synced_at: u64,
    /// Owned skin ids.
    owned: Vec<i64>,
    extra: Extra,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WishView {
    #[serde(flatten)]
    state: WishState,
    /// Empty = wanted on every account.
    accounts: Vec<String>,
    added_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionView {
    accounts: Vec<AccountView>,
    wishes: Vec<WishView>,
    sales_at: u64,
    sales: Vec<Sale>,
    featured_at: u64,
    featured: Vec<MythicOffer>,
    /// Name, picture and rarity of every skin mentioned above.
    skins: BTreeMap<i64, Skin>,
}

/// Champions still earning points first, then those waiting for marks.
fn ordered(champions: Vec<MasteryChampion>) -> Vec<MasteryChampion> {
    let (points, marks) = collection::closest_champions(&champions);
    points.into_iter().chain(marks).cloned().collect()
}

fn view(accounts: &[Account]) -> CollectionView {
    let now = now_ms();
    let shared = shop::shared();
    let list = wishlist::load();
    let holders = wishlist::holders(accounts);
    let mut mentioned: HashSet<i64> = list.items.iter().map(|wish| wish.skin_id).collect();
    let wishes = list
        .items
        .iter()
        .map(|wish| WishView {
            state: wishlist::state(wish, &holders, &shared, now),
            accounts: wish.accounts.clone(),
            added_at: wish.added_at,
        })
        .collect();
    let sales: Vec<Sale> = shared.sales.iter().filter(|sale| sale.ends > now).cloned().collect();
    let mut featured: Vec<MythicOffer> = shared.featured.iter().filter(|offer| offer.ends > now).cloned().collect();
    // Snapshots can lack a picture (read by an older version, or the catalogue did
    // not answer): a running client fills it, else what was found before.
    let lacking = item_art::needed(&featured, &[])
        || holders.iter().any(|holder| {
            item_art::needed(
                holder.extra.mythic.as_ref().map_or(&[][..], |part| &part.data[..]),
                holder.extra.loot.as_ref().map_or(&[][..], |part| &part.data[..]),
            )
        });
    let client = if lacking { riot_client::league_client() } else { None };
    item_art::fill(client.as_ref(), &mut featured, &mut []);
    mentioned.extend(sales.iter().filter(|sale| sale.kind == shop::SKIN).map(|sale| sale.item_id));
    mentioned.extend(featured.iter().map(|offer| offer.item_id));
    let views = accounts
        .iter()
        .zip(holders)
        .map(|(account, holder)| {
            let champions: HashSet<i64> = profiles::load(&account.key())
                .map(|profile| profile.champions.iter().map(|champion| champion.id).collect())
                .unwrap_or_default();
            let mut extra = holder.extra;
            // What the wallet part lacks, the profile may have.
            let balances = extra.wallet.as_ref().map(|part| part.data.clone()).unwrap_or_default();
            if let Some(loot) = extra.loot.as_mut() {
                item_art::fill(client.as_ref(), &mut [], &mut loot.data);
                collection::annotate(&mut loot.data, &balances, &champions, &holder.owned);
                mentioned.extend(loot.data.iter().filter(|item| matches!(item.kind.as_str(), "skinShard" | "skin")).map(|item| item.item_id));
            }
            if let Some(mythic) = extra.mythic.as_mut() {
                item_art::fill(client.as_ref(), &mut mythic.data, &mut []);
            }
            if let Some(mastery) = extra.mastery.as_mut() {
                mastery.data.champions = ordered(std::mem::take(&mut mastery.data.champions));
            }
            mentioned.extend(extra.mythic.iter().flat_map(|part| &part.data).map(|offer| offer.item_id));
            mentioned.extend(extra.your_shop.iter().flat_map(|part| &part.data).map(|offer| offer.skin_id));
            AccountView {
                id: holder.key,
                account_id: account.account_id.clone(),
                region: account.region.clone(),
                name: holder.name,
                synced_at: holder.synced_at,
                owned: holder.owned.iter().copied().collect(),
                extra,
            }
        })
        .collect();
    let index = shop::skin_index();
    let skins = index
        .skins
        .iter()
        .filter(|skin| mentioned.contains(&skin.id))
        .map(|skin| (skin.id, skin.clone()))
        .collect();
    CollectionView {
        accounts: views,
        wishes,
        sales_at: shared.sales_at,
        sales,
        featured_at: shared.featured_at,
        featured,
        skins,
    }
}

#[tauri::command]
pub async fn collection_view(state: AppState<'_>) -> CommandResult<CollectionView> {
    let accounts = state.manager.lock().map_err(|_| fail("operation_failed"))?.accounts.clone();
    blocking(move || Ok(view(&accounts))).await
}

#[tauri::command]
pub async fn wishlist_list() -> CommandResult<Vec<Wish>> {
    blocking(|| Ok(wishlist::load().items)).await
}

/// Ask a running client whether newly wished skins are sold for RP.
fn check_wished(app: AppHandle, id: i64) {
    thread::spawn(move || {
        if let Some(api) = riot_client::league_client() {
            shop::refresh_skin_index(&api, now_ms());
            shop::check_availability(&api, &[id], now_ms());
            let _ = app.emit("collection-update", ());
        }
    });
}

#[tauri::command]
pub async fn wishlist_set(app: AppHandle, skin_id: i64, accounts: Vec<String>) -> CommandResult<Vec<Wish>> {
    if skin_id <= 0 {
        return Err(fail("operation_failed"));
    }
    blocking(move || {
        let items = wishlist::update(|list| {
            list.set(skin_id, accounts, now_ms());
            list.items.clone()
        })
        .map_err(|error| fail_with("save_failed", error))?;
        check_wished(app, skin_id);
        Ok(items)
    })
    .await
}

#[tauri::command]
pub async fn wishlist_remove(skin_id: i64) -> CommandResult<Vec<Wish>> {
    blocking(move || {
        wishlist::update(|list| {
            list.remove(skin_id);
            list.items.clone()
        })
        .map_err(|error| fail_with("save_failed", error))
    })
    .await
}

#[derive(Serialize)]
pub struct SkinSearch {
    /// False until a client has been read once.
    ready: bool,
    skins: Vec<Skin>,
}

fn search(query: &str) -> SkinSearch {
    let mut index = shop::skin_index();
    if index.skins.is_empty() {
        if let Some(api) = riot_client::league_client() {
            shop::refresh_skin_index(&api, now_ms());
            index = shop::skin_index();
        }
    }
    let words: Vec<String> = query.split_whitespace().map(champions::key).filter(|word| !word.is_empty()).collect();
    let whole = champions::key(query);
    let mut found: Vec<(bool, &Skin)> = if words.is_empty() {
        Vec::new()
    } else {
        index
            .skins
            .iter()
            .filter(|skin| skin.chroma_of == 0)
            .filter_map(|skin| {
                let name = champions::key(&skin.name);
                words.iter().all(|word| name.contains(word.as_str())).then(|| (!name.starts_with(&whole), skin))
            })
            .collect()
    };
    found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.cmp(&b.1.name)));
    SkinSearch {
        ready: !index.skins.is_empty(),
        skins: found.into_iter().take(SEARCH_LIMIT).map(|(_, skin)| skin.clone()).collect(),
    }
}

/// Any skin of the game, by words of its name.
#[tauri::command]
pub async fn skin_search(query: String) -> CommandResult<SkinSearch> {
    blocking(move || Ok(search(&query))).await
}
