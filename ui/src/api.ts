import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface Key {
  accountId: string;
  region: string;
}

export interface LolRank {
  tier: string;
  division: string;
  lp: string;
  reachedLastSeason: string;
  finishedLastSeason: string;
}

export interface TftRank {
  tier: string;
  division: string;
  lp: string;
  lastSet: string;
}

export type LoginMethod = "riot" | "previous";

export interface Settings {
  autoRefresh: boolean;
  intervalMinutes: number;
  startMinimized: boolean;
  launchAtStartup: boolean;
  loginMethod: LoginMethod;
  launchGame: boolean;
  /** Install new releases automatically; when off, only notify. */
  autoUpdate: boolean;
  /** Interface size in percent; the window zooms and resizes with it. */
  uiScale: number;
  /** Empty until the welcome dialog has been answered once. */
  uiLanguage: string;
  /** Riot Points per euro, for the account value estimate. */
  rpPerEuro: number;
  /** Passwords older than this many days get a note on their card; 0 = off. */
  passwordAgeDays?: number;
  riotClientFound: boolean;
  tftInstalled: boolean;
}

// `uiLanguage` is set through its own command, not the Settings form, so it is
// not part of what the form submits.
export type SettingsInput = Omit<Settings, "riotClientFound" | "tftInstalled" | "uiLanguage">;

export interface Schedule {
  enabled: boolean;
  intervalMinutes: number;
  nextAt: number | null;
  lastAt: number | null;
  running: boolean;
}

export type LoginStep =
  | "closeLeague"
  | "openClient"
  | "signOut"
  | "signIn"
  | "verification"
  | "focus"
  | "type"
  | "launchGame"
  | "updating"
  | "done";

/** Progress Riot reports while an update keeps the game from launching. */
export interface LoginUpdate {
  /** Share of the update already applied, 0-100, when Riot reports it. */
  percent: number | null;
  /** Riot's estimate of the time left, when it reports one. */
  remainingMs: number | null;
}

export interface GameStatus {
  clientOpen: boolean;
  inGame: boolean;
  sameAccount: boolean;
}

export interface Release {
  version: string;
  name: string;
  url: string;
  notes: string;
  publishedAt: string;
}

export type UpdatePhase =
  | "idle"
  | "checking"
  | "upToDate"
  | "available"
  | "downloading"
  | "ready"
  | "restarting"
  | "failed";

/** "available" and "failed" fall back to the download banner; "ready" is installed. */
export interface UpdateStatus {
  phase: UpdatePhase;
  current: string;
  /** The latest release when known, newer or not. */
  release: Release | null;
  received: number;
  total: number;
  /** The check the app starts with, which may hold the loading screen. */
  launch: boolean;
  /** Increases with every change; an older snapshot is ignored. */
  seq: number;
}

export type LoginResult = "signedIn" | "typed" | "alreadySignedIn";

export interface RankProvenance {
  source: string;
  fetchedAt: number | null;
  sourceUpdatedAt: number | null;
  freshness: "fresh" | "stale" | "unknown";
  /** Set by the backend from its single age threshold. */
  freshUntil: number | null;
  renewalAttempted: boolean;
  renewalSucceeded: boolean;
  error: "profile_not_found" | "rate_limited" | "provider_unavailable" | "parsing_failed" | "forbidden" | "timeout" | "renewal_failed" | null;
}

export interface ReplayPlayer {
  name: string;
  tag: string;
  puuid: string;
  /** Champion's internal name (e.g. `MonkeyKing`). */
  champion: string;
  team: number;
  win: boolean;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  level: number;
  gold: number;
  damage: number;
  vision: number;
  items: number[];
  spells: number[];
  keystone: number;
  subStyle: number;
  position: string;
}

export interface Replay {
  name: string;
  gameId: number;
  platform: string;
  version: string;
  patch: string;
  lengthMs: number;
  modifiedMs: number;
  size: number;
  kept: boolean;
  inClient: boolean;
  players: ReplayPlayer[];
}

export interface ReplaysView {
  replays: Replay[];
  keptFolder: string;
  clientFolder: string;
  keep: boolean;
  watch: boolean;
  /** Installed game's patch, e.g. `16.23`; empty when the client is closed. */
  gamePatch: string;
  clientRunning: boolean;
  /** Replay file name → the recording of that game (path inside the recordings folder). */
  recordings: Record<string, string>;
}

export interface ReplayPlayback {
  time: number;
  length: number;
  paused: boolean;
  speed: number;
}

export interface AccountView {
  rankProvenance?: RankProvenance | null;
  tftProvenance?: RankProvenance | null;
  accountId: string;
  name: string;
  riotIdNotFound: boolean;
  region: string;
  regionDisplay: string;
  description: string;
  level: string;
  hasPassword: boolean;
  /** Skip Riot's profile-update flow at sign-in (VN accounts). */
  skipProfileUpdate: boolean;
  /** Product locale this account starts the game in; null = Riot's choice. */
  locale: string | null;
  lol: LolRank;
  tft: TftRank;
  /** League suspension reported at the last Riot sign-in; `until` is null when permanent. */
  ban?: Ban | null;
  /** The user's own labels. */
  tags?: string[];
  /** Unix ms the password was last set in the app; null = not known. */
  passwordChangedAt?: number | null;
}

export interface Ban {
  until: number | null;
}

/** Snapshot read from the League client at the account's last sync. */
export interface Profile {
  syncedAt: number;
  summonerLevel: number;
  profileIconId: number;
  ranked: RankedQueue[];
  champions: OwnedChampion[];
  matches: MatchSummary[];
  wallet: { rp: number | null; blueEssence: number | null };
}

export interface RankedQueue {
  /** RANKED_SOLO_5x5, RANKED_FLEX_SR, RANKED_TFT, ... */
  queue: string;
  tier: string;
  division: string;
  lp: number;
  wins: number;
  losses: number;
}

export interface OwnedChampion {
  id: number;
  name: string;
  alias: string;
  title: string;
  masteryLevel: number;
  masteryPoints: number;
  /** This season's mastery milestone; 0 in profiles saved before it was kept. */
  seasonMilestone?: number;
  highestGrade?: string;
  lastPlayed?: number;
  purchased: number;
  skins: OwnedSkin[];
}

export interface OwnedSkin {
  id: number;
  name: string;
  /** Game-data image path (see `gameImage`). */
  tile: string;
  rarity: string;
  chromasOwned: number;
  chromasTotal: number;
}

/** A skin as the game data lists it, owned or not. */
export interface SkinInfo {
  id: number;
  name: string;
  tile: string;
  rarity: string;
  chromas: number;
  chromaList: { id: number; name: string; colors: string[] }[];
}

export interface MatchSummary {
  gameId: number;
  created: number;
  durationSeconds: number;
  queueId: number;
  mode: string;
  championId: number;
  win: boolean;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  championLevel: number;
}

export interface RankPoint {
  at: number;
  /** lol = Ranked Solo/Duo. */
  mode: "lol" | "flex" | "tft";
  tier: string;
  division: string;
  lp: number;
}

/** One archived game: full detail from the League client, or a summary from OP.GG. */
export interface MatchRecord {
  source: "client" | "opgg";
  gameId: number;
  created: number;
  durationSeconds: number;
  queueId: number;
  queue: string;
  mode: string;
  championId: number;
  champion: string;
  win: boolean;
  remake: boolean;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  championLevel: number;
  gold: number;
  damage: number;
  damageTaken: number;
  damageMitigated: number;
  healing: number;
  vision: number;
  wardsPlaced: number;
  wardsKilled: number;
  controlWards: number;
  ccSeconds: number;
  turretKills: number;
  teamKills: number;
  teamDamage: number;
  position: string;
  items: number[];
  spells: number[];
  largestMultiKill: number;
  doubleKills: number;
  tripleKills: number;
  quadraKills: number;
  pentaKills: number;
  firstBlood: boolean;
  opScoreX10: number | null;
  /** `blue`, `red` or empty. */
  side: string;
  /** Patch, e.g. `16.24`. */
  version?: string;
  averageTier?: string;
  killingSpree?: number;
  longestLife?: number;
  /** The client's end-of-game stats are in (exact multikill counts, first blood). */
  clientStats?: boolean;
}

/** Games per hour, weekday, month or day: count, wins, seconds played. */
export interface HistoryBucket {
  games: number;
  wins: number;
  seconds: number;
}

/** Someone played with (or against) at least twice. */
export interface HistoryCompanion {
  name: string;
  games: number;
  /** Games won together (with) or won against them (against). */
  wins: number;
  last: number;
  championId: number;
}

export interface HistoryMoment {
  championId: number;
  champion: string;
  at: number;
  win: boolean;
}

/** A best single game of the period. */
export interface HistoryRecord extends HistoryMoment {
  kind: "kills" | "assists" | "cs" | "damage" | "gold" | "vision" | "spree" | "life" | "longest";
  value: number;
  kills: number;
  deaths: number;
  assists: number;
}

/** Figures over the account's stored games for one period. */
export interface HistoryInsights {
  /** `recent`, `all` or a year. */
  period: string;
  years: number[];
  stored: number;
  oldest: number;
  newest: number;
  games: number;
  wins: number;
  remakes: number;
  seconds: number;
  timed: number;
  daysPlayed: number;
  spanDays: number;
  busiest: (HistoryBucket & { day: number }) | null;
  longestSession: number;
  hours: HistoryBucket[];
  /** Monday first. */
  weekdays: HistoryBucket[];
  months: (HistoryBucket & { year: number; month: number })[];
  with: HistoryCompanion[];
  against: HistoryCompanion[];
  withPlayers: number;
  multikills: { double: number; triple: number; quadra: number; penta: number; exact: number; estimated: number; pentas: HistoryMoment[] };
  objectives: {
    games: number; dragons: number; barons: number; heralds: number; grubs: number; towers: number; inhibitors: number;
    turretKills: number; inhibitorKills: number; objectiveDamage: number; damageGames: number;
  };
  firstBloods: number;
  firstBloodGames: number;
  lifeAverage: number;
  lifeGames: number;
  records: HistoryRecord[];
}

/** The full history load from OP.GG (event `full-history`). */
export interface BackfillState {
  accountId: string;
  region: string;
  running: boolean;
  /** Waiting for a game on this PC to end. */
  waiting: boolean;
  pages: number;
  fetched: number;
  added: number;
  oldest: number;
  reachedEnd: boolean;
  error: string;
  /** Last page read in any run; 0 = never loaded. */
  loadedAt: number;
  stored: number;
  bytes: number;
}

/** A finished season's Solo/Duo rank from OP.GG. */
export interface SeasonRank {
  season: string;
  tier: string;
  division: string;
  lp: number;
  peakTier: string;
  peakDivision: string;
  peakLp: number;
}

export interface ProfileView {
  profile: Profile | null;
  history: RankPoint[];
  /** Past seasons' Solo/Duo ranks, newest first. */
  seasons: SeasonRank[];
  /** Every archived game, newest first. */
  games: MatchRecord[];
  /** Place on the server's Solo/Duo ladder (OP.GG): `top` is the share of players at or above it. */
  ladder?: { rank: number; top: string; at: number } | null;
}

/** One value in League's shared settings file. */
export interface GameSettingsChange {
  file: string;
  section: string;
  name: string;
  value: string;
}

/** League's PersistedSettings.json: `Game.cfg` and `Input.ini` sections. */
export interface GameSettingsView {
  /** null when no League install with a settings file was found. */
  path: string | null;
  locked: boolean;
  leagueOpen: boolean;
  files: { name: string; sections: { name: string; settings: { name: string; value: string }[] }[] }[];
  lastBackup: number | null;
  backups: number;
  /** game.cfg (display settings of this PC, file "game.cfg" in `files`) is read-only. */
  localLocked: boolean;
  /** The League client's own settings (file "LCULocalPreferences.yaml" in `files`) are read-only. */
  clientLocked: boolean;
  /** Resolutions the main display offers, largest first. */
  resolutions: [number, number][];
}

/** Who is signed in to the Riot Client right now. */
export interface SessionStatus {
  accountId: string | null;
  clientOpen: boolean;
  inGame: boolean;
}

/** One owned skin, for finding which account has it. */
export interface SkinOwner {
  key: Key;
  championId: number;
  championName: string;
  skinId: number;
  skinName: string;
  tile: string;
  rarity: string;
}

/** One patch in the list of League's patch notes. */
export interface PatchEntry {
  slug: string;
  title: string;
  /** "26.23", or "". */
  version: string;
  /** ISO date. */
  date: string;
  summary: string;
  /** Image cache path, or "". */
  image: string;
  /** On disk: readable offline and part of the search. */
  cached: boolean;
}
export interface PatchList {
  entries: PatchEntry[];
  fetchedAt: number;
  /** Riot's site could not be reached: the list kept from last time. */
  offline: boolean;
}
export interface PatchSpan {
  t: string;
  b?: boolean;
  i?: boolean;
  href?: string;
}
export type PatchNode =
  | { k: "h"; icon: string; spans: PatchSpan[] }
  | { k: "p"; spans: PatchSpan[] }
  | { k: "q"; spans: PatchSpan[] }
  | { k: "li"; depth: number; spans: PatchSpan[] }
  | { k: "img"; src: string; small: boolean }
  | { k: "hr" };
export interface PatchBlock {
  title: string;
  icon: string;
  /** "champion" or "item"; missing for the rest. */
  kind?: string;
  /** Game mode of the change: "aram", "mayhem", "arena", "other"; missing = Summoner's Rift and the rest. */
  mode?: string;
  nodes: PatchNode[];
}
export interface PatchSection {
  title: string;
  blocks: PatchBlock[];
}
export interface PatchNotes {
  slug: string;
  title: string;
  version: string;
  date: string;
  summary: string;
  image: string;
  url: string;
  sections: PatchSection[];
  fetchedAt: number;
}
export interface PatchHit {
  slug: string;
  version: string;
  date: string;
  section: string;
  sectionIndex: number;
  blockIndex: number;
  /** The card, or only the asked parts of it ("zed q") when `focused`. */
  block: PatchBlock;
  focused: boolean;
}
export interface PatchSearch {
  hits: PatchHit[];
  total: number;
  /** Patches searched (the ones on disk). */
  patches: number;
  /** Words searched after spelling fixes. */
  terms: string[];
  /** The corrected search, or "". */
  corrected: string;
  /** Slugs of the patches named by number in the search. */
  versions: string[];
  /** Patches with a match. */
  patchCount: number;
  /** The topic used (a question naming a champion searches "champion"). */
  topic: string;
  /** A question ("…?") as the words searched ("zed r"); "" for a normal search. */
  question: string;
}
export interface PatchProgress {
  done: number;
  total: number;
  running: boolean;
}

const GAME_DATA = "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/";

/**
 * URL of a game-data picture. In the app it goes through the `lacache`
 * protocol, which downloads it once and then serves it from disk.
 */
export const gameImage = (path: string): string =>
  ("__TAURI_INTERNALS__" in window ? "http://lacache.localhost/" : GAME_DATA) + path.replace(/^\/+/, "");

export const championIcon = (id: number): string => gameImage(`v1/champion-icons/${id}.png`);
export const profileIcon = (id: number): string => gameImage(`v1/profile-icons/${id}.jpg`);

export const accountLabel = (account: AccountView): string => account.name || account.accountId;

/** Backend failure: a stable code the UI translates, plus optional detail. */
export interface ErrorPayload {
  code: string;
  detail: string | null;
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly detail: string | null = null,
  ) {
    super(code);
  }
}

export interface RefreshDone {
  error: ErrorPayload | null;
  /** True for a full refresh, false for a single-account refresh. */
  exclusive: boolean;
  auto: boolean;
}

export interface RefreshStarted {
  total: number;
  auto: boolean;
}

export interface LocaleOption {
  code: string;
  name: string;
  /// False when the client home page does not render in this locale.
  homePageWorks: boolean;
  /// False when the Riot Client substitutes another locale at launch.
  launchable: boolean;
}

export interface Bootstrap {
  accounts: AccountView[];
  regions: string[];
  locales: LocaleOption[];
  version: string;
  loggingAvailable: boolean;
  loadError: ErrorPayload | null;
  /** A release that failed to start; the previous version was restored. */
  updateFailed: string | null;
  settings: Settings;
  schedule: Schedule;
}

export interface BatchResult {
  added: number;
  skipped: number;
}

export interface BulkAddResult {
  added: number;
  skippedLines: number[];
}

export interface UpdateAccount {
  name: string;
  description: string;
  locale: string | null;
  password?: string;
  skipProfileUpdate?: boolean;
  /** Omitted keeps the account's tags. */
  tags?: string[];
}

export interface NewAccount {
  accountId: string;
  name: string;
  region: string;
  password: string;
  description: string;
  locale?: string | null;
  skipProfileUpdate?: boolean;
}

export function parseAccountLine(line: string): Pick<NewAccount, "accountId" | "name" | "password"> | undefined {
  // Mirrors `parse_account_line` in Rust: `--` separates fields, two fields
  // mean no Riot ID yet, and a three-field line needs all three filled. A
  // password that starts with `--` therefore fails to parse rather than
  // silently losing its dashes. The middle field must look like a Riot ID
  // (`Name#TAG`, no leading dash), so a password containing `--` or the old
  // `---` separator form is rejected instead of truncating the password.
  const parts = line.split("--").map((part) => part.trim());
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { accountId: parts[0], name: "", password: parts[1] };
  }
  if (parts.length === 3 && parts[0] && parts[1].includes("#") && !parts[1].startsWith("-") && parts[2]) {
    return { accountId: parts[0], name: parts[1], password: parts[2] };
  }
  return undefined;
}

export const keyOf = (account: AccountView): Key => ({
  accountId: account.accountId,
  region: account.region,
});

export const keyId = (key: Key): string => `${key.region}:${key.accountId}`;

// ---------------------------------------------------------------- music player

export interface MusicTrack {
  id: string;
  title: string;
  artist: string;
  /** Seconds; 0 until it played once. */
  duration: number;
}

/** A playlist read from YouTube, Spotify, Deezer or a pasted list; `missed` = songs not found on YouTube,
 * `cut` = Spotify showed only the first 100 songs. */
export interface MusicImported {
  library: MusicLibrary;
  missed: string[];
  cut: boolean;
}

export interface MusicPlaylist {
  id: string;
  name: string;
  /** YouTube playlist it came from ("" = made in the app). */
  source: string;
  tracks: MusicTrack[];
  /** Picture chosen by the player ("" or missing = the songs' covers). */
  cover?: string;
}

export interface MusicLibrary {
  playlists: MusicPlaylist[];
}

/** The song in the player, kept by Rust for the tray player. */
export interface MusicNow {
  id: string;
  title: string;
  artist: string;
  playing: boolean;
  /** Seconds into the song when `at` (Unix ms, set by Rust) was taken. */
  time: number;
  duration: number;
  /** 0-100, 0 when muted. */
  volume: number;
  at?: number;
}

/** The now playing box kept above other programs (Settings › Music). */
export interface MusicOverlay {
  enabled: boolean;
  /** 20-100 %. */
  opacity: number;
  design: "bar" | "card" | "strip" | "cover";
  /** Keys such as "Shift+F9", empty = none. */
  keyInteract: string;
  keyShow: string;
  keyToggle: string;
  keyNext: string;
  keyPrevious: string;
  keyVolumeUp: string;
  keyVolumeDown: string;
  x?: number | null;
  y?: number | null;
}

export interface MusicPrefs {
  enabled: boolean;
  /** Download speed cap in kbit/s, 0 = none. */
  speed: number;
  overlay: MusicOverlay;
  mp3: MusicMp3;
}

/** Where and how songs are saved as MP3 files. */
export interface MusicMp3 {
  /** "" = Music\\League Companion. */
  folder: string;
  /** kbit/s: 128, 192 or 320. */
  quality: number;
}

/** The queue of songs being saved as MP3 (one at a time). */
export interface MusicSaveStatus {
  current: MusicTrack | null;
  /** 0 = downloading, 1 = making the MP3. */
  step: number;
  /** 0..1 of the step. */
  share: number;
  queued: number;
  queue: string[];
  done: number;
  failed: number;
  failedIds: string[];
  running: boolean;
  error: string;
  folder: string;
}

export interface OverlayState {
  design: string;
  opacity: number;
  /** Unlocked: it can be dragged and its buttons work. */
  unlocked: boolean;
}

/** Cover picture of a YouTube song: "hi" = largest, "lo" = 320×180. */
/** A playlist's own cover picture (see `MusicPlaylist.cover`). */
export function playlistCover(name: string): string {
  return `http://lamusic.localhost/cover/${encodeURIComponent(name)}`;
}

export const musicCover = (id: string, size: "hi" | "lo"): string =>
  "__TAURI_INTERNALS__" in window
    ? `http://lamusic.localhost/thumb/${id}/${size}`
    : `https://i.ytimg.com/vi/${id}/${size === "hi" ? "maxresdefault" : "mqdefault"}.jpg`;


/** Tauri rejects with the command's `Err(AppError)`; normalize to ApiError. */
async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      const payload = error as ErrorPayload;
      throw new ApiError(payload.code, payload.detail);
    }
    throw new ApiError("unknown", String(error));
  }
}

/** A command whose payload is raw bytes, with small values in headers (percent-encoded). */
async function callBytes<T>(command: string, bytes: Uint8Array, headers: Record<string, string> = {}): Promise<T> {
  const encoded = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, encodeURIComponent(value)]));
  try {
    return await invoke<T>(command, bytes, { headers: encoded });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw new ApiError((error as ErrorPayload).code, (error as ErrorPayload).detail);
    throw new ApiError("unknown", String(error));
  }
}

export const api = {
  bootstrap: () => call<Bootstrap>("bootstrap"),
  appReady: () => call<boolean>("app_ready"),
  /** True when League is installed and its pointer art can be read (the League cursors). */
  cursorsAvailable: () => call<boolean>("cursors_available"),
  listAccounts: () => call<AccountView[]>("list_accounts"),
  addAccount: (input: NewAccount) => call<AccountView>("add_account", { input }),
  multiAdd: (text: string, region: string, locale: string | null) =>
    call<BulkAddResult>("multi_add", { text, region, locale }),
  /** `input.password` left undefined keeps the stored credential. */
  updateAccount: (key: Key, input: UpdateAccount) =>
    call<AccountView>("update_account", { key, input }),
  deleteAccount: (key: Key) => call<void>("delete_account", { key }),
  refreshRanks: (force = false) => call<number>("refresh_ranks", { force }),
  copyAccountId: (key: Key) => call<void>("copy_account_id", { key }),
  copyPassword: (key: Key) => call<number>("copy_password", { key }),
  /** `launchBanned` launches the game even if Riot reports a League ban. */
  login: (key: Key, tft: boolean, closeRunning: boolean, launchBanned: boolean) =>
    call<LoginResult>("login", { key, tft, closeRunning, launchBanned }),
  cancelLogin: () => call<void>("cancel_login"),
  gameStatus: (key: Key) => call<GameStatus>("game_status", { key }),
  updateStatus: () => call<UpdateStatus>("update_status"),
  checkUpdate: () => call<UpdateStatus>("check_update"),
  /** No login, rank refresh or match in progress. */
  updateIdle: () => call<boolean>("update_idle"),
  restartToUpdate: () => call<void>("restart_to_update"),
  openRelease: (url: string) => call<void>("open_release", { url }),
  showModelViewer: (skinId: number, chroma: number | null, x: number, y: number, width: number, height: number) =>
    call<void>("show_model_viewer", { skinId, chroma, x, y, width, height }),
  placeModelViewer: (x: number, y: number, width: number, height: number) => call<void>("place_model_viewer", { x, y, width, height }),
  closeModelViewer: () => call<void>("close_model_viewer"),
  championSkins: (championId: number) => call<SkinInfo[]>("champion_skins", { championId }),
  collectionView: () => call<CollectionView>("collection_view"),
  wishlistList: () => call<Wish[]>("wishlist_list"),
  wishlistSet: (skinId: number, accounts: string[]) => call<Wish[]>("wishlist_set", { skinId, accounts }),
  wishlistRemove: (skinId: number) => call<Wish[]>("wishlist_remove", { skinId }),
  skinSearch: (query: string) => call<{ ready: boolean; skins: SkinEntry[] }>("skin_search", { query }),
  replaysList: () => call<ReplaysView>("replays_list"),
  replaySetKeep: (keep: boolean) => call<void>("replay_set_keep", { keep }),
  replayKeep: () => call<boolean>("replay_keep"),
  replayWatch: (name: string) => call<void>("replay_watch", { name }),
  replayDelete: (name: string) => call<boolean>("replay_delete", { name }),
  replayOpenFolder: (name: string | null) => call<void>("replay_open_folder", { name }),
  replayPlayback: () => call<ReplayPlayback | null>("replay_playback"),
  replayControl: (change: { time?: number; paused?: boolean; speed?: number }) =>
    call<ReplayPlayback | null>("replay_control", { time: change.time ?? null, paused: change.paused ?? null, speed: change.speed ?? null }),
  replayInterface: (visible: boolean) => call<boolean>("replay_interface", { visible }),
  patchNotesList: (locale: string, refresh = false) => call<PatchList>("patch_notes_list", { locale, refresh }),
  patchNotes: (locale: string, slug: string, refresh = false) => call<PatchNotes>("patch_notes", { locale, slug, refresh }),
  /** `topic`: "all", "champion", "item" or "other". */
  /** `modes`: "rift", "aram", "mayhem", "arena", "other"; empty = all. A query ending with "?" is read as a question. */
  patchNotesSearch: (locale: string, query: string, topic: string, modes: string[]) => call<PatchSearch>("patch_notes_search", { locale, query, topic, modes }),
  /** Download the notes missing on disk in the background (`count` newest, 0 = all). */
  patchNotesDownload: (locale: string, count: number) => call<boolean>("patch_notes_download", { locale, count }),
  patchNotesCancel: () => call<void>("patch_notes_cancel"),
  openPatchNotes: (locale: string, slug: string) => call<void>("open_patch_notes", { locale, slug }),
  /** Save a report image (PNG or JPEG bytes) into Pictures\\League Companion; returns the file's path. */
  saveReportImage: async (bytes: Uint8Array, name: string): Promise<string> => {
    try {
      return await invoke<string>("save_report_image", bytes, { headers: { "x-name": encodeURIComponent(name) } });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) throw new ApiError((error as ErrorPayload).code, (error as ErrorPayload).detail);
      throw new ApiError("unknown", String(error));
    }
  },
  showReportImage: (path: string) => call<void>("show_report_image", { path }),
  /** The week's figures of one account, or of all of them (null). */
  weeklyRecap: (key: Key | null, period: RecapPeriod) => call<Recap>("weekly_recap", { accountId: key?.accountId ?? null, region: key?.region ?? null, period }),
  /** Put a picture on the clipboard as a file. */
  copyReportImage: (bytes: Uint8Array) => callBytes<void>("copy_report_image", bytes),
  postReportImage: (bytes: Uint8Array, ids: string[], message: string) => callBytes<{ name: string; error: string | null }[]>("post_report_image", bytes, { "x-ids": ids.join(","), "x-message": message }),
  notesList: () => call<Note[]>("notes_list"),
  /** An empty text removes the note. Returns every note. */
  notesSave: (champion: number, versus: number, lane: string, text: string) => call<Note[]>("notes_save", { champion, versus, lane, text }),
  /** `champions`: those whose name matches the query. */
  notesSearch: (query: string, champions: number[]) => call<Note[]>("notes_search", { query, champions }),
  getSettings: () => call<Settings>("get_settings"),
  updateSettings: (input: SettingsInput) => call<Settings>("update_settings", { input }),
  /** Which accounts need a game and what was played today (read from the disk). */
  dailyBoard: () => call<DailyBoard>("daily_board"),
  /** Accounts that use the same password, as groups; never the passwords. */
  sharedPasswords: () => call<Key[][]>("shared_passwords"),
  setAccountTags: (key: Key, tags: string[]) => call<AccountView>("set_account_tags", { key, tags }),
  /** Durable copy of the interface language, for when the webview cache is lost. */
  setUiLanguage: (language: string) => call<void>("set_ui_language", { language }),
  exportData: (title: string) => call<string | null>("export_data", { title }),
  importData: (title: string) => call<BatchResult | null>("import_data", { title }),
  openProfile: (key: Key, tft: boolean) => call<void>("open_profile", { key, tft }),
  openLogsFolder: () => call<void>("open_logs_folder"),
  /** Opens ABC's Bilibili page, where the zh-cn-home-locale plugin lives. */
  openHomeFixAuthor: () => call<void>("open_home_fix_author"),
  /** Opens Pengu Loader's site; the plugin needs it installed. */
  openPenguLoader: () => call<void>("open_pengu_loader"),
  getProfile: (key: Key) => call<ProfileView>("get_profile", { key }),
  /** Needs the League client open and signed in as this account. */
  syncProfile: (key: Key) => call<ProfileView>("sync_profile", { key }),
  /** Reads the season's LP graph and match list from OP.GG (at most every 6 h
   * unless `force`). True when something new was stored. */
  syncOpggHistory: (key: Key, force = false) => call<boolean>("sync_opgg_history", { key, force }),
  archiveInsights: (key: Key, period: string) =>
    call<{ insights: HistoryInsights; backfill: BackfillState }>("archive_insights", { key, period, offset: -new Date().getTimezoneOffset() }),
  fullHistoryStart: (key: Key) => call<BackfillState>("full_history_start", { key }),
  fullHistoryStop: (key: Key) => call<boolean>("full_history_stop", { key }),
  skinIndex: () => call<SkinOwner[]>("skin_index"),
  champSelectState: () => call<ChampSelect>("champ_select_state"),
  buildPrefs: () => call<BuildPrefs>("build_prefs"),
  setBuildPrefs: (prefs: BuildPrefs) => call<BuildPrefs>("set_build_prefs", { prefs }),
  buildAssets: () => call<GameAssets>("build_assets"),
  /** OP.GG's statistics plus one build to follow against these enemies. */
  championBuild: (championId: number, mode: BuildMode, position: string, target: number, threats: Threats, selection: BuildSelection) =>
    call<ChampionBuild>("champion_build", { championId, mode, position, target, threats, selection }),
  buildPlan: (championId: number, mode: BuildMode, position: string, target: number, threats: Threats, selection: BuildSelection) =>
    call<FinalBuild>("build_plan", { championId, mode, position, target, threats, selection }),
  /** Lane tier list, or in ARAM the ARAM list (only those champions when `only` is not empty). */
  laneSuggestions: (position: string, mode: BuildMode = "ranked", only: number[] = []) => call<Suggestion[]>("lane_suggestions", { position, mode, only }),
  liveGameState: () => call<LiveGame | null>("live_game_state"),
  /** Live numbers for everyone (local only); null before the match starts. */
  liveStats: () => call<LiveStats | null>("live_stats"),
  musicPrefs: () => call<MusicPrefs>("music_prefs"),
  setMusicPrefs: (prefs: Omit<MusicPrefs, "mp3">) => call<MusicPrefs>("set_music_prefs", { prefs }),
  /** Songs into the MP3 queue; `album` = the playlist (its own folder), "" = the main folder. */
  musicSave: (tracks: MusicTrack[], album: string) => call<MusicSaveStatus>("music_save", { tracks, album }),
  musicSaveStatus: () => call<MusicSaveStatus>("music_save_status"),
  musicSaveCancel: () => call<void>("music_save_cancel"),
  /** Ids of these songs that already have an MP3 file. */
  musicSaved: (tracks: MusicTrack[], album: string) => call<string[]>("music_saved", { tracks, album }),
  setMusicMp3: (folder: string, quality: number) => call<MusicPrefs>("set_music_mp3", { folder, quality }),
  musicMp3Root: () => call<string>("music_mp3_root"),
  pickMusicFolder: (title: string) => call<string | null>("pick_music_folder", { title }),
  openMusicFolder: (album: string) => call<void>("open_music_folder", { album }),
  overlayState: () => call<OverlayState>("overlay_state"),
  overlayDrag: (phase: "start" | "move" | "end", dx: number, dy: number) => call<void>("overlay_drag", { phase, dx, dy }),
  gameOverlayPrefs: () => call<GameOverlayPrefs>("game_overlay_prefs"),
  /** Only the fields given change (the switch and the keys); styles, profiles and places are never touched. */
  setGameOverlayGeneral: (general: Partial<Pick<GameOverlayPrefs, "enabled" | "keyShow" | "keyInteract" | "hold" | "lookUp">>) => call<GameOverlayPrefs>("set_game_overlay_general", { general }),
  /** One stage's look; its saved places stay as they are. */
  setGameOverlayStage: (profile: OverlayProfileName, stage: OverlayStageName, config: OverlayStage) => call<GameOverlayPrefs>("set_game_overlay_stage", { profile, stage, config }),
  setGameOverlayPositions: (profile: OverlayProfileName, stage: OverlayStageName, positions: OverlayPositions) => call<GameOverlayPrefs>("set_game_overlay_positions", { profile, stage, positions }),
  gameOverlayMonitors: () => call<OverlayMonitor[]>("game_overlay_monitors"),
  gameOverlayPlaceInfo: () => call<OverlayPlaceInfo | null>("game_overlay_place_info"),
  gameOverlayPlaceOpen: (profile: OverlayProfileName, stage: OverlayStageName, monitor: string) => call<void>("game_overlay_place_open", { profile, stage, monitor }),
  gameOverlayPlaceClose: () => call<void>("game_overlay_place_close"),
  gameOverlayBackground: () => call<OverlayBackground>("game_overlay_background"),
  gameOverlayBackgroundChoose: (title: string) => call<OverlayBackground | null>("game_overlay_background_choose", { title }),
  gameOverlayBackgroundClear: () => call<OverlayBackground>("game_overlay_background_clear"),
  gameOverlayState: () => call<GameOverlayState>("game_overlay_state"),
  gameOverlayData: () => call<GameOverlayData | null>("game_overlay_data"),
  gameOverlayFit: (width: number, height: number) => call<void>("game_overlay_fit", { width, height }),
  gameOverlayTimers: () => call<Record<string, number>>("game_overlay_timers"),
  /** `base` is the spell's cooldown and `haste` the player's summoner spell haste; Rust takes off the head start. */
  gameOverlaySpellClick: (key: string, base: number, haste: number) => call<Record<string, number>>("game_overlay_spell_click", { key, base, haste }),
  /** Marks (or unmarks) that a player has a rune that shortens summoner spell cooldowns, for this game. */
  gameOverlayHasteMark: (key: string) => call<Record<string, number>>("game_overlay_haste_mark", { key }),
  gameOverlaySpellZones: (zones: number[][]) => call<void>("game_overlay_spell_zones", { zones }),
  gameOverlayDrag: (phase: "start" | "move" | "end", dx: number, dy: number) => call<void>("game_overlay_drag", { phase, dx, dy }),
  championSummary: () => call<{ id: number; name: string; alias: string }[]>("champion_summary"),
  gameOverlayUnlock: (unlocked: boolean, profile?: OverlayProfileName, stage?: OverlayStageName) => call<void>("game_overlay_unlock", { unlocked, profile, stage }),
  gameOverlayReset: (profile: OverlayProfileName, stage?: OverlayStageName) => call<GameOverlayPrefs>("game_overlay_reset", { profile, stage }),
  gameOverlayProfile: (profile: OverlayProfileName, action: "copy" | "reset") => call<GameOverlayPrefs>("game_overlay_profile", { profile, action }),
  overlayUnlock: (unlocked: boolean) => call<void>("overlay_unlock", { unlocked }),
  overlayReset: () => call<void>("overlay_reset"),
  musicLibrary: () => call<MusicLibrary>("music_library"),
  musicCreatePlaylist: (name: string) => call<MusicLibrary>("music_create_playlist", { name }),
  musicRenamePlaylist: (id: string, name: string) => call<MusicLibrary>("music_rename_playlist", { id, name }),
  musicDeletePlaylist: (id: string) => call<MusicLibrary>("music_delete_playlist", { id }),
  musicSetCover: (id: string, title: string) => call<MusicLibrary | null>("music_set_cover", { id, title }),
  musicClearCover: (id: string) => call<MusicLibrary>("music_clear_cover", { id }),
  musicImportPlaylist: (link: string, name?: string) => call<MusicImported>("music_import_playlist", { link, name: name ?? null }),
  musicAddList: (id: string, input: string) =>
    call<{ library: MusicLibrary; added: number; missed: string[] }>("music_add_list", { id, input }),
  musicSyncPlaylist: (id: string) => call<MusicImported>("music_sync_playlist", { id }),
  musicAddLinks: (id: string, input: string) => call<{ library: MusicLibrary; added: number }>("music_add_links", { id, input }),
  musicAddTracks: (id: string, tracks: MusicTrack[]) => call<MusicLibrary>("music_add_tracks", { id, tracks }),
  musicRemoveTrack: (id: string, index: number) => call<MusicLibrary>("music_remove_track", { id, index }),
  musicMoveTrack: (id: string, from: number, to: number) => call<MusicLibrary>("music_move_track", { id, from, to }),
  musicSearch: (query: string) => call<MusicTrack[]>("music_search", { query }),
  musicCache: () => call<{ bytes: number; pictures: number }>("music_cache"),
  musicClearCache: () => call<{ bytes: number; pictures: number }>("music_clear_cache"),
  musicSetDuration: (id: string, seconds: number) => call<void>("music_set_duration", { id, seconds }),
  musicWave: (on: boolean) => call<void>("music_wave", { on }),
  musicNowPlaying: (now: MusicNow | null) => call<void>("music_now_playing", { now }),
  musicNow: () => call<MusicNow | null>("music_now"),
  musicSettled: () => call<void>("music_settled"),
  musicTray: (action: "toggle" | "next" | "previous" | "mute" | "open" | "quit" | "close" | `volume:${number}`) => call<void>("music_tray", { action }),
  recorderPrefs: () => call<RecorderPrefsView>("recorder_prefs"),
  setRecorderPrefs: (prefs: RecorderPrefs) => call<RecorderPrefsView>("set_recorder_prefs", { prefs }),
  convertInfo: () => call<ConvertStatus>("convert_info"),
  /** A clip of the game's kills, multikills, aces and objectives. */
  saveHighlights: (path: string) => call<Recording>("save_highlights", { path }),
  /** Decay countdowns (Diamond and above) from the last snapshots. */
  decayIndex: () => call<DecayInfo[]>("decay_index"),
  /** Every account at a glance; times are Unix ms (local midnight, a week back, pool start). */
  accountsOverview: (dayStart: number, weekStart: number, poolSince: number) => call<Overview>("accounts_overview", { dayStart, weekStart, poolSince }),
  backupPrefs: () => call<BackupView>("backup_prefs"),
  setBackupPrefs: (enabled: boolean, folder: string, everyDays: number, keep: number) => call<BackupView>("set_backup_prefs", { enabled, folder, everyDays, keep }),
  setBackupPassphrase: (passphrase: string) => call<BackupView>("set_backup_passphrase", { passphrase }),
  pickBackupFolder: (title: string) => call<string | null>("pick_backup_folder", { title }),
  /** Writes a backup now; the file's path. */
  backupNow: () => call<string>("backup_now"),
  restoreBackup: (path: string, passphrase: string) => call<BatchResult>("restore_backup", { path, passphrase }),
  remoteInfo: () => call<RemoteView>("remote_info"),
  setRemoteEnabled: (enabled: boolean) => call<RemoteView>("set_remote_enabled", { enabled }),
  /** A new PIN; `forget` also unpairs every phone. */
  remoteReset: (forget: boolean) => call<RemoteView>("remote_reset", { forget }),
  /** Keep the phone page reachable for some minutes outside champ select. */
  remoteOpen: (minutes: number) => call<RemoteView>("remote_open", { minutes }),
  /** Opens the page and checks from this PC that it answers and that the name is found. */
  remoteTest: () => call<{ page: boolean; name: boolean; view: RemoteView }>("remote_test"),
  setRemoteTexts: (texts: Record<string, string>) => call<void>("set_remote_texts", { texts }),
  autoAcceptPrefs: () => call<AutoAcceptPrefs>("auto_accept_prefs"),
  setAutoAcceptPrefs: (enabled: boolean, delaySeconds: number) => call<AutoAcceptPrefs>("set_auto_accept_prefs", { enabled, delaySeconds }),
  notifyPrefs: () => call<NotifyView>("notify_prefs"),
  setNotifyPrefs: (view: NotifyView) => call<NotifyView>("set_notify_prefs", { view }),
  /** The notification texts in the interface language. */
  setNotifyTexts: (texts: Record<string, string>) => call<void>("set_notify_texts", { texts }),
  testNotification: () => call<void>("test_notification"),
  setRecordingNotes: (path: string, notes: RecordingNote[]) => call<RecordingNote[]>("set_recording_notes", { path, notes }),
  setRecordingLocked: (path: string, locked: boolean) => call<boolean>("set_recording_locked", { path, locked }),
  /** All recordings not in AV1 yet, or only `paths`. */
  startConvert: (paths: string[] | null = null) => call<ConvertStatus>("start_convert", { paths }),
  stopConvert: () => call<void>("stop_convert"),
  pickRecordingsFolder: (title: string) => call<string | null>("pick_recordings_folder", { title }),
  setMicGate: (device: string, gate: GateSettings) => call<GateSettings>("set_mic_gate", { device, gate }),
  /** The microphone recorded (empty = Windows' default communication device), saved at once. */
  setMicDevice: (device: string) => call<void>("set_mic_device", { device }),
  /** Listen to a microphone through the gate (`events.onMicGateLevel`); stops without a ping for 6 s. */
  startMicMonitor: (id: string, listen: boolean) => call<void>("start_mic_monitor", { id, listen }),
  micMonitorPing: (listen: boolean) => call<void>("mic_monitor_ping", { listen }),
  stopMicMonitor: () => call<void>("stop_mic_monitor"),
  /** Saves only the recordings folder, at once. */
  setRecordingsFolder: (folder: string) => call<RecorderPrefsView>("set_recordings_folder", { folder }),
  /** What moving the recordings of `from` into the folder in use would involve. */
  surveyRecordingsMove: (from: string) => call<MoveSurvey>("survey_recordings_move", { from }),
  startRecordingsMove: (from: string) => call<MoveStatus>("start_recordings_move", { from }),
  stopRecordingsMove: () => call<void>("stop_recordings_move"),
  recordingsMoveStatus: () => call<MoveStatus>("recordings_move_status"),
  recorderStatus: () => call<RecorderStatus>("recorder_status"),
  microphones: () => call<{ id: string; name: string; console: boolean; communications: boolean }[]>("microphones"),
  /** Loudest level (0..1) the microphone hears in 2 s. */
  microphoneLevel: (id: string) => call<number>("microphone_level", { id }),
  recordings: () => call<RecordingsView>("recordings"),
  deleteRecording: (path: string) => call<void>("delete_recording", { path }),
  /** `folder`: a folder inside the recordings folder (e.g. "Share Lock#EUW/Clips"), when no `path`. */
  openRecordingsFolder: (path: string | null, folder: string | null = null) => call<void>("open_recordings_folder", { path, folder }),
  /** `parts`: [start, end] seconds, joined into one clip with plain cuts. */
  /** `mode`: "fast" (stream copy), "exact" (re-encoded), "discord" (re-encoded under 9.5 MB). */
  /** `sounds`: the sources to keep ("game", "pc", "mic", "discord"); undefined = all. */
  /** `gains`: level per source (1 = as recorded, up to 3). */
  /** `crop`: [x, y, width, height] of the picture to keep, as fractions; undefined = all. */
  saveClip: (path: string, parts: [number, number][], mode: "fast" | "exact" | "discord", name: string, sounds?: string[], gains?: Record<string, number>, crop?: [number, number, number, number]) =>
    call<Recording>("save_clip", { path, parts, mode, name, sounds: sounds ?? null, gains: gains ?? null, crop: crop ?? null }),
  /** Each sound source of a recording as its own file (split the first time). */
  /** End-of-game details saved with a game recording; read from the League client first when `fetch`. */
  /** Post-game review of a game recording; null without its end-of-game details. */
  recordingReview: (path: string) => call<GameReview | null>("recording_review", { path }),
  matchReview: (gameId: number, championId: number, kills: number, deaths: number, assists: number) =>
    call<GameReview | null>("match_review", { gameId, championId, kills, deaths, assists }),
  /** Who the enemies were in each recording with saved details (for the search). */
  recordingsIndex: () => call<RecordingFound[]>("recordings_index"),
  recordingsStorage: (offsetMinutes: number) => call<StorageReport>("recordings_storage", { offsetMinutes }),
  /** Runs the keeping rules now; how many recordings were deleted. */
  recordingsCleanUp: () => call<number>("recordings_clean_up"),
  matchDetails: (gameId: number, championId: number, kills: number, deaths: number, assists: number) =>
    call<import("./gameinfo").GameDetails>("match_details", { gameId, championId, kills, deaths, assists }),
  teamViews: (path: string) => call<TeamVideo[]>("team_views", { path }),
  teamImport: (title: string) => call<number>("team_import", { title }),
  teamRemove: (path: string) => call<void>("team_remove", { path }),
  recordingGame: (path: string, fetch: boolean) => call<import("./gameinfo").GameDetails | null>("recording_game", { path, fetch }),
  recordingLive: (path: string) => call<import("./broadcast").LiveLog | null>("recording_live", { path }),
  recordingWaves: (path: string) => call<Waves>("recording_waves", { path }),
  /** Discord webhooks (named channels); `hint` is the end of the address. */
  discordWebhooks: () => call<DiscordWebhook[]>("discord_webhooks"),
  addDiscordWebhook: (name: string, url: string) => call<DiscordWebhook[]>("add_discord_webhook", { name, url }),
  renameDiscordWebhook: (id: string, name: string) => call<DiscordWebhook[]>("rename_discord_webhook", { id, name }),
  removeDiscordWebhook: (id: string) => call<DiscordWebhook[]>("remove_discord_webhook", { id }),
  /** Post a clip with a message to the chosen webhooks; one result per channel. */
  postToDiscord: (path: string, ids: string[], message: string) => call<{ name: string; error: string | null }[]>("post_to_discord", { path, ids, message }),
  /** True when this build can connect channels through Discord's own page. */
  discordConnectReady: () => call<boolean>("discord_connect_ready"),
  /** Open Discord's page in the browser and wait (up to 5 min) for a channel to be picked. */
  discordConnect: (texts: DiscordPageTexts) => call<DiscordConnectResult>("discord_connect", { texts }),
  discordConnectCancel: () => call<void>("discord_connect_cancel"),
  discordConnectReopen: () => call<void>("discord_connect_reopen"),
  /** Put a clip's file on the clipboard (paste it in Discord); returns its size in bytes. */
  copyClipFile: (path: string) => call<number>("copy_clip_file", { path }),
  /** Rename a recording; returns its new path. */
  renameRecording: (path: string, name: string) => call<string>("rename_recording", { path, name }),
  recordingSoundTracks: (path: string) => call<{ label: string; path: string }[]>("recording_sound_tracks", { path }),
  /** Puts the chosen parts of the build into the League client. */
  applyBuild: (request: ApplyRequest) => call<ApplyResult>("apply_build", { request }),
  /** The recent pro games on a champion (OP.GG's esports site), `position` empty for every lane. */
  proBuilds: (championId: number, region: string, position: string) => call<ProList>("pro_builds", { championId, region, position }),
  /** One pro game's rune page, item order and skill order. */
  proDetail: (game: ProGame) => call<ProDetail>("pro_detail", { game }),
  applyProBuild: (request: ProApplyRequest) => call<ApplyResult>("apply_pro_build", { request }),
  /** The build picked by hand last time for `champion:lane:mode`, or null. */
  lastPickGet: (key: string) => call<LastPick | null>("last_pick_get", { key }),
  lastPickSet: (key: string, pick: Omit<LastPick, "at">) => call<LastPick | null>("last_pick_set", { key, pick: { ...pick, at: 0 } }),
  sessionStatus: () => call<SessionStatus>("session_status"),
  gameSettings: () => call<GameSettingsView>("game_settings"),
  /** Writes the values, then locks the file again when `lock` is set. */
  applyGameSettings: (changes: GameSettingsChange[], lock: boolean) => call<GameSettingsView>("apply_game_settings", { changes, lock }),
  lockGameSettings: (locked: boolean) => call<GameSettingsView>("lock_game_settings", { locked }),
  lockLocalGameSettings: (locked: boolean) => call<GameSettingsView>("lock_local_game_settings", { locked }),
  lockClientSettings: (locked: boolean) => call<GameSettingsView>("lock_client_settings", { locked }),
  restoreGameSettings: () => call<GameSettingsView>("restore_game_settings"),
  openGameSettingsFolder: () => call<void>("open_game_settings_folder"),
};

// ---------------------------------------------------------------- champ select builds

export type BuildMode = "ranked" | "aram" | "mayhem";

export interface ChampSelect {
  active: boolean;
  championId: number;
  locked: boolean;
  /** OP.GG lane (`top`, `jungle`, `mid`, `adc`, `support`) or empty. */
  position: string;
  /** Null for modes without OP.GG builds (Arena, rotating modes). */
  mode: BuildMode | null;
  queueId: number;
  /** Enemy champions shown so far. */
  enemies: number[];
  /** The enemy picked for the player's lane, 0 when not known yet. */
  opponent: number;
  /** ARAM: Mayhem (its own item and augment pages, no runes). */
  mayhem: boolean;
  /** ARAM: the champions on the bench. */
  bench: number[];
  /** ARAM: Mayhem: the champions offered to pick from. */
  choices: number[];
  /** ARAM: rerolls left. */
  rerolls: number;
  /** Your team's slots: the pick and the assigned lane (nothing else about a teammate is read here). */
  allies: PickSlot[];
}

export interface PickSlot {
  championId: number;
  position: string;
  isMe: boolean;
}

/** The enemy team: how many deal magic or physical damage, tank, or heal. */
export interface Threats {
  magic: number;
  physical: number;
  tanks: number;
  healers: number;
}

export interface Suggestion {
  championId: number;
  tier: number;
  rank: number;
  games: number;
  winRate: number;
  pickRate: number;
}

/** Which start, core and boots the player picked (indexes into OP.GG's lists). */
export interface BuildSelection {
  starter: number;
  core: number;
  boots: number;
}

/** One build to follow: start, core in order, six items, situational items, boots. */
export interface FinalBuild {
  starter: number[];
  core: number[];
  order: number[];
  situational: number[];
  boots: number[];
  adapted: { item: number; reason: "magicResist" | "armor" | "antiHeal" }[];
}

export interface BuildPrefs {
  experimental: boolean;
  openOnChampSelect: boolean;
  autoRunes: boolean;
  autoSpells: boolean;
  autoItems: boolean;
}

/** A build the player picked by hand (kept per champion, lane and mode). */
export interface LastPick {
  /** Milliseconds since 1970, set by the app. */
  at: number;
  source: "builds" | "pro";
  rune: { primaryStyle: number; subStyle: number; perks: number[] } | null;
  spells: number[];
  starter: number[];
  core: number[];
  boots: number[];
  /** The pro game (only for `pro`). */
  game: ProGame | null;
}

export interface QueueRank {
  tier: string;
  division: string;
  lp: number;
  wins: number;
  losses: number;
}

export interface LivePlayer {
  gameName: string;
  tagLine: string;
  championId: number;
  team: number;
  isMe: boolean;
  position: string;
  solo: QueueRank | null;
  flex: QueueRank | null;
  previousTier: string;
  recentGames: number;
  recentWins: number;
  championGames: number;
  championWins: number;
  unknown: boolean;
  /** Mastery on the champion played now (the League client's own list). */
  masteryLevel: number;
  masteryPoints: number;
  /** The champion's damage type from the client's game data (`physical`, `magic`, `mixed`, or empty). */
  damageType: string;
  /** 1 (little) to 3 (a lot) of the team's damage. */
  damageWeight: number;
  spell1Id: number;
  spell2Id: number;
  /** Players of a team with the same number queued together (the session's party number), 0 when unknown. */
  party: number;
  /** The champions with the most mastery points, most first (at most three). */
  topChampions: number[];
  /** Where Riot's live list has the player within the team (0 first), null until that list could be read. */
  slot: number | null;
}

/** One player's live numbers from Riot's Live Client Data API. */
export interface LiveStatsPlayer {
  gameName: string;
  tagLine: string;
  champion: string;
  /** 1 = blue side, 2 = red side. */
  team: number;
  position: string;
  level: number;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  vision: number;
  items: number[];
  dead: boolean;
  respawn: number;
  /** Computer-controlled champion (custom game, Practice Tool). */
  bot: boolean;
  /** Rune trees (primary, secondary) from Riot's live list: known for everyone. */
  runeStyles: number[];
  /** Every rune: known only for the player at the keyboard, empty for the rest. */
  perks: number[];
}

/** One player of the game once: side and live numbers from Riot's live list, rank and mastery from the client. */
export interface RosterPlayer {
  team: number;
  isMe: boolean;
  bot: boolean;
  gameName: string;
  tagLine: string;
  championId: number;
  champion: string;
  rank: LivePlayer | null;
  stats: LiveStatsPlayer | null;
}

export interface Roster {
  myTeam: number;
  players: RosterPlayer[];
  stale: boolean;
}

export interface LiveStats {
  gameTime: number;
  players: LiveStatsPlayer[];
  /** [blue, red] */
  dragons: [number, number];
  barons: [number, number];
  heralds: [number, number];
  towers: [number, number];
  inhibitors: [number, number];
  roster: Roster;
}

export type OverlayProfileName = "default" | "ranked" | "normal" | "aram" | "other";
export type OverlayStageName = "loading" | "ingame";
export type OverlayStyle = "table" | "rows" | "cards" | "text";
export type OverlayPanel = "all" | "allies" | "enemies";

/** One stage of a profile: the loading screen, or the game. */
export interface OverlayStage {
  enabled: boolean;
  style: OverlayStyle;
  opacity: number;
  scale: number;
  teamColour: boolean;
  /** One panel, a panel per team, or (loading screen only) a block on each player's loading card. */
  layout: "combined" | "split" | "cards";
  teams: "both" | "allies" | "enemies";
  /** Shown player columns, in order. */
  columns: string[];
  sections: string[];
  /** Saved places: fractions (0..1) of the game's area. */
  positions: OverlayPositions;
  /** Where the loading screen's champion cards are (an estimate the user can adjust). */
  card: OverlayCard;
  /** In game only: a click on a player's summoner spell icon counts its cooldown, another click stops it. */
  spellTimers: boolean;
  /** Seconds taken off a spell timer when it starts, 0 to 10. */
  spellHeadStart: number;
}

export interface OverlayCard {
  /** Offset of the cards, percent of the 16:9 picture's width / height. */
  dx: number;
  dy: number;
  /** A card's width, the space between cards, the space between the rows (percent of the picture). */
  width: number;
  gap: number;
  rowGap: number;
  /** The blue team (the game's team 1) is the top row, whichever side you are on. */
  blueTop: boolean;
  /** Where a team's blocks sit on its row of cards (per card layout). */
  anchorAllies: CardAnchor;
  anchorEnemies: CardAnchor;
  /** The players' order on the loading screen: Riot's live list (`auto`), as the client lists them, by role, or reversed. */
  order: "auto" | "lobby" | "role" | "reverse";
}

export type CardAnchor = "above" | "top" | "bottom" | "below";

/** The names a place is saved under: a window's name, or `cards-...` for the per card layout. */
export type OverlayPlace = OverlayPanel | "cards-allies" | "cards-enemies";
export type OverlayPositions = Partial<Record<OverlayPlace, { x: number; y: number }>>;

export interface OverlayMonitor {
  id: string;
  name: string;
  x: number;
  y: number;
  /** Physical pixels. */
  width: number;
  height: number;
  /** Physical pixels per CSS pixel. */
  scale: number;
  primary: boolean;
}

export interface OverlayPlaceInfo {
  profile: OverlayProfileName;
  stage: OverlayStageName;
  config: OverlayStage;
  monitor: OverlayMonitor;
}

export interface OverlayBackground {
  exists: boolean;
  version: number;
}

export interface OverlayProfile {
  loading: OverlayStage;
  ingame: OverlayStage;
}

/** The game overlay's settings (Settings > Experimental): a default profile and optional ones per match type. */
export interface GameOverlayPrefs {
  enabled: boolean;
  keyShow: string;
  keyInteract: string;
  hold: boolean;
  /** Looks up the other players' season records online (OP.GG's page head) for the losses the client lacks. */
  lookUp: boolean;
  default: OverlayProfile;
  ranked: OverlayProfile | null;
  normal: OverlayProfile | null;
  aram: OverlayProfile | null;
  other: OverlayProfile | null;
}

export interface GameOverlayState {
  enabled: boolean;
  /** Loading screen (true) or game (false). */
  loading: boolean;
  profile: OverlayProfileName;
  /** The settings in use right now. */
  config: OverlayStage;
  panels: OverlayPanel[];
  unlocked: boolean;
  inGame: boolean;
  shown: boolean;
  /** The game's area in physical pixels (width, height). */
  area: [number, number];
}

/** What the overlay draws: the game's players and the live numbers (null outside a match). */
export interface GameOverlayData {
  game: LiveGame | null;
  stats: LiveStats | null;
}

export interface LiveGame {
  gameId: number;
  queueId: number;
  gameMode: string;
  myTeam: number;
  players: LivePlayer[];
}

export interface Rates {
  games: number;
  winRate: number;
  pickRate: number;
}

export interface RunePage extends Rates {
  primaryStyle: number;
  subStyle: number;
  perks: number[];
}

export interface IdSet extends Rates {
  ids: number[];
}

export interface BuildMatchup {
  championId: number;
  games: number;
  winRate: number;
}

export interface ChampionBuild {
  championId: number;
  /** The opposing champion the numbers are for, 0 for none. */
  target: number;
  matchup: BuildMatchup | null;
  mode: BuildMode;
  position: string;
  positions: { position: string; roleRate: number; winRate: number; games: number }[];
  tier: number | null;
  rank: number | null;
  winRate: number;
  pickRate: number;
  banRate: number;
  games: number;
  runePages: RunePage[];
  spells: IdSet[];
  starterItems: IdSet[];
  coreItems: IdSet[];
  boots: IdSet[];
  situational: IdSet[];
  skills: (Rates & { order: string[]; priority: string[] })[];
  weakAgainst: BuildMatchup[];
  strongAgainst: BuildMatchup[];
  /** Opponents with enough games, most played first. */
  opponents: BuildMatchup[];
  plan: FinalBuild;
  /** ARAM: Mayhem: augments, best first (empty elsewhere). */
  augments: Augment[];
  /** ARAM: Mayhem: where the items and augments come from ("OP.GG"); empty = the ARAM numbers were used. */
  source: string;
}

export interface Augment {
  id: number;
  name: string;
  rarity: "silver" | "gold" | "prismatic";
  /** 0 = OP, then 1 (best) to 5. */
  tier: number;
  /** OP.GG's performance score, 0..100. */
  performance: number;
  /** 0..1. */
  pickRate: number;
  /** `x-aug/<file>` for `gameImage`. */
  icon: string;
  description: string;
}

export interface Asset {
  name: string;
  icon: string;
  /** Items only. */
  price?: number;
  /** Runes: end-of-game lines ("Total Damage Dealt: @eogvar1@"). */
  stats?: string[];
  /** Summoner spells only: the cooldown in seconds the client lists. */
  cooldown?: number;
}

export interface GameAssets {
  perks: Record<string, Asset>;
  styles: Record<string, Asset & { slots: number[][] }>;
  items: Record<string, Asset>;
  spells: Record<string, Asset>;
  /** Items that give summoner spell haste (Ionian Boots of Lucidity ...): item id to the haste its text states. */
  summonerHaste?: Record<string, number>;
  /** Runes that give summoner spell haste (Cosmic Insight): rune id to the haste its text states. */
  runeHaste?: Record<string, number>;
  /** The rune trees that hold such a rune. */
  hasteTrees?: number[];
}

export interface ApplyRequest {
  championId: number;
  mode: BuildMode;
  position: string;
  target: number;
  runePage: number | null;
  runeName: string;
  spells: number | null;
  itemSet: {
    title: string;
    starter: string;
    core: string;
    finalBuild: string;
    situational: string;
    boots: string;
  } | null;
  selection: BuildSelection;
  threats: Threats;
}

export interface ApplyResult {
  runes: "saved" | "replacedCurrent" | null;
  spells: boolean;
  itemSet: boolean;
  errors: string[];
}

/** One game of a pro player, from OP.GG's esports site. */
export interface ProGame {
  gameId: string;
  createdAtMs: number;
  participantId: number;
  region: string;
  patch: string;
  lengthSecs: number;
  win: boolean;
  nickname: string;
  /** Empty for a pro playing on their own. */
  team: string;
  streamer: boolean;
  position: string;
  championId: number;
  level: number;
  spells: number[];
  keystone: number;
  primaryStyle: number;
  secondaryStyle: number;
  items: number[];
  trinket: number;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  csPerMin: number;
  killParticipation: number;
  opponent: { championId: number; kills: number; deaths: number; assists: number } | null;
}

export interface ProSummary {
  games: number;
  wins: number;
  winRate: number;
  kills: number;
  deaths: number;
  assists: number;
  kda: number;
  keystones: { id: number; count: number }[];
  items: { id: number; count: number }[];
  spells: number[];
  spellsCount: number;
}

export interface ProList {
  championId: number;
  region: string;
  position: string;
  games: ProGame[];
  summary: ProSummary | null;
  readAtMs: number;
}

export interface ProDetail {
  gameId: string;
  primaryStyle: number;
  subStyle: number;
  perks: number[];
  starter: number[];
  order: number[];
  skills: string[];
  priority: string[];
}

export interface ProApplyRequest {
  game: ProGame;
  runes: boolean;
  spells: boolean;
  items: boolean;
  runeName: string;
  itemSet: { title: string; starter: string; core: string; finalBuild: string; boots: string };
}

// ---------------------------------------------------------------- recorder

export type RecorderPreset = "light" | "balanced" | "high" | "custom";

export interface RecorderPrefs {
  enabled: boolean;
  /** Empty = the default folder (Videos\League Companion). */
  folder: string;
  preset: RecorderPreset;
  /** Custom quality: largest height (0 = window size), frames per second, Mbps. */
  height: number;
  fps: number;
  bitrate: number;
  encoder: "auto" | "software";
  capture: "window" | "screen";
  gameAudio: boolean;
  microphone: boolean;
  /** Discord's sound only (voice chat), as its own track. */
  discord: boolean;
  /** The music player's sound as its own track (only while the player is on). */
  music: boolean;
  /** Windows endpoint id of the microphone; "" = Windows' default communication device. */
  micDevice: string;
  /** 0 = no limit. */
  diskLimitGb: number;
  /** Start when a match is found (champ select), then follow into the game. */
  champSelect: boolean;
  /** After the game, keep recording the end-of-game screen until the player leaves it. */
  postGame: boolean;
  /** The mouse pointer is recorded. */
  cursor: boolean;
  /** Make a highlight reel clip after every recorded game. */
  autoHighlights: boolean;
  /** Team view: other recordings of the same game side by side. */
  teamView: boolean;
  /** Watch replay buttons (open a kept replay in League). */
  replayWatch: boolean;
  /** Video format: h264 plays everywhere, av1 is about half the size (GPUs with an AV1 encoder). */
  codec: "h264" | "av1";
  /** constant = always the preset's bitrate; variable = same quality, less when little moves. */
  rate: "constant" | "variable";
  /** One rule per mode group, most important first (the disk limit deletes from the end first). */
  modes: ModeRule[];
  /** Hotkey that bookmarks the moment while a game is recorded ("F8", "Ctrl+F8"); empty = off. */
  bookmarkKey: string;
  /** Seconds before and after the press that a bookmark clip keeps. */
  bookmarkBefore: number;
  bookmarkAfter: number;
  /** The Windows sound when a bookmark is taken. */
  bookmarkSound: boolean;
  /** "moments": after a game only the key moments are kept (one entry, several parts). */
  keep: "full" | "moments";
  /** Seconds kept before and after each moment, and before a multikill. */
  momentLead: number;
  momentTail: number;
  momentMultiLead: number;
  /** Noise gate of each microphone by Windows endpoint id (saved at once by the microphone window). */
  micGates: Record<string, GateSettings>;
}

export interface GateSettings {
  enabled: boolean;
  /** Opens above this level, dB (-80..0). */
  thresholdDb: number;
  holdMs: number;
  releaseMs: number;
}

/** The tuning window's microphone, 20 times a second: loudest input/output in dB (-100 = silence). */
export interface GateLevel {
  input: number;
  output: number;
  open: boolean;
  failed: boolean;
}

/** Recording rule of one mode group (see `queues::GROUPS`). */
export interface ModeRule {
  key: string;
  record: boolean;
  /** Hours a recording is kept; 0 = until the disk limit. */
  keepHours: number;
}

/** LP decay of one account's ranked queue (Diamond and above). */
export interface DecayInfo {
  key: Key;
  queue: string;
  tier: string;
  division: string;
  lp: number;
  /** Riot's own count when the client reported one. */
  days: number | null;
  /** Unix ms of the snapshot holding `days`. */
  at: number;
  /** Unix ms of the last ranked game of this queue; 0 = none known. */
  lastGame: number;
  /** Days a full decay bank holds at this tier (28 Diamond, 14 Master and above). */
  bank: number;
}

/** What this PC can do with AV1. */
export interface VideoFormats {
  av1Encoder: boolean;
  av1Decoder: boolean;
}

export interface RecorderPrefsView extends RecorderPrefs {
  /** The folder actually used. */
  root: string;
  formats: VideoFormats;
}

/** The "Save space" job converting recordings to AV1. */
/** Moving the recordings, clips and their data from one recordings folder to another. */
export interface MoveStatus {
  running: boolean;
  /** Waiting for the game being recorded to end. */
  paused: boolean;
  from: string;
  to: string;
  doneFiles: number;
  totalFiles: number;
  doneBytes: number;
  totalBytes: number;
  current: string;
  /** Files that could not be moved (still in the old folder). */
  failed: number;
  /** Files left behind because another file has their name in the new folder. */
  kept: number;
  stopped: boolean;
  /** The last move is over (the numbers are its result). */
  finished: boolean;
}

export interface MoveSurvey {
  files: number;
  bytes: number;
  /** Recordings and clips among the files. */
  videos: number;
  from: string;
  to: string;
  /** Same drive: nothing is copied. */
  sameDrive: boolean;
  freeBytes: number | null;
}

export interface ConvertStatus {
  running: boolean;
  paused: boolean;
  /** Waiting while a recording plays. */
  watching: boolean;
  done: number;
  total: number;
  current: string;
  progress: number;
  savedBytes: number;
  failed: number;
  totalBytes: number;
  doneBytes: number;
  /** Estimated seconds left (0 = not known yet). */
  etaSeconds: number;
  remaining: number;
  remainingBytes: number;
}

export interface RecorderStatus {
  enabled: boolean;
  recording: boolean;
  account: string;
  startedAt: number;
  path: string;
  error: string;
}

export interface Moment {
  kind: string;
  /** Seconds into the video. */
  time: number;
  gameTime: number;
  detail: string;
  ally: boolean | null;
  /** The player took part; missing on both teams' objectives in older recordings. */
  mine?: boolean;
  /** Objectives: last hit by the player (true) or an assist (false); missing in older recordings. */
  took?: boolean | null;
}

export interface RecordingMeta {
  kind: "game" | "clip";
  account: string;
  riotId: string;
  champion: string;
  queue: string;
  /** Riot's queue id (0 when unknown). */
  queueId?: number;
  result: string;
  startedAt: number;
  duration: number;
  gameStart: number | null;
  width: number;
  height: number;
  fps: number;
  encoder: string;
  /** "h264" or "av1"; empty in older files (H.264). */
  codec?: string;
  /** Clips: a highlight reel. */
  highlights?: boolean;
  capture: string;
  audio: boolean;
  audioSource: string;
  /** Audio tracks in order: one source, or "mix" then each source; empty in older files. */
  audioTracks: string[];
  moments: Moment[];
  source: string;
  clipStart: number;
  /** Clips made small enough for Discord. */
  discord?: boolean;
  /** The name the player gave it. */
  title?: string;
  /** Clips: successful posts to Discord, oldest first. */
  posts?: DiscordPost[];
  /** The player's own notes on moments of the video. */
  notes?: RecordingNote[];
  /** Locked: cannot be deleted. */
  locked?: boolean;
  /** "Key moments only" games: the kept parts (file seconds, `from` = seconds in the full recording). */
  segments?: RecordingSegment[];
}

export interface RecordingSegment {
  start: number;
  end: number;
  from: number;
}

/** A note written at a moment of a recording. */
export interface RecordingNote {
  /** Video seconds. */
  time: number;
  text: string;
}

/** One account in the Overview. */
export interface AccountOverview {
  accountId: string;
  region: string;
  name: string;
  regionDisplay: string;
  tier: string;
  division: string;
  lp: string;
  /** Solo/Duo LP won or lost since today / the week began; null = not known. */
  lpDay: number | null;
  lpWeek: number | null;
  gamesDay: number;
  winsDay: number;
  gamesWeek: number;
  winsWeek: number;
  lastGame: number;
  /** Days before LP decay (Diamond and above), else null. */
  decayLeft: number | null;
  decayQueue: string;
}

export interface ChampionOverview {
  championId: number;
  champion: string;
  games: number;
  wins: number;
  kills: number;
  deaths: number;
  assists: number;
  /** Accounts it was played on. */
  accounts: number;
}

export interface Overview {
  accounts: AccountOverview[];
  champions: ChampionOverview[];
  poolGames: number;
}

/** The automatic, passphrase-encrypted accounts backup. */
export interface BackupView {
  enabled: boolean;
  folder: string;
  everyDays: number;
  keep: number;
  lastAt: number;
  hasPassphrase: boolean;
  lastError: string;
  files: number;
}

/** The phone remote for champ select. */
export interface RemoteView {
  enabled: boolean;
  pin: string;
  paired: number;
  running: boolean;
  port: number;
  /** "http://leaguecompanion.local" and the PC's own address. */
  name: string;
  address: string;
}

/** Accepting a found match automatically. */
export interface AutoAcceptPrefs {
  enabled: boolean;
  /** Seconds before accepting (time to decline by hand). */
  delaySeconds: number;
}

/** Which Windows notifications are on. */
export interface NotifyView {
  decay: boolean;
  ban: boolean;
  recording: boolean;
  /** Say something after this many losses in a row today; 0 = off. */
  lossStreak: number;
  /** Wished skins that can be had, and the Mythic Shop reminder. */
  wishlist: boolean;
  /** Weekday of the weekly recap reminder: 1 Monday to 7 Sunday, 0 = off. */
  recapDay: number;
}

/** The last seven days, or the week from Monday to Sunday before this one. */
export type RecapPeriod = "recent" | "last";

export interface RecapStanding {
  tier: string;
  division: string;
  lp: number;
}

/** One ranked queue of one account over the week. */
export interface RecapQueue {
  /** Position in `Recap.accounts`. */
  account: number;
  queue: "solo" | "flex";
  games: number;
  wins: number;
  start: RecapStanding | null;
  end: RecapStanding | null;
  /** LP won or lost; null when unknown. */
  change: number | null;
}

export interface RecapChampion {
  /** 0 when only the name is known. */
  championId: number;
  champion: string;
  games: number;
  wins: number;
  kills: number;
  deaths: number;
  assists: number;
}

export interface RecapGame {
  account: number;
  championId: number;
  champion: string;
  at: number;
  win: boolean;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  damage: number;
  durationSeconds: number;
  queueId: number;
  queue: string;
  mode: string;
}

export interface Recap {
  from: number;
  /** The first moment after the period. */
  to: number;
  accounts: { accountId: string; region: string; games: number; wins: number }[];
  games: number;
  wins: number;
  losses: number;
  seconds: number;
  days: { start: number; games: number; wins: number }[];
  queues: RecapQueue[];
  champions: RecapChampion[];
  best: RecapGame | null;
  winStreak: number;
  lossStreak: number;
}

/** The player's own note about a champion, or about a matchup (`versus`). */
export interface Note {
  champion: number;
  /** 0 for a note about the champion itself. */
  versus: number;
  /** "", top, jungle, middle, bottom or utility. */
  lane: string;
  text: string;
  updated: number;
}

/** Part of an account's snapshot, with the time it was read. */
export interface Part<T> {
  at: number;
  data: T;
}

export interface Balances {
  rp: number | null;
  blue: number | null;
  orange: number | null;
  mythic: number | null;
}

export interface LootItem {
  id: string;
  /** championShard, champion, skinShard, skin, chest, key, keyFragment, currency or other. */
  kind: string;
  clientType: string;
  name: string;
  count: number;
  disenchant: number;
  disenchantTo: string;
  upgrade: number;
  upgradeTo: string;
  itemId: number;
  owned: boolean;
  parentOwned: boolean;
  picture: string;
  /** A shard of something already owned. */
  spare: boolean;
  /** The account can unlock it today. */
  affordable: boolean;
}

export interface MasteryChampion {
  id: number;
  level: number;
  points: number;
  since: number;
  until: number;
  marksRequired: number;
  tokens: number;
  milestone: number;
  grade: string;
  grades: [string, number][];
}

export interface Challenge {
  id: number;
  name: string;
  description: string;
  level: string;
  nextLevel: string;
  value: number;
  nextThreshold: number;
  percent: number;
}

export interface YourOffer {
  skinId: number;
  name: string;
  original: number;
  price: number;
  ends: number;
  owned: boolean;
  /** Not revealed in the client yet: nothing about the skin is known here. */
  hidden: boolean;
}

export interface MythicOffer {
  uuid: string;
  name: string;
  price: number;
  row: string;
  ends: number;
  next: number;
  owned: boolean;
  itemId: number;
  kind: string;
  /** Picture path for offers that are not skins. */
  picture: string;
}

export interface ShopSale {
  itemId: number;
  kind: string;
  price: number;
  normal: number;
  starts: number;
  ends: number;
}

export interface SkinEntry {
  id: number;
  name: string;
  rarity: string;
  tile: string;
  /** A chroma's skin tile: shown if its own preview cannot be. */
  baseTile: string;
  /** The skin a chroma belongs to; 0 for a skin. */
  chromaOf: number;
}

export interface CollectionAccount {
  /** `region:account_id`. */
  id: string;
  accountId: string;
  region: string;
  name: string;
  syncedAt: number;
  /** Owned skin ids. */
  owned: number[];
  extra: {
    wallet: Part<Balances> | null;
    loot: Part<LootItem[]> | null;
    mastery: Part<{ score: number; champions: MasteryChampion[] }> | null;
    challenges: Part<{ level: string; score: number; list: Challenge[] }> | null;
    yourShop: Part<YourOffer[]> | null;
    mythic: Part<MythicOffer[]> | null;
  };
}

export interface Wish {
  skinId: number;
  /** Empty = every account. */
  accounts: string[];
  addedAt: number;
}

export interface Chance {
  place: "sale" | "mythic" | "yourShop";
  account: string | null;
  price: number;
  normal: number;
  ends: number;
}

export interface WishView extends Wish {
  chances: Chance[];
  owners: string[];
  lacking: string[];
  unread: string[];
  stale: string[];
  availability: { sold: boolean; rp: number; checkedAt: number } | null;
}

export interface CollectionView {
  accounts: CollectionAccount[];
  wishes: WishView[];
  salesAt: number;
  sales: ShopSale[];
  featuredAt: number;
  featured: MythicOffer[];
  skins: Record<string, SkinEntry>;
}

export type UrgentWhy = "decay" | "banEnded" | "promotion" | "firstWin";

export interface UrgentAccount {
  accountId: string;
  region: string;
  why: UrgentWhy;
  /** `solo` or `flex` for decay and promotion. */
  queue: string;
  /** Days left before decay. */
  days: number;
  tier: string;
  division: string;
  lp: number;
  /** Unix ms: when the suspension ended, or the last game. */
  at: number;
  /** Games lost today. */
  losses: number;
}

export interface AccountDay {
  accountId: string;
  region: string;
  games: number;
  wins: number;
  losses: number;
  /** Wins (positive) or losses (negative) in a row. */
  streak: number;
  lp: number | null;
  flexLp: number | null;
}

export interface DailyBoard {
  /** Unix ms of the start of the day (04:00 local time). */
  dayStart: number;
  urgent: UrgentAccount[];
  days: AccountDay[];
  total: AccountDay;
}

export interface DiscordPost {
  /** Webhook id (its current name is shown when it still exists). */
  webhook: string;
  /** The webhook's name when posted. */
  channel: string;
  /** Unix ms. */
  at: number;
}

export interface DiscordWebhook {
  id: string;
  name: string;
  hint: string;
}

/** The page the browser shows after Discord sends the user back. */
export interface DiscordPageTexts {
  doneTitle: string;
  doneText: string;
  failedTitle: string;
  failedText: string;
}

export interface DiscordConnectResult {
  hooks: DiscordWebhook[];
  id: string;
  name: string;
  /** The channel was already saved: its address was renewed. */
  replaced: boolean;
}

/** Sound levels drawn under the player: `rate` values a second, 0..255. */
export interface Waves {
  rate: number;
  /** "game", "mic", "discord", "pc", or "" for a mixed track. */
  labels: string[];
  levels: number[][];
}

/** One point of view of a game in the team view. */
export interface TeamVideo {
  path: string;
  riotId: string;
  champion: string;
  account: string;
  /** Video seconds at game time 0. */
  zero: number;
  duration: number;
  imported: boolean;
  modified: number;
}

export interface Recording {
  /** Relative to the recordings folder, with "/". */
  path: string;
  name: string;
  account: string;
  kind: "game" | "clip";
  size: number;
  modified: number;
  meta: RecordingMeta | null;
}

export interface RecordingsView {
  root: string;
  totalBytes: number;
  limitBytes: number;
  entries: Recording[];
  /** Game recording path → its League replay file name. */
  replays: Record<string, string>;
}

/** A death shortly before the enemy took something. */
export interface CostlyDeath {
  /** Game seconds. */
  time: number;
  /** dragon, baron, herald, grubs, tower, inhibitor. */
  objectives: string[];
}

export interface ReviewLine {
  metric: "csPerMin" | "gold10" | "gold15" | "vision" | "killParticipation" | "deaths" | "costlyDeaths";
  value: number;
  /** null = not enough games. */
  usual: number | null;
  /** Games the usual value comes from (or how many there are, when too few). */
  games: number;
  /** The usual value covers the same kind of queue only (else every queue on the same map). */
  sameQueue: boolean;
  verdict: "better" | "worse" | "same" | "";
}

/** One game against the player's usual on the same champion. */
export interface GameReview {
  championId: number;
  /** Lane opponent's champion (0 = unknown). */
  opponent: number;
  family: "ranked" | "normal" | "aram" | "arena" | "rotating" | "custom" | "other";
  minSample: number;
  windowSeconds: number;
  lines: ReviewLine[];
  costly: CostlyDeath[];
}

/** What the search knows about a recording beyond its own details. */
export interface RecordingFound {
  path: string;
  /** Lane opponent's champion (0 = unknown). */
  opponent: number;
  enemies: number[];
}

export interface StorageSum {
  bytes: number;
  count: number;
}

export interface StorageShare {
  /** Account folder, mode group or `YYYY-MM`. */
  name: string;
  games: StorageSum;
  clips: StorageSum;
}

/** A recording the keeping rules would delete. */
export interface StorageRemoval {
  path: string;
  name: string;
  account: string;
  bytes: number;
  startedAt: number;
  why: "age" | "limit";
}

export interface StorageReport {
  root: string;
  /** Free bytes on the recordings drive. */
  free: number | null;
  /** The disk limit (0 = none). */
  limit: number;
  games: StorageSum;
  clips: StorageSum;
  tracks: StorageSum;
  other: StorageSum;
  locked: StorageSum;
  accounts: StorageShare[];
  accountTracks: Record<string, number>;
  modes: StorageShare[];
  /** Newest first. */
  months: StorageShare[];
  removals: StorageRemoval[];
}

export const events = {
  /** The weekly recap notification was clicked. */
  onOpenRecap: (handler: () => void): Promise<UnlistenFn> => listen("open-recap", () => handler()),
  onReplaysChanged: (handler: () => void): Promise<UnlistenFn> => listen("replays-changed", () => handler()),
  onPatchNotesProgress: (handler: (progress: PatchProgress) => void): Promise<UnlistenFn> =>
    listen<PatchProgress>("patch-notes-progress", (event) => handler(event.payload)),
  onLoginStep: (handler: (step: LoginStep) => void): Promise<UnlistenFn> =>
    listen<LoginStep>("login-step", (event) => handler(event.payload)),
  onLoginUpdate: (handler: (update: LoginUpdate | null) => void): Promise<UnlistenFn> =>
    listen<LoginUpdate | null>("login-update", (event) => handler(event.payload)),
  onUpdateStatus: (handler: (status: UpdateStatus) => void): Promise<UnlistenFn> =>
    listen<UpdateStatus>("update-status", (event) => handler(event.payload)),
  onRefreshStarted: (handler: (started: RefreshStarted) => void): Promise<UnlistenFn> =>
    listen<RefreshStarted>("refresh-started", (event) => handler(event.payload)),
  onSchedule: (handler: (schedule: Schedule) => void): Promise<UnlistenFn> =>
    listen<Schedule>("schedule", (event) => handler(event.payload)),
  onRankPending: (handler: (keys: Key[]) => void): Promise<UnlistenFn> =>
    listen<Key[]>("rank-pending", (event) => handler(event.payload)),
  onRankUpdate: (handler: (account: AccountView) => void): Promise<UnlistenFn> =>
    listen<AccountView>("rank-update", (event) => handler(event.payload)),
  onRefreshDone: (handler: (done: RefreshDone) => void): Promise<UnlistenFn> =>
    listen<RefreshDone>("refresh-done", (event) => handler(event.payload)),
  onAccountUpdate: (handler: (account: AccountView) => void): Promise<UnlistenFn> =>
    listen<AccountView>("account-update", (event) => handler(event.payload)),
  /** A new profile snapshot was stored for this account. */
  onProfileUpdate: (handler: (key: Key) => void): Promise<UnlistenFn> =>
    listen<Key>("profile-update", (event) => handler(event.payload)),
  onCollectionUpdate: (handler: () => void): Promise<UnlistenFn> => listen("collection-update", () => handler()),
  onFullHistory: (handler: (state: BackfillState) => void): Promise<UnlistenFn> =>
    listen<BackfillState>("full-history", (event) => handler(event.payload)),
  /** Champ select started, ended, or the local player's champion or lane changed. */
  onChampSelect: (handler: (state: ChampSelect) => void): Promise<UnlistenFn> =>
    listen<ChampSelect>("champ-select", (event) => handler(event.payload)),
  /** A game started (everyone's ranks are in) or ended (null). */
  onLiveGame: (handler: (game: LiveGame | null) => void): Promise<UnlistenFn> =>
    listen<LiveGame | null>("live-game", (event) => handler(event.payload)),
  /** The recorder started or stopped recording, or its settings changed. */
  onRecorderStatus: (handler: (status: RecorderStatus) => void): Promise<UnlistenFn> =>
    listen<RecorderStatus>("recorder-status", (event) => handler(event.payload)),
  /** Progress of the AV1 conversion job. */
  onConvertStatus: (handler: (status: ConvertStatus) => void): Promise<UnlistenFn> =>
    listen<ConvertStatus>("convert-status", (event) => handler(event.payload)),
  /** Progress of moving the recordings to another folder. */
  onMicGateLevel: (handler: (level: GateLevel) => void): Promise<UnlistenFn> =>
    listen<GateLevel>("mic-gate-level", (event) => handler(event.payload)),
  onRecordingsMove: (handler: (status: MoveStatus) => void): Promise<UnlistenFn> =>
    listen<MoveStatus>("recordings-move", (event) => handler(event.payload)),
  /** A recording or clip was saved or deleted. */
  onRecordingsChanged: (handler: () => void): Promise<UnlistenFn> => listen("recordings-changed", () => handler()),
  /** The phone remote's server started or stopped. */
  onRemoteStatus: (handler: (running: boolean) => void): Promise<UnlistenFn> => listen<boolean>("remote-status", (event) => handler(event.payload)),
  /** A found match was accepted automatically. */
  onMatchAccepted: (handler: () => void): Promise<UnlistenFn> => listen("match-accepted", () => handler()),
  /** Recordings cut short by a crash were repaired at start (how many). */
  onRecordingsRecovered: (handler: (count: number) => void): Promise<UnlistenFn> => listen<number>("recordings-recovered", (event) => handler(event.payload)),
  /** A game recording's end-of-game details were saved (its path). */
  onRecordingGame: (handler: (path: string) => void): Promise<UnlistenFn> => listen<string>("recording-game", (event) => handler(event.payload)),
  /** 48 sound levels (0-255) of the music, ~30 a second while asked for. */
  onMusicImportProgress: (handler: (progress: { done: number; total: number }) => void): Promise<UnlistenFn> =>
    listen<{ done: number; total: number }>("music-import-progress", (event) => handler(event.payload)),
  onMusicWave: (handler: (levels: number[]) => void): Promise<UnlistenFn> => listen<number[]>("music-wave", (event) => handler(event.payload)),
  /** Tray menu: "toggle" (play / pause) or "next". */
  onMusicControl: (handler: (action: string) => void): Promise<UnlistenFn> => listen<string>("music-control", (event) => handler(event.payload)),
  /** The window went to the tray (false) or came back (true). */
  /** Tray player: the song or its state changed. */
  onMusicNow: (handler: (now: MusicNow | null) => void): Promise<UnlistenFn> => listen<MusicNow | null>("music-now", (event) => handler(event.payload)),
  onMusicSave: (handler: (status: MusicSaveStatus) => void): Promise<UnlistenFn> => listen<MusicSaveStatus>("music-save", (event) => handler(event.payload)),
  onOverlayState: (handler: (state: OverlayState) => void): Promise<UnlistenFn> => listen<OverlayState>("overlay-state", (event) => handler(event.payload)),
  onGameOverlayState: (handler: (state: GameOverlayState) => void): Promise<UnlistenFn> => listen<GameOverlayState>("game-overlay-state", (event) => handler(event.payload)),
  onGameOverlayData: (handler: (data: GameOverlayData) => void): Promise<UnlistenFn> => listen<GameOverlayData>("game-overlay-data", (event) => handler(event.payload)),
  onGameOverlayTimers: (handler: (timers: Record<string, number>) => void): Promise<UnlistenFn> => listen<Record<string, number>>("game-overlay-timers", (event) => handler(event.payload)),
  onGameOverlayPrefs: (handler: (prefs: GameOverlayPrefs) => void): Promise<UnlistenFn> => listen<GameOverlayPrefs>("game-overlay-prefs", (event) => handler(event.payload)),
  onWindowVisible: (handler: (visible: boolean) => void): Promise<UnlistenFn> => listen<boolean>("window-visible", (event) => handler(event.payload)),
};
