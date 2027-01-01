// Recordings page: full games and clips per account, a player whose timeline
// shows the key moments (click one to jump there), and a start/end range that
// is saved as a clip in the account's Clips folder.
import { cropMarkup, wireCrop, type CropChoice } from "./cropframe";
import { ApiError, api, events, gameImage, type ConvertStatus, type Waves, type Moment, type RecorderStatus, type Recording, type RecordingFound, type RecordingMeta, type RecordingsView, type CostlyDeath, type GameReview } from "./api";
import { buildFacts, match, phrasesOf, terms, type Fact, type Hit } from "./recsearch";
import { openStorage } from "./storage";
import { objectiveList } from "./review";
import { errorText, localeTag, t, type MessageKey } from "./i18n";
import { $, esc, fragment, leave, modal, toast } from "./dom";
import { icon } from "./icons";
import { emblem } from "./ranks";
import { momentIcon } from "./momenticons";
import { loadGameAssets, renderGameInfo, type GameDetails } from "./gameinfo";
import { broadcastHud, type Hud, type LiveLog } from "./broadcast";
import championIds from "./data/champion-ids.json";
import { morphHide, morphIn } from "./morph";
import { wireDiscordConnect } from "./discordlink";

const UNKNOWN = "Unknown";
const OBJECTIVES = new Set(["dragon", "baron", "herald", "grubs", "tower", "inhibitor", "ace"]);

type ClipMode = "fast" | "exact" | "discord";
/** Moment filters of the viewer (side list and timeline). */
type Filter = "all" | "kills" | "deaths" | "assists" | "objectives" | "bookmarks" | "notes";
/** A key moment, or one of the player's notes (`note` = its place in the notes
 * list). `costly`: what the enemy took right after this death. */
type Mark = Moment & { note?: number; costly?: string[] };
const FILTERS: [Filter, MessageKey][] = [
  ["all", "rec.filterAll"],
  ["kills", "rec.filterKills"],
  ["deaths", "rec.filterDeaths"],
  ["assists", "rec.filterAssists"],
  ["objectives", "rec.filterObjectives"],
  ["bookmarks", "rec.filterBookmarks"],
  ["notes", "rec.filterNotes"],
];
const KILLS = new Set(["kill", "multikill", "firstBlood"]);

/** Moment kinds the player can hide (Show menu in the viewer), saved in localStorage. */
const SHOW_GROUPS: [string, MessageKey, (moment: Moment & { note?: number }) => boolean][] = [
  ["kills", "rec.show.kills", (moment) => KILLS.has(moment.kind)],
  ["deaths", "rec.show.deaths", (moment) => moment.kind === "death"],
  ["costlyDeaths", "rec.show.costlyDeaths", (moment) => moment.kind === "costlyDeath"],
  ["assists", "rec.show.assists", (moment) => moment.kind === "assist"],
  ["dragons", "rec.show.dragons", (moment) => moment.kind === "dragon"],
  ["baron", "rec.show.baron", (moment) => moment.kind === "baron"],
  ["herald", "rec.show.herald", (moment) => moment.kind === "herald" || moment.kind === "grubs"],
  ["towers", "rec.show.towers", (moment) => moment.kind === "tower"],
  ["inhibitors", "rec.show.inhibitors", (moment) => moment.kind === "inhibitor"],
  ["ace", "rec.show.ace", (moment) => moment.kind === "ace"],
  ["objAssists", "rec.show.objAssists", (moment) => OBJECTIVES.has(moment.kind) && moment.took === false],
  ["bookmarks", "rec.show.bookmarks", (moment) => moment.kind === "bookmark"],
  ["notes", "rec.show.notes", (moment) => moment.kind === "note"],
  ["gameEnd", "rec.show.gameEnd", (moment) => moment.kind === "gameEnd"],
];
const HIDDEN_KEY = "recHiddenMoments";
const hiddenMoments = new Set<string>((() => {
  try {
    const saved = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
})());
const momentShown = (moment: Moment & { note?: number }) => !SHOW_GROUPS.some(([id, , test]) => hiddenMoments.has(id) && test(moment));
function matches(moment: Moment, filter: Filter): boolean {
  if (filter === "kills") return KILLS.has(moment.kind);
  if (filter === "deaths") return moment.kind === "death" || moment.kind === "costlyDeath";
  if (filter === "assists") return moment.kind === "assist";
  if (filter === "objectives") return OBJECTIVES.has(moment.kind);
  if (filter === "bookmarks") return moment.kind === "bookmark";
  if (filter === "notes") return moment.kind === "note";
  return true;
}
/** Seconds before and after a bookmark that its clip keeps (saved with it as "60+10"). */
function bookmarkSpan(moment: Moment): [number, number] {
  const [before, after] = moment.detail.split("+").map(Number);
  return [Number.isFinite(before) && before > 0 ? before : 60, Number.isFinite(after) && after >= 0 ? after : 10];
}
/** The bookmarks made with the hotkey during the game. */
function bookmarksOf(entry: Recording): Moment[] {
  return (entry.meta?.moments ?? []).filter((moment) => moment.kind === "bookmark");
}
/** Kills / deaths / assists from the player's moments ("" without moments). */
function kda(entry: Recording): string {
  const moments = cleanMoments(entry.meta?.moments ?? []);
  if (!moments.length) return "";
  const count = (test: (moment: Moment) => boolean) => moments.filter(test).length;
  return `${count((moment) => KILLS.has(moment.kind))} / ${count((moment) => moment.kind === "death")} / ${count((moment) => moment.kind === "assist")}`;
}
const MODE_HINTS: Record<ClipMode, MessageKey> = { fast: "rec.fastHint", exact: "rec.exactHint", discord: "rec.discordHint" };
/** Seconds shown before a moment when jumping to it (and kept before it in a clip). */
const LEAD = 6;
/** Playback speeds the + and - keys step through. */
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
/** Account folder name or Riot ID, compared without case or spaces. */
const folderKey = (name: string) => name.toLowerCase().replace(/\s+/g, "");
/** Seconds kept after a moment when a clip is made from it. */
const TAIL = 4;

let open = false;

/** Player volume per sound source and for everything, in percent (kept between sessions). */
const LEVELS_KEY = "recSoundLevels";
const MAX_LEVEL = 500;
const MAX_MASTER = 200;
let levels: Record<string, number> = (() => {
  try {
    const value = JSON.parse(localStorage.getItem(LEVELS_KEY) ?? "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
})();
function level(name: string): number {
  const value = Number(levels[name]);
  return Number.isFinite(value) ? Math.min(name === "master" ? MAX_MASTER : MAX_LEVEL, Math.max(0, value)) : 100;
}
/** All sound off without losing the levels (kept between sessions). */
let muted = (() => {
  try {
    return localStorage.getItem("recMuted") === "on";
  } catch {
    return false;
  }
})();
const silent = () => muted || level("master") === 0;
/** Sound sources muted one by one from their wave strip (kept between sessions). */
const SOURCE_MUTED_KEY = "recSourceMuted";
let sourceMuted = new Set<string>((() => {
  try {
    const value = JSON.parse(localStorage.getItem(SOURCE_MUTED_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
})());
function toggleSourceMuted(label: string): void {
  sourceMuted = new Set(sourceMuted);
  if (sourceMuted.has(label)) sourceMuted.delete(label);
  else sourceMuted.add(label);
  try {
    localStorage.setItem(SOURCE_MUTED_KEY, JSON.stringify([...sourceMuted]));
  } catch {
    // Not kept: fine.
  }
}

function setLevel(name: string, value: number): void {
  levels = { ...levels, [name]: value };
  try {
    localStorage.setItem(LEVELS_KEY, JSON.stringify(levels));
  } catch {
    // Not kept: fine.
  }
}

/** Discord's upload limit without Nitro. */
const DISCORD_LIMIT = 10_000_000;
const describe = (error: unknown) => (error instanceof ApiError ? errorText(error.code, error.detail) : errorText("unknown", String(error)));

export function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Share of the size AV1 keeps for the same picture (measured on a real game: 64 %). */
const AV1_KEEPS = 0.64;

/** Moments a highlight reel is made of (same rule as the backend's highlight_parts). */
function highlightCount(entry: Recording): number {
  return (entry.meta?.moments ?? []).filter((moment) =>
    ["kill", "multikill", "firstBlood", "ace"].includes(moment.kind) ||
    (["dragon", "baron", "herald", "grubs", "tower", "inhibitor"].includes(moment.kind) && moment.mine && moment.ally !== false),
  ).length;
}

/** The recording's picture is AV1 already (converted or recorded so). */
function isAv1(entry: Recording): boolean {
  const meta = entry.meta;
  if (!meta) return false;
  return meta.codec ? meta.codec === "av1" : /AV1/.test(meta.encoder ?? "");
}

/** Share of all the bytes to convert that is done. */
function overallShare(status: ConvertStatus): number {
  return status.totalBytes ? Math.min(1, status.doneBytes / status.totalBytes) : 0;
}

/** "45 min", "1 h 20 min" in the interface language. */
function duration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const unit = (value: number, name: "hour" | "minute") => new Intl.NumberFormat(localeTag(), { style: "unit", unit: name, unitDisplay: "short" }).format(value);
  return minutes < 60 ? unit(minutes, "minute") : `${unit(Math.floor(minutes / 60), "hour")} ${unit(minutes % 60, "minute")}`;
}

/** "Save space": convert recordings that are not AV1 yet, in the background. */
async function openConvert(): Promise<void> {
  let state = await api.convertInfo().catch(() => null);
  if (!state) return;
  // Progress events can arrive before the answer to "start": keep the newest.
  let heard = false;
  const listening: { stop?: () => void; closed?: boolean } = {};
  const body = () => {
    const current = state!;
    if (current.running) {
      const line = current.paused
        ? t("rec.convertPaused")
        : current.watching
          ? t("rec.convertWatching")
        : t("rec.convertProgress", { done: String(Math.min(current.done + 1, current.total)), total: String(current.total), name: current.current });
      const overall = overallShare(current);
      const amount = t("rec.convertAmount", { done: bytes(current.doneBytes), total: bytes(current.totalBytes) });
      const eta = current.etaSeconds > 0 && !current.paused && !current.watching ? ` ${t("rec.convertEta", { time: duration(current.etaSeconds) })}` : "";
      return `<p class="rec-convert-line">${esc(line)}</p>
        <div class="rec-convert-meter" style="--convert: ${overall.toFixed(4)}"><span></span></div>
        <p class="rec-convert-sub">${esc(amount + eta)}</p>
        <p class="rec-convert-sub">${esc(t("rec.convertSaved", { saved: bytes(current.savedBytes) }))}${current.failed ? ` ${esc(t("rec.convertFailed", { count: String(current.failed) }))}` : ""}</p>
        <div class="rec-convert-actions"><button type="button" class="btn btn-ghost" data-convert="stop">${esc(t("rec.convertStop"))}</button></div>`;
    }
    const finished = current.done
      ? `<p class="settings-note">${esc(t("rec.convertDone", { saved: bytes(current.savedBytes) }))}${current.failed ? ` ${esc(t("rec.convertFailed", { count: String(current.failed) }))}` : ""}</p>`
      : "";
    if (!current.remaining) return `<p>${esc(t("rec.convertIntro"))}</p>${finished}<p class="rec-convert-line">${esc(t("rec.convertNone"))}</p>`;
    return `<p>${esc(t("rec.convertIntro"))}</p>
      <p class="rec-convert-line">${esc(t("rec.convertCount", { count: String(current.remaining), size: bytes(current.remainingBytes), saved: bytes(current.remainingBytes * (1 - AV1_KEEPS)) }))}</p>
      <p class="rec-convert-sub">${esc(t("rec.convertHow"))} ${esc(t("rec.convertPickHint"))}</p>${finished}
      <div class="rec-convert-actions"><button type="button" class="btn btn-primary" data-convert="start">${esc(t("rec.convertStart"))}</button></div>`;
  };
  await modal({
    title: t("rec.convertTitle"),
    body: `<div class="rec-convert-body" data-convert-body>${body()}</div>`,
    actions: [{ label: t("common.close"), value: "close" }],
    className: "rec-convert-modal",
    onOpen: (root) => {
      const area = root.querySelector<HTMLElement>("[data-convert-body]")!;
      const paint = () => {
        area.innerHTML = body();
      };
      void events.onConvertStatus((next) => {
        heard = true;
        state = next;
        paint();
      }).then((stop) => {
        if (listening.closed) stop();
        else listening.stop = stop;
      });
      area.addEventListener("click", (event) => {
        const action = (event.target as HTMLElement).closest<HTMLElement>("[data-convert]")?.dataset.convert;
        event.preventDefault();
        if (action === "start") {
          void api
            .startConvert()
            .then((next) => {
              if (!heard) state = next;
              paint();
            })
            .catch((error) => toast("error", t("rec.convertTitle"), describe(error)));
        }
        if (action === "stop") void api.stopConvert();
      });
    },
  });
  listening.closed = true;
  listening.stop?.();
}

function bytes(value: number): string {
  const format = (amount: number, unit: string) => `${new Intl.NumberFormat(localeTag(), { maximumFractionDigits: amount < 10 ? 1 : 0 }).format(amount)} ${unit}`;
  if (value >= 1e9) return format(value / 1e9, "GB");
  if (value >= 1e6) return format(value / 1e6, "MB");
  return format(value / 1e3, "KB");
}

const accountLabel = (account: string) => (account === UNKNOWN ? t("rec.unknown") : account);

const MOMENT_KEYS: Record<string, MessageKey> = {
  kill: "moment.kill",
  death: "moment.death",
  assist: "moment.assist",
  firstBlood: "moment.firstBlood",
  dragon: "moment.dragon",
  baron: "moment.baron",
  herald: "moment.herald",
  grubs: "moment.grubs",
  tower: "moment.tower",
  inhibitor: "moment.inhibitor",
  ace: "moment.ace",
  gameEnd: "moment.gameEnd",
  bookmark: "moment.bookmark",
  note: "moment.note",
  costlyDeath: "moment.costlyDeath",
};

/** A time of this file in the full recording's time ("Key moments only" games keep parts of it). */
function fullTime(meta: RecordingMeta | null | undefined, time: number): number {
  const segments = meta?.segments ?? [];
  if (!segments.length) return time;
  const segment = segments.find((part) => time >= part.start - 0.01 && time <= part.end + 0.01) ?? [...segments].reverse().find((part) => part.start <= time) ?? segments[0];
  return segment.from + (time - segment.start);
}

/** The file time of a time of the full recording; a cut-out time goes to the next kept part. */
function fileTime(meta: RecordingMeta | null | undefined, time: number): number {
  const segments = meta?.segments ?? [];
  if (!segments.length) return time;
  for (const part of segments) {
    const length = part.end - part.start;
    if (time < part.from) return part.start;
    if (time <= part.from + length) return part.start + (time - part.from);
  }
  return segments[segments.length - 1].end;
}

/** Full-recording seconds at game time 0 (measured while recording, else from a moment). */
function gameZero(meta: RecordingMeta | null | undefined): number | null {
  if (!meta) return null;
  if (meta.gameStart != null) return meta.gameStart;
  const moment = meta.moments.find((entry) => Number.isFinite(entry.gameTime));
  return moment ? fullTime(meta, moment.time) - moment.gameTime : null;
}

/** The game clock at a time of this file. */
function gameClock(meta: RecordingMeta | null | undefined, time: number): number | null {
  const zero = gameZero(meta);
  return zero == null ? null : fullTime(meta, time) - zero;
}

/** The deaths the enemy turned into an objective become their own kind of
 * moment (worked out from the game's details, never saved with the recording).
 * With that kind hidden they stay ordinary deaths. */
function markCostly(moments: Mark[], meta: RecordingMeta | null | undefined, costly: CostlyDeath[]): void {
  if (hiddenMoments.has("costlyDeaths")) return;
  const zero = gameZero(meta);
  for (const death of costly) {
    // The client's time of a death and the one recorded live differ by moments.
    const at = moments.findIndex((moment) => moment.kind === "death" && Math.abs(moment.gameTime - death.time) <= 5);
    if (at >= 0) {
      moments[at] = { ...moments[at], kind: "costlyDeath", costly: death.objectives };
      continue;
    }
    if (zero == null) continue;
    const full = zero + death.time;
    const time = fileTime(meta, full);
    // Not in the kept parts of a "key moments only" game, or past the end.
    if (Math.abs(fullTime(meta, time) - full) > 1 || (meta?.duration && time > meta.duration)) continue;
    moments.push({ kind: "costlyDeath", time, gameTime: death.time, detail: "", ally: false, mine: true, costly: death.objectives });
  }
}

/** The recording's moments with the player's notes among them, by time. */
function marksOf(entry: Recording | null, costly: CostlyDeath[] = []): Mark[] {
  const meta = entry?.meta;
  const notes: Mark[] = (meta?.notes ?? []).map((note, index) => ({ kind: "note", time: note.time, gameTime: Math.max(0, gameClock(meta, note.time) ?? note.time), detail: note.text, ally: null, mine: true, note: index }));
  const moments: Mark[] = cleanMoments(meta?.moments ?? []);
  markCostly(moments, meta, costly);
  return [...moments, ...notes].sort((a, b) => a.time - b.time);
}

/** A first blood or multikill is the same moment as the kill it comes with:
 * keep one marker (recordings made before this was merged have both). */
export function cleanMoments(all: Moment[]): Moment[] {
  // Only the player's own moments: older recordings also hold both teams' objectives.
  const moments = all.filter((moment) => !OBJECTIVES.has(moment.kind) || moment.mine === true);
  const special = moments.filter((moment) => moment.kind === "firstBlood" || moment.kind === "multikill");
  const merged = moments.filter((moment) => moment.kind !== "kill" || !special.some((other) => Math.abs(other.gameTime - moment.gameTime) < 1.5));
  // A first blood that is also a multikill (rare) shows as first blood.
  return merged.filter((moment) => moment.kind !== "multikill" || !merged.some((other) => other.kind === "firstBlood" && Math.abs(other.gameTime - moment.gameTime) < 1.5));
}

function momentLabel(moment: Moment): string {
  if (moment.kind === "note") return moment.detail;
  if (moment.kind === "multikill") {
    const size = Math.min(5, Math.max(2, Number(moment.detail) || 2));
    return t(`moment.multi${size}` as MessageKey);
  }
  if (moment.kind === "gameEnd") return moment.detail === "Win" ? t("rec.win") : moment.detail === "Loss" ? t("rec.loss") : t("moment.gameEnd");
  return t(MOMENT_KEYS[moment.kind] ?? "moment.gameEnd");
}

/** Colour family of a marker. */
function momentTone(moment: Moment): string {
  if (moment.kind === "bookmark") return "bookmark";
  if (moment.kind === "note") return "note";
  if (moment.kind === "death") return "bad";
  if (moment.kind === "costlyDeath") return "costly";
  if (moment.kind === "gameEnd") return moment.detail === "Win" ? "good" : "bad";
  if (moment.ally === false) return "bad";
  if (["kill", "multikill", "firstBlood"].includes(moment.kind)) return "mine";
  if (moment.kind === "assist") return "assist";
  return "good";
}

function momentTooltip(moment: Mark): string {
  if (moment.kind === "note") return `${t("moment.note")} · ${clock(moment.time)}\n${moment.detail}`;
  const parts = [momentLabel(moment), clock(moment.gameTime)];
  if (moment.took === true) parts.push(t("rec.tookIt"));
  else if (moment.took === false) parts.push(t("rec.objAssist"));
  else if (moment.ally === true) parts.push(t("rec.allyTeam"));
  if (moment.ally === false && !moment.costly) parts.push(t("rec.enemyTeam"));
  if (moment.detail && !["multikill", "gameEnd", "bookmark"].includes(moment.kind)) parts.push(moment.detail);
  if (moment.costly) parts.push(t("rec.enemyTook", { list: objectiveList(moment.costly) }));
  return `${parts.join(" · ")}\n${t("rec.momentClipHint")}`;
}

function title(entry: Recording): string {
  const meta = entry.meta;
  // A name the player gave it comes first.
  if (meta?.title) return meta.title;
  // Clips are named by the player: show that name.
  if (entry.kind === "clip" || !meta || !meta.champion) return entry.name;
  return [meta.champion, meta.queue].filter(Boolean).join(" · ");
}

/** `focus`: a recording (path inside the recordings folder) to open in the viewer. */
export async function openRecordings(focus?: string): Promise<void> {
  if (open) return;
  open = true;
  let view: RecordingsView = { root: "", totalBytes: 0, limitBytes: 0, entries: [], replays: {} };
  /** Discord webhook id → its current name (for the post history). */
  let hookNames = new Map<string, string>();
  let status: RecorderStatus = { enabled: false, recording: false, account: "", startedAt: 0, path: "", error: "" };
  let account = "";
  let kind: "game" | "clip" = "game";
  /** Library: game mode shown ("" = all, grouped by mode) and order, kept between visits. */
  const stored = (key: string, fallback: string) => {
    try {
      return localStorage.getItem(key) ?? fallback;
    } catch {
      return fallback;
    }
  };
  const store = (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Not kept: fine.
    }
  };
  let mode_ = stored("recMode", "");
  let order: "new" | "old" = stored("recOrder", "new") === "old" ? "old" : "new";
  /** Library search (champion, mode, result, moments, enemies, notes). */
  let query = "";
  /** Who the enemies were, from the games' saved details. */
  let found = new Map<string, RecordingFound>();
  /** Each recording's searchable facts, built once until something changes. */
  let docs: Map<string, Fact[]> | null = null;
  let phrases: string[] = [];
  /** The open game's post-game review. */
  let review: { path: string; review: GameReview } | null = null;
  /** Select mode: cards are ticked instead of opened, then deleted together. */
  let selecting = false;
  const picked = new Set<string>();
  let selected: Recording | null = null;
  let range: { start: number; end: number } | null = null;
  /** Parts added for a multi-part clip, in time order, never overlapping. */
  let parts: { start: number; end: number }[] = [];
  /** Timeline zoom: 1 = the whole recording; the view starts at `viewStart` seconds. */
  let zoom = 1;
  let viewStart = 0;
  let filter: Filter = "all";
  /** fast: stream copy · exact: re-encoded · discord: re-encoded under 9.5 MB. */
  let mode: ClipMode = "fast";
  let saving = false;
  /** Sound: everything goes through Web Audio so levels can pass 100 %. The
   * video plays the recording's mixed track until each source is ready as
   * its own file; then the video is silent and the sources play next to it. */
  let audio: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let videoSound: { source: MediaElementAudioSourceNode; gain: GainNode } | null = null;
  let tracks: { label: string; element: HTMLAudioElement; source: MediaElementAudioSourceNode; gain: GainNode }[] = [];
  let trackState: "none" | "loading" | "ready" | "failed" = "none";
  let mixerOpen = false;
  /** Sound waves under the timeline (shown unless hidden by the player). */
  let waves: Waves | null = null;
  let wavesState: "none" | "loading" | "ready" | "error" = "none";
  // Tab scoreboard over the video: every player's state at the moment shown.
  let liveLog: LiveLog | null = null;
  let tabShown = false;
  let hudShown: Hud = { banner: "", timers: "", panel: "" };
  // The overlay kept on while watching (the HUD button), else only while Tab is held.
  let hudPinned = (() => {
    try {
      return localStorage.getItem("recHud") === "on";
    } catch {
      return false;
    }
  })();
  let wavesError = "";
  let wavesShown = (() => {
    try {
      return localStorage.getItem("recWaves") !== "hidden";
    } catch {
      return true;
    }
  })();

  const overlay = fragment(`
    <div class="overlay rec-overlay">
      <div class="modal rec-modal" role="dialog" aria-modal="true" aria-label="${esc(t("rec.title"))}">
        <header class="modal-head"><h2>${esc(t("rec.title"))}</h2></header>
        <div class="modal-close-mount">
          <button class="modal-close" data-rec="close" aria-label="${esc(t("common.close"))}"><span></span></button>
        </div>
        <div class="rec-head"></div>
        <div class="rec-layout">
          <nav class="rec-nav" aria-label="${esc(t("rec.accounts"))}"></nav>
          <section class="rec-list"></section>
        </div>
      </div>
      <div class="rec-viewer" hidden role="dialog" aria-modal="true">
        <header class="rec-viewer-head"></header>
        <div class="rec-viewer-scroll">
          <div class="rec-viewer-body">
            <section class="rec-player"></section>
            <aside class="rec-side"></aside>
          </div>
          <section class="rec-game" hidden></section>
        </div>
      </div>
    </div>`);
  const previousFocus = document.activeElement as HTMLElement | null;
  $("#modal-root").append(overlay);
  const head = $(".rec-head", overlay);
  // A champion banner that cannot load is left out rather than shown broken.
  overlay.addEventListener("error", (event) => (event.target as HTMLElement).classList?.contains("rec-row-banner") && (event.target as HTMLElement).remove(), true);
  const nav = $(".rec-nav", overlay);
  const list = $(".rec-list", overlay);
  const viewer = $(".rec-viewer", overlay);
  const viewerHead = $(".rec-viewer-head", overlay);
  const player = $(".rec-player", overlay);
  const side = $(".rec-side", overlay);
  const gamePanel = $(".rec-game", overlay);
  const scroller = $(".rec-viewer-scroll", overlay);
  /** End-of-game details of the open game: shown under the player unless hidden. */
  let gameDetails: GameDetails | null = null;
  let gameState: "none" | "loading" | "ready" | "error" = "none";
  let gameError = "";
  const gameShown = () => {
    try {
      return localStorage.getItem("recGameInfo") !== "hidden";
    } catch {
      return true;
    }
  };
  const setGameShown = (shown: boolean) => {
    try {
      localStorage.setItem("recGameInfo", shown ? "shown" : "hidden");
    } catch {
      // Not kept: fine.
    }
  };

  /** The moments shown: the player's own, narrowed by the viewer's filter. */
  /** Solo/Duo tier of each saved account, by folder name (Riot ID). */
  let tiers = new Map<string, string>();
  void api
    .listAccounts()
    .then((list) => {
      const named = list.filter((entry) => entry.name);
      // Full Riot ID first; the game name alone as a fallback (folders saved without the tag).
      tiers = new Map([
        ...named.map((entry) => [folderKey(entry.name.split("#")[0]), entry.lol.tier] as [string, string]),
        ...named.map((entry) => [folderKey(entry.name), entry.lol.tier] as [string, string]),
      ]);
      renderNav();
    })
    .catch(() => undefined);
  /** Playback speed (kept for this window only). */
  let speed = 1;
  let keysShown = false;

  const reviewOf = (entry: Recording | null) => (entry && review?.path === entry.path ? review.review : null);
  const allMarks = () => marksOf(selected, reviewOf(selected)?.costly);
  const currentMoments = (): Mark[] => allMarks().filter((moment) => momentShown(moment) && matches(moment, filter));
  const isRecording = (entry: Recording) => status.recording && status.path === entry.path;
  const accounts = () => [...new Set(view.entries.map((entry) => entry.account))].sort((a, b) => (a === UNKNOWN ? 1 : b === UNKNOWN ? -1 : a.localeCompare(b)));
  const shown = () => view.entries.filter((entry) => entry.kind === kind && (!account || entry.account === account));

  // ------------------------------------------------------------ rendering

  /** AV1 conversion ("Save space"): shown when the GPU can encode AV1. */
  let convert: ConvertStatus | null = null;
  let canConvert = false;
  /** Settings › Recorder › Team view. */
  let teamView = false;
  let replayWatch = true;
  const convertButton = () => {
    if (!canConvert || !convert) return "";
    if (convert.running) {
      const label = convert.paused
        ? t("rec.convertPausedShort")
        : convert.watching
          ? t("rec.convertWatchingShort")
        : t("rec.converting", { done: String(Math.min(convert.done + 1, convert.total)), total: String(convert.total), percent: String(Math.round(overallShare(convert) * 100)) });
      return `<button class="btn btn-ghost rec-convert is-running" data-rec="save-space">${icon("minimize", 14)}<span>${esc(label)}</span></button>`;
    }
    if (!convert.remaining) return "";
    return `<button class="btn btn-ghost rec-convert" data-rec="save-space">${icon("minimize", 14)}<span>${esc(t("rec.saveSpace"))}</span></button>`;
  };

  const renderHead = () => {
    const state = status.recording
      ? `<span class="rec-state is-live">${icon("video", 14)}<b>${esc(t("rec.recordingNow", { account: accountLabel(status.account) }))}</b></span>`
      : status.enabled
        ? `<span class="rec-state is-on">${icon("video", 14)}<b>${esc(t("rec.ready"))}</b></span>`
        : `<span class="rec-state is-off">${icon("video", 14)}<b>${esc(t("rec.off"))}</b><span>${esc(t("rec.turnOn"))}</span></span>`;
    const failed = status.error && !status.recording && status.error !== "recorder_stopped" ? `<span class="rec-error">${esc(t("rec.lastFailed", { reason: errorText(status.error) }))}</span>` : "";
    const usage = view.limitBytes ? t("rec.usedOf", { used: bytes(view.totalBytes), limit: bytes(view.limitBytes) }) : t("rec.used", { used: bytes(view.totalBytes) });
    head.innerHTML = `${state}${failed}
      <span class="rec-usage">${esc(usage)}</span>
      ${convertButton()}
      <button class="btn btn-ghost" data-rec="storage">${icon("drive", 14)}<span>${esc(t("storage.button"))}</span></button>
      <button class="btn btn-ghost" data-rec="folder" data-tooltip="${esc(view.root)}">${icon("folder-open", 14)}<span>${esc(t("rec.openFolder"))}</span></button>`;
  };

  const renderNav = () => {
    const count = (name: string) => view.entries.filter((entry) => !name || entry.account === name).length;
    const crest = (name: string) => {
      const tier = tiers.get(folderKey(name));
      return name && tier ? `<span class="rec-nav-crest" data-tooltip="${esc(tier)}">${emblem(tier, 18)}</span>` : "";
    };
    nav.innerHTML = [["", t("rec.all")], ...accounts().map((name) => [name, accountLabel(name)])]
      .map(([name, label]) => `<button role="tab" data-rec-account="${esc(name)}" aria-selected="${name === account}">${crest(name)}<span>${esc(label)}</span><em>${count(name)}</em></button>`)
      .join("");
  };

  /** A Discord version (saved with Discord mode, or named so before that was recorded). */
  const isDiscord = (entry: Recording) => entry.kind === "clip" && (entry.meta?.discord === true || /\(discord\)/i.test(entry.name));
  /** Games group by game mode; clips into Discord versions and the others. */
  const modeOf = (entry: Recording) =>
    entry.kind === "clip" ? t(isDiscord(entry) ? "rec.discordClips" : entry.meta?.highlights ? "rec.highlightClips" : "rec.otherClips") : entry.meta?.queue || t("rec.otherMode");
  const started = (entry: Recording) => entry.meta?.startedAt || entry.modified;
  const banner = (entry: Recording) => {
    const id = (championIds as Record<string, number>)[entry.meta?.champion ?? ""];
    return id ? `<img class="rec-row-banner" src="${esc(gameImage(`v1/champion-tiles/${id}/${id}000.jpg`))}" alt="" loading="lazy" draggable="false"/>` : "";
  };

  /** Discord channels a clip was posted to: current webhook names, each once. */
  const postedChannels = (entry: Recording) => [...new Set((entry.meta?.posts ?? []).map((post) => hookNames.get(post.webhook) ?? post.channel))];
  /** Every post with its date, for tooltips and the viewer. */
  const postedList = (entry: Recording) =>
    (entry.meta?.posts ?? [])
      .map((post) => `${hookNames.get(post.webhook) ?? post.channel} (${new Date(post.at).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" })})`)
      .join(", ");
  const postedTag = (entry: Recording) => {
    const channels = postedChannels(entry);
    return channels.length ? `<span class="rec-posted-tag" data-tooltip="${esc(t("rec.postedTo", { list: postedList(entry) }))}">${esc(t("rec.posted"))}: ${esc(channels.join(", "))}</span>` : "";
  };

  const card = (entry: Recording) => {
    const meta = entry.meta;
    const date = new Date(started(entry)).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" });
    const result = meta?.result === "Win" ? `<span class="rec-result is-win">${esc(t("rec.win"))}</span>` : meta?.result === "Loss" ? `<span class="rec-result is-loss">${esc(t("rec.loss"))}</span>` : "";
    const live = isRecording(entry) ? `<span class="rec-result is-live">${esc(t("rec.inProgress"))}</span>` : "";
    const details = [date, meta?.duration ? clock(meta.duration) : "", bytes(entry.size), isAv1(entry) ? "AV1" : "", account ? "" : accountLabel(entry.account)].filter(Boolean).join(" · ");
    const score = entry.kind === "game" ? kda(entry) : "";
    const tag =
      entry.kind === "clip"
        ? `<span class="rec-clip-tag">${icon("scissors", 11)}${esc(t("rec.clip"))}</span>${meta?.highlights ? `<span class="rec-discord-tag">${esc(t("rec.highlights"))}</span>` : ""}${isDiscord(entry) ? `<span class="rec-discord-tag">${esc(t("rec.discord"))}</span>` : ""}${meta?.queue ? `<span class="rec-mode-tag">${esc(meta.queue)}</span>` : ""}${postedTag(entry)}`
        : `<span class="rec-mode-tag">${esc(modeOf(entry))}</span>${meta?.segments?.length ? `<span class="rec-discord-tag">${esc(t("rec.momentsOnly"))} · ${meta.segments.length}</span>` : ""}${meta?.notes?.length ? `<span class="rec-discord-tag">${esc(t("rec.noteCount", { count: meta.notes.length }))}</span>` : ""}${bookmarksOf(entry).length ? `<span class="rec-discord-tag">${esc(t("rec.bookmarkCount", { count: bookmarksOf(entry).length }))}</span>` : ""}`;
    const outcome = meta?.result === "Win" ? " is-win" : meta?.result === "Loss" ? " is-loss" : "";
    return `
      <div class="rec-row is-${entry.kind}${outcome}${selected?.path === entry.path ? " is-selected" : ""}${picked.has(entry.path) ? " is-picked" : ""}" role="button" tabindex="0" data-rec-path="${esc(entry.path)}"${selecting ? ` aria-pressed="${picked.has(entry.path)}"` : ""}>
        ${banner(entry)}
        ${selecting ? `<span class="rec-pick" aria-hidden="true"></span>` : ""}
        <div class="rec-row-main"><strong>${esc(meta?.title || (entry.kind === "game" && meta?.champion ? meta.champion : title(entry)))}</strong>${score ? `<span class="rec-kda">${esc(score)}</span>` : ""}${result}${live}</div>
        <div class="rec-row-tags">${tag}</div>
        <div class="rec-row-sub">${esc(details)}</div>
        ${whyLine(entry)}
        ${meta?.locked ? `<span class="rec-row-lock" data-tooltip="${esc(t("rec.lockedHint"))}" aria-label="${esc(t("rec.locked"))}">${icon("lock", 12)}</span>` : selecting ? "" : `<button class="rec-row-delete" data-rec="delete" data-tooltip="${esc(t("menu.delete"))}" aria-label="${esc(t("menu.delete"))}">${icon("trash", 13)}</button>`}
      </div>`;
  };

  const factsOf = (): Map<string, Fact[]> => {
    if (docs) return docs;
    docs = new Map(
      view.entries.map((entry) => [
        entry.path,
        buildFacts({ entry, found: found.get(entry.path), moments: cleanMoments(entry.meta?.moments ?? []), account: accountLabel(entry.account), score: kda(entry), lead: LEAD }),
      ]),
    );
    phrases = phrasesOf(docs.values());
    return docs;
  };

  /** The recordings the search finds, with why. */
  const search = (entries: Recording[]): Map<string, Hit> => {
    const result = new Map<string, Hit>();
    const all = factsOf();
    const wanted = terms(query, phrases);
    for (const entry of entries) {
      const hit = match(all.get(entry.path) ?? [], wanted);
      if (hit) result.set(entry.path, hit);
    }
    return result;
  };
  let hits = new Map<string, Hit>();

  /** The line under a found recording: why, with its moments to click. */
  const whyLine = (entry: Recording) => {
    const reasons = hits.get(entry.path)?.reasons;
    if (!query.trim() || !reasons?.length) return "";
    const moments = reasons.filter((fact) => fact.time !== null).sort((a, b) => a.time! - b.time!);
    const rest = reasons.filter((fact) => fact.time === null);
    const shownMoments = moments.slice(0, 4);
    const parts = [
      ...rest.slice(0, 3).map((fact) => `<span>${esc(fact.reason)}</span>`),
      ...shownMoments.map((fact) => `<button class="rec-why-moment" data-rec-hit="${fact.time}" data-rec-lead="${fact.lead}" data-tooltip="${esc(t("search.open"))}">${esc(fact.reason)}</button>`),
    ];
    const more = moments.length - shownMoments.length;
    return `<div class="rec-row-why">${parts.join("")}${more > 0 ? `<span>${esc(t("search.more", { count: more }))}</span>` : ""}</div>`;
  };

  let lastListKey = "";
  const renderList = () => {
    const inKind = (wanted: "game" | "clip") => view.entries.filter((entry) => entry.kind === wanted && (!account || entry.account === account));
    const searching = Boolean(query.trim());
    hits = searching ? search(shown()) : new Map();
    const entries = shown()
      .filter((entry) => !searching || hits.has(entry.path))
      .sort((a, b) => (order === "new" ? started(b) - started(a) : started(a) - started(b)));
    // Ticks only for what is on screen (another tab or account keeps nothing ticked).
    const onScreen = new Set(entries.map((entry) => entry.path));
    [...picked].forEach((path) => onScreen.has(path) || picked.delete(path));
    // Modes present here, newest (or oldest) first.
    const modes = [...new Set(entries.map(modeOf))];
    if (mode_ && !modes.includes(mode_)) mode_ = "";
    const visible = mode_ ? entries.filter((entry) => modeOf(entry) === mode_) : entries;
    const empty = `<p class="rec-empty">${esc(searching ? t("rec.searchNone") : t(kind === "game" ? "rec.empty" : "rec.emptyClips"))}</p>`;
    const grouped = !mode_ && modes.length > 1;
    list.classList.toggle("is-selecting", selecting);
    const body = !visible.length
      ? empty
      : grouped
        ? modes
            .map((name) => {
              const items = visible.filter((entry) => modeOf(entry) === name);
              return `<section class="rec-group"><h4><span>${esc(name)}</span><em>${items.length}</em></h4><div class="rec-rows">${items.map(card).join("")}</div></section>`;
            })
            .join("")
        : `<div class="rec-rows">${visible.map(card).join("")}</div>`;
    const tab = (id: "game" | "clip", glyph: string, label: string) =>
      `<button role="tab" class="rec-kind-tab is-${id}" data-rec-kind="${id}" aria-selected="${kind === id}">${icon(glyph, 16)}<span>${esc(label)}</span><em>${inKind(id).length}</em></button>`;
    // Same list drawn again (a tick, a refresh): stay where the user was scrolled.
    const listKey = `${kind}|${account}|${mode_}|${order}|${query}`;
    const keepScroll = listKey === lastListKey ? (list.querySelector<HTMLElement>(".rec-library")?.scrollTop ?? 0) : 0;
    lastListKey = listKey;
    list.innerHTML = `
      <div class="rec-lib-bar">
        <div class="rec-kind-tabs" role="tablist">${tab("game", "film", t("rec.games"))}${tab("clip", "scissors", t("rec.clips"))}</div>
        <div class="rec-lib-actions">
          <label class="rec-search">${icon("search", 12)}<input type="search" data-rec-search value="${esc(query)}" placeholder="${esc(t("rec.search"))}" aria-label="${esc(t("rec.search"))}" autocomplete="off" spellcheck="false"/></label>
          ${
            selecting
              ? `<span class="rec-picked-count">${esc(t("rec.selectedCount", { count: picked.size }))}</span>
                 <div class="segmented rec-select-group">
                   <button data-rec="select-all" aria-pressed="false">${esc(t(picked.size === entries.length && entries.length ? "rec.selectNone" : "rec.selectAll"))}</button>
                   ${canConvert ? `<button data-rec="convert-picked" aria-pressed="false"${picked.size ? "" : " disabled"}>${esc(t("rec.convertPicked", { count: picked.size }))}</button>` : ""}
                   <button class="rec-delete-many" data-rec="delete-picked" aria-pressed="false"${picked.size ? "" : " disabled"}>${esc(t("rec.deleteSelected", { count: picked.size }))}</button>
                   <button data-rec="select-done" aria-pressed="true">${esc(t("common.cancel"))}</button>
                 </div>`
              : `<div class="segmented rec-select-group"><button data-rec="select" aria-pressed="false"${entries.length ? "" : " disabled"}>${esc(t("rec.select"))}</button></div>`
          }
          <div class="segmented rec-order" role="group" aria-label="${esc(t("rec.order"))}">
            <button data-rec-order="new" aria-pressed="${order === "new"}">${esc(t("rec.newest"))}</button>
            <button data-rec-order="old" aria-pressed="${order === "old"}">${esc(t("rec.oldest"))}</button>
          </div>
        </div>
      </div>
      ${modes.length > 1 ? `<div class="rec-modes" role="group" aria-label="${esc(t("rec.modes"))}">
        <button data-rec-mode-filter="" aria-pressed="${!mode_}">${esc(t(kind === "clip" ? "rec.allClips" : "rec.allModes"))}<em>${entries.length}</em></button>
        ${modes.map((name) => `<button data-rec-mode-filter="${esc(name)}" aria-pressed="${mode_ === name}">${esc(name)}<em>${entries.filter((entry) => modeOf(entry) === name).length}</em></button>`).join("")}
      </div>` : ""}
      <div class="rec-library">${body}</div>`;
    if (keepScroll) list.querySelector<HTMLElement>(".rec-library")!.scrollTop = keepScroll;
  };

  // The player is rebuilt only when the selection changes; timeline updates are in place.
  let video: HTMLVideoElement | null = null;

  const markerHtml = (moment: Moment, index: number) =>
    `<button class="rec-marker tone-${momentTone(moment)}" data-rec-moment="${index}" data-tooltip="${esc(momentTooltip(moment))}" aria-label="${esc(momentTooltip(moment))}">${momentIcon(moment.kind)}${moment.kind === "multikill" ? `<b>${esc(String(Math.min(5, Math.max(2, Number(moment.detail) || 2))))}</b>` : ""}</button>`;

  /** Markers on the timeline and the side list, for the current filter. */
  const renderMoments = () => {
    const track = player.querySelector<HTMLElement>("[data-rec-track]");
    if (!track || !selected) return;
    const moments = currentMoments();
    track.querySelectorAll(".rec-marker").forEach((marker) => marker.remove());
    track.querySelector("[data-rec-handle]")?.insertAdjacentHTML("beforebegin", moments.map(markerHtml).join(""));
    const all = allMarks().filter(momentShown);
    side.querySelectorAll<HTMLElement>("[data-rec-filter]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.recFilter === filter));
      const count = all.filter((moment) => matches(moment, button.dataset.recFilter as Filter)).length;
      const badge = button.querySelector("em");
      if (badge) badge.textContent = String(count);
    });
    const rows = moments
      .map((moment, index) => {
        const detail =
          moment.took === true ? t("rec.tookIt") + (moment.detail ? ` · ${moment.detail}` : "")
          : moment.took === false ? t("rec.objAssist") + (moment.detail ? ` · ${moment.detail}` : "")
          : moment.costly ? objectiveList(moment.costly)
          : moment.detail && !["multikill", "gameEnd", "bookmark"].includes(moment.kind) ? moment.detail : moment.ally === true ? t("rec.allyTeam") : moment.ally === false ? t("rec.enemyTeam") : "";
        if (moment.kind === "note") {
          // A note: its text in full, and a pencil to change or delete it.
          return `<div class="rec-side-note"><button class="rec-side-row is-note tone-note" data-rec-moment="${index}">
            ${momentIcon("note", 15)}<b>${clock(moment.time)}</b><span>${esc(moment.detail)}</span></button>
            <button class="icon-btn rec-note-edit" data-rec-note="${moment.note ?? -1}" aria-label="${esc(t("rec.noteEdit"))}" data-tooltip="${esc(t("rec.noteEdit"))}">${icon("pencil", 12)}</button></div>`;
        }
        return `<button class="rec-side-row tone-${momentTone(moment)}" data-rec-moment="${index}" data-tooltip="${esc(t("rec.momentClipHint"))}">
          ${momentIcon(moment.kind, 15)}<b>${clock(moment.time)}</b><span>${esc(momentLabel(moment))}</span>${detail ? `<em>${esc(detail)}</em>` : ""}</button>`;
      })
      .join("");
    $(".rec-side-list", side).innerHTML = rows || `<p class="rec-empty">${esc(t("rec.noMoments"))}</p>`;
    updateTimeline();
  };

  /** Write a note at the playhead (`index` < 0), or change / delete one. */
  const editNote = async (index: number) => {
    if (!selected || !video) return;
    const entry = selected;
    const notes = [...(entry.meta?.notes ?? [])];
    const existing = index >= 0 ? notes[index] : undefined;
    const time = existing?.time ?? video.currentTime;
    if (!video.paused) video.pause();
    let text = existing?.text ?? "";
    const answer = await modal({
      title: t(existing ? "rec.noteEdit" : "rec.noteAdd"),
      body: `<label class="field"><span>${esc(t("rec.noteAt", { time: clock(time) }))}</span><textarea name="note" rows="4" maxlength="500" placeholder="${esc(t("rec.notePlaceholder"))}">${esc(text)}</textarea></label>`,
      actions: [
        ...(existing ? [{ label: t("menu.delete"), value: "delete" }] : []),
        { label: t("common.cancel"), value: "cancel" },
        { label: t("common.save"), value: "save", kind: "primary" as const },
      ],
      onSubmit: (value, root) => {
        text = $<HTMLTextAreaElement>("textarea", root).value.trim();
        return value !== "save" || text.length > 0;
      },
    });
    if (answer !== "save" && answer !== "delete") return;
    if (answer === "delete") notes.splice(index, 1);
    else if (existing) notes[index] = { time, text };
    else notes.push({ time, text });
    try {
      const saved = await api.setRecordingNotes(entry.path, notes);
      if (entry.meta) entry.meta.notes = saved;
      if (selected?.path === entry.path) renderMoments();
    } catch (error) {
      toast("error", t("rec.noteFailed"), describe(error));
    }
  };

  const closeViewer = () => {
    tabShown = false;
    liveLog = null;
    stopSound();
    mixerOpen = false;
    video?.pause();
    video?.removeAttribute("src");
    video?.load();
    video = null;
    selected = null;
    range = null;
    parts = [];
    morphHide(viewer, () => {
      if (!viewer.hidden || selected) return;
      player.innerHTML = "";
      side.innerHTML = "";
    });
    renderList();
  };

  /** The viewer's top bar: title, facts, Discord posts and actions. */
  const renderViewerHead = (entry: Recording) => {
    const meta = entry.meta;
    const date = new Date(meta?.startedAt || entry.modified).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" });
    const result = meta?.result === "Win" ? `<span class="rec-result is-win">${esc(t("rec.win"))}</span>` : meta?.result === "Loss" ? `<span class="rec-result is-loss">${esc(t("rec.loss"))}</span>` : "";
    const score = entry.kind === "game" ? kda(entry) : "";
    viewerHead.innerHTML = `
      <button class="btn btn-ghost rec-back" data-rec="back">${icon("arrow-left", 14)}<span>${esc(t("rec.title"))}</span></button>
      <div class="rec-viewer-title">
        <h2>${esc(title(entry))}</h2><button class="icon-btn rec-rename" data-rec="rename" data-tooltip="${esc(t("rec.rename"))}" aria-label="${esc(t("rec.rename"))}">${icon("pencil", 14)}</button>${result}${score ? `<span class="rec-kda">${esc(score)}</span>` : ""}
        <span class="rec-viewer-sub">${esc([date, meta?.duration ? clock(meta.duration) : "", accountLabel(entry.account), bytes(entry.size)].filter(Boolean).join(" · "))}</span>
        ${meta?.posts?.length ? `<span class="rec-viewer-sub rec-viewer-posted">${esc(t("rec.postedTo", { list: postedList(entry) }))}</span>` : ""}
      </div>
      ${entry.kind === "game" ? `<button class="btn btn-ghost" data-rec="game-info" aria-pressed="${gameShown()}">${icon("chart-line", 14)}<span>${esc(t("gi.title"))}</span></button>` : ""}
      ${entry.kind === "game" && bookmarksOf(entry).length ? `<button class="btn btn-ghost" data-rec="bookmarks" data-tooltip="${esc(t("rec.keepBookmarksHint"))}">${momentIcon("bookmark", 14)}<span>${esc(t("rec.keepBookmarks", { count: bookmarksOf(entry).length }))}</span></button>` : ""}
      ${entry.kind === "game" && teamView ? `<button class="btn btn-ghost" data-rec="team" data-tooltip="${esc(t("team.openHint"))}">${icon("layout-grid", 14)}<span>${esc(t("team.open"))}</span></button>` : ""}
      ${entry.kind === "game" && replayWatch && view.replays[entry.path] ? `<button class="btn btn-ghost" data-rec="replay" data-tooltip="${esc(t("rec.replayHint"))}">${icon("play", 14)}<span>${esc(t("rec.replay"))}</span></button>` : ""}
      ${entry.kind === "game" && highlightCount(entry) ? `<button class="btn btn-ghost" data-rec="highlights" data-tooltip="${esc(t("rec.highlightsHint"))}">${icon("film", 14)}<span>${esc(t("rec.highlights"))}</span></button>` : ""}
      ${entry.kind === "clip" ? `<button class="btn btn-ghost" data-rec="discord-post">${icon("upload", 14)}<span>${esc(t("rec.discordPost"))}</span></button>` : ""}
      ${entry.kind === "clip" ? `<button class="btn btn-ghost" data-rec="copy-clip" data-tooltip="${esc(t("rec.copyClipHint"))}">${icon("copy", 14)}<span>${esc(t("rec.copyClip"))}</span></button>` : ""}
      ${entry.kind === "clip" && !isDiscord(entry) ? `<button class="btn btn-ghost" data-rec="discord-version" data-tooltip="${esc(t("rec.discordVersionHint"))}">${icon("upload", 14)}<span>${esc(t("rec.discordVersion"))}</span></button>` : ""}
      <button class="btn btn-ghost" data-rec="crop" data-tooltip="${esc(t("rec.cropHint2"))}">${icon("crop", 14)}<span>${esc(t("rec.cropOpen"))}</span></button>
      <button class="btn btn-ghost" data-rec="reveal">${icon("folder-open", 14)}<span>${esc(t("rec.showFile"))}</span></button>
      <button class="btn btn-ghost${entry.meta?.locked ? " is-locked" : ""}" data-rec="lock" aria-pressed="${entry.meta?.locked ? "true" : "false"}" data-tooltip="${esc(t(entry.meta?.locked ? "rec.lockedHint" : "rec.lockHint"))}">${icon(entry.meta?.locked ? "lock" : "lock-open", 14)}<span>${esc(t(entry.meta?.locked ? "rec.unlock" : "rec.lock"))}</span></button>
      <button class="btn btn-ghost" data-rec="delete-current" ${entry.meta?.locked ? `disabled data-tooltip="${esc(t("rec.lockedHint"))}"` : ""}>${icon("trash", 14)}<span>${esc(t("menu.delete"))}</span></button>`;
  };

  const renderPlayer = () => {
    stopSound();
    gameDetails = null;
    gameState = "none";
    gamePanel.hidden = true;
    gamePanel.innerHTML = "";
    scroller.scrollTop = 0;
    video = null;
    zoom = 1;
    viewStart = 0;
    if (!selected) {
      viewer.hidden = true;
      return;
    }
    const entry = selected;
    const meta = entry.meta;
    if (viewer.hidden || viewer.classList.contains("morph-out")) {
      delete viewer.dataset.morphToken;
      viewer.classList.remove("morph-out");
      viewer.hidden = false;
      morphIn(viewer);
    }
    renderViewerHead(entry);
    if (isRecording(entry)) {
      player.innerHTML = `<p class="rec-empty rec-pick">${esc(t("rec.inProgress"))}</p>`;
      side.innerHTML = "";
      return;
    }
    const facts = meta
      ? [meta.width && `${meta.width}×${meta.height}`, meta.fps && `${meta.fps} fps`, meta.encoder, meta.audioSource && meta.audioSource.split("+").map((source) => t(`rec.audio.${source}` as MessageKey)).join(" + ")].filter(Boolean)
      : [];
    player.innerHTML = `
      <div class="rec-screen"><video preload="metadata" crossorigin="anonymous" src="http://larec.localhost/${encodeURIComponent(entry.path)}?v=${entry.modified}"></video>
        <div class="rec-flash" aria-live="polite"></div>
        <div class="rec-keys" ${keysShown ? "" : "hidden"}>${keysHtml()}</div>
        <div class="rec-screen-tools">
          <button class="rec-screen-btn" data-rec="mute" aria-pressed="${muted}" aria-label="${esc(t("rec.mute"))}">${icon(silent() ? "volume-x" : "volume", 20)}</button>
          <button class="rec-screen-btn" data-rec="fullscreen" aria-label="${esc(t(document.fullscreenElement ? "rec.exitFullscreen" : "rec.fullscreen"))}">${icon(document.fullscreenElement ? "minimize" : "maximize", 20)}</button>
        </div>
      </div>
      <div class="rec-timeline">
        <div class="rec-track" data-rec-track>
          <div class="rec-segments-layer">${(meta?.segments ?? []).map((_, index) => `<div class="rec-segment" data-rec-segment="${index}"></div>`).join("")}</div>
          <div class="rec-parts-layer"></div>
          <div class="rec-range" hidden></div>
          <div class="rec-progress"></div>
          <div class="rec-handle" data-rec-handle="start" hidden></div>
          <div class="rec-handle" data-rec-handle="end" hidden></div>
          <div class="rec-head-line"></div>
        </div>
        <div class="rec-overview" data-rec-overview hidden><div class="rec-overview-window"></div><div class="rec-overview-head"></div></div>
        <div class="rec-waves" data-rec-waves hidden></div>
        <div class="rec-preview" hidden><canvas width="192" height="108"></canvas><div class="rec-preview-times"><p><span>${esc(t("rec.hoverRecording"))}</span><b data-rec-hover="time"></b></p><p data-rec-hover="game-row"><span>${esc(t("rec.hoverGame"))}</span><b data-rec-hover="game"></b></p></div></div>
      </div>
      <div class="rec-controls">
        <button class="icon-btn rec-play" data-rec="play" aria-label="${esc(t("rec.play"))}"><span class="rec-play-glyph"></span></button>
        <span class="rec-time"><b data-rec-now>0:00</b> / <span data-rec-total>${clock(meta?.duration ?? 0)}</span></span>
        ${meta?.segments?.length ? `<div class="rec-segnav"><button class="icon-btn" data-rec="seg-prev" aria-label="${esc(t("rec.segPrev"))}" data-tooltip="${esc(t("rec.segPrev"))}">${icon("skip-back", 14)}</button><span data-rec-seg>1 / ${meta.segments.length}</span><button class="icon-btn" data-rec="seg-next" aria-label="${esc(t("rec.segNext"))}" data-tooltip="${esc(t("rec.segNext"))}">${icon("skip-forward", 14)}</button></div>` : ""}
        <button class="btn btn-ghost rec-speed" data-rec="speed" data-tooltip="${esc(t("rec.speedHint"))}">${esc(speedLabel())}</button>
        <span class="rec-spacer"></span>
        <button class="icon-btn" data-rec="keys" aria-pressed="${keysShown}" data-tooltip="${esc(t("rec.shortcuts"))}" aria-label="${esc(t("rec.shortcuts"))}">${icon("keyboard", 15)}</button>
        <button class="icon-btn rec-waves-toggle" data-rec="waves" aria-pressed="${wavesShown}" data-tooltip="${esc(t("rec.waves"))}" aria-label="${esc(t("rec.waves"))}">${icon("chart-line", 15)}</button>
        <div class="rec-zoom" data-tooltip="${esc(t("rec.zoomHint"))}">
          <button class="icon-btn" data-rec="zoom-out" aria-label="${esc(t("rec.zoomOut"))}">${icon("minus", 13)}</button>
          <span data-rec-zoom>×1</span>
          <button class="icon-btn" data-rec="zoom-in" aria-label="${esc(t("rec.zoomIn"))}">${icon("plus", 13)}</button>
        </div>
        <div class="rec-mixer-wrap">
          <button class="icon-btn" data-rec="mixer" aria-label="${esc(t("rec.volume"))}" data-tooltip="${esc(t("rec.volume"))}">${icon(silent() ? "volume-x" : "volume", 15)}</button>
          <div class="rec-mixer" data-rec-mixer hidden></div>
        </div>
        ${entry.kind === "game" ? `<button class="btn btn-ghost rec-hud-toggle" data-rec="hud" aria-pressed="${hudPinned}" data-tooltip="${esc(t("rec.hudToggle"))}">HUD</button>` : ""}
        <button class="icon-btn" data-rec="fullscreen" aria-label="${esc(t("rec.fullscreen"))}">${icon("monitor", 15)}</button>
      </div>
      <div class="rec-tools">
        <button class="btn btn-ghost" data-rec="set-start">${esc(t("rec.setStart"))}</button>
        <button class="btn btn-ghost" data-rec="set-end">${esc(t("rec.setEnd"))}</button>
        <button class="btn btn-ghost" data-rec="add-part" disabled>${esc(t("rec.addPart"))}</button>
        <button class="btn btn-ghost rec-clear-clip" data-rec="clear-clip" hidden>${icon("x", 12)}<span>${esc(t("rec.clearClip"))}</span></button>
        <span class="rec-range-text" data-rec-range></span>
        <div class="segmented rec-mode" data-tooltip="${esc(t(MODE_HINTS[mode]))}">
          <button data-rec-mode="fast" aria-pressed="${mode === "fast"}">${esc(t("rec.fast"))}</button>
          <button data-rec-mode="exact" aria-pressed="${mode === "exact"}">${esc(t("rec.exact"))}</button>
          <button data-rec-mode="discord" aria-pressed="${mode === "discord"}">${esc(t("rec.discord"))}</button>
        </div>
        <button class="btn btn-primary" data-rec="save-clip" disabled>${icon("scissors", 14)}<span>${esc(t("rec.saveClip"))}</span></button>
      </div>
      <div class="rec-parts" data-rec-parts hidden></div>`;
    side.innerHTML = `
      <div class="rec-side-head"><h3 class="rec-side-title">${esc(t("rec.moments"))}</h3><span class="rec-side-tools"><button class="btn btn-ghost rec-note-add" data-rec="show-menu" aria-expanded="false" data-tooltip="${esc(t("rec.showHint"))}">${icon("sliders", 11)}<span>${esc(t("rec.show"))}</span></button><button class="btn btn-ghost rec-note-add" data-rec="add-note" data-tooltip="${esc(t("rec.noteAddHint"))}">${icon("plus", 11)}<span>${esc(t("rec.noteAdd"))}</span></button></span></div>
      <div class="rec-show-menu" data-rec-show-menu hidden>${SHOW_GROUPS.map(([id, key]) => `<label class="rec-show-item"><input type="checkbox" data-rec-show="${id}" ${hiddenMoments.has(id) ? "" : "checked"} /><span>${esc(t(key))}</span></label>`).join("")}</div>
      <div class="rec-filters">${FILTERS.map(([id, key]) => `<button data-rec-filter="${id}" aria-pressed="${id === filter}"><span>${esc(t(key))}</span><em></em></button>`).join("")}</div>
      <div class="rec-side-list"></div>
      <div class="rec-side-facts">${[entry.name, ...facts].map((fact) => `<span>${esc(String(fact))}</span>`).join("")}</div>`;
    video = $<HTMLVideoElement>("video", player);
    video.addEventListener("loadedmetadata", updateTimeline);
    video.defaultPlaybackRate = speed;
    video.playbackRate = speed;
    video.addEventListener("timeupdate", updateTimeline);
    video.addEventListener("play", updatePlayState);
    video.addEventListener("pause", updatePlayState);
    video.addEventListener("click", () => togglePlay());
    video.addEventListener("error", () => toast("error", t("rec.playFailed")));
    video.addEventListener("play", () => void audio?.resume().catch(() => undefined));
    for (const name of ["play", "pause", "seeked", "ratechange", "playing", "timeupdate"]) video.addEventListener(name, () => syncTracks(name === "seeked" || name === "playing"));
    video.addEventListener("waiting", () => tracks.forEach(({ element }) => element.pause()));
    connectVideo(video);
    void loadTracks(entry);
    waves = null;
    wavesState = "none";
    if (wavesShown) void loadWaves(entry);
    void loadGame(entry, true);
    liveLog = null;
    tabShown = false;
    if (entry.kind === "game") {
      void api.recordingLive(entry.path).then((log) => {
        if (selected !== entry) return;
        liveLog = log;
        renderTab();
      }).catch(() => undefined);
    }
    for (const name of ["timeupdate", "seeked", "loadedmetadata"]) video.addEventListener(name, () => renderTab());
    if (hudPinned) void loadGameAssets().then(() => ((hudShown = { banner: "", timers: "", panel: "" }), renderTab()));
    renderMoments();
    updatePlayState();
    renderMixer();
  };

  // ------------------------------------------------------------ Tab scoreboard

  /** The game clock at the playhead (0 when the game start is not known). */
  const gameNow = () => gameClock(selected?.meta, video?.currentTime ?? 0) ?? video?.currentTime ?? 0;

  /**
   * Draw (or remove) the broadcast overlay on the picture itself (not the black
   * bars), laid out on a 1920-wide canvas scaled to it, so it matches the
   * video in the window and in full screen.
   */
  const renderTab = () => {
    const screen = player.querySelector<HTMLElement>(".rec-screen");
    let layer = screen?.querySelector<HTMLElement>(".hud-layer") ?? null;
    const wanted = (tabShown || hudPinned) && screen && video && selected?.kind === "game";
    const hud = wanted ? broadcastHud(gameDetails, liveLog, gameNow(), selected!.meta?.riotId ?? "") : null;
    if (!wanted || !screen || !video) {
      layer?.remove();
      hudShown = { banner: "", timers: "", panel: "" };
      return;
    }
    if (!layer) {
      screen.insertAdjacentHTML("beforeend", `<div class="hud-layer"><div class="hud-canvas"><div class="hud-region" data-hud="timers"></div><div class="hud-region" data-hud="banner"></div><div class="hud-region" data-hud="panel"></div></div></div>`);
      layer = $(".hud-layer", screen);
      hudShown = { banner: "", timers: "", panel: "" };
    }
    const width = screen.clientWidth;
    const height = screen.clientHeight;
    const ratio = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
    const pictureWidth = Math.min(width, height * ratio);
    const pictureHeight = pictureWidth / ratio;
    Object.assign(layer.style, { left: `${(width - pictureWidth) / 2}px`, top: `${(height - pictureHeight) / 2}px`, width: `${pictureWidth}px`, height: `${pictureHeight}px` });
    const canvas = $(".hud-canvas", layer);
    canvas.style.height = `${1920 / ratio}px`;
    canvas.style.transform = `scale(${pictureWidth / 1920})`;
    const content: Hud = hud ?? { banner: `<p class="hud-empty">${esc(t("rec.tabNoData"))}</p>`, timers: "", panel: "" };
    for (const region of ["banner", "timers", "panel"] as const) {
      if (content[region] === hudShown[region]) continue;
      $(`[data-hud="${region}"]`, layer).innerHTML = content[region];
    }
    hudShown = content;
  };
  const hideTab = () => {
    if (!tabShown) return;
    tabShown = false;
    renderTab();
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === "Tab") hideTab();
  };
  document.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("blur", hideTab);
  document.addEventListener("fullscreenchange", () => renderTab());

  // ------------------------------------------------------------ game details

  const renderGame = () => {
    const entry = selected;
    const shown = Boolean(entry && entry.kind === "game" && gameShown() && gameState !== "none");
    gamePanel.hidden = !shown;
    viewerHead.querySelector('[data-rec="game-info"]')?.setAttribute("aria-pressed", String(gameShown()));
    if (!shown) return;
    const bar = `<div class="rec-game-bar"><h3>${esc(t("gi.title"))}</h3><button class="btn btn-ghost" data-rec="game-hide">${icon("eye-off", 14)}<span>${esc(t("gi.hide"))}</span></button></div>`;
    if (gameState === "ready" && gameDetails) {
      if (!gamePanel.querySelector(".rec-game-bar")) gamePanel.innerHTML = `${bar}<div class="rec-game-content"></div>`;
      renderGameInfo($(".rec-game-content", gamePanel), gameDetails, reviewOf(entry ?? null));
      return;
    }
    const message = gameState === "loading" ? t("gi.loading") : errorText(gameError);
    gamePanel.innerHTML = `${bar}<div class="rec-game-missing"><p>${esc(message)}</p>${gameState === "error" ? `<button class="btn btn-ghost" data-rec="game-load">${esc(t("gi.load"))}</button>` : ""}</div>`;
  };

  // A time picked in the game stats (game clock seconds): watch it in the video.
  gamePanel.addEventListener("gi-seek", (event) => {
    const gameSeconds = Number((event as CustomEvent<number>).detail);
    const meta = selected?.meta;
    const zero = gameZero(meta);
    if (!video || zero == null || !Number.isFinite(gameSeconds)) return;
    seek(fileTime(meta, gameSeconds + zero - LEAD));
    scroller.scrollTo({ top: 0, behavior: "smooth" });
    if (video.paused) void video.play().catch(() => undefined);
  });

  /** The post-game review of the open game: its card and the costly deaths. */
  const loadReview = async (entry: Recording) => {
    const answer = await api.recordingReview(entry.path).catch(() => null);
    if (!answer || selected?.path !== entry.path) return;
    review = { path: entry.path, review: answer };
    renderGame();
    renderMoments();
  };

  const loadGame = async (entry: Recording, fetch: boolean) => {
    if (entry.kind !== "game") return;
    gameState = "loading";
    renderGame();
    try {
      const details = await api.recordingGame(entry.path, fetch);
      if (selected !== entry) return;
      gameDetails = details;
      gameState = details ? "ready" : "error";
      gameError = details ? "" : "game_not_found";
      if (details) void loadReview(entry);
    } catch (error) {
      if (selected !== entry) return;
      gameState = "error";
      gameError = error instanceof ApiError ? error.code : "game_not_found";
    }
    gamePanel.innerHTML = "";
    renderGame();
    renderTab();
  };

  // ------------------------------------------------------------ sound

  const context = (): AudioContext | null => {
    if (!audio) {
      try {
        audio = new AudioContext();
        masterGain = audio.createGain();
        masterGain.connect(audio.destination);
      } catch {
        audio = null;
      }
    }
    return audio;
  };

  const applyLevels = () => {
    const master = muted ? 0 : level("master");
    if (masterGain) masterGain.gain.value = master / 100;
    else if (video) video.volume = Math.min(1, master / 100);
    if (videoSound) videoSound.gain.gain.value = trackState === "ready" ? 0 : 1;
    tracks.forEach(({ label, gain }) => (gain.gain.value = sourceMuted.has(label) ? 0 : level(label) / 100));
    const button = player.querySelector<HTMLElement>('[data-rec="mixer"]');
    if (button) button.innerHTML = icon(silent() ? "volume-x" : "volume", 15);
    const mute = player.querySelector<HTMLElement>('[data-rec="mute"]');
    if (mute) {
      mute.innerHTML = icon(silent() ? "volume-x" : "volume", 20);
      mute.setAttribute("aria-pressed", String(muted));
    }
  };

  // Mute and full screen buttons in the picture's corner: shown while the mouse
  // moves over the video, hidden again after a moment without moving.
  let toolsTimer = 0;
  const showTools = () => {
    const screen = player.querySelector<HTMLElement>(".rec-screen");
    if (!screen) return;
    screen.classList.add("is-active");
    window.clearTimeout(toolsTimer);
    toolsTimer = window.setTimeout(() => screen.classList.remove("is-active"), 2500);
  };
  player.addEventListener("mousemove", (event) => {
    if ((event.target as HTMLElement).closest(".rec-screen")) showTools();
  });
  player.addEventListener("mouseleave", () => player.querySelector(".rec-screen")?.classList.remove("is-active"));
  const toggleFullscreen = () => {
    if (document.fullscreenElement) return void document.exitFullscreen().catch(() => undefined);
    void player.querySelector(".rec-screen")?.requestFullscreen?.().catch(() => undefined);
  };
  document.addEventListener("fullscreenchange", () => {
    const button = player.querySelector<HTMLElement>('.rec-screen-btn[data-rec="fullscreen"]');
    if (!button) return;
    button.innerHTML = icon(document.fullscreenElement ? "minimize" : "maximize", 20);
    button.setAttribute("aria-label", t(document.fullscreenElement ? "rec.exitFullscreen" : "rec.fullscreen"));
  });

  const connectVideo = (element: HTMLVideoElement) => {
    const context_ = context();
    if (!context_ || !masterGain) return applyLevels();
    try {
      const source = context_.createMediaElementSource(element);
      const gain = context_.createGain();
      source.connect(gain).connect(masterGain);
      videoSound = { source, gain };
    } catch {
      videoSound = null;
    }
    applyLevels();
  };

  const stopSound = () => {
    tracks.forEach(({ element, source, gain }) => {
      element.pause();
      element.removeAttribute("src");
      element.load();
      source.disconnect();
      gain.disconnect();
    });
    tracks = [];
    trackState = "none";
    videoSound?.source.disconnect();
    videoSound?.gain.disconnect();
    videoSound = null;
  };

  /** The sources follow the video: same position, rate and play state. */
  const syncTracks = (force = false) => {
    if (!video || trackState !== "ready") return;
    for (const { element } of tracks) {
      if (element.playbackRate !== video.playbackRate) element.playbackRate = video.playbackRate;
      if (force || Math.abs(element.currentTime - video.currentTime) > 0.15) element.currentTime = video.currentTime;
      if (video.paused || video.seeking) {
        if (!element.paused) element.pause();
      } else if (element.paused) {
        void element.play().catch(() => undefined);
      }
    }
  };

  /** Recordings with game, mic and Discord on their own tracks: each source as
   * its own file (split once, a few seconds for a long game). */
  const loadTracks = async (entry: Recording) => {
    const sources = (entry.meta?.audioTracks ?? []).filter((track) => track !== "mix");
    if ((entry.meta?.audioTracks.length ?? 0) < 2 || !sources.length || !audio || !masterGain) return;
    trackState = "loading";
    renderMixer();
    try {
      const list = await api.recordingSoundTracks(entry.path);
      if (selected !== entry || !audio || !masterGain) return;
      const context_ = audio;
      const master = masterGain;
      const made = list.map(({ label, path }) => {
        const element = new Audio();
        element.crossOrigin = "anonymous";
        element.preload = "auto";
        element.src = `http://larec.localhost/${encodeURIComponent(path)}?v=${entry.modified}`;
        const source = context_.createMediaElementSource(element);
        const gain = context_.createGain();
        gain.gain.value = level(label) / 100;
        source.connect(gain).connect(master);
        return { label, element, source, gain };
      });
      // Switch from the mixed track only once every source can play.
      await Promise.all(
        made.map(
          ({ element }) =>
            new Promise<void>((resolve, reject) => {
              element.addEventListener("canplay", () => resolve(), { once: true });
              element.addEventListener("error", () => reject(new Error("track")), { once: true });
              setTimeout(() => reject(new Error("timeout")), 15000);
            }),
        ),
      ).catch((error) => {
        made.forEach(({ element, source, gain }) => {
          element.removeAttribute("src");
          source.disconnect();
          gain.disconnect();
        });
        throw error;
      });
      if (selected !== entry) {
        made.forEach(({ element, source, gain }) => {
          element.removeAttribute("src");
          source.disconnect();
          gain.disconnect();
        });
        return;
      }
      tracks = made;
      trackState = made.length ? "ready" : "failed";
    } catch {
      if (selected === entry) trackState = "failed";
    }
    applyLevels();
    syncTracks(true);
    renderMixer();
    renderWaves();
  };

  const renderMixer = () => {
    const panel = player.querySelector<HTMLElement>("[data-rec-mixer]");
    if (!panel || !selected) return;
    panel.hidden = !mixerOpen;
    if (!mixerOpen) return;
    const sources = (selected.meta?.audioTracks ?? []).filter((track) => track !== "mix");
    const separate = sources.length > 0 && (selected.meta?.audioTracks.length ?? 0) > 1;
    const row = (name: string, label: string, max: number, disabled = false) => `
      <label class="rec-mix-row${disabled ? " is-disabled" : ""}"><span>${esc(label)}</span>
        <input type="range" min="0" max="${max}" step="1" value="${level(name)}" data-rec-level="${esc(name)}"${disabled ? " disabled" : ""}/>
        <b data-rec-level-value="${esc(name)}">${level(name)}%</b></label>`;
    const note = !separate ? "" : trackState === "loading" ? t("rec.preparingTracks") : trackState === "failed" ? t("rec.tracksFailed") : t("rec.levelsHint");
    panel.innerHTML = `<h4>${esc(t("rec.volume"))}</h4>
      ${row("master", t("rec.master"), MAX_MASTER)}
      ${separate ? sources.map((source) => row(source, t(`rec.audio.${source}` as MessageKey), MAX_LEVEL, trackState !== "ready")).join("") : ""}
      ${note ? `<p class="rec-mix-note">${esc(note)}</p>` : ""}`;
  };

  const duration = () => (video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : selected?.meta?.duration || 0);
  /** The visible part of the timeline, in seconds. */
  const viewLength = () => (duration() || 1) / zoom;
  const clampView = () => {
    viewStart = Math.min(Math.max(0, viewStart), Math.max(0, (duration() || 0) - viewLength()));
  };
  const inView = (time: number) => time >= viewStart && time <= viewStart + viewLength();
  const percent = (time: number) => `${Math.min(100, Math.max(0, ((time - viewStart) / viewLength()) * 100))}%`;
  /** Zoom by `factor` keeping `anchor` (seconds) at the same place on screen. */
  const setZoom = (next: number, anchor = video?.currentTime ?? 0) => {
    const level = Math.min(64, Math.max(1, next));
    const fraction = viewLength() ? (anchor - viewStart) / viewLength() : 0.5;
    zoom = level;
    viewStart = anchor - Math.min(1, Math.max(0, fraction)) * viewLength();
    clampView();
    updateTimeline();
  };

  const updateTimeline = () => {
    if (!video) return;
    const total = duration();
    const track = player.querySelector<HTMLElement>("[data-rec-track]");
    if (!track) return;
    // Zoomed in and playing: the view follows the playhead.
    if (zoom > 1 && !video.paused && !inView(video.currentTime)) {
      viewStart = video.currentTime - viewLength() * 0.1;
    }
    clampView();
    const zoomLabel = player.querySelector<HTMLElement>("[data-rec-zoom]");
    if (zoomLabel) zoomLabel.textContent = zoom > 1 ? `×${zoom}` : "×1";
    track.classList.toggle("is-zoomed", zoom > 1);
    $("[data-rec-now]", player).textContent = clock(video.currentTime);
    $("[data-rec-total]", player).textContent = clock(total);
    $(".rec-progress", track).style.width = percent(video.currentTime);
    $(".rec-head-line", track).style.left = percent(video.currentTime);
    // Icons that would overlap go to the row above (up to three rows).
    const moments = currentMoments();
    const width = track.clientWidth || 1;
    const lanes: number[] = [];
    [...track.querySelectorAll<HTMLElement>(".rec-marker")]
      .map((marker) => ({ marker, time: moments[Number(marker.dataset.recMoment)]?.time ?? 0 }))
      .sort((a, b) => a.time - b.time)
      .forEach(({ marker, time }) => {
        marker.hidden = !inView(time);
        if (marker.hidden) return;
        const x = ((time - viewStart) / viewLength()) * width;
        let lane = lanes.findIndex((last) => x - last >= 17);
        if (lane < 0) lane = lanes.length < 3 ? lanes.length : 0;
        lanes[lane] = x;
        marker.style.left = percent(time);
        marker.style.setProperty("--lane", String(lane));
      });
    track.style.setProperty("--lanes", String(Math.max(1, lanes.length)));
    const area = $(".rec-range", track);
    const handles = track.querySelectorAll<HTMLElement>("[data-rec-handle]");
    area.hidden = !range;
    handles.forEach((handle) => (handle.hidden = !range));
    const text = $("[data-rec-range]", player);
    const save = $<HTMLButtonElement>('[data-rec="save-clip"]', player);
    if (range) {
      area.style.left = percent(range.start);
      area.style.width = `calc(${percent(range.end)} - ${percent(range.start)})`;
      handles[0].style.left = percent(range.start);
      handles[1].style.left = percent(range.end);
      text.textContent = t("rec.clipRange", { start: clock(range.start), end: clock(range.end), length: clock(range.end - range.start) });
    } else {
      text.textContent = t("rec.clipHint");
    }
    const overview = player.querySelector<HTMLElement>("[data-rec-overview]");
    if (overview) {
      overview.hidden = zoom <= 1;
      const whole = total || 1;
      $(".rec-overview-window", overview).style.cssText = `left:${(viewStart / whole) * 100}%;width:${(viewLength() / whole) * 100}%`;
      $(".rec-overview-head", overview).style.left = `${Math.min(100, (video.currentTime / whole) * 100)}%`;
    }
    // The side list shows the last moment before the playhead.
    let current = -1;
    moments.forEach((moment, index) => {
      if (moment.time <= video!.currentTime + 0.5) current = index;
    });
    side.querySelectorAll<HTMLElement>(".rec-side-row").forEach((row) => row.classList.toggle("is-current", Number(row.dataset.recMoment) === current));
    // "Key moments only": each kept part as a band, the current one lit.
    const segments = selected?.meta?.segments ?? [];
    if (segments.length) {
      const at = currentSegment();
      track.querySelectorAll<HTMLElement>("[data-rec-segment]").forEach((band) => {
        const part = segments[Number(band.dataset.recSegment)];
        if (!part) return;
        band.style.left = percent(part.start);
        band.style.width = `calc(${percent(part.end)} - ${percent(part.start)})`;
        band.classList.toggle("is-current", Number(band.dataset.recSegment) === at);
      });
      const label = player.querySelector<HTMLElement>("[data-rec-seg]");
      if (label) label.textContent = `${at + 1} / ${segments.length}`;
    }
    const layer = $(".rec-parts-layer", track);
    layer.innerHTML = parts.map((part) => `<div class="rec-part" style="left:${percent(part.start)};width:calc(${percent(part.end)} - ${percent(part.start)})"></div>`).join("");
    const list = $("[data-rec-parts]", player);
    list.hidden = parts.length === 0;
    const partsLength = parts.reduce((sum, part) => sum + part.end - part.start, 0);
    list.innerHTML = parts.length
      ? `<span class="rec-parts-total">${esc(t("rec.parts", { count: parts.length, length: clock(partsLength) }))}</span>` +
        parts
          .map((part, index) => `<span class="rec-part-chip"><button class="text-button" data-rec-part-seek="${index}">${clock(part.start)} – ${clock(part.end)}</button><button class="rec-part-remove" data-rec-part-remove="${index}" aria-label="${esc(t("rec.removePart"))}" data-tooltip="${esc(t("rec.removePart"))}">${icon("x", 10)}</button></span>`)
          .join("")
      : "";
    $<HTMLButtonElement>('[data-rec="add-part"]', player).disabled = !range || range.end - range.start < 1;
    $<HTMLButtonElement>('[data-rec="clear-clip"]', player).hidden = !range && parts.length === 0;
    save.disabled = saving || clipParts().length === 0;
    save.classList.toggle("is-busy", saving);
    drawWaves();
  };

  // ------------------------------------------------------------ sound waves

  const WAVE_COLORS: Record<string, string> = { game: "#c8aa6e", mic: "#0ac8b9", discord: "#7983f5", pc: "#c8aa6e", "": "#c8aa6e" };
  const waveLabel = (label: string) => (label ? t(`rec.audio.${label}` as MessageKey) : t("rec.sound"));

  /** Each sound strip's height (dragged by the player), kept between visits. */
  let waveHeights: Record<string, number> = (() => {
    try {
      return JSON.parse(localStorage.getItem("recWaveHeights") ?? "{}") ?? {};
    } catch {
      return {};
    }
  })();
  const waveHeight = (label: string) => Math.min(160, Math.max(14, Number(waveHeights[label || "mix"]) || 26));

  const renderWaves = () => {
    const box = player.querySelector<HTMLElement>("[data-rec-waves]");
    if (!box) return;
    box.hidden = !wavesShown || wavesState === "none";
    if (box.hidden) return;
    if (wavesState !== "ready" || !waves) {
      box.innerHTML = `<p class="rec-waves-note">${esc(wavesState === "loading" ? t("rec.wavesLoading") : errorText(wavesError))}</p>`;
      return;
    }
    box.innerHTML = waves.labels
      .map((label, index) => {
        const own = trackState === "ready" && tracks.some((track) => track.label === label);
        const off = own && sourceMuted.has(label);
        const mute = own
          ? `<button class="rec-wave-mute" data-rec-wave-mute="${esc(label)}" aria-pressed="${off}" data-tooltip="${esc(t(off ? "rec.unmuteSource" : "rec.muteSource"))}" aria-label="${esc(t(off ? "rec.unmuteSource" : "rec.muteSource"))}">${icon(off ? "volume-x" : "volume", 12)}</button>`
          : "";
        return `<div class="rec-wave-row${own ? " has-mute" : ""}${off ? " is-muted" : ""}" data-rec-wave="${index}" style="height:${waveHeight(label)}px"><canvas></canvas>${mute}<span>${esc(waveLabel(label))}</span><div class="rec-wave-resize" data-rec-wave-resize="${index}" data-tooltip="${esc(t("rec.waveResize"))}"></div></div>`;
      })
      .join("");
    drawWaves();
  };

  /** Each sound as a bar per pixel for the visible part of the timeline. */
  const drawWaves = () => {
    if (!waves || !wavesShown || !video) return;
    const start = viewStart;
    const length = viewLength();
    const now = video.currentTime;
    player.querySelectorAll<HTMLElement>("[data-rec-wave]").forEach((row) => {
      const index = Number(row.dataset.recWave);
      const levels = waves!.levels[index] ?? [];
      const canvas = row.querySelector("canvas")!;
      const ratio = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(row.clientWidth * ratio));
      const height = Math.max(1, Math.round(row.clientHeight * ratio));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const context = canvas.getContext("2d");
      if (!context) return;
      context.clearRect(0, 0, width, height);
      const color = WAVE_COLORS[waves!.labels[index]] ?? "#c8aa6e";
      const perPixel = (length * waves!.rate) / width;
      const middle = height / 2;
      for (let x = 0; x < width; x++) {
        const from = Math.floor((start + (x / width) * length) * waves!.rate);
        const to = Math.max(from + 1, Math.floor(from + perPixel));
        let peak = 0;
        for (let bucket = from; bucket < to && bucket < levels.length; bucket++) peak = Math.max(peak, levels[bucket]);
        if (!peak) continue;
        const bar = Math.max(1, (peak / 255) * (height - 2));
        const time = start + (x / width) * length;
        context.fillStyle = color;
        context.globalAlpha = time <= now ? 0.95 : 0.5;
        context.fillRect(x, middle - bar / 2, 1, bar);
      }
      context.globalAlpha = 1;
      const head = ((now - start) / length) * width;
      if (head >= 0 && head <= width) {
        context.fillStyle = "#f0e6d2";
        context.fillRect(Math.round(head), 0, Math.max(1, Math.round(ratio)), height);
      }
    });
  };

  const loadWaves = async (entry: Recording) => {
    if (isRecording(entry) || !entry.meta?.audio) return;
    wavesState = "loading";
    renderWaves();
    try {
      const result = await api.recordingWaves(entry.path);
      if (selected !== entry) return;
      waves = result;
      wavesState = "ready";
    } catch (error) {
      if (selected !== entry) return;
      wavesState = "error";
      wavesError = error instanceof ApiError ? error.code : "unknown";
    }
    renderWaves();
  };

  /** Put the clip's file on the clipboard: Ctrl+V in a Discord chat attaches it. */
  const copyClip = async (entry: Recording) => {
    try {
      const size = await api.copyClipFile(entry.path);
      if (size > DISCORD_LIMIT) toast("info", t("rec.copyClipBig", { size: bytes(size) }), t(isDiscord(entry) ? "rec.copyClipBigNitro" : "rec.copyClipBigHint"), 9000);
      else toast("success", t("rec.copyClipDone"), t("rec.copyClipPaste"), 6000);
    } catch (error) {
      toast("error", t("rec.copyClip"), describe(error));
    }
  };

  /** Post a clip to Discord channels (the webhooks set in Settings), with a message. */
  const postToDiscord = async (entry: Recording, pick = "") => {
    const hooks = await api.discordWebhooks().catch(() => []);
    if (!hooks.length) {
      // No channel yet: connect one right here (Discord's page in the browser), or copy the clip instead.
      let added = "";
      await modal({
        title: t("rec.discordPost"),
        className: "discord-empty",
        body: `<p class="hint">${esc(t("rec.discordNoHooks"))}</p>
          <div data-discord-connect-box></div>
          <div class="discord-or"><span>${esc(t("rec.copyClipInstead"))}</span><button type="button" class="btn btn-ghost" data-discord-copy>${icon("copy", 13)}<span>${esc(t("rec.copyClip"))}</span></button></div>`,
        actions: [{ label: t("common.close"), value: "close" }],
        onOpen: (root) => {
          wireDiscordConnect(root, $("[data-discord-connect-box]", root), (_hooks, id) => {
            added = id;
            root.querySelector<HTMLButtonElement>(".modal-close")?.click();
          });
          root.querySelector("[data-discord-copy]")?.addEventListener("click", () => void copyClip(entry));
        },
      });
      if (added) void postToDiscord(entry, added);
      return;
    }
    let remembered: string[] = [];
    try {
      remembered = JSON.parse(localStorage.getItem("recDiscordHooks") ?? "[]");
    } catch {
      remembered = [];
    }
    const big = entry.size > DISCORD_LIMIT;
    let ids: string[] = [];
    let message = "";
    const answer = await modal({
      title: t("rec.discordPost"),
      body: `<label class="field"><span>${esc(t("rec.discordMessage"))}</span>
          <textarea name="discordMessage" maxlength="2000" rows="3" spellcheck="true"></textarea></label>
        <div class="rec-discord-hooks"><span>${esc(t("rec.discordChannels"))}</span>
          ${hooks.map((hook) => `<label class="gi-check"><input type="checkbox" name="discordHook" value="${esc(hook.id)}"${remembered.includes(hook.id) || hooks.length === 1 || hook.id === pick ? " checked" : ""}/><span>${esc(hook.name)}</span></label>`).join("")}
        </div>
        ${big ? `<p class="hint rec-discord-warn">${esc(t("rec.discordTooBig", { size: bytes(entry.size) }))}</p>` : ""}
        <p class="hint rec-discord-error" hidden>${esc(t("rec.discordPickOne"))}</p>`,
      actions: [{ label: t("common.cancel"), value: "cancel" }, { label: t("rec.discordSend"), value: "post", kind: "primary" }],
      onOpen: (root) => root.querySelector<HTMLTextAreaElement>('[name="discordMessage"]')?.focus(),
      onSubmit: (value, root) => {
        if (value !== "post") return true;
        ids = [...root.querySelectorAll<HTMLInputElement>('[name="discordHook"]:checked')].map((input) => input.value);
        message = root.querySelector<HTMLTextAreaElement>('[name="discordMessage"]')?.value ?? "";
        const error = root.querySelector<HTMLElement>(".rec-discord-error");
        if (error) error.hidden = ids.length > 0;
        return ids.length > 0;
      },
    });
    if (answer !== "post" || !ids.length) return;
    try {
      localStorage.setItem("recDiscordHooks", JSON.stringify(ids));
    } catch {
      // Not kept: fine.
    }
    toast("info", t("rec.discordPosting"));
    try {
      const results = await api.postToDiscord(entry.path, ids, message);
      const done = results.filter((result) => !result.error).map((result) => result.name);
      if (done.length) toast("success", t("rec.discordPosted", { names: done.join(", ") }));
      for (const result of results.filter((item) => item.error)) toast("error", result.name, errorText(result.error ?? "discord_failed"), 8000);
      // The history lives in the clip's .json: show it at once.
      await reload();
      if (selected?.path === entry.path) renderViewerHead(selected);
      if (!done.length) return;
      const choice = await modal({
        title: t("rec.postedDeleteTitle"),
        body: `<p class="hint">${esc(t("rec.postedDeleteText", { names: done.join(", ") }))}</p>`,
        actions: [{ label: t("rec.keep"), value: "keep", kind: "primary" }, { label: t("menu.delete"), value: "delete", kind: "danger" }],
      });
      if (choice !== "delete") return;
      if (selected?.path === entry.path) closeViewer();
      try {
        await api.deleteRecording(entry.path);
        toast("success", t("rec.deleted"));
      } catch (error) {
        toast("error", t("rec.deleteFailed"), describe(error));
      }
      await reload();
    } catch (error) {
      toast("error", t("rec.discordPost"), describe(error), 8000);
    }
  };

  const renameCurrent = async () => {
    const entry = selected;
    if (!entry) return;
    let name = "";
    const answer = await modal({
      title: t("rec.renameTitle"),
      body: `<label class="field"><span>${esc(t("rec.renameLabel"))}</span>
        <input name="recName" maxlength="120" autocomplete="off" spellcheck="false" value="${esc(title(entry))}"/></label>`,
      actions: [{ label: t("common.cancel"), value: "cancel" }, { label: t("rec.rename"), value: "save", kind: "primary" }],
      onOpen: (root) => $<HTMLInputElement>('[name="recName"]', root).select(),
      onSubmit: (value, root) => {
        name = $<HTMLInputElement>('[name="recName"]', root).value.trim();
        return value !== "save" || name.length > 0;
      },
    });
    if (answer !== "save" || !name || selected !== entry) return;
    const time = video?.currentTime ?? 0;
    try {
      const path = await api.renameRecording(entry.path, name);
      view = await api.recordings();
      selected = view.entries.find((item) => item.path === path) ?? null;
      renderList();
      renderPlayer();
      video?.addEventListener("loadedmetadata", () => seek(time), { once: true });
      toast("success", t("rec.renamed"), name);
    } catch (error) {
      toast("error", t("rec.renameFailed"), describe(error));
    }
  };

  /** Merge a part into the list (time order, overlaps joined). */
  const merge = (list: { start: number; end: number }[], part: { start: number; end: number }) => {
    const sorted = [...list, part].sort((a, b) => a.start - b.start);
    const joined: { start: number; end: number }[] = [];
    for (const item of sorted) {
      const last = joined.at(-1);
      if (last && item.start <= last.end) last.end = Math.max(last.end, item.end);
      else joined.push({ ...item });
    }
    return joined;
  };
  /** What Save clip saves: the added parts plus the current selection. */
  const clipParts = () => {
    const current = range && range.end - range.start >= 1 ? range : null;
    return current ? merge(parts, current) : parts;
  };

  const updatePlayState = () => {
    const button = player.querySelector<HTMLElement>(".rec-play");
    button?.classList.toggle("is-playing", Boolean(video && !video.paused));
  };

  const speedLabel = () => `${speed}×`;
  /** A short label in the middle of the picture (speed, jumps). */
  let flashTimer = 0;
  const flash = (text: string) => {
    const box = player.querySelector<HTMLElement>(".rec-flash");
    if (!box) return;
    box.textContent = text;
    box.classList.add("is-shown");
    window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => box.classList.remove("is-shown"), 700);
  };
  const setSpeed = (next: number) => {
    speed = next;
    if (video) {
      video.defaultPlaybackRate = speed;
      video.playbackRate = speed;
    }
    syncTracks();
    const button = player.querySelector<HTMLElement>('[data-rec="speed"]');
    if (button) button.textContent = speedLabel();
    flash(speedLabel());
  };
  const stepSpeed = (direction: number) => {
    const index = SPEEDS.indexOf(speed);
    const next = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, (index < 0 ? SPEEDS.indexOf(1) : index) + direction))];
    setSpeed(next);
  };
  /** One frame back or forward (pauses first). */
  const stepFrame = (direction: number) => {
    if (!video) return;
    video.pause();
    const fps = selected?.meta?.fps || 30;
    seek(video.currentTime + direction / fps);
  };
  /** The previous or next key moment of the current filter. */
  const jumpMoment = (direction: number) => {
    if (!video) return;
    const now = video.currentTime;
    const times = currentMoments().map((moment) => Math.max(0, moment.time - (moment.kind === "note" ? 2 : LEAD))).sort((a, b) => a - b);
    const target = direction > 0 ? times.find((time) => time > now + 0.5) : [...times].reverse().find((time) => time < now - 1.5);
    if (target === undefined) return;
    seek(target);
    if (video.paused) void video.play().catch(() => undefined);
  };
  const keysHtml = () => {
    const rows: [string, MessageKey][] = [
      ["Space", "rec.key.play"], ["← →", "rec.key.seek"], ["J  L", "rec.key.jump"], [",  .", "rec.key.frame"],
      ["Shift ← →", "rec.key.moment"], ["↑ ↓", "rec.key.volume"], ["−  +", "rec.key.speed"], ["0", "rec.key.speedReset"],
      ["M", "rec.key.mute"], ["F", "rec.key.fullscreen"], ["N", "rec.key.note"], ["Tab", "rec.key.hud"], ["?", "rec.key.help"],
    ];
    return `<h4>${esc(t("rec.shortcuts"))}</h4>${rows.map(([keys, label]) => `<div><kbd>${esc(keys)}</kbd><span>${esc(t(label))}</span></div>`).join("")}`;
  };
  const toggleKeys = () => {
    keysShown = !keysShown;
    const panel = player.querySelector<HTMLElement>(".rec-keys");
    if (panel) panel.hidden = !keysShown;
    player.querySelector('[data-rec="keys"]')?.setAttribute("aria-pressed", String(keysShown));
  };

  const togglePlay = () => {
    if (!video) return;
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  };

  const seek = (time: number) => {
    if (!video) return;
    video.currentTime = Math.min(Math.max(0, time), duration());
    if (zoom > 1 && !inView(video.currentTime)) viewStart = video.currentTime - viewLength() / 2;
    updateTimeline();
  };

  /** The kept part ("Key moments only") under the playhead. */
  const currentSegment = () => {
    const segments = selected?.meta?.segments ?? [];
    const now = video?.currentTime ?? 0;
    let index = 0;
    segments.forEach((part, at) => {
      if (part.start <= now + 0.05) index = at;
    });
    return index;
  };
  const stepSegment = (step: number) => {
    const segments = selected?.meta?.segments ?? [];
    if (!segments.length || !video) return;
    const now = video.currentTime;
    const at = currentSegment();
    // Back from inside a part (after 1.5 s) goes to its start first.
    const target = step < 0 && now - segments[at].start > 1.5 ? at : Math.min(segments.length - 1, Math.max(0, at + step));
    seek(segments[target].start + 0.01);
    flash(`${target + 1} / ${segments.length}`);
    if (video.paused) void video.play().catch(() => undefined);
  };

  const render = () => {
    renderHead();
    renderNav();
    renderList();
  };

  const reload = async (keepSelection = true) => {
    try {
      [view, status, hookNames] = await Promise.all([
        api.recordings(),
        api.recorderStatus(),
        api.discordWebhooks().then((hooks) => new Map(hooks.map((hook) => [hook.id, hook.name]))).catch(() => hookNames),
      ]);
    } catch (error) {
      toast("error", t("rec.loadFailed"), describe(error), 6000);
    }
    docs = null;
    void loadIndex();
    const previous = selected?.path;
    const previousVersion = selected ? `${selected.size}:${selected.modified}` : "";
    const before = selected;
    selected = keepSelection ? (view.entries.find((entry) => entry.path === previous) ?? null) : null;
    // Renamed on disk (the result is added a few minutes after a game): the same
    // recording under its new name, so the player keeps going.
    if (keepSelection && !selected && before?.meta?.startedAt) {
      selected = view.entries.find((entry) => entry.kind === before.kind && entry.account === before.account && entry.meta?.startedAt === before.meta?.startedAt) ?? null;
    }
    // The same recording rewritten on disk (e.g. made seekable): load the new file.
    const changed = selected !== null && (`${selected.size}:${selected.modified}` !== previousVersion || selected.path !== previous);
    if (account && !view.entries.some((entry) => entry.account === account)) account = "";
    renderHead();
    renderNav();
    renderList();
    if (previous && !selected) {
      // The open recording is gone (deleted, or replaced by the disk limit).
      closeViewer();
    } else if (changed && video) {
      const time = video.currentTime;
      renderPlayer();
      video?.addEventListener("loadedmetadata", () => seek(time), { once: true });
    }
  };

  /** The enemies of every recording, for the search (after the list is up). */
  const loadIndex = async () => {
    const list = await api.recordingsIndex().catch(() => null);
    if (!list) return;
    found = new Map(list.map((item) => [item.path, item]));
    docs = null;
    if (query.trim()) redrawSearch();
  };

  const redrawSearch = () => {
    const field = list.querySelector<HTMLInputElement>("[data-rec-search]");
    const focused = field !== null && document.activeElement === field;
    const caret = field?.selectionStart ?? query.length;
    renderList();
    if (!focused) return;
    const again = list.querySelector<HTMLInputElement>("[data-rec-search]");
    again?.focus();
    again?.setSelectionRange(caret, caret);
  };

  /** Open a recording and play one of the moments a search found. */
  const openAt = (path: string, time: number, lead: number) => {
    select(path);
    const opened = video;
    if (!opened) return;
    const play = () => {
      seek(time - lead);
      void opened.play().catch(() => undefined);
    };
    if (opened.readyState >= 1) play();
    else opened.addEventListener("loadedmetadata", play, { once: true });
  };

  /** Open a recording in the full-window viewer. */
  const select = (path: string) => {
    selected = view.entries.find((entry) => entry.path === path) ?? null;
    range = null;
    parts = [];
    renderList();
    renderPlayer();
    viewer.querySelector<HTMLElement>("[data-rec='back']")?.focus();
  };

  /** A clip of the game's kills, multikills, aces and objectives (Fast, no re-encode). */
  let makingHighlights = false;
  const makeHighlights = async (entry: Recording) => {
    if (makingHighlights) return;
    makingHighlights = true;
    const button = viewerHead.querySelector<HTMLButtonElement>('[data-rec="highlights"]');
    if (button) button.disabled = true;
    try {
      const clip = await api.saveHighlights(entry.path);
      toast("success", t("rec.highlightsSaved"), clip.name);
    } catch (error) {
      toast("error", t("rec.clipFailed"), describe(error), 6000);
    }
    makingHighlights = false;
    if (button?.isConnected) button.disabled = false;
    await reload();
  };

  /** Keep only the bookmarks of a game: clips of them (quality and sounds
   *  chosen here), then, when asked, the full game is deleted. */
  let keeping = false;
  const keepBookmarks = async (entry: Recording) => {
    if (keeping) return;
    const marks = bookmarksOf(entry);
    if (!marks.length) return;
    const meta = entry.meta;
    const sources = (meta?.audioTracks ?? []).filter((track) => track !== "mix");
    const choices = sources.length ? sources : meta?.audio ? ["all"] : [];
    const soundLabel = (sound: string) => (sound === "all" ? t("rec.sound") : `${t(`rec.audio.${sound}` as MessageKey)} ${level(sound)}%`);
    const [before, after] = bookmarkSpan(marks[0]);
    let settings = { before, after, joined: false, quality: "fast" as ClipMode, sounds: undefined as string[] | undefined, remove: true };
    const answer = await modal({
      title: t("rec.keepBookmarksTitle", { count: marks.length }),
      body: `<p class="hint">${esc(t("rec.keepBookmarksIntro"))}</p>
        <div class="rec-keep-times">
          <label class="field inline"><span>${esc(t("settings.recBookmarkBefore"))}</span><span class="interval-input"><input name="keepBefore" type="number" min="1" max="600" step="5" value="${before}"/><span>s</span></span></label>
          <label class="field inline"><span>${esc(t("settings.recBookmarkAfter"))}</span><span class="interval-input"><input name="keepAfter" type="number" min="0" max="300" step="5" value="${after}"/><span>s</span></span></label>
        </div>
        <label class="field"><span>${esc(t("rec.keepOutput"))}</span><div class="select-wrap"><select name="keepJoined">
          <option value="each">${esc(t("rec.keepEach"))}</option><option value="one">${esc(t("rec.keepOne"))}</option></select></div></label>
        <label class="field"><span>${esc(t("rec.keepQuality"))}</span><div class="select-wrap"><select name="keepQuality">
          <option value="fast">${esc(t("rec.keepFast"))}</option><option value="exact">${esc(t("rec.keepExact"))}</option><option value="discord">${esc(t("rec.keepDiscord"))}</option></select></div></label>
        ${choices.length ? `<div class="rec-sounds"><span>${esc(t("rec.sound"))}${sources.length ? ` <em>${esc(t("rec.clipLevels"))}</em>` : ""}</span>${choices
          .map((sound) => `<label class="rec-sound"><input type="checkbox" name="keepSound" value="${esc(sound)}"${sound === "all" || level(sound) > 0 ? " checked" : ""}/><span>${esc(soundLabel(sound))}</span></label>`)
          .join("")}</div>` : ""}
        <label class="toggle-row"><span class="toggle-text"><strong>${esc(t("rec.keepDelete"))}</strong><span>${esc(t("rec.keepDeleteHint"))}</span></span>
          <input type="checkbox" name="keepDelete" checked/><span class="switch"></span></label>`,
      actions: [{ label: t("common.cancel"), value: "cancel" }, { label: t("rec.keepSave"), value: "save", kind: "primary" }],
      onSubmit: (_value, root) => {
        const number = (name: string, fallback: number, low: number, high: number) => Math.min(high, Math.max(low, Math.round(Number($<HTMLInputElement>(`[name="${name}"]`, root).value) || fallback)));
        const checked = [...root.querySelectorAll<HTMLInputElement>('[name="keepSound"]:checked')].map((input) => input.value);
        settings = {
          before: number("keepBefore", before, 1, 600),
          after: number("keepAfter", after, 0, 300),
          joined: $<HTMLSelectElement>('[name="keepJoined"]', root).value === "one",
          quality: $<HTMLSelectElement>('[name="keepQuality"]', root).value as ClipMode,
          sounds: checked.length === choices.length ? undefined : checked.filter((sound) => sound !== "all"),
          remove: $<HTMLInputElement>('[name="keepDelete"]', root).checked,
        };
        return true;
      },
    });
    if (answer !== "save") return;
    const total = meta?.duration ?? Infinity;
    // Ranges around each press; overlapping ones become one clip.
    const ranges: [number, number][] = [];
    for (const mark of [...marks].sort((a, b) => a.time - b.time)) {
      const start = Math.max(0, mark.time - settings.before);
      const end = Math.min(total, mark.time + settings.after);
      const last = ranges[ranges.length - 1];
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else if (end > start + 0.5) ranges.push([start, end]);
    }
    if (!ranges.length) return;
    const gains = sources.length ? Object.fromEntries(sources.map((sound) => [sound, level(sound) / 100])) : undefined;
    const base = title(entry).replace(/ · /g, " ");
    const jobs: { parts: [number, number][]; name: string }[] = settings.joined
      ? [{ parts: ranges, name: t("rec.bookmarksClipName", { title: base }) }]
      : ranges.map((part, index) => ({ parts: [part], name: t("rec.bookmarkClipName", { title: base, number: index + 1 }) }));
    keeping = true;
    let saved = 0;
    try {
      for (const job of jobs) {
        toast("info", t("rec.keepSaving", { done: saved + 1, total: jobs.length }));
        await api.saveClip(entry.path, job.parts, settings.quality, job.name, settings.sounds, gains);
        saved++;
      }
    } catch (error) {
      toast("error", t("rec.clipFailed"), describe(error), 6000);
    }
    keeping = false;
    // The full game goes only when every clip was saved.
    if (saved === jobs.length && settings.remove) {
      if (selected?.path === entry.path) closeViewer();
      try {
        await api.deleteRecording(entry.path);
        toast("success", t("rec.keepDone", { count: saved }));
      } catch (error) {
        toast("error", t("rec.deleteFailed"), describe(error));
      }
    } else if (saved === jobs.length) {
      toast("success", t("rec.keepSaved", { count: saved }));
    }
    await reload();
  };

  // Timeline hover: a small picture of that moment, from a second hidden video.
  let previewVideo: HTMLVideoElement | null = null;
  let previewBusy = false;
  let previewWant: number | null = null;
  const previewBox = () => player.querySelector<HTMLElement>(".rec-preview");
  const drawPreview = () => {
    const canvas = previewBox()?.querySelector("canvas");
    if (canvas && previewVideo) {
      try {
        canvas.getContext("2d")?.drawImage(previewVideo, 0, 0, canvas.width, canvas.height);
      } catch {
        // Not decodable yet: the box keeps the last picture.
      }
    }
  };
  const nextPreview = () => {
    if (previewWant === null || !previewVideo) {
      previewBusy = false;
      return;
    }
    previewBusy = true;
    const time = previewWant;
    previewWant = null;
    previewVideo.currentTime = time;
  };
  const showPreview = (track: HTMLElement, clientX: number) => {
    const box = previewBox();
    if (!box || !video || !duration()) return;
    const rect = track.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const time = viewStart + fraction * viewLength();
    const timeline = box.parentElement!.getBoundingClientRect();
    const half = box.offsetWidth / 2 || 100;
    box.style.left = `${Math.min(timeline.width - half, Math.max(half, clientX - timeline.left))}px`;
    box.querySelector('[data-rec-hover="time"]')!.textContent = clock(time);
    // The game's own clock at that moment, when the recording knows where the game starts.
    const meta = selected?.meta;
    const game = gameClock(meta, time);
    const end = meta?.moments.find((entry) => entry.kind === "gameEnd")?.time;
    const row = box.querySelector<HTMLElement>('[data-rec-hover="game-row"]')!;
    row.hidden = game == null;
    if (game != null) {
      box.querySelector('[data-rec-hover="game"]')!.textContent = game < 0 ? t("rec.hoverBefore") : end != null && time > end + 1 ? t("rec.hoverAfter") : clock(game);
    }
    box.hidden = false;
    if (!previewVideo || previewVideo.dataset.src !== video.currentSrc) {
      previewVideo?.removeAttribute("src");
      previewVideo = document.createElement("video");
      previewVideo.muted = true;
      previewVideo.preload = "metadata";
      previewVideo.crossOrigin = "anonymous";
      previewVideo.dataset.src = video.currentSrc;
      previewVideo.src = video.currentSrc;
      previewVideo.addEventListener("seeked", () => {
        drawPreview();
        nextPreview();
      });
      previewVideo.addEventListener("loadedmetadata", () => nextPreview());
      previewBusy = true;
    }
    previewWant = time;
    if (!previewBusy) nextPreview();
  };
  const hidePreview = () => {
    const box = previewBox();
    if (box) box.hidden = true;
  };
  player.addEventListener("mousemove", (event) => {
    const track = (event.target as HTMLElement).closest<HTMLElement>("[data-rec-track]");
    if (track && !(event.target as HTMLElement).closest(".rec-marker")) showPreview(track, event.clientX);
    else hidePreview();
  });
  player.addEventListener("mouseleave", hidePreview);

  /** The whole clip again, re-encoded under Discord's 9.5 MB, saved next to it. */
  let makingDiscord = false;
  const makeDiscordVersion = async (entry: Recording) => {
    if (makingDiscord) return;
    const length = entry.meta?.duration || duration();
    if (!length) return;
    makingDiscord = true;
    const button = viewerHead.querySelector<HTMLButtonElement>('[data-rec="discord-version"]');
    if (button) button.disabled = true;
    toast("info", t("rec.discordMaking"));
    try {
      const clip = await api.saveClip(entry.path, [[0, length + 1]], "discord", `${entry.name} (Discord)`);
      toast("success", t("rec.clipSaved"), clip.name);
    } catch (error) {
      toast("error", t("rec.clipFailed"), describe(error), 6000);
    }
    makingDiscord = false;
    if (button?.isConnected) button.disabled = false;
    await reload();
  };

  /** Convert the ticked recordings to AV1 (those not AV1 yet), then show the progress. */
  const convertPicked = async () => {
    const chosen = view.entries.filter((entry) => picked.has(entry.path));
    const paths = chosen.filter((entry) => !isAv1(entry)).map((entry) => entry.path);
    if (!paths.length) return toast("info", t("rec.convertTitle"), t("rec.convertPickedNone"));
    try {
      convert = await api.startConvert(paths);
    } catch (error) {
      return toast("error", t("rec.convertTitle"), describe(error));
    }
    picked.clear();
    selecting = false;
    renderHead();
    renderList();
    void openConvert();
  };

  /** Delete every ticked recording after one confirmation. */
  const toggleLock = async (entry: Recording) => {
    const locked = !entry.meta?.locked;
    try {
      await api.setRecordingLocked(entry.path, locked);
      if (entry.meta) entry.meta.locked = locked;
      toast("success", t(locked ? "rec.lockedNow" : "rec.unlockedNow"));
      await reload();
    } catch (error) {
      toast("error", t("rec.lockFailed"), describe(error));
    }
  };

  const removeMany = async () => {
    const locked = [...picked].filter((path) => view.entries.find((entry) => entry.path === path)?.meta?.locked);
    const paths = [...picked].filter((path) => !locked.includes(path));
    if (!paths.length) {
      if (locked.length) toast("info", t("rec.locked"), t("rec.lockedSkipped", { count: locked.length }));
      return;
    }
    const answer = await modal({
      title: t("rec.deleteManyTitle", { count: paths.length }),
      body: `<p class="hint">${esc(t("rec.deleteManyText", { count: paths.length }))}</p>`,
      actions: [{ label: t("common.cancel"), value: "cancel" }, { label: t("menu.delete"), value: "delete", kind: "danger" }],
    });
    if (answer !== "delete") return;
    if (selected && picked.has(selected.path)) closeViewer();
    let failed = 0;
    for (const path of paths) {
      try {
        await api.deleteRecording(path);
      } catch {
        failed += 1;
      }
    }
    picked.clear();
    selecting = false;
    if (failed) toast("error", t("rec.deleteFailed"), t("rec.deleteManyFailed", { count: failed }));
    else toast("success", t("rec.deletedMany", { count: paths.length }));
    if (locked.length) toast("info", t("rec.locked"), t("rec.lockedSkipped", { count: locked.length }));
    await reload();
  };

  const remove = async (path: string) => {
    const entry = view.entries.find((item) => item.path === path);
    if (!entry) return;
    if (entry.meta?.locked) return void toast("info", t("rec.locked"), t("rec.lockedHint"));
    const answer = await modal({
      title: t("rec.deleteTitle"),
      body: `<p class="hint">${esc(t("rec.deleteText", { name: entry.name }))}</p>${view.replays[path] ? `<p class="hint">${esc(t("rec.deleteReplay"))}</p>` : ""}`,
      actions: [{ label: t("common.cancel"), value: "cancel" }, { label: t("menu.delete"), value: "delete", kind: "danger" }],
    });
    if (answer !== "delete") return;
    if (selected?.path === path) closeViewer();
    try {
      await api.deleteRecording(path);
      toast("success", t("rec.deleted"));
    } catch (error) {
      toast("error", t("rec.deleteFailed"), describe(error));
    }
    await reload();
  };

  /** `whole`: no range set; the whole recording, opened on the 9:16 version. */
  const saveClip = async (whole = false) => {
    if (!selected || saving) return;
    const source = selected;
    let chosen = clipParts();
    if (!chosen.length && whole) {
      const length = source.meta?.duration || duration();
      if (!length) return;
      chosen = [{ start: 0, end: length + 1 }];
    }
    if (!chosen.length) return;
    const wholeClip = whole && !clipParts().length;
    const suggested = wholeClip ? title(source).replace(/ · /g, " ") : `${title(source).replace(/ · /g, " ")} ${clock(chosen[0].start).replace(/:/g, "-")}`;
    let name = "";
    // Sources recorded on their own tracks can be left out of the clip.
    const meta = source.meta;
    const sources = (meta?.audioTracks ?? []).filter((track) => track !== "mix");
    const choices = sources.length ? sources : meta?.audio ? ["all"] : [];
    let sounds: string[] | undefined;
    const soundLabel = (sound: string) => (sound === "all" ? t("rec.sound") : `${t(`rec.audio.${sound}` as MessageKey)} ${level(sound)}%`);
    // The player's volume per source goes into the clip.
    const gains = sources.length ? Object.fromEntries(sources.map((sound) => [sound, level(sound) / 100])) : undefined;
    let versions: () => CropChoice[] = () => [{ suffix: "" }];
    const answer = await modal({
      title: t("rec.saveClip"),
      wide: true,
      className: "rec-clip-modal",
      body: `${cropMarkup()}<label class="field"><span>${esc(t("rec.clipName"))}</span>
        <input name="clipName" maxlength="120" autocomplete="off" spellcheck="false" value="${esc(suggested)}"/></label>
        ${choices.length ? `<div class="rec-sounds"><span>${esc(t("rec.sound"))}${sources.length ? ` <em>${esc(t("rec.clipLevels"))}</em>` : ""}</span>${choices
          .map((sound) => `<label class="rec-sound"><input type="checkbox" name="clipSound" value="${esc(sound)}"${sound === "all" || level(sound) > 0 ? " checked" : ""}/><span>${esc(soundLabel(sound))}</span></label>`)
          .join("")}</div>` : ""}
        <p class="hint">${esc(t(MODE_HINTS[mode]))}</p>`,
      actions: [{ label: t("common.cancel"), value: "cancel" }, { label: t("rec.saveClip"), value: "save", kind: "primary" }],
      onOpen: (root) => {
        versions = wireCrop(root, video, wholeClip ? "9-16" : "original");
        $<HTMLInputElement>('[name="clipName"]', root).select();
      },
      onSubmit: (_value, root) => {
        name = $<HTMLInputElement>('[name="clipName"]', root).value.trim();
        const checked = [...root.querySelectorAll<HTMLInputElement>('[name="clipSound"]:checked')].map((input) => input.value);
        // Everything kept: undefined (the recording's mix as it is).
        sounds = checked.length === choices.length ? undefined : checked.filter((sound) => sound !== "all");
        return true;
      },
    });
    if (answer !== "save" || selected !== source) return;
    saving = true;
    updateTimeline();
    toast("info", t("rec.saving"));
    // One file per chosen version (whole picture, 9:16…), one after the other.
    const made: string[] = [];
    for (const version of versions()) {
      try {
        const base = name || suggested;
        const clip = await api.saveClip(source.path, chosen.map((part) => [part.start, part.end] as [number, number]), mode, `${base}${version.suffix}`, sounds, gains, version.crop);
        made.push(clip.name);
      } catch (error) {
        toast("error", t("rec.clipFailed"), describe(error), 6000);
      }
    }
    if (made.length) {
      parts = [];
      range = null;
      toast("success", made.length > 1 ? t("rec.clipsSaved", { count: made.length }) : t("rec.clipSaved"), made.join("\n"));
    }
    saving = false;
    await reload();
    updateTimeline();
  };

  /** Starts the linked replay in League right away; every outcome is shown. */
  const watchReplay = async (name: string, target: HTMLElement) => {
    const button = target.closest<HTMLButtonElement>("button");
    if (button?.disabled) return;
    if (button) button.disabled = true;
    video?.pause();
    toast("info", t("rp.starting"), t("rp.startingHint"));
    try {
      await api.replayWatch(name);
    } catch (error) {
      const text = describe(error);
      toast("error", t("rp.watchFailed"), text);
    } finally {
      if (button) button.disabled = false;
    }
  };

  // ------------------------------------------------------------ events

  const close = () => {
    open = false;
    video?.pause();
    stopSound();
    void audio?.close().catch(() => undefined);
    audio = null;
    masterGain = null;
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", hideTab);
    resized.disconnect();
    unlisten.forEach((stop) => void stop.then((fn) => fn()));
    void leave(overlay, "overlay-out");
    previousFocus?.focus?.();
  };

  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) close();
  });

  overlay.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLElement>("[data-rec]")?.dataset.rec;
    const row = target.closest<HTMLElement>("[data-rec-path]");
    const showMenu = overlay.querySelector<HTMLElement>("[data-rec-show-menu]");
    const showInput = target.closest<HTMLInputElement>("input[data-rec-show]");
    if (showInput) {
      const id = showInput.dataset.recShow!;
      if (showInput.checked) hiddenMoments.delete(id);
      else hiddenMoments.add(id);
      localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hiddenMoments]));
      return renderMoments();
    }
    if (target.closest("[data-rec-show-menu]")) return;
    if (action === "show-menu" && showMenu) {
      showMenu.hidden = !showMenu.hidden;
      overlay.querySelector("[data-rec=\"show-menu\"]")?.setAttribute("aria-expanded", String(!showMenu.hidden));
      return;
    }
    if (showMenu && !showMenu.hidden) {
      showMenu.hidden = true;
      overlay.querySelector("[data-rec=\"show-menu\"]")?.setAttribute("aria-expanded", "false");
    }
    if (action === "lock" && selected) return void toggleLock(selected);
    if (action === "close") return close();
    if (action === "back") return closeViewer();
    if (action === "delete-current" && selected) return void remove(selected.path);
    const chosenFilter = target.closest<HTMLElement>("[data-rec-filter]")?.dataset.recFilter as Filter | undefined;
    if (chosenFilter) {
      filter = chosenFilter;
      return renderMoments();
    }
    if (action === "add-note") return void editNote(-1);
    const noteButton = target.closest<HTMLElement>("[data-rec-note]");
    if (noteButton) return void editNote(Number(noteButton.dataset.recNote));
    if (action === "save-space") return void openConvert();
    if (action === "storage") return openStorage({ bytes, accountLabel });
    if (action === "folder") {
      // The Games or Clips folder of the account shown (or of the only account).
      const names = accounts();
      const owner = account || (names.length === 1 ? names[0] : "");
      const folder = owner ? `${owner}/${kind === "clip" ? "Clips" : "Games"}` : null;
      return void api.openRecordingsFolder(null, folder).catch((error) => toast("error", t("toast.openFailed"), describe(error)));
    }
    if (action === "discord-version" && selected) return void makeDiscordVersion(selected);
    if (action === "crop" && selected) return void saveClip(true);
    if (action === "highlights" && selected) return void makeHighlights(selected);
    if (action === "bookmarks" && selected) return void keepBookmarks(selected);
    if (action === "reveal" && selected) return void api.openRecordingsFolder(selected.path).catch((error) => toast("error", t("toast.openFailed"), describe(error)));
    if (action === "delete" && row) return void remove(row.dataset.recPath!);
    if (action === "select" || action === "select-done") {
      selecting = action === "select";
      picked.clear();
      return renderList();
    }
    if (action === "select-all") {
      const paths = [...list.querySelectorAll<HTMLElement>("[data-rec-path]")].map((card) => card.dataset.recPath!);
      const all = paths.length > 0 && paths.every((path) => picked.has(path));
      paths.forEach((path) => (all ? picked.delete(path) : picked.add(path)));
      return renderList();
    }
    if (action === "delete-picked") return void removeMany();
    if (action === "convert-picked") return void convertPicked();
    if (selecting && row) {
      const path = row.dataset.recPath!;
      picked.has(path) ? picked.delete(path) : picked.add(path);
      return renderList();
    }
    if (action === "play") return togglePlay();
    if (action === "seg-prev" || action === "seg-next") return stepSegment(action === "seg-next" ? 1 : -1);
    if (action === "game-info") {
      setGameShown(true);
      renderGame();
      if (gameState === "none" && selected) void loadGame(selected, true);
      return void requestAnimationFrame(() => gamePanel.scrollIntoView({ behavior: "smooth", block: "start" }));
    }
    if (action === "game-hide") {
      setGameShown(false);
      scroller.scrollTo({ top: 0, behavior: "smooth" });
      return renderGame();
    }
    if (action === "game-load" && selected) return void loadGame(selected, true);
    if (action === "team" && selected && video) {
      video.pause();
      const at = Math.max(0, gameNow());
      return void import("./teamview").then(({ openTeamView }) => openTeamView(selected!.path, at));
    }
    if (action === "replay" && selected && view.replays[selected.path]) return void watchReplay(view.replays[selected.path], target);
    if (action === "rename") return void renameCurrent();
    if (action === "clear-clip") {
      range = null;
      parts = [];
      return updateTimeline();
    }
    if (action === "discord-post" && selected) return void postToDiscord(selected);
    if (action === "copy-clip" && selected) return void copyClip(selected);
    if (action === "hud") {
      hudPinned = !hudPinned;
      try {
        localStorage.setItem("recHud", hudPinned ? "on" : "off");
      } catch {
        // Not kept: fine.
      }
      target.closest<HTMLElement>("[data-rec]")?.setAttribute("aria-pressed", String(hudPinned));
      void loadGameAssets().then(() => ((hudShown = { banner: "", timers: "", panel: "" }), renderTab()));
      return renderTab();
    }
    if (action === "waves") {
      wavesShown = !wavesShown;
      try {
        localStorage.setItem("recWaves", wavesShown ? "shown" : "hidden");
      } catch {
        // Not kept: fine.
      }
      target.closest<HTMLElement>("[data-rec]")?.setAttribute("aria-pressed", String(wavesShown));
      if (wavesShown && wavesState === "none" && selected) void loadWaves(selected);
      renderWaves();
      return updateTimeline();
    }
    if (action === "mixer") {
      mixerOpen = !mixerOpen;
      return renderMixer();
    }
    if (target.closest(".rec-mixer")) return;
    if (mixerOpen) {
      mixerOpen = false;
      renderMixer();
    }
    if (action === "fullscreen") return toggleFullscreen();
    const waveMute = target.closest<HTMLElement>("[data-rec-wave-mute]")?.dataset.recWaveMute;
    if (waveMute) {
      toggleSourceMuted(waveMute);
      applyLevels();
      renderWaves();
      return flash(`${t(`rec.audio.${waveMute}` as MessageKey)}: ${t(sourceMuted.has(waveMute) ? "rec.mutedShort" : "rec.unmutedShort")}`);
    }
    if (action === "speed") return setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]);
    if (action === "keys") return toggleKeys();
    if (action === "mute") {
      muted = !muted;
      try {
        localStorage.setItem("recMuted", muted ? "on" : "off");
      } catch {
        // Not kept: fine.
      }
      void audio?.resume().catch(() => undefined);
      return applyLevels();
    }
    if ((action === "set-start" || action === "set-end") && video) {
      const now = video.currentTime;
      const total = duration();
      if (action === "set-start") range = { start: now, end: range && range.end > now + 1 ? range.end : Math.min(total, now + 30) };
      else range = { start: range && range.start < now - 1 ? range.start : Math.max(0, now - 30), end: now };
      return updateTimeline();
    }
    if (action === "save-clip") return void saveClip();
    if (action === "zoom-in") return setZoom(zoom * 2);
    if (action === "zoom-out") return setZoom(zoom / 2);
    if (action === "add-part" && range && range.end - range.start >= 1) {
      parts = merge(parts, range);
      range = null;
      return updateTimeline();
    }
    const removePart = target.closest<HTMLElement>("[data-rec-part-remove]")?.dataset.recPartRemove;
    if (removePart !== undefined) {
      parts.splice(Number(removePart), 1);
      return updateTimeline();
    }
    const seekPart = target.closest<HTMLElement>("[data-rec-part-seek]")?.dataset.recPartSeek;
    if (seekPart !== undefined) return seek(parts[Number(seekPart)]?.start ?? 0);
    const chosenMode = target.closest<HTMLElement>("[data-rec-mode]")?.dataset.recMode;
    if (chosenMode) {
      mode = chosenMode as ClipMode;
      player.querySelectorAll<HTMLElement>("[data-rec-mode]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.recMode === chosenMode)));
      player.querySelector<HTMLElement>(".rec-mode")!.dataset.tooltip = t(MODE_HINTS[mode]);
      return;
    }
    const moment = target.closest<HTMLElement>("[data-rec-moment]")?.dataset.recMoment;
    if (moment !== undefined) {
      const picked = currentMoments()[Number(moment)];
      const time = picked?.time ?? 0;
      seek(picked?.kind === "bookmark" ? time - bookmarkSpan(picked)[0] : picked?.kind === "note" ? time - 2 : time - LEAD);
      if (video?.paused) void video.play().catch(() => undefined);
      return;
    }
    const accountButton = target.closest<HTMLElement>("[data-rec-account]");
    if (accountButton) {
      account = accountButton.dataset.recAccount ?? "";
      renderNav();
      return renderList();
    }
    const chosenOrder = target.closest<HTMLElement>("[data-rec-order]")?.dataset.recOrder;
    if (chosenOrder) {
      order = chosenOrder === "old" ? "old" : "new";
      store("recOrder", order);
      return renderList();
    }
    const modeButton = target.closest<HTMLElement>("[data-rec-mode-filter]");
    if (modeButton) {
      mode_ = modeButton.dataset.recModeFilter ?? "";
      store("recMode", mode_);
      return renderList();
    }
    const kindButton = target.closest<HTMLElement>("[data-rec-kind]")?.dataset.recKind as "game" | "clip" | undefined;
    if (kindButton && kindButton !== kind) {
      kind = kindButton;
      return renderList();
    }
    const why = target.closest<HTMLElement>("[data-rec-hit]");
    if (why && row) return openAt(row.dataset.recPath!, Number(why.dataset.recHit), Number(why.dataset.recLead));
    if (row) return select(row.dataset.recPath!);
  });

  // Search: the list is drawn again as the player types; the field keeps the caret.
  overlay.addEventListener("input", (event) => {
    const field = (event.target as HTMLElement).closest<HTMLInputElement>("[data-rec-search]");
    if (!field) return;
    query = field.value;
    redrawSearch();
  });

  // Right-click on a moment (timeline or side list): a clip range around it to adjust and save.
  overlay.addEventListener("contextmenu", (event) => {
    const index = (event.target as HTMLElement).closest<HTMLElement>("[data-rec-moment]")?.dataset.recMoment;
    if (index === undefined || !video) return;
    event.preventDefault();
    const moment = currentMoments()[Number(index)];
    if (!moment) return;
    const total = duration();
    const [lead, tail] = moment.kind === "bookmark" ? bookmarkSpan(moment) : [LEAD, TAIL];
    range = { start: Math.max(0, moment.time - lead), end: Math.min(total || moment.time + tail, moment.time + tail) };
    if (zoom > 1 && !(inView(range.start) && inView(range.end))) viewStart = range.start - viewLength() * 0.2;
    seek(range.start);
    if (!video.paused) video.pause();
    toast("info", t("rec.momentClipSet"));
  });

  // Track: click to seek; drag the clip handles.
  overlay.addEventListener("pointerdown", (event) => {
    const target = event.target as HTMLElement;
    const grip = target.closest<HTMLElement>("[data-rec-wave-resize]");
    if (grip && waves) {
      // Drag a sound strip's bottom edge to make it taller or shorter.
      event.preventDefault();
      event.stopPropagation();
      const row = grip.closest<HTMLElement>("[data-rec-wave]")!;
      const label = waves.labels[Number(grip.dataset.recWaveResize)] || "mix";
      const startY = event.clientY;
      const startHeight = row.getBoundingClientRect().height;
      grip.setPointerCapture(event.pointerId);
      const onMove = (moveEvent: PointerEvent) => {
        const height = Math.min(160, Math.max(14, Math.round(startHeight + moveEvent.clientY - startY)));
        row.style.height = `${height}px`;
        waveHeights = { ...waveHeights, [label]: height };
        drawWaves();
      };
      const onUp = () => {
        grip.removeEventListener("pointermove", onMove);
        grip.removeEventListener("pointerup", onUp);
        grip.removeEventListener("pointercancel", onUp);
        try {
          localStorage.setItem("recWaveHeights", JSON.stringify(waveHeights));
        } catch {
          // Not kept: fine.
        }
      };
      grip.addEventListener("pointermove", onMove);
      grip.addEventListener("pointerup", onUp);
      grip.addEventListener("pointercancel", onUp);
      return;
    }
    const overview = target.closest<HTMLElement>("[data-rec-overview]");
    if (overview && video) {
      // The overview strip: move the zoomed view there.
      const box = overview.getBoundingClientRect();
      viewStart = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * duration() - viewLength() / 2;
      clampView();
      return updateTimeline();
    }
    const track = target.closest<HTMLElement>("[data-rec-track]") ?? target.closest<HTMLElement>("[data-rec-waves]");
    if (!track || !video || target.closest(".rec-marker, [data-rec-wave-mute]")) return;
    const handle = target.closest<HTMLElement>("[data-rec-handle]")?.dataset.recHandle as "start" | "end" | undefined;
    const timeAt = (x: number) => {
      const box = track.getBoundingClientRect();
      return viewStart + Math.min(1, Math.max(0, (x - box.left) / box.width)) * viewLength();
    };
    const move = (x: number) => {
      const time = timeAt(x);
      if (handle && range) {
        if (handle === "start") range.start = Math.min(time, range.end - 1);
        else range.end = Math.max(time, range.start + 1);
        range.start = Math.max(0, range.start);
        range.end = Math.min(duration(), range.end);
        seek(handle === "start" ? range.start : range.end);
      } else {
        seek(time);
      }
    };
    event.preventDefault();
    track.setPointerCapture(event.pointerId);
    move(event.clientX);
    const onMove = (moveEvent: PointerEvent) => move(moveEvent.clientX);
    const onUp = () => {
      track.removeEventListener("pointermove", onMove);
      track.removeEventListener("pointerup", onUp);
      track.removeEventListener("pointercancel", onUp);
    };
    track.addEventListener("pointermove", onMove);
    track.addEventListener("pointerup", onUp);
    track.addEventListener("pointercancel", onUp);
  });

  // Timeline wheel: the wheel zooms around the cursor; Shift + wheel (or sideways) moves along when zoomed in.
  let wheelSum = 0;
  overlay.addEventListener(
    "wheel",
    (event) => {
      // Ctrl + wheel is also the web view's page zoom: never let it zoom the app here.
      if (event.ctrlKey) event.preventDefault();
      const area = (event.target as HTMLElement).closest<HTMLElement>(".rec-timeline");
      const track = area?.querySelector<HTMLElement>("[data-rec-track]");
      if (!track || !video) return;
      const box = track.getBoundingClientRect();
      const anchor = viewStart + Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * viewLength();
      event.preventDefault();
      const sideways = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
      if (sideways) {
        if (zoom <= 1) return;
        const delta = event.shiftKey ? event.deltaY || event.deltaX : event.deltaX;
        viewStart += Math.sign(delta) * viewLength() * 0.15;
        clampView();
        return updateTimeline();
      }
      // Mouse wheel notches zoom at once; touchpads add up small steps first.
      wheelSum += event.deltaMode === 1 ? event.deltaY * 40 : event.deltaY;
      if (Math.abs(wheelSum) < 60) return;
      setZoom(wheelSum < 0 ? zoom * 2 : zoom / 2, anchor);
      wheelSum = 0;
    },
    { passive: false },
  );

  // Volume sliders: live while dragging; double-click sets 100 %.
  overlay.addEventListener("input", (event) => {
    const slider = (event.target as HTMLElement).closest<HTMLInputElement>("[data-rec-level]");
    if (!slider) return;
    const name = slider.dataset.recLevel!;
    setLevel(name, Number(slider.value));
    // Turning a volume up means wanting sound: leave mute.
    if (muted) {
      muted = false;
      try {
        localStorage.setItem("recMuted", "off");
      } catch {
        // Not kept: fine.
      }
    }
    const value = player.querySelector(`[data-rec-level-value="${CSS.escape(name)}"]`);
    if (value) value.textContent = `${level(name)}%`;
    applyLevels();
  });
  overlay.addEventListener("dblclick", (event) => {
    const slider = (event.target as HTMLElement).closest<HTMLInputElement>("[data-rec-level]");
    if (!slider || slider.disabled) return;
    slider.value = "100";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });

  overlay.addEventListener("keydown", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-rec-path]");
    if (row && (event.key === "Enter" || event.key === " ") && event.target === row) {
      event.preventDefault();
      select(row.dataset.recPath!);
    }
  });

  const onKey = (event: KeyboardEvent) => {
    if ([...document.querySelectorAll("#modal-root > .overlay:not(.overlay-out)")].at(-1) !== overlay) return;
    if ((event.target as HTMLElement).matches?.("input, textarea, select")) return;
    if (event.key === "Escape") {
      if (document.fullscreenElement) return;
      event.preventDefault();
      if (mixerOpen) {
        mixerOpen = false;
        return renderMixer();
      }
      if (!viewer.hidden && (range || parts.length)) {
        range = null;
        parts = [];
        return updateTimeline();
      }
      if (selecting && viewer.hidden) {
        selecting = false;
        picked.clear();
        return renderList();
      }
      return viewer.hidden ? close() : closeViewer();
    }
    if (!video || viewer.hidden) return;
    // Hold Tab: the scoreboard at this moment of the game, as in the game itself.
    if (event.key === "Tab" && selected?.kind === "game") {
      event.preventDefault();
      if (!tabShown) {
        tabShown = true;
        renderTab();
        void loadGameAssets().then(() => tabShown && ((hudShown = { banner: "", timers: "", panel: "" }), renderTab()));
      }
      return;
    }
    // Space plays or pauses, even right after clicking a player button (it would press it again).
    if (event.key === " " && !(event.target as HTMLElement).closest?.("[data-rec-path]")) {
      event.preventDefault();
      (event.target as HTMLElement).blur?.();
      togglePlay();
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const key = event.key;
    const handled = () => event.preventDefault();
    if (key === "ArrowLeft" || key === "ArrowRight") {
      handled();
      const direction = key === "ArrowLeft" ? -1 : 1;
      if (event.shiftKey) return jumpMoment(direction);
      seek(video.currentTime + direction * 5);
      return flash(direction < 0 ? "−5 s" : "+5 s");
    }
    if (key === "j" || key === "J" || key === "l" || key === "L") {
      handled();
      const direction = key.toLowerCase() === "j" ? -1 : 1;
      seek(video.currentTime + direction * 10);
      return flash(direction < 0 ? "−10 s" : "+10 s");
    }
    if (key === "," || key === ".") {
      handled();
      return stepFrame(key === "," ? -1 : 1);
    }
    if (key === "+" || key === "=") {
      handled();
      return stepSpeed(1);
    }
    if (key === "-" || key === "_") {
      handled();
      return stepSpeed(-1);
    }
    if (key === "0") {
      handled();
      return setSpeed(1);
    }
    if (key === "ArrowUp" || key === "ArrowDown") {
      handled();
      const next = Math.min(MAX_MASTER, Math.max(0, level("master") + (key === "ArrowUp" ? 5 : -5)));
      setLevel("master", next);
      if (key === "ArrowUp" && muted) {
        muted = false;
        try {
          localStorage.setItem("recMuted", "off");
        } catch {
          // Not kept: fine.
        }
      }
      void audio?.resume().catch(() => undefined);
      applyLevels();
      renderMixer();
      return flash(`${t("rec.master")} ${next} %`);
    }
    if (key === "m" || key === "M") {
      handled();
      player.querySelector<HTMLElement>('[data-rec="mute"]')?.click();
      return;
    }
    if (key === "f" || key === "F") {
      handled();
      return toggleFullscreen();
    }
    if (key === "n" || key === "N") {
      handled();
      return void editNote(-1);
    }
    if (key === "?") {
      handled();
      return toggleKeys();
    }
  };
  document.addEventListener("keydown", onKey, true);
  const resized = new ResizeObserver(() => {
    updateTimeline();
    renderTab();
  });
  resized.observe(player);

  const unlisten = [
    events.onRecordingsChanged(() => void reload()),
    events.onRecordingGame((path) => {
      if (selected?.path === path && gameState !== "ready") void loadGame(selected, false);
    }),
    events.onConvertStatus((next) => {
      convert = next;
      renderHead();
    }),
    events.onRecorderStatus((next) => {
      status = next;
      renderHead();
      renderList();
    }),
  ];

  render();
  void api
    .recorderPrefs()
    .then(async (prefs) => {
      canConvert = prefs.formats.av1Encoder;
      teamView = prefs.teamView;
      replayWatch = prefs.replayWatch;
      if (selected) renderViewerHead(selected);
      if (canConvert) convert = await api.convertInfo();
      renderHead();
    })
    .catch(() => undefined);
  await reload(false);
  if (focus && view.entries.some((entry) => entry.path === focus)) select(focus);
}
