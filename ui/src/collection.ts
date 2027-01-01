// The Collection page (wishlist, shop, loot, mastery and challenges across every
// account), the Loot and Progress tabs of one account's page, and the wishlist
// star shown on skins. Everything shown was read from the League client when an
// account signed in; this page only advises, nothing here buys or crafts.
import {
  ApiError,
  api,
  championIcon,
  events,
  gameImage,
  profileIcon,
  type Challenge,
  type Chance,
  type CollectionAccount,
  type CollectionView,
  type LootItem,
  type MasteryChampion,
  type MythicOffer,
  type SkinEntry,
  type Wish,
  type WishView,
} from "./api";
import { championName, loadChampions } from "./champions";
import { $, esc, fragment, leave, modal, reducedMotion, toast } from "./dom";
import { errorText, localeTag, t, tierName, type MessageKey } from "./i18n";
import { icon } from "./icons";
import { blankPicture } from "./pictures";

// ---------------------------------------------------------------- data

let cached: CollectionView | null = null;
let pending: Promise<CollectionView> | null = null;
/** Changes counted, so an answer asked before a change is not kept. */
let version = 0;
let wishes: Wish[] = [];
const listeners = new Set<() => void>();

export const collectionData = (): CollectionView | null => cached;

export function loadCollection(): Promise<CollectionView> {
  if (cached) return Promise.resolve(cached);
  const asked = version;
  pending ??= api.collectionView().then(
    (view) => {
      pending = null;
      if (asked !== version) return loadCollection();
      cached = view;
      return view;
    },
    (error: unknown) => {
      pending = null;
      throw error;
    },
  );
  return pending;
}

/** What was read, or the wishlist, changed: whoever shows it draws it again. */
export function collectionChanged(): void {
  cached = null;
  version += 1;
  listeners.forEach((listener) => listener());
}

export function onCollectionChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function initCollection(): void {
  void api.wishlistList().then((list) => {
    wishes = list;
    paintStars();
  }).catch(() => undefined);
  void events.onCollectionUpdate(collectionChanged);
}

const describe = (error: unknown): string =>
  error instanceof ApiError ? errorText(error.code, error.detail) : errorText("unknown", String(error));

const number = (value: number): string => value.toLocaleString(localeTag());

const day = (ms: number): string => new Date(ms).toLocaleDateString(localeTag(), { day: "numeric", month: "short" });

const moment = (ms: number): string =>
  new Date(ms).toLocaleString(localeTag(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const asOf = (ms: number | undefined): string => (ms ? t("col.asOf", { date: moment(ms) }) : t("col.never"));

/** The client writes levels in capitals (`PLATINUM`). */
const levelName = (level: string): string =>
  level && level !== "NONE" ? tierName(level.charAt(0) + level.slice(1).toLowerCase()) : tierName("Unranked");

// ---------------------------------------------------------------- wishlist star

const wished = (skinId: number): boolean => wishes.some((wish) => wish.skinId === skinId);

export function wishButton(skinId: number, name: string): string {
  const on = wished(skinId);
  const label = t(on ? "col.editWish" : "col.add");
  return `<button type="button" class="wish-star${on ? " is-wished" : ""}" data-wish="${skinId}" data-wish-name="${esc(name)}" aria-pressed="${on}" aria-label="${esc(label)}" data-tooltip="${esc(label)}">${icon("star", 14)}</button>`;
}

function paintStars(): void {
  document.querySelectorAll<HTMLElement>(".wish-star[data-wish]").forEach((button) => {
    const on = wished(Number(button.dataset.wish));
    button.classList.toggle("is-wished", on);
    button.setAttribute("aria-pressed", String(on));
    const label = t(on ? "col.editWish" : "col.add");
    button.setAttribute("aria-label", label);
    button.dataset.tooltip = label;
  });
}

export interface WishAccount {
  /** `region:account_id`. */
  id: string;
  name: string;
  region: string;
}

function saveWishes(list: Wish[]): void {
  wishes = list;
  paintStars();
  collectionChanged();
}

/** Ask on which accounts a skin is wanted. `preselect` is ticked for a new wish on chosen accounts. */
export async function openWishDialog(skinId: number, name: string, accounts: WishAccount[], preselect?: string): Promise<void> {
  const current = wishes.find((wish) => wish.skinId === skinId);
  const chosen = new Set(current ? current.accounts : preselect ? [preselect] : []);
  const all = current ? current.accounts.length === 0 : !preselect;
  await modal({
    title: name,
    className: "wish-modal",
    body: `
      <p class="wish-modal-label">${esc(t("col.wantOn"))}</p>
      <label class="radio-row"><input type="radio" name="wishScope" value="all" ${all ? "checked" : ""}/><span>${esc(t("col.allAccounts"))}</span></label>
      <label class="radio-row"><input type="radio" name="wishScope" value="some" ${all ? "" : "checked"}/><span>${esc(t("col.chosen"))}</span></label>
      <div class="wish-accounts">
        ${accounts.map((account) => `<label class="check-row"><input type="checkbox" name="wishAccount" value="${esc(account.id)}" ${chosen.has(account.id) ? "checked" : ""}/><span>${esc(account.name)}</span><span class="chip chip-region">${esc(account.region)}</span></label>`).join("")}
      </div>`,
    actions: [
      ...(current ? [{ label: t("col.removeWish"), value: "remove", kind: "ghost" as const }] : []),
      { label: t("common.cancel"), value: "cancel" },
      { label: t("common.save"), value: "save", kind: "primary" },
    ],
    onOpen: (root) => {
      const list = $(".wish-accounts", root);
      const sync = () => list.classList.toggle("is-off", $<HTMLInputElement>('[name="wishScope"]:checked', root).value === "all");
      root.querySelectorAll('[name="wishScope"]').forEach((radio) => radio.addEventListener("change", sync));
      list.addEventListener("change", () => {
        $<HTMLInputElement>('[name="wishScope"][value="some"]', root).checked = true;
        sync();
      });
      sync();
    },
    onSubmit: async (value, root) => {
      if (value === "cancel") return true;
      try {
        if (value === "remove") {
          saveWishes(await api.wishlistRemove(skinId));
          return true;
        }
        const everywhere = $<HTMLInputElement>('[name="wishScope"]:checked', root).value === "all";
        const picked = [...root.querySelectorAll<HTMLInputElement>('[name="wishAccount"]:checked')].map((box) => box.value);
        if (!everywhere && !picked.length) {
          toast("error", t("col.pickOne"));
          return false;
        }
        saveWishes(await api.wishlistSet(skinId, everywhere ? [] : picked));
        return true;
      } catch (error) {
        toast("error", describe(error));
        return false;
      }
    },
  });
}

// ---------------------------------------------------------------- shared pieces

const art = (path: string, fallback = ""): string =>
  path
    ? `<img src="${esc(gameImage(path))}"${fallback && fallback !== path ? ` data-fallback="${esc(gameImage(fallback))}"` : ""} alt="" loading="lazy" draggable="false" />`
    : "";

const address = (url: string): string => `<img src="${esc(url)}" alt="" loading="lazy" draggable="false" />`;

/** Where a skin's tile is by its id alone, when the skin list does not have it. */
const tileById = (id: number): string => (id >= 1000 ? `v1/champion-tiles/${Math.floor(id / 1000)}/${id}.jpg` : "");

// ---------------------------------------------------------------- prices

type Currency = "mythic" | "rp" | "blue" | "orange" | "other";

interface Price {
  currency: Currency;
  text: string;
  /** The price without the sale. */
  was?: string;
  /** What the amount is: unlock or disenchant. */
  label?: string;
}

const rpPrice = (price: number, normal = 0): Price => ({
  currency: "rp",
  text: t("col.rp", { price: number(price) }),
  was: normal > price ? t("col.rp", { price: number(normal) }) : undefined,
});

const mythicPrice = (count: number): Price => ({ currency: "mythic", text: t("col.essencePrice", { count: number(count) }) });

/** An amount of what the client calls `CURRENCY_champion` and so on. */
function essence(kind: string, count: number): Price {
  if (kind === "CURRENCY_champion") return { currency: "blue", text: t("col.blueAmount", { count: number(count) }) };
  if (kind === "CURRENCY_cosmetic") return { currency: "orange", text: t("col.orangeAmount", { count: number(count) }) };
  if (kind === "CURRENCY_mythic") return mythicPrice(count);
  if (kind === "CURRENCY_RP") return rpPrice(count);
  return { currency: "other", text: number(count) };
}

const priceTag = (price: Price): string => `<span class="price is-${price.currency}">${esc(price.text)}</span>`;

const priceLine = (price: Price): string =>
  `<span class="price-line">${price.label ? `<span class="price-label">${esc(price.label)}</span>` : ""}${priceTag(price)}${price.was ? `<s class="price-was">${esc(price.was)}</s>` : ""}</span>`;

const panel = (title: string, body: string, note = "", hint = "", balance?: Price): string => `
  <section class="col-panel">
    <header class="col-panel-head"><h3>${esc(title)}</h3>${note || balance ? `<span class="col-head-note">${balance ? priceTag(balance) : ""}${note ? `<span class="col-asof">${esc(note)}</span>` : ""}</span>` : ""}</header>
    ${hint ? `<p class="col-hint">${esc(hint)}</p>` : ""}
    ${body}
  </section>`;

const empty = (text: string): string => `<p class="col-empty">${esc(text)}</p>`;

const figure = (label: string, value: string, note = "", currency?: Currency): string =>
  `<div class="col-figure"><span>${esc(label)}</span><b${currency ? ` class="amount is-${currency}"` : ""}>${esc(value)}</b>${note ? `<small>${esc(note)}</small>` : ""}</div>`;

interface Card {
  picture: string;
  name: string;
  rarity: string;
  /** Lines under the name: [text, class]. */
  lines: [string, string][];
  /** Each on its own line at the foot of the card. */
  prices?: Price[];
  /** The skin the star is for. */
  wish?: { id: number; name: string };
  /** A chroma preview is shown whole, not cropped. */
  whole?: boolean;
}

/** Every card has a picture, or the stand-in with its first letter. */
const card = (entry: Card, index: number): string => `
  <article class="col-card rarity-${esc(entry.rarity || "none")}" style="--k:${Math.min(index, 14)}">
    <div class="col-art${entry.whole ? " is-whole" : ""}">${entry.picture || blankPicture(entry.name)}${entry.wish ? wishButton(entry.wish.id, entry.wish.name) : ""}</div>
    <div class="col-card-text">
      <b>${esc(entry.name)}</b>
      ${entry.lines.map(([text, style]) => `<span class="${style}">${esc(text)}</span>`).join("")}
    </div>
    ${entry.prices?.length ? `<div class="col-card-prices">${entry.prices.map(priceLine).join("")}</div>` : ""}
  </article>`;

const cards = (list: Card[]): string => `<div class="col-grid">${list.map(card).join("")}</div>`;

/** A skin's picture; a chroma shows its own preview, then its skin's tile. */
function skinPicture(view: CollectionView, id: number): string {
  const skin = view.skins[String(id)];
  return skin?.tile ? art(skin.tile, skin.baseTile || tileById(id)) : art(tileById(id));
}

const isChroma = (skin: SkinEntry | undefined): boolean => Boolean(skin?.chromaOf && skin.tile !== skin.baseTile);

/** A skin of the list, a chroma included (it has no star: skins are wished). */
function skinCard(view: CollectionView, id: number, fallback: string, lines: [string, string][], prices: Price[]): Card {
  const skin: SkinEntry | undefined = view.skins[String(id)];
  const name = fallback || skin?.name || `#${id}`;
  return {
    picture: skinPicture(view, id),
    name,
    rarity: skin?.rarity ?? "",
    lines,
    prices,
    wish: skin && !skin.chromaOf ? { id, name: skin.name } : undefined,
    whole: isChroma(skin),
  };
}

const ownersOf = (view: CollectionView, skinId: number): number =>
  view.accounts.filter((account) => account.owned.includes(skinId)).length;

// ---------------------------------------------------------------- wishlist

const names = (view: CollectionView, ids: string[]): string =>
  ids.map((id) => view.accounts.find((account) => account.id === id)?.name ?? "").filter(Boolean).join(", ");

/** One way to get a wished skin now: the sentence and its price. */
function chanceLine(view: CollectionView, chance: Chance): WishLine {
  const account = view.accounts.find((entry) => entry.id === chance.account);
  const vars = {
    date: day(chance.ends),
    account: account?.name ?? "",
    have: account?.extra.wallet?.data.mythic != null ? number(account.extra.wallet.data.mythic) : "?",
  };
  if (chance.place === "sale") return [t("col.onSale", vars), "is-live", rpPrice(chance.price, chance.normal)];
  if (chance.place === "yourShop") return [t("col.inYour", vars), "is-live", rpPrice(chance.price, chance.normal)];
  return [t(account ? "col.inMythic" : "col.inFeatured", vars), "is-live", mythicPrice(chance.price)];
}

/** A state of one wish: [text, class, price]. */
type WishLine = [string, string, Price?];

function wishLines(view: CollectionView, wish: WishView): WishLine[] {
  const skin = view.skins[String(wish.skinId)];
  const lines: WishLine[] = wish.chances.map((chance) => chanceLine(view, chance));
  const sold = wish.availability?.sold;
  if (wish.availability && !sold && skin?.rarity === "mythic") lines.push([t("col.mythicOnly"), "is-rare"]);
  else if (wish.availability && !sold) lines.push([t("col.notSold"), "is-rare"]);
  else if (!wish.chances.length) lines.push([t(wish.availability ? "col.plain" : "col.unchecked"), ""]);
  if (wish.lacking.length && wish.stale.length) lines.push([t("col.stale", { names: names(view, wish.stale) }), "is-warn"]);
  if (wish.lacking.length && wish.unread.length) lines.push([t("col.unread", { names: names(view, wish.unread) }), "is-warn"]);
  return lines;
}

function wishRow(view: CollectionView, wish: WishView): string {
  const skin = view.skins[String(wish.skinId)];
  const name = skin?.name ?? `#${wish.skinId}`;
  const scope = wish.accounts.length ? names(view, wish.accounts) : t("col.allAccounts");
  return `
    <article class="wish-row rarity-${esc(skin?.rarity || "none")}${wish.chances.length && wish.lacking.length ? " has-chance" : ""}">
      <div class="col-art">${skinPicture(view, wish.skinId) || blankPicture(name)}</div>
      <div class="wish-info">
        <b>${esc(name)}</b>
        <span class="wish-scope">${esc(scope)}</span>
        <ul class="wish-states">${wishLines(view, wish).map(([text, style, price]) => `<li class="${style}"><span>${esc(text)}</span>${price ? priceLine(price) : ""}</li>`).join("")}</ul>
        <span class="wish-owners">${esc(wish.lacking.length ? t("col.missingOn", { names: names(view, wish.lacking) }) : t("col.ownedAll"))}</span>
        ${wish.lacking.length && wish.owners.length ? `<span class="wish-owners">${esc(t("col.ownedBy", { names: names(view, wish.owners) }))}</span>` : ""}
      </div>
      <div class="wish-tools">
        <button type="button" class="icon-btn" data-wish="${wish.skinId}" data-wish-name="${esc(name)}" data-wish-edit aria-label="${esc(t("col.editWish"))}" data-tooltip="${esc(t("col.editWish"))}">${icon("pencil", 14)}</button>
        <button type="button" class="icon-btn" data-wish-remove="${wish.skinId}" aria-label="${esc(t("col.removeWish"))}" data-tooltip="${esc(t("col.removeWish"))}">${icon("trash", 14)}</button>
      </div>
    </article>`;
}

function wishListHtml(view: CollectionView): string {
  if (!view.wishes.length) return empty(t("col.empty"));
  // What can be had comes first, then the newest wishes.
  const rank = (wish: WishView) => (wish.chances.length && wish.lacking.length ? 0 : wish.lacking.length ? 1 : 2);
  const sorted = [...view.wishes].sort((a, b) => rank(a) - rank(b) || b.addedAt - a.addedAt);
  const when = view.salesAt ? t("col.asOf", { date: moment(view.salesAt) }) : "";
  return `${when ? `<p class="col-asof">${esc(t("col.sales"))}: ${esc(when)}</p>` : ""}<div class="wish-list">${sorted.map((wish) => wishRow(view, wish)).join("")}</div>`;
}

// ---------------------------------------------------------------- shop

function salesHtml(view: CollectionView): string {
  if (!view.salesAt) return panel(t("col.sales"), empty(t("col.noSales")));
  const list: Card[] = view.sales.map((sale) => {
    const lines: [string, string][] = [[t("col.ends", { date: day(sale.ends) }), "col-sub"]];
    const prices = [rpPrice(sale.price, sale.normal)];
    if (sale.kind === "CHAMPION") {
      return { picture: address(championIcon(sale.itemId)), name: championName(sale.itemId), rarity: "", lines, prices };
    }
    const owners = ownersOf(view, sale.itemId);
    if (owners) lines.push([`${t("col.ownedMark")}: ${owners}/${view.accounts.filter((account) => account.syncedAt).length}`, "col-sub"]);
    return skinCard(view, sale.itemId, "", lines, prices);
  });
  return panel(t("col.sales"), list.length ? cards(list) : empty(t("col.noLoot")), asOf(view.salesAt));
}

function mythicCard(view: CollectionView, offer: MythicOffer): Card {
  const lines: [string, string][] = [];
  const skin = offer.kind === "CHAMPION_SKIN";
  if (!skin) lines.push([t(kindKey(offer.kind)), "col-sub"]);
  if (offer.ends) lines.push([t("col.ends", { date: day(offer.ends) }), "col-sub"]);
  if (offer.owned) lines.push([t("col.ownedMark"), "col-owned"]);
  const prices = [mythicPrice(offer.price)];
  if (skin) return skinCard(view, offer.itemId, offer.name, lines, prices);
  const picture = offer.picture
    ? art(offer.picture)
    : offer.kind === "SUMMONER_ICON" && offer.itemId ? address(profileIcon(offer.itemId)) : "";
  return { picture, name: offer.name, rarity: "", lines, prices };
}

const ROWS: [string, MessageKey][] = [
  ["featured", "col.featured"],
  ["biweekly", "col.biweekly"],
  ["weekly", "col.weekly"],
  ["daily", "col.daily"],
  ["other", "col.otherLoot"],
];

function accountShopHtml(view: CollectionView, account: CollectionAccount): string {
  const now = Date.now();
  const mythic = account.extra.mythic;
  const rows = ROWS.filter(([row]) => row !== "featured")
    .map(([row, title]) => {
      const offers = mythic?.data.filter((offer) => offer.row === row) ?? [];
      if (!offers.length) return "";
      const live = offers.filter((offer) => !offer.ends || offer.ends > now);
      return `<h4>${esc(t(title))}</h4>${live.length ? cards(live.map((offer) => mythicCard(view, offer))) : empty(t("col.rowStale"))}`;
    })
    .join("");
  const shop = account.extra.yourShop;
  const live = shop?.data.filter((offer) => offer.ends > now) ?? [];
  // Offers not revealed in the client yet stay a surprise: only their number is said.
  const offers = live.filter((offer) => !offer.hidden);
  const unrevealed = live.length - offers.length;
  const secret = unrevealed ? empty(t("col.yourUnrevealed", { count: unrevealed })) : "";
  const yours = !shop
    ? empty(t("col.never"))
    : offers.length
      ? cards(offers.map((offer) => skinCard(view, offer.skinId, offer.name, [
          [t("col.ends", { date: day(offer.ends) }), "col-sub"],
          ...(offer.owned ? [[t("col.ownedMark"), "col-owned"] as [string, string]] : []),
        ], [rpPrice(offer.price, offer.original)]))) + secret
      : secret || empty(t("col.noYourShop"));
  const held = account.extra.wallet?.data.mythic;
  return `
    ${panel(t("col.mythicShop"), mythic ? rows || empty(t("col.rowStale")) : empty(t("col.never")), mythic ? asOf(mythic.at) : "", "", mythic && held != null ? mythicPrice(held) : undefined)}
    ${panel(t("col.yourShop"), yours, shop ? asOf(shop.at) : "")}`;
}

const accountSelect = (view: CollectionView, selected: string, all: boolean): string => `
  <label class="col-pick"><span>${esc(t("col.account"))}</span>
    <div class="select-wrap"><select data-col-account>
      ${all ? `<option value="" ${selected ? "" : "selected"}>${esc(t("col.allAccounts"))}</option>` : ""}
      ${view.accounts.map((account) => `<option value="${esc(account.id)}" ${account.id === selected ? "selected" : ""}>${esc(account.name)} (${esc(account.region)})</option>`).join("")}
    </select></div>
  </label>`;

function shopHtml(view: CollectionView, selected: string): string {
  const account = view.accounts.find((entry) => entry.id === selected)
    ?? view.accounts.find((entry) => entry.extra.mythic)
    ?? view.accounts[0];
  const featured = view.featured.length
    ? panel(t("col.featured"), cards(view.featured.map((offer) => mythicCard(view, offer))), asOf(view.featuredAt))
    : "";
  return `${salesHtml(view)}${featured}${account ? `${accountSelect(view, account.id, false)}${accountShopHtml(view, account)}` : ""}`;
}

// ---------------------------------------------------------------- loot

type Sort = { key: string; down: boolean };

const counted = (loot: LootItem[] | undefined, kind: string): number =>
  (loot ?? []).filter((item) => item.kind === kind).reduce((sum, item) => sum + item.count, 0);

const COLUMNS: { key: string; currency?: Currency; label: () => string; value: (account: CollectionAccount) => number | null }[] = [
  { key: "blue", currency: "blue", label: () => t("col.blue"), value: (a) => a.extra.wallet?.data.blue ?? null },
  { key: "orange", currency: "orange", label: () => t("col.orange"), value: (a) => a.extra.wallet?.data.orange ?? null },
  { key: "mythic", currency: "mythic", label: () => t("col.mythicEssence"), value: (a) => a.extra.wallet?.data.mythic ?? null },
  { key: "rp", currency: "rp", label: () => "RP", value: (a) => a.extra.wallet?.data.rp ?? null },
  { key: "championShard", label: () => t("col.championShards"), value: (a) => (a.extra.loot ? counted(a.extra.loot.data, "championShard") : null) },
  { key: "skinShard", label: () => t("col.skinShards"), value: (a) => (a.extra.loot ? counted(a.extra.loot.data, "skinShard") : null) },
  { key: "chest", label: () => t("col.chests"), value: (a) => (a.extra.loot ? counted(a.extra.loot.data, "chest") : null) },
  { key: "key", label: () => t("col.keys"), value: (a) => (a.extra.loot ? counted(a.extra.loot.data, "key") : null) },
  { key: "keyFragment", label: () => t("col.fragments"), value: (a) => (a.extra.loot ? counted(a.extra.loot.data, "keyFragment") : null) },
];

const readAt = (account: CollectionAccount): number => Math.max(account.extra.loot?.at ?? 0, account.extra.wallet?.at ?? 0);

function lootTable(view: CollectionView, sort: Sort): string {
  const column = COLUMNS.find((entry) => entry.key === sort.key);
  const value = (account: CollectionAccount) => (sort.key === "asOf" ? readAt(account) : column?.value(account) ?? -1);
  // Accounts never read stay at the bottom, whatever the order.
  const rows = [...view.accounts].sort((a, b) => Number(!readAt(a)) - Number(!readAt(b))
    || (sort.key === "account" ? a.name.localeCompare(b.name) : value(a) - value(b)) * (sort.down ? -1 : 1));
  const tint = (currency?: Currency) => (currency ? ` class="amount is-${currency}"` : "");
  const head = (key: string, label: string) =>
    `<th${sort.key === key ? ` aria-sort="${sort.down ? "descending" : "ascending"}"` : ""}><button type="button" data-col-sort="${key}">${esc(label)}${sort.key === key ? icon(sort.down ? "arrow-down" : "arrow-up", 11) : ""}</button></th>`;
  return `
    <div class="col-table-wrap"><table class="col-table">
      <thead><tr>${head("account", t("col.account"))}${COLUMNS.map((entry) => head(entry.key, entry.label())).join("")}${head("asOf", t("col.lastRead"))}</tr></thead>
      <tbody>${rows.map((account) => `
        <tr>
          <th scope="row"><button type="button" data-col-open="${esc(account.id)}">${esc(account.name)}<span class="chip chip-region">${esc(account.region)}</span></button></th>
          ${COLUMNS.map((entry) => { const cell = entry.value(account); return `<td${tint(entry.currency)}>${cell == null ? "" : number(cell)}</td>`; }).join("")}
          <td class="col-when"${readAt(account) ? "" : ` data-tooltip="${esc(t("col.never"))}"`}>${esc(readAt(account) ? moment(readAt(account)) : t("col.notRead"))}</td>
        </tr>`).join("")}
      </tbody>
      <tfoot><tr><th scope="row">${esc(t("col.total"))}</th>${COLUMNS.map((entry) => `<td${tint(entry.currency)}>${number(view.accounts.reduce((sum, account) => sum + (entry.value(account) ?? 0), 0))}</td>`).join("")}<td></td></tr></tfoot>
    </table></div>`;
}

interface Held {
  account: CollectionAccount;
  item: LootItem;
}

const championItem = (item: LootItem): boolean => item.kind === "championShard" || item.kind === "champion";
const skinItem = (item: LootItem): boolean => item.kind === "skinShard" || item.kind === "skin";

/** What kind of thing an inventory or loot type is, in plain words. */
function kindKey(type: string): MessageKey {
  const base = type.replace(/_(RENTAL|PERMANENT)$/, "");
  if (base.startsWith("CHEST")) return "col.kindChest";
  if (base.startsWith("STATSTONE")) return "col.kindEternal";
  const known: Record<string, MessageKey> = {
    CHAMPION_SKIN: "col.kindSkin",
    SKIN: type === "SKIN_RENTAL" ? "col.kindSkinShard" : "col.kindSkin",
    CHAMPION: type === "CHAMPION_RENTAL" ? "col.kindChampionShard" : "col.kindChampion",
    EMOTE: "col.kindEmote",
    SUMMONERICON: "col.kindIcon",
    SUMMONER_ICON: "col.kindIcon",
    WARDSKIN: "col.kindWard",
    WARD_SKIN: "col.kindWard",
    COMPANION: "col.kindCompanion",
    TFT_MAP_SKIN: "col.kindArena",
    TFT_DAMAGE_SKIN: "col.kindBoom",
    NEXUS_FINISHER: "col.kindFinisher",
    TOURNAMENTLOGO: "col.kindLogo",
    MATERIAL: "col.kindMaterial",
    HEXTECH_CRAFTING: "col.kindMaterial",
  };
  return known[base] ?? "col.kindItem";
}

const lootKind = (item: LootItem): MessageKey =>
  item.kind === "key" ? "col.kindKey"
    : item.kind === "keyFragment" ? "col.kindFragment"
      : item.kind === "chest" ? "col.kindChest" : kindKey(item.clientType);

/** The client names a few things only by their id (`TOURNAMENTLOGO_19`). */
const lootName = (item: LootItem): string => (/^[A-Z]+(_[A-Za-z0-9]+)+$/.test(item.name) ? t(lootKind(item)) : item.name);

function lootPicture(view: CollectionView, item: LootItem): string {
  const known = skinItem(item) ? view.skins[String(item.itemId)] : undefined;
  if (item.picture) return art(item.picture, known?.baseTile ?? "");
  if (championItem(item) && item.itemId) return address(championIcon(item.itemId));
  return skinItem(item) ? skinPicture(view, item.itemId) : "";
}

/** `section`: the two advice lists show one price each, the others say which. */
function lootCard(view: CollectionView, held: Held, many: boolean, section?: "unlock" | "disenchant"): Card {
  const { item, account } = held;
  const known = skinItem(item) ? view.skins[String(item.itemId)] : undefined;
  const kind = t(lootKind(item));
  const lines: [string, string][] = [[item.count > 1 ? `${kind}, x${number(item.count)}` : kind, "col-sub"]];
  if (many) lines.push([account.name, "col-account"]);
  const owned = item.owned && (item.upgrade > 0 || item.disenchant > 0);
  if (!section) {
    if (owned) lines.push([t("col.ownedMark"), "col-owned"]);
    else if (item.affordable) lines.push([t("col.canUnlock"), "col-owned"]);
    if (skinItem(item) && !item.owned && !item.parentOwned) lines.push([t("col.needsChampion"), "col-sub"]);
  }
  const prices: Price[] = [];
  const unlock = section !== "disenchant" && !owned && item.upgrade > 0;
  if (unlock) prices.push({ ...essence(item.upgradeTo, item.upgrade), label: section ? undefined : t("col.priceUnlock") });
  else if (section !== "unlock" && item.disenchant > 0) {
    prices.push({ ...essence(item.disenchantTo, item.disenchant * item.count), label: section ? undefined : t("col.priceGain") });
  }
  return {
    picture: lootPicture(view, item),
    name: lootName(item),
    rarity: known?.rarity ?? "",
    lines,
    prices,
    whole: isChroma(known) || (!championItem(item) && !skinItem(item) && !item.kind.startsWith("key")),
  };
}

function disenchantHtml(view: CollectionView, held: Held[], many: boolean): string {
  const spare = held.filter(({ item }) => item.spare);
  if (!spare.length) return empty(t("col.nothingSpare"));
  const totals = new Map<string, number>();
  for (const { item } of spare) totals.set(item.disenchantTo, (totals.get(item.disenchantTo) ?? 0) + item.disenchant * item.count);
  return `
    ${cards(spare.map((entry) => lootCard(view, entry, many, "disenchant")))}
    <p class="col-sum"><span>${esc(t("col.total"))}</span><span class="col-sum-prices">${[...totals].map(([kind, count]) => priceTag(essence(kind, count))).join("")}</span></p>`;
}

function unlockHtml(view: CollectionView, held: Held[], many: boolean): string {
  const open = held.filter(({ item }) => item.affordable).sort((a, b) => a.item.upgrade - b.item.upgrade);
  if (!open.length) return empty(t("col.nothingUnlock"));
  return cards(open.map((entry) => lootCard(view, entry, many, "unlock")));
}

/** The loot sections of one account, or of all of them together. */
function lootSections(view: CollectionView, accounts: CollectionAccount[]): string {
  const many = accounts.length > 1;
  const held: Held[] = accounts.flatMap((account) =>
    (account.extra.loot?.data ?? []).filter((item) => item.kind !== "currency").map((item) => ({ account, item })));
  const section = (title: MessageKey, kinds: string[]) => {
    const list = held.filter(({ item }) => kinds.includes(item.kind)).sort((a, b) => a.item.name.localeCompare(b.item.name));
    return list.length ? panel(t(title), cards(list.map((entry) => lootCard(view, entry, many)))) : "";
  };
  return `
    ${panel(t("col.disenchant"), disenchantHtml(view, held, many), "", t("col.disenchantHint"))}
    ${panel(t("col.unlock"), unlockHtml(view, held, many), "", t("col.unlockHint"))}
    ${section("col.skinShards", ["skinShard", "skin"])}
    ${section("col.championShards", ["championShard", "champion"])}
    ${section("col.chestsKeys", ["chest", "key", "keyFragment"])}
    ${section("col.otherLoot", ["other"])}`;
}

function lootHtml(view: CollectionView, selected: string, sort: Sort): string {
  const chosen = view.accounts.filter((account) => !selected || account.id === selected);
  return `${lootTable(view, sort)}<p class="col-hint">${esc(t("col.readNote"))}</p>${accountSelect(view, selected, true)}${lootSections(view, chosen)}`;
}

// ---------------------------------------------------------------- mastery and challenges

interface Climb {
  account: CollectionAccount;
  champion: MasteryChampion;
}

const bar = (share: number): string => `<span class="col-bar"><span style="--p:${Math.max(0, Math.min(1, share)).toFixed(3)}"></span></span>`;

function climbRow({ account, champion }: Climb, many: boolean): string {
  const done = champion.until <= 0;
  const grades = champion.grades.map(([grade, count]) => (count > 1 ? `${grade} x${count}` : grade)).join(", ");
  const left = done
    ? t("col.marksLeft", { count: champion.marksRequired - champion.tokens })
    : t("col.pointsLeft", { points: number(champion.until) });
  return `
    <li class="col-climb"${grades ? ` data-tooltip="${esc(t("col.milestone", { grades }))}"` : ""}>
      <img src="${esc(championIcon(champion.id))}" alt="" loading="lazy" draggable="false" />
      <span class="col-climb-name"><b>${esc(championName(champion.id))}</b><span class="col-sub">${esc(t("col.level", { level: champion.level }))}${many ? `, ${esc(account.name)}` : ""}</span></span>
      ${bar(done ? 1 : champion.since / Math.max(1, champion.since + champion.until))}
      <span class="col-climb-left">${esc(left)}</span>
    </li>`;
}

function climbs(accounts: CollectionAccount[], points: number, marks: number): string {
  const many = accounts.length > 1;
  const all: Climb[] = accounts.flatMap((account) => (account.extra.mastery?.data.champions ?? []).map((champion) => ({ account, champion })));
  const closest = all.filter(({ champion }) => champion.until > 0).sort((a, b) => a.champion.until - b.champion.until).slice(0, points);
  const waiting = all
    .filter(({ champion }) => champion.until <= 0)
    .sort((a, b) => a.champion.marksRequired - a.champion.tokens - (b.champion.marksRequired - b.champion.tokens) || b.champion.level - a.champion.level)
    .slice(0, marks);
  const list = (rows: Climb[]) => (rows.length ? `<ul class="col-climbs">${rows.map((row) => climbRow(row, many)).join("")}</ul>` : empty(t("col.noLoot")));
  return `<div class="col-two">${panel(t("col.closest"), list(closest))}${panel(t("col.marks"), list(waiting))}</div>`;
}

function accountFigures(view: CollectionView, part: "mastery" | "challenges"): string {
  const open = (account: CollectionAccount, value: string, note: string) =>
    `<button type="button" class="col-figure" data-col-open="${esc(account.id)}"><span>${esc(account.name)}</span><b>${esc(value)}</b><small>${esc(note)}</small></button>`;
  const unread: string[] = [];
  const rows = view.accounts.map((account) => {
    const { mastery, challenges } = account.extra;
    if (part === "mastery" && mastery) return open(account, number(mastery.data.score), asOf(mastery.at));
    if (part === "challenges" && challenges) {
      const points = challenges.data.score ? `${t("col.challengePoints", { points: number(challenges.data.score) })}, ` : "";
      return open(account, levelName(challenges.data.level), `${points}${asOf(challenges.at)}`);
    }
    unread.push(account.name);
    return "";
  });
  return `
    <div class="col-figures">${rows.join("")}</div>
    ${unread.length ? `<p class="col-hint">${esc(t("col.neverSome", { names: unread.join(", ") }))}</p>` : ""}`;
}

function masteryHtml(view: CollectionView): string {
  return `
    <h4 class="col-heading">${esc(t("col.score"))}</h4>
    ${accountFigures(view, "mastery")}
    ${climbs(view.accounts, 30, 20)}`;
}

function challengeList(accounts: CollectionAccount[], limit: number): string {
  const many = accounts.length > 1;
  const all: { account: CollectionAccount; challenge: Challenge }[] = accounts.flatMap((account) =>
    (account.extra.challenges?.data.list ?? []).map((challenge) => ({ account, challenge })));
  const rows = all.sort((a, b) => b.challenge.percent - a.challenge.percent).slice(0, limit);
  if (!rows.length) return empty(t("col.noLoot"));
  return `<ul class="col-challenges">${rows.map(({ account, challenge }) => `
    <li data-tooltip="${esc(challenge.description)}">
      <span class="col-climb-name"><b>${esc(challenge.name)}</b><span class="col-sub">${esc(t("col.ofNext", { value: number(challenge.value), next: number(challenge.nextThreshold), tier: levelName(challenge.nextLevel) }))}${many ? `, ${esc(account.name)}` : ""}</span></span>
      ${bar(challenge.percent / 100)}
      <span class="col-percent">${Math.floor(challenge.percent)}%</span>
    </li>`).join("")}</ul>`;
}

function challengesHtml(view: CollectionView): string {
  return `
    <h4 class="col-heading">${esc(t("col.overall"))}</h4>
    ${accountFigures(view, "challenges")}
    ${panel(t("col.closestChallenges"), challengeList(view.accounts, 40), "", t("col.challengeNames"))}`;
}

// ---------------------------------------------------------------- one account's page

export function accountLootHtml(view: CollectionView, id: string): string {
  const account = view.accounts.find((entry) => entry.id === id);
  if (!account || (!account.extra.loot && !account.extra.wallet)) return `<div class="col-view">${empty(t("col.never"))}</div>`;
  const loot = account.extra.loot?.data;
  return `
    <div class="col-view col-content is-in">
      <p class="col-asof">${esc(asOf(readAt(account)))}</p>
      <div class="col-figures">${COLUMNS.map((column) => {
        const value = column.value(account);
        return figure(column.label(), value == null ? "-" : number(value), "", value == null ? undefined : column.currency);
      }).join("")}</div>
      ${loot ? lootSections(view, [account]) : empty(t("col.never"))}
    </div>`;
}

export function accountProgressHtml(view: CollectionView, id: string): string {
  const account = view.accounts.find((entry) => entry.id === id);
  if (!account || (!account.extra.mastery && !account.extra.challenges)) return `<div class="col-view">${empty(t("col.never"))}</div>`;
  const { mastery, challenges } = account.extra;
  return `
    <div class="col-view">
      <div class="col-figures">
        ${mastery ? figure(t("col.score"), number(mastery.data.score), asOf(mastery.at)) : ""}
        ${challenges ? figure(t("col.overall"), levelName(challenges.data.level), `${challenges.data.score ? `${t("col.challengePoints", { points: number(challenges.data.score) })}, ` : ""}${asOf(challenges.at)}`) : ""}
      </div>
      ${mastery ? climbs([account], 15, 10) : ""}
      ${challenges ? panel(t("col.closestChallenges"), challengeList([account], 25), "", t("col.challengeNames")) : ""}
    </div>`;
}

// ---------------------------------------------------------------- the page

type Tab = "wishlist" | "shop" | "loot" | "mastery" | "challenges";
const TABS: [Tab, MessageKey][] = [
  ["wishlist", "col.tabWishlist"],
  ["shop", "col.tabShop"],
  ["loot", "col.tabLoot"],
  ["mastery", "col.tabMastery"],
  ["challenges", "col.tabChallenges"],
];

export const wishAccounts = (view: CollectionView): WishAccount[] =>
  view.accounts.map((account) => ({ id: account.id, name: account.name, region: account.region }));

let opened = false;

export function openCollection(options: { openAccount: (accountId: string, region: string) => void }): void {
  if (opened) return;
  opened = true;
  let tab: Tab = "wishlist";
  let lootAccount = "";
  let shopAccount = "";
  let sort: Sort = { key: "account", down: false };
  let query = "";
  let searchTimer = 0;
  let searched = 0;

  const overlay = fragment(`
    <div class="overlay col-overlay">
      <div class="modal col-modal" role="dialog" aria-modal="true" aria-label="${esc(t("col.title"))}">
        <div class="modal-close-mount"><button class="modal-close" data-col-close aria-label="${esc(t("common.close"))}"><span></span></button></div>
        <header class="col-head">
          <h2>${esc(t("col.title"))}</h2>
          <div class="segmented col-tabs">${TABS.map(([id, label]) => `<button type="button" data-col-tab="${id}" aria-pressed="${id === tab}">${esc(t(label))}</button>`).join("")}</div>
        </header>
        <div class="col-body">
          <div class="col-inner col-view">
            <div class="col-add" hidden>
              <label class="search col-search">${icon("search", 14)}<input type="search" data-col-search placeholder="${esc(t("col.addSearch"))}" aria-label="${esc(t("col.addSearch"))}" autocomplete="off" spellcheck="false" /></label>
              <div class="col-results"></div>
            </div>
            <div class="col-content"><p class="col-empty">${esc(t("profile.syncing"))}</p></div>
          </div>
        </div>
      </div>
    </div>`);
  const previousFocus = document.activeElement as HTMLElement | null;
  $("#modal-root").append(overlay);
  const content = $(".col-content", overlay);
  const add = $(".col-add", overlay);
  const results = $(".col-results", overlay);
  const field = $<HTMLInputElement>("[data-col-search]", overlay);
  const scroller = $(".col-body", overlay);

  const paint = (animate: boolean) => {
    const view = collectionData();
    add.hidden = tab !== "wishlist";
    if (!view) return;
    const top = scroller.scrollTop;
    const html = tab === "wishlist" ? wishListHtml(view)
      : tab === "shop" ? shopHtml(view, shopAccount)
      : tab === "loot" ? lootHtml(view, lootAccount, sort)
      : tab === "mastery" ? masteryHtml(view)
      : challengesHtml(view);
    content.innerHTML = view.accounts.length ? html : empty(t("col.never"));
    content.classList.remove("is-in");
    if (animate && !reducedMotion()) {
      void content.offsetWidth;
      content.classList.add("is-in");
    }
    scroller.scrollTop = animate ? 0 : top;
  };

  const load = (animate: boolean) => {
    void Promise.all([loadCollection(), loadChampions()]).then(
      () => { if (overlay.isConnected) paint(animate); },
      (error: unknown) => { content.innerHTML = empty(describe(error)); },
    );
  };

  const search = async () => {
    const asked = ++searched;
    const wanted = query.trim();
    if (wanted.length < 2) {
      results.innerHTML = "";
      return;
    }
    try {
      const found = await api.skinSearch(wanted);
      if (asked !== searched) return;
      results.innerHTML = !found.ready
        ? empty(t("col.noIndex"))
        : found.skins.length
          ? cards(found.skins.map((skin) => ({ picture: art(skin.tile, tileById(skin.id)), name: skin.name, rarity: skin.rarity, lines: [], wish: { id: skin.id, name: skin.name } })))
          : empty(t("col.noResults"));
    } catch (error) {
      results.innerHTML = empty(describe(error));
    }
  };

  const stop = onCollectionChange(() => load(false));
  const close = () => {
    if (!opened) return;
    opened = false;
    stop();
    window.clearTimeout(searchTimer);
    document.removeEventListener("keydown", onKey, true);
    void leave(overlay, "overlay-out");
    previousFocus?.focus?.();
  };
  const onKey = (event: KeyboardEvent) => {
    if ([...document.querySelectorAll("#modal-root > .overlay:not(.overlay-out)")].at(-1) !== overlay) return;
    if (document.querySelector("body > .profile-overlay:not(.profile-out)")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (query) {
        query = field.value = "";
        results.innerHTML = "";
      } else close();
    }
  };

  overlay.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target === overlay || target.closest("[data-col-close]")) return close();
    const view = collectionData();
    const next = target.closest<HTMLElement>("[data-col-tab]")?.dataset.colTab as Tab | undefined;
    if (next && next !== tab) {
      tab = next;
      overlay.querySelectorAll<HTMLElement>("[data-col-tab]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.colTab === tab)));
      return paint(true);
    }
    const star = target.closest<HTMLElement>("[data-wish]");
    if (star && view) return void openWishDialog(Number(star.dataset.wish), star.dataset.wishName ?? "", wishAccounts(view));
    const remove = target.closest<HTMLElement>("[data-wish-remove]")?.dataset.wishRemove;
    if (remove) return void api.wishlistRemove(Number(remove)).then(saveWishes, (error: unknown) => toast("error", describe(error)));
    const column = target.closest<HTMLElement>("[data-col-sort]")?.dataset.colSort;
    if (column) {
      // Names start A to Z, figures start with the most.
      sort = { key: column, down: sort.key === column ? !sort.down : column !== "account" };
      return paint(false);
    }
    const open = target.closest<HTMLElement>("[data-col-open]")?.dataset.colOpen;
    const account = view?.accounts.find((entry) => entry.id === open);
    if (account) {
      close();
      options.openAccount(account.accountId, account.region);
    }
  });
  overlay.addEventListener("change", (event) => {
    const select = event.target as HTMLSelectElement;
    if (!select.matches("[data-col-account]")) return;
    if (tab === "loot") lootAccount = select.value;
    else shopAccount = select.value;
    paint(false);
  });
  field.addEventListener("input", () => {
    query = field.value;
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void search(), 200);
  });
  document.addEventListener("keydown", onKey, true);
  load(true);
}
