// Account page (Overview / Champions / Value) and the cross-account skin finder.
import {
  ApiError,
  accountLabel,
  api,
  championIcon,
  events,
  gameImage,
  keyId,
  keyOf,
  profileIcon,
  type AccountView,
  type MatchRecord,
  type SkinInfo,
  type OwnedChampion,
  type Profile,
  type ProfileView,
  type RankPoint,
  type RankedQueue,
  type SeasonRank,
  type SkinOwner,
} from "./api";
import { errorText, lang, localeTag, t, tierName, type MessageKey } from "./i18n";
import { $, esc, fragment, leave, toast } from "./dom";
import { blurIn, profileSkeleton } from "./anim";
import { blankPicture } from "./pictures";
import { icon } from "./icons";
import { APEX, emblem, normalizeTier, palette, rankOf, type Mode } from "./ranks";
import { accountValue, pricesUpdated, skinPrice } from "./prices";
import { championIdOf, championNameOf, queueKey, type StatsFilters } from "./stats";
import { refreshPanels, renderOverview, renderStats, type OverviewChange, type StatsChange } from "./statsfx";
import { historyHtml, updateBackfill, type HistoryData } from "./history";
import { openMatchDetails } from "./matchdetails";
import { openModelView } from "./modelview";
import { itemImage, loadGameAssets, spellImage } from "./gameinfo";
import { hideChartHover, pointsAttribute, wireChartHover, type HoverPoint } from "./charthover";
import { chartFx, gradientId, notable, smoothArea, smoothPath, type Pt } from "./chartkit";
import { activityHtml, mountSkyline } from "./skyline";
import { todayPanel } from "./daily";
import { accountLootHtml, accountProgressHtml, collectionData, loadCollection, onCollectionChange, openWishDialog, wishAccounts, wishButton } from "./collection";
import { loadChampions } from "./champions";
import { championNotesHtml, loadNotes, noteClick, notedChampions, onNotesChanged } from "./notes";
import { openRecap } from "./recap";

export interface ProfileContext {
  /** The latest view of the account (it may change while the page is open). */
  account: () => AccountView | undefined;
  mode: Mode;
  rpPerEuro: number;
  login: (account: AccountView) => void;
  edit: (account: AccountView) => void;
  /** Whether this account is the one signed in right now. */
  connection: (account: AccountView) => "none" | "signedIn" | "playing";
}

type Tab = "overview" | "stats" | "champions" | "value" | "loot" | "progress";

/** Re-render the open page's header (e.g. the connection state changed). */
let onHeadChange: (() => void) | null = null;
export const refreshProfileHead = (): void => onHeadChange?.();

let closeActive: (() => void) | null = null;

/** Refresh the open page when a new snapshot arrives for its account. */
let onSnapshot: ((id: string) => void) | null = null;
export const profileUpdated = (id: string): void => onSnapshot?.(id);
export const profileOpen = (): boolean => closeActive !== null;

const number = (value: number): string => new Intl.NumberFormat(localeTag()).format(value);
const euro = (value: number): string =>
  new Intl.NumberFormat(localeTag(), { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(value);

function ago(at: number): string {
  const seconds = Math.round((at - Date.now()) / 1000);
  const format = new Intl.RelativeTimeFormat(localeTag(), { numeric: "auto" });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  }
  return format.format(0, "minute");
}

const describe = (error: unknown): string =>
  error instanceof ApiError ? errorText(error.code, error.detail) : errorText("unknown", String(error));

// ---------------------------------------------------------------- page shell

export function openProfile(context: ProfileContext): void {
  closeActive?.();
  const initial = context.account();
  if (!initial) return;
  const id = keyId(keyOf(initial));
  let view: ProfileView = { profile: null, history: [], games: [], seasons: [] };
  const statsFilters: StatsFilters = { queue: "all", range: 0, metric: "kda", role: "" };
  /** Why the Stats tab is drawn again (decides what moves): new data arrives quietly. */
  let statsChange: StatsChange = "data";
  /** The same for the Overview tab: "chart" redraws only the rank chart (zoom, queue). */
  let overviewChange: OverviewChange = "data";
  /** The first data to arrive comes in with the entrance; later refreshes are quiet. */
  let loaded = false;
  let tab: Tab = "overview";
  let chartMode: ChartQueue = context.mode;
  let selectedChampion: number | null = null;
  let championQuery = "";
  let championSort: ChampionSort = "mastery";
  let withSkins = false;
  // The skins the account does not own (asked from the game data per champion, when wanted).
  let allSkins = false;
  try { allSkins = localStorage.getItem("championAllSkins") === "1"; } catch { /* no storage */ }
  const skinLists = new Map<number, SkinInfo[]>();
  const loadSkins = (champion: number) => {
    if (skinLists.has(champion)) return;
    void api.championSkins(champion).then((list) => {
      skinLists.set(champion, list);
      if (overlay.isConnected && tab === "champions" && selectedChampion === champion) renderBody();
    }).catch(() => undefined);
  };
  let syncing = false;
  /** Game history figures for the Overview (asked again when the period or the games change). */
  let history: HistoryData | null = null;
  let historyPeriod = "recent";
  try { historyPeriod = localStorage.getItem("historyPeriod") || "recent"; } catch { /* no storage */ }
  let historyAsked = 0;
  let stopHistoryEvents: (() => void) | null = null;

  const overlay = fragment(`
    <div class="profile-overlay" role="dialog" aria-modal="true">
      <div class="profile-page">
        <header class="profile-head"></header>
        <nav class="profile-tabs" role="tablist">
          <button role="tab" data-tab="overview">${icon("chart-line", 15)}<span>${esc(t("profile.overview"))}</span></button>
          <button role="tab" data-tab="stats">${icon("swords", 15)}<span>${esc(t("stats.tab"))}</span></button>
          <button role="tab" data-tab="champions">${icon("users", 15)}<span>${esc(t("profile.champions"))}</span></button>
          <button role="tab" data-tab="value">${icon("gem", 15)}<span>${esc(t("profile.value"))}</span></button>
          <button role="tab" data-tab="loot">${icon("boxes", 15)}<span>${esc(t("col.tabLoot"))}</span></button>
          <button role="tab" data-tab="progress">${icon("trophy", 15)}<span>${esc(t("col.progress"))}</span></button>
        </nav>
        <div class="profile-body"></div>
      </div>
    </div>`);
  const previousFocus = document.activeElement as HTMLElement | null;
  document.body.append(overlay);
  const head = $(".profile-head", overlay);
  const body = $(".profile-body", overlay);
  // Item and spell pictures of the games list arrive a moment later: draw the list again with them.
  void loadGameAssets().then(() => {
    if (overlay.isConnected && tab === "overview") renderBody();
  });

  const account = (): AccountView => context.account() ?? initial;

  /// Blur-in runs once per opened page, not on every redraw of the head.
  const blurred = { name: false, figures: false };
  const renderHead = () => {
    const current = account();
    const profile = view.profile;
    const rank = rankOf(current, context.mode);
    const colors = palette(rank.tier);
    overlay.style.setProperty("--tier", colors.base);
    overlay.style.setProperty("--tier-light", colors.light);
    const [gameName, tag] = splitRiotId(accountLabel(current));
    const level = profile?.summonerLevel || Number(current.level) || 0;
    const played = view.games.filter((game) => !game.remake);
    const wins = played.filter((game) => game.win).length;
    const sums = played.reduce((sum, game) => ({ k: sum.k + game.kills, d: sum.d + game.deaths, a: sum.a + game.assists }), { k: 0, d: 0, a: 0 });
    const counts = new Map<number, number>();
    played.forEach((game) => {
      const id = championIdOf(game, profile);
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    });
    const favourite = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    const favouriteName = favourite ? (played.find((game) => championIdOf(game, profile) === favourite[0]) ? championNameOf(played.find((game) => championIdOf(game, profile) === favourite[0])!, profile) : "") : "";
    // The wide splash when the League client can give it, over the tile every source has.
    head.style.setProperty("--hero-art", favourite ? `url('${gameImage(`v1/champion-splashes/${favourite[0]}/${favourite[0]}000.jpg`)}'), url('${gameImage(`v1/champion-tiles/${favourite[0]}/${favourite[0]}000.jpg`)}')` : "none");
    const figures: [string, string][] = played.length
      ? [
          [`${Math.round((wins / played.length) * 100)}%`, t("stats.winRate")],
          [new Intl.NumberFormat(localeTag()).format(played.length), t("stats.games")],
          [kda(sums.k, sums.d, sums.a), t("stats.kda")],
          ...(favouriteName ? [[favouriteName, t("profile.mostPlayed")] as [string, string]] : []),
        ]
      : [];
    // The place on the server's ladder, with how many players are above it.
    if (view.ladder?.rank) {
      figures.push([`#${new Intl.NumberFormat(localeTag()).format(view.ladder.rank)}`, t("profile.ladderRank", { region: current.regionDisplay, top: view.ladder.top })]);
    }
    head.innerHTML = `
      <div class="profile-avatar">
        ${profile?.profileIconId ? `<img src="${esc(profileIcon(profile.profileIconId))}" alt="" draggable="false" />` : `<div class="avatar-emblem">${emblem(rank.tier, 72, context.mode)}</div>`}
        ${level ? `<span class="avatar-level">${esc(String(level))}</span>` : ""}
      </div>
      <div class="profile-identity">
        <h2><span class="game-name">${esc(gameName)}</span>${tag ? `<span class="tag">#${esc(tag)}</span>` : ""}</h2>
        <div class="meta">
          <span class="chip chip-region">${esc(current.regionDisplay)}</span>
          <span class="acc-id">${esc(current.accountId)}</span>
          <span class="profile-synced">${esc(profile ? t("profile.syncedAt", { time: ago(profile.syncedAt) }) : t("profile.never"))}</span>
        </div>
        ${figures.length ? `<dl class="profile-figures">${figures.map(([value, label]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>` : ""}
      </div>
      <div class="profile-actions">
        <button class="btn btn-ghost" data-profile="sync" ${syncing ? "disabled" : ""}>${icon("refresh-cw", 14)}<span>${esc(t(syncing ? "profile.syncing" : "profile.sync"))}</span></button>
        <button class="btn btn-ghost" data-profile="recap">${icon("calendar", 14)}<span>${esc(t("recap.title"))}</span></button>
        <button class="btn btn-ghost" data-profile="edit">${icon("pencil", 14)}<span>${esc(t("menu.edit"))}</span></button>
        ${loginButton(context.connection(current), "data-profile=\"login\"")}
        <button class="icon-btn profile-close" data-profile="close" aria-label="${esc(t("common.close"))}">${icon("x", 16)}</button>
      </div>`;
    if (!blurred.name) {
      blurred.name = true;
      const name = head.querySelector<HTMLElement>(".profile-identity h2");
      if (name) blurIn(name, 70);
    }
    const figureList = head.querySelector<HTMLElement>(".profile-figures");
    if (figureList && !blurred.figures) {
      blurred.figures = true;
      figureList.querySelectorAll<HTMLElement>("dd").forEach((value, index) => {
        value.style.setProperty("--blur-base", `${120 + index * 50}ms`);
        blurIn(value, 40);
      });
    }
  };

  /** The Loot and Progress tabs: what was read when this account signed in. */
  const collectionTab = () => {
    const data = collectionData();
    if (!data) {
      body.innerHTML = `<p class="muted profile-note">${esc(t("profile.syncing"))}</p>`;
      loadParts();
      return;
    }
    const { accountId, region } = keyOf(account());
    body.innerHTML = (tab === "loot" ? accountLootHtml : accountProgressHtml)(data, `${region}:${accountId}`);
  };
  const loadParts = () => {
    void Promise.all([loadCollection(), loadChampions()]).then(
      () => { if (overlay.isConnected && (tab === "loot" || tab === "progress")) collectionTab(); },
      (error: unknown) => { if (overlay.isConnected) body.innerHTML = `<p class="muted profile-note">${esc(describe(error))}</p>`; },
    );
  };
  const stopCollection = onCollectionChange(() => {
    if (tab === "loot" || tab === "progress") loadParts();
  });
  // The player's notes show on the champion tiles and pages.
  const stopNotes = onNotesChanged(() => {
    if (overlay.isConnected && tab === "champions") renderBody();
  });
  void loadNotes().catch(() => undefined);
  const wishStar = (star: HTMLElement) => {
    const { accountId, region } = keyOf(account());
    // A skin this account lacks starts as wanted on it.
    const preselect = star.closest(".is-unowned") ? `${region}:${accountId}` : undefined;
    void loadCollection().then(
      (data) => openWishDialog(Number(star.dataset.wish), star.dataset.wishName ?? "", wishAccounts(data), preselect),
      (error: unknown) => toast("error", describe(error)),
    );
  };

  const renderBody = () => {
    overlay.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((button) => {
      button.setAttribute("aria-selected", String(button.dataset.tab === tab));
    });
    const champions = overlay.querySelector<HTMLElement>('[data-tab="champions"] span');
    if (champions) {
      const count = view.profile?.champions.length;
      champions.textContent = count ? `${t("profile.champions")} (${count})` : t("profile.champions");
    }
    if (tab === "overview" && !loaded) {
      // Placeholder shapes until the first data arrives.
      if (!body.querySelector(".skeleton-page")) body.innerHTML = profileSkeleton();
    } else if (tab === "overview") {
      if (body.querySelector(".skeleton-page")) body.replaceChildren();
      renderOverview(body, overviewHtml(account(), view, chartMode, context.mode, historyHtml(history, historyPeriod)), overviewChange);
      mountSkyline(body, view.games);
    }
    overviewChange = "data";
    if (tab === "stats") renderStats(body, view.games, view.profile, statsFilters, statsChange);
    statsChange = "data";
    if (tab === "champions") {
      if (allSkins && selectedChampion !== null) loadSkins(selectedChampion);
      body.innerHTML = championsHtml(view.profile, { selectedChampion, championQuery, championSort, withSkins, allSkins, skinList: selectedChampion !== null ? skinLists.get(selectedChampion) ?? null : null });
    }
    if (tab === "value") body.innerHTML = valueHtml(view.profile, context.rpPerEuro);
    if (tab === "loot" || tab === "progress") collectionTab();
    if (tab === "champions") {
      const search = body.querySelector<HTMLInputElement>("[data-champion-search]");
      if (search && document.activeElement !== search && championQuery) {
        search.focus();
        search.setSelectionRange(championQuery.length, championQuery.length);
      }
    }
  };

  const render = () => {
    renderHead();
    renderBody();
  };

  /** Draw the Game history section again (only it), new panels coming in. */
  const paintHistory = (animate: boolean) => {
    const root = tab === "overview" ? body.querySelector<HTMLElement>("[data-history-root]") : null;
    if (!root) return;
    root.innerHTML = historyHtml(history, historyPeriod);
    refreshPanels(root, animate);
  };

  const loadHistory = (animate = false) => {
    const asked = ++historyAsked;
    void api.archiveInsights(keyOf(account()), historyPeriod).then((data) => {
      if (asked !== historyAsked || !overlay.isConnected) return;
      // A year that has no game any more falls back to the last 12 months.
      if (!["recent", "all"].includes(historyPeriod) && !data.insights.years.includes(Number(historyPeriod))) {
        historyPeriod = "recent";
        return loadHistory(animate);
      }
      const first = history === null;
      history = data;
      paintHistory(animate || first);
    }).catch(() => undefined);
  };

  const sameAccount = (accountId: string, region: string) => {
    const key = keyOf(account());
    return key.accountId.toLowerCase() === accountId.toLowerCase() && key.region === region;
  };
  void events.onFullHistory((state) => {
    if (!sameAccount(state.accountId, state.region)) return;
    if (history) {
      history.backfill = state;
      const root = body.querySelector<HTMLElement>("[data-history-root]");
      if (root) updateBackfill(root, history);
    }
    if (!state.running) loadHistory();
  }).then((stop) => {
    if (overlay.isConnected) stopHistoryEvents = stop;
    else stop();
  });

  const startHistory = () => {
    void api.fullHistoryStart(keyOf(account())).then((state) => {
      if (!history) return;
      history.backfill = state;
      const root = body.querySelector<HTMLElement>("[data-history-root]");
      if (root) updateBackfill(root, history);
    }).catch((error) => toast("error", t("history.failedTitle"), describe(error), 6000));
  };

  const load = async () => {
    try {
      view = await api.getProfile(keyOf(account()));
      if (!loaded) {
        loaded = true;
        overviewChange = "all";
      }
    } catch (error) {
      toast("error", t("toast.openFailed"), describe(error), 5000);
      loaded = true;
    }
    render();
    loadHistory();
  };

  /** OP.GG's season LP graph and match list, read in the background; works
   * without signing in. A `profile-update` event reloads the page when done. */
  const syncOpgg = (force = false) => {
    void api.syncOpggHistory(keyOf(account()), force).then((changed) => {
      if (changed && closeActive) void load();
    }).catch(() => undefined);
  };

  const sync = async () => {
    if (syncing) return;
    syncing = true;
    renderHead();
    try {
      syncOpgg(true);
      view = await api.syncProfile(keyOf(account()));
      toast("success", t("profile.synced"), accountLabel(account()));
    } catch (error) {
      toast("error", t("profile.syncFailed"), describe(error), 6000);
    } finally {
      syncing = false;
      render();
    }
  };

  // Today's figures arrive a moment after a game: only their box changes.
  const onDailyBoard = () => {
    const slot = overlay.querySelector<HTMLElement>("[data-today-slot]");
    if (slot) slot.innerHTML = todayPanel(account().accountId, account().region);
  };

  const close = () => {
    if (!closeActive) return;
    closeActive = null;
    onSnapshot = null;
    stopHistoryEvents?.();
    stopHistoryEvents = null;
    stopCollection();
    stopNotes();
    onHeadChange = null;
    hideChartHover();
    window.removeEventListener("daily-board", onDailyBoard);
    document.removeEventListener("keydown", onKey, true);
    void leave(overlay, "profile-out");
    previousFocus?.focus?.();
  };

  const onKey = (event: KeyboardEvent) => {
    // A dialog opened from the page (login confirm, edit) owns the keyboard.
    if (document.querySelector("#modal-root > .overlay:not(.overlay-out)")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (selectedChampion !== null && tab === "champions") {
        selectedChampion = null;
        renderBody();
      } else {
        close();
      }
    }
  };

  overlay.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target === overlay) return close();
    const action = target.closest<HTMLElement>("[data-profile]")?.dataset.profile;
    if (action === "close") return close();
    if (action === "sync") return void sync();
    if (action === "login") return context.login(account());
    if (action === "edit") return context.edit(account());
    if (action === "recap") return void openRecap(keyOf(account()));
    if (noteClick(target)) return;
    const match = target.closest<HTMLElement>("[data-match]");
    if (match) {
      const [kills, deaths, assists] = (match.dataset.matchScore ?? "").split(",").map(Number);
      return openMatchDetails(Number(match.dataset.match), Number(match.dataset.matchChampion), kills || 0, deaths || 0, assists || 0);
    }
    const nextTab = target.closest<HTMLElement>("[data-tab]")?.dataset.tab as Tab | undefined;
    if (nextTab && nextTab !== tab) {
      tab = nextTab;
      body.scrollTop = 0;
      overviewChange = "all";
      return renderBody();
    }
    const statsButton = target.closest<HTMLElement>("[data-stats-queue], [data-stats-range], [data-stats-metric], [data-stats-role]");
    if (statsButton) {
      const { statsQueue, statsRange, statsMetric, statsRole } = statsButton.dataset;
      if (statsQueue) statsFilters.queue = statsQueue as StatsFilters["queue"];
      if (statsRange) statsFilters.range = Number(statsRange) as StatsFilters["range"];
      if (statsMetric) statsFilters.metric = statsMetric as StatsFilters["metric"];
      // A role box filters on that lane; the same one again shows every role.
      if (statsRole) statsFilters.role = statsFilters.role === statsRole ? "" : statsRole;
      statsChange = statsMetric ? "metric" : "filters";
      return renderBody();
    }
    if (target.closest("[data-open-stats]")) {
      tab = "stats";
      body.scrollTop = 0;
      return renderBody();
    }
    const period = target.closest<HTMLElement>("[data-history-period]")?.dataset.historyPeriod;
    if (period !== undefined) {
      if (period === historyPeriod) return;
      historyPeriod = period;
      try { localStorage.setItem("historyPeriod", period); } catch { /* no storage */ }
      // The pressed button moves at once; the figures follow when they arrive.
      body.querySelectorAll<HTMLElement>("[data-history-period]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.historyPeriod === period)));
      const root = body.querySelector<HTMLElement>("[data-history-root]");
      if (root) refreshPanels(root, false);
      return loadHistory(true);
    }
    const historyAction = target.closest<HTMLElement>("[data-history]")?.dataset.history;
    if (historyAction === "load") return startHistory();
    if (historyAction === "stop") return void api.fullHistoryStop(keyOf(account())).catch(() => undefined);
    const zoom = target.closest<HTMLElement>("[data-chart-zoom]")?.dataset.chartZoom;
    if (zoom !== undefined) {
      setChartZoom(Number(zoom));
      overviewChange = "chart";
      return renderBody();
    }
    const mode = target.closest<HTMLElement>("[data-chart-mode]")?.dataset.chartMode as ChartQueue | undefined;
    if (mode && mode !== chartMode) {
      chartMode = mode;
      overviewChange = "chart";
      return renderBody();
    }
    const sort = target.closest<HTMLElement>("[data-champion-sort]")?.dataset.championSort;
    if (sort && (CHAMPION_SORTS as readonly string[]).includes(sort)) {
      championSort = sort as ChampionSort;
      return renderBody();
    }
    const star = target.closest<HTMLElement>("[data-wish]");
    if (star) return wishStar(star);
    const model = target.closest<HTMLElement>("[data-model]");
    if (model) return openModelView(Number(model.dataset.model), model.dataset.modelName ?? "");
    if (target.closest("[data-champion-back]")) {
      selectedChampion = null;
      return renderBody();
    }
    const championButton = target.closest<HTMLElement>("[data-champion]");
    if (championButton) {
      selectedChampion = Number(championButton.dataset.champion);
      // A row of the value breakdown jumps to that champion's skins.
      if (championButton.dataset.tabTarget === "champions") tab = "champions";
      body.scrollTop = 0;
      return renderBody();
    }
  });
  // Performance metrics: a radar point and its row light up together.
  overlay.addEventListener("pointerover", (event) => {
    const metric = (event.target as Element).closest?.("[data-metric]") as HTMLElement | SVGElement | null;
    const box = metric?.closest(".metrics");
    overlay.querySelectorAll(".metrics .is-hot").forEach((element) => element.classList.remove("is-hot"));
    overlay.querySelectorAll(".metrics.has-hot").forEach((element) => element.classList.remove("has-hot"));
    if (!metric || !box) return;
    box.classList.add("has-hot");
    box.querySelectorAll(`[data-metric="${metric.dataset.metric}"]`).forEach((element) => element.classList.add("is-hot"));
  });
  // Ctrl + mouse wheel on the rank chart zooms in or out (plain wheel scrolls the page).
  overlay.addEventListener("wheel", (event) => {
    if (!event.ctrlKey || !(event.target as Element).closest?.(".rank-chart")) return;
    event.preventDefault();
    const index = ZOOMS.indexOf(chartZoom);
    const next = ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, index + (event.deltaY < 0 ? 1 : -1)))];
    if (next !== chartZoom) {
      setChartZoom(next);
      overviewChange = "chart";
      renderBody();
    }
  }, { passive: false });
  overlay.addEventListener("input", (event) => {
    const target = event.target as HTMLInputElement;
    if (target.matches("[data-champion-search]")) {
      championQuery = target.value;
      renderBody();
    }
  });
  overlay.addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement;
    if (target.matches("[data-all-skins]")) {
      allSkins = target.checked;
      try { localStorage.setItem("championAllSkins", allSkins ? "1" : "0"); } catch { /* no storage */ }
      return renderBody();
    }
    if (target.matches("[data-with-skins]")) {
      withSkins = target.checked;
      renderBody();
    }
  });
  overlay.addEventListener("keydown", (event) => {
    const card = (event.target as HTMLElement).closest<HTMLElement>(".ranked-card[data-chart-mode]");
    if (card && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      card.click();
    }
  });
  document.addEventListener("keydown", onKey, true);
  wireChartHover(overlay);
  window.addEventListener("daily-board", onDailyBoard);

  closeActive = close;
  onSnapshot = (updated) => {
    if (updated === id) void load();
  };
  onHeadChange = renderHead;
  render();
  $(".profile-close", overlay).focus();
  void load();
  syncOpgg();
}

export function closeProfile(): void {
  closeActive?.();
}

/** The Log in button, or the account's connection state when it is signed in. */
export function loginButton(state: "none" | "signedIn" | "playing", attributes: string): string {
  if (state === "playing") {
    return `<button class="btn btn-play is-connected" ${attributes} disabled>${icon("check", 14)}<span>${esc(t("connected.playing"))}</span></button>`;
  }
  if (state === "signedIn") {
    return `<button class="btn btn-play is-connected" ${attributes} disabled>${icon("check", 14)}<span>${esc(t("connected.button"))}</span></button>`;
  }
  return `<button class="btn btn-play" ${attributes}>${icon("login", 14)}<span>${esc(t("card.login"))}</span></button>`;
}

function splitRiotId(name: string): [string, string] {
  const index = name.lastIndexOf("#");
  return index < 0 ? [name.trim(), ""] : [name.slice(0, index).trim(), name.slice(index + 1).trim()];
}

// ---------------------------------------------------------------- overview

/** The rank shown in the history chart: Solo/Duo (`lol`), Flex or TFT. */
type ChartQueue = "lol" | "flex" | "tft";
const CHART_QUEUES: Record<ChartQueue, string> = { lol: "RANKED_SOLO_5x5", flex: "RANKED_FLEX_SR", tft: "RANKED_TFT" };

const QUEUE_TITLES: Record<string, MessageKey> = {
  RANKED_SOLO_5x5: "profile.q.solo",
  RANKED_FLEX_SR: "profile.q.flex",
  RANKED_TFT: "profile.q.tft",
};

/** A rank box; clicking it shows that rank's history in the chart below (the shown one is highlighted). */
function rankedCard(title: string, queue: Pick<RankedQueue, "tier" | "division" | "lp" | "wins" | "losses"> | null, mode: Mode, chart: ChartQueue, shown: ChartQueue, note = ""): string {
  const tier = normalizeTier(queue?.tier ?? "Unranked");
  const ranked = tier !== "Unranked" && tier !== "Error";
  const games = (queue?.wins ?? 0) + (queue?.losses ?? 0);
  const rate = games ? Math.round(((queue?.wins ?? 0) / games) * 100) : 0;
  const colors = palette(tier);
  const label = !ranked ? t("rank.unranked") : APEX.has(tier) || !queue?.division ? tierName(tier) : `${tierName(tier)} ${queue.division}`;
  return `
    <section class="ranked-card${chart === shown ? " is-shown" : ""}" data-reveal style="--tier:${colors.base};--tier-light:${colors.light};--tier-dark:${colors.dark}" data-tier="${tier}" data-chart-mode="${chart}" role="button" tabindex="0" aria-pressed="${chart === shown}">
      <h4>${esc(title)}</h4>
      <div class="ranked-card-body">
        <div class="ranked-emblem">${emblem(tier, 92, mode)}</div>
        <div>
          <div class="rank-name">${esc(label)}</div>
          ${ranked ? `<div class="lp" data-count>${esc(String(queue?.lp ?? 0))} LP</div>` : ""}
          ${games ? `
            <div class="ranked-record">${esc(t("profile.winLoss", { wins: queue?.wins ?? 0, losses: queue?.losses ?? 0 }))} · <b>${esc(t("profile.winRate", { rate }))}</b></div>
            <div class="winrate-bar"><span style="--p:${rate / 100}"></span></div>` : `<div class="ranked-record muted">${esc(t("profile.noGames"))}</div>`}
          ${note ? `<div class="ranked-note">${esc(note)}</div>` : ""}
        </div>
      </div>
    </section>`;
}

function overviewHtml(account: AccountView, view: ProfileView, chartMode: ChartQueue, mode: Mode, history: string): string {
  const profile = view.profile;
  const queue = (name: string) => profile?.ranked.find((entry) => entry.queue === name) ?? null;
  // Flex has no box without a client snapshot.
  const shown: ChartQueue = !profile && chartMode === "flex" ? "lol" : chartMode;
  // Without a snapshot, show what OP.GG reports for the card.
  const fallback = (rank: { tier: string; division: string; lp: string }) => ({
    tier: rank.tier, division: rank.division, lp: Number.parseInt(rank.lp, 10) || 0, wins: 0, losses: 0,
  });
  const cards = profile
    ? [
        rankedCard(t(QUEUE_TITLES.RANKED_SOLO_5x5), queue("RANKED_SOLO_5x5"), "lol", "lol", shown),
        rankedCard(t(QUEUE_TITLES.RANKED_FLEX_SR), queue("RANKED_FLEX_SR"), "lol", "flex", shown),
        rankedCard(t(QUEUE_TITLES.RANKED_TFT), queue("RANKED_TFT") ?? fallback(account.tft), "tft", "tft", shown),
      ]
    : [
        rankedCard(t(QUEUE_TITLES.RANKED_SOLO_5x5), fallback(account.lol), "lol", "lol", shown, t("profile.fromOpgg")),
        rankedCard(t(QUEUE_TITLES.RANKED_TFT), fallback(account.tft), "tft", "tft", shown, t("profile.fromOpgg")),
      ];
  let points = view.history.filter((point) => point.mode === shown);
  // Flex was not kept before this version: start its line from the last client sync.
  const current = queue(CHART_QUEUES[shown]);
  if (!points.length && profile && current && normalizeTier(current.tier) !== "Unranked") {
    points = [{ at: profile.syncedAt, mode: shown, tier: current.tier, division: current.division, lp: current.lp }];
  }
  return `
    <div class="stats-view overview-view">
    ${profile ? "" : emptyNotice()}
    <div class="overview-grid">
    <aside class="overview-side">
    <div class="today-slot" data-today-slot>${todayPanel(account.accountId, account.region)}</div>
    <div class="ranked-cards">${cards.join("")}</div>
    ${seasonHistory(view.seasons ?? [])}
    ${championPerformance(view.games, profile)}
    </aside>
    <div class="overview-main">
    <section class="profile-panel rank-panel" data-reveal>
      <header class="panel-head">
        <h3>${esc(t("profile.lpHistory"))} <span class="chart-queue">${esc(t(QUEUE_TITLES[CHART_QUEUES[shown]]))}</span></h3>
        ${lpSummary(points)}
        <div class="chart-tools">
        <div class="segmented chart-zoom" data-tooltip="${esc(t("profile.zoomHint"))}">
          ${ZOOMS.map((days) => `<button data-chart-zoom="${days}" aria-pressed="${chartZoom === days}">${esc(zoomLabel(days))}</button>`).join("")}
        </div>
        </div>
      </header>
      ${rankChart(points, shown === "tft" ? "tft" : "lol")}
      ${lpLegend(points)}
      ${historyNote(points)}
    </section>
    ${activityHtml(view.games)}
    ${recentGames(view.games, profile, mode)}
    </div>
    </div>
    <section class="history-root" data-history-root>${history}</section>
    </div>`;
}

/** Explain a short chart: LP history only exists from the day it was first recorded. */
function historyNote(points: RankPoint[]): string {
  if (!points.length) return "";
  const span = points.at(-1)!.at - points[0].at;
  if (span > 7 * 86_400_000) return "";
  const since = new Date(points[0].at).toLocaleDateString(localeTag(), { day: "numeric", month: "long" });
  return `<p class="chart-note">${esc(t("profile.historyNote", { date: since }))}</p>`;
}

const seasonRankLabel = (tier: string, division: string, lp?: number): string => {
  const name = normalizeTier(tier);
  const base = APEX.has(name) || !division ? tierName(name) : `${tierName(name)} ${division}`;
  return lp === undefined ? base : `${base} · ${lp} LP`;
};

/** Past seasons from OP.GG as compact boxes: big crest, the final rank and LP; peak on hover. */
function seasonHistory(seasons: SeasonRank[]): string {
  if (!seasons.length) return "";
  return `
    <section class="profile-panel season-history" data-reveal>
      <h3>${esc(t("profile.seasons"))}</h3>
      <div class="season-boxes">${seasons.map((season, index) => {
        const tier = normalizeTier(season.tier);
        const rank = APEX.has(tier) || !season.division ? tierName(tier) : `${tierName(tier)} ${season.division}`;
        const peak = season.peakTier ? seasonRankLabel(season.peakTier, season.peakDivision, season.peakLp) : "";
        return `
        <div class="season-box" style="--tier:${palette(season.tier).base};--k:${index}" data-tooltip="${esc(peak ? `${season.season} · ${t("profile.seasonPeak", { rank: peak })}` : season.season)}">
          <em>${esc(season.season)}</em>
          <span class="season-crest">${emblem(season.tier, 64, "lol")}</span>
          <b>${esc(rank)}</b>
          <span>${esc(`${season.lp} LP`)}</span>
        </div>`;
      }).join("")}</div>
    </section>`;
}

function emptyNotice(): string {
  return `
    <div class="profile-empty">
      ${icon("info", 18)}
      <div><strong>${esc(t("profile.emptyTitle"))}</strong><p>${esc(t("profile.emptyText"))}</p></div>
    </div>`;
}

// ---------------------------------------------------------------- rank chart

/** Tiers from the bottom of the ladder up; four divisions of 100 LP each below Master. */
const LADDER = ["Iron", "Bronze", "Silver", "Gold", "Platinum", "Emerald", "Diamond"];
const DIVISION_STEP: Record<string, number> = { IV: 0, III: 1, II: 2, I: 3 };

function ladderScore(point: Pick<RankPoint, "tier" | "division" | "lp">): number | null {
  const tier = normalizeTier(point.tier);
  if (APEX.has(tier)) return LADDER.length * 400 + Math.max(0, point.lp);
  const index = LADDER.indexOf(tier);
  if (index < 0) return null;
  return index * 400 + (DIVISION_STEP[point.division.toUpperCase()] ?? 0) * 100 + Math.min(100, Math.max(0, point.lp));
}

function tierAt(score: number): string {
  if (score >= LADDER.length * 400) return "Master";
  return LADDER[Math.max(0, Math.floor(score / 400))];
}

// ---------------------------------------------------------------- chart zoom

/** Zoom levels: days shown up to now (0 = everything). */
const ZOOMS = [0, 365, 180, 90, 30, 14, 7];
const ZOOM_KEY = "rankChartZoom";
let chartZoom = (() => {
  try {
    const saved = Number(localStorage.getItem(ZOOM_KEY));
    return ZOOMS.includes(saved) ? saved : 0;
  } catch {
    return 0;
  }
})();

function setChartZoom(days: number): void {
  if (!ZOOMS.includes(days)) return;
  chartZoom = days;
  try {
    localStorage.setItem(ZOOM_KEY, String(days));
  } catch {
    // Not saved; the zoom still applies until the app closes.
  }
}

function zoomLabel(days: number): string {
  if (!days) return t("profile.zoomAll");
  if (days === 365) return t("profile.zoomYear");
  if (days >= 30) return t("profile.zoomMonths", { n: days / 30 });
  return t("profile.zoomWeeks", { n: days / 7 });
}

type ScoredPoint = { point: RankPoint; score: number };

/** LP change of each point against the one before (0 for the first). */
function lpChanges(scored: ScoredPoint[]): number[] {
  return scored.map((entry, index) => (index ? entry.score - scored[index - 1].score : 0));
}

/** The points inside the current zoom, with the standing held before it first. */
function zoomedPoints(points: RankPoint[]): ScoredPoint[] {
  const all = points
    .map((point) => ({ point, score: ladderScore(point) }))
    .filter((entry): entry is ScoredPoint => entry.score !== null);
  const from = chartZoom ? Date.now() - chartZoom * 86_400_000 : -Infinity;
  const before = all.filter((entry) => entry.point.at < from).at(-1);
  const inside = all.filter((entry) => entry.point.at >= from);
  return before ? [before, ...inside] : inside;
}

/** Net LP, LP won and LP lost over the zoomed range. */
function lpSummary(points: RankPoint[]): string {
  const changes = lpChanges(zoomedPoints(points)).slice(1);
  if (!changes.length) return "";
  const won = changes.filter((change) => change > 0).reduce((sum, change) => sum + change, 0);
  const lost = changes.filter((change) => change < 0).reduce((sum, change) => sum + change, 0);
  const net = won + lost;
  const scored = zoomedPoints(points);
  const rank = (entry: ScoredPoint) => {
    const tier = normalizeTier(entry.point.tier);
    return `${APEX.has(tier) ? tierName(tier) : `${tierName(tier)} ${entry.point.division}`} ${entry.point.lp} LP`;
  };
  const high = scored.reduce((best, entry) => (entry.score > best.score ? entry : best));
  const low = scored.reduce((best, entry) => (entry.score < best.score ? entry : best));
  return `<div class="lp-summary">
      <span class="lp-high">${esc(t("chart.high"))} <b style="color:${palette(high.point.tier).base}">${esc(rank(high))}</b></span>
      <span class="lp-low">${esc(t("chart.low"))} <b style="color:${palette(low.point.tier).base}">${esc(rank(low))}</b></span>
      <span class="lp-net ${net > 0 ? "is-up" : net < 0 ? "is-down" : ""}"><b>${net > 0 ? "+" : ""}${net}</b> ${esc(t("profile.lpNet"))}</span>
      <span class="lp-won-total"><b>+${won}</b> ${esc(t("profile.lpWon"))}</span>
      <span class="lp-lost-total"><b>${lost}</b> ${esc(t("profile.lpLost"))}</span>
    </div>`;
}

function lpLegend(points: RankPoint[]): string {
  if (zoomedPoints(points).length < 2) return "";
  return `<div class="chart-legend lp-legend"><span class="legend-line"></span>${esc(t("profile.lpLegendRank"))}<span class="legend-win"></span>${esc(t("profile.lpWon"))}<span class="legend-loss"></span>${esc(t("profile.lpLost"))}</div>`;
}

function rankChart(points: RankPoint[], mode: Mode): string {
  const all = points
    .map((point) => ({ point, score: ladderScore(point) }))
    .filter((entry): entry is { point: RankPoint; score: number } => entry.score !== null);
  if (!all.length) {
    return `<p class="chart-empty">${icon("chart-line", 18)}<span>${esc(t("profile.lpEmpty"))}</span></p>`;
  }
  const now = Date.now();
  // Zoomed in: only the window up to now; the standing held before it starts the line.
  const from = chartZoom ? now - chartZoom * 86_400_000 : -Infinity;
  const before = all.filter((entry) => entry.point.at < from).at(-1);
  let scored = all.filter((entry) => entry.point.at >= from);
  const anchor = before ? { point: { ...before.point, at: from }, score: before.score } : null;
  if (!scored.length) scored = [anchor ?? all.at(-1)!];
  // The latest standing holds until now: draw it up to the present.
  const latest = scored.at(-1)!;
  const head = anchor && scored[0] !== anchor ? [anchor, ...scored] : scored;
  const line_points = now - latest.point.at > 60_000 || head.length === 1
    ? [...head, { point: { ...latest.point, at: Math.max(now, latest.point.at + 60_000) }, score: latest.score }]
    : head;
  const width = 1180;
  const height = 330;
  // The LP won/lost bars sit in a band between the line and the dates.
  const band = { top: 250, bottom: 304 };
  const pad = { left: 92, right: 18, top: 16, bottom: height - band.top + 14 };
  const scores = line_points.map((entry) => entry.score);
  let low = Math.floor((Math.min(...scores) - 40) / 100) * 100;
  let high = Math.ceil((Math.max(...scores) + 40) / 100) * 100;
  if (high - low < 200) high = low + 200;
  low = Math.max(0, low);
  const start = line_points[0].point.at;
  const span = Math.max(1, line_points.at(-1)!.point.at - start);
  const x = (at: number) => pad.left + ((at - start) / span) * (width - pad.left - pad.right);
  const y = (score: number) => pad.top + (1 - (score - low) / (high - low)) * (height - pad.top - pad.bottom);
  const curve: Pt[] = line_points.map((entry) => [x(entry.point.at), y(entry.score)]);
  const line = smoothPath(curve);
  const area = smoothArea(curve, height - pad.bottom);
  const changes = lpChanges(scored);
  const biggest = Math.max(20, ...changes.map((change) => Math.abs(change)));
  const middle = (band.top + band.bottom) / 2;
  const half = (band.bottom - band.top) / 2 - 2;
  const barWidth = Math.max(2, Math.min(9, ((width - pad.left - pad.right) / Math.max(1, scored.length)) * 0.6));
  const bars = changes.map((change, index) => {
    if (!index || !change) return "";
    const tall = Math.max(2, (Math.abs(change) / biggest) * half);
    const top = change > 0 ? middle - tall : middle;
    return `<rect x="${(x(scored[index].point.at) - barWidth / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${tall.toFixed(1)}" rx="1" data-i="${index}" class="lp-bar ${change > 0 ? "lp-won" : "lp-lost"}" style="--b:${(index / Math.max(1, scored.length - 1)).toFixed(3)}"/>`;
  }).join("");
  const fill = gradientId("rank-fill");

  // Horizontal rules at division boundaries, labelled at tier boundaries.
  const rules: string[] = [];
  const step = high - low > 1200 ? 400 : 100;
  for (let value = Math.ceil(low / step) * step; value <= high; value += step) {
    const apexStart = LADDER.length * 400;
    const tierEdge = value < apexStart ? value % 400 === 0 : value === apexStart;
    const tier = tierAt(value);
    // Above Master there are no divisions: label the LP instead.
    const label = value > apexStart
      ? t("profile.apexLp", { lp: value - apexStart })
      : tierEdge || step === 100
        ? APEX.has(tier) ? tierName(tier) : `${tierName(tier)}${tierEdge ? "" : ` ${["IV", "III", "II", "I"][(value % 400) / 100]}`}`
        : "";
    rules.push(`
      <line x1="${pad.left}" x2="${width - pad.right}" y1="${y(value).toFixed(1)}" y2="${y(value).toFixed(1)}" class="${tierEdge ? "rule-tier" : "rule"}"/>
      ${label ? `<text x="${pad.left - 8}" y="${(y(value) + 4).toFixed(1)}" text-anchor="end" style="fill:${palette(tier).base}">${esc(label)}</text>` : ""}`);
  }
  const dateFormat = new Intl.DateTimeFormat(localeTag(), { day: "numeric", month: "short" });
  // Dates under the chart: both ends plus three between.
  const end = line_points.at(-1)!.point.at;
  const ticks = [0.25, 0.5, 0.75].map((share) => {
    const at = start + share * (end - start);
    return `<text x="${x(at).toFixed(1)}" y="${height - 6}" text-anchor="middle" class="axis">${esc(dateFormat.format(at))}</text>`;
  }).join("");
  const dots = scored.map((entry, index) => {
    const tier = normalizeTier(entry.point.tier);
    return `<circle cx="${x(entry.point.at).toFixed(1)}" cy="${y(entry.score).toFixed(1)}" r="3.6" data-i="${index}" class="chart-dot" style="fill:${palette(tier).base};--b:${(index / Math.max(1, scored.length - 1)).toFixed(3)}"/>`;
  }).join("");
  // Hover readout: rank, LP and the change since the previous point.
  const hover: HoverPoint[] = scored.map((entry, index) => {
    const point = entry.point;
    const tier = normalizeTier(point.tier);
    const change = index ? entry.score - scored[index - 1].score : 0;
    return {
      x: Number(x(point.at).toFixed(1)),
      y: Number(y(entry.score).toFixed(1)),
      title: APEX.has(tier) ? tierName(tier) : `${tierName(tier)} ${point.division}`,
      lines: [
        `${point.lp} LP${index ? ` (${change >= 0 ? "+" : ""}${change})` : ""}`,
        new Date(point.at).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" }),
      ],
      color: palette(tier).base,
    };
  });
  const last = scored.at(-1)!;
  const color = palette(last.point.tier);
  const fx = chartFx(width, height);
  const marks = notable(scored.map((entry) => entry.score))
    .map(({ index, kind }) => fx.mark(x(scored[index].point.at), y(scored[index].score), palette(normalizeTier(scored[index].point.tier)).base, kind))
    .join("");
  return `
    <svg class="rank-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(t("profile.lpHistory"))}" style="--line:${color.base};--line-light:${color.light}" data-mode="${mode}" data-points="${pointsAttribute(hover)}">
      <defs>
        <linearGradient id="${fill}" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stop-color="${color.base}" stop-opacity=".22"/>
          <stop offset=".6" stop-color="${color.base}" stop-opacity=".06"/>
          <stop offset="1" stop-color="${color.base}" stop-opacity="0"/>
        </linearGradient>
        ${fx.defs}
      </defs>
      ${fx.backdrop(pad.left, pad.top, width - pad.left - pad.right, height - pad.top - pad.bottom)}
      ${rules.join("")}
      <path d="${area}" fill="url(#${fill})" class="chart-area"/>
      ${fx.glow(line)}
      <path d="${line}" class="chart-line" pathLength="1"/>
      <line x1="${pad.left}" x2="${width - pad.right}" y1="${middle}" y2="${middle}" class="lp-zero"/>
      <text x="${pad.left - 8}" y="${(middle + 4).toFixed(1)}" text-anchor="end" class="axis">${esc(t("profile.lpBars"))}</text>
      ${bars}
      ${dots}
      ${marks}
      <g class="chart-hover" visibility="hidden"></g>
      <text x="${pad.left}" y="${height - 6}" class="axis">${esc(dateFormat.format(start))}</text>
      ${end - start > 2 * 86_400_000 ? ticks : ""}
      <text x="${width - pad.right}" y="${height - 6}" text-anchor="end" class="axis">${esc(dateFormat.format(line_points.at(-1)!.point.at))}</text>
    </svg>`;
}

// ---------------------------------------------------------------- recent games

const kda = (kills: number, deaths: number, assists: number): string =>
  deaths ? ((kills + assists) / deaths).toFixed(2) : t("profile.perfect");

const portraitOf = (id: number) => (id ? `<img src="${esc(championIcon(id))}" alt="" draggable="false" />` : `<span class="portrait-blank"></span>`);

/** The champions played most, with how they went (all archived games). */
function championPerformance(archive: MatchRecord[], profile: Profile | null): string {
  const games = archive.filter((game) => !game.remake);
  if (games.length < 3) return "";
  const played = new Map<string, { id: number; games: number; wins: number; k: number; d: number; a: number }>();
  games.forEach((game) => {
    const name = championNameOf(game, profile);
    const entry = played.get(name) ?? { id: championIdOf(game, profile), games: 0, wins: 0, k: 0, d: 0, a: 0 };
    entry.games++;
    if (game.win) entry.wins++;
    entry.k += game.kills;
    entry.d += game.deaths;
    entry.a += game.assists;
    played.set(name, entry);
  });
  const top = [...played.entries()].sort((a, b) => b[1].games - a[1].games).slice(0, 7);
  return `
    <section class="profile-panel champ-panel" data-reveal>
      <h3>${esc(t("profile.champPerformance"))}</h3>
      <ul class="champ-rows">
        ${top.map(([name, entry]) => {
          const rate = Math.round((entry.wins / entry.games) * 100);
          return `
          <li>
            ${portraitOf(entry.id)}
            <div><b>${esc(name)}</b><span>${esc(kda(entry.k, entry.d, entry.a))} ${esc(t("stats.kda"))} · ${esc(t("stats.gamesCount", { count: entry.games }))}</span></div>
            <div class="champ-rate ${rate >= 50 ? "is-good" : "is-bad"}"><b>${rate}%</b><span>${esc(t("profile.winLoss", { wins: entry.wins, losses: entry.games - entry.wins }))}</span></div>
          </li>`;
        }).join("")}
      </ul>
    </section>`;
}

function recentGames(archive: MatchRecord[], profile: Profile | null, mode: Mode): string {
  const games = archive.filter((game) => !game.remake).slice(0, 30);
  if (!games.length) {
    return `<section class="profile-panel" data-reveal><h3>${esc(t("profile.recent"))}</h3><p class="muted">${esc(t("profile.recentEmpty"))}</p></section>`;
  }
  const wins = games.filter((game) => game.win).length;
  const totals = games.reduce((sum, game) => ({ k: sum.k + game.kills, d: sum.d + game.deaths, a: sum.a + game.assists }), { k: 0, d: 0, a: 0 });
  const played = new Map<string, { id: number; games: number; wins: number; k: number; d: number; a: number }>();
  games.forEach((game) => {
    const name = championNameOf(game, profile);
    const entry = played.get(name) ?? { id: championIdOf(game, profile), games: 0, wins: 0, k: 0, d: 0, a: 0 };
    entry.games++;
    if (game.win) entry.wins++;
    entry.k += game.kills;
    entry.d += game.deaths;
    entry.a += game.assists;
    played.set(name, entry);
  });
  const top = [...played.entries()].sort((a, b) => b[1].games - a[1].games).slice(0, 3);
  const rate = Math.round((wins / games.length) * 100);
  const withTeam = games.filter((game) => game.teamKills > 0);
  const participation = withTeam.length ? Math.round((withTeam.reduce((sum, game) => sum + (game.kills + game.assists) / game.teamKills, 0) / withTeam.length) * 100) : null;
  const average = (value: number) => (value / games.length).toFixed(1);
  const number = (value: number) => new Intl.NumberFormat(localeTag()).format(value);
  // One block per day, newest first, with that day's score.
  const days: { label: string; games: MatchRecord[] }[] = [];
  games.forEach((game) => {
    const label = new Date(game.created).toLocaleDateString(localeTag(), { month: "short", day: "numeric" });
    const last = days.at(-1);
    if (last && last.label === label) last.games.push(game);
    else days.push({ label, games: [game] });
  });
  let index = 0;
  const row = (game: MatchRecord) => {
    const detailed = game.source === "client" && game.durationSeconds > 0;
    const kp = game.teamKills ? Math.round(((game.kills + game.assists) / game.teamKills) * 100) : null;
    const minutes = game.durationSeconds / 60;
    const items = [0, 1, 2, 3, 4, 5, 6].map((slot) => game.items?.[slot] ?? 0);
    const openable = game.gameId > 0;
    return `
          <li class="match ${game.win ? "is-win" : "is-loss"}${openable ? " is-openable" : ""}" style="--k:${index++}" ${openable ? `data-match="${game.gameId}" data-match-champion="${championIdOf(game, profile)}" data-match-score="${game.kills},${game.deaths},${game.assists}" tabindex="0" role="button"` : ""} data-tooltip="${esc(t(openable ? "profile.gameOpen" : "profile.gameNoDetails"))}">
            <span class="match-champion">${portraitOf(championIdOf(game, profile))}</span>
            <span class="match-spells">${(game.spells ?? []).slice(0, 2).map((id) => spellImage(id, 19)).join("")}</span>
            <div class="match-result">
              <b>${esc(t(game.win ? "profile.win" : "profile.loss"))}</b>
              <span>${esc(t(queueKey(game)))}${detailed ? ` · ${esc(t("profile.minutes", { m: Math.round(minutes) }))}` : ""}${game.source === "opgg" ? ` · <em class="source-tag">OP.GG</em>` : ""}</span>
            </div>
            <div class="match-kda"><b>${game.kills} / <em>${game.deaths}</em> / ${game.assists}</b><span>${esc(kda(game.kills, game.deaths, game.assists))} ${esc(t("stats.kda"))}${kp !== null ? ` · ${kp}% ${esc(t("stats.kpShort"))}` : ""}</span></div>
            <div class="match-cs"><span>${esc(t("profile.cs", { cs: game.cs }))}${detailed && minutes > 0 ? ` · ${(game.cs / minutes).toFixed(1)}/min` : ""}</span><span>${detailed ? `${esc(number(game.damage))} ${esc(t("stats.damageShort"))}` : game.opScoreX10 != null ? esc(`OP ${(game.opScoreX10 / 10).toFixed(1)}`) : ""}</span></div>
            <div class="match-items">${detailed ? items.map((id) => itemImage(id, 26)).join("") : ""}</div>
            <time class="match-time" datetime="${new Date(game.created).toISOString()}">${esc(ago(game.created))}</time>
          </li>`;
  };
  return `
    <section class="profile-panel recent-panel" data-reveal>
      <header class="panel-head">
        <h3>${esc(t("profile.lastGames", { count: games.length }))}</h3>
        <button class="text-button" data-open-stats>${esc(t("stats.more"))}</button>
      </header>
      <div class="recent-summary">
        <div class="recent-ring">
          <div class="donut-wrap"><div class="hero-ring ${rate >= 50 ? "is-good" : "is-bad"}" style="--p:${(rate / 100).toFixed(2)}"><svg viewBox="0 0 120 120" aria-hidden="true"><circle class="ring-track" cx="60" cy="60" r="52"/><circle class="ring-value" cx="60" cy="60" r="52" pathLength="100"/></svg><div class="hero-ring-text"><b data-count>${rate}%</b></div></div></div>
          <div><b>${esc(t("profile.winLoss", { wins, losses: games.length - wins }))}</b><span>${esc(t("stats.winRate"))}</span></div>
        </div>
        <div class="top-champions">
          ${top.map(([name, entry]) => `
            <div class="top-champion">
              ${portraitOf(entry.id)}
              <div><b>${esc(name)}</b>
                <span>${Math.round((entry.wins / entry.games) * 100)}% · ${esc(t("profile.winLoss", { wins: entry.wins, losses: entry.games - entry.wins }))} · ${esc(kda(entry.k, entry.d, entry.a))} ${esc(t("stats.kda"))}</span></div>
            </div>`).join("")}
        </div>
        <div class="recent-figure"><span>${esc(t("stats.kda"))}</span><b>${esc(kda(totals.k, totals.d, totals.a))}</b><em>${average(totals.k)} / <i>${average(totals.d)}</i> / ${average(totals.a)}</em></div>
        ${participation !== null ? `<div class="recent-figure"><span>${esc(t("stats.kp"))}</span><b>${participation}%</b></div>` : ""}
      </div>
    </section>
    ${days.map((day) => {
      const won = day.games.filter((game) => game.win).length;
      return `
    <section class="day-group" data-reveal>
      <header class="day-head"><h4>${esc(day.label)}</h4><span>${esc(t("profile.winLoss", { wins: won, losses: day.games.length - won }))}</span></header>
      <ol class="match-list" data-mode="${mode}">${day.games.map(row).join("")}</ol>
    </section>`;
    }).join("")}`;
}

// ---------------------------------------------------------------- champions

/** The League client's own orders (alphabetical, champion mastery, seasonal mastery), plus two of ours. */
const CHAMPION_SORTS = ["mastery", "season", "played", "skins", "name"] as const;
type ChampionSort = (typeof CHAMPION_SORTS)[number];
const SORT_LABELS: Record<ChampionSort, MessageKey> = {
  mastery: "profile.sortMastery",
  season: "profile.sortSeason",
  played: "profile.sortPlayed",
  skins: "profile.sortSkins",
  name: "profile.sortName",
};

interface ChampionFilters {
  selectedChampion: number | null;
  championQuery: string;
  championSort: ChampionSort;
  withSkins: boolean;
  /** Show the skins the account does not own too, and that champion's full list once loaded. */
  allSkins: boolean;
  skinList: SkinInfo[] | null;
}

const normalize = (value: string): string =>
  value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

function championsHtml(profile: Profile | null, filters: ChampionFilters): string {
  if (!profile) return emptyNotice();
  const selected = profile.champions.find((champion) => champion.id === filters.selectedChampion);
  if (selected) return championSkins(selected, filters.allSkins, filters.skinList);
  const query = normalize(filters.championQuery);
  const list = profile.champions
    .filter((champion) => !filters.withSkins || champion.skins.length > 0)
    .filter((champion) => !query
      || normalize(champion.name).includes(query)
      || champion.skins.some((skin) => normalize(skin.name).includes(query)))
    .sort((a, b) => {
      const byName = a.name.localeCompare(b.name, lang());
      const byPoints = b.masteryPoints - a.masteryPoints;
      if (filters.championSort === "mastery") return byPoints || byName;
      if (filters.championSort === "season") return (b.seasonMilestone ?? 0) - (a.seasonMilestone ?? 0) || byPoints || byName;
      if (filters.championSort === "played") return (b.lastPlayed ?? 0) - (a.lastPlayed ?? 0) || byPoints || byName;
      if (filters.championSort === "skins") return b.skins.length - a.skins.length || byName;
      return byName;
    });
  const skinTotal = profile.champions.reduce((sum, champion) => sum + champion.skins.length, 0);
  const compact = new Intl.NumberFormat(localeTag(), { notation: "compact", maximumFractionDigits: 1 });
  const levels = profile.champions.reduce((sum, champion) => sum + champion.masteryLevel, 0);
  const points = profile.champions.reduce((sum, champion) => sum + champion.masteryPoints, 0);
  const noted = notedChampions();
  return `
    <div class="champion-toolbar">
      <label class="search">${icon("search", 15)}
        <input data-champion-search type="text" value="${esc(filters.championQuery)}" placeholder="${esc(t("profile.search"))}" autocomplete="off" spellcheck="false" /></label>
      <div class="segmented">
        ${CHAMPION_SORTS.map((sort) => `
          <button data-champion-sort="${sort}" aria-pressed="${filters.championSort === sort}">${esc(t(SORT_LABELS[sort]))}</button>`).join("")}
      </div>
      <label class="check-row"><input type="checkbox" data-with-skins ${filters.withSkins ? "checked" : ""}/><span>${esc(t("profile.withSkins"))}</span></label>
    </div>
    <dl class="champion-totals">
      <div><dt>${esc(t("profile.champions"))}</dt><dd>${profile.champions.length}</dd></div>
      <div><dt>${esc(t("profile.skinsOwned"))}</dt><dd>${skinTotal}</dd></div>
      <div><dt>${esc(t("profile.masteryTotal"))}</dt><dd>${number(levels)}</dd></div>
      <div><dt>${esc(t("profile.masteryPoints"))}</dt><dd>${esc(compact.format(points))}</dd></div>
    </dl>
    <div class="champion-grid">
      ${list.map((champion) => {
        const meta = filters.championSort === "played" && champion.lastPlayed
          ? ago(champion.lastPlayed)
          : filters.championSort === "season" && champion.seasonMilestone
            ? t("profile.seasonLevel", { level: champion.seasonMilestone })
            : champion.masteryPoints ? compact.format(champion.masteryPoints) : "";
        return `
        <button class="champion-tile${champion.skins.length ? " has-skins" : ""}" data-champion="${champion.id}" title="${esc(`${champion.name} — ${champion.title}`)}">
          <span class="champion-art" style="background-image:url('${esc(championIcon(champion.id))}')"><img src="${esc(gameImage(`v1/champion-loadscreens/${champion.id}/${champion.id}000.jpg`))}" data-fallback="${esc(championIcon(champion.id))}" data-label="${esc(champion.name)}" alt="" loading="lazy" draggable="false" /></span>
          ${champion.skins.length ? `<span class="champion-skins">${icon("shirt", 12)}${champion.skins.length}</span>` : ""}
          ${champion.highestGrade ? `<span class="champion-grade">${esc(champion.highestGrade)}</span>` : ""}
          ${noted.has(champion.id) ? `<span class="champion-noted" data-tooltip="${esc(t("notes.has"))}">${icon("notes", 12)}</span>` : ""}
          <span class="champion-info">
            <span class="champion-name">${esc(champion.name)}</span>
            <span class="champion-meta">${champion.masteryLevel ? `<b>${champion.masteryLevel}</b>` : ""}${meta ? `<em>${esc(meta)}</em>` : ""}</span>
          </span>
        </button>`;
      }).join("")}
    </div>`;
}

function priceLabel(price: ReturnType<typeof skinPrice>): string {
  if (price.kind === "rp") return `${number(price.rp)} RP`;
  if (price.kind === "estimate") return t("profile.estimate", { rp: number(price.rp) });
  if (price.kind === "special") return t("profile.special");
  return "—";
}

function championSkins(champion: OwnedChampion, allSkins: boolean, list: SkinInfo[] | null): string {
  const owned = new Set(champion.skins.map((skin) => skin.id));
  const missing = allSkins && list ? list.filter((skin) => !owned.has(skin.id)) : [];
  const card = (skin: { id: number; name: string; tile: string; rarity: string }, chromas: string, unowned: boolean) => {
    const price = skinPrice(skin);
    return `
          <figure class="skin-card rarity-${esc(skin.rarity || "none")}${unowned ? " is-unowned" : ""}" data-model="${skin.id}" data-model-name="${esc(skin.name)}" data-tooltip="${esc(t("profile.view3d"))}" tabindex="0" role="button">
            <div class="skin-art">${skin.tile ? `<img src="${esc(gameImage(skin.tile))}" data-label="${esc(skin.name)}" alt="" loading="lazy" draggable="false" />` : blankPicture(skin.name)}${unowned ? `<span class="skin-tag">${esc(t("profile.notOwned"))}</span>` : ""}${wishButton(skin.id, skin.name)}</div>
            <figcaption>
              <b>${esc(skin.name)}</b>
              <span class="skin-meta">
                <span class="skin-price price-${price.kind}">${esc(priceLabel(price))}</span>
                ${chromas ? `<span>${esc(chromas)}</span>` : ""}
              </span>
            </figcaption>
          </figure>`;
  };
  const cards = [
    ...champion.skins.map((skin) => card(skin, skin.chromasTotal ? t("profile.chromas", { owned: skin.chromasOwned, total: skin.chromasTotal }) : "", false)),
    ...missing.map((skin) => card(skin, skin.chromas ? t("profile.chromas", { owned: 0, total: skin.chromas }) : "", true)),
  ];
  const total = list ? list.length : null;
  return `
    <div class="champion-detail-head">
      <button class="btn btn-ghost" data-champion-back>${icon("arrow-left", 14)}<span>${esc(t("profile.back"))}</span></button>
      <button class="btn btn-ghost champion-3d" data-model="${champion.id * 1000}" data-model-name="${esc(champion.name)}" data-tooltip="${esc(t("profile.view3dHint"))}">${icon("external-link", 14)}<span>${esc(t("profile.view3d"))}</span></button>
      <img src="${esc(championIcon(champion.id))}" alt="" draggable="false" />
      <div>
        <h3>${esc(champion.name)}</h3>
        <span class="muted">${esc(champion.title)}${champion.masteryLevel ? ` · ${esc(t("profile.mastery", { level: champion.masteryLevel }))} · ${esc(t("profile.points", { points: number(champion.masteryPoints) }))}` : ""}</span>
      </div>
      <label class="check-row skins-all"><input type="checkbox" data-all-skins ${allSkins ? "checked" : ""}/><span>${esc(t("profile.showUnowned"))}${allSkins && total !== null ? ` · ${esc(t("profile.skinsOf", { owned: champion.skins.length, total }))}` : ""}</span></label>
    </div>
    ${championNotesHtml(champion.id)}
    ${cards.length ? `
      <div class="skin-grid">${cards.join("")}
      </div>` : `<p class="muted profile-note">${esc(t(allSkins && !list ? "profile.skinsLoading" : "profile.noSkins"))}</p>`}`;
}

// ---------------------------------------------------------------- value

function valueHtml(profile: Profile | null, rpPerEuro: number): string {
  if (!profile) return emptyNotice();
  const value = accountValue(profile.champions);
  const max = Math.max(1, ...value.byChampion.map((entry) => entry.rp));
  const stat = (label: string, main: string, sub = "", extra = "") => `
    <div class="value-stat ${extra}"><span>${esc(label)}</span><b>${main}</b>${sub ? `<em>${sub}</em>` : ""}</div>`;
  return `
    <div class="value-stats">
      ${stat(t("profile.valueSkins"), `${esc(number(value.skinsRp))} RP`, esc(t("profile.valueEuro", { amount: euro(value.skinsRp / rpPerEuro) })), "is-main")}
      ${stat(t("profile.skins"), esc(number(value.skinCount)), esc(t("profile.valueSpecialCount", { count: value.specialCount })))}
      ${stat(t("profile.valueChampions"), `${esc(number(value.championsRp))} RP`, esc(t("profile.championCount", { count: profile.champions.length })))}
      ${profile.wallet.rp != null || profile.wallet.blueEssence != null
        ? stat(t("profile.wallet"), `${esc(number(profile.wallet.rp ?? 0))} RP`, esc(`${number(profile.wallet.blueEssence ?? 0)} ${t("profile.be")}`))
        : ""}
    </div>
    <p class="muted profile-note">${esc(t("profile.valueRate", { rate: rpPerEuro }))} ${esc(t("profile.valueSpecialHint"))}
      ${value.estimatedCount ? esc(t("profile.valueEstimated", { count: value.estimatedCount })) : ""}
      ${esc(t("profile.pricesUpdated", { date: pricesUpdated }))}</p>
    <section class="profile-panel">
      <h3>${esc(t("profile.valueBreakdown"))}</h3>
      ${value.byChampion.length ? `
      <ol class="value-list">
        ${value.byChampion.map((entry) => `
          <li>
            <button class="value-row" data-champion="${entry.champion.id}" data-tab-target="champions">
              <img src="${esc(championIcon(entry.champion.id))}" alt="" loading="lazy" draggable="false" />
              <span class="value-name">${esc(entry.champion.name)}<em>${esc(t("profile.skinCount", { count: entry.champion.skins.length }))}${entry.special ? ` · ${esc(t("profile.valueSpecialCount", { count: entry.special }))}` : ""}</em></span>
              <span class="value-bar"><span style="--p:${entry.rp / max}"></span></span>
              <b>${esc(number(entry.rp))} RP</b>
            </button>
          </li>`).join("")}
      </ol>` : `<p class="muted">${esc(t("profile.noSkinsAtAll"))}</p>`}
    </section>`;
}

// ---------------------------------------------------------------- skin finder

export function openSkinFinder(options: {
  accounts: () => AccountView[];
  open: (account: AccountView) => void;
  login: (account: AccountView) => void;
}): void {
  closeActive?.();
  const overlay = fragment(`
    <div class="profile-overlay finder-overlay" role="dialog" aria-modal="true" aria-label="${esc(t("finder.title"))}">
      <div class="profile-page finder-page">
        <header class="finder-head">
          <h2>${icon("shirt", 18)}<span>${esc(t("finder.title"))}</span></h2>
          <label class="search">${icon("search", 15)}<input data-finder-search type="text" placeholder="${esc(t("finder.search"))}" autocomplete="off" spellcheck="false" /></label>
          <button class="icon-btn profile-close" data-profile="close" aria-label="${esc(t("common.close"))}">${icon("x", 16)}</button>
        </header>
        <div class="profile-body finder-results"><p class="muted profile-note">${esc(t("profile.syncing"))}</p></div>
      </div>
    </div>`);
  const previousFocus = document.activeElement as HTMLElement | null;
  document.body.append(overlay);
  const input = $<HTMLInputElement>("[data-finder-search]", overlay);
  const results = $(".finder-results", overlay);
  let index: SkinOwner[] = [];
  let loaded = false;

  const byKey = (owner: SkinOwner) => options.accounts().find((account) => keyId(keyOf(account)) === keyId(owner.key));

  const render = () => {
    if (!loaded) return;
    const query = normalize(input.value);
    if (!index.length) {
      results.innerHTML = `<div class="profile-empty">${icon("info", 18)}<div><p>${esc(t("finder.empty"))}</p></div></div>`;
      return;
    }
    if (!query) {
      results.innerHTML = `<p class="muted profile-note">${esc(t("finder.hint", { count: new Set(index.map((owner) => keyId(owner.key))).size }))}</p>`;
      return;
    }
    const groups = new Map<number, SkinOwner[]>();
    for (const owner of index) {
      if (!normalize(`${owner.skinName} ${owner.championName}`).includes(query) && !normalize(owner.skinName).includes(query)) continue;
      const list = groups.get(owner.skinId) ?? [];
      list.push(owner);
      groups.set(owner.skinId, list);
    }
    if (!groups.size) {
      results.innerHTML = `<p class="muted profile-note">${esc(t("finder.none", { query: input.value.trim() }))}</p>`;
      return;
    }
    results.innerHTML = `<div class="finder-list">${[...groups.values()].slice(0, 60).map((owners) => {
      const first = owners[0];
      return `
        <article class="finder-item">
          <div class="skin-art">${first.tile ? `<img src="${esc(gameImage(first.tile))}" data-label="${esc(first.skinName)}" alt="" loading="lazy" draggable="false" />` : blankPicture(first.skinName)}</div>
          <div class="finder-info">
            <div class="finder-name"><b>${esc(first.skinName)}</b>${wishButton(first.skinId, first.skinName)}</div>
            <span class="muted">${esc(first.championName)} · ${esc(t("finder.owners", { count: owners.length }))}</span>
            <ul class="finder-owners">
              ${owners.map((owner) => {
                const account = byKey(owner);
                if (!account) return "";
                const id = keyId(owner.key);
                return `<li>
                  <button class="finder-account" data-finder-open="${esc(id)}">${esc(accountLabel(account))}<span class="chip chip-region">${esc(account.regionDisplay)}</span></button>
                  <button class="btn btn-play" data-finder-login="${esc(id)}">${icon("login", 13)}${esc(t("card.login"))}</button>
                </li>`;
              }).join("")}
            </ul>
          </div>
        </article>`;
    }).join("")}</div>`;
  };

  const close = () => {
    if (!closeActive) return;
    closeActive = null;
    document.removeEventListener("keydown", onKey, true);
    void leave(overlay, "profile-out");
    previousFocus?.focus?.();
  };
  const onKey = (event: KeyboardEvent) => {
    if (document.querySelector("#modal-root > .overlay:not(.overlay-out)")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    }
  };
  const find = (id: string | undefined) => options.accounts().find((account) => keyId(keyOf(account)) === id);
  overlay.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target === overlay || target.closest('[data-profile="close"]')) return close();
    const star = target.closest<HTMLElement>("[data-wish]");
    if (star) {
      return void loadCollection().then(
        (data) => openWishDialog(Number(star.dataset.wish), star.dataset.wishName ?? "", wishAccounts(data)),
        (error: unknown) => toast("error", describe(error)),
      );
    }
    const openId = target.closest<HTMLElement>("[data-finder-open]")?.dataset.finderOpen;
    const loginId = target.closest<HTMLElement>("[data-finder-login]")?.dataset.finderLogin;
    const account = find(openId ?? loginId);
    if (!account) return;
    if (openId) {
      close();
      options.open(account);
    } else {
      options.login(account);
    }
  });
  input.addEventListener("input", render);
  document.addEventListener("keydown", onKey, true);
  closeActive = close;
  input.focus();
  void api.skinIndex().then((owners) => {
    index = owners;
    loaded = true;
    render();
  }, (error) => {
    results.innerHTML = `<p class="muted profile-note">${esc(describe(error))}</p>`;
  });
}
