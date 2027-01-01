import "./styles.css";
import "./features.css";
import "./login.css";
import "./league.css";
import "./blobedge.css";
import "./client-controls.css";
import "./glow.css";
import "./profile.css";
import "./stats.css";
import "./gamesettings.css";
import "./builds.css";

import { ApiError, accountLabel, api, events, keyId, keyOf, parseAccountLine, type AccountView, type Ban, type Key, type LocaleOption, type Schedule, type Settings, type UpdateAccount } from "./api";
import { openLoginOverlay, type LoginOverlay } from "./login";
import { loginButton, openProfile, openSkinFinder, profileUpdated, refreshProfileHead } from "./profile";
import { dailyTick, initDaily, oldPasswordDays, refreshDaily, renderDaily } from "./daily";
import { hasTag, knownTags, readTags, tagChips, tagField, wireTagField } from "./tags";
import { skinsValue } from "./prices";
import { openGameSettings } from "./gamesettings";
import "./recordings.css";
import "./gameinfo.css";
import "./music.css";
import "./companion.css";
import "./collection.css";
import "./patchnotes.css";
import "./teamview.css";
import "./themepage.css";
import "./cursor.css";
// Final layer of the design: must stay the last stylesheet.
import "./polish.css";
import "./dock.css";
import "./loader.css";
import "./anim.css";
import "./design-light.css";
import { openRecordings } from "./recordings";
import { openPatchNotes } from "./patchnotes";
import { initCollection, openCollection } from "./collection";
import { openNotes } from "./notes";
import { openRecap } from "./recap";
import { askBackupPassphrase, autoAcceptSection, remotePage, sendRemoteTexts, watchRemoteNote, companionNav, companionPages, guideDue, openGuide, openOverview, sendNotifyTexts, wireCompanionSettings } from "./companion";
import { initMusic, musicMp3, musicOn, musicOverlay, musicSpeed, openMusic, setMusicEnabled, setMusicMp3, setMusicOverlay } from "./music";
import type { DecayInfo, DiscordWebhook, ModeRule, RecorderPrefs, RecorderStatus } from "./api";
import { wireDiscordConnect } from "./discordlink";
import { buildApplyPrefs, experimentalOn, initBuilds, openCurrentBuild, resumeChampSelect, setBuildApplyPrefs, setExperimental, trackGames } from "./builds";
import type { SessionStatus, SkinOwner } from "./api";
import { LANGUAGES, applyStatic, asLang, en, errorText, fromBrowser, lang, localeTag, localizeRank, needsLanguageChoice, setLang, t, tierName, useLang, type Lang, type MessageKey } from "./i18n";
import { $, closeMenu, contextMenu, esc, fragment, leave, modal, reducedMotion, toast } from "./dom";
import { hydrateIcons, icon } from "./icons";
import { observeSelects } from "./dropdown";
import { watchTierNames } from "./fit";
import { wireControlMotion } from "./motion";
import { rollTo } from "./anim";
import { acceptKey, bookmarkKeyName, capsHint, claimKeys } from "./keyname";
import { wireGameOverlaySettings } from "./gameoverlaysettings";
import { BACKGROUNDS, OPACITY_MAX, OPACITY_MIN, opacityOf, readBackground, type BackgroundId } from "./bg/prefs";
import { DESIGNS, TONES, design, setDesign, setTone, tone, type Design, type Tone } from "./design";
import { wireTooltips } from "./tooltips";
import { cursorGroup, wireCursorSettings } from "./cursor";
import { failStartup, revealApp } from "./startup";
import { availableRelease, checkUpdateNow, installUpdate, launchUpdate, wireUpdates } from "./update";
import { openChangelog, showChangelogAfterUpdate } from "./changelog";
import { offerRecordingsMove, watchRecordingsMove } from "./recmove";
import { micSummary, openMicrophone, type MicState, type Microphone } from "./micgate";
import {
  APEX,
  TIER_ORDER,
  canPlayWith,
  compareRanks,
  emblem,
  isRanked,
  lpProgress,
  normalizeTier,
  palette,
  rankLabel,
  rankOf,
  type Mode,
} from "./ranks";

type View = "grid" | "list";
type Sort = "rank" | "name" | "level" | "region";

const state = {
  accounts: [] as AccountView[],
  regions: [] as string[],
  locales: [] as LocaleOption[],
  mode: "lol" as Mode,
  view: "grid" as View,
  sort: "rank" as Sort,
  search: "",
  regionFilter: "all",
  friendTier: "all",
  friendDivision: "I",
  tierFilter: null as string | null,
  tagFilter: null as string | null,
  selected: null as string | null,
  pending: new Set<string>(),
  refreshing: false,
  refreshTotal: 0,
  refreshDone: 0,
  copyStage: { id: "", count: 0 },
  settings: null as Settings | null,
  schedule: null as Schedule | null,
  /** Skin value in RP per synced account (keyId); absent until synced once. */
  values: new Map<string, number>(),
  /** Decay countdowns per account (Diamond and above). */
  decay: new Map<string, DecayInfo[]>(),
  /** Who is signed in to the Riot Client, polled every few seconds. */
  session: null as SessionStatus | null,
};

/** Whether this account is the one signed in right now (and playing). */
function connection(account: AccountView): "none" | "signedIn" | "playing" {
  const session = state.session;
  if (!session?.accountId || session.accountId.toLowerCase() !== account.accountId.toLowerCase()) return "none";
  return session.clientOpen || session.inGame ? "playing" : "signedIn";
}

let sessionTimer: number | undefined;
/** Poll the Riot Client's session; cards and the open account page follow it. */
async function pollSession(): Promise<void> {
  window.clearTimeout(sessionTimer);
  if (document.visibilityState === "visible") {
    try {
      const next = await api.sessionStatus();
      if (JSON.stringify(next) !== JSON.stringify(state.session)) {
        state.session = next;
        renderAccounts();
        renderDaily();
        refreshProfileHead();
      }
    } catch {
      // Keep the last known state.
    }
  }
  sessionTimer = window.setTimeout(() => void pollSession(), 5000);
}

// ---------------------------------------------------------------- preferences

const PREFS_KEY = import.meta.env.DEV ? "leagueaccounts.dev.prefs" : "leagueaccounts.prefs";

function loadPrefs(): void {
  try {
    const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
    if (prefs.mode === "lol" || prefs.mode === "tft") state.mode = prefs.mode;
    if (prefs.view === "grid" || prefs.view === "list") state.view = prefs.view;
    if (["rank", "name", "level", "region"].includes(prefs.sort)) state.sort = prefs.sort;
  } catch {
    // Storage unavailable: keep defaults.
  }
}

function savePrefs(): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ mode: state.mode, view: state.view, sort: state.sort }));
  } catch {
    // Non-essential.
  }
}

// ---------------------------------------------------------------- helpers

const byId = (id: string) => state.accounts.find((account) => keyId(keyOf(account)) === id);

function splitRiotId(name: string): [string, string] {
  const index = name.lastIndexOf("#");
  return index < 0 ? [name.trim(), ""] : [name.slice(0, index).trim(), name.slice(index + 1).trim()];
}

function visibleAccounts(): AccountView[] {
  const query = state.search.trim().toLowerCase();
  const list = state.accounts.filter((account) => {
    const rank = rankOf(account, state.mode);
    if (query && !`${account.name} ${account.accountId} ${account.description} ${(account.tags ?? []).join(" ")}`.toLowerCase().includes(query)) {
      return false;
    }
    if (state.tagFilter && !hasTag(account, state.tagFilter)) return false;
    if (state.regionFilter !== "all" && account.regionDisplay !== state.regionFilter) return false;
    if (state.tierFilter && normalizeTier(rank.tier) !== state.tierFilter) return false;
    if (state.mode === "lol" && state.friendTier !== "all") {
      return canPlayWith(rank, state.friendTier, state.friendDivision);
    }
    return true;
  });
  const byName = (a: AccountView, b: AccountView) => accountLabel(a).localeCompare(accountLabel(b), "tr");
  const sorters: Record<Sort, (a: AccountView, b: AccountView) => number> = {
    rank: (a, b) => compareRanks(rankOf(a, state.mode), rankOf(b, state.mode)) || byName(a, b),
    name: byName,
    level: (a, b) => (Number(b.level) || 0) - (Number(a.level) || 0) || byName(a, b),
    region: (a, b) => a.regionDisplay.localeCompare(b.regionDisplay) || byName(a, b),
  };
  return list.sort(sorters[state.sort]);
}

// ---------------------------------------------------------------- card rendering

function historyLine(account: AccountView): string {
  if (state.mode === "tft") {
    return `<span>${t("card.lastSet")}</span><b>${esc(localizeRank(account.tft.lastSet))}</b>`;
  }
  const reached = account.lol.reachedLastSeason || "N/A";
  return `<span>${t("card.lastSeason")}</span><b>${esc(localizeRank(reached))}</b>`;
}

function cardSignature(account: AccountView, pending: boolean): string {
  return JSON.stringify([account, state.mode, pending, lang(), banChip(account), state.values.get(keyId(keyOf(account))), decayChip(account), state.settings?.rpPerEuro, connection(account), passwordChip(account)]);
}

const rpPerEuro = (): number => state.settings?.rpPerEuro || 125;
const formatEuro = (rp: number): string =>
  new Intl.NumberFormat(localeTag(), { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(rp / rpPerEuro());
const formatNumber = (value: number): string => new Intl.NumberFormat(localeTag()).format(value);

/** Settings › Login: the age from which a password is pointed out, and the shared password check. */
function passwordSection(limit: number): string {
  const ages = [...new Set([0, 90, 180, 365, limit])].sort((a, b) => a - b);
  const label = (days: number) => (days === 0 ? t("settings.passwordAgeOff") : days === 365 ? t("settings.passwordAgeYear") : t("settings.passwordAgeDays", { days }));
  return `
    <div class="password-settings">
      <h4>${esc(t("settings.passwords"))}</h4>
      <label class="field inline field-note"><span class="toggle-text"><strong>${esc(t("settings.passwordAge"))}</strong><span>${esc(t("settings.passwordAgeHint"))}</span></span>
        <div class="select-wrap"><select name="passwordAgeDays">${ages.map((days) => `<option value="${days}"${days === limit ? " selected" : ""}>${esc(label(days))}</option>`).join("")}</select></div></label>
      <div class="field inline field-note"><span class="toggle-text"><strong>${esc(t("settings.shared"))}</strong><span>${esc(t("settings.sharedHint"))}</span></span>
        <button type="button" class="btn btn-ghost" data-shared-check>${esc(t("settings.sharedCheck"))}</button></div>
      <div class="shared-result" aria-live="polite" hidden></div>
    </div>`;
}

/** Ask which accounts share a password (compared by the backend; only ids come back). */
async function checkSharedPasswords(root: HTMLElement, button: HTMLButtonElement): Promise<void> {
  const result = root.querySelector<HTMLElement>(".shared-result");
  if (!result) return;
  button.disabled = true;
  try {
    const groups = await api.sharedPasswords();
    result.innerHTML = groups.length
      ? groups.map((group) => `
          <div class="shared-group">
            <p>${esc(t("settings.sharedGroup", { count: group.length }))}</p>
            <ul>${group.map((key) => {
              const account = byId(keyId(key));
              return account ? `<li>${esc(accountLabel(account))}<em>${esc(account.regionDisplay)}</em></li>` : "";
            }).join("")}</ul>
          </div>`).join("")
      : `<p class="shared-none">${esc(t("settings.sharedNone"))}</p>`;
    result.hidden = false;
  } catch (error) {
    toast("error", describe(error));
  } finally {
    button.disabled = false;
  }
}

/** A quiet note on a password that has not been changed for a long while. */
function passwordChip(account: AccountView): string {
  const days = oldPasswordDays(account, state.settings?.passwordAgeDays ?? 0);
  if (days === null) return "";
  return `<span class="chip chip-password" data-tooltip="${esc(t("card.oldPasswordTip", { days }))}">${esc(t("card.oldPassword"))}</span>`;
}

/** "Connected" / "In game" badge for the signed-in account. */
function connectionChip(account: AccountView): string {
  const state = connection(account);
  if (state === "none") return "";
  return `<span class="chip chip-connected"><span class="live-dot"></span>${esc(t(state === "playing" ? "connected.playing" : "connected.chip"))}</span>`;
}

/** LP decay countdown (Diamond and above): Riot's number when the client gave
 *  one, else the full bank minus the days since the last ranked game of the queue.
 *  The chip names the queue that decays first; the tooltip lists every queue with its rank. */
function decayChip(account: AccountView): string {
  const decays = state.decay.get(keyId(keyOf(account)));
  if (!decays?.length) return "";
  const day = 86_400_000;
  const since = (time: number) => Math.floor((Date.now() - time) / day);
  const left = (decay: DecayInfo) => Math.max(0, decay.days != null ? decay.days - since(decay.at) : decay.bank - since(decay.lastGame));
  const flex = (decay: DecayInfo) => decay.queue === "RANKED_FLEX_SR";
  const rank = (decay: DecayInfo) => localizeRank(`${decay.tier} ${decay.division} ${decay.lp} LP`.replace(/\s+/g, " "));
  const queueName = (decay: DecayInfo) => `${t(flex(decay) ? "card.decayFlex" : "card.decaySolo")} (${rank(decay)})`;
  const date = (time: number) => new Date(time).toLocaleDateString(localeTag());
  const sorted = [...decays].sort((x, y) => left(x) - left(y));
  const detail = sorted
    .map((decay) =>
      left(decay) <= 0
        ? t("card.decayNow", { queue: queueName(decay) })
        : decay.days != null
          ? t("card.decayTitle", { queue: queueName(decay), days: String(left(decay)), date: date(decay.at) })
          : t("card.decayEstimate", { queue: queueName(decay), days: String(left(decay)), date: date(decay.lastGame), bank: String(decay.bank) }),
    )
    .join("\n");
  const first = sorted[0];
  const soonest = left(first);
  const short = t(flex(first) ? "card.decayShortFlex" : "card.decayShortSolo");
  const label = soonest <= 0 ? t("card.decaying", { queue: short }) : t("card.decay", { queue: short, days: String(soonest) });
  return `<span class="rank-decay${soonest <= 3 ? " is-soon" : ""}" data-tooltip="${esc(detail)}">${icon("clock", 11)}${esc(label)}</span>`;
}

/** Load the decay countdowns, then show them on the cards. */
async function loadDecay(): Promise<void> {
  try {
    const list = await api.decayIndex();
    const grouped = new Map<string, DecayInfo[]>();
    list.forEach((decay) => grouped.set(keyId(decay.key), [...(grouped.get(keyId(decay.key)) ?? []), decay]));
    state.decay = grouped;
    renderAccounts();
  } catch {
    // No decay data: nothing to show.
  }
}

/** Skin value of a synced account, shown beside its level. */
function valueChip(account: AccountView): string {
  const rp = state.values.get(keyId(keyOf(account)));
  if (rp === undefined) return "";
  const detail = t("value.cardTitle", { rp: formatNumber(rp), amount: formatEuro(rp) });
  return `<span class="chip chip-value" data-tooltip="${esc(detail)}">${icon("gem", 11)}${esc(formatEuro(rp))}</span>`;
}

/** Header pill: total of every synced account's skins. */
function renderTotalValue(): void {
  const box = $<HTMLButtonElement>("#total-value");
  const present = state.accounts.filter((account) => state.values.has(keyId(keyOf(account))));
  box.hidden = present.length === 0;
  if (box.hidden) return;
  const rp = present.reduce((sum, account) => sum + (state.values.get(keyId(keyOf(account))) ?? 0), 0);
  rollTo($(".side-value-amount", box), formatEuro(rp));
  $(".side-value-detail", box).textContent = t("value.detail", { rp: formatNumber(rp), count: present.length });
}

/** Recompute every account's skin value from the stored snapshots. */
async function loadValues(): Promise<void> {
  let owners: SkinOwner[];
  try {
    owners = await api.skinIndex();
  } catch {
    return;
  }
  const grouped = new Map<string, SkinOwner[]>();
  owners.forEach((owner) => {
    const id = keyId(owner.key);
    grouped.set(id, [...(grouped.get(id) ?? []), owner]);
  });
  state.values = new Map([...grouped].map(([id, skins]) => [id, skinsValue(skins.map((skin) => ({ id: skin.skinId, rarity: skin.rarity })))]));
  renderAccounts();
  renderTotalValue();
}

/** The suspension still in force; a timed one disappears once it ends. */
function activeBan(account: AccountView): Ban | null {
  const ban = account.ban;
  return ban && (ban.until == null || ban.until > Date.now()) ? ban : null;
}

function banRemaining(until: number): string {
  const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return t("ban.days", { d: days, h: hours });
  if (hours) return t("ban.hours", { h: hours, m: minutes % 60 });
  return t("ban.minutes", { m: minutes });
}

const banEnd = (until: number): string =>
  new Date(until).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" });

function banChip(account: AccountView): string {
  const ban = activeBan(account);
  if (!ban) return "";
  const label = ban.until == null ? t("ban.permanent") : t("ban.chip", { time: banRemaining(ban.until) });
  const detail = ban.until == null ? t("ban.permanent") : t("ban.until", { date: banEnd(ban.until) });
  return `<span class="chip chip-ban" data-tooltip="${esc(detail)}">${icon("alert", 11)}${esc(label)}</span>`;
}

function cardInner(account: AccountView, pending: boolean): string {
  const rank = rankOf(account, state.mode);
  const tier = normalizeTier(rank.tier);
  const [gameName, tag] = splitRiotId(accountLabel(account));
  const lp = isRanked(rank) && rank.lp ? `<span class="lp">${esc(rank.lp)} LP</span>` : "";
  return `
    <span class="card-beam" aria-hidden="true"></span>
    <div class="card-top">
      <div class="identity">
        <div class="name" data-tooltip="${esc(accountLabel(account))}">
          <span class="game-name">${esc(gameName)}</span>${tag ? `<span class="tag">#${esc(tag)}</span>` : ""}
          ${account.name ? `<button class="icon-btn copy-riot-id" data-act="copy-riot-id" aria-label="${esc(t("card.copyRiotId"))}" data-tooltip="${esc(t("card.copyRiotId"))}">${icon("copy", 13)}</button>` : ""}
        </div>
        <div class="meta">
          <span class="chip chip-region">${esc(account.regionDisplay)}</span>
          ${account.level ? `<span class="chip chip-level">${esc(t("card.level"))} <b>${esc(account.level)}</b></span>` : ""}
          ${connectionChip(account)}
          ${valueChip(account)}
          ${banChip(account)}
          ${tagChips(account)}
          ${passwordChip(account)}
          <span class="acc-id" data-tooltip="${esc(`${t("card.accountId")}: ${account.accountId}`)}">${icon("users", 12)}${esc(account.accountId)}</span>
        </div>
      </div>
      <button class="icon-btn card-more" data-act="menu" aria-label="${esc(t("card.more"))}" data-tooltip="${esc(t("card.more"))}">${icon("more")}</button>
    </div>
    <div class="card-rank">
      <div class="emblem-wrap">${emblem(tier, 132, state.mode)}</div>
      <div class="rank-block${pending ? " is-pending" : ""}">
      ${!account.name || account.riotIdNotFound ? `
      <div class="rank-notice${account.riotIdNotFound ? " rank-not-found" : ""}">${esc(t(account.name ? "card.riotIdNotFound" : "card.noRiotId"))}</div>
      <button class="rank-edit" data-act="edit">${esc(t(account.name ? "card.updateRiotId" : "card.addRiotId"))}</button>` : `
      <div class="rank-line"><span class="rank-name">${esc(rankLabel(rank))}</span></div>
      ${lp}
      <div class="lp-bar${APEX.has(tier) ? " apex" : ""}"><span style="--p:${lpProgress(rank)}"></span></div>
      ${state.mode === "lol" ? decayChip(account) : ""}
      `}
      </div>
    </div>
    ${account.name && !account.riotIdNotFound ? `<div class="history">${historyLine(account)}</div>` : ""}
    ${account.description ? `<p class="desc" data-tooltip="${esc(account.description)}">${esc(account.description)}</p>` : `<p class="desc desc-empty"></p>`}
    <div class="card-actions">
      ${loginButton(connection(account), `data-act="login" data-tooltip="${esc(t(connection(account) === "none" ? "card.loginTitle" : "connected.title"))}"`)}
    </div>`;
}

function updateCard(element: HTMLElement, account: AccountView): void {
  const id = keyId(keyOf(account));
  const pending = state.pending.has(id);
  const signature = cardSignature(account, pending);
  const colors = palette(rankOf(account, state.mode).tier);
  element.style.setProperty("--tier", colors.base);
  element.style.setProperty("--tier-light", colors.light);
  element.style.setProperty("--tier-dark", colors.dark);
  // glow.css keys the crest animation off the tier (none for Unranked/Error).
  element.dataset.tier = normalizeTier(rankOf(account, state.mode).tier);
  element.classList.toggle("selected", state.selected === id);
  element.classList.toggle("banned", activeBan(account) !== null);
  element.classList.toggle("connected", connection(account) !== "none");
  element.classList.toggle("logging-in", loggingKey !== null && loggingKey === id);
  element.classList.toggle("apex", APEX.has(normalizeTier(rankOf(account, state.mode).tier)));
  if (element.dataset.signature === signature) return;
  const wasPending = element.dataset.pending === "1";
  element.dataset.signature = signature;
  element.dataset.pending = pending ? "1" : "0";
  element.innerHTML = cardInner(account, pending);
  if (wasPending && !pending && !reducedMotion()) {
    element.classList.remove("rank-arrived");
    void element.offsetWidth;
    element.classList.add("rank-arrived");
  }
}

let firstRender = true;

function renderAccounts(): void {
  const container = $("#accounts");
  const list = visibleAccounts();
  $("#account-count").textContent = t("page.count", { shown: list.length, total: state.accounts.length });
  $("#clear-filters").hidden = !state.search && state.regionFilter === "all" && !state.tierFilter && !state.tagFilter && (state.mode === "tft" || state.friendTier === "all");
  const existing = new Map<string, HTMLElement>();
  container.querySelectorAll<HTMLElement>(":scope > .card").forEach((element) => {
    existing.set(element.dataset.key ?? "", element);
  });

  const wanted = new Set(list.map((account) => keyId(keyOf(account))));
  existing.forEach((element, id) => {
    if (!wanted.has(id)) element.remove();
  });

  let entering = 0;
  list.forEach((account, index) => {
    const id = keyId(keyOf(account));
    let element = existing.get(id);
    if (!element) {
      element = document.createElement("article");
      element.className = "card";
      element.dataset.key = id;
      element.tabIndex = 0;
      element.addEventListener("focusin", () => select(id));
      element.style.setProperty("--i", String(Math.min(entering++, 14)));
      element.classList.add(firstRender ? "enter-stagger" : "enter");
      element.addEventListener("animationend", (event) => {
        if (event.target === element) element?.classList.remove("enter", "enter-stagger");
      });
    }
    updateCard(element, account);
    if (container.children[index] !== element) {
      container.insertBefore(element, container.children[index] ?? null);
      if (existing.has(id) && !reducedMotion()) {
        element.getAnimations().forEach(animation => animation.cancel());
        element.animate([{ opacity: .4 }, { opacity: 1 }], { duration: 200, easing: "linear" });
      }
    }
  });
  firstRender = false;

  const empty = $("#empty");
  empty.hidden = list.length > 0;
  if (!list.length) {
    const noAccounts = state.accounts.length === 0;
    empty.innerHTML = `
      <div class="empty-art"><img src="/league/icons/empty-poro.svg" width="88" height="88" alt="" /></div>
      <h2>${t(noAccounts ? "empty.noneTitle" : "empty.noMatchTitle")}</h2>
      <p>${t(noAccounts ? "empty.noneText" : "empty.noMatchText")}</p>
      ${
        noAccounts
          ? `<button class="btn btn-primary" data-empty="add">${icon("plus")} ${t("side.add")}</button>`
          : `<button class="btn btn-ghost" data-empty="clear">${icon("x")} ${t("empty.clear")}</button>`
      }`;
  }
}

// ---------------------------------------------------------------- sidebar

function renderDistribution(): void {
  const counts = new Map<string, number>();
  state.accounts.forEach((account) => {
    const tier = normalizeTier(rankOf(account, state.mode).tier);
    counts.set(tier, (counts.get(tier) ?? 0) + 1);
  });
  const tiers = TIER_ORDER.filter((tier) => counts.get(tier));
  if (state.tierFilter && !counts.get(state.tierFilter)) state.tierFilter = null;
  const select = $<HTMLSelectElement>("#tier-filter");
  select.innerHTML =
    `<option value="all">${esc(t("toolbar.all"))}</option>` +
    tiers.map((tier) => `<option value="${tier}">${esc(`${tierName(tier)} (${counts.get(tier)})`)}</option>`).join("");
  select.value = state.tierFilter ?? "all";
}

/** The tag filter is only there once some account has a tag. */
function renderTagFilter(): void {
  const tags = knownTags(state.accounts);
  if (state.tagFilter && !tags.some((tag) => tag === state.tagFilter)) {
    state.tagFilter = null;
    renderAccounts();
  }
  $("#tag-wrap").hidden = !tags.length;
  const select = $<HTMLSelectElement>("#tag-filter");
  select.innerHTML =
    `<option value="all">${esc(t("tags.all"))}</option>` +
    tags.map((tag) => `<option value="${esc(tag)}">${esc(tag)}</option>`).join("");
  select.value = state.tagFilter ?? "all";
}

function renderControls(): void {
  document.documentElement.dataset.mode = state.mode;
  $("#queue-label").textContent = t(state.mode === "lol" ? "page.queueLol" : "page.queueTft");
  document.querySelectorAll<HTMLButtonElement>(".mode-btn").forEach((button) => {
    button.setAttribute("aria-selected", String(button.dataset.mode === state.mode));
  });
  document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === state.view);
  });
  const accounts = $("#accounts");
  accounts.classList.toggle("grid", state.view === "grid");
  accounts.classList.toggle("list", state.view === "list");
  $("#friend-wrap").classList.toggle("collapsed", state.mode !== "lol");
  $<HTMLSelectElement>("#sort").value = state.sort;
}

function render(): void {
  populateRegions();
  renderSchedule();
  renderControls();
  renderAccounts();
  renderDistribution();
  renderTagFilter();
  renderDaily();
  renderTotalValue();
}

// ---------------------------------------------------------------- actions

function upsert(account: AccountView): void {
  const id = keyId(keyOf(account));
  const index = state.accounts.findIndex((candidate) => keyId(keyOf(candidate)) === id);
  if (index >= 0) state.accounts[index] = account;
  else state.accounts.push(account);
  refreshDaily();
}

const describe = (error: unknown): string =>
  error instanceof ApiError ? errorText(error.code, error.detail) : errorText("unknown", String(error));

async function guard<T>(work: () => Promise<T>, failTitle: MessageKey): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    toast("error", t(failTitle), describe(error), 5000);
    return { ok: false };
  }
}

async function copyId(account: AccountView): Promise<void> {
  if ((await guard(() => api.copyAccountId(keyOf(account)), "toast.copyFailed")).ok) {
    toast("success", t("toast.idCopied"), account.accountId);
  }
}

/// Copy the login username. Unlike the password it is not a secret, so it goes
/// straight to the clipboard without the app's private-write handling.
async function copyUsername(account: AccountView): Promise<void> {
  try {
    await navigator.clipboard.writeText(account.accountId);
  } catch {
    toast("error", t("toast.copyFailed"));
    return;
  }
  toast("success", t("toast.usernameCopied"), account.accountId);
}

/// Copy the account's `Name#TAG`. A Riot ID is public information, so like the
/// username it goes straight to the clipboard.
async function copyRiotId(account: AccountView): Promise<void> {
  const riotId = accountLabel(account);
  try {
    await navigator.clipboard.writeText(riotId);
  } catch {
    toast("error", t("toast.copyFailed"));
    return;
  }
  toast("success", t("toast.riotIdCopied"), riotId);
}

async function copyPassword(account: AccountView): Promise<void> {
  const ttl = await guard(() => api.copyPassword(keyOf(account)), "toast.passFailed");
  if (ttl.ok) toast("success", t("toast.passCopied"), t("toast.passCopiedText", { seconds: ttl.value }));
}

let loginBusy = false;
let activeLogin: LoginOverlay | null = null;
let loggingKey: string | null = null;

/** The account card being signed in carries a moving light on its edge. */
function markLoggingIn(key: string | null): void {
  loggingKey = key;
  document.querySelectorAll<HTMLElement>("#accounts > .card").forEach((card) => card.classList.toggle("logging-in", key !== null && card.dataset.key === key));
}

/** Where the island's entrance starts: the focused button, else the account card's Login button. */
function loginOrigin(id: string): HTMLElement | null {
  const focused = document.activeElement;
  if (focused instanceof HTMLButtonElement && focused.offsetParent) return focused;
  return document.querySelector<HTMLElement>(`#accounts > .card[data-key="${CSS.escape(id)}"] [data-act="login"]`);
}

/** Ask before closing an open League client/match that belongs to another account. */
async function confirmCloseLeague(account: AccountView, inGame: boolean): Promise<boolean> {
  const answer = await modal({
    title: t(inGame ? "login.inGameTitle" : "login.closeTitle"),
    body: `<div class="warning${inGame ? " danger" : ""}">${icon("alert", 18)}<p>${esc(
      t(inGame ? "login.inGameText" : "login.closeText", { name: accountLabel(account) }),
    )}</p></div>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("login.closeConfirm"), value: "close", kind: inGame ? "danger" : "primary" },
    ],
  });
  return answer === "close";
}

/** Ask before signing in to an account Riot reported as banned. */
async function confirmBannedLogin(account: AccountView, ban: Ban): Promise<boolean> {
  const name = accountLabel(account);
  const text = ban.until == null
    ? t("ban.permanentText", { name })
    : t("ban.text", { name, date: banEnd(ban.until), time: banRemaining(ban.until) });
  const answer = await modal({
    title: t("ban.title"),
    body: `<div class="warning danger">${icon("alert", 18)}<p>${esc(text)}</p></div>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("ban.confirm"), value: "login", kind: "danger" },
    ],
  });
  return answer === "login";
}

async function login(account: AccountView, origin?: HTMLElement | null): Promise<void> {
  if (loginBusy) {
    activeLogin?.nudge();
    return;
  }
  loginBusy = true;
  try {
    // A banned account can still sign in to the Riot Client; only the game disconnects.
    const launching = state.settings?.loginMethod !== "previous" && Boolean(state.settings?.launchGame);
    const ban = launching ? activeBan(account) : null;
    if (ban && !(await confirmBannedLogin(account, ban))) return;
    await runLogin(account, false, ban !== null, origin);
  } finally {
    loginBusy = false;
    activeLogin = null;
    markLoggingIn(null);
  }
}

async function runLogin(account: AccountView, closeRunning = false, launchBanned = false, origin?: HTMLElement | null): Promise<void> {
  const viaRiot = state.settings?.loginMethod !== "previous";
  const key = keyOf(account);

  // Never sign another account in under an open League client or match.
  if (viaRiot && !closeRunning) {
    const checked = await guard(() => api.gameStatus(key), "toast.loginFailed");
    if (!checked.ok) return;
    const status = checked.value;
    if ((status.clientOpen || status.inGame) && !status.sameAccount) {
      if (!(await confirmCloseLeague(account, status.inGame))) return;
      return runLogin(account, true, launchBanned, origin);
    }
  }

  const launching = Boolean(viaRiot && state.settings?.launchGame);
  const overlay = openLoginOverlay({
    account,
    tier: rankOf(account, state.mode).tier,
    viaRiot,
    closeLeague: closeRunning,
    launchGame: launching,
    onCancel: () => void api.cancelLogin(),
    origin: origin ?? loginOrigin(keyId(key)),
  });
  activeLogin = overlay;
  markLoggingIn(keyId(key));
  try {
    const result = await api.login(key, state.mode === "tft", closeRunning, launchBanned);
    if (result === "signedIn" || result === "alreadySignedIn") {
      overlay.succeed(t(result === "signedIn" ? "login.success" : "toast.alreadySignedIn"), launching ? t("toast.gameLaunched") : accountLabel(account));
      void pollSession();
      // Show the account's page once the success screen has been seen.
      window.setTimeout(() => {
        overlay.close();
        // Only when the user is not busy elsewhere (a dialog or another page open).
        if (!document.querySelector("#modal-root > .overlay:not(.overlay-out), .profile-overlay:not(.profile-out), .drawer-overlay:not(.drawer-out)")) showProfile(account);
      }, overlay.lingerMs);
    } else if (result === "typed") {
      if (viaRiot) overlay.finishInClient();
      else overlay.succeed(t("toast.loggedIn"), accountLabel(account));
    }
  } catch (error) {
    if (error instanceof ApiError && error.code === "login_cancelled") {
      overlay.close();
    } else if (error instanceof ApiError && error.code === "account_banned") {
      // Riot reported the ban after sign-in; the game was not started.
      const until = Number(error.detail) || null;
      overlay.fail(
        until == null ? t("ban.stoppedPermanent") : t("ban.stopped", { date: banEnd(until), time: banRemaining(until) }),
        t("ban.title"),
      );
    } else if (error instanceof ApiError && error.code === "league_running") {
      // The client was opened between the check and the login: ask again.
      overlay.close();
      activeLogin = null;
      return runLogin(account, false, launchBanned, origin);
    } else {
      overlay.fail(describe(error));
    }
  }
}

function select(id: string | null, focus = false): void {
  state.selected = id;
  document.querySelectorAll<HTMLElement>("#accounts > .card").forEach((element) => {
    const selected = element.dataset.key === id;
    element.classList.toggle("selected", selected);
    if (selected && focus) {
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
    }
  });
}

/** Scroll to an account's card and light it up, dropping filters that hide it. */
function revealAccount(account: AccountView): void {
  const id = keyId(keyOf(account));
  if (!visibleAccounts().some((shown) => keyId(keyOf(shown)) === id)) clearFilters();
  select(id, true);
  const card = document.querySelector<HTMLElement>(`#accounts > .card[data-key="${CSS.escape(id)}"]`);
  if (!card) return;
  card.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
  card.classList.remove("is-called");
  void card.offsetWidth;
  card.classList.add("is-called");
  card.addEventListener("animationend", (event) => { if (event.target === card) card.classList.remove("is-called"); });
}

/** Toggle a password field between masked and readable. */
function wireReveal(root: ParentNode): void {
  const reveal = root.querySelector<HTMLElement>("[data-reveal]");
  const input = root.querySelector<HTMLInputElement>('[name="password"]');
  if (!reveal || !input) return;
  reveal.addEventListener("click", () => {
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    reveal.innerHTML = icon(hidden ? "eye-off" : "eye", 15);
  });
}

/** `<option>` list for the per-account game language, including "Riot's choice". */
function localeOptionsHtml(selected: string | null): string {
  const auto = `<option value=""${selected ? "" : " selected"}>${esc(t("locale.auto"))}</option>`;
  return auto + state.locales
    .map((locale) => {
      const mark = locale.homePageWorks ? "" : ` — ${esc(t("locale.homeBroken"))}`;
      return `<option value="${esc(locale.code)}"${locale.code === selected ? " selected" : ""}>${esc(locale.name)}${mark}</option>`;
    })
    .join("");
}

/**
 * Picking `zh_CN` silently costs the user the client's home page, so ask
 * before it is kept. The dialog offers the two locales that render it and,
 * for anyone who insists on `zh_CN`, the external plugin that repairs it.
 * Resolves with the locale to use, or null when the pick is unchanged.
 */
async function askHomeFix(select: HTMLSelectElement, chosen: string): Promise<void> {
  const locale = state.locales.find((entry) => entry.code === chosen);
  if (!locale || locale.homePageWorks) return;
  const previous = select.dataset.previous ?? "";
  const choice = await modal({
    title: t("locale.fixTitle"),
    body: `
      <p class="hint">${t("locale.fixBody")}</p>
      <p class="hint">${t("locale.fixPartial")}</p>
      <p class="hint">${t("locale.fixPlugin")}</p>
      <div class="fix-links">
        <button type="button" class="btn btn-ghost" data-pengu-link>${t("locale.fixPengu")}</button>
        <button type="button" class="btn btn-ghost" data-author-link>${t("locale.fixAuthor")}</button>
      </div>`,
    actions: [
      { label: t("locale.fixZhMy"), value: "zh_MY", kind: "primary" },
      { label: t("locale.fixZhTw"), value: "zh_TW" },
      { label: t("locale.keepZhCn"), value: "keep" },
    ],
    stacked: true,
    onOpen: (root) => {
      // Both open a page and leave the dialog open: they are references for
      // the third paragraph, not the dialog's decision.
      root.querySelectorAll<HTMLElement>("[data-pengu-link], [data-author-link]").forEach((link) => {
        link.addEventListener("click", () => {
          const pengu = link.hasAttribute("data-pengu-link");
          void guard(
            () => (pengu ? api.openPenguLoader() : api.openHomeFixAuthor()),
            "toast.browserFailed",
          );
        });
      });
    },
  });
  if (choice === null) {
    select.value = previous;
    return;
  }
  select.value = choice === "keep" ? chosen : choice;
  select.dataset.previous = select.value;
}

/// Ask before a broken-home-page language is kept, and remember the last
/// good pick so dismissing the dialog can put it back.
function wireHomeFix(select: HTMLSelectElement): void {
  select.dataset.previous = select.value;
  select.addEventListener("change", () => {
    const chosen = select.value;
    const locale = state.locales.find((entry) => entry.code === chosen);
    if (!locale || locale.homePageWorks) {
      // A good pick is remembered immediately; the prompt would have no
      // earlier value to fall back to otherwise.
      select.dataset.previous = chosen;
      return;
    }
    void askHomeFix(select, chosen);
  });
}

/// The profile-update skip only means anything for a Vietnamese account, so
/// the toggle appears once that region is chosen instead of sitting there for
/// every account as a flag the user has to reason about.
function wireVnToggle(root: ParentNode): void {
  const region = root.querySelector<HTMLSelectElement>('select[name="region"]');
  const toggle = root.querySelector<HTMLElement>("[data-vn-only]");
  if (!region || !toggle) return;
  const update = () => {
    const vietnamese = region.value.toLowerCase() === "vn";
    toggle.hidden = !vietnamese;
    if (!vietnamese) {
      const box = toggle.querySelector<HTMLInputElement>('input[name="skipProfileUpdate"]');
      if (box) box.checked = false;
    }
  };
  region.addEventListener("change", update);
  update();
}

async function editAccount(account: AccountView): Promise<void> {
  const localeOptions = localeOptionsHtml(account.locale);
  await modal({
    title: t("edit.title"),
    body: `
      <label class="field"><span>${t("edit.riotId")} <em>${t("add.optional")}</em></span>
        <input name="name" value="${esc(account.name)}" placeholder="${esc(t("add.riotIdPh"))}" spellcheck="false" /></label>
      <label class="field"><span>${t("edit.description")}</span>
        <input name="description" value="${esc(account.description)}" placeholder="${esc(t("edit.descriptionPh"))}" /></label>
      ${tagField(account.tags ?? [], knownTags(state.accounts))}
      <div class="field-row">
        <label class="field"><span>${t("edit.locale")}</span>
          <div class="select-wrap full"><select name="locale">${localeOptions}</select></div></label>
      </div>
      <label class="field"><span>${t("edit.password")}</span>
        <div class="password">
          <input name="password" type="password" autocomplete="new-password" placeholder="${esc(t("edit.passwordPh"))}" />
          <button type="button" class="icon-btn" data-reveal aria-label="${esc(t("add.show"))}" data-tooltip="${esc(t("add.show"))}">${icon("eye", 15)}</button>
        </div></label>
      <label class="toggle-row" data-vn-only${account.region === "vn" ? "" : " hidden"}>
        <span class="toggle-text"><strong>${esc(t("vn.skip"))}</strong><span>${esc(t("vn.skipHint"))}</span></span>
        <input type="checkbox" name="skipProfileUpdate" ${account.skipProfileUpdate ? "checked" : ""}/>
        <span class="switch"></span>
      </label>
      <p class="hint">${t("edit.hint")}</p>
      <p class="hint">${t("edit.localeHint")}</p>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("common.save"), value: "save", kind: "primary" },
    ],
    onOpen: (root) => { wireReveal(root); wireTagField(root); wireHomeFix($<HTMLSelectElement>('[name="locale"]', root)); },
    onSubmit: async (value, root) => {
      if (value !== "save") return true;
      const name = $<HTMLInputElement>('[name="name"]', root).value;
      const tags = readTags($<HTMLInputElement>('[name="tags"]', root).value);
      const description = $<HTMLInputElement>('[name="description"]', root).value;
      const locale = $<HTMLSelectElement>('[name="locale"]', root).value || null;
      const password = $<HTMLInputElement>('[name="password"]', root).value;
      const skipProfileUpdate = $<HTMLInputElement>('[name="skipProfileUpdate"]', root).checked;
      const input: UpdateAccount = {
        name,
        description,
        locale,
        password: password.trim() || undefined,
        skipProfileUpdate,
        tags,
      };
      const updated = await guard(() => api.updateAccount(keyOf(account), input),
        "toast.saveFailed",
      );
      if (!updated.ok) return false;
      upsert(updated.value);
      render();
      toast("success", t("toast.updated"));
      return true;
    },
  });
}

async function deleteAccount(account: AccountView): Promise<void> {
  const answer = await modal({
    title: t("delete.title"),
    body: `
      <div class="confirm-account">
        ${emblem(rankOf(account, state.mode).tier, 44, state.mode)}
        <div><strong>${esc(accountLabel(account))}</strong><span>${esc(account.accountId)} · ${esc(account.regionDisplay)}</span></div>
      </div>
      <p class="hint">${t("delete.hint")}</p>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("delete.confirm"), value: "delete", kind: "danger" },
    ],
  });
  if (answer !== "delete") return;
  const id = keyId(keyOf(account));
  if (!(await guard(() => api.deleteAccount(keyOf(account)), "toast.deleteFailed")).ok) return;
  const element = document.querySelector<HTMLElement>(`#accounts > .card[data-key="${CSS.escape(id)}"]`);
  if (element) await leave(element, "card-out");
  state.accounts = state.accounts.filter((candidate) => keyId(keyOf(candidate)) !== id);
  refreshDaily();
  if (state.selected === id) state.selected = null;
  render();
  toast("success", t("toast.deleted"), accountLabel(account));
}

/** The account page: ranked stats, rank history, games, champions, skins and value. */
function showProfile(account: AccountView): void {
  const id = keyId(keyOf(account));
  select(id);
  openProfile({
    account: () => byId(id),
    mode: state.mode,
    rpPerEuro: state.settings?.rpPerEuro || 125,
    login: (current) => void login(current),
    edit: (current) => void editAccount(current),
    connection,
  });
}

function showSkinFinder(): void {
  openSkinFinder({
    accounts: () => state.accounts,
    open: showProfile,
    login: (account) => void login(account),
  });
}

/** Only the tags, from the account's menu. */
async function editTags(account: AccountView): Promise<void> {
  await modal({
    title: t("tags.menu"),
    body: `<p class="hint">${esc(accountLabel(account))}</p>${tagField(account.tags ?? [], knownTags(state.accounts))}`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("common.save"), value: "save", kind: "primary" },
    ],
    onOpen: wireTagField,
    onSubmit: async (value, root) => {
      if (value !== "save") return true;
      const tags = readTags($<HTMLInputElement>('[name="tags"]', root).value);
      const updated = await guard(() => api.setAccountTags(keyOf(account), tags), "toast.saveFailed");
      if (!updated.ok) return false;
      upsert(updated.value);
      render();
      return true;
    },
  });
}

function openMenu(account: AccountView, x: number, y: number): void {
  select(keyId(keyOf(account)));
  contextMenu(x, y, [
    { label: t("menu.profile"), icon: "chart-line", run: () => showProfile(account) },
    ...(account.name ? [{
      label: t(state.mode === "lol" ? "menu.opgg" : "menu.opggTft"),
      icon: "external-link",
      run: () => void guard(() => api.openProfile(keyOf(account), state.mode === "tft"), "toast.openFailed"),
    }] : []),
    { label: t("menu.copyUsername"), icon: "copy", run: () => void copyUsername(account) },
    { label: t("card.copyId"), icon: "copy", run: () => void copyId(account) },
    { label: t("card.copyPassword"), icon: "lock", run: () => void copyPassword(account) },
    { label: t("menu.edit"), icon: "pencil", run: () => void editAccount(account) },
    { label: t("tags.menu"), icon: "tag", run: () => void editTags(account) },
    { label: t("menu.delete"), icon: "trash", danger: true, run: () => void deleteAccount(account) },
  ]);
}

async function refreshAll(force = false): Promise<void> {
  if (state.refreshing || state.schedule?.running) return;
  state.refreshing = true;
  state.refreshTotal = 0;
  state.refreshDone = 0;
  renderSchedule();
  const count = await guard(() => api.refreshRanks(force), "toast.refreshFailed");
  if (!count.ok) {
    state.refreshing = false;
    renderSchedule();
    return;
  }
  state.refreshTotal = count.value;
  renderSchedule();
}

// ---------------------------------------------------------------- schedule & settings

/** "h:mm:ss" or "m:ss", like the client's ladder-update countdown. */
function countdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Header countdown: "NEXT RANK UPDATE: 22:41", "REFRESHING RANKS 3/11", or "AUTO REFRESH IS OFF". */
function renderSchedule(): void {
  const root = $<HTMLButtonElement>("#schedule");
  const schedule = state.schedule;
  const running = Boolean(schedule?.running || state.refreshing);
  const remaining = schedule?.nextAt ? schedule.nextAt - Date.now() : 0;
  let label: string;
  let time = "";
  if (running) {
    label = t("schedule.running").replace(/…$/, "");
    if (state.refreshTotal) time = `${state.refreshDone}/${state.refreshTotal}`;
  } else if (!schedule || !schedule.enabled) {
    label = t("schedule.off");
  } else if (remaining > 1000) {
    label = `${t("schedule.nextLabel")}:`;
    time = countdown(remaining);
  } else {
    label = t("schedule.soon");
  }
  root.classList.toggle("off", !schedule?.enabled && !running);
  root.classList.toggle("running", running);
  root.disabled = running;
  root.setAttribute("aria-busy", String(running));
  $(".ladder-update-label", root).textContent = label;
  $(".ladder-update-time", root).textContent = time;
}

/** Interface size presets in percent; the backend zooms the window and resizes it with them. */
const UI_SCALES = [80, 90, 100, 110, 125, 150, 175, 200];

/** An error from the backend as text. */
const describeError = (error: unknown): string => (error instanceof ApiError ? errorText(error.code, error.detail) : String(error));

/** The Settings tab shown last, opened again next time. */
let settingsTab = "general";
/** Settings dialog: whether the form differs from how it opened, and re-taking that state. */
let settingsDirty: () => boolean = () => false;

/** The pressed option of a segmented control in Settings › Recorder. */
const recorderChoice = (root: HTMLElement, group: string): string =>
  root.querySelector<HTMLElement>(`[data-rec-group="${group}"] [aria-pressed="true"]`)?.dataset.recOption ?? "";

/** The sidebar tile shows when a game is being recorded. */
function showRecorderStatus(status: RecorderStatus): void {
  const tile = document.querySelector<HTMLElement>("#recordings-tile");
  if (!tile) return;
  tile.classList.toggle("is-recording", status.recording);
  tile.dataset.tooltip = status.recording ? t("rec.recordingNow", { account: status.account === "Unknown" ? t("rec.unknown") : status.account }) : "";
}

async function openSettings(): Promise<void> {
  const loaded = await guard(() => api.getSettings(), "toast.settingsFailed");
  if (!loaded.ok) return;
  const current = loaded.value;
  const recorderLoaded = await guard(() => api.recorderPrefs(), "toast.settingsFailed");
  if (!recorderLoaded.ok) return;
  const recorder = recorderLoaded.value;
  const keepReplays = await api.replayKeep().catch(() => true);
  let recorderFolder = recorder.folder;
  // The folder in use: Change saves it at once, so Save does not ask again.
  let recorderRoot = recorder.root;
  // Microphone and its noise gates: saved at once by the microphone window.
  const mic: MicState = { device: recorder.micDevice, gates: { ...recorder.micGates } };
  let microphones: Microphone[] = [];
  const heightOptions = [0, 2160, 1440, 1080, 720]
    .map((height) => `<option value="${height}"${height === recorder.height ? " selected" : ""}>${esc(height ? `${height}p` : t("settings.recWindowSize"))}</option>`)
    .join("");
  const fpsOptions = [30, 60, 120]
    .map((fps) => `<option value="${fps}"${fps === recorder.fps ? " selected" : ""}>${fps} fps</option>`)
    .join("");
  const segmented = (name: string, value: string, options: [string, string][], disabled: string[] = []) => `
    <div class="segmented" data-rec-group="${name}">${options
      .map(
        ([option, label]) =>
          `<button type="button" data-rec-option="${option}" aria-pressed="${option === value}"${disabled.includes(option) ? " disabled" : ""}>${esc(label)}</button>`,
      )
      .join("")}</div>`;
  const av1 = recorder.formats.av1Encoder;
  const keepLabel = (hours: number) => {
    if (!hours) return t("settings.recKeepForever");
    const unit = (value: number, name: "hour" | "day") => new Intl.NumberFormat(localeTag(), { style: "unit", unit: name, unitDisplay: "long" }).format(value);
    return hours < 24 ? unit(hours, "hour") : unit(hours / 24, "day");
  };
  const keepChoices = [0, 6, 12, 24, 72, 168, 336, 720];
  const modeRow = (rule: ModeRule, index: number) => {
    const choices = [...new Set([...keepChoices, rule.keepHours])].sort((a, b) => (a || Infinity) - (b || Infinity));
    return `
      <div class="rec-mode-row" data-mode="${esc(rule.key)}">
        <span class="rec-mode-rank">${index + 1}</span>
        <span class="rec-mode-name">${esc(t(`mode.${rule.key}` as MessageKey))}</span>
        <label class="rec-mode-switch"><input type="checkbox" name="mode-rec-${esc(rule.key)}" ${rule.record ? "checked" : ""} aria-label="${esc(t("settings.recModeRecord"))}"/><span class="switch"></span></label>
        <div class="select-wrap"><select name="mode-keep-${esc(rule.key)}" aria-label="${esc(t("settings.recModeKeep"))}">${choices
          .map((hours) => `<option value="${hours}"${hours === rule.keepHours ? " selected" : ""}>${esc(keepLabel(hours))}</option>`)
          .join("")}</select></div>
        <span class="rec-mode-move">
          <button type="button" class="btn btn-ghost rec-mode-up" data-mode-move="-1" data-tooltip="${esc(t("settings.recModeUp"))}" aria-label="${esc(t("settings.recModeUp"))}">${icon("chevron-down", 13)}</button>
          <button type="button" class="btn btn-ghost" data-mode-move="1" data-tooltip="${esc(t("settings.recModeDown"))}" aria-label="${esc(t("settings.recModeDown"))}">${icon("chevron-down", 13)}</button>
        </span>
      </div>`;
  };
  const codecNote = !av1 ? t("settings.recAv1Unsupported") : !recorder.formats.av1Decoder ? t("settings.recAv1NoDecoder") : "";
  const languageOptions = LANGUAGES.map(
    (language) => `<option value="${language.code}"${language.code === lang() ? " selected" : ""}>${esc(language.name)}</option>`,
  ).join("");
  const percent = new Intl.NumberFormat(lang(), { style: "percent" });
  // Keep a size set outside the presets (edited settings file) selectable.
  const scaleOptions = [...new Set([...UI_SCALES, current.uiScale])]
    .sort((a, b) => a - b)
    .map((scale) => `<option value="${scale}"${scale === current.uiScale ? " selected" : ""}>${esc(percent.format(scale / 100))}</option>`)
    .join("");
  const toggle = (name: string, checked: boolean, label: string, hint = "", disabled = false) => `
    <label class="toggle-row${disabled ? " disabled" : ""}">
      <span class="toggle-text"><strong>${esc(label)}</strong>${hint ? `<span>${esc(hint)}</span>` : ""}</span>
      <input type="checkbox" name="${name}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}/>
      <span class="switch"></span>
    </label>`;
  await modal({
    title: t("settings.title"),
    wide: true,
    className: "settings-modal",
    body: `
      <div class="settings-layout">
        <nav class="settings-nav" role="tablist">
          <span class="settings-nav-group">${esc(t("settings.groupApp"))}</span>
          <button type="button" role="tab" data-settings-tab="general" aria-selected="${settingsTab === "general"}">${esc(t("settings.general"))}</button>
          <button type="button" role="tab" data-settings-tab="theme" aria-selected="${settingsTab === "theme"}">${esc(t("settings.theme"))}</button>
          <button type="button" role="tab" data-settings-tab="updates" aria-selected="${settingsTab === "updates"}">${esc(t("settings.updates"))}</button>
          <button type="button" role="tab" data-settings-tab="login" aria-selected="${settingsTab === "login"}">${esc(t("settings.login"))}</button>
          <button type="button" role="tab" data-settings-tab="refresh" aria-selected="${settingsTab === "refresh"}">${esc(t("settings.refresh"))}</button>
          <button type="button" role="tab" data-settings-tab="value" aria-selected="${settingsTab === "value"}">${esc(t("settings.value"))}</button>
          ${companionNav(settingsTab)}
          <button type="button" role="tab" data-settings-tab="tools" aria-selected="${settingsTab === "tools"}">${esc(t("settings.tools"))}</button>
          <span class="settings-nav-group">${esc(t("settings.groupFeatures"))}</span>
          <button type="button" role="tab" data-settings-tab="recorder" aria-selected="${settingsTab === "recorder"}">${esc(t("settings.recorder"))}</button>
          <button type="button" role="tab" data-settings-tab="recmodes" aria-selected="${settingsTab === "recmodes"}">${esc(t("settings.recModes"))}</button>
          <button type="button" role="tab" data-settings-tab="discord" aria-selected="${settingsTab === "discord"}">${esc(t("settings.discord"))}</button>
          <button type="button" role="tab" data-settings-tab="remote" aria-selected="${settingsTab === "remote"}">${esc(t("settings.remote"))}</button>
          <button type="button" role="tab" data-settings-tab="music" aria-selected="${settingsTab === "music"}">${esc(t("settings.music"))}</button>
          <button type="button" role="tab" data-settings-tab="experimental" aria-selected="${settingsTab === "experimental"}">${esc(t("settings.experimental"))}</button>
        </nav>
        <div class="settings-pages">
        <section class="settings-page" data-settings-page="general" ${settingsTab === "general" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.general"))}</h3>
        <label class="field inline"><span>${esc(t("settings.language"))}</span>
          <div class="select-wrap"><select name="language">${languageOptions}</select></div></label>
        <label class="field inline"><span>${esc(t("settings.scale"))}</span>
          <div class="select-wrap"><select name="uiScale">${scaleOptions}</select></div></label>
        ${toggle("launchAtStartup", current.launchAtStartup, t("settings.startup"))}
        ${toggle("startMinimized", current.startMinimized, t("settings.minimized"), t("settings.minimizedHint"))}
        </section>
        <section class="settings-page" data-settings-page="theme" ${settingsTab === "theme" ? "" : "hidden"} data-settings-ignore>
          <h3 class="settings-page-title">${esc(t("settings.theme"))}</h3>
          <div class="settings-group theme-design" data-theme-design>
            <h4 class="settings-group-title">${esc(t("theme.design"))}</h4>
            <p class="settings-note">${esc(t("theme.designHint"))}</p>
            <div class="design-tiles" role="radiogroup" aria-label="${esc(t("theme.design"))}">${DESIGNS.map(
              (id) => `
              <button type="button" class="theme-tile design-tile" role="radio" data-design-pick="${id}" aria-checked="${design() === id}">
                <span class="design-thumb is-${id}" aria-hidden="true"><i class="dt-bar"></i><i class="dt-tabs"></i><i class="dt-card"></i><i class="dt-card"></i><i class="dt-card"></i><i class="dt-dock"></i></span>
                <span class="theme-name">${esc(t(`theme.design.${id}`))}</span>
                <span class="theme-desc">${esc(t(`theme.design.${id}Desc`))}</span>
              </button>`,
            ).join("")}</div>
            <div class="design-tone" data-design-tone ${design() === "clean" ? "" : "hidden"}>
              <span>${esc(t("theme.tone"))}</span>
              <div class="segmented">${TONES.map(
                (id) => `<button type="button" data-tone-pick="${id}" aria-pressed="${tone() === id}">${esc(t(`theme.tone.${id}`))}</button>`,
              ).join("")}</div>
            </div>
          </div>
          ${cursorGroup()}
          <div class="settings-group theme-bg" data-theme-bg>
            <h4 class="settings-group-title">${esc(t("theme.background"))}</h4>
            <p class="settings-note">${esc(t("theme.backgroundHint"))}</p>
            <div class="theme-tiles" role="radiogroup" aria-label="${esc(t("theme.background"))}">${BACKGROUNDS.map(
              (id) => `
              <button type="button" class="theme-tile" role="radio" data-bg="${id}" aria-checked="false">
                <span class="theme-thumb" data-bg-thumb="${id}">${id === "none" || id === "icons" ? "" : `<img src="/backgrounds/${id}.webp" alt="" width="480" height="270" loading="lazy" decoding="async"/>`}</span>
                <span class="theme-name">${esc(t(`theme.bg.${id}`))}</span>
                <span class="theme-desc">${esc(t(`theme.bg.${id}Desc`))}</span>
              </button>`,
            ).join("")}</div>
            <label class="field inline ov-opacity theme-opacity"><span>${esc(t("theme.opacity"))}</span>
              <span class="ov-opacity-input"><span class="lc-volume"><input type="range" class="lc-slider" name="themeOpacity" min="${OPACITY_MIN}" max="${OPACITY_MAX}" step="1" value="${OPACITY_MAX}"/></span><output></output></span>
              <button type="button" class="btn btn-ghost" data-theme-reset>${esc(t("theme.reset"))}</button></label>
            <p class="settings-note">${esc(t("theme.note"))}</p>
          </div>
        </section>
        <section class="settings-page" data-settings-page="updates" ${settingsTab === "updates" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.updates"))}</h3>
        ${toggle("autoUpdate", current.autoUpdate, t("settings.autoUpdate"), t("settings.autoUpdateHint"))}
        <div class="update-row">
          <span>${esc(t("settings.version", { version: $("#version").textContent?.replace(/^v/, "") ?? "" }))}</span>
          <span class="update-result"></span>
          <button type="button" class="btn btn-ghost" data-check-update>${icon("refresh-cw", 14)}${esc(t("settings.checkNow"))}</button>
        </div>
        <div class="update-row">
          <span>${esc(t("changelog.intro"))}</span>
          <button type="button" class="btn btn-ghost" data-whats-new>${icon("list", 14)}${esc(t("changelog.button"))}</button>
        </div>
        </section>
        <section class="settings-page" data-settings-page="login" ${settingsTab === "login" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.login"))}</h3>
        <label class="radio-row"><input type="radio" name="loginMethod" value="riot" ${current.loginMethod === "riot" ? "checked" : ""}/>
          <span class="toggle-text"><strong>${esc(t("settings.methodRiot"))}</strong><span>${esc(current.riotClientFound ? t("settings.methodRiotHint") : t("settings.clientMissing"))}</span></span></label>
        <label class="radio-row"><input type="radio" name="loginMethod" value="previous" ${current.loginMethod === "previous" ? "checked" : ""}/>
          <span class="toggle-text"><strong>${esc(t("settings.methodPrevious"))}</strong><span>${esc(t("settings.methodPreviousHint"))}</span></span></label>
        ${toggle("launchGame", current.launchGame, t("settings.launchGame"), t("settings.launchGameHint"))}
        ${autoAcceptSection()}
        ${passwordSection(current.passwordAgeDays ?? 180)}
        </section>
        <section class="settings-page" data-settings-page="refresh" ${settingsTab === "refresh" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.refresh"))}</h3>
        ${toggle("autoRefresh", current.autoRefresh, t("settings.autoRefresh"))}
        <div class="interval-row">
          <span>${esc(t("settings.interval"))}</span>
          <div class="interval-presets">${[5, 15, 30, 60, 120].map((value) => `<button type="button" data-interval="${value}">${value}</button>`).join("")}</div>
          <label class="interval-input"><input name="intervalMinutes" type="number" min="5" max="1440" step="5" value="${current.intervalMinutes}"/><span>${esc(t("settings.minutes"))}</span></label>
        </div>
        </section>
        <section class="settings-page" data-settings-page="value" ${settingsTab === "value" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.value"))}</h3>
        <label class="field inline"><span class="toggle-text"><strong>${esc(t("settings.rpRate"))}</strong><span>${esc(t("settings.rpRateHint"))}</span></span>
          <span class="interval-input"><input name="rpPerEuro" type="number" min="50" max="500" step="1" value="${current.rpPerEuro}"/><span>RP</span></span></label>
        </section>
        <section class="settings-page" data-settings-page="tools" ${settingsTab === "tools" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.tools"))}</h3>
        <div class="settings-tools">
          <button type="button" class="btn btn-ghost" data-tool="import">${icon("download", 14)}${esc(t("side.import"))}</button>
          <button type="button" class="btn btn-ghost" data-tool="export">${icon("upload", 14)}${esc(t("side.export"))}</button>
          <button type="button" class="btn btn-ghost" data-tool="logs">${icon("folder-open", 14)}${esc(t("side.logs"))}</button>
          <button type="button" class="btn btn-ghost" data-tool="shortcuts">${icon("keyboard", 14)}${esc(t("side.shortcuts"))}</button>
          <button type="button" class="btn btn-ghost" data-tool="guide">${icon("layout-grid", 14)}${esc(t("guide.tool"))}</button>
        </div>
        </section>
        ${companionPages(settingsTab)}
        ${remotePage(settingsTab)}
        <section class="settings-page" data-settings-page="recorder" ${settingsTab === "recorder" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.recorder"))}</h3>
        <div class="rec-settings">
          <div class="settings-group">
            <h4 class="settings-group-title">${esc(t("settings.groupRecording"))}</h4>
            ${toggle("recEnabled", recorder.enabled, t("settings.recOn"), t("settings.recOnHint"))}
            ${toggle("recChampSelect", recorder.champSelect, t("settings.recChampSelect"), t("settings.recChampSelectHint"))}
            ${toggle("recPostGame", recorder.postGame, t("settings.recPostGame"), t("settings.recPostGameHint"))}
            ${toggle("recCursor", recorder.cursor, t("settings.recCursor"), t("settings.recCursorHint"))}
            ${toggle("recAutoHighlights", recorder.autoHighlights, t("settings.recAutoHighlights"), t("settings.recAutoHighlightsHint"))}
            ${toggle("recTeamView", recorder.teamView, t("settings.recTeamView"), t("settings.recTeamViewHint"))}
            ${toggle("recKeepReplays", keepReplays, t("rp.keep"), t("rp.keepHint"))}
            ${toggle("recReplayWatch", recorder.replayWatch, t("settings.recReplayWatch"), t("settings.recReplayWatchHint"))}
          </div>
          <div class="settings-group">
            <h4 class="settings-group-title">${esc(t("settings.groupBookmarks"))}</h4>
            <div class="rec-folder rec-bookmark">
              <span class="toggle-text"><strong>${esc(t("settings.recBookmarkKey"))}</strong><span>${esc(t("settings.recBookmarkKeyHint"))}</span></span>
              <button type="button" class="btn btn-ghost rec-key" data-rec-key>${esc(recorder.bookmarkKey || t("settings.recBookmarkOff"))}</button>
              <button type="button" class="btn btn-ghost" data-rec-key-clear ${recorder.bookmarkKey ? "" : "hidden"}>${esc(t("settings.recBookmarkClear"))}</button>
              <input type="hidden" name="recBookmarkKey" value="${esc(recorder.bookmarkKey)}"/>
            </div>
            <p class="settings-note" data-key-caps ${/(^|\+)capslock$/i.test(recorder.bookmarkKey) ? "" : "hidden"}>${esc(t("settings.keyCaps"))}</p>
            <div class="rec-custom rec-bookmark-times">
              <label class="field inline"><span>${esc(t("settings.recBookmarkBefore"))}</span><span class="interval-input"><input name="recBookmarkBefore" type="number" min="1" max="600" step="5" value="${recorder.bookmarkBefore}"/><span>s</span></span></label>
              <label class="field inline"><span>${esc(t("settings.recBookmarkAfter"))}</span><span class="interval-input"><input name="recBookmarkAfter" type="number" min="0" max="300" step="5" value="${recorder.bookmarkAfter}"/><span>s</span></span></label>
            </div>
            ${toggle("recBookmarkSound", recorder.bookmarkSound, t("settings.recBookmarkSound"), t("settings.recBookmarkSoundHint"))}
          </div>
          <div class="settings-group">
            <h4 class="settings-group-title">${esc(t("settings.groupKeep"))}</h4>
            <div class="rec-option">
              <span class="toggle-text"><strong>${esc(t("settings.recKeep"))}</strong><span>${esc(t("settings.recKeepHint"))}</span></span>
              ${segmented("keep", recorder.keep, [["full", t("settings.recKeepFull")], ["moments", t("settings.recKeepMoments")]])}
            </div>
            <div class="rec-custom rec-bookmark-times" data-rec-moments ${recorder.keep === "moments" ? "" : "hidden"}>
              <label class="field inline"><span>${esc(t("settings.recMomentLead"))}</span><span class="interval-input"><input name="recMomentLead" type="number" min="1" max="120" step="1" value="${recorder.momentLead}"/><span>s</span></span></label>
              <label class="field inline"><span>${esc(t("settings.recMomentTail"))}</span><span class="interval-input"><input name="recMomentTail" type="number" min="1" max="120" step="1" value="${recorder.momentTail}"/><span>s</span></span></label>
              <label class="field inline"><span>${esc(t("settings.recMomentMulti"))}</span><span class="interval-input"><input name="recMomentMulti" type="number" min="1" max="120" step="1" value="${recorder.momentMultiLead}"/><span>s</span></span></label>
            </div>
          </div>
          <div class="settings-group">
            <h4 class="settings-group-title">${esc(t("settings.groupStorage"))}</h4>
            <div class="rec-folder">
              <span class="toggle-text"><strong>${esc(t("settings.recFolder"))}</strong><span data-rec-folder>${esc(recorder.root)}</span></span>
              <button type="button" class="btn btn-ghost" data-rec-browse>${icon("folder-open", 14)}${esc(t("settings.recBrowse"))}</button>
            </div>
            <div class="rec-folder rec-folder-move">
              <span class="toggle-text"><strong>${esc(t("move.bring"))}</strong><span>${esc(t("move.bringHint"))}</span></span>
              <button type="button" class="btn btn-ghost" data-rec-bring>${esc(t("move.bringButton"))}</button>
            </div>
            <label class="field inline"><span class="toggle-text"><strong>${esc(t("settings.recLimit"))}</strong><span>${esc(t("settings.recLimitHint"))}</span></span>
              <span class="interval-input"><input name="recLimit" type="number" min="0" max="100000" step="10" value="${recorder.diskLimitGb}"/><span>GB</span></span></label>
          </div>
          <div class="settings-group">
            <h4 class="settings-group-title">${esc(t("settings.groupSound"))}</h4>
            ${toggle("recGameAudio", recorder.gameAudio, t("settings.recGameAudio"), t("settings.recGameAudioHint"))}
            ${toggle("recMic", recorder.microphone, t("settings.recMic"), t("settings.recMicHint"))}
            <div class="rec-folder rec-mic-setup" data-settings-ignore>
              <span class="toggle-text"><strong>${esc(t("mic.rowTitle"))}</strong><span data-mic-summary>${esc(t("mic.loading"))}</span></span>
              <button type="button" class="btn btn-ghost" data-rec-mic-setup>${esc(t("mic.setup"))}</button>
            </div>
            ${toggle("recDiscord", recorder.discord, t("settings.recDiscord"), t("settings.recDiscordHint"))}
            ${musicOn() ? toggle("recMusic", recorder.music, t("settings.recMusic"), t("settings.recMusicHint")) : ""}
          </div>
          <div class="settings-group">
            <h4 class="settings-group-title">${esc(t("settings.groupVideo"))}</h4>
            <div class="rec-option">
              <span class="toggle-text"><strong>${esc(t("settings.recQuality"))}</strong><span>${esc(t("settings.recQualityHint"))}</span></span>
              ${segmented("preset", recorder.preset, [["light", t("settings.recLight")], ["balanced", t("settings.recBalanced")], ["high", t("settings.recHigh")], ["custom", t("settings.recCustom")]])}
            </div>
            <div class="rec-custom" data-rec-custom ${recorder.preset === "custom" ? "" : "hidden"}>
              <label class="field inline"><span>${esc(t("settings.recHeight"))}</span><div class="select-wrap"><select name="recHeight">${heightOptions}</select></div></label>
              <label class="field inline"><span>${esc(t("settings.recFps"))}</span><div class="select-wrap"><select name="recFps">${fpsOptions}</select></div></label>
              <label class="field inline"><span>${esc(t("settings.recBitrate"))}</span><span class="interval-input"><input name="recBitrate" type="number" min="1" max="100" step="1" value="${recorder.bitrate}"/><span>Mbps</span></span></label>
            </div>
            <div class="rec-option">
              <span class="toggle-text"><strong>${esc(t("settings.recCodec"))}</strong><span>${esc(t("settings.recCodecHint"))}</span></span>
              ${segmented("codec", av1 ? recorder.codec : "h264", [["h264", t("settings.recH264")], ["av1", t("settings.recAv1")]], av1 ? [] : ["av1"])}
              ${codecNote ? `<p class="settings-note rec-option-note">${esc(codecNote)}</p>` : ""}
            </div>
            <div class="rec-option">
              <span class="toggle-text"><strong>${esc(t("settings.recRate"))}</strong><span>${esc(t("settings.recRateHint"))}</span></span>
              ${segmented("rate", recorder.rate, [["variable", t("settings.recVariable")], ["constant", t("settings.recConstant")]])}
            </div>
            <div class="rec-option">
              <span class="toggle-text"><strong>${esc(t("settings.recEncoder"))}</strong><span>${esc(t("settings.recEncoderHint"))}</span></span>
              ${segmented("encoder", recorder.encoder, [["auto", t("settings.recHardware")], ["software", t("settings.recSoftware")]])}
            </div>
            <div class="rec-option">
              <span class="toggle-text"><strong>${esc(t("settings.recCapture"))}</strong><span>${esc(t("settings.recCaptureHint"))}</span></span>
              ${segmented("capture", recorder.capture, [["window", t("settings.recWindow")], ["screen", t("settings.recScreen")]])}
            </div>
          </div>
        </div>
        </section>
        <section class="settings-page" data-settings-page="recmodes" ${settingsTab === "recmodes" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.recModes"))}</h3>
          <p class="settings-note">${esc(t("settings.recModesHint"))}</p>
          <div class="rec-rules-head"><span>${esc(t("settings.recModePriority"))}</span><span>${esc(t("settings.recModeName"))}</span><span>${esc(t("settings.recModeRecord"))}</span><span>${esc(t("settings.recModeKeep"))}</span><span></span></div>
          <div class="rec-rules" data-rec-modes>${recorder.modes.map((rule, index) => modeRow(rule, index)).join("")}</div>
          <input type="hidden" name="recModeOrder" value="${esc(recorder.modes.map((rule) => rule.key).join(","))}"/>
        </section>
        <section class="settings-page" data-settings-page="discord" ${settingsTab === "discord" ? "" : "hidden"} data-settings-ignore>
          <h3 class="settings-page-title">${esc(t("settings.discord"))}</h3>
          <p class="settings-note">${esc(t("discord.intro"))}</p>
          <div data-discord-connect-box></div>
          <h4 class="discord-list-title">${esc(t("discord.yourChannels"))}</h4>
          <div class="discord-hooks" data-discord-list></div>
          <details class="discord-advanced">
            <summary>${esc(t("discord.advanced"))}</summary>
            <p class="settings-note">${esc(t("settings.discordHint"))}</p>
            <div class="discord-add">
              <label class="field"><span>${esc(t("settings.discordName"))}</span><input name="discordName" maxlength="60" autocomplete="off" spellcheck="false"/></label>
              <label class="field"><span>${esc(t("settings.discordUrl"))}</span><input name="discordUrl" autocomplete="off" spellcheck="false" placeholder="https://discord.com/api/webhooks/…"/></label>
              <button type="button" class="btn btn-ghost" data-discord-add>${icon("plus", 13)}<span>${esc(t("settings.discordAdd"))}</span></button>
            </div>
          </details>
        </section>
        <section class="settings-page" data-settings-page="music" ${settingsTab === "music" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.music"))}</h3>
        ${toggle("musicEnabled", musicOn(), t("settings.musicEnabled"), t("settings.musicHint"))}
        <p class="settings-note">${esc(t("settings.musicNote"))}</p>
        <label class="field inline"><span>${esc(t("settings.musicSpeed"))}</span>
          <div class="select-wrap"><select name="musicSpeed">${[0, 1000, 512, 256]
            .map((value) => {
              const text = value === 0 ? t("settings.musicSpeedOff") : value === 256 ? t("settings.musicSpeedGames") : value === 1000 ? "1 Mbit/s" : `${value} kbit/s`;
              return `<option value="${value}" ${musicSpeed() === value ? "selected" : ""}>${esc(text)}</option>`;
            })
            .join("")}</select></div></label>
        <p class="settings-note">${esc(t("settings.musicSpeedHint"))}</p>
          <div class="settings-group mp3-settings" data-settings-ignore>
            <h4 class="settings-group-title">${esc(t("settings.mp3"))}</h4>
            <div class="rec-folder">
              <span class="toggle-text"><strong>${esc(t("settings.mp3Folder"))}</strong><span data-mp3-root>…</span></span>
              <button type="button" class="btn btn-ghost" data-mp3-pick>${esc(t("settings.mp3Change"))}</button>
              <button type="button" class="btn btn-ghost" data-mp3-open>${esc(t("settings.mp3Open"))}</button>
            </div>
            <p class="settings-note">${esc(t("settings.mp3Hint"))}</p>
            <label class="field inline"><span>${esc(t("settings.mp3Quality"))}</span>
              <div class="select-wrap"><select name="mp3Quality">${[128, 192, 320]
                .map((value) => `<option value="${value}" ${musicMp3().quality === value ? "selected" : ""}>${value} kbit/s</option>`)
                .join("")}</select></div></label>
            <p class="settings-note">${esc(t("settings.mp3QualityHint"))}</p>
          </div>
          <div class="settings-group ov-settings" data-settings-ignore>
            <h4 class="settings-group-title">${esc(t("settings.overlay"))}</h4>
            ${toggle("overlayEnabled", musicOverlay().enabled, t("settings.overlayEnabled"), t("settings.overlayHint"))}
            <label class="field inline"><span>${esc(t("settings.overlayDesign"))}</span>
              <div class="select-wrap"><select name="overlayDesign">${(["bar", "card", "strip", "cover"] as const)
                .map((design) => `<option value="${design}" ${musicOverlay().design === design ? "selected" : ""}>${esc(t(`overlay.design.${design}`))}</option>`)
                .join("")}</select></div></label>
            <label class="field inline ov-opacity"><span>${esc(t("settings.overlayOpacity"))}</span>
              <span class="ov-opacity-input"><span class="lc-volume"><input type="range" class="lc-slider" name="overlayOpacity" min="20" max="100" step="5" value="${musicOverlay().opacity}" style="--p:${(musicOverlay().opacity - 20) / 80}"/></span><output></output></span></label>
            <div class="ov-settings-actions">
              <button type="button" class="btn" data-ov-move>${esc(t("settings.overlayMove"))}</button>
              <button type="button" class="btn btn-ghost" data-ov-reset>${esc(t("settings.overlayReset"))}</button>
            </div>
            <h4 class="settings-group-title ov-keys-title">${esc(t("settings.overlayKeys"))}</h4>
            <p class="settings-note">${esc(t("settings.overlayKeysHint"))}</p>
            <div class="rec-folder">
              <span class="toggle-text"><strong>${esc(t("settings.overlayKeyInteract"))}</strong></span>
              <button type="button" class="btn btn-ghost rec-key" data-ov-key="keyInteract">${esc(musicOverlay().keyInteract || t("settings.recBookmarkOff"))}</button>
              <button type="button" class="btn btn-ghost" data-ov-key-clear="keyInteract" ${musicOverlay().keyInteract ? "" : "hidden"}>${esc(t("settings.recBookmarkClear"))}</button>
            </div>
            <div class="rec-folder">
              <span class="toggle-text"><strong>${esc(t("settings.overlayKeyShow"))}</strong></span>
              <button type="button" class="btn btn-ghost rec-key" data-ov-key="keyShow">${esc(musicOverlay().keyShow || t("settings.recBookmarkOff"))}</button>
              <button type="button" class="btn btn-ghost" data-ov-key-clear="keyShow" ${musicOverlay().keyShow ? "" : "hidden"}>${esc(t("settings.recBookmarkClear"))}</button>
            </div>
            <div class="rec-folder">
              <span class="toggle-text"><strong>${esc(t("settings.overlayKeyToggle"))}</strong></span>
              <button type="button" class="btn btn-ghost rec-key" data-ov-key="keyToggle">${esc(musicOverlay().keyToggle || t("settings.recBookmarkOff"))}</button>
              <button type="button" class="btn btn-ghost" data-ov-key-clear="keyToggle" ${musicOverlay().keyToggle ? "" : "hidden"}>${esc(t("settings.recBookmarkClear"))}</button>
            </div>
            <div class="rec-folder">
              <span class="toggle-text"><strong>${esc(t("settings.overlayKeyNext"))}</strong></span>
              <button type="button" class="btn btn-ghost rec-key" data-ov-key="keyNext">${esc(musicOverlay().keyNext || t("settings.recBookmarkOff"))}</button>
              <button type="button" class="btn btn-ghost" data-ov-key-clear="keyNext" ${musicOverlay().keyNext ? "" : "hidden"}>${esc(t("settings.recBookmarkClear"))}</button>
            </div>
            <div class="rec-folder">
              <span class="toggle-text"><strong>${esc(t("settings.overlayKeyPrevious"))}</strong></span>
              <button type="button" class="btn btn-ghost rec-key" data-ov-key="keyPrevious">${esc(musicOverlay().keyPrevious || t("settings.recBookmarkOff"))}</button>
              <button type="button" class="btn btn-ghost" data-ov-key-clear="keyPrevious" ${musicOverlay().keyPrevious ? "" : "hidden"}>${esc(t("settings.recBookmarkClear"))}</button>
            </div>
            <div class="rec-folder">
              <span class="toggle-text"><strong>${esc(t("settings.overlayKeyVolumeUp"))}</strong></span>
              <button type="button" class="btn btn-ghost rec-key" data-ov-key="keyVolumeUp">${esc(musicOverlay().keyVolumeUp || t("settings.recBookmarkOff"))}</button>
              <button type="button" class="btn btn-ghost" data-ov-key-clear="keyVolumeUp" ${musicOverlay().keyVolumeUp ? "" : "hidden"}>${esc(t("settings.recBookmarkClear"))}</button>
            </div>
            <div class="rec-folder">
              <span class="toggle-text"><strong>${esc(t("settings.overlayKeyVolumeDown"))}</strong></span>
              <button type="button" class="btn btn-ghost rec-key" data-ov-key="keyVolumeDown">${esc(musicOverlay().keyVolumeDown || t("settings.recBookmarkOff"))}</button>
              <button type="button" class="btn btn-ghost" data-ov-key-clear="keyVolumeDown" ${musicOverlay().keyVolumeDown ? "" : "hidden"}>${esc(t("settings.recBookmarkClear"))}</button>
            </div>
            <p class="settings-note" data-key-caps hidden>${esc(t("settings.keyCaps"))}</p>
          </div>
          <div class="music-cache-row" data-settings-ignore>
            <span data-music-cache>${esc(t("settings.musicCovers", { size: "…" }))}</span>
            <button type="button" class="btn btn-ghost" data-music-clear>${esc(t("settings.musicClear"))}</button>
          </div>
        </section>
        <section class="settings-page" data-settings-page="experimental" ${settingsTab === "experimental" ? "" : "hidden"}>
          <h3 class="settings-page-title">${esc(t("settings.experimental"))}</h3>
        ${toggle("companion", experimentalOn(), t("settings.companion"), t("settings.companionHint"))}
        <p class="settings-note">${esc(t("settings.experimentalNote"))}</p>
          <div class="settings-group">
            <h4 class="settings-group-title">${esc(t("settings.buildApplyTitle"))}</h4>
            ${toggle("buildOpen", buildApplyPrefs().openOnChampSelect, t("settings.buildOpen"))}
            ${toggle("buildAutoRunes", buildApplyPrefs().autoRunes, t("settings.buildAutoRunes"), t("settings.buildAutoRunesHint"))}
            ${toggle("buildAutoSpells", buildApplyPrefs().autoSpells, t("settings.buildAutoSpells"), t("settings.buildAutoSpellsHint"))}
            ${toggle("buildAutoItems", buildApplyPrefs().autoItems, t("settings.buildAutoItems"), t("settings.buildAutoItemsHint"))}
          </div>
          <div class="settings-group ov-settings gov-settings" data-settings-ignore></div>
        </section>
        </div>
      </div>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("common.save"), value: "save", kind: "primary" },
    ],
    cancelValue: "cancel",
    confirmClose: async () => {
      if (!settingsDirty()) return "close";
      const answer = await modal({
        title: t("settings.unsavedTitle"),
        body: `<p class="hint">${esc(t("settings.unsavedText"))}</p>`,
        actions: [
          { label: t("settings.keepEditing"), value: "stay" },
          { label: t("settings.discard"), value: "close" },
          { label: t("common.save"), value: "save", kind: "primary" },
        ],
      });
      return answer === "close" || answer === "save" ? answer : "stay";
    },
    onOpen: (root) => {
      wireCompanionSettings(root);
      // Game modes: move a mode up or down the priority list.
      root.querySelector("[data-rec-modes]")?.addEventListener("click", (event) => {
        const button = (event.target as HTMLElement).closest<HTMLElement>("[data-mode-move]");
        const row = button?.closest<HTMLElement>(".rec-mode-row");
        if (!button || !row) return;
        event.preventDefault();
        const list = row.parentElement!;
        const rows = [...list.children];
        const index = rows.indexOf(row) + Number(button.dataset.modeMove);
        if (index < 0 || index >= rows.length) return;
        if (Number(button.dataset.modeMove) < 0) list.insertBefore(row, rows[index]);
        else list.insertBefore(rows[index], row);
        [...list.children].forEach((child, place) => {
          const rank = child.querySelector(".rec-mode-rank");
          if (rank) rank.textContent = String(place + 1);
        });
        $<HTMLInputElement>('[name="recModeOrder"]', root).value = [...list.children].map((child) => (child as HTMLElement).dataset.mode).join(",");
      });
      // Unsaved changes: the form compared with how it opened. Save only when something changed.
      const snapshot = () =>
        JSON.stringify([
          [...root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(".modal-body input, .modal-body select, .modal-body textarea")].filter((field) => !field.closest("[data-settings-ignore]")).map((field) =>
            field instanceof HTMLInputElement && (field.type === "checkbox" || field.type === "radio") ? `${field.name}=${field.value}:${field.checked}` : `${field.name}=${field.value}`,
          ),
          [...root.querySelectorAll<HTMLElement>("[data-rec-group] [aria-pressed='true']")].map((button) => button.dataset.recOption),
        ]);
      let baseline = snapshot();
      const saveButton = root.querySelector<HTMLButtonElement>('.modal-foot [data-value="save"]');
      const refresh = () => {
        if (saveButton) saveButton.disabled = snapshot() === baseline;
      };
      settingsDirty = () => snapshot() !== baseline;
      for (const name of ["input", "change", "click"]) root.addEventListener(name, () => requestAnimationFrame(refresh));
      refresh();
      // Music: saved cover pictures (cleared at once, not by Save).
      const musicCache = root.querySelector<HTMLElement>("[data-music-cache]");
      const showCache = (info: { bytes: number }) => {
        if (musicCache) musicCache.textContent = t("settings.musicCovers", { size: `${(info.bytes / 1048576).toFixed(1)} MB` });
      };
      void api.musicCache().then(showCache).catch(() => undefined);
      root.querySelector("[data-music-clear]")?.addEventListener("click", () => void api.musicClearCache().then(showCache).catch(() => undefined));
      // Discord webhooks: saved at once (not by the Save button).
      const hookList = $("[data-discord-list]", root);
      const showHooks = (hooks: DiscordWebhook[]) => {
        hookList.innerHTML = hooks.length
          ? hooks
              .map(
                (hook) =>
                  `<div class="discord-hook" data-discord-hook="${esc(hook.id)}"><strong>${esc(hook.name)}</strong><span>${esc(hook.hint)}</span><button type="button" class="btn btn-ghost" data-discord-rename>${esc(t("rec.rename"))}</button><button type="button" class="btn btn-ghost" data-discord-remove="${esc(hook.id)}">${esc(t("settings.discordRemove"))}</button></div>`,
              )
              .join("")
          : `<p class="hint">${esc(t("settings.discordNone"))}</p>`;
      };
      void api.discordWebhooks().then(showHooks).catch(() => showHooks([]));
      // Connect a channel through Discord's own page (the list updates when it is done).
      wireDiscordConnect(root, $("[data-discord-connect-box]", root), (hooks) => showHooks(hooks));
      // Rename in place: the name becomes a field, Enter or Save keeps it, Esc or Cancel goes back.
      const startRename = (row: HTMLElement) => {
        const label = $("strong", row);
        const old = label.textContent ?? "";
        row.classList.add("editing");
        row.innerHTML = `<input name="discordRename" maxlength="60" autocomplete="off" spellcheck="false"/><button type="button" class="btn btn-ghost" data-discord-rename-save>${esc(t("common.save"))}</button><button type="button" class="btn btn-ghost" data-discord-rename-cancel>${esc(t("common.cancel"))}</button>`;
        const input = $<HTMLInputElement>("input", row);
        input.value = old;
        input.focus();
        input.select();
      };
      const saveRename = (row: HTMLElement) => {
        const name = $<HTMLInputElement>("input", row).value;
        void api
          .renameDiscordWebhook(row.dataset.discordHook ?? "", name)
          .then(showHooks)
          .catch((error) => toast("error", t("rec.rename"), describeError(error)));
      };
      const cancelRename = () => void api.discordWebhooks().then(showHooks).catch(() => showHooks([]));
      // Window capture runs before the dialog's own Esc handler, so Esc only leaves the field.
      const renameKeys = (event: KeyboardEvent) => {
        if (!root.isConnected) return window.removeEventListener("keydown", renameKeys, true);
        const input = document.activeElement;
        if (!(input instanceof HTMLInputElement) || input.name !== "discordRename") return;
        const row = input.closest<HTMLElement>("[data-discord-hook]");
        if (!row) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopImmediatePropagation();
          cancelRename();
        } else if (event.key === "Enter") {
          event.preventDefault();
          saveRename(row);
        }
      };
      window.addEventListener("keydown", renameKeys, true);
      // MP3 files: saved at once.
      const mp3Box = root.querySelector<HTMLElement>(".mp3-settings");
      if (mp3Box) {
        const showRoot = () => void api.musicMp3Root().then((path) => ($("[data-mp3-root]", mp3Box).textContent = path)).catch(() => undefined);
        showRoot();
        mp3Box.addEventListener("click", (event) => {
          const target = event.target as HTMLElement;
          if (target.closest("[data-mp3-open]")) void api.openMusicFolder("").catch((error) => toast("error", describeError(error)));
          if (target.closest("[data-mp3-pick]")) {
            void (async () => {
              const folder = await api.pickMusicFolder(t("settings.mp3Folder")).catch(() => null);
              if (!folder) return;
              await setMusicMp3(folder, musicMp3().quality).catch((error) => toast("error", describeError(error)));
              showRoot();
            })();
          }
        });
        mp3Box.addEventListener("change", (event) => {
          const field = event.target as HTMLSelectElement;
          if (field.name === "mp3Quality") void setMusicMp3(musicMp3().folder, Number(field.value)).catch((error) => toast("error", describeError(error)));
        });
      }
      showSettingsTab(root, settingsTab, false);
      root.querySelector<HTMLElement>(".settings-pages")?.addEventListener("scroll", () => followSettingsScroll(root), { passive: true });
      // Theme: the background is chosen and tuned here and applies at once (kept in localStorage, not by Save).
      root.querySelector<HTMLElement>("[data-theme-design]")?.addEventListener("click", (event) => {
        const pick = (event.target as HTMLElement).closest<HTMLElement>("[data-tone-pick]");
        if (pick) {
          setTone(pick.dataset.tonePick as Tone);
          root.querySelectorAll<HTMLElement>("[data-tone-pick]").forEach((other) => other.setAttribute("aria-pressed", String(other === pick)));
          return;
        }
        const tile = (event.target as HTMLElement).closest<HTMLElement>("[data-design-pick]");
        if (!tile) return;
        setDesign(tile.dataset.designPick as Design);
        root.querySelectorAll<HTMLElement>("[data-design-pick]").forEach((other) => other.setAttribute("aria-checked", String(other === tile)));
        root.querySelector<HTMLElement>("[data-design-tone]")!.hidden = design() !== "clean";
      });
      wireCursorSettings(root);
      const themeBox = root.querySelector<HTMLElement>("[data-theme-bg]");
      if (themeBox) {
        const range = themeBox.querySelector<HTMLInputElement>('[name="themeOpacity"]')!;
        const output = themeBox.querySelector<HTMLElement>("output")!;
        const reset = themeBox.querySelector<HTMLButtonElement>("[data-theme-reset]")!;
        const showTheme = () => {
          const prefs = readBackground();
          themeBox.querySelectorAll<HTMLElement>(".theme-tile").forEach((tile) => tile.setAttribute("aria-checked", String(tile.dataset.bg === prefs.id)));
          const none = prefs.id === "none";
          const value = opacityOf(prefs);
          range.disabled = none;
          reset.disabled = none || prefs.opacity[prefs.id] === undefined;
          range.closest(".lc-volume")?.classList.toggle("is-off", none);
          range.value = String(value);
          range.style.setProperty("--p", String((value - OPACITY_MIN) / (OPACITY_MAX - OPACITY_MIN)));
          if (none) output.textContent = "";
          else rollTo(output, `${value} %`);
        };
        themeBox.addEventListener("click", (event) => {
          const target = event.target as HTMLElement;
          const tile = target.closest<HTMLElement>(".theme-tile");
          if (tile) void import("./backdrop").then((m) => { m.setBackground(tile.dataset.bg as BackgroundId); showTheme(); });
          else if (target.closest("[data-theme-reset]")) void import("./backdrop").then((m) => { m.resetBackgroundOpacity(); showTheme(); });
        });
        range.addEventListener("input", () => {
          void import("./backdrop").then((m) => { m.setBackgroundOpacity(Number(range.value)); showTheme(); });
        });
        showTheme();
      }
      void wireGameOverlaySettings(root, () => root.querySelector<HTMLInputElement>('[name="companion"]')?.checked ?? experimentalOn());
      // Music overlay: saved at once; a key is set by clicking its keycap, then pressing the key.
      const overlayBox = root.querySelector<HTMLElement>(".ov-settings");
      let overlayKey = "";
      type OverlayKey = "keyInteract" | "keyShow" | "keyToggle" | "keyNext" | "keyPrevious" | "keyVolumeUp" | "keyVolumeDown";
      const showOverlay = () => {
        if (!overlayBox) return;
        const saved = musicOverlay();
        overlayBox.querySelectorAll<HTMLButtonElement>("[data-ov-key]").forEach((button) => {
          const field = button.dataset.ovKey as OverlayKey;
          const capturing = overlayKey === field;
          button.textContent = capturing ? t("gs.pressKey") : saved[field] || t("settings.recBookmarkOff");
          button.classList.toggle("is-capturing", capturing);
        });
        overlayBox.querySelectorAll<HTMLButtonElement>("[data-ov-key-clear]").forEach((button) => (button.hidden = !saved[button.dataset.ovKeyClear as OverlayKey]));
        capsHint(overlayBox, Object.values(musicKeys()));
        overlayBox.querySelectorAll<HTMLButtonElement>("[data-ov-move], [data-ov-reset]").forEach((button) => (button.disabled = !saved.enabled || !musicOn()));
        const output = overlayBox.querySelector("output");
        const range = overlayBox.querySelector<HTMLInputElement>('[name="overlayOpacity"]');
        if (output && range) rollTo(output, `${range.value} %`);
        if (range) range.style.setProperty("--p", String((Number(range.value) - Number(range.min)) / (Number(range.max) - Number(range.min))));
      };
      const musicKeys = (): Record<string, string> => {
        const { keyInteract, keyShow, keyToggle, keyNext, keyPrevious, keyVolumeUp, keyVolumeDown } = musicOverlay();
        return { keyInteract, keyShow, keyToggle, keyNext, keyPrevious, keyVolumeUp, keyVolumeDown };
      };
      claimKeys("music", musicKeys);
      const saveOverlay = async (change: Partial<ReturnType<typeof musicOverlay>>) => {
        try {
          await setMusicOverlay({ ...musicOverlay(), ...change });
        } catch (error) {
          toast("error", describeError(error));
        }
        showOverlay();
      };
      const overlayKeys = (event: KeyboardEvent) => {
        if (!root.isConnected) return window.removeEventListener("keydown", overlayKeys, true);
        if (!overlayKey) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.key === "Escape") {
          overlayKey = "";
          return showOverlay();
        }
        const name = bookmarkKeyName(event);
        if (!name) return;
        const field = overlayKey as OverlayKey;
        overlayKey = "";
        if (!acceptKey("music", field, name)) return showOverlay();
        void saveOverlay({ [field]: name });
      };
      if (overlayBox) {
        window.addEventListener("keydown", overlayKeys, true);
        overlayBox.addEventListener("click", (event) => {
          const target = event.target as HTMLElement;
          const key = target.closest<HTMLElement>("[data-ov-key]");
          const clear = target.closest<HTMLElement>("[data-ov-key-clear]");
          if (key) {
            overlayKey = overlayKey === key.dataset.ovKey ? "" : (key.dataset.ovKey ?? "");
            showOverlay();
          } else if (clear) {
            overlayKey = "";
            void saveOverlay({ [clear.dataset.ovKeyClear as OverlayKey]: "" });
          } else if (target.closest("[data-ov-move]")) void api.overlayUnlock(true);
          else if (target.closest("[data-ov-reset]")) void api.overlayReset();
        });
        overlayBox.addEventListener("input", (event) => {
          if ((event.target as HTMLElement).matches('[name="overlayOpacity"]')) showOverlay();
        });
        overlayBox.addEventListener("change", (event) => {
          const field = event.target as HTMLInputElement | HTMLSelectElement;
          if (field.name === "overlayEnabled") void saveOverlay({ enabled: (field as HTMLInputElement).checked });
          if (field.name === "overlayDesign") void saveOverlay({ design: field.value as ReturnType<typeof musicOverlay>["design"] });
          if (field.name === "overlayOpacity") void saveOverlay({ opacity: Number(field.value) });
        });
        showOverlay();
      }
      // Bookmark key: click the keycap, then press the key (Esc cancels).
      const keyButton = root.querySelector<HTMLButtonElement>("[data-rec-key]");
      const keyInput = root.querySelector<HTMLInputElement>('[name="recBookmarkKey"]');
      const keyClear = root.querySelector<HTMLButtonElement>("[data-rec-key-clear]");
      let capturingKey = false;
      claimKeys("bookmark", () => ({ key: keyInput?.value ?? "" }));
      const showKey = () => {
        if (!keyButton || !keyInput) return;
        capsHint(keyButton.closest(".settings-group"), [keyInput.value]);
        keyButton.textContent = capturingKey ? t("gs.pressKey") : keyInput.value || t("settings.recBookmarkOff");
        keyButton.classList.toggle("is-capturing", capturingKey);
        if (keyClear) keyClear.hidden = !keyInput.value;
      };
      const setKey = (value: string) => {
        if (keyInput) keyInput.value = value;
        capturingKey = false;
        showKey();
        root.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const captureKey = (event: KeyboardEvent) => {
        if (!root.isConnected) return window.removeEventListener("keydown", captureKey, true);
        if (!capturingKey) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.key === "Escape") {
          capturingKey = false;
          return showKey();
        }
        const name = bookmarkKeyName(event);
        if (!name) return;
        if (!acceptKey("bookmark", "key", name)) {
          capturingKey = false;
          return showKey();
        }
        setKey(name);
      };
      window.addEventListener("keydown", captureKey, true);
      keyButton?.addEventListener("click", () => {
        capturingKey = !capturingKey;
        showKey();
      });
      keyClear?.addEventListener("click", () => setKey(""));
      root.addEventListener("click", (event) => {
        const target = event.target as HTMLElement;
        const hookRow = target.closest<HTMLElement>("[data-discord-hook]");
        if (hookRow && target.closest("[data-discord-rename]")) startRename(hookRow);
        if (hookRow && target.closest("[data-discord-rename-save]")) saveRename(hookRow);
        if (target.closest("[data-discord-rename-cancel]")) cancelRename();
        const removeId = target.closest<HTMLElement>("[data-discord-remove]")?.dataset.discordRemove;
        if (removeId) void api.removeDiscordWebhook(removeId).then(showHooks).catch((error) => toast("error", t("toast.settingsFailed"), describeError(error)));
        if (target.closest("[data-discord-add]")) {
          const name = $<HTMLInputElement>('[name="discordName"]', root);
          const url = $<HTMLInputElement>('[name="discordUrl"]', root);
          void api
            .addDiscordWebhook(name.value, url.value)
            .then((hooks) => {
              showHooks(hooks);
              name.value = "";
              url.value = "";
              toast("success", t("settings.discordAdded"));
            })
            .catch((error) => toast("error", t("settings.discordAdd"), describeError(error)));
        }
      });
      // Microphone row: the device and its gate in one line; Set up opens the microphone window.
      const micSummaryText = () => {
        const summary = root.querySelector("[data-mic-summary]");
        if (summary) summary.textContent = micSummary(mic, microphones);
      };
      void api
        .microphones()
        .then((devices) => {
          microphones = devices;
          micSummaryText();
        })
        .catch(() => micSummaryText());
      root.addEventListener("click", (event) => {
        if (!(event.target as HTMLElement).closest("[data-rec-mic-setup]")) return;
        void openMicrophone(mic, microphones).then((next) => {
          Object.assign(mic, next);
          micSummaryText();
        });
      });
      const interval = $<HTMLInputElement>('[name="intervalMinutes"]', root);
      const autoRefresh = $<HTMLInputElement>('[name="autoRefresh"]', root);
      const launchGame = $<HTMLInputElement>('[name="launchGame"]', root);
      const sync = () => {
        root.querySelectorAll<HTMLElement>("[data-interval]").forEach((button) => button.classList.toggle("active", button.dataset.interval === interval.value));
        root.querySelector(".interval-row")?.classList.toggle("disabled", !autoRefresh.checked);
        const riot = $<HTMLInputElement>('[name="loginMethod"][value="riot"]', root).checked;
        launchGame.disabled = !riot;
        launchGame.closest(".toggle-row")?.classList.toggle("disabled", !riot);
      };
      root.addEventListener("click", (event) => {
        const tab = (event.target as HTMLElement).closest<HTMLElement>("[data-settings-tab]")?.dataset.settingsTab;
        if (tab) {
          settingsTab = tab;
          showSettingsTab(root, tab, true);
        }
        const check = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-check-update]");
        if (check) void checkUpdateNow(check, $(".update-result", root));
        if ((event.target as HTMLElement).closest("[data-whats-new]")) {
          void openChangelog({ current: ($("#version").textContent ?? "").replace(/^v/, ""), upcoming: availableRelease(), install: installUpdate });
        }
        const sharedCheck = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-shared-check]");
        if (sharedCheck) void checkSharedPasswords(root, sharedCheck);
        const tool = (event.target as HTMLElement).closest<HTMLElement>("[data-tool]")?.dataset.tool;
        if (tool === "import") void importData();
        if (tool === "export") void exportData();
        if (tool === "logs") void guard(() => api.openLogsFolder(), "toast.logsFailed");
        if (tool === "shortcuts") showShortcuts();
        if (tool === "guide") void showGuide();
        const option = (event.target as HTMLElement).closest<HTMLElement>("[data-rec-option]");
        if (option) {
          option.parentElement?.querySelectorAll<HTMLElement>("[data-rec-option]").forEach((button) => button.setAttribute("aria-pressed", String(button === option)));
          root.querySelector<HTMLElement>("[data-rec-custom]")!.hidden = recorderChoice(root, "preset") !== "custom";
          const moments = root.querySelector<HTMLElement>("[data-rec-moments]");
          if (moments) moments.hidden = recorderChoice(root, "keep") !== "moments";
        }
        if ((event.target as HTMLElement).closest("[data-rec-browse]")) {
          void (async () => {
            const folder = await api.pickRecordingsFolder(t("settings.recFolder"));
            if (!folder) return;
            // Saved at once, then the recordings of the old folder can follow (asked only when it has some).
            const before = recorderRoot;
            const saved = await guard(() => api.setRecordingsFolder(folder), "toast.settingsFailed");
            if (!saved.ok) return;
            recorderFolder = saved.value.folder;
            recorderRoot = saved.value.root;
            $("[data-rec-folder]", root).textContent = saved.value.root;
            const asked = saved.value.root !== before && (await offerRecordingsMove(before, true));
            if (!asked) toast("success", t("settings.saved"), saved.value.root);
          })().catch((error) => toast("error", t("toast.openFailed"), String(error)));
        }
        if ((event.target as HTMLElement).closest("[data-rec-bring]")) {
          void api.pickRecordingsFolder(t("move.bring")).then((folder) => {
            if (folder) void offerRecordingsMove(folder);
          }).catch((error) => toast("error", t("toast.openFailed"), String(error)));
        }
        const preset = (event.target as HTMLElement).closest<HTMLElement>("[data-interval]");
        if (preset) {
          interval.value = preset.dataset.interval ?? "30";
          sync();
        }
      });
      root.addEventListener("input", sync);
      root.addEventListener("change", sync);
      sync();
    },
    onSubmit: async (value, root) => {
      if (value !== "save") return true;
      const checked = (name: string) => $<HTMLInputElement>(`[name="${name}"]`, root).checked;
      const minutes = Math.round(Number($<HTMLInputElement>('[name="intervalMinutes"]', root).value) || 30);
      const saved = await guard(
        () =>
          api.updateSettings({
            autoRefresh: checked("autoRefresh"),
            intervalMinutes: Math.min(1440, Math.max(5, minutes)),
            startMinimized: checked("startMinimized"),
            launchAtStartup: checked("launchAtStartup"),
            loginMethod: $<HTMLInputElement>('[name="loginMethod"]:checked', root).value as Settings["loginMethod"],
            launchGame: checked("launchGame"),
            autoUpdate: checked("autoUpdate"),
            uiScale: Number($<HTMLSelectElement>('[name="uiScale"]', root).value),
            rpPerEuro: Math.min(500, Math.max(50, Math.round(Number($<HTMLInputElement>('[name="rpPerEuro"]', root).value) || 125))),
            passwordAgeDays: Number($<HTMLSelectElement>('[name="passwordAgeDays"]', root).value),
          }),
        "toast.settingsFailed",
      );
      if (!saved.ok) return false;
      const companion = await guard(() => setExperimental(checked("companion")), "toast.settingsFailed");
      if (!companion.ok) return false;
      const buildApply = await guard(
        () => setBuildApplyPrefs({ openOnChampSelect: checked("buildOpen"), autoRunes: checked("buildAutoRunes"), autoSpells: checked("buildAutoSpells"), autoItems: checked("buildAutoItems") }),
        "toast.settingsFailed",
      );
      if (!buildApply.ok) return false;
      const music = await guard(() => setMusicEnabled(checked("musicEnabled"), Number($<HTMLSelectElement>('[name="musicSpeed"]', root).value)), "toast.settingsFailed");
      if (!music.ok) return false;
      const recorderPrefs: RecorderPrefs = {
        enabled: checked("recEnabled"),
        folder: recorderFolder,
        preset: recorderChoice(root, "preset") as RecorderPrefs["preset"],
        height: Number($<HTMLSelectElement>('[name="recHeight"]', root).value),
        fps: Number($<HTMLSelectElement>('[name="recFps"]', root).value),
        bitrate: Math.min(100, Math.max(1, Math.round(Number($<HTMLInputElement>('[name="recBitrate"]', root).value) || 6))),
        encoder: recorderChoice(root, "encoder") as RecorderPrefs["encoder"],
        capture: recorderChoice(root, "capture") as RecorderPrefs["capture"],
        gameAudio: checked("recGameAudio"),
        microphone: checked("recMic"),
        discord: checked("recDiscord"),
        music: root.querySelector('[name="recMusic"]') ? checked("recMusic") : recorder.music,
        micDevice: mic.device,
        micGates: mic.gates,
        diskLimitGb: Math.min(100000, Math.max(0, Math.round(Number($<HTMLInputElement>('[name="recLimit"]', root).value) || 0))),
        champSelect: checked("recChampSelect"),
        postGame: checked("recPostGame"),
        cursor: checked("recCursor"),
        autoHighlights: checked("recAutoHighlights"),
        teamView: checked("recTeamView"),
        replayWatch: checked("recReplayWatch"),
        bookmarkKey: $<HTMLInputElement>('[name="recBookmarkKey"]', root).value,
        bookmarkBefore: Math.min(600, Math.max(1, Math.round(Number($<HTMLInputElement>('[name="recBookmarkBefore"]', root).value) || 60))),
        bookmarkAfter: Math.min(300, Math.max(0, Math.round(Number($<HTMLInputElement>('[name="recBookmarkAfter"]', root).value) || 0))),
        bookmarkSound: checked("recBookmarkSound"),
        keep: recorderChoice(root, "keep") === "moments" ? "moments" : "full",
        momentLead: Math.min(120, Math.max(1, Math.round(Number($<HTMLInputElement>('[name="recMomentLead"]', root).value) || 8))),
        momentTail: Math.min(120, Math.max(1, Math.round(Number($<HTMLInputElement>('[name="recMomentTail"]', root).value) || 4))),
        momentMultiLead: Math.min(120, Math.max(1, Math.round(Number($<HTMLInputElement>('[name="recMomentMulti"]', root).value) || 12))),
        modes: $<HTMLInputElement>('[name="recModeOrder"]', root)
          .value.split(",")
          .filter(Boolean)
          .map((key) => ({
            key,
            record: checked(`mode-rec-${key}`),
            keepHours: Number(root.querySelector<HTMLSelectElement>(`[name="mode-keep-${key}"]`)?.value ?? 0),
          })),
        codec: (recorderChoice(root, "codec") || "h264") as RecorderPrefs["codec"],
        rate: (recorderChoice(root, "rate") || "variable") as RecorderPrefs["rate"],
      };
      const recorderSaved = await guard(() => api.setRecorderPrefs(recorderPrefs), "toast.settingsFailed");
      if (!recorderSaved.ok) return false;
      if (checked("recKeepReplays") !== keepReplays) await api.replaySetKeep(checked("recKeepReplays")).catch(() => undefined);
      // The folder changed: the recordings of the old one can follow.
      if (recorderSaved.value.root !== recorderRoot) {
        const before = recorderRoot;
        window.setTimeout(() => void offerRecordingsMove(before, true), 350);
      }
      state.settings = saved.value;
      render();
      const language = $<HTMLSelectElement>('[name="language"]', root).value as Lang;
      if (language !== lang() && !(await changeLanguage(language))) return false;
      toast("success", t("settings.saved"));
      return true;
    },
  });
}

// ---------------------------------------------------------------- add drawer

function openAddDrawer(tab: "single" | "multi" = "single"): void {
  if (document.querySelector(".drawer-overlay")) return;
  const regionOptions = state.regions
    .map((region) => `<option${region === lastRegion() ? " selected" : ""}>${esc(region)}</option>`)
    .join("");
  const overlay = fragment(`
    <div class="drawer-overlay">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="${esc(t("add.title"))}">
        <header class="drawer-head">
          <div>
            <h2>${t("add.title")}</h2>
            <p>${t("add.subtitle")}</p>
          </div>
          <button class="icon-btn" data-close aria-label="${esc(t("common.close"))}">${icon("x")}</button>
        </header>
        <div class="tabs" role="tablist">
          <span class="tab-pill"></span>
          <button role="tab" data-tab="single">${t("add.tabSingle")}</button>
          <button role="tab" data-tab="multi">${t("add.tabMulti")}</button>
        </div>
        <div class="tab-panels">
          <form class="tab-panel" data-panel="single" novalidate>
            <label class="field"><span>${t("add.accountId")}</span>
              <input name="accountId" autocomplete="off" spellcheck="false" placeholder="${esc(t("add.accountIdPh"))}" /></label>
            <label class="field"><span>${t("edit.riotId")} <em>${t("add.optional")}</em></span>
              <input name="name" autocomplete="off" spellcheck="false" placeholder="${esc(t("add.riotIdPh"))}" /></label>
            <div class="field-row">
              <label class="field"><span>${t("add.region")}</span><div class="select-wrap full"><select name="region">${regionOptions}</select></div></label>
            </div>
            <label class="field"><span>${t("add.password")}</span>
              <div class="password">
                <input name="password" type="password" autocomplete="new-password" />
                <button type="button" class="icon-btn" data-reveal aria-label="${esc(t("add.show"))}" data-tooltip="${esc(t("add.show"))}">${icon("eye", 15)}</button>
              </div></label>
            <label class="field"><span>${t("edit.description")} <em>${t("add.optional")}</em></span>
              <input name="description" autocomplete="off" placeholder="${esc(t("edit.descriptionPh"))}" /></label>
            <label class="field"><span>${t("edit.locale")}</span>
              <div class="select-wrap full"><select name="locale">${localeOptionsHtml(lastLocale())}</select></div></label>
            <label class="toggle-row" data-vn-only hidden>
              <span class="toggle-text"><strong>${esc(t("vn.skip"))}</strong><span>${esc(t("vn.skipHint"))}</span></span>
              <input type="checkbox" name="skipProfileUpdate"/>
              <span class="switch"></span>
            </label>
            <button class="btn btn-primary btn-block" type="submit">${icon("plus")} ${t("add.submit")}</button>
          </form>
          <form class="tab-panel" data-panel="multi" novalidate>
            <label class="field"><span>${t("add.multiLabel")}</span>
              <textarea name="text" rows="9" spellcheck="false" placeholder="${esc(t("add.multiPh")).replace(/\n/g, "&#10;")}"></textarea></label>
            <p class="hint">${t("add.multiHint", { format: "<code>AccountID--Name#TAG--password</code>", short: "<code>AccountID--password</code>", dash: "<code>--</code>", one: "<code>-</code>" })} <span class="multi-count"></span></p>
            <label class="field"><span>${t("add.multiRegion")}</span><div class="select-wrap full"><select name="region">${regionOptions}</select></div></label>
            <label class="field"><span>${t("edit.locale")}</span>
              <div class="select-wrap full"><select name="locale">${localeOptionsHtml(lastLocale())}</select></div></label>
            <button class="btn btn-primary btn-block" type="submit">${icon("users")} ${t("add.multiSubmit")}</button>
          </form>
        </div>
      </aside>
    </div>`);
  $("#drawer-root").append(overlay);
  const drawer = $(".drawer", overlay);

  const setTab = (name: string) => {
    drawer.dataset.tab = name;
    drawer.querySelectorAll<HTMLElement>("[data-tab]").forEach((button) => {
      button.setAttribute("aria-selected", String(button.dataset.tab === name));
    });
    drawer.querySelector<HTMLInputElement>(`[data-panel="${name}"] input, [data-panel="${name}"] textarea`)?.focus();
  };
  setTab(tab);
  drawer.querySelectorAll<HTMLElement>("[data-tab]").forEach((button) => {
    button.addEventListener("click", () => setTab(button.dataset.tab ?? "single"));
  });

  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    void leave(overlay, "drawer-out");
  };
  const onKey = (event: KeyboardEvent) => {
    // A modal opened from the drawer (the zh_CN language prompt) owns Escape
    // while it is up; closing the drawer underneath it would discard the form.
    if (event.key === "Escape" && !document.querySelector("#modal-root .modal")) {
      event.stopPropagation();
      close();
    }
  };
  document.addEventListener("keydown", onKey, true);
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) close();
  });
  $("[data-close]", overlay).addEventListener("click", close);

  wireReveal(overlay);
  // Both panels carry their own language select; each needs its own listener.
  overlay.querySelectorAll<HTMLSelectElement>('select[name="locale"]').forEach(wireHomeFix);
  wireVnToggle(overlay);

  const textarea = $<HTMLTextAreaElement>("textarea", overlay);
  const counter = $(".multi-count", overlay);
  const updateMultiCount = () => {
    const lines = textarea.value.split("\n").filter((line) => line.trim());
    const valid = lines.filter((line) => parseAccountLine(line));
    counter.textContent = lines.length ? t("add.multiCount", { valid: valid.length, total: lines.length }) : "";
  };
  textarea.addEventListener("input", updateMultiCount);

  const single = $<HTMLFormElement>('[data-panel="single"]', overlay);
  single.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(single);
    const value = (name: string) => String(data.get(name) ?? "");
    const missing = ["accountId", "password"].filter((name) => !value(name).trim());
    single.querySelectorAll("input").forEach((input) => input.classList.toggle("invalid", missing.includes(input.name)));
    if (missing.length) {
      shake(drawer);
      return;
    }
    const button = $<HTMLButtonElement>('button[type="submit"]', single);
    button.disabled = true;
    rememberRegion(value("region"));
    rememberLocale(value("locale"));
    const added = await guard(
      () =>
        api.addAccount({
          accountId: value("accountId"),
          name: value("name"),
          region: value("region"),
          password: value("password"),
          description: value("description"),
          locale: value("locale") || null,
          skipProfileUpdate: single.querySelector<HTMLInputElement>('[name="skipProfileUpdate"]')?.checked ?? false,
        }),
      "toast.addFailed",
    );
    button.disabled = false;
    if (!added.ok) return;
    upsert(added.value);
    state.selected = keyId(keyOf(added.value));
    render();
    single.reset();
    $<HTMLSelectElement>('[name="region"]', single).value = lastRegion();
    $<HTMLInputElement>('[name="accountId"]', single).focus();
    toast("success", t("toast.added"), added.value.name ? t("toast.addedText", { name: added.value.name }) : added.value.accountId);
  });

  const multi = $<HTMLFormElement>('[data-panel="multi"]', overlay);
  multi.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $<HTMLButtonElement>('button[type="submit"]', multi);
    if (button.disabled) return;
    const data = new FormData(multi);
    const text = String(data.get("text") ?? "");
    const region = String(data.get("region") ?? "");
    const locale = String(data.get("locale") ?? "");
    if (!text.trim()) {
      shake(drawer);
      return;
    }
    rememberRegion(region);
    const regionSelect = $<HTMLSelectElement>('[name="region"]', multi);
    button.disabled = true;
    textarea.readOnly = true;
    regionSelect.disabled = true;
    try {
      const response = await guard(() => api.multiAdd(text, region, locale || null), "toast.multiFailed");
      if (!response.ok) return;
      const result = response.value;
      const lines = text.split("\n");
      textarea.value = result.skippedLines.map((index) => lines[index]).join("\n");
      updateMultiCount();
      state.accounts = await api.listAccounts();
      render();
      const skipped = result.skippedLines.length;
      toast(
        result.added ? "success" : "info",
        t("toast.multiAdded", { count: result.added }),
        skipped ? t("toast.multiSkipped", { count: skipped }) : "",
      );
      if (result.added && !skipped) close();
      else textarea.focus();
    } finally {
      button.disabled = false;
      textarea.readOnly = false;
      regionSelect.disabled = false;
    }
  });
}

function shake(element: HTMLElement): void {
  element.classList.remove("shake");
  void element.offsetWidth;
  element.classList.add("shake");
}

function lastRegion(): string {
  try {
    return localStorage.getItem("leagueaccounts.region") ?? "EUW";
  } catch {
    return "EUW";
  }
}

function rememberRegion(region: string): void {
  try {
    localStorage.setItem("leagueaccounts.region", region);
  } catch {
    // Non-essential.
  }
}

/** Last language picked in the add drawer, so adding several accounts is quick. */
function lastLocale(): string | null {
  try {
    return localStorage.getItem("leagueaccounts.locale") || null;
  } catch {
    return null;
  }
}

function rememberLocale(locale: string): void {
  try {
    if (locale) localStorage.setItem("leagueaccounts.locale", locale);
    else localStorage.removeItem("leagueaccounts.locale");
  } catch {
    // Non-essential.
  }
}

// ---------------------------------------------------------------- side actions

async function exportData(): Promise<void> {
  const answer = await modal({
    title: t("export.title"),
    body: `<div class="warning">${icon("alert", 18)}<p>${t("export.warning")}</p></div>`,
    actions: [
      // The warning is about exporting plaintext passwords, so the highlighted
      // choice is the one that keeps them on the machine.
      { label: t("common.cancel"), value: "cancel", kind: "primary" },
      { label: t("export.confirm"), value: "export" },
    ],
  });
  if (answer !== "export") return;
  const path = await guard(() => api.exportData(t("export.dialog")), "toast.exportFailed");
  if (path.ok && path.value) toast("success", t("toast.exported"), path.value, 4500);
}

/** The short App pages: the Clean design shows them together as one board, its tabs jump to their section. */
const SETTINGS_BOARD = ["general", "updates", "login", "refresh", "value", "notifications", "backup", "tools"];
let settingsJumpAt = 0;

function markSettingsTab(root: HTMLElement, tab: string): void {
  root.querySelectorAll<HTMLElement>("[data-settings-tab]").forEach((button) => button.setAttribute("aria-selected", String(button.dataset.settingsTab === tab)));
}

function showSettingsTab(root: HTMLElement, tab: string, animate: boolean): void {
  const board = design() === "clean" && SETTINGS_BOARD.includes(tab);
  const pages = root.querySelector<HTMLElement>(".settings-pages")!;
  markSettingsTab(root, tab);
  root.querySelectorAll<HTMLElement>("[data-settings-page]").forEach((page) => {
    const name = page.dataset.settingsPage ?? "";
    page.hidden = board ? !SETTINGS_BOARD.includes(name) : name !== tab;
    page.classList.remove("is-target");
  });
  pages.classList.toggle("is-board", board);
  root.classList.toggle("theme-peek", tab === "theme");
  if (!board) {
    pages.scrollTop = 0;
    return;
  }
  const section = root.querySelector<HTMLElement>(`[data-settings-page="${tab}"]`);
  if (!section) return;
  settingsJumpAt = performance.now();
  const top = tab === SETTINGS_BOARD[0] ? 0 : section.offsetTop - pages.offsetTop - 14;
  pages.scrollTo({ top, behavior: animate ? "smooth" : "auto" });
  if (animate) {
    void section.offsetWidth;
    section.classList.add("is-target");
  }
}

/** On the board the tab of the section being read is the marked one. */
function followSettingsScroll(root: HTMLElement): void {
  const pages = root.querySelector<HTMLElement>(".settings-pages")!;
  if (!pages.classList.contains("is-board") || performance.now() - settingsJumpAt < 700) return;
  let current = SETTINGS_BOARD[0];
  let best = -Infinity;
  root.querySelectorAll<HTMLElement>("[data-settings-page]:not([hidden])").forEach((page) => {
    const top = page.offsetTop - pages.offsetTop - pages.scrollTop;
    if (top <= 60 && top > best) {
      best = top;
      current = page.dataset.settingsPage ?? current;
    }
  });
  settingsTab = current;
  markSettingsTab(root, current);
}

/** Settings on a given page (the window is reused when it is open). */
function openSettingsAt(tab: string): void {
  settingsTab = tab;
  const open = document.querySelector<HTMLElement>(`.settings-modal [data-settings-tab="${tab}"]`);
  if (open) open.click();
  else void openSettings();
}

function showOverview(): void {
  void openOverview((key) => {
    const account = state.accounts.find((entry) => keyId(keyOf(entry)) === keyId(key));
    if (account) showProfile(account);
  });
}

/** The feature guide (shown once after an install or update; also in Settings › Tools). */
async function showGuide(): Promise<void> {
  await openGuide({
    recorderOn: async () => (await api.recorderPrefs()).enabled,
    setRecorder: async (on) => {
      const prefs = await api.recorderPrefs();
      await api.setRecorderPrefs({ ...prefs, enabled: on });
    },
    musicOn,
    setMusic: (on) => setMusicEnabled(on),
    openSettings: openSettingsAt,
    openOverview: showOverview,
    openGameSettings: () => void openGameSettings(),
  });
}

async function importData(): Promise<void> {
  let result: { added: number; skipped: number } | null;
  try {
    result = await api.importData(t("import.dialog"));
  } catch (error) {
    // An encrypted backup: ask for its passphrase (again when it is wrong).
    if (!(error instanceof ApiError) || error.code !== "backup_needs_passphrase" || !error.detail) {
      toast("error", t("toast.importFailed"), describe(error));
      return;
    }
    const path = error.detail;
    for (;;) {
      const passphrase = await askBackupPassphrase();
      if (passphrase === null) return;
      try {
        result = await api.restoreBackup(path, passphrase);
        break;
      } catch (failure) {
        toast("error", t("toast.importFailed"), describe(failure));
        if (!(failure instanceof ApiError) || failure.code !== "backup_wrong_passphrase") return;
      }
    }
  }
  if (!result) return;
  state.accounts = await api.listAccounts();
  render();
  toast(
    "success",
    t("toast.imported", { count: result.added }),
    result.skipped ? t("toast.importSkipped", { count: result.skipped }) : "",
  );
}

function showShortcuts(): void {
  const rows: [string, string][] = [
    ["Ctrl + Shift + V", t("sc.login")],
    ["Ctrl + C", t("sc.copy")],
    ["Delete", t("sc.delete")],
    ["↑ ↓ / ← →", t("sc.nav")],
    ["Ctrl + F", t("sc.search")],
    ["Ctrl + N", t("sc.add")],
    ["Ctrl + R / F5", t("sc.refresh")],
    ["Ctrl + Shift + R / Shift + F5", t("sc.forceRefresh")],
    ["Ctrl + 1 / 2", t("sc.mode")],
    ["Ctrl + ,", t("sc.settings")],
    [t("sc.dblclick"), t("sc.dblclickText")],
    [t("sc.rightclick"), t("card.more")],
  ];
  void modal({
    title: t("shortcuts.title"),
    body: `<div class="shortcuts">${rows.map(([keys, label]) => `<kbd>${esc(keys)}</kbd><span>${esc(label)}</span>`).join("")}</div>`,
    actions: [{ label: t("common.ok"), value: "ok", kind: "primary" }],
  });
}

// ---------------------------------------------------------------- language


/** First run: pick the interface language before using the app.
 *
 * The dialog is rendered in the language the OS is set to, so a Chinese player
 * reads Chinese before choosing anything — the app previously greeted everyone
 * in English while only preselecting their language in the dropdown. The
 * English text is repeated under it, because the reader is by definition
 * someone whose language preference is not known yet.
 */
async function welcomeLanguage(): Promise<void> {
  const detected = fromBrowser(navigator.language);
  // Applied without being stored: `needsLanguageChoice` must still see an empty
  // slot until the user answers.
  useLang(detected);
  applyLanguage();
  const options = LANGUAGES.map(
    (language) =>
      `<option value="${language.code}"${language.code === detected ? " selected" : ""}>${esc(language.name)}</option>`,
  ).join("");
  // English is the reference dictionary, so it is the one translation always
  // available. Only the sentence is repeated: the English title is the dialog's
  // own heading, and showing it in the body read as a stray second title.
  const english = detected === "en" ? "" : `
      <p class="hint welcome-english">${esc(en["welcome.text"])}</p>`;
  const answer = await modal({
    title: t("welcome.title"),
    body: `
      <p class="hint">${esc(t("welcome.text"))}</p>${english}
      <label class="field"><span>${esc(t("settings.language"))}</span>
        <div class="select-wrap full"><select name="language">${options}</select></div></label>`,
    actions: [{ label: t("common.ok"), value: "ok", kind: "primary" }],
    onSubmit: async (_value, root) => {
      const language = $<HTMLSelectElement>('[name="language"]', root).value as Lang;
      return changeLanguage(language);
    },
  });
  // Closed without choosing — Escape, the X, or a click outside: keep the
  // language the dialog was already showing rather than asking again on the
  // next launch. Only answering used to store a choice, so a dismissal made
  // the question repeat forever.
  if (answer === null) {
    await changeLanguage(lang());
  }
}

/** Translate static markup and the option lists built in code. */
function applyLanguage(): void {
  applyStatic();
  const friendTier = $<HTMLSelectElement>("#friend-tier");
  const selectedTier = friendTier.value || state.friendTier;
  friendTier.innerHTML =
    `<option value="all">${esc(t("toolbar.all"))}</option>` +
    ["Master", "Diamond", "Emerald", "Platinum", "Gold", "Silver", "Bronze", "Iron"]
      .map((tier) => `<option value="${tier}">${esc(tierName(tier))}</option>`)
      .join("");
  friendTier.value = selectedTier;
}

async function changeLanguage(next: Lang): Promise<boolean> {
  const saved = await guard(() => api.setUiLanguage(next), "toast.settingsFailed");
  if (!saved.ok) return false;
  // Only publish the choice after its durable settings write succeeds.
  setLang(next);
  applyLanguage();
  sendNotifyTexts();
  sendRemoteTexts();
  render();
  return true;
}

// ---------------------------------------------------------------- wiring

function wire(): void {
  $("#clear-filters").addEventListener("click", clearFilters);
  document.querySelectorAll<HTMLButtonElement>(".mode-btn").forEach((button) => {
    button.addEventListener("click", () => setMode(button.dataset.mode as Mode));
  });
  document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => {
    button.addEventListener("click", () => {
      state.view = button.dataset.view as View;
      savePrefs();
      firstRender = true;
      $("#accounts").innerHTML = "";
      render();
    });
  });

  const search = $<HTMLInputElement>("#search");
  search.addEventListener("input", () => {
    state.search = search.value;
    renderAccounts();
  });

  const regionFilter = $<HTMLSelectElement>("#region-filter");
  regionFilter.addEventListener("change", () => {
    state.regionFilter = regionFilter.value;
    render();
  });
  const friendTier = $<HTMLSelectElement>("#friend-tier");
  const friendDivision = $<HTMLSelectElement>("#friend-division");
  friendDivision.innerHTML = ["I", "II", "III", "IV"].map((division) => `<option>${division}</option>`).join("");
  const onFriend = () => {
    state.friendTier = friendTier.value;
    state.friendDivision = friendDivision.value;
    friendDivision.disabled = state.friendTier === "all" || state.friendTier === "Master";
    render();
  };
  friendTier.addEventListener("change", onFriend);
  friendDivision.addEventListener("change", onFriend);
  friendDivision.disabled = true;

  const sort = $<HTMLSelectElement>("#sort");
  sort.addEventListener("change", () => {
    state.sort = sort.value as Sort;
    savePrefs();
    renderAccounts();
  });

  $("#schedule").addEventListener("click", () => void refreshAll());
  $("#open-add").addEventListener("click", () => openAddDrawer());
  $("#open-finder").addEventListener("click", showSkinFinder);
  $("#total-value").addEventListener("click", showSkinFinder);
  document.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((button) => {
    button.addEventListener("click", () => {
      const action = button.dataset.action;
      if (action === "import") void importData();
      if (action === "export") void exportData();
      if (action === "logs") void guard(() => api.openLogsFolder(), "toast.logsFailed");
      if (action === "shortcuts") showShortcuts();
      if (action === "settings") void openSettings();
      if (action === "game-settings") void openGameSettings();
      if (action === "recordings") void openRecordings();
      if (action === "overview") showOverview();
      if (action === "notes") void openNotes();
      if (action === "collection") {
        openCollection({
          openAccount: (accountId, region) => {
            const found = state.accounts.find((account) => account.accountId === accountId && keyOf(account).region === region);
            if (found) showProfile(found);
          },
        });
      }
      if (action === "patch-notes") void openPatchNotes(($("#version").textContent ?? "").replace(/^v/, ""));
      if (action === "remote") openSettingsAt("remote");
      if (action === "music") void openMusic();
      if (action === "builds") openCurrentBuild();
    });
  });

  $<HTMLSelectElement>("#tier-filter").addEventListener("change", (event) => {
    const value = (event.target as HTMLSelectElement).value;
    state.tierFilter = value === "all" ? null : value;
    render();
  });

  $<HTMLSelectElement>("#tag-filter").addEventListener("change", (event) => {
    const value = (event.target as HTMLSelectElement).value;
    state.tagFilter = value === "all" ? null : value;
    render();
  });

  initDaily({
    accounts: () => state.accounts,
    shown: () => state.mode === "lol",
    loginHtml: (account) => loginButton(connection(account), `data-tooltip="${esc(t(connection(account) === "none" ? "card.loginTitle" : "connected.title"))}"`),
    login: (account, origin) => void login(account, origin),
    reveal: revealAccount,
  });

  $("#empty").addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-empty]");
    if (button?.dataset.empty === "add") openAddDrawer();
    if (button?.dataset.empty === "clear") clearFilters();
  });

  const accounts = $("#accounts");
  accounts.addEventListener("click", (event) => {
    const card = (event.target as HTMLElement).closest<HTMLElement>(".card");
    if (!card) return;
    const account = byId(card.dataset.key ?? "");
    if (!account) return;
    select(card.dataset.key ?? null);
    const action = (event.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (action === "login") void login(account, (event.target as HTMLElement).closest<HTMLElement>("[data-act]"));
    if (action === "copy-riot-id") void copyRiotId(account);
    if (action === "menu") {
      const rect = (event.target as HTMLElement).closest("button")!.getBoundingClientRect();
      openMenu(account, rect.left, rect.bottom + 6);
    }
    if (action === "edit") void editAccount(account);
  });
  accounts.addEventListener("dblclick", (event) => {
    if ((event.target as HTMLElement).closest("button")) return;
    const card = (event.target as HTMLElement).closest<HTMLElement>(".card");
    const account = card && byId(card.dataset.key ?? "");
    if (account) showProfile(account);
  });
  accounts.addEventListener("contextmenu", (event) => {
    const card = (event.target as HTMLElement).closest<HTMLElement>(".card");
    const account = card && byId(card.dataset.key ?? "");
    if (!account) return;
    event.preventDefault();
    openMenu(account, event.clientX, event.clientY);
  });

  document.addEventListener("contextmenu", (event) => {
    if (!(event.target as HTMLElement).closest("input, textarea")) event.preventDefault();
  });
  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("scroll", closeMenu, true);
}

function clearFilters(): void {
  state.search = "";
  state.regionFilter = "all";
  state.friendTier = "all";
  state.tierFilter = null;
  state.tagFilter = null;
  $<HTMLInputElement>("#search").value = "";
  $<HTMLSelectElement>("#region-filter").value = "all";
  $<HTMLSelectElement>("#friend-tier").value = "all";
  $<HTMLSelectElement>("#friend-division").disabled = true;
  render();
}

function setMode(mode: Mode): void {
  if (state.mode === mode) return;
  state.mode = mode;
  savePrefs();
  if (state.tierFilter) state.tierFilter = null;
  const container = $("#accounts");
  container.classList.remove("mode-swap");
  void container.offsetWidth;
  container.classList.add("mode-swap");
  render();
}

function populateRegions(): void {
  const regions = [...new Set(state.accounts.map((account) => account.regionDisplay))];
  const all = state.regions.filter((region) => regions.includes(region));
  const select = $<HTMLSelectElement>("#region-filter");
  select.innerHTML = `<option value="all">${esc(t("toolbar.allRegions"))}</option>` + all.map((region) => `<option>${esc(region)}</option>`).join("");
  if (!all.includes(state.regionFilter)) state.regionFilter = "all";
  select.value = state.regionFilter;
}

function moveSelection(step: number, columns: boolean): void {
  const cards = [...document.querySelectorAll<HTMLElement>("#accounts > .card")];
  if (!cards.length) return;
  let index = cards.findIndex((card) => card.dataset.key === state.selected);
  let delta = step;
  if (columns && state.view === "grid" && cards.length > 1) {
    const top = cards[0].getBoundingClientRect().top;
    const perRow = cards.filter((card) => Math.abs(card.getBoundingClientRect().top - top) < 4).length;
    delta = step * perRow;
  }
  index = index < 0 ? 0 : Math.max(0, Math.min(cards.length - 1, index + delta));
  select(cards[index].dataset.key ?? null, true);
}

function onKeyDown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement;
  const typing = target.matches("input, textarea, select");
  const overlayOpen = Boolean(document.querySelector(".overlay, .drawer-overlay, .profile-overlay"));
  const ctrl = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();

  if ((ctrl && key === "r") || event.key === "F5") {
    event.preventDefault();
    if (!overlayOpen) void refreshAll(event.shiftKey);
    return;
  }
  if (overlayOpen) return;
  if (ctrl && key === "f") {
    event.preventDefault();
    $<HTMLInputElement>("#search").select();
    return;
  }
  if (ctrl && key === ",") {
    event.preventDefault();
    void openSettings();
    return;
  }
  if (ctrl && key === "n") {
    event.preventDefault();
    openAddDrawer();
    return;
  }
  if (ctrl && (key === "1" || key === "2")) {
    event.preventDefault();
    setMode(key === "1" ? "lol" : "tft");
    return;
  }
  const selected = state.selected ? byId(state.selected) : undefined;
  if (ctrl && event.shiftKey && key === "v" && selected) {
    event.preventDefault();
    void login(selected);
    return;
  }
  if (typing) {
    if (event.key === "Escape" && target.id === "search") {
      target.blur();
    }
    return;
  }
  if (ctrl && key === "c" && selected && !window.getSelection()?.toString()) {
    event.preventDefault();
    const id = state.selected ?? "";
    if (state.copyStage.id !== id) state.copyStage = { id, count: 0 };
    void (state.copyStage.count % 2 === 0 ? copyId(selected) : copyPassword(selected));
    state.copyStage.count++;
    return;
  }
  if (event.key === "Delete" && selected) {
    event.preventDefault();
    void deleteAccount(selected);
    return;
  }
  if (event.key === "Escape") {
    select(null);
    return;
  }
  if (event.key === "Enter" && selected && target.matches(".card")) {
    event.preventDefault();
    showProfile(selected);
    return;
  }
  const arrows: Record<string, [number, boolean]> = {
    ArrowDown: [1, true],
    ArrowUp: [-1, true],
    ArrowRight: [1, false],
    ArrowLeft: [-1, false],
  };
  if (event.key in arrows) {
    event.preventDefault();
    const [step, columns] = arrows[event.key];
    moveSelection(step, columns && state.view === "grid");
  }
}

async function wireWindow(): Promise<void> {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const appWindow = getCurrentWindow();
  const actions: Record<string, () => Promise<void>> = {
    minimize: () => appWindow.minimize(),
    maximize: () => appWindow.toggleMaximize(),
    close: () => appWindow.close(),
  };
  document.querySelectorAll<HTMLButtonElement>("[data-win]").forEach((button) => {
    button.addEventListener("click", () => void actions[button.dataset.win ?? ""]());
  });
  // Maximize turns into restore while maximized, including after a title bar double-click.
  const maximize = $<HTMLButtonElement>('[data-win="maximize"]');
  const sync = async () => {
    const maximized = await appWindow.isMaximized();
    maximize.classList.toggle("is-maximized", maximized);
    maximize.dataset.i18nAria = maximized ? "win.restore" : "win.maximize";
    applyStatic(maximize.parentElement!);
  };
  void sync();
  void appWindow.onResized(() => void sync());
}

async function wireEvents(): Promise<void> {
  await events.onLoginStep((step) => activeLogin?.step(step));
  await events.onLoginUpdate((progress) => activeLogin?.update(progress));
  await events.onRefreshStarted(({ total }) => {
    state.refreshing = true;
    state.refreshTotal = total;
    state.refreshDone = 0;
    renderSchedule();
  });
  await events.onSchedule((schedule) => {
    state.schedule = schedule;
    renderSchedule();
  });
  await events.onRankPending((keys: Key[]) => {
    keys.forEach((key) => state.pending.add(keyId(key)));
    renderAccounts();
  });
  await events.onRankUpdate((account) => {
    state.pending.delete(keyId(keyOf(account)));
    upsert(account);
    if (state.refreshing) state.refreshDone = Math.min(state.refreshTotal, state.refreshDone + 1);
    renderAccounts();
    renderDistribution();
    renderDaily();
    renderSchedule();
  });
  await events.onAccountUpdate((account) => {
    upsert(account);
    renderAccounts();
    renderTagFilter();
    renderDaily();
  });
  await events.onProfileUpdate((key) => {
    profileUpdated(keyId(key));
    void loadValues();
    void loadDecay();
    refreshDaily();
  });
  await initBuilds();
  void initMusic();
  void api.recorderStatus().then(showRecorderStatus).catch(() => undefined);
  void events.onRecorderStatus(showRecorderStatus);
  watchRemoteNote();
  initCollection();
  void events.onMatchAccepted(() => toast("success", t("accept.done")));
  void events.onRecordingsRecovered((count) => toast("success", t("notify.recoveredTitle"), t("notify.recoveredBody", { count }), 9000));
  await trackGames();
  void events.onOpenRecap(() => void openRecap());
  await events.onRefreshDone(({ error, exclusive }) => {
    if (error) toast("error", t("toast.ranksSaveFailed"), describe(new ApiError(error.code, error.detail)), 5000);
    // Only a full refresh ends the progress state; single-account refreshes
    // (after adding or renaming) may finish while it is still running.
    // Success is silent: the cards and the header countdown already show it.
    if (exclusive && state.refreshing) {
      state.refreshing = false;
      state.pending.clear();
    }
    render();
  });
}

const IN_TAURI = "__TAURI_INTERNALS__" in window;

/** An update restart waits while the user is doing something. */
const uiBusy = (): boolean =>
  Boolean(activeLogin || state.refreshing || document.querySelector(".overlay, .drawer-overlay, .profile-overlay, .menu, .is-open"));

async function start(): Promise<void> {
  loadPrefs();
  useLang(lang());
  applyLanguage();
  hydrateIcons();
  wireTooltips();
  wireControlMotion();
  watchRecordingsMove();
  wire();
  const boot = await api.bootstrap();
  state.accounts = boot.accounts;
  state.regions = boot.regions;
  state.locales = boot.locales;
  state.settings = boot.settings;
  state.schedule = boot.schedule;
  // The webview cache may have been rebuilt, which would bring the welcome
  // dialog back on a launch that is not the first. The settings file is the
  // record of that decision, so restore from it before deciding to ask.
  const remembered = asLang(boot.settings.uiLanguage);
  if (needsLanguageChoice() && remembered) {
    // The webview cache was rebuilt but the settings file kept the decision.
    setLang(remembered);
    applyLanguage();
  } else if (!needsLanguageChoice() && !remembered) {
    // Chosen before this field existed: copy the cached value into the
    // settings file so the record survives the next cache rebuild.
    void guard(() => api.setUiLanguage(lang()), "toast.settingsFailed");
  }
  sendNotifyTexts();
  sendRemoteTexts();
  $("#version").textContent = `v${boot.version}`;
  render();
  if (boot.loadError) toast("error", t("toast.loadFailed"), errorText(boot.loadError.code, boot.loadError.detail), 8000);
  if (!boot.loggingAvailable) toast("info", t("toast.noLogging"), t("toast.noLoggingText"));
  if (boot.updateFailed) toast("error", t("update.failedTitle"), t("update.rolledBack", { version: boot.updateFailed }), 12000);
  await Promise.all([wireEvents(), wireUpdates({ busy: uiBusy }), IN_TAURI ? wireWindow() : Promise.resolve()]);
  renderSchedule();
  setInterval(renderSchedule, 1000);
  void loadValues();
  void loadDecay();
  void pollSession();
  document.addEventListener("visibilitychange", () => void pollSession());
  // Cards only rebuild when their signature changes, e.g. "Updated" turning stale.
  setInterval(renderAccounts, 30_000);
  // The day strip is read once, then only when something changes or a new day starts.
  refreshDaily(0);
  setInterval(dailyTick, 30_000);
  // An update found at launch shows the update screen instead of the app.
  if (!(await launchUpdate(revealApp))) await revealApp();
  // First run: ask the user before anything else, in a language they chose.
  if (needsLanguageChoice()) await welcomeLanguage();
  // Once: what the app can do besides signing in (most of it is off until asked for).
  const firstRun = guideDue();
  if (firstRun) void showGuide();
  // After an update: what changed, once.
  showChangelogAfterUpdate(boot.version, firstRun);
  // Opened during champ select: show the build right away.
  resumeChampSelect();
}

observeSelects();
watchTierNames();
void start().catch(failStartup);
