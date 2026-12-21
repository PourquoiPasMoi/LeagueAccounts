// Champ select builds: OP.GG's runes, summoner spells, items and skill order
// for the champion the player picks (and lane, and opponent), in separate
// sections like the shop's item set, and switches that put them into the
// League client. Opens by itself when champ select starts (if enabled) and
// can be opened from the dock to look up any champion.
import {
  ApiError,
  api,
  championIcon,
  events,
  gameImage,
  type ApplyRequest,
  type Augment,
  type BuildMode,
  type BuildPrefs,
  type BuildSelection,
  type ChampSelect,
  type ChampionBuild,
  type FinalBuild,
  type GameAssets,
  type LastPick,
  type LiveGame,
  type LiveStats,
  type LiveStatsPlayer,
  type ProApplyRequest,
  type ProDetail,
  type ProGame,
  type ProList,
  type Rates,
  type Suggestion,
  type Threats,
} from "./api";
import { errorText, localeTag, t, type MessageKey } from "./i18n";
import { $, esc, fragment, leave, toast } from "./dom";
import { icon } from "./icons";
import { blurIn, rollTo } from "./anim";
import { refreshPanels, slideThumbs } from "./statsfx";
import championMeta from "./data/champion-meta.json";
import { emblem } from "./ranks";
import { rosterOf } from "./roster";
import { roleIcon } from "./roleicon";
import { itemSetTitleFor, proRuneNameFor, proSetTitleFor, runeNameFor } from "./buildnames";
import { championChoices, championName, loadChampions, onChampionsLoaded } from "./champions";
import { teamsHtml, type TeamCard, type TeamsView } from "./buildteams";
import { lossesOf, teamsOf, type OverlayRow } from "./gameoverlay-data";
import { orderTeam } from "./overlayorder";

const META = championMeta as Record<string, { n: string; c: string; d: string; p: string[] }>;
/** Champions whose kit heals a lot (anti-heal is worth buying against two or more). */
const HEALERS = new Set([2, 8, 9, 16, 19, 36, 37, 48, 50, 75, 106, 114, 154, 233, 266, 267, 350, 420, 517, 887, 902]);

function threatsOf(enemies: number[]): Threats {
  const threats: Threats = { magic: 0, physical: 0, tanks: 0, healers: 0 };
  for (const id of enemies) {
    const meta = META[String(id)];
    if (!meta) continue;
    if (meta.d === "M") threats.magic++;
    else threats.physical++;
    if (meta.c === "Tank") threats.tanks++;
    if (HEALERS.has(id)) threats.healers++;
  }
  return threats;
}
const threatsKey = (threats: Threats): string => `${threats.magic}:${threats.physical}:${threats.tanks}:${threats.healers}`;

const LANES: [string, MessageKey][] = [
  ["top", "stats.role.top"], ["jungle", "stats.role.jungle"], ["mid", "stats.role.mid"],
  ["adc", "stats.role.bot"], ["support", "stats.role.support"],
];
const SKILLS = ["Q", "W", "E", "R"];

const laneGlyph = (lane: string, size = 16): string => roleIcon(lane, size);

const percent = (value: number, digits = 1): string =>
  new Intl.NumberFormat(localeTag(), { style: "percent", maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value);
const count = (value: number): string => new Intl.NumberFormat(localeTag()).format(value);
const describe = (error: unknown): string =>
  error instanceof ApiError ? errorText(error.code, error.detail) : errorText("unknown", String(error));
const rateTone = (rate: number): string => (rate >= 0.52 ? "is-good" : rate < 0.48 ? "is-bad" : "");

let assets: GameAssets | null = null;
let assetsLoading: Promise<GameAssets | null> | null = null;
const loadAssets = (): Promise<GameAssets | null> => {
  assetsLoading ??= api.buildAssets().then((value) => (assets = value)).catch(() => null);
  return assetsLoading;
};

const image = (path: string | undefined, label: string, size: number, extra = ""): string =>
  path
    ? `<img src="${esc(gameImage(path))}" alt="${esc(label)}" width="${size}" height="${size}" loading="lazy" draggable="false" ${extra}/>`
    : `<span class="asset-blank" style="width:${size}px;height:${size}px"></span>`;
const perkImage = (id: number, size: number, extra = "") => image(assets?.perks[id]?.icon, assets?.perks[id]?.name ?? "", size, `data-tooltip="${esc(assets?.perks[id]?.name ?? "")}" ${extra}`);
const styleImage = (id: number, size: number) => image(assets?.styles[id]?.icon, assets?.styles[id]?.name ?? "", size, `data-tooltip="${esc(assets?.styles[id]?.name ?? "")}"`);
const itemImage = (id: number, size = 32) => image(assets?.items[id]?.icon, assets?.items[id]?.name ?? "", size, `data-tooltip="${esc(assets?.items[id]?.name ?? String(id))}"`);
const spellImage = (id: number, size = 30) => image(assets?.spells[id]?.icon, assets?.spells[id]?.name ?? "", size, `data-tooltip="${esc(assets?.spells[id]?.name ?? "")}"`);

// ---------------------------------------------------------------- sorting

type Sort = "best" | "winRate" | "common";
const SORTS: [Sort, MessageKey][] = [["best", "builds.sortBest"], ["winRate", "builds.sortWin"], ["common", "builds.sortCommon"]];

/** Lower end of a 95 % interval around a win rate: many games count for more than a lucky few. */
function wilson(games: number, rate: number): number {
  if (!games) return 0;
  const z = 1.96;
  return (rate + (z * z) / (2 * games) - z * Math.sqrt((rate * (1 - rate) + (z * z) / (4 * games)) / games)) / (1 + (z * z) / games);
}

/** The options best first for the chosen sort, each with its index in OP.GG's list. */
function ranked<T extends Rates>(list: T[], sort: Sort): { item: T; index: number }[] {
  const top = Math.max(0, ...list.map((entry) => entry.games));
  // Options far less played than the main one only rank behind it: a few lucky games say little.
  const solid = (entry: T): number => (entry.games >= top * 0.05 ? 1 : 0);
  const score = (entry: T): number =>
    sort === "common" ? entry.games : sort === "winRate" ? entry.winRate + solid(entry) : wilson(entry.games, entry.winRate) + solid(entry);
  return list
    .map((item, index) => ({ item, index }))
    .sort((left, right) => score(right.item) - score(left.item) || left.index - right.index);
}

// ---------------------------------------------------------------- page state

interface PageState {
  championId: number;
  mode: BuildMode;
  /** Requested lane; empty = the champion's main lane. */
  position: string;
  /** Opposing champion the numbers are for, 0 = no matchup. */
  target: number;
  build: ChampionBuild | null;
  plan: FinalBuild | null;
  loading: boolean;
  error: string;
  sort: Sort;
  rune: number;
  spells: number;
  starter: number;
  core: number;
  boots: number;
  skill: number;
  query: string;
  vsOpen: boolean;
  vsQuery: string;
  applying: boolean;
  /** Strong picks for the lane, shown before a champion is chosen. */
  suggestions: Suggestion[] | null;
  /** ARAM: the bench (or Mayhem's cards) ranked by the ARAM tier list, and which champions that was read for. */
  bench: Suggestion[] | null;
  benchKey: string;
  /** Enemy team the plan was made for. */
  threats: string;
  /** Live game numbers or the build (a game in progress opens on the live view). */
  view: "build" | "live";
  /** ARAM: Mayhem: which augment rarity the list shows. */
  augment: "all" | Augment["rarity"];
  /** The Suggestions tab is open (the strong picks for the lane), instead of the champion's builds. */
  suggest: boolean;
  /** The Pro builds tab is open (OP.GG's esports site). */
  pro: boolean;
  proRegion: string;
  /** Lane filter of the pro games, empty = every lane. */
  proLane: string;
  proList: ProList | null;
  /** What the list was read for (champion, region, lane). */
  proKey: string;
  proLoading: boolean;
  proError: string;
  /** The pro game picked on the list, and its build. */
  proChosen: ProGame | null;
  proDetail: ProDetail | null;
  proDetailLoading: boolean;
  proDetailFailed: boolean;
  /** Where the build in the client comes from: this page's Builds tab or the chosen pro game. */
  source: "builds" | "pro";
  /** The build picked by hand last time for this champion, lane and mode (null when none). */
  last: LastPick | null;
  /** The last pick could only be followed in part (OP.GG's lists changed): the status line says so. */
  lastNote: boolean;
}

let champSelect: ChampSelect = { active: false, championId: 0, locked: false, position: "", mode: null, queueId: 0, enemies: [], opponent: 0, mayhem: false, bench: [], choices: [], rerolls: 0, allies: [] };
const currentThreats = (): Threats => threatsOf(champSelect.active ? champSelect.enemies : []);
let prefs: BuildPrefs = { experimental: false, openOnChampSelect: true, autoRunes: true, autoSpells: true, autoItems: true };
let page: { state: PageState; render: () => void; load: () => Promise<void>; close: () => void; plan: (explicit?: boolean) => Promise<void>; bench: () => Promise<void>; teams: () => void; status: () => void } | null = null;

/** The champions to rank before and during an ARAM pick: Mayhem's cards, else the bench. */
const offered = (): number[] => (champSelect.active ? (champSelect.choices.length ? champSelect.choices : champSelect.bench) : []);

const selectionOf = (state: PageState): BuildSelection => ({ starter: state.starter, core: state.core, boots: state.boots });

/** Every list opens on its best entry for the chosen sort. */
function chooseTops(state: PageState, build: ChampionBuild): void {
  const top = <T extends Rates>(list: T[]) => ranked(list, state.sort)[0]?.index ?? 0;
  state.rune = top(build.runePages);
  state.spells = top(build.spells);
  state.starter = top(build.starterItems);
  state.core = top(build.coreItems);
  state.boots = top(build.boots);
  state.skill = top(build.skills);
}

const runeName = (state: PageState, build: ChampionBuild): string =>
  runeNameFor(championName(state.championId), build.position, build.mode !== "ranked", build.mode === "mayhem");

const itemSetTitle = (state: PageState): string =>
  itemSetTitleFor(
    championName(state.championId),
    META[String(state.championId)]?.d === "M" ? "AP" : "AD",
    state.target ? championName(state.target) : "",
    state.mode !== "ranked",
    state.mode === "mayhem",
  );

type Parts = { runes: boolean; spells: boolean; items: boolean };
type Part = keyof Parts;
const PARTS: Part[] = ["runes", "spells", "items"];
const AUTO: Record<Part, "autoRunes" | "autoSpells" | "autoItems"> = { runes: "autoRunes", spells: "autoSpells", items: "autoItems" };
const PART_NAME: Record<Part, MessageKey> = { runes: "builds.part.runes", spells: "builds.part.spells", items: "builds.part.items" };

/** What was last put into the client, per part, so the same choice is not sent twice. */
const applied: Record<Part, string> = { runes: "", spells: "", items: "" };

/** The quiet line about the client: what is in it, or why a choice is not. */
let applyInfo: { kind: "none" | "busy" | "ok" | "fail"; text: string } = { kind: "none", text: "" };

const gameKey = (game: ProGame): string => `${game.gameId}:${game.participantId}`;
/** The pro game the client's build follows, when the last choice was made on the Pro builds tab. */
const pickedGame = (state: PageState): ProGame | null => (state.source === "pro" ? state.proChosen : null);

/** Identity of what a part would send: the same text means the client already has it. */
function partKey(state: PageState, part: Part): string {
  const game = pickedGame(state);
  if (game) return `pro:${state.championId}:${gameKey(game)}`;
  const build = state.build;
  if (!build) return "";
  const base = `${state.championId}:${build.position}:${state.target}`;
  if (part === "runes") return `${base}:${build.runePages[state.rune]?.perks.join(",") ?? ""}`;
  if (part === "spells") return `${base}:${build.spells[state.spells]?.ids.join(",") ?? ""}`;
  const plan = state.plan;
  return `${base}:${plan ? [plan.starter, plan.core, plan.order, plan.situational, plan.boots].map((ids) => ids.join(",")).join("|") : ""}`;
}

/** Whether this part can go into the client now: Mayhem has no runes, spells only exist in champ select. */
const sendable = (state: PageState, part: Part): boolean => (part === "runes" ? state.mode !== "mayhem" : part === "spells" ? champSelect.active : true);

/** The client is in champ select with the champion this page shows. */
const inPick = (state: PageState): boolean =>
  champSelect.active && champSelect.mode !== null && state.championId === champSelect.championId && state.view === "build";

/** There is something to send: the build of the page, or the chosen pro game once its details are in. */
function ready(state: PageState): boolean {
  if (!inPick(state)) return false;
  if (pickedGame(state)) return !state.proDetailLoading && !state.proDetailFailed;
  return Boolean(state.build && state.plan && state.build.championId === state.championId) && !state.loading;
}

/** Parts the client does not have yet (what "Apply now" sends). */
const unsent = (state: PageState): Part[] => (ready(state) ? PARTS.filter((part) => sendable(state, part) && applied[part] !== partKey(state, part)) : []);

function applyRequest(state: PageState, build: ChampionBuild, parts: Parts): ApplyRequest {
  return {
    championId: state.championId,
    mode: state.mode,
    position: build.position,
    target: state.target,
    runePage: parts.runes && state.mode !== "mayhem" ? state.rune : null,
    runeName: runeName(state, build),
    spells: parts.spells ? state.spells : null,
    itemSet: parts.items
      ? {
          title: itemSetTitle(state),
          starter: t("builds.starter"),
          core: t("builds.coreOrder"),
          finalBuild: t("builds.coreFinal"),
          situational: t("builds.situationalItems"),
          boots: t("builds.bootsOptions"),
        }
      : null,
    selection: selectionOf(state),
    threats: currentThreats(),
  };
}

function proApplyRequest(game: ProGame, parts: Parts): ProApplyRequest {
  const champion = championName(game.championId);
  return {
    game,
    runes: parts.runes,
    spells: parts.spells,
    items: parts.items,
    runeName: proRuneNameFor(champion),
    itemSet: {
      title: proSetTitleFor(champion, game.nickname),
      starter: t("builds.starter"),
      core: t("builds.coreOrder"),
      finalBuild: t("builds.coreFinal"),
      boots: t("builds.bootsOptions"),
    },
  };
}

async function apply(state: PageState, parts: Parts): Promise<void> {
  const game = pickedGame(state);
  if (!game && !state.build) return;
  const asked = PARTS.filter((part) => parts[part]);
  for (const part of asked) applied[part] = partKey(state, part);
  state.applying = true;
  applyInfo = { kind: "busy", text: t("builds.status.sending") };
  page?.status();
  try {
    const result = game ? await api.applyProBuild(proApplyRequest(game, parts)) : await api.applyBuild(applyRequest(state, state.build!, parts));
    const done: Record<Part, boolean> = { runes: result.runes !== null, spells: result.spells, items: result.itemSet };
    // A part the client did not take is asked for again by the next try.
    for (const part of asked) if (!done[part]) applied[part] = "";
    const sent = asked.filter((part) => done[part]).map((part) => t(PART_NAME[part]));
    applyInfo = result.errors.length
      ? { kind: "fail", text: [...new Set(result.errors.map((code) => errorText(code)))].join(" ") }
      : { kind: sent.length ? "ok" : "none", text: sent.length ? t("builds.status.sent", { parts: sent.join(", ") }) : "" };
  } catch (error) {
    for (const part of asked) applied[part] = "";
    applyInfo = { kind: "fail", text: describe(error) };
  } finally {
    state.applying = false;
    page?.status();
  }
}

/** Send what the automatic switches (Settings) allow, once the pick is locked or the player just chose something. */
let autoTimer = 0;
function scheduleAuto(delay = 700, explicit = false): void {
  window.clearTimeout(autoTimer);
  autoTimer = window.setTimeout(() => {
    const state = page?.state;
    if (!state) return;
    if (state.applying) return scheduleAuto(300, explicit);
    // A choice made by hand goes at once; what the page opens with waits for the lock.
    if (!ready(state) || (!explicit && !champSelect.locked)) return page?.status();
    const wanted = PARTS.filter((part) => prefs[AUTO[part]] && sendable(state, part) && applied[part] !== partKey(state, part));
    if (wanted.length) void apply(state, { runes: wanted.includes("runes"), spells: wanted.includes("spells"), items: wanted.includes("items") });
    else page?.status();
  }, delay);
}

// ---------------------------------------------------------------- html

const arrow = `<span class="item-arrow">›</span>`;

/** One big number with its label (the strip under the champion's name). */
const statTile = (label: string, value: string, key: string, tone = ""): string =>
  `<div class="stat-tile"><b class="${tone}" data-roll-key="${key}">${esc(value)}</b><span>${esc(label)}</span></div>`;

function headHtml(state: PageState): string {
  const build = state.build;
  const status = liveGame && !champSelect.active
    ? `<span class="build-status is-live">${esc(t("live.tab"))}</span>`
    : champSelect.active
    ? `<span class="build-status is-live">${esc(champSelect.championId ? t(champSelect.locked ? "builds.locked" : "builds.hovering") : t("builds.waiting"))}</span>`
    : `<span class="build-status">${esc(t("builds.browsing"))}</span>`;
  const enemies = champSelect.active && champSelect.enemies.length
    ? (() => {
        const threats = currentThreats();
        return `<div class="build-enemies"><span>${esc(t("builds.enemyTeam"))}</span>${champSelect.enemies.map((id) => `<img src="${esc(championIcon(id))}" alt="" data-tooltip="${esc(championName(id))}" draggable="false" />`).join("")}<em>${esc(t("builds.enemyDamage", { magic: threats.magic, physical: threats.physical }))}</em></div>`;
      })()
    : "";
  const matches = state.query
    ? championChoices().filter((champion) => champion.name.toLowerCase().includes(state.query.toLowerCase())).slice(0, 8)
    : [];
  const shown = build?.matchup ?? null;
  const tiles = build && !state.suggest && !state.pro
    ? [
        build.tier ? statTile(t("builds.tierLabel"), String(build.tier), "tier") : "",
        statTile(t("stats.winRate"), percent(build.winRate), "wr", rateTone(build.winRate)),
        statTile(t("builds.pickRate"), percent(build.pickRate), "pr"),
        build.banRate ? statTile(t("builds.banRate"), percent(build.banRate), "br") : "",
        statTile(t("builds.gamesLabel"), count(build.games), "gm"),
      ].join("")
    : "";
  return `
    <div class="build-champion">
      ${state.championId ? `<img class="build-portrait" src="${esc(championIcon(state.championId))}" alt="" draggable="false" />` : `<span class="asset-blank build-portrait"></span>`}
      <div class="build-title">
        <h2>${esc(state.championId ? championName(state.championId) : t("builds.pick"))}</h2>
        <div class="build-meta">
          ${status}
          ${shown && state.target && !state.pro ? `<span class="build-vs-note">${esc(t("builds.vsNote", { champion: championName(state.target), rate: percent(shown.winRate), count: count(shown.games) }))}</span>` : ""}
        </div>
        ${enemies}
      </div>
      ${tiles ? `<div class="build-stats">${tiles}</div>` : ""}
    </div>
    <div class="build-controls">
      ${liveGame ? `
      <div class="segmented build-views">
        <button data-build-view="live" aria-pressed="${state.view === "live"}">${esc(t("live.tab"))}</button>
        <button data-build-view="build" aria-pressed="${state.view === "build"}">${esc(t("live.buildTab"))}</button>
      </div>` : ""}
      ${champSelect.active && champSelect.opponent && champSelect.opponent !== state.target && champSelect.opponent !== state.championId && state.championId && !state.pro
        ? `<button class="btn btn-ghost btn-small build-opponent" data-build-vs="${champSelect.opponent}" data-tooltip="${esc(t("builds.vsOpponentHint"))}"><img src="${esc(championIcon(champSelect.opponent))}" alt="" draggable="false" /><span>${esc(t("builds.vsOpponent", { champion: championName(champSelect.opponent) }))}</span></button>`
        : ""}
      <div class="build-search">
        <label class="search">${icon("search", 14)}<input data-build-search type="search" placeholder="${esc(t("builds.search"))}" value="${esc(state.query)}" /></label>
        ${matches.length ? `<ul class="build-results">${matches.map((champion) => `
          <li><button data-build-champion="${champion.id}"><img src="${esc(championIcon(champion.id))}" alt="" draggable="false" />${esc(champion.name)}</button></li>`).join("")}</ul>` : ""}
      </div>
      <button class="icon-btn profile-close" data-build="close" aria-label="${esc(t("common.close"))}">${icon("x", 16)}</button>
    </div>`;
}

/** Source, mode, lane and matchup: stays on screen while the content below changes. */
function toolbarHtml(_state: PageState): string {
  const laneButtons = `<div class="lane-row build-lanes" data-build-group="lane">${LANES.map(([lane, label]) => `<button class="lane-btn" data-build-lane="${lane}" aria-pressed="false" aria-label="${esc(t(label))}">${laneGlyph(lane, 26)}</button>`).join("")}</div>`;
  return `
    <div class="stats-toolbar build-toolbar">
      <div class="build-toolbar-main">
        <div class="segmented is-big build-tabs" data-build-group="tab">
          <button data-build-tab="suggest" aria-pressed="false">${icon("sparkles", 15)}<span>${esc(t("builds.tabSuggest"))}</span></button>
          <button data-build-tab="builds" aria-pressed="false">${icon("swords", 15)}<span>${esc(t("builds.tabBuilds"))}</span></button>
          <button data-build-tab="pro" aria-pressed="false">${icon("trophy", 15)}<span>${esc(t("builds.tabPro"))}</span></button>
        </div>
        <div class="segmented is-big" data-build-group="mode">
          <button data-build-mode="ranked" aria-pressed="false">${esc(t("builds.ranked"))}</button>
          <button data-build-mode="aram" aria-pressed="false">${esc(t("builds.aramLabel"))}</button>
          <button data-build-mode="mayhem" aria-pressed="false">${esc(t("builds.aramMayhem"))}</button>
        </div>
        ${laneButtons}
      </div>
      <div class="build-toolbar-side">
        <div class="build-apply" data-build-status aria-live="polite"></div>
        <div class="build-vs" data-build-vs-root></div>
      </div>
    </div>`;
}

/** The quiet line about the client next to the matchup menu. */
function statusHtml(state: PageState): string {
  if (applyInfo.kind === "busy") return `<span class="build-apply-text">${esc(applyInfo.text)}</span>`;
  const left = unsent(state);
  if (applyInfo.kind === "fail") {
    return `<span class="build-apply-text is-bad" data-tooltip="${esc(applyInfo.text)}">${esc(t("builds.status.failed", { reason: applyInfo.text }))}</span>
      ${left.length ? `<button class="build-apply-link" data-build-apply-now>${esc(t("builds.status.retry"))}</button>` : ""}`;
  }
  // A switch that is off (Settings): the choice only waits, and one click sends it.
  const waiting = left.filter((part) => !prefs[AUTO[part]]);
  if (waiting.length) {
    return `<span class="build-apply-text">${esc(t("builds.status.pending", { parts: waiting.map((part) => t(PART_NAME[part])).join(", ") }))}</span>
      <button class="build-apply-link" data-build-apply-now>${esc(t("builds.status.sendNow"))}</button>`;
  }
  const note = state.lastNote ? `<span class="build-apply-text">${esc(t("builds.lastOutdated"))}</span>` : "";
  if (applyInfo.kind === "ok" && inPick(state)) return `<span class="build-apply-text is-ok">${icon("check", 13)}${esc(applyInfo.text)}</span>${note}`;
  return note;
}

function vsHtml(state: PageState): string {
  const build = state.build;
  if (state.mode !== "ranked" || !state.championId || state.suggest || state.pro) return "";
  const entry = (id: number, rate?: number, games?: number) => `
    <button class="menu-item${id === state.target ? " is-current" : ""}" role="menuitem" data-build-vs="${id}">
      <img src="${esc(championIcon(id))}" alt="" draggable="false" /><span>${esc(championName(id))}</span>${rate !== undefined ? `<em class="${rateTone(rate)}">${esc(percent(rate))}${games ? ` · ${esc(count(games))}` : ""}</em>` : ""}
    </button>`;
  const enemies = champSelect.active ? champSelect.enemies.filter((id) => id !== state.championId) : [];
  const known = new Map((build?.opponents ?? []).map((opponent) => [opponent.championId, opponent]));
  const search = state.vsQuery.trim().toLowerCase();
  const found = search ? championChoices().filter((champion) => champion.name.toLowerCase().includes(search) && champion.id !== state.championId).slice(0, 8) : [];
  const group = (title: string, rows: string) => (rows ? `<div class="build-vs-group"><span>${esc(title)}</span>${rows}</div>` : "");
  const label = state.target ? t("builds.vs", { champion: championName(state.target) }) : t("builds.vsNone");
  return `
    <button class="btn btn-ghost build-vs-button${state.target ? " is-set" : ""}" data-build-vs-toggle aria-expanded="${state.vsOpen}">
      ${state.target ? `<img src="${esc(championIcon(state.target))}" alt="" draggable="false" />` : ""}<span>${esc(label)}</span>${icon("chevron-down", 13)}
    </button>
    ${state.vsOpen ? `
    <div class="menu build-vs-menu" role="menu">
      <label class="search">${icon("search", 14)}<input data-build-vs-search type="search" placeholder="${esc(t("builds.vsSearch"))}" value="${esc(state.vsQuery)}" /></label>
      <button class="menu-item${state.target ? "" : " is-current"}" role="menuitem" data-build-vs="0"><span>${esc(t("builds.vsNone"))}</span></button>
      ${search
        ? group(t("builds.vsResults"), found.map((champion) => entry(champion.id, known.get(champion.id)?.winRate, known.get(champion.id)?.games)).join(""))
        : group(t("builds.vsEnemies"), enemies.map((id) => entry(id, known.get(id)?.winRate, known.get(id)?.games)).join("")) +
          group(t("builds.vsPopular"), (build?.opponents ?? []).filter((opponent) => !enemies.includes(opponent.championId)).slice(0, 10).map((opponent) => entry(opponent.championId, opponent.winRate, opponent.games)).join(""))}
    </div>` : ""}`;
}

function sortHtml(state: PageState): string {
  return `<div class="segmented build-sort" data-build-group="sort" data-tooltip="${esc(t("builds.sortHint"))}">${SORTS.map(([sort, label]) => `<button data-build-sort="${sort}" aria-pressed="${state.sort === sort}">${esc(t(label))}</button>`).join("")}</div>`;
}

const rates = (set: Rates): string =>
  `<span class="item-rates"><b class="${rateTone(set.winRate)}" data-count>${esc(percent(set.winRate))}</b><em>${esc(t("stats.gamesCount", { count: count(set.games) }))}</em></span>`;

/** One rune tree: its name, then the rows (the first row of four is the keystones), the chosen runes lit. */
function runeTree(styleId: number, rows: number[][], selected: number[]): string {
  return `
    <div class="rune-tree">
      <div class="rune-tree-head">${styleImage(styleId, 28)}<span>${esc(assets?.styles[styleId]?.name ?? "")}</span></div>
      ${rows.map((row, index) => `
        <div class="rune-row${index === 0 && rows.length === 4 ? " is-keystones" : ""}">${row.map((perk) => {
          const chosen = selected.includes(perk);
          return `<span class="rune${chosen ? " is-chosen" : ""}">${perkImage(perk, index === 0 && rows.length === 4 ? 52 : 40)}</span>`;
        }).join("")}</div>`).join("")}
    </div>`;
}

/** The two trees and the shards of one rune page (`perks`: keystone, three, two, three shards). */
function runeBoard(primaryStyle: number, subStyle: number, perks: number[]): string {
  if (!assets) return `<p class="muted">${esc(t("builds.loadingAssets"))}</p>`;
  const primary = assets.styles[primaryStyle]?.slots ?? [];
  const secondary = assets.styles[subStyle]?.slots ?? [];
  const shards = primary.slice(4);
  return `
    <div class="rune-trees">
      ${runeTree(primaryStyle, primary.slice(0, 4), perks)}
      ${runeTree(subStyle, secondary.slice(1, 4), perks)}
      <div class="rune-tree is-shards">
        <div class="rune-tree-head"><span>${esc(t("builds.shards"))}</span></div>
        ${shards.map((row, index) => `
          <div class="rune-row">${row.map((perk) => `<span class="rune is-shard${perks[6 + index] === perk ? " is-chosen" : ""}">${perkImage(perk, 30)}</span>`).join("")}</div>`).join("")}
      </div>
    </div>`;
}

/** The level-by-level skill grid with its max order on top. */
function skillGrid(order: string[], priority: string[]): string {
  return `
    ${priority.length ? `<div class="skill-max">${priority.map((skill) => `<span class="skill-key is-big">${esc(skill)}</span>`).join(arrow)}</div>` : ""}
    <div class="skill-grid" style="--levels:${order.length}">
      ${SKILLS.map((skill) => `
        <span class="skill-name">${esc(skill)}</span>
        ${order.map((level) => `<span class="skill-cell${level === skill ? ` is-on${skill === "R" ? " is-ult" : ""}` : ""}">${level === skill ? esc(skill) : ""}</span>`).join("")}`).join("")}
      <span></span>${order.map((_, index) => `<span class="skill-level">${index + 1}</span>`).join("")}
    </div>`;
}

// ---- panel bodies (each is redrawn on its own when its choice changes)

const itemNameOf = (id: number): string => assets?.items[id]?.name ?? "";
const sameSet = (left: number[], right: number[]): boolean => left.length === right.length && [...left].sort().join(",") === [...right].sort().join(",");

/** The options worth listing: the same items in another order are one entry, and ones with a handful of games are left out
 *  (the chosen one always stays). */
function worthListing<T extends Rates & { ids?: number[] }>(entries: { item: T; index: number }[], chosen: number, most: number, limit: number): { item: T; index: number }[] {
  const floor = Math.max(30, most * 0.03);
  const kept: { item: T; index: number }[] = [];
  for (const entry of entries) {
    const picked = entry.index === chosen;
    if (!picked && entry.item.games < floor) continue;
    if (!picked && entry.item.ids && kept.some((other) => other.item.ids && sameSet(other.item.ids, entry.item.ids!))) continue;
    kept.push(entry);
  }
  // The chosen one is shown even beyond the limit.
  const shown = kept.slice(0, limit);
  const pick = kept.find((entry) => entry.index === chosen);
  if (pick && !shown.includes(pick)) shown.push(pick);
  return shown;
}

/** Each build as one row: a name from what sets it apart, the whole path with the items shared with the main build dimmed and
 *  the different ones lit, its win rate and how far it is from the main build's. */
function buildsBody(state: PageState, build: ChampionBuild): string {
  const all = ranked(build.coreItems, state.sort);
  if (!all.length) return `<p class="muted">${esc(t("builds.noData"))}</p>`;
  const most = Math.max(0, ...build.coreItems.map((entry) => entry.games));
  const list = worthListing(all, state.core, most, 6);
  if (!list.length) list.push(all[0]);
  const main = list[0];
  const mainIds = new Set(main.item.ids);
  const used = new Set<string>();
  const rows = list.map(({ item, index }, place) => {
    // What sets the build apart: its items the main build lacks, else the ones standing at another place than in the main
    // build, else its last item. A name already taken by an earlier row gets the row's number.
    const lacking = item.ids.filter((id) => !mainIds.has(id));
    const moved = item.ids.filter((id, position) => id !== main.item.ids[position]);
    const different = lacking.length ? lacking : moved.length ? moved : item.ids.slice(-1);
    let name = place === 0
      ? t("builds.mainBuild")
      : different.length >= 2
        ? t("builds.withItems", { first: itemNameOf(different[0]), second: itemNameOf(different[1]) })
        : t("builds.withItem", { item: itemNameOf(different[0]) });
    if (used.has(name)) name = `${name} (${place + 1})`;
    used.add(name);
    const delta = (item.winRate - main.item.winRate) * 100;
    const tag = place === 0 ? "" : `<small class="build-delta ${delta >= 0.05 ? "is-good" : delta <= -0.05 ? "is-bad" : ""}">${esc(t("builds.vsMain", { delta: `${delta >= 0 ? "+" : "−"}${Math.abs(delta).toFixed(1)}%` }))}</small>`;
    const path = item.ids.map((id) => `<span class="bi${place === 0 ? "" : mainIds.has(id) ? " is-same" : " is-diff"}">${itemImage(id, 38)}</span>`).join(arrow);
    return `
    <button class="build-row${index === state.core ? " is-selected" : ""}" data-build-core="${index}">
      <em class="build-rank">${place + 1}</em>
      <span class="build-main"><b class="build-name">${esc(name)}</b><span class="item-icons is-path">${path}</span></span>
      <span class="build-rate">${rates(item)}${tag}</span>
    </button>`;
  }).join("");
  return `<div class="build-rows">${rows}</div><p class="muted build-hint">${esc(t("builds.diffHint"))}</p>`;
}

function runesBody(state: PageState, build: ChampionBuild): string {
  const options = ranked(build.runePages, state.sort);
  const page = build.runePages[state.rune] ?? build.runePages[0];
  return `
    <div class="rune-options">${options.slice(0, 6).map(({ item, index }) => `
      <button class="rune-option${index === state.rune ? " is-selected" : ""}" data-build-rune="${index}">
        <span class="rune-option-icons">${perkImage(item.perks[0], 46)}${styleImage(item.subStyle, 26)}</span>
        <span class="rune-option-rates"><b class="${rateTone(item.winRate)}">${esc(percent(item.winRate))}</b><em>${esc(t("stats.gamesCount", { count: count(item.games) }))}</em></span>
      </button>`).join("")}
    </div>
    ${runeBoard(page.primaryStyle, page.subStyle, page.perks)}`;
}

function spellsBody(state: PageState, build: ChampionBuild): string {
  return `<div class="spell-options">${ranked(build.spells, state.sort).map(({ item, index }) => `
    <button class="spell-option${index === state.spells ? " is-selected" : ""}" data-build-spells="${index}">
      <span class="spell-icons">${item.ids.map((id) => spellImage(id, 48)).join("")}</span>
      ${rates(item)}
    </button>`).join("")}</div>`;
}

const REASONS: Record<string, MessageKey> = {
  magicResist: "builds.reason.magicResist", armor: "builds.reason.armor", antiHeal: "builds.reason.antiHeal",
};

function itemsBody(state: PageState, build: ChampionBuild): string {
  const plan = state.plan;
  if (!plan) return `<p class="muted">${esc(t("builds.loading"))}</p>`;
  const adapted = new Map(plan.adapted.map((entry) => [entry.item, entry.reason]));
  const step = (id: number, index: number) => {
    const reason = adapted.get(id);
    return `
      <span class="plan-step${reason ? " is-adapted" : ""}" ${reason ? `data-tooltip="${esc(`${assets?.items[id]?.name ?? ""} · ${t(REASONS[reason])}`)}"` : ""}>
        ${itemImage(id, 52)}
        <em>${index + 1}</em>
      </span>`;
  };
  const starters = worthListing(ranked(build.starterItems, state.sort), state.starter, Math.max(0, ...build.starterItems.map((entry) => entry.games)), 3);
  const boots = worthListing(ranked(build.boots, state.sort), state.boots, Math.max(0, ...build.boots.map((entry) => entry.games)), 3);
  return `
    ${starters.length ? `
    <div class="item-section">
      <h4 class="sub-head"><span>${esc(t("builds.starter"))}</span></h4>
      <div class="opt-row">${starters.map(({ item, index }) => `
        <button class="opt${index === state.starter ? " is-selected" : ""}" data-build-starter="${index}">
          <span class="item-icons">${item.ids.map((id) => itemImage(id, 40)).join("")}</span>${rates(item)}
        </button>`).join("")}</div>
    </div>` : ""}
    <div class="item-section">
      <h4 class="sub-head"><span>${esc(t("builds.coreOrder"))}</span><em>${esc(t("builds.coreHint"))}</em></h4>
      <div class="plan-steps">${plan.core.map(step).join("")}</div>
    </div>
    <div class="item-section">
      <h4 class="sub-head"><span>${esc(t("builds.coreFinal"))}</span><em>${esc(t("builds.finalHint"))}</em></h4>
      <div class="plan-steps">${plan.order.map(step).join("")}</div>
      ${plan.adapted.length ? `
        <div class="plan-adapted">
          <span>${esc(t("builds.adaptedTitle"))}</span>
          ${plan.adapted.map((entry) => `<span class="plan-chip">${itemImage(entry.item, 20)}${esc(assets?.items[entry.item]?.name ?? "")} · ${esc(t(REASONS[entry.reason]))}</span>`).join("")}
        </div>` : ""}
    </div>
    ${plan.situational.length ? `
    <div class="item-section">
      <h4 class="sub-head"><span>${esc(t("builds.situationalItems"))}</span></h4>
      <div class="item-grid">${plan.situational.map((id) => {
        const set = build.situational.find((entry) => entry.ids[0] === id);
        return `<span class="item-cell">${itemImage(id, 46)}${set ? `<em class="${rateTone(set.winRate)}">${esc(percent(set.winRate, 0))}</em>` : ""}</span>`;
      }).join("")}</div>
    </div>` : ""}
    ${boots.length ? `
    <div class="item-section">
      <h4 class="sub-head"><span>${esc(t("builds.bootsOptions"))}</span></h4>
      <div class="opt-row">${boots.map(({ item, index }) => `
        <button class="opt${index === state.boots ? " is-selected" : ""}" data-build-boots="${index}">
          <span class="item-icons">${item.ids.map((id) => itemImage(id, 40)).join("")}</span>${rates(item)}
        </button>`).join("")}</div>
    </div>` : ""}`;
}

function skillsBody(state: PageState, build: ChampionBuild): string {
  const skills = build.skills[state.skill] ?? build.skills[0];
  if (!skills) return `<p class="muted">${esc(t("builds.noData"))}</p>`;
  return `
    <div class="skill-options">${build.skills.map((option, index) => `
      <button class="skill-option${index === state.skill ? " is-selected" : ""}" data-build-skill="${index}">
        <span class="skill-priority">${option.priority.map((skill) => `<span class="skill-key">${esc(skill)}</span>`).join(arrow)}</span>${rates(option)}
      </button>`).join("")}</div>
    ${skillGrid(skills.order, [])}`;
}

function matchupsBody(build: ChampionBuild): string {
  const list = (label: string, entries: ChampionBuild["weakAgainst"]) => entries.length ? `
    <div class="matchup-block">
      <h4 class="sub-head"><span>${esc(label)}</span></h4>
      <div class="matchups">${entries.map((entry) => `
        <button class="matchup" data-build-vs="${entry.championId}" data-tooltip="${esc(`${championName(entry.championId)} · ${t("stats.gamesCount", { count: count(entry.games) })}`)}">
          <img src="${esc(championIcon(entry.championId))}" alt="" draggable="false" />
          <b class="${rateTone(entry.winRate)}" data-count>${esc(percent(entry.winRate))}</b>
        </button>`).join("")}
      </div>
    </div>` : "";
  return list(t("builds.weakAgainst"), build.weakAgainst) + list(t("builds.strongAgainst"), build.strongAgainst);
}

/** OP.GG's augment picture: from the app's cache in the app, straight from OP.GG in the browser preview. */
const augmentImage = (file: string): string =>
  "__TAURI_INTERNALS__" in window ? gameImage(file) : `https://opgg-static.akamaized.net/meta/images/lol/latest/aram-augment/${file.replace(/^x-aug\//, "")}`;

function augmentsTools(state: PageState): string {
  const options: ["all" | Augment["rarity"], MessageKey][] = [["all", "builds.augmentAll"], ["prismatic", "builds.rarity.prismatic"], ["gold", "builds.rarity.gold"], ["silver", "builds.rarity.silver"]];
  return `<div class="segmented build-sort" data-build-group="augment">${options.map(([key, label]) => `<button data-build-augment="${key}" aria-pressed="${state.augment === key}">${esc(t(label))}</button>`).join("")}</div>`;
}

function augmentsBody(state: PageState, build: ChampionBuild): string {
  if (!build.augments.length) return `<p class="muted">${esc(t("builds.augmentsNone"))}</p>`;
  const list = build.augments.filter((augment) => state.augment === "all" || augment.rarity === state.augment).slice(0, 14);
  return `
    <div class="augment-list">${list.map((augment) => `
      <div class="augment-row" data-tooltip="${esc(augment.description)}">
        <img class="augment-icon is-${augment.rarity}" src="${esc(augmentImage(augment.icon))}" alt="" draggable="false" />
        <span class="augment-name"><b>${esc(augment.name)}</b><em class="augment-rarity is-${augment.rarity}">${esc(t(`builds.rarity.${augment.rarity}` as MessageKey))}</em></span>
        <span class="build-tier tier-${Math.max(1, augment.tier)}">${esc(augment.tier === 0 ? t("builds.augmentOp") : t("builds.tier", { tier: augment.tier }))}</span>
        <span class="augment-numbers" data-tooltip="${esc(t("builds.augmentScore", { rate: percent(augment.pickRate) }))}"><b>${esc(augment.performance.toFixed(1))}</b><em>${esc(percent(augment.pickRate))}</em></span>
      </div>`).join("")}
    </div>
    <p class="muted augment-source">${esc(t("builds.augmentSource"))}</p>`;
}

type PanelName = "builds" | "runes" | "spells" | "items" | "skills" | "matchups" | "augments";
const panelBody = (name: PanelName, state: PageState, build: ChampionBuild): string =>
  ({ builds: buildsBody, runes: runesBody, spells: spellsBody, items: itemsBody, skills: skillsBody, augments: augmentsBody, matchups: (_: PageState, b: ChampionBuild) => matchupsBody(b) })[name](state, build);

const panel = (name: PanelName, title: string, tools: string, state: PageState, build: ChampionBuild): string => `
  <section class="profile-panel build-panel" data-panel="${name}" data-reveal>
    <header class="panel-head"><h3>${esc(title)}</h3><div class="build-head-tools">${tools}</div></header>
    <div class="build-panel-body">${panelBody(name, state, build)}</div>
  </section>`;

// ---- the build picked by hand last time

/** `champion:lane:mode`: the key the last pick is kept under. */
const lastKeyOf = (state: PageState): string => (state.build ? `${state.championId}:${state.build.position || "any"}:${state.mode}` : "");

/** What the page has chosen right now, in the shape that is kept. */
function currentPick(state: PageState): Omit<LastPick, "at"> | null {
  const game = pickedGame(state);
  if (game) return { source: "pro", rune: null, spells: [], starter: [], core: [], boots: [], game };
  const build = state.build;
  if (!build) return null;
  const page = state.mode === "mayhem" ? undefined : build.runePages[state.rune];
  return {
    source: "builds",
    rune: page ? { primaryStyle: page.primaryStyle, subStyle: page.subStyle, perks: page.perks } : null,
    spells: build.spells[state.spells]?.ids ?? [],
    starter: build.starterItems[state.starter]?.ids ?? [],
    core: build.coreItems[state.core]?.ids ?? [],
    boots: build.boots[state.boots]?.ids ?? [],
    game: null,
  };
}

const joined = (ids: number[] | undefined): string => (ids ?? []).join(",");

/** The kept pick is what the page has chosen now. */
function isCurrent(state: PageState, pick: LastPick): boolean {
  const now = currentPick(state);
  if (!now || now.source !== pick.source) return false;
  if (pick.source === "pro") return Boolean(pick.game && now.game && gameKey(pick.game) === gameKey(now.game));
  return joined(now.rune?.perks) === joined(pick.rune?.perks) && joined(now.spells) === joined(pick.spells) && joined(now.starter) === joined(pick.starter) &&
    joined(now.core) === joined(pick.core) && joined(now.boots) === joined(pick.boots);
}

/** Select, in this build's lists, what the kept pick holds; a part no longer listed keeps the best entry. Says how many of
 *  the pick's parts were found and how many it has. */
function selectKept(state: PageState, build: ChampionBuild, pick: LastPick): { matched: number; total: number } {
  let matched = 0;
  let total = 0;
  const find = (list: { ids: number[] }[], ids: number[]): number => list.findIndex((entry) => joined(entry.ids) === joined(ids));
  const set = (field: "spells" | "starter" | "core" | "boots", ids: number[], list: { ids: number[] }[]) => {
    if (!ids.length) return;
    total += 1;
    const index = find(list, ids);
    if (index >= 0) {
      state[field] = index;
      matched += 1;
    }
  };
  set("spells", pick.spells, build.spells);
  set("starter", pick.starter, build.starterItems);
  set("core", pick.core, build.coreItems);
  set("boots", pick.boots, build.boots);
  if (pick.rune && state.mode !== "mayhem") {
    total += 1;
    const index = build.runePages.findIndex((page) => joined(page.perks) === joined(pick.rune!.perks));
    if (index >= 0) {
      state.rune = index;
      matched += 1;
    }
  }
  return { matched, total };
}

/** Whether the page is on the best entry of every list. */
function isBest(state: PageState): boolean {
  const build = state.build;
  if (!build || state.source === "pro") return false;
  const top = <T extends Rates>(list: T[]) => ranked(list, state.sort)[0]?.index ?? 0;
  return state.rune === top(build.runePages) && state.spells === top(build.spells) && state.starter === top(build.starterItems) && state.core === top(build.coreItems) && state.boots === top(build.boots);
}

function lastPickHtml(state: PageState): string {
  const pick = state.last;
  if (!pick || state.suggest || state.pro) return "";
  const game = pick.game;
  if (pick.source === "pro" && !game) return "";
  const who = pick.source === "pro" ? t("builds.lastFromPro", { player: game?.nickname ?? "" }) : t("builds.lastFromBuilds");
  const rune = pick.source === "pro" ? (game ? `${perkImage(game.keystone, 34)}${styleImage(game.secondaryStyle, 22)}` : "") : pick.rune ? `${perkImage(pick.rune.perks[0], 34)}${styleImage(pick.rune.subStyle, 22)}` : "";
  const spells = (pick.source === "pro" ? game?.spells ?? [] : pick.spells).map((id) => spellImage(id, 30)).join("");
  const items = pick.source === "pro"
    ? (game?.items ?? []).slice(0, 6).map((id) => itemImage(id, 32)).join("")
    : [...pick.starter.slice(0, 1), ...pick.core, ...pick.boots.slice(0, 1)].map((id) => itemImage(id, 32)).join("");
  const now = isCurrent(state, pick);
  return `
    <section class="profile-panel last-pick" data-last-pick data-reveal>
      <div class="last-pick-who"><b>${esc(t("builds.lastPicked"))}</b><span>${esc(who)} · ${esc(ago(pick.at))}</span></div>
      <div class="last-pick-set">${rune ? `<span class="last-pick-runes">${rune}</span>` : ""}${spells ? `<span class="last-pick-spells">${spells}</span>` : ""}<span class="last-pick-items">${items}</span></div>
      <div class="last-pick-buttons">
        <button class="btn ${now ? "btn-ghost" : "btn-primary"}" data-build-last ${now ? "disabled" : ""}>${esc(t(now ? "builds.pickedCurrent" : "builds.pickAgain"))}</button>
        <button class="btn btn-ghost" data-build-best ${isBest(state) ? "disabled" : ""}>${esc(t("builds.bestBuild"))}</button>
      </div>
    </section>`;
}

// ---- pro builds (OP.GG's esports site)

/** "3 hours ago", "yesterday": in the app's language. */
function ago(ms: number): string {
  const seconds = Math.round((ms - Date.now()) / 1000);
  const format = new Intl.RelativeTimeFormat(localeTag(), { numeric: "auto" });
  const span = Math.abs(seconds);
  if (span < 3600) return format.format(Math.round(seconds / 60), "minute");
  if (span < 86400) return format.format(Math.round(seconds / 3600), "hour");
  if (span < 86400 * 45) return format.format(Math.round(seconds / 86400), "day");
  return format.format(Math.round(seconds / (86400 * 30)), "month");
}

const duration = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
const REGIONS = ["kr", "euw", "na", "eune", "br", "jp", "tr", "vn", "oce", "lan", "las", "ru", "tw"];

function proRow(game: ProGame, state: PageState): string {
  const ratio = (game.kills + game.assists) / Math.max(1, game.deaths);
  const chosen = state.proChosen ? gameKey(state.proChosen) === gameKey(game) : false;
  return `
    <button class="pro-row ${game.win ? "is-win" : "is-loss"}${chosen ? " is-selected" : ""}" data-pro-game="${esc(gameKey(game))}">
      <span class="pro-result"><b>${esc(t(game.win ? "pro.win" : "pro.loss"))}</b>${game.position ? laneGlyph(game.position, 18) : ""}</span>
      <span class="pro-who">
        <b>${esc(game.nickname)}</b>
        <em>${esc(game.team || t("pro.solo"))}${game.streamer ? ` · ${esc(t("pro.streamer"))}` : ""}</em>
        <small>${esc(ago(game.createdAtMs))} · ${esc(duration(game.lengthSecs))}</small>
      </span>
      <span class="pro-kda"><b>${game.kills} / <i>${game.deaths}</i> / ${game.assists}</b><small class="${ratio >= 3 ? "is-good" : ratio < 1.5 ? "is-bad" : ""}">${esc(t("pro.kdaRatio", { ratio: ratio.toFixed(2) }))}</small></span>
      <span class="pro-setup">
        <span class="pro-spells">${game.spells.map((id) => spellImage(id, 34)).join("")}</span>
        <span class="pro-runes">${perkImage(game.keystone, 38)}${styleImage(game.secondaryStyle, 24)}</span>
      </span>
      <span class="pro-items">${game.items.slice(0, 6).map((id) => itemImage(id, 38)).join("")}${game.trinket ? `<span class="pro-trinket">${itemImage(game.trinket, 38)}</span>` : ""}</span>
      ${game.opponent ? `<span class="pro-versus" data-tooltip="${esc(t("builds.vs", { champion: championName(game.opponent.championId) }))}"><i>${esc(t("pro.vsShort"))}</i><img src="${esc(championIcon(game.opponent.championId))}" alt="" draggable="false" /><small>${game.opponent.kills}/${game.opponent.deaths}/${game.opponent.assists}</small></span>` : `<span></span>`}
    </button>`;
}

function proSummaryHtml(list: ProList): string {
  const summary = list.summary;
  if (!summary) return "";
  const tone = summary.winRate >= 52 ? "is-good" : summary.winRate < 48 ? "is-bad" : "";
  const group = (title: string, body: string) => `<div class="pro-popular-group"><h4 class="sub-head"><span>${esc(title)}</span></h4><div class="pro-icons">${body}</div></div>`;
  const icons = (entries: { id: number; count: number }[], draw: (id: number) => string) =>
    entries.map((entry) => `<span class="pro-icon">${draw(entry.id)}<em>${entry.count}</em></span>`).join("");
  return `
    <section class="profile-panel pro-summary" data-reveal>
      <div class="pro-tiles">
        <div class="stat-tile"><b data-count>${summary.games}</b><span>${esc(t("pro.lastGames", { count: summary.games }))}</span></div>
        <div class="stat-tile"><b class="${tone}" data-count>${summary.winRate}%</b><span>${esc(t("stats.winRate"))}</span></div>
        <div class="stat-tile"><b data-count>${summary.kda.toFixed(2)}</b><span>${esc(t("pro.kda"))}</span><small>${summary.kills.toFixed(1)} / ${summary.deaths.toFixed(1)} / ${summary.assists.toFixed(1)}</small></div>
      </div>
      <div class="pro-popular">
        ${group(t("pro.keystones"), icons(summary.keystones.slice(0, 3), (id) => perkImage(id, 46)))}
        ${group(t("pro.items"), icons(summary.items.slice(0, 6), (id) => itemImage(id, 46)))}
        ${group(t("pro.spells"), `<span class="pro-icon">${summary.spells.map((id) => spellImage(id, 46)).join("")}<em>${summary.spellsCount}</em></span>`)}
      </div>
    </section>`;
}

function proFiltersHtml(state: PageState): string {
  const lanes: [string, string][] = [["", t("pro.allLanes")], ...LANES.map(([lane, label]): [string, string] => [lane, t(label)])];
  return `
    <div class="pro-filters">
      <div class="select-wrap pro-region"><select data-pro-region aria-label="${esc(t("pro.region"))}">${REGIONS.map((region) => `<option value="${region}"${region === state.proRegion ? " selected" : ""}>${esc(region.toUpperCase())}</option>`).join("")}</select></div>
      <div class="segmented" data-build-group="prolane">${lanes.map(([lane, label]) => `<button data-pro-lane="${lane}" aria-pressed="${lane === state.proLane}">${esc(label)}</button>`).join("")}</div>
    </div>`;
}

/** The list of games (left of the Pro builds tab). */
function proGamesBody(state: PageState): string {
  if (state.proLoading && !state.proList) return `<div class="skeleton-page" aria-busy="true"><span class="skeleton sk-line"></span><span class="skeleton sk-line short"></span><span class="skeleton sk-line"></span><span class="skeleton sk-line short"></span></div>`;
  if (state.proError) return `<div class="profile-empty">${icon("alert", 18)}<div><strong>${esc(t("pro.failedTitle"))}</strong><p>${esc(state.proError)}</p></div></div>`;
  const list = state.proList;
  if (!list?.games.length) return `<p class="muted">${esc(t("pro.none"))}</p>`;
  return `<div class="pro-rows">${list.games.map((game) => proRow(game, state)).join("")}</div>`;
}

/** The chosen game's build (right of the Pro builds tab). */
function proDetailBody(state: PageState): string {
  const game = state.proChosen;
  if (!game) return `<p class="muted">${esc(t("pro.pick"))}</p>`;
  const head = `
    <div class="pro-detail-head">
      <b>${esc(game.nickname)}</b><span>${esc(game.team || t("pro.solo"))} · ${esc(ago(game.createdAtMs))} · ${esc(t("pro.patch", { patch: game.patch }))}</span>
    </div>`;
  const detail = state.proDetail;
  if (state.proDetailLoading && !detail) return `${head}<div class="skeleton-page" aria-busy="true"><span class="skeleton sk-line"></span><span class="skeleton sk-line short"></span><span class="skeleton sk-line"></span></div>`;
  if (state.proDetailFailed || !detail) return `${head}<p class="muted">${esc(t("pro.detailFailed"))}</p>`;
  const step = (id: number, index: number) => `<span class="plan-step">${itemImage(id, 52)}<em>${index + 1}</em></span>`;
  return `
    ${head}
    <h4 class="sub-head"><span>${esc(t("builds.runes"))}</span></h4>
    ${runeBoard(detail.primaryStyle, detail.subStyle, detail.perks)}
    <div class="pro-detail-row">
      <div class="item-section"><h4 class="sub-head"><span>${esc(t("builds.spells"))}</span></h4><div class="spell-icons">${game.spells.map((id) => spellImage(id, 52)).join("")}</div></div>
      ${detail.starter.length ? `<div class="item-section"><h4 class="sub-head"><span>${esc(t("builds.starter"))}</span></h4><div class="item-icons">${detail.starter.map((id) => itemImage(id, 46)).join("")}</div></div>` : ""}
    </div>
    <div class="item-section"><h4 class="sub-head"><span>${esc(t("pro.itemsOrder"))}</span></h4><div class="plan-steps">${detail.order.map(step).join("")}</div></div>
    ${detail.skills.length ? `<div class="item-section"><h4 class="sub-head"><span>${esc(t("builds.skills"))}</span></h4>${skillGrid(detail.skills, detail.priority)}</div>` : ""}`;
}

function proHtml(state: PageState): string {
  const list = state.proList;
  return `
    ${list ? proSummaryHtml(list) : ""}
    <div class="pro-grid">
      <section class="profile-panel pro-games" data-panel="pro-games" data-reveal>
        <header class="panel-head"><h3>${esc(t("pro.recent"))}</h3>${proFiltersHtml(state)}</header>
        <div class="build-panel-body" data-pro-list>${proGamesBody(state)}</div>
      </section>
      <section class="profile-panel pro-detail" data-panel="pro-detail" data-reveal>
        <header class="panel-head"><h3>${esc(t("pro.theirBuild"))}</h3></header>
        <div class="build-panel-body" data-pro-detail>${proDetailBody(state)}</div>
      </section>
    </div>
    <p class="muted build-source">${esc(t("pro.source"))}</p>`;
}

/** Before the pick: the strongest champions for the player's lane. */
function suggestionsHtml(state: PageState): string {
  const lane = LANES.find(([lane]) => lane === (state.position || champSelect.position))?.[1];
  const aram = state.mode !== "ranked";
  const title = aram ? t(offered().length ? "builds.suggestCards" : "builds.suggestAram") : lane ? t("builds.suggestTitle", { lane: t(lane) }) : t("builds.suggestAll");
  const list = state.suggestions;
  return `
    <section class="profile-panel" data-reveal>
      <header class="panel-head"><h3>${esc(title)}</h3><span class="muted">${esc(champSelect.active ? t("builds.waiting") : t(aram ? "builds.suggestNoteAram" : "builds.suggestNote"))}</span></header>
      ${list === null ? `<p class="muted">${esc(t("builds.loading"))}</p>` : `
      <div class="suggestions">${list.map((pick, place) => `
        <button class="suggestion" data-build-champion="${pick.championId}">
          <em class="build-rank">${place + 1}</em>
          <img src="${esc(championIcon(pick.championId))}" alt="" draggable="false" />
          <span><b>${esc(championName(pick.championId))}</b><em><span class="build-tier tier-${pick.tier}">${esc(t("builds.tier", { tier: pick.tier }))}</span> <span class="${rateTone(pick.winRate)}" data-count>${esc(percent(pick.winRate))}</span></em><small>${esc(t("stats.gamesCount", { count: count(pick.games) }))}</small></span>
        </button>`).join("")}
      </div>`}
    </section>`;
}

/** ARAM: the champion held and the bench (or Mayhem's cards), ranked by the ARAM tier list. */
function benchHtml(state: PageState): string {
  const list = state.bench;
  if (state.mode === "ranked" || !champSelect.active || !list?.length) return "";
  return `
    <section class="profile-panel build-bench" data-bench data-reveal>
      <header class="panel-head"><h3>${esc(t(champSelect.choices.length ? "builds.suggestCards" : "builds.benchTitle"))}</h3><span class="muted">${esc(t("builds.benchNote"))}${champSelect.rerolls ? ` · ${esc(t("builds.rerolls", { count: champSelect.rerolls }))}` : ""}</span></header>
      <div class="suggestions">${list.map((pick, place) => `
        <button class="suggestion${pick.championId === state.championId ? " is-selected" : ""}" data-build-champion="${pick.championId}">
          <em class="build-rank">${place + 1}</em>
          <img src="${esc(championIcon(pick.championId))}" alt="" draggable="false" />
          <span><b>${esc(championName(pick.championId))}</b><em><span class="build-tier tier-${pick.tier}">${esc(t("builds.tier", { tier: pick.tier }))}</span> <span class="${rateTone(pick.winRate)}">${esc(percent(pick.winRate))}</span></em><small>${esc(pick.championId === champSelect.championId ? t("builds.benchMine") : t("stats.gamesCount", { count: count(pick.games) }))}</small></span>
        </button>`).join("")}
      </div>
    </section>`;
}

/** What the numbers are in ARAM and ARAM: Mayhem, said plainly. */
function aramNote(state: PageState): string {
  if (state.mode === "ranked") return "";
  if (state.mode === "aram") return `<p class="build-note">${esc(t("builds.aramNote"))}</p>`;
  // Mayhem: its own pages, or (when OP.GG could not be read) the ARAM items.
  return `<p class="build-note">${esc(t(state.build?.source ? "builds.mayhemInfo" : "builds.mayhemNote"))}</p>`;
}

function skeletonHtml(): string {
  const box = (className: string) => `<span class="skeleton ${className}"></span>`;
  const column = `<div class="skeleton-col">${box("sk-title")}${box("sk-line")}${box("sk-line")}${box("sk-line short")}${box("sk-line")}${box("sk-line short")}</div>`;
  return `<div class="skeleton-page build-skeleton" aria-busy="true"><div class="skeleton-row">${column}${column}</div>${box("sk-chart")}</div>`;
}

/** What the area under the toolbar shows right now, and a key that says which kind it is. */
function contentHtml(state: PageState): { kind: string; html: string } {
  if (champSelect.active && champSelect.mode === null) {
    return { kind: "unsupported", html: `<div class="profile-empty">${icon("info", 18)}<div><strong>${esc(t("builds.unsupportedTitle"))}</strong><p>${esc(t("builds.unsupportedText"))}</p></div></div>` };
  }
  if (!state.championId || state.suggest) return { kind: "suggest", html: suggestionsHtml(state) };
  if (state.pro && state.mode === "ranked") return { kind: "pro", html: proHtml(state) };
  if (state.loading && !state.build) return { kind: "loading", html: skeletonHtml() };
  if (state.error) return { kind: "error", html: `<div class="profile-empty">${icon("alert", 18)}<div><strong>${esc(t("builds.failedTitle"))}</strong><p>${esc(state.error)}</p></div></div>` };
  const build = state.build;
  if (!build) return { kind: "empty", html: "" };
  const html = `
    ${aramNote(state)}
    ${benchHtml(state)}
    <div data-last-slot>${lastPickHtml(state)}</div>
    <div class="build-grid">
      <div class="build-col is-builds">
        ${panel("builds", t("builds.buildsTitle"), sortHtml(state), state, build)}
        ${build.weakAgainst.length || build.strongAgainst.length ? panel("matchups", t("builds.matchups"), `<span class="muted">${esc(t("builds.matchupsHint"))}</span>`, state, build) : ""}
      </div>
      <div class="build-col is-runes">
        ${state.mode === "mayhem"
          ? panel("augments", t("builds.augments"), augmentsTools(state), state, build)
          : panel("runes", t("builds.runes"), "", state, build)}
        ${panel("skills", t("builds.skills"), "", state, build)}
      </div>
      <div class="build-col is-items">
        ${panel("spells", t("builds.spells"), "", state, build)}
        ${panel("items", t("builds.fullBuild"), "", state, build)}
      </div>
    </div>
    <p class="muted build-source">${esc(t(state.mode === "mayhem" && build.source ? "builds.sourceMayhem" : "builds.source"))}</p>`;
  return { kind: "build", html };
}

// ---------------------------------------------------------------- page shell

/** A pick or a game has begun: the build page has to be the one on screen. */
let wantFront = false;
let frontWatch: MutationObserver | null = null;

/** Put the build page above everything else in the app, and drop what could cover it: the overlay editor and its positioning window
 *  are closed (what they hold is saved at every change); Settings and other pages stay open underneath and come back when the build
 *  page is closed. Dialogs opened later go on top again. */
function showBuildsOnTop(): void {
  wantFront = true;
  if (document.querySelector(".gov-overlay")) void import("./overlayeditor").then((editor) => editor.closeOverlayEditor());
  void api.gameOverlayPlaceClose().catch(() => undefined);
  raiseBuilds();
}

function raiseBuilds(): void {
  const overlay = document.querySelector<HTMLElement>(".builds-overlay");
  if (!overlay || !wantFront) return;
  wantFront = false;
  overlay.classList.add("is-front");
  frontWatch?.disconnect();
  const root = document.getElementById("modal-root");
  if (!root) return;
  const known = new Set(Array.from(root.children));
  frontWatch = new MutationObserver(() => {
    if (!Array.from(root.children).some((node) => !known.has(node) && !node.classList.contains("overlay-out"))) return;
    overlay.classList.remove("is-front");
    frontWatch?.disconnect();
  });
  frontWatch.observe(root, { childList: true });
}

/** A new champion or mode: the pro games and the chosen one are not the same any more. */
const proReset = (state: PageState, mode: BuildMode): Partial<PageState> => ({
  pro: state.pro && mode === "ranked", proList: null, proKey: "", proLoading: false, proError: "", proChosen: null, proDetail: null,
  proDetailLoading: false, proDetailFailed: false, source: "builds",
});

export function openBuilds(championId = champSelect.championId, mode: BuildMode = champSelect.mode ?? "ranked", position = champSelect.position): void {
  if (page) {
    const state = page.state;
    if (championId !== state.championId || mode !== state.mode || position !== state.position) {
      if (!championId && state.championId && !champSelect.active) return page.render();
      Object.assign(state, { championId, mode, position, target: 0, build: null, plan: null, error: "", vsOpen: false, vsQuery: "", suggest: false, suggestions: championId ? state.suggestions : null, ...proReset(state, mode) });
      void page.load();
    }
    page.render();
    return;
  }
  const state: PageState = {
    championId, mode, position, target: 0, build: null, plan: null, loading: false, error: "", sort: "best",
    rune: 0, spells: 0, starter: 0, core: 0, boots: 0, skill: 0, query: "", vsOpen: false, vsQuery: "", applying: false, augment: "all", suggest: false,
    suggestions: null, bench: null, benchKey: "", threats: "", view: liveGame ? "live" : "build",
    pro: false, proRegion: localStorage.getItem("buildsProRegion") ?? "kr", proLane: "", proList: null, proKey: "", proLoading: false, proError: "",
    proChosen: null, proDetail: null, proDetailLoading: false, proDetailFailed: false, source: "builds", last: null, lastNote: false,
  };
  const overlay = fragment(`
    <div class="profile-overlay builds-overlay" role="dialog" aria-modal="true">
      <div class="profile-page">
        <header class="profile-head build-head"></header>
        <div class="profile-body build-body"></div>
      </div>
    </div>`);
  document.body.append(overlay);
  raiseBuilds();
  const head = $(".build-head", overlay);
  const body = $(".build-body", overlay);
  let titleKey = "";

  /** Header: the champion, its numbers (digits roll to the new value), search and close. */
  const renderHead = () => {
    const focused = document.activeElement instanceof HTMLInputElement && head.contains(document.activeElement) ? document.activeElement : null;
    const old = new Map([...head.querySelectorAll<HTMLElement>("[data-roll-key]")].map((element) => [element.dataset.rollKey!, element.dataset.roll ?? element.textContent ?? ""]));
    head.innerHTML = headHtml(state);
    head.classList.toggle("is-live", state.view === "live" && Boolean(liveGame));
    head.querySelectorAll<HTMLElement>("[data-roll-key]").forEach((element) => {
      const text = element.textContent ?? "";
      const before = old.get(element.dataset.rollKey!);
      if (before === undefined) rollTo(element, text);
      else if (before !== text) {
        element.dataset.roll = before;
        rollTo(element, text);
      } else element.dataset.roll = text;
    });
    // A new champion, lane or matchup: the name comes in word by word out of a blur.
    const key = `${state.championId}:${state.position}:${state.target}`;
    if (key !== titleKey) {
      titleKey = key;
      const title = head.querySelector<HTMLElement>("h2");
      if (title) blurIn(title, 80);
    }
    if (focused?.dataset.buildSearch !== undefined) {
      const input = head.querySelector<HTMLInputElement>("[data-build-search]");
      input?.focus();
      input?.setSelectionRange(state.query.length, state.query.length);
    }
  };

  const viewOf = () => body.querySelector<HTMLElement>(":scope > .build-view");
  const contentOf = () => viewOf()?.querySelector<HTMLElement>(":scope > .build-content") ?? null;

  /** Pressed states, lane shares and the matchup menu of the toolbar (the toolbar itself is kept). */
  const updateToolbar = () => {
    const view = viewOf();
    if (!view) return;
    view.querySelectorAll<HTMLElement>("[data-build-mode]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.buildMode === state.mode));
    });
    const showing = state.suggest || !state.championId ? "suggest" : state.pro && state.mode === "ranked" ? "pro" : "builds";
    view.querySelectorAll<HTMLButtonElement>("[data-build-tab]").forEach((button) => {
      const tab = button.dataset.buildTab;
      button.setAttribute("aria-pressed", String(tab === showing));
      if (tab !== "suggest") button.disabled = !state.championId || (tab === "pro" && state.mode !== "ranked");
      if (tab === "pro") button.setAttribute("data-tooltip", state.mode !== "ranked" ? t("pro.onlyRift") : "");
    });
    const current = state.position || state.build?.position || "";
    const lanes = view.querySelector<HTMLElement>(".build-lanes");
    if (lanes) lanes.hidden = state.mode !== "ranked" || showing === "pro";
    view.querySelectorAll<HTMLElement>("[data-build-lane]").forEach((button) => {
      const lane = button.dataset.buildLane!;
      const share = state.build?.positions.find((entry) => entry.position === lane);
      button.setAttribute("aria-pressed", String(lane === current));
      button.classList.toggle("is-rare", Boolean(state.build) && !share);
      const name = t(LANES.find(([key]) => key === lane)![1]);
      button.setAttribute("data-tooltip", share ? `${name} · ${percent(share.roleRate, 0)}` : name);
    });
    const vs = view.querySelector<HTMLElement>("[data-build-vs-root]");
    if (vs) {
      const input = vs.querySelector<HTMLInputElement>("[data-build-vs-search]");
      const focused = Boolean(input) && document.activeElement === input;
      vs.innerHTML = vsHtml(state);
      vs.hidden = !vs.innerHTML.trim();
      if (focused) {
        const next = vs.querySelector<HTMLInputElement>("[data-build-vs-search]");
        next?.focus();
        next?.setSelectionRange(state.vsQuery.length, state.vsQuery.length);
      } else if (state.vsOpen) vs.querySelector<HTMLInputElement>("[data-build-vs-search]")?.focus();
    }
    updateStatus();
    slideThumbs(view);
  };

  /** The quiet line about what is in the client. */
  const updateStatus = () => {
    const slot = body.querySelector<HTMLElement>("[data-build-status]");
    if (!slot) return;
    const html = statusHtml(state);
    if (slot.innerHTML !== html) slot.innerHTML = html;
  };

  /** The team section under the build: redrawn only when what it shows changed. */
  let teamsKey = "";
  const refreshTeams = (force = false) => {
    const slot = body.querySelector<HTMLElement>("[data-teams]");
    if (!slot) return;
    const html = teamsHtml(teamsView(), (lane) => laneGlyph(lane, 14));
    if (!force && html === teamsKey) return;
    teamsKey = html;
    slot.innerHTML = html;
  };

  /** The area under the toolbar: `animate` plays the entrance (panels rise, numbers count). */
  const renderBody = (animate: boolean) => {
    if (state.view === "live" && liveGame) {
      body.innerHTML = liveHtml();
      return;
    }
    let view = viewOf();
    if (!view) {
      body.innerHTML = `<div class="stats-view build-view">${toolbarHtml(state)}<div class="stats-content build-content"></div><section class="profile-panel build-teams" data-teams data-reveal></section></div>`;
      view = viewOf()!;
    }
    const content = contentOf()!;
    const next = contentHtml(state);
    const scroll = body.scrollTop;
    content.dataset.kind = next.kind;
    content.innerHTML = next.html;
    body.scrollTop = scroll;
    updateToolbar();
    refreshTeams(true);
    refreshPanels(view, animate);
  };

  /** Redraw the choices of one or more panels; the panel stays, its content blurs in. */
  const swap = (...names: PanelName[]) => {
    const build = state.build;
    if (!build) return;
    for (const name of names) {
      const target = body.querySelector<HTMLElement>(`[data-panel="${name}"] .build-panel-body`);
      if (!target) continue;
      target.innerHTML = panelBody(name, state, build);
      target.classList.remove("is-swapped");
      void target.offsetWidth;
      target.classList.add("is-swapped");
    }
  };

  /** Everything that follows from the head or the data changing but not the choices. */
  const render = () => {
    renderHead();
    const content = contentOf();
    const next = contentHtml(state);
    if (state.view === "live" && liveGame) return renderBody(false);
    if (!content || content.dataset.kind !== next.kind) return renderBody(next.kind === "build" && content?.dataset.kind === "loading");
    // Same kind: only the things that change without a new build (buttons while applying, pressed lanes, the menu).
    updateToolbar();
    refreshTeams();
  };

  /** The items for the chosen start, core and boots (the build is cached: no network). */
  const plan = async (explicit = false) => {
    if (!state.build) return;
    const wanted = `${state.championId}:${state.build.position}:${state.target}`;
    try {
      const threats = currentThreats();
      const next = await api.buildPlan(state.championId, state.mode, state.build.position, state.target, threats, selectionOf(state));
      if (wanted !== `${state.championId}:${state.build?.position}:${state.target}`) return;
      state.plan = next;
      state.threats = threatsKey(threats);
      swap("items");
      scheduleAuto(explicit ? 350 : 700, explicit);
    } catch (error) {
      toast("error", t("builds.failedTitle"), describe(error), 5000);
    }
  };

  /** The strong picks for the lane (the Suggestions tab, also used while no champion is chosen). */
  const loadSuggestions = async () => {
    state.suggestions = null;
    renderHead();
    renderBody(false);
    const wanted = `${state.mode}:${state.position || champSelect.position}`;
    const list = await api.laneSuggestions(state.position || champSelect.position, state.mode, offered()).catch(() => []);
    if (wanted !== `${state.mode}:${state.position || champSelect.position}`) return;
    state.suggestions = list;
    renderBody(true);
  };

  const load = async () => {
    if (!state.championId) {
      renderHead();
      renderBody(false);
      state.suggestions = await api.laneSuggestions(state.position || champSelect.position, state.mode, offered()).catch(() => []);
      return renderBody(true);
    }
    const wanted = `${state.championId}:${state.mode}:${state.position}:${state.target}`;
    state.loading = true;
    state.error = "";
    if (state.pro && state.mode === "ranked") void loadPro();
    render();
    try {
      const threats = currentThreats();
      const [build] = await Promise.all([api.championBuild(state.championId, state.mode, state.position, state.target, threats, selectionOf(state)), loadAssets()]);
      if (wanted !== `${state.championId}:${state.mode}:${state.position}:${state.target}`) return;
      state.build = build;
      state.plan = build.plan;
      state.threats = threatsKey(threats);
      chooseTops(state, build);
      // What was picked by hand last time; with the setting on the page opens on it.
      state.last = await api.lastPickGet(lastKeyOf(state)).catch(() => null);
      if (wanted !== `${state.championId}:${state.mode}:${state.position}:${state.target}`) return;
      // The page opens on it (and sends it first); a champion, lane or mode without one opens on the best build.
      const reopen = state.last;
      state.lastNote = false;
      if (reopen?.source === "builds") {
        const result = selectKept(state, build, reopen);
        state.lastNote = result.matched < result.total;
      }
      state.loading = false;
      renderHead();
      renderBody(true);
      const defaults = selectionOf(state);
      if (defaults.starter || defaults.core || defaults.boots) await plan();
      if (reopen?.source === "pro" && reopen.game && state.mode === "ranked") void pickPro(reopen.game, true);
      scheduleAuto();
      void bench();
    } catch (error) {
      if (wanted !== `${state.championId}:${state.mode}:${state.position}:${state.target}`) return;
      if (state.target) {
        // OP.GG has nothing for this matchup: back to the general build.
        toast("info", t("builds.vsFailed", { champion: championName(state.target) }), "", 4500);
        state.target = 0;
        state.loading = false;
        return load();
      }
      state.build = null;
      state.plan = null;
      state.error = describe(error);
      state.loading = false;
      renderHead();
      renderBody(false);
    }
  };

  /** ARAM: rank the bench (or the cards) when it changes; the strip is redrawn on its own. */
  const bench = async () => {
    const ids = state.mode !== "ranked" ? offered() : [];
    const key = ids.join(",");
    if (key === state.benchKey) return;
    state.benchKey = key;
    if (!ids.length) {
      state.bench = null;
    } else {
      state.bench = await api.laneSuggestions("", state.mode, ids).catch(() => null);
      if (key !== state.benchKey) return;
    }
    // Before a pick the list is the page itself; with a build it is its own strip.
    if (!state.championId) {
      state.suggestions = state.bench ?? state.suggestions;
      return renderBody(false);
    }
    const strip = body.querySelector<HTMLElement>("[data-bench]");
    const html = benchHtml(state);
    if (strip && html) {
      const holder = document.createElement("div");
      holder.innerHTML = html;
      strip.innerHTML = holder.firstElementChild?.innerHTML ?? "";
    } else if (!!strip !== !!html && state.build) renderBody(false);
  };

  /** The pro games for the champion, region and lane (one request, kept on disk by the app). */
  const loadPro = async (force = false) => {
    if (!state.championId || state.mode !== "ranked") return;
    const key = `${state.championId}:${state.proRegion}:${state.proLane}`;
    if (!force && state.proKey === key && (state.proList || state.proLoading)) return;
    state.proKey = key;
    state.proLoading = true;
    state.proError = "";
    state.proList = null;
    renderProList(true);
    const [list] = await Promise.all([api.proBuilds(state.championId, state.proRegion, state.proLane).catch((error: unknown) => error), loadAssets()]);
    if (state.proKey !== key) return;
    state.proLoading = false;
    if (list instanceof Error) state.proError = describe(list);
    else state.proList = list as ProList;
    renderProList(true);
  };

  /** The games list (and the summary above it) redrawn after a read; the rest of the tab stays. */
  const renderProList = (animate: boolean) => {
    const content = contentOf();
    if (!content || content.dataset.kind !== "pro") return;
    const holder = body.querySelector<HTMLElement>("[data-pro-list]");
    if (!holder) return;
    holder.innerHTML = proGamesBody(state);
    // The summary is its own panel above the grid.
    const summary = content.querySelector<HTMLElement>(".pro-summary");
    const fresh = state.proList ? proSummaryHtml(state.proList) : "";
    if (summary && !fresh) summary.remove();
    else if (fresh) {
      const next = document.createElement("div");
      next.innerHTML = fresh;
      const node = next.firstElementChild as HTMLElement;
      if (summary) summary.replaceWith(node);
      else content.prepend(node);
    }
    holder.classList.remove("is-swapped");
    void holder.offsetWidth;
    if (animate) holder.classList.add("is-swapped");
    const view = viewOf();
    if (view) refreshPanels(view, true);
  };

  const renderProDetail = () => {
    const holder = body.querySelector<HTMLElement>("[data-pro-detail]");
    if (!holder) return;
    holder.innerHTML = proDetailBody(state);
    holder.classList.remove("is-swapped");
    void holder.offsetWidth;
    holder.classList.add("is-swapped");
    body.querySelectorAll<HTMLElement>("[data-pro-game]").forEach((row) => {
      row.classList.toggle("is-selected", Boolean(state.proChosen) && row.dataset.proGame === gameKey(state.proChosen!));
    });
  };

  /** A pro game picked: show its build, then send it like any other choice (when the switches allow). */
  const pickPro = async (game: ProGame, reopened = false) => {
    if (state.proChosen && gameKey(state.proChosen) === gameKey(game) && !state.proDetailFailed) return;
    state.source = "pro";
    state.proChosen = game;
    state.proDetail = null;
    state.proDetailFailed = false;
    state.proDetailLoading = true;
    renderProDetail();
    updateStatus();
    if (!reopened) remember();
    const key = gameKey(game);
    try {
      const detail = await api.proDetail(game);
      if (!state.proChosen || gameKey(state.proChosen) !== key) return;
      state.proDetail = detail;
    } catch {
      if (!state.proChosen || gameKey(state.proChosen) !== key) return;
      state.proDetailFailed = true;
    }
    // The page opened on a pro game by itself and its build could not be read: the best build is used instead.
    if (reopened && state.proDetailFailed) {
      state.source = "builds";
      state.proChosen = null;
      state.proDetail = null;
      state.proDetailFailed = false;
      state.proDetailLoading = false;
      state.lastNote = true;
      renderProDetail();
      updateStatus();
      return scheduleAuto();
    }
    state.proDetailLoading = false;
    renderProDetail();
    if (state.proDetailFailed) applyInfo = { kind: "fail", text: t("pro.detailFailed") };
    updateStatus();
    scheduleAuto(250, true);
  };

  /** The strip with the last pick, redrawn on its own. */
  const refreshLast = () => {
    const slot = body.querySelector<HTMLElement>("[data-last-slot]");
    if (slot) slot.innerHTML = lastPickHtml(state);
  };
  /** A build picked by hand is kept (a moment after the last click) so it can be picked again next time. */
  let rememberTimer = 0;
  const remember = () => {
    window.clearTimeout(rememberTimer);
    rememberTimer = window.setTimeout(() => {
      const key = lastKeyOf(state);
      const pick = currentPick(state);
      if (!key || !pick) return;
      void api.lastPickSet(key, pick).then((saved) => {
        if (saved && key === lastKeyOf(state)) {
          state.last = saved;
          refreshLast();
        }
      }).catch(() => undefined);
    }, 500);
  };
  /** One click puts the kept pick back. */
  const pickKept = () => {
    const pick = state.last;
    const build = state.build;
    if (!pick || !build) return;
    if (pick.source === "pro") {
      if (!pick.game || state.mode !== "ranked") return;
      state.pro = true;
      state.suggest = false;
      renderHead();
      renderBody(true);
      void loadPro();
      void pickPro(pick.game);
      return;
    }
    const result = selectKept(state, build, pick);
    if (!result.matched) {
      toast("info", t("builds.lastGone"), "", 3500);
      return;
    }
    state.source = "builds";
    state.proChosen = null;
    state.lastNote = false;
    swap("builds", "runes", "spells");
    void plan(true);
    refreshLast();
    updateStatus();
    remember();
  };

  /** One click back to the best build (kept as the pick too). */
  const pickBest = () => {
    const build = state.build;
    if (!build) return;
    state.source = "builds";
    state.proChosen = null;
    state.lastNote = false;
    chooseTops(state, build);
    swap("builds", "runes", "spells");
    void plan(true);
    refreshLast();
    updateStatus();
    remember();
  };

  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    window.clearTimeout(rememberTimer);
    window.clearTimeout(autoTimer);
    page = null;
    void leave(overlay, "profile-out");
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !document.querySelector("#modal-root > *")) {
      event.preventDefault();
      if (state.vsOpen) {
        state.vsOpen = false;
        state.vsQuery = "";
        updateToolbar();
      } else if (state.query) {
        state.query = "";
        renderHead();
      } else close();
    }
  };
  const setTarget = (target: number) => {
    state.vsOpen = false;
    state.vsQuery = "";
    if (target !== state.target) {
      state.target = target;
      void load();
    } else updateToolbar();
  };
  /** Another option picked in a list: redraw it, remake the items when they depend on it, send it when auto is on. */
  const choose = (field: "rune" | "spells" | "starter" | "core" | "boots" | "skill", index: number, panels: PanelName[]) => {
    if (state[field] === index) return;
    state[field] = index;
    if (field !== "skill") {
      state.source = "builds";
      state.proChosen = null;
    }
    swap(...panels);
    if (field === "starter" || field === "core" || field === "boots") void plan(true);
    else if (field !== "skill") scheduleAuto(350, true);
    if (field !== "skill") {
      state.lastNote = false;
      refreshLast();
      updateStatus();
      remember();
    }
  };

  overlay.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (state.vsOpen && !target.closest(".build-vs")) {
      state.vsOpen = false;
      state.vsQuery = "";
      updateToolbar();
    }
    if (target.closest('[data-build="close"]')) return close();
    const view = target.closest<HTMLElement>("[data-build-view]")?.dataset.buildView;
    if (view === "live" || view === "build") {
      state.view = view;
      renderHead();
      renderBody(view === "build");
      if (view === "live") void refreshLive();
      return;
    }
    const tab = target.closest<HTMLElement>("[data-build-tab]")?.dataset.buildTab;
    if (tab) {
      const suggest = tab === "suggest";
      const pro = tab === "pro";
      if ((suggest && state.suggest) || (!suggest && !state.championId) || (pro && state.mode !== "ranked")) return;
      if (!suggest && !pro && !state.suggest && !state.pro) return;
      state.suggest = suggest;
      state.pro = pro;
      state.vsOpen = false;
      if (suggest) void loadSuggestions();
      else if (pro) {
        renderHead();
        renderBody(true);
        void loadPro();
      } else if (state.build) {
        renderHead();
        renderBody(true);
      } else void load();
      return;
    }
    const proGame = target.closest<HTMLElement>("[data-pro-game]")?.dataset.proGame;
    if (proGame) {
      const game = state.proList?.games.find((entry) => gameKey(entry) === proGame);
      if (game) void pickPro(game);
      return;
    }
    const proLane = target.closest<HTMLElement>("[data-pro-lane]")?.dataset.proLane;
    if (proLane !== undefined) {
      if (proLane !== state.proLane) {
        state.proLane = proLane;
        body.querySelectorAll<HTMLElement>("[data-pro-lane]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.proLane === proLane)));
        slideThumbs(viewOf()!);
        void loadPro();
      }
      return;
    }
    if (target.closest("[data-build-last]")) return pickKept();
    if (target.closest("[data-build-best]")) return pickBest();
    if (target.closest("[data-build-apply-now]")) {
      const left = unsent(state);
      if (left.length) void apply(state, { runes: left.includes("runes"), spells: left.includes("spells"), items: left.includes("items") });
      return;
    }
    const mode = target.closest<HTMLElement>("[data-build-mode]")?.dataset.buildMode;
    if (mode === "ranked" || mode === "aram" || mode === "mayhem") {
      if (mode !== state.mode) {
        Object.assign(state, { mode, build: null, plan: null, target: 0, vsOpen: false, ...proReset(state, mode) });
        if (state.suggest) void loadSuggestions();
        else void load();
      }
      return;
    }
    const lane = target.closest<HTMLElement>("[data-build-lane]")?.dataset.buildLane;
    if (lane) {
      if (lane !== (state.position || state.build?.position)) {
        Object.assign(state, { position: lane, target: 0, vsOpen: false });
        if (state.suggest) void loadSuggestions();
        else void load();
      }
      return;
    }
    if (target.closest("[data-build-vs-toggle]")) {
      state.vsOpen = !state.vsOpen;
      updateToolbar();
      return;
    }
    const vs = target.closest<HTMLElement>("[data-build-vs]")?.dataset.buildVs;
    if (vs !== undefined) return setTarget(Number(vs));
    const champion = target.closest<HTMLElement>("[data-build-champion]")?.dataset.buildChampion;
    if (champion) {
      Object.assign(state, { championId: Number(champion), position: state.championId ? "" : state.position, target: 0, query: "", build: null, plan: null, suggest: false, ...proReset(state, state.mode) });
      void load();
      return;
    }
    const rarity = target.closest<HTMLElement>("[data-build-augment]")?.dataset.buildAugment as PageState["augment"] | undefined;
    if (rarity) {
      if (rarity !== state.augment) {
        state.augment = rarity;
        body.querySelectorAll<HTMLElement>("[data-build-augment]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.buildAugment === rarity)));
        slideThumbs(viewOf()!);
        swap("augments");
      }
      return;
    }
    const sort = target.closest<HTMLElement>("[data-build-sort]")?.dataset.buildSort as Sort | undefined;
    if (sort) {
      if (sort !== state.sort && state.build) {
        state.sort = sort;
        body.querySelectorAll<HTMLElement>("[data-build-sort]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.buildSort === sort)));
        slideThumbs(viewOf()!);
        chooseTops(state, state.build);
        swap("builds", "runes", "spells");
        void plan();
      }
      return;
    }
    const pick = (attribute: string): number | null => {
      const value = target.closest<HTMLElement>(`[${attribute}]`)?.getAttribute(attribute);
      return value === null || value === undefined ? null : Number(value);
    };
    const rune = pick("data-build-rune");
    if (rune !== null) return choose("rune", rune, ["runes"]);
    const spells = pick("data-build-spells");
    if (spells !== null) return choose("spells", spells, ["spells"]);
    const core = pick("data-build-core");
    if (core !== null) return choose("core", core, ["builds"]);
    const starter = pick("data-build-starter");
    if (starter !== null) return choose("starter", starter, []);
    const boots = pick("data-build-boots");
    if (boots !== null) return choose("boots", boots, []);
    const skill = pick("data-build-skill");
    if (skill !== null) return choose("skill", skill, ["skills"]);
  });
  overlay.addEventListener("input", (event) => {
    const target = event.target as HTMLInputElement;
    if (target.matches("[data-build-search]")) {
      state.query = target.value;
      renderHead();
    } else if (target.matches("[data-build-vs-search]")) {
      state.vsQuery = target.value;
      updateToolbar();
    }
  });
  overlay.addEventListener("change", (event) => {
    const target = event.target as HTMLSelectElement;
    if (target.matches("[data-pro-region]") && target.value !== state.proRegion) {
      state.proRegion = target.value;
      localStorage.setItem("buildsProRegion", target.value);
      void loadPro();
    }
  });
  overlay.addEventListener("error", (event) => {
    if (event.target instanceof HTMLImageElement) event.target.classList.add("is-missing");
  }, true);
  document.addEventListener("keydown", onKey, true);
  page = { state, render, load, close, plan, bench, teams: () => refreshTeams(), status: updateStatus };
  renderHead();
  renderBody(false);
  void load();
}

/** Whether the experimental features (builds, live game) are on. */
export function experimentalOn(): boolean {
  return prefs.experimental;
}

/** The champ select switches shown in Settings (what is sent to the client by itself). */
export function buildApplyPrefs(): Pick<BuildPrefs, "openOnChampSelect" | "autoRunes" | "autoSpells" | "autoItems"> {
  const { openOnChampSelect, autoRunes, autoSpells, autoItems } = prefs;
  return { openOnChampSelect, autoRunes, autoSpells, autoItems };
}

/** Save those switches; a switch turned on sends the choice the page shows (once the pick allows it). */
export async function setBuildApplyPrefs(next: Pick<BuildPrefs, "openOnChampSelect" | "autoRunes" | "autoSpells" | "autoItems">): Promise<void> {
  const changed = (Object.keys(next) as (keyof typeof next)[]).some((key) => prefs[key] !== next[key]);
  if (!changed) return;
  prefs = await api.setBuildPrefs({ ...prefs, ...next });
  scheduleAuto(400, true);
  page?.status();
}

/** Turn the experimental features on or off (Settings). */
export async function setExperimental(on: boolean): Promise<void> {
  if (prefs.experimental === on) return;
  prefs = await api.setBuildPrefs({ ...prefs, experimental: on });
  if (on) void loadChampions();
  if (!on) {
    page?.close();
    champSelect = { ...champSelect, active: false };
    liveGame = null;
    liveStats = null;
    liveChampion = null;
    lastPick = null;
    updateTile();
  }
}

/** How long a Mayhem champion must be hovered before its pages are fetched (a locked pick is fetched at once). */
const HOLD_MS = 1500;
let holdTimer = 0;

/** Listen for champ select; call once at startup. */
export async function initBuilds(): Promise<void> {
  onChampionsLoaded(() => page?.render());
  prefs = await api.buildPrefs().catch(() => prefs);
  // The client's champion list is only asked for while the experimental features are on.
  if (prefs.experimental) void loadChampions();
  champSelect = await api.champSelectState().catch(() => champSelect);
  await events.onChampSelect((state) => {
    const previous = champSelect;
    champSelect = state;
    if (!state.active) {
      applied.runes = applied.spells = applied.items = "";
      applyInfo = { kind: "none", text: "" };
      page?.render();
      return;
    }
    const mode = state.mode ?? "ranked";
    const started = !previous.active;
    if (started && prefs.openOnChampSelect) showBuildsOnTop();
    const changed = state.championId !== previous.championId || state.position !== previous.position || state.mode !== previous.mode;
    if ((started && prefs.openOnChampSelect) || (page && (changed || started))) {
      window.clearTimeout(holdTimer);
      if (mode === "mayhem" && state.championId && !state.locked) {
        // Mayhem's pages are 150 KB on the wire per champion: wait until the champion is held, not just passed over.
        const wanted = state.championId;
        holdTimer = window.setTimeout(() => {
          if (champSelect.active && champSelect.championId === wanted) openBuilds(wanted, champSelect.mode ?? "mayhem", champSelect.position);
        }, HOLD_MS);
      } else {
        openBuilds(state.championId, mode, state.position);
      }
    }
    // The enemy team changed: remake the items (and send them again if automatic).
    const current = page;
    if (current && current.state.build && !changed && threatsKey(currentThreats()) !== current.state.threats) {
      void current.plan();
    } else {
      page?.render();
    }
    // ARAM: a swap with the bench or a reroll gives another champion (the build and what was sent follow it above).
    void page?.bench();
    scheduleAuto();
  });
}

/** The app started while champ select was already running: open the build. */
export function resumeChampSelect(): void {
  if (champSelect.active && champSelect.mode !== null && prefs.openOnChampSelect && !page) {
    showBuildsOnTop();
    openBuilds(champSelect.championId, champSelect.mode, champSelect.position);
  }
}

// ---------------------------------------------------------------- during the game

/** The champion picked in the last champ select and the game being played. */
let lastPick: { championId: number; mode: BuildMode; position: string } | null = null;
let liveChampion: { championId: number; mode: BuildMode } | null = null;

/** Show the sidebar's Builds tile while there is a pick or a game to show. */
function updateTile(): void {
  const tile = document.getElementById("builds-tile");
  if (tile) tile.hidden = !(champSelect.active || liveChampion);
}

/** Open the build page for the current pick or the champion being played. */
export function openCurrentBuild(): void {
  if (champSelect.active) return openBuilds();
  const championId = liveChampion?.championId || lastPick?.championId || 0;
  const mode = liveChampion?.mode ?? lastPick?.mode ?? "ranked";
  const position = lastPick && lastPick.championId === championId ? lastPick.position : "";
  openBuilds(championId, mode, position);
}

/** Keep track of picks and games for the Builds tile; call once at startup. */
export async function trackGames(): Promise<void> {
  await events.onChampSelect((state) => {
    if (state.active && state.championId && state.mode) {
      lastPick = { championId: state.championId, mode: state.mode, position: state.position };
    }
    updateTile();
  });
  const live = (game: LiveGame | null) => {
    const started = Boolean(game) && !liveGame;
    liveGame = game;
    const me = game?.players.find((player) => player.isMe);
    liveChampion = game && me?.championId ? { championId: me.championId, mode: game.gameMode === "KIWI" || game.queueId === 2400 || game.queueId === 3270 ? "mayhem" : game.gameMode === "ARAM" ? "aram" : "ranked" } : null;
    if (!game) {
      liveStats = null;
      if (page && page.state.view === "live") page.state.view = "build";
    } else if (started) {
      void loadAssets();
      // The game started: show the live view (without taking focus from the game).
      if (!page && prefs.openOnChampSelect) openCurrentBuild();
      if (page) page.state.view = "live";
      if (prefs.openOnChampSelect) showBuildsOnTop();
      void refreshLive();
    }
    page?.render();
    updateTile();
  };
  live(await api.liveGameState().catch(() => null));
  await events.onLiveGame(live);
  updateTile();
}

// ---------------------------------------------------------------- live game view

let liveGame: LiveGame | null = null;
let liveStats: LiveStats | null = null;
let liveBusy = false;

/** Read the live numbers (local only) when the live view is on screen. */
async function refreshLive(): Promise<void> {
  if (liveBusy || !liveGame || !page || document.hidden) return;
  liveBusy = true;
  try {
    // Riot's list gives each player his place a little after the game starts: read the game again until it has.
    if (liveGame.players.some((player) => player.slot === null)) {
      const fresh = await api.liveGameState().catch(() => null);
      if (fresh) liveGame = fresh;
    }
    liveStats = await api.liveStats().catch(() => liveStats);
    if (page?.state.view === "live") page.render();
    else page?.teams();
  } finally {
    liveBusy = false;
  }
}
setInterval(() => void refreshLive(), 3000);
document.addEventListener("visibilitychange", () => void refreshLive());

const sameName = (left: string, right: string): boolean => left.trim().toLowerCase() === right.trim().toLowerCase();
const championIdByName = (name: string): number =>
  Number(Object.entries(META).find(([, meta]) => sameName(meta.n, name))?.[0] ?? 0);
const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const SHORT_TIER: Record<string, string> = {
  IRON: "I", BRONZE: "B", SILVER: "S", GOLD: "G", PLATINUM: "P", EMERALD: "E", DIAMOND: "D", MASTER: "M", GRANDMASTER: "GM", CHALLENGER: "C",
};
const DIVISION: Record<string, string> = { I: "1", II: "2", III: "3", IV: "4" };

interface LiveRow {
  stats: LiveStatsPlayer | null;
  rank: LiveGame["players"][number] | null;
  championId: number;
  team: number;
  isMe: boolean;
  bot: boolean;
  name: string;
  tag: string;
}

/** Everyone once on the side Riot's live list gives, with the client's rank and the live numbers. */
function liveRows(game: LiveGame, stats: LiveStats | null): LiveRow[] {
  return rosterOf(game, stats).players.map((player) => ({
    stats: player.stats,
    rank: player.rank,
    championId: player.championId || championIdByName(player.champion),
    team: player.team,
    isMe: player.isMe,
    bot: player.bot,
    name: player.gameName || player.rank?.gameName || "",
    tag: player.tagLine || player.rank?.tagLine || "",
  }));
}

// ---- the team cards under the build (see buildteams.ts)

const LANE_OF: Record<string, string> = { top: "top", jungle: "jungle", middle: "mid", bottom: "adc", utility: "support" };
const LANE_ORDER = ["top", "jungle", "mid", "adc", "support"];

/** A champion's damage split from the app's champion table (physical unless it is a mage), when nothing better is known. */
const pickShare = (championId: number): number | null => (championId ? (META[String(championId)]?.d === "M" ? 0 : 1) : null);

/** Role order when every one of the five has their own lane, else the order the client gave. */
function byLane<T extends { lane: string }>(cards: T[]): T[] {
  const lanes = cards.map((card) => LANE_ORDER.indexOf(card.lane));
  if (!cards.length || lanes.some((index) => index < 0) || new Set(lanes).size !== cards.length) return cards;
  return [...cards].sort((left, right) => LANE_ORDER.indexOf(left.lane) - LANE_ORDER.indexOf(right.lane));
}

const blankCard = (): Omit<TeamCard, "ally" | "me" | "known" | "bot" | "championId" | "name" | "tag" | "lane" | "ad"> => ({
  party: 1, tier: "", division: "", lp: 0, wins: 0, losses: null, masteryLevel: 0, masteryPoints: 0, top: [], weight: 2,
});

/** A neutral card: the pick and the lane, nothing about the player (champ select). */
function pickCard(championId: number, ally: boolean, me: boolean, lane: string): TeamCard {
  return { ...blankCard(), ally, me, known: false, bot: false, championId, name: "", tag: "", lane, ad: pickShare(championId) };
}

function cardOfRow(row: OverlayRow, team: OverlayRow[]): TeamCard {
  const share = row.damageType === "physical" ? 1 : row.damageType === "magic" ? 0 : row.damageType === "mixed" ? 0.5 : pickShare(row.championId);
  return {
    ally: row.ally, me: row.me, known: true, bot: row.bot, championId: row.championId,
    name: row.name || (row.bot ? row.champion : ""), tag: row.tag, lane: LANE_OF[row.position] ?? "",
    party: row.party > 0 ? team.filter((other) => other.party === row.party).length : 1,
    tier: row.tier, division: row.division, lp: row.lp, wins: row.wins, losses: row.losses,
    masteryLevel: row.masteryLevel, masteryPoints: row.masteryPoints, top: row.topChampions,
    ad: share, weight: row.damageWeight || 2,
  };
}

/** Who the team section shows: champ select (the picks only) or the running game (what the client knows). */
function teamsView(): TeamsView | null {
  if (champSelect.active) {
    return {
      allies: byLane(champSelect.allies.map((slot) => pickCard(slot.championId, true, slot.isMe, slot.position))),
      enemies: champSelect.enemies.map((id) => pickCard(id, false, false, "")),
    };
  }
  if (!liveGame) return null;
  const teams = teamsOf({ game: liveGame, stats: liveStats });
  const cardsOf = (ally: boolean): TeamCard[] => {
    const team = teams.find((entry) => entry.ally === ally);
    return team ? byLane(orderTeam(team.rows, "auto").map((row) => cardOfRow(row, team.rows))) : [];
  };
  return { allies: cardsOf(true), enemies: cardsOf(false) };
}

function rankCell(rank: LiveRow["rank"]): string {
  const queue = rank?.solo ?? rank?.flex ?? null;
  if (!queue) return `<span class="live-rank muted">${esc(t("live.unranked"))}</span>`;
  // The client sends the wins alone for many players: then only the wins are shown, never a rate made of half the numbers.
  const losses = lossesOf(queue, Boolean(rank?.isMe));
  const code = `${SHORT_TIER[queue.tier] ?? queue.tier[0]}${DIVISION[queue.division] ?? ""}`;
  if (losses === null) return `<span class="live-rank">${emblem(queue.tier, 16)}<b>${esc(code)}</b><small>${esc(t("gov.winsOnly", { n: queue.wins }))}</small></span>`;
  const games = queue.wins + losses;
  const rate = games ? queue.wins / games : 0;
  return `<span class="live-rank">${emblem(queue.tier, 16)}<b>${esc(code)}</b><em class="${rateTone(rate)}">${esc(percent(rate, 0))}</em><small>${esc(`${games}G`)}</small></span>`;
}

function itemGold(row: LiveRow): number {
  return (row.stats?.items ?? []).reduce((sum, id) => sum + (assets?.items[id]?.price ?? 0), 0);
}

function teamHtml(rows: LiveRow[], team: number, mine: boolean, stats: LiveStats | null): string {
  const players = rows.filter((row) => row.team === team);
  const kills = players.reduce((sum, row) => sum + (row.stats?.kills ?? 0), 0);
  const minutes = Math.max(1, (stats?.gameTime ?? 0) / 60);
  const magic = players.filter((row) => META[String(row.championId)]?.d === "M").length;
  const tanks = players.filter((row) => META[String(row.championId)]?.c === "Tank").length;
  const index = team === 2 ? 1 : 0;
  const objectives = stats
    ? `<span>${esc(t("live.towers"))} <b>${stats.towers[index]}</b></span><span>${esc(t("live.dragons"))} <b>${stats.dragons[index]}</b></span><span>${esc(t("live.barons"))} <b>${stats.barons[index]}</b></span>`
    : "";
  const gold = players.reduce((sum, row) => sum + itemGold(row), 0);
  return `
    <section class="profile-panel live-team ${mine ? "is-ally" : "is-enemy"} side-${team === 2 ? "red" : "blue"}">
      <header class="live-team-head">
        <h3>${esc(t(mine ? "live.yourTeam" : "live.enemyTeam"))}<em>${esc(t(team === 2 ? "live.red" : "live.blue"))}</em></h3>
        <div class="live-team-stats">
          ${stats ? `<span>${esc(t("live.kills"))} <b>${kills}</b></span>${objectives}<span>${esc(t("live.itemGold"))} <b>${esc(count(gold))}</b></span>` : ""}
        </div>
      </header>
      <div class="live-comp">
        <span>${esc(t("live.comp", { magic, physical: players.length - magic }))}${tanks ? ` · ${esc(t("live.tanks", { count: tanks }))}` : ""}</span>
        <span class="live-comp-bar"><span style="--p:${players.length ? magic / players.length : 0}"></span></span>
      </div>
      <div class="live-table">
        <div class="live-row live-labels"><span></span><span></span><span>${esc(t("live.kda"))}</span><span>${esc(t("live.kp"))}</span><span data-tooltip="${esc(t("live.csHint"))}">${esc(t("live.cs"))} ≈</span><span>${esc(t("live.vision"))}</span><span>${esc(t("live.items"))}</span><span></span></div>
        ${players.map((row) => {
          const player = row.stats;
          const name = row.name || (row.bot ? championName(row.championId) || player?.champion || t("live.bot") : t("live.hidden"));
          const tag = row.tag;
          const ratio = player ? (player.kills + player.assists) / Math.max(1, player.deaths) : 0;
          const kp = player && kills ? (player.kills + player.assists) / kills : 0;
          return `
          <div class="live-row${row.isMe ? " is-me" : ""}${player?.dead ? " is-dead" : ""}">
            <span class="live-champ">${row.championId ? `<img src="${esc(championIcon(row.championId))}" alt="" draggable="false" />` : `<span class="asset-blank"></span>`}${player ? `<em>${player.level}</em>` : ""}</span>
            <span class="live-who"><b>${esc(name)}${tag ? `<small>#${esc(tag)}</small>` : ""}</b>${row.bot ? `<span class="live-rank muted">${esc(t("live.bot"))}</span>` : rankCell(row.rank)}${player?.dead ? `<small class="live-dead">${esc(t("live.respawn", { seconds: Math.ceil(player.respawn) }))}</small>` : ""}</span>
            <span class="live-kda">${player ? `<b>${player.kills} / <i>${player.deaths}</i> / ${player.assists}</b><small class="${ratio >= 3 ? "is-good" : ratio < 1.5 ? "is-bad" : ""}">${esc(ratio.toFixed(1))}</small>` : "—"}</span>
            <span>${player ? esc(percent(kp, 0)) : "—"}</span>
            <span>${player ? `<b>${player.cs}</b><small>${esc((player.cs / minutes).toFixed(1))}/m</small>` : "—"}</span>
            <span>${player ? esc(String(Math.round(player.vision))) : "—"}</span>
            <span class="live-items">${(player?.items ?? []).slice(0, 7).map((id) => itemImage(id, 24)).join("")}</span>
            <span class="live-gold">${player ? esc(count(itemGold(row))) : ""}</span>
          </div>`;
        }).join("")}
      </div>
    </section>`;
}

/** Both teams with rank, composition and live numbers. */
function liveHtml(): string {
  const game = liveGame!;
  const stats = liveStats;
  const rows = liveRows(game, stats);
  const me = rows.find((row) => row.isMe);
  const myTeam = me?.team ?? game.myTeam ?? 1;
  const teams = [...new Set(rows.map((row) => row.team))].sort((left, right) => (left === myTeam ? -1 : right === myTeam ? 1 : left - right));
  return `
    <div class="live-bar">
      <h3>${esc(t("live.title"))}</h3>
      ${stats ? `<span class="live-clock">${esc(clock(stats.gameTime))}</span>` : `<span class="muted">${esc(t("live.waiting"))}</span>`}
      <span class="build-source">${esc(t("live.note"))}</span>
    </div>
    <div class="live-teams">${teams.map((team) => teamHtml(rows, team, team === myTeam, stats)).join("")}</div>`;
}
