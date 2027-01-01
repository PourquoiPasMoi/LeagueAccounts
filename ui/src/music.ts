// Music player (Settings › Music, off by default): playlists of YouTube songs.
//
// The sound comes from YouTube's own embedded player, driven with its
// postMessage protocol (no remote script in this page). The player is kept
// tiny and off-screen, so YouTube sends its smallest video with the sound;
// "Show video" lays it over the cover instead. Covers and song lists come from
// Rust (`src/music.rs`); the moving sound wave from `src/music_wave.rs`, only
// while this page is shown and music plays. In the tray the webview stops
// drawing (Rust hides it), so every animation here stops by itself.

import { ApiError, api, events, musicCover,
  playlistCover, type MusicLibrary, type MusicMp3, type MusicOverlay, type MusicPlaylist, type MusicSaveStatus, type MusicTrack } from "./api";
import { drawnCheck } from "./anim";
import { $, contextMenu, esc, fragment, modal, toast } from "./dom";
import { icon } from "./icons";
import { showsPicture } from "./pictures";
import { errorText, t } from "./i18n";
import { compensate, coverTint, drawBars, peaksFor } from "./wave";

type Repeat = "off" | "all" | "one";

const YT = "https://www.youtube-nocookie.com";
const STATE_KEY = "musicState";

let enabled = false;
let speed = 256;
/** Download speed cap in kbit/s (Settings › Music), 0 = none. */
export const musicSpeed = (): number => speed;
let overlayPrefs: MusicOverlay = { enabled: false, opacity: 85, design: "strip", keyInteract: "Shift+F9", keyShow: "Shift+F10", keyToggle: "", keyNext: "", keyPrevious: "", keyVolumeUp: "", keyVolumeDown: "" };
/** The overlay's settings (Settings › Music). */
export const musicOverlay = (): MusicOverlay => overlayPrefs;
let mp3Prefs: MusicMp3 = { folder: "", quality: 192 };
/** Where and how songs are saved as MP3 (Settings › Music). */
export const musicMp3 = (): MusicMp3 => mp3Prefs;
export async function setMusicMp3(folder: string, quality: number): Promise<MusicMp3> {
  mp3Prefs = (await api.setMusicMp3(folder, quality)).mp3;
  return mp3Prefs;
}
/** Saved at once; the answer is what was kept (unusable or doubled keys are cleared). */
export async function setMusicOverlay(next: MusicOverlay): Promise<MusicOverlay> {
  const saved = await api.setMusicPrefs({ enabled, speed, overlay: next });
  overlayPrefs = saved.overlay;
  return overlayPrefs;
}
let library: MusicLibrary = { playlists: [] };

/** What plays: a copy of a playlist's songs (or one search result). */
let queue: MusicTrack[] = [];
/** Playlist id the queue came from ("" = search). */
let queueSource = "";
let index = -1;
let shuffle = false;
let repeat: Repeat = "off";
/** Shuffle: songs not played yet in this round; played songs, for Previous. */
let bag: number[] = [];
let history: number[] = [];

let playing = false;
let buffering = false;
let time = 0;
let timeAt = 0;
let duration = 0;
let volume = 70;
let muted = false;
let videoShown = false;
/** Songs refused one after another (stops skipping through a whole list). */
let refused = 0;

let windowVisible = true;
let pageOpen = false;

// ---------------------------------------------------------------- helpers

const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not kept: fine.
  }
};
const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const describe = (error: unknown): string => (error instanceof ApiError ? errorText(error.code, error.detail) : String(error));

export const clockText = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};

const lengthText = (seconds: number): string => {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t("music.minutes", { count: minutes });
  return t("music.hours", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
};

const songsText = (count: number): string => (count === 1 ? t("music.oneSong") : t("music.songs", { count }));

const current = (): MusicTrack | null => queue[index] ?? null;

const nowTime = (): number => (playing && !buffering ? Math.min(duration || Infinity, time + (performance.now() - timeAt) / 1000) : time);

/** What plays, for the tray player (Rust keeps it; null = nothing loaded). */
function reportNow(): void {
  const track = enabled ? current() : null;
  void api
    .musicNowPlaying(
      track
        ? { id: track.id, title: track.title, artist: track.artist, playing, time: nowTime(), duration: duration || track.duration, volume: muted ? 0 : volume }
        : null,
    )
    .catch(() => undefined);
}

function saveState(): void {
  reportNow();
  const track = current();
  store(
    STATE_KEY,
    JSON.stringify({
      source: queueSource,
      track: track ?? null,
      time: Math.floor(nowTime()),
      volume,
      muted,
      shuffle,
      repeat,
    }),
  );
}

function loadState(): void {
  try {
    const saved = JSON.parse(stored(STATE_KEY) ?? "{}") as {
      source?: string;
      track?: MusicTrack | null;
      time?: number;
      volume?: number;
      muted?: boolean;
      shuffle?: boolean;
      repeat?: Repeat;
    };
    volume = typeof saved.volume === "number" ? Math.min(100, Math.max(0, saved.volume)) : 70;
    muted = Boolean(saved.muted);
    shuffle = Boolean(saved.shuffle);
    repeat = saved.repeat === "all" || saved.repeat === "one" ? saved.repeat : "off";
    if (saved.track?.id) {
      const list = library.playlists.find((playlist) => playlist.id === saved.source);
      const at = list?.tracks.findIndex((track) => track.id === saved.track!.id) ?? -1;
      if (list && at >= 0) {
        queue = [...list.tracks];
        queueSource = list.id;
        index = at;
      } else {
        queue = [saved.track];
        queueSource = "";
        index = 0;
      }
      time = saved.time ?? 0;
      duration = queue[index].duration;
    }
  } catch {
    // Start empty.
  }
}

// ---------------------------------------------------------------- YouTube player

let host: HTMLElement | null = null;
let frame: HTMLIFrameElement | null = null;
let frameReady = false;
let listenTimer = 0;
let pending: [string, unknown[]][] = [];

function post(message: Record<string, unknown>): void {
  frame?.contentWindow?.postMessage(JSON.stringify({ ...message, id: "lc", channel: "widget" }), YT);
}

function command(func: string, args: unknown[] = []): void {
  if (!frameReady) {
    // A new song replaces a song still waiting.
    if (func === "loadVideoById") pending = pending.filter(([name]) => name !== "loadVideoById");
    pending.push([func, args]);
    return;
  }
  post({ event: "command", func, args });
}

function embedUrl(id: string, start: number): string {
  const params = new URLSearchParams({
    enablejsapi: "1",
    autoplay: "1",
    controls: "0",
    disablekb: "1",
    fs: "0",
    iv_load_policy: "3",
    rel: "0",
    cc_load_policy: "0",
    playsinline: "1",
    origin: location.origin,
    widget_referrer: location.origin,
  });
  if (start > 0) params.set("start", String(Math.floor(start)));
  return `${YT}/embed/${id}?${params}`;
}

function openFrame(id: string, start: number): void {
  closeFrame();
  host = fragment(`<div class="music-host" aria-hidden="true"></div>`);
  document.body.append(host);
  frame = document.createElement("iframe");
  frame.title = "YouTube";
  frame.allow = "autoplay; encrypted-media";
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  frame.src = embedUrl(id, start);
  frame.addEventListener("load", () => {
    // Ask the player to talk until it says it is ready (as YouTube's own API does).
    window.clearInterval(listenTimer);
    let tries = 0;
    listenTimer = window.setInterval(() => {
      if (frameReady || ++tries > 80) return window.clearInterval(listenTimer);
      post({ event: "listening" });
    }, 250);
    post({ event: "listening" });
  });
  host.append(frame);
  placeFrame();
}

function closeFrame(): void {
  window.clearInterval(listenTimer);
  host?.remove();
  host = null;
  frame = null;
  frameReady = false;
  pending = [];
}

/** Off-screen and tiny, or laid over the cover ("Show video"). */
function placeFrame(): void {
  if (!host) return;
  // Hidden under any dialog opened over the page.
  const covered = document.querySelectorAll("#modal-root > .overlay").length > 1;
  const slot = pageOpen && videoShown && !covered ? document.querySelector<HTMLElement>(".music-art-box") : null;
  const rect = slot?.getBoundingClientRect();
  if (rect && rect.width > 0) {
    host.classList.add("is-shown");
    Object.assign(host.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  } else {
    host.classList.remove("is-shown");
    host.removeAttribute("style");
  }
}

window.addEventListener("message", (event) => {
  if (event.origin !== YT || !frame || event.source !== frame.contentWindow) return;
  let data: { event?: string; info?: unknown };
  try {
    data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
  } catch {
    return;
  }
  if (data.event === "onReady" || (data.event === "initialDelivery" && !frameReady)) {
    frameReady = true;
    window.clearInterval(listenTimer);
    post({ event: "command", func: "setVolume", args: [volume] });
    post({ event: "command", func: muted ? "mute" : "unMute", args: [] });
    for (const [func, args] of pending) post({ event: "command", func, args });
    pending = [];
  }
  if (data.event === "infoDelivery" || data.event === "initialDelivery") {
    const info = (data.info ?? {}) as { currentTime?: number; duration?: number; playerState?: number };
    if (typeof info.currentTime === "number") {
      time = info.currentTime;
      timeAt = performance.now();
    }
    if (typeof info.duration === "number" && info.duration > 0 && Math.abs(info.duration - duration) > 0.5) {
      duration = info.duration;
      learnDuration();
    }
    if (typeof info.playerState === "number") onState(info.playerState);
    paintProgress();
  } else if (data.event === "onStateChange" && typeof data.info === "number") {
    onState(data.info);
  } else if (data.event === "onError") {
    onError(Number(data.info));
  }
});

/** Set by a play, skip or pause button; cleared when the player answers. */
let wakeSettle = false;

/** -1 not started, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued. */
function onState(state: number): void {
  const wasPlaying = playing;
  if (state === 1) {
    playing = true;
    buffering = false;
    refused = 0;
  } else if (state === 3) {
    buffering = true;
  } else if (state === 2 || state === 5) {
    playing = false;
    buffering = false;
  } else if (state === 0) {
    playing = false;
    buffering = false;
    ended();
  }
  timeAt = performance.now();
  // A button used while the window sits in the tray woke the page for the song: it may sleep again.
  if (wakeSettle && (state === 1 || state === 2)) {
    wakeSettle = false;
    void api.musicSettled().catch(() => undefined);
  }
  if (wasPlaying !== playing || state === 3) {
    paintControls();
    saveState();
  }
}

function onError(code: number): void {
  const track = current();
  refused++;
  // 101 / 150: the owner allows the song only on YouTube; 100: removed or private.
  toast("info", t("music.cannotPlay"), track ? track.title : "");
  if (refused >= Math.min(queue.length, 8)) {
    playing = false;
    refused = 0;
    paintControls();
    return;
  }
  void code;
  window.setTimeout(() => next(true), 900);
}

/** A song's real length: shown and saved where the list did not know it. */
function learnDuration(): void {
  const track = current();
  if (!track || !duration) return;
  const seconds = Math.round(duration);
  if (track.duration === seconds) return;
  const unknown = track.duration === 0;
  track.duration = seconds;
  if (unknown) {
    void api.musicSetDuration(track.id, seconds).catch(() => undefined);
    for (const playlist of library.playlists) for (const entry of playlist.tracks) if (entry.id === track.id && !entry.duration) entry.duration = seconds;
    if (pageOpen) renderMain();
  }
}

// ---------------------------------------------------------------- playback

function playAt(position: number, start = 0): void {
  const track = queue[position];
  if (!track) return;
  if (index >= 0 && index !== position) history.push(index);
  if (history.length > 200) history.shift();
  index = position;
  bag = bag.filter((entry) => entry !== position);
  time = start;
  timeAt = performance.now();
  duration = track.duration;
  playing = true;
  buffering = true;
  if (!frame) openFrame(track.id, start);
  else if (!frameReady) frame.src = embedUrl(track.id, start);
  else command("loadVideoById", [{ videoId: track.id, startSeconds: Math.floor(start) }]);
  saveState();
  paintAll();
}

/** Play a list (a playlist's songs or search results) from a song. */
export function playList(tracks: MusicTrack[], source: string, from: number, shuffled = false): void {
  if (!tracks.length) return;
  queue = [...tracks];
  queueSource = source;
  history = [];
  index = -1;
  if (shuffled) shuffle = true;
  refill(from);
  const start = shuffled ? takeRandom() : from;
  playAt(start ?? from);
}

function refill(except = -1): void {
  bag = queue.map((_, position) => position).filter((position) => position !== except);
}

function takeRandom(): number | undefined {
  if (!bag.length) return undefined;
  const pick = bag[Math.floor(Math.random() * bag.length)];
  bag = bag.filter((entry) => entry !== pick);
  return pick;
}

export function toggle(): void {
  const track = current();
  if (!track) return;
  if (!frame) return playAt(index, time);
  if (playing) {
    command("pauseVideo");
    playing = false;
  } else {
    command("playVideo");
    playing = true;
  }
  timeAt = performance.now();
  paintControls();
  saveState();
}

/** Next song; `auto` = the last one ended or could not play. */
export function next(auto = false): void {
  if (!queue.length) return;
  if (auto && repeat === "one" && current()) return playAt(index, 0);
  let target: number | undefined;
  if (shuffle) {
    target = takeRandom();
    if (target === undefined && repeat !== "off") {
      refill(index);
      target = takeRandom();
    }
  } else {
    target = index + 1 < queue.length ? index + 1 : repeat !== "off" || !auto ? 0 : undefined;
  }
  if (target === undefined) {
    playing = false;
    paintControls();
    return;
  }
  playAt(target);
}

export function previous(): void {
  if (!queue.length) return;
  if (nowTime() > 3) return seek(0);
  const back = history.pop();
  if (back !== undefined) {
    index = -1;
    playAt(back);
    history.pop();
    return;
  }
  playAt(index > 0 ? index - 1 : queue.length - 1);
}

function ended(): void {
  next(true);
}

function seek(seconds: number): void {
  time = Math.max(0, seconds);
  timeAt = performance.now();
  if (frame) command("seekTo", [time, true]);
  paintProgress();
  reportNow();
}

function setVolume(value: number): void {
  volume = Math.min(100, Math.max(0, Math.round(value)));
  if (volume > 0 && muted) {
    muted = false;
    command("unMute");
  }
  command("setVolume", [volume]);
  saveState();
}

function toggleMute(): void {
  muted = !muted;
  command(muted ? "mute" : "unMute");
  paintControls();
  saveState();
}

// ---------------------------------------------------------------- sound wave

let levels: number[] = new Array(48).fill(0);
let shown: number[] = new Array(48).fill(0);
let waveOn = false;
let lastWave = 0;
let frameLoop = 0;

function wantWave(): boolean {
  return pageOpen && windowVisible && document.visibilityState === "visible" && playing && !!document.querySelector(".music-wave");
}

function syncWave(): void {
  const want = wantWave();
  if (want !== waveOn) {
    waveOn = want;
    void api.musicWave(want).catch(() => undefined);
  }
  if (!want) levels = levels.map(() => 0);
  startLoop();
}

/** One animation loop for the page or the open floating card (progress + wave), only while shown. */
function startLoop(): void {
  if (frameLoop || (!pageOpen && !fabOpen) || !windowVisible) return;
  const step = () => {
    frameLoop = 0;
    if ((!pageOpen && !fabOpen) || !windowVisible || document.visibilityState !== "visible") return;
    paintProgress();
    const moving = drawWave();
    if (playing || moving) frameLoop = requestAnimationFrame(step);
  };
  frameLoop = requestAnimationFrame(step);
}

function drawWave(): boolean {
  const canvas = document.querySelector<HTMLCanvasElement>(".music-wave");
  if (!canvas) return false;
  // No fresh levels for a while (no sound device): settle.
  if (performance.now() - lastWave > 400) levels = levels.map((level) => level * 0.9);
  const style = getComputedStyle(canvas);
  return drawBars(canvas, shown, levels, style.getPropertyValue("--music-tint").trim() || "10 132 255", style.getPropertyValue("--accent-rgb").trim() || "10 132 255");
}

// ---------------------------------------------------------------- cover colour

const tints = new Map<string, string>();

/** The cover's main colour, for the glow and the wave. */
function readTint(image: HTMLImageElement, id: string): void {
  const tint = tints.get(id) ?? coverTint(image);
  if (!tint) return;
  tints.set(id, tint);
  applyTint(tint);
}

function applyTint(tint: string): void {
  document.querySelectorAll<HTMLElement>(".music-overlay, .music-fab").forEach((element) => element.style.setProperty("--music-tint", tint));
}

// ---------------------------------------------------------------- page

let overlay: HTMLElement | null = null;
/** Main area: a playlist id or "search". */
let view = stored("musicView") ?? "search";
let searchText = "";
let results: MusicTrack[] = [];
let searching = false;

const playlistById = (id: string): MusicPlaylist | undefined => library.playlists.find((playlist) => playlist.id === id);

// ---------------------------------------------------------------- MP3 files

/** The save queue as Rust last told it; ids of songs that have a file in this view's folder. */
let saveStatus: MusicSaveStatus | null = null;
let savedIds = new Set<string>();
/** The view `savedIds` belongs to (a playlist id or "search"). */
let savedView = "";
/** How many songs the view had at that look (a search or an added song changes it). */
let savedCount = 0;

type SaveState = "idle" | "queued" | "saving" | "saved" | "failed";

/** One song's share of the work done: downloading is the first half, making the MP3 the second. */
const songShare = (status: MusicSaveStatus): number => (status.step ? 0.5 : 0) + Math.min(1, status.share) / 2;

function fileState(id: string): SaveState {
  const status = saveStatus;
  if (status?.current?.id === id) return "saving";
  if (status?.queue.includes(id)) return "queued";
  if (savedIds.has(id)) return "saved";
  if (status?.failedIds.includes(id)) return "failed";
  return "idle";
}

const saveLabel = (state: SaveState): string =>
  state === "saved" ? t("music.savedMp3") : state === "queued" ? t("music.saveQueued") : state === "failed" ? t("music.saveFailedOne") : state === "saving" ? t("music.saveTitle") : t("music.saveMp3");

const saveGlyph = (state: SaveState): string => (state === "saved" ? drawnCheck(14, false) : state === "failed" ? icon("alert", 14) : icon("download", 14));

/** The download button of a song: a ring fills while it saves, the arrow
 *  drops in a loop, then a check draws itself. */
function saveButton(id: string): string {
  const state = fileState(id);
  const share = state === "saving" && saveStatus ? songShare(saveStatus) : 0;
  return `<button type="button" class="icon-btn music-dl" data-row-action="save" data-save-id="${esc(id)}" data-state="${state}" style="--p:${share.toFixed(3)}" data-tooltip="${esc(saveLabel(state))}" aria-label="${esc(saveLabel(state))}">
    <svg class="dl-ring" viewBox="0 0 24 24" aria-hidden="true"><circle class="dl-track" cx="12" cy="12" r="10.5" pathLength="1"/><circle class="dl-fill" cx="12" cy="12" r="10.5" pathLength="1"/></svg>
    <span class="dl-glyph">${saveGlyph(state)}</span>
  </button>`;
}

/** The songs and the folder ("" = main folder) of the view shown. */
function viewSongs(): { tracks: MusicTrack[]; album: string } {
  const playlist = playlistById(view);
  return playlist ? { tracks: playlist.tracks, album: playlist.name } : { tracks: results, album: "" };
}

/** Which songs of the view already have a file (one quick look at the disk). */
async function refreshSaved(): Promise<void> {
  const shown = view;
  const { tracks, album } = viewSongs();
  if (!tracks.length) return;
  const ids = await api.musicSaved(tracks, album).catch(() => null);
  if (!ids || shown !== view) return;
  savedIds = new Set(ids);
  savedView = shown;
  paintSaves();
}

/** Brings every download button, the playlist's button and the side box up to date, in place. */
function paintSaves(): void {
  if (!overlay) return;
  overlay.querySelectorAll<HTMLElement>(".music-dl").forEach((button) => {
    const id = button.dataset.saveId ?? "";
    const state = fileState(id);
    if (button.dataset.state !== state) {
      button.dataset.state = state;
      button.querySelector(".dl-glyph")!.innerHTML = saveGlyph(state);
      button.dataset.tooltip = saveLabel(state);
      button.setAttribute("aria-label", saveLabel(state));
    }
    button.style.setProperty("--p", (state === "saving" && saveStatus ? songShare(saveStatus) : 0).toFixed(3));
  });
  const all = overlay.querySelector<HTMLElement>('[data-music="save-all"]');
  const playlist = playlistById(view);
  if (all && playlist) {
    const states = playlist.tracks.map((track) => fileState(track.id));
    const saved = states.filter((state) => state === "saved").length;
    const busy = states.some((state) => state === "saving" || state === "queued");
    const complete = playlist.tracks.length > 0 && saved === playlist.tracks.length;
    const saving = states.indexOf("saving");
    const progress = (saved + (saving >= 0 && saveStatus ? songShare(saveStatus) : 0)) / Math.max(1, playlist.tracks.length);
    all.dataset.state = busy ? "saving" : complete ? "saved" : "idle";
    all.style.setProperty("--p", progress.toFixed(3));
    const text = busy ? t("music.savingCount", { done: saved, total: playlist.tracks.length }) : complete ? t("music.savedMp3") : t("music.saveMp3");
    const label = all.querySelector<HTMLElement>(".dl-label")!;
    if (label.textContent !== text) label.textContent = text;
    const glyph = complete && !busy ? "saved" : "download";
    if (all.dataset.glyph !== glyph) {
      all.dataset.glyph = glyph;
      all.querySelector(".dl-glyph")!.innerHTML = glyph === "saved" ? drawnCheck(14, false) : icon("download", 14);
    }
  }
  renderSaveBox();
}

/** The box at the foot of the side list: what is being saved, or what was. */
function renderSaveBox(): void {
  const box = overlay?.querySelector<HTMLElement>(".music-save");
  if (!box) return;
  const status = saveStatus;
  const total = status ? status.done + status.failed + status.queued + (status.current ? 1 : 0) : 0;
  if (!status || !total) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  const running = status.running && Boolean(status.current || status.queued);
  const share = (status.done + status.failed + (status.current ? songShare(status) : 0)) / total;
  const mode = running ? "running" : "done";
  if (box.dataset.mode !== mode || box.hidden) {
    box.hidden = false;
    box.dataset.mode = mode;
    box.innerHTML = running
      ? `<div class="music-save-head"><span class="music-save-icon">${icon("download", 13)}</span><strong></strong>
           <button type="button" class="icon-btn" data-music="save-stop" data-tooltip="${esc(t("music.saveStop"))}" aria-label="${esc(t("music.saveStop"))}">${icon("x", 12)}</button></div>
         <span class="music-save-song"></span>
         <span class="music-save-bar" aria-hidden="true"><i></i></span>`
      : `<div class="music-save-head"><span class="music-save-icon is-done">${drawnCheck(13, false)}</span><strong></strong>
           <button type="button" class="icon-btn" data-music="save-dismiss" aria-label="${esc(t("common.close"))}">${icon("x", 12)}</button></div>
         <span class="music-save-song"></span>
         <button type="button" class="btn btn-ghost music-save-open" data-music="save-open">${icon("folder-open", 13)}<span>${esc(t("music.openFolder"))}</span></button>`;
  }
  const head = box.querySelector<HTMLElement>("strong")!;
  const song = box.querySelector<HTMLElement>(".music-save-song")!;
  if (running) {
    head.textContent = `${t("music.saveTitle")} · ${status.done + status.failed + 1}/${total}`;
    song.textContent = status.current ? `${status.step ? t("music.saveStepEncode") : t("music.saveStepDownload")}: ${status.current.title}` : "";
    box.style.setProperty("--p", share.toFixed(3));
  } else {
    head.textContent = status.done === 1 ? t("music.saveDoneOne") : t("music.saveDoneMany", { count: status.done });
    song.textContent = status.failed ? t("music.saveSomeFailed", { count: status.failed }) : "";
    song.classList.toggle("is-failed", status.failed > 0);
  }
}

/** Puts songs in the queue; songs that already have a file are left out. */
async function saveSongs(tracks: MusicTrack[], album: string): Promise<void> {
  const wanted = tracks.filter((track) => fileState(track.id) !== "saved" && fileState(track.id) !== "saving" && fileState(track.id) !== "queued");
  if (!wanted.length) return;
  try {
    saveStatus = await api.musicSave(wanted, album);
    paintSaves();
  } catch (error) {
    toast("error", error instanceof ApiError ? errorText(error.code) : t("err.music_save_failed"));
  }
}

/** A new state from Rust: repaint, and look at the disk when a song finished. */
function onSaveStatus(status: MusicSaveStatus): void {
  const before = saveStatus;
  saveStatus = status;
  const finished = !before || before.done !== status.done || before.current?.id !== status.current?.id;
  if (before && status.failed > before.failed && status.error) toast("error", errorText(status.error));
  if (before?.running && !status.running && status.done) {
    toast("success", status.done === 1 ? t("music.saveDoneOne") : t("music.saveDoneMany", { count: status.done }));
  }
  if (finished && pageOpen) void refreshSaved();
  else paintSaves();
}

function trackRow(track: MusicTrack, position: number, source: string, editable: boolean, count: number): string {
  const isCurrent = queueSource === source && current()?.id === track.id && index === position;
  return `
    <div class="music-row${isCurrent ? " is-current" : ""}" data-row="${position}" role="button" tabindex="0">
      <span class="music-row-index">${isCurrent ? `<span class="music-eq${playing ? " is-playing" : ""}" aria-hidden="true"><i></i><i></i><i></i></span>` : position + 1}</span>
      <img class="music-row-cover" src="${esc(musicCover(track.id, "lo"))}" alt="" loading="lazy" decoding="async"/>
      <span class="music-row-text"><strong>${esc(track.title)}</strong><span>${esc(track.artist)}</span></span>
      <span class="music-row-length">${track.duration ? clockText(track.duration) : ""}</span>
      ${saveButton(track.id)}
      <span class="music-row-actions">
        ${
          editable
            ? `<button type="button" class="icon-btn" data-row-action="up" data-tooltip="${esc(t("music.moveUp"))}" aria-label="${esc(t("music.moveUp"))}"${position === 0 ? " disabled" : ""}>${icon("arrow-up", 14)}</button>
               <button type="button" class="icon-btn" data-row-action="down" data-tooltip="${esc(t("music.moveDown"))}" aria-label="${esc(t("music.moveDown"))}"${position === count - 1 ? " disabled" : ""}>${icon("arrow-down", 14)}</button>
               <button type="button" class="icon-btn" data-row-action="remove" data-tooltip="${esc(t("music.remove"))}" aria-label="${esc(t("music.remove"))}">${icon("trash", 14)}</button>`
            : `<button type="button" class="icon-btn" data-row-action="add" data-tooltip="${esc(t("music.addTo"))}" aria-label="${esc(t("music.addTo"))}">${icon("list-plus", 15)}</button>`
        }
      </span>
    </div>`;
}

function renderNav(): void {
  const nav = overlay?.querySelector<HTMLElement>(".music-nav");
  if (!nav) return;
  nav.innerHTML = `
    <button type="button" class="music-nav-row" data-view="search" aria-selected="${view === "search"}">${icon("search", 15)}<span>${esc(t("music.search"))}</span></button>
    <div class="music-nav-title"><span>${esc(t("music.playlists"))}</span>
      <button type="button" class="icon-btn" data-music="new" data-tooltip="${esc(t("music.newPlaylist"))}" aria-label="${esc(t("music.newPlaylist"))}">${icon("plus", 14)}</button>
    </div>
    <div class="music-nav-list">
      ${library.playlists
        .map(
          (playlist) => `
        <button type="button" class="music-nav-row" data-view="${esc(playlist.id)}" aria-selected="${view === playlist.id}">
          ${playlist.cover ? `<img src="${esc(playlistCover(playlist.cover))}" alt="" loading="lazy"/>` : playlist.tracks[0] ? `<img src="${esc(musicCover(playlist.tracks[0].id, "lo"))}" alt="" loading="lazy"/>` : `<span class="music-nav-blank">${icon("list-music", 14)}</span>`}
          <span>${esc(playlist.name)}</span>
          ${queueSource === playlist.id && playing ? `<span class="music-eq is-playing" aria-hidden="true"><i></i><i></i><i></i></span>` : `<em>${playlist.tracks.length}</em>`}
        </button>`,
        )
        .join("")}
    </div>
    <div class="music-save" hidden></div>
    <button type="button" class="btn btn-ghost music-import" data-music="import">${icon("download", 14)}<span>${esc(t("music.import"))}</span></button>`;
  renderSaveBox();
}

function renderMain(): void {
  const main = overlay?.querySelector<HTMLElement>(".music-main");
  if (!main) return;
  const scroll = main.scrollTop;
  const playlist = playlistById(view);
  if (!playlist) {
    if (view !== "search") view = "search";
    main.innerHTML = `
      <div class="music-search">
        <label class="search music-search-field">
          ${icon("search", 16)}
          <input type="text" name="musicSearch" placeholder="${esc(t("music.searchPlaceholder"))}" autocomplete="off" spellcheck="false" value="${esc(searchText)}"/>
        </label>
      </div>
      <div class="music-list">
        ${
          searching
            ? `<p class="music-hint">${esc(t("music.searching"))}</p>`
            : results.length
              ? results.map((track, position) => trackRow(track, position, "", false, results.length)).join("")
              : searchText
                ? `<p class="music-hint">${esc(t("music.noResults"))}</p>`
                : library.playlists.length
                  ? `<div class="music-search-idle">${icon("audio-lines", 34)}<p>${esc(t("music.welcomeHint"))}</p></div>`
                  : `<div class="music-welcome">
                       <span class="music-welcome-icon">${icon("music", 26)}</span>
                       <h3>${esc(t("music.welcome"))}</h3>
                       <p>${esc(t("music.welcomeHint"))}</p>
                       <div class="music-welcome-actions">
                         <button type="button" class="btn btn-primary" data-music="new">${icon("plus", 14)}<span>${esc(t("music.newPlaylist"))}</span></button>
                         <button type="button" class="btn btn-ghost" data-music="import">${icon("download", 14)}<span>${esc(t("music.import"))}</span></button>
                       </div>
                     </div>`
        }
      </div>`;
    return;
  }
  const total = playlist.tracks.reduce((sum, track) => sum + track.duration, 0);
  const covers = playlist.tracks.slice(0, 4);
  main.innerHTML = `
    <header class="music-head">
      <button type="button" class="music-head-cover${!playlist.cover && covers.length >= 4 ? " is-grid" : ""}" data-music="cover" data-tooltip="${esc(t("music.coverChange"))}" aria-label="${esc(t("music.coverChange"))}">
        ${
          playlist.cover
            ? `<img src="${esc(playlistCover(playlist.cover))}" alt=""/>`
            : covers.length
              ? (covers.length >= 4 ? covers : covers.slice(0, 1)).map((track) => `<img src="${esc(musicCover(track.id, covers.length >= 4 ? "lo" : "hi"))}" alt=""/>`).join("")
              : icon("list-music", 34)
        }
        <span class="music-head-cover-edit" aria-hidden="true">${icon("pencil", 18)}</span>
      </button>
      <div class="music-head-text">
        <span class="music-head-kind">${esc(
          playlist.source.startsWith("spotify:")
            ? t("music.fromSpotify")
            : playlist.source.startsWith("deezer:")
              ? t("music.fromDeezer")
              : playlist.source
                ? t("music.fromYoutube")
                : t("music.playlist"),
        )}</span>
        <h3>${esc(playlist.name)}</h3>
        <span class="music-head-sub">${esc(songsText(playlist.tracks.length))}${total ? ` · ${esc(lengthText(total))}` : ""}</span>
        <div class="music-head-actions">
          <button type="button" class="btn btn-primary" data-music="play-all"${playlist.tracks.length ? "" : " disabled"}>${icon("play", 14)}<span>${esc(t("music.play"))}</span></button>
          <button type="button" class="btn" data-music="shuffle-all"${playlist.tracks.length ? "" : " disabled"}>${icon("shuffle", 14)}<span>${esc(t("music.shuffle"))}</span></button>
          <button type="button" class="btn btn-ghost" data-music="add">${icon("plus", 14)}<span>${esc(t("music.addSongs"))}</span></button>
          <button type="button" class="btn btn-ghost music-save-all" data-music="save-all" data-state="idle" data-glyph="download" style="--p:0"${playlist.tracks.length ? "" : " disabled"}><span class="dl-glyph">${icon("download", 14)}</span><span class="dl-label">${esc(t("music.saveMp3"))}</span></button>
          <button type="button" class="icon-btn music-more" data-music="more" aria-label="${esc(t("music.more"))}" data-tooltip="${esc(t("music.more"))}">${icon("more", 16)}</button>
        </div>
      </div>
    </header>
    <div class="music-list">
      ${
        playlist.tracks.length
          ? playlist.tracks.map((track, position) => trackRow(track, position, playlist.id, true, playlist.tracks.length)).join("")
          : `<div class="music-empty"><strong>${esc(t("music.empty"))}</strong><span>${esc(t("music.emptyHint"))}</span></div>`
      }
    </div>`;
  main.scrollTop = scroll;
  // The disk is looked at when the view changes, and after each saved song.
  const fresh = savedView !== view || savedCount !== viewSongs().tracks.length;
  if (savedView !== view) savedIds = new Set();
  savedView = view;
  savedCount = viewSongs().tracks.length;
  paintSaves();
  if (fresh) void refreshSaved();
}

/** Bring the playing song's row to the middle of the list (nothing when it is not in the shown list). */
function revealCurrent(): void {
  const main = overlay?.querySelector<HTMLElement>(".music-main");
  const row = main?.querySelector<HTMLElement>(".music-row.is-current");
  if (!main || !row) return;
  // Layout sizes, not screen ones: the page may still be scaled by its opening animation.
  const top = row.offsetParent === main ? row.offsetTop : row.offsetTop - main.offsetTop;
  main.scrollTop = Math.max(0, top - (main.clientHeight - row.offsetHeight) / 2);
}

/** Songs coming after the current one: the rest of the list, or what shuffle has not played yet. */
const QUEUE_SHOWN = 60;
function upNext(): number[] {
  if (index < 0) return [];
  if (shuffle) return [...bag].filter((position) => position !== index).sort((left, right) => left - right);
  const after = queue.map((_, position) => position).slice(index + 1);
  return repeat === "all" ? [...after, ...queue.map((_, position) => position).slice(0, index)] : after;
}

let nowShown = "";

function renderNow(): void {
  const now = overlay?.querySelector<HTMLElement>(".music-now");
  if (!now) return;
  const track = current();
  now.classList.toggle("is-idle", !track);
  if (!track) {
    nowShown = "";
    now.innerHTML = `
      <div class="music-idle">
        <span class="music-cover">${icon("music", 26)}</span>
        <div class="music-meta"><strong>${esc(t("music.nothing"))}</strong><span>${esc(t("music.nothingHint"))}</span></div>
      </div>`;
    requestAnimationFrame(placeFrame);
    return;
  }
  const fresh = nowShown !== track.id;
  nowShown = track.id;
  const scroll = now.querySelector<HTMLElement>(".music-queue-list")?.scrollTop ?? 0;
  const bars = peaksFor(track.id)
    .map((peak, bar) => `<i style="height:${Math.round(peak * 100)}%;--n:${bar}"></i>`)
    .join("");
  const source = playlistById(queueSource)?.name ?? "";
  const coming = upNext();
  now.innerHTML = `
    <div class="music-player${fresh ? " is-fresh" : ""}">
      ${videoShown ? `<div class="music-art-box"></div>` : ""}
      <div class="music-now-top">
        <span class="music-cover"><img class="music-art" src="${esc(musicCover(track.id, "hi"))}" alt=""${"__TAURI_INTERNALS__" in window ? ' crossorigin="anonymous"' : ""} decoding="async"/></span>
        <div class="music-meta">
          <strong>${esc(track.title)}</strong>
          <span>${esc(track.artist)}</span>
          ${source ? `<span class="music-source">${icon("list-music", 12)}<span>${esc(source)}</span></span>` : ""}
        </div>
      </div>
      <div class="music-scrub" role="slider" tabindex="0" aria-label="${esc(t("music.seek"))}" aria-valuemin="0" aria-valuemax="${Math.round(duration)}" aria-valuenow="0">
        <div class="fab-bars">${bars}</div>
        <div class="fab-bars is-played">${bars}</div>
        <span class="fab-head"></span>
      </div>
      <div class="music-times"><span data-time>0:00</span><span data-length>0:00</span></div>
      <div class="music-controls">
        <button type="button" class="icon-btn music-ctl" data-music="shuffle" aria-pressed="${shuffle}" data-tooltip="${esc(t("music.shuffle"))}" aria-label="${esc(t("music.shuffle"))}">${icon("shuffle", 17)}</button>
        <button type="button" class="icon-btn music-ctl" data-music="previous" data-tooltip="${esc(t("music.previous"))}" aria-label="${esc(t("music.previous"))}">${icon("skip-back", 19)}</button>
        <button type="button" class="music-play" data-music="toggle" aria-label="${esc(playing ? t("music.pause") : t("music.play"))}">${icon(playing ? "pause" : "play", 20)}</button>
        <button type="button" class="icon-btn music-ctl" data-music="next" data-tooltip="${esc(t("music.next"))}" aria-label="${esc(t("music.next"))}">${icon("skip-forward", 19)}</button>
        <button type="button" class="icon-btn music-ctl" data-music="repeat" aria-pressed="${repeat !== "off"}" data-tooltip="${esc(repeatLabel())}" aria-label="${esc(repeatLabel())}">${icon(repeat === "one" ? "repeat-1" : "repeat", 17)}</button>
      </div>
      <div class="music-extra">
        <button type="button" class="icon-btn music-ctl" data-music="mute" data-tooltip="${esc(muted ? t("music.unmute") : t("music.mute"))}" aria-label="${esc(t("music.mute"))}">${icon(muted || volume === 0 ? "volume-x" : "volume", 16)}</button>
        <input type="range" class="music-volume" min="0" max="100" step="1" value="${muted ? 0 : volume}" style="--fill:${muted ? 0 : volume}%" aria-label="${esc(t("music.volume"))}"/>
        <button type="button" class="icon-btn music-ctl music-video-btn" data-music="video" aria-pressed="${videoShown}" data-tooltip="${esc(videoShown ? t("music.hideVideo") : t("music.showVideo"))}" aria-label="${esc(videoShown ? t("music.hideVideo") : t("music.showVideo"))}">${icon("monitor-play", 16)}</button>
      </div>
    </div>
    ${
      coming.length
        ? `<section class="music-queue">
             <header class="music-queue-head">
               <span>${esc(t("music.upNext"))}</span>
               ${shuffle ? icon("shuffle", 12) : ""}
               <span class="music-queue-count">${coming.length}</span>
             </header>
             <div class="music-queue-list">
               ${coming
                 .slice(0, QUEUE_SHOWN)
                 .map((position) => {
                   const next = queue[position];
                   return `<button type="button" class="music-queue-row" data-queue="${position}">
                     <img src="${esc(musicCover(next.id, "lo"))}" alt="" loading="lazy" decoding="async"/>
                     <span class="music-queue-text"><strong>${esc(next.title)}</strong><span>${esc(next.artist)}</span></span>
                     <span class="music-queue-length">${next.duration ? esc(clockText(next.duration)) : ""}</span>
                   </button>`;
                 })
                 .join("")}
             </div>
           </section>`
        : ""
    }`;
  const list = now.querySelector<HTMLElement>(".music-queue-list");
  if (list && !fresh) list.scrollTop = scroll;
  const art = now.querySelector<HTMLImageElement>(".music-art");
  if (art) {
    const read = () => readTint(art, track.id);
    if (art.complete && art.naturalWidth) read();
    else art.addEventListener("load", read, { once: true });
  }
  paintProgress();
  requestAnimationFrame(placeFrame);
}

const repeatLabel = (): string => (repeat === "one" ? t("music.repeatOne") : repeat === "all" ? t("music.repeatAll") : t("music.repeatOff"));

/** Seek bar and times (cheap: called every frame while shown). */
function paintProgress(): void {
  const value = nowTime();
  if (overlay) {
    const scrub = overlay.querySelector<HTMLElement>(".music-scrub");
    if (scrub) {
      scrub.style.setProperty("--progress", `${duration ? Math.min(100, (value / duration) * 100) : 0}%`);
      scrub.setAttribute("aria-valuenow", String(Math.round(value)));
      scrub.setAttribute("aria-valuemax", String(Math.round(duration)));
      scrub.setAttribute("aria-valuetext", clockText(value));
    }
    const timeLabel = overlay.querySelector<HTMLElement>("[data-time]");
    if (timeLabel) timeLabel.textContent = clockText(value);
    const lengthLabel = overlay.querySelector<HTMLElement>("[data-length]");
    if (lengthLabel) lengthLabel.textContent = clockText(duration);
  }
  paintFabProgress();
}

/** Play/pause state everywhere (page, rows, nav, mini player). */
function paintControls(): void {
  if (overlay) {
    const play = overlay.querySelector<HTMLElement>(".music-play");
    if (play) {
      play.innerHTML = icon(playing ? "pause" : "play", 20);
      play.setAttribute("aria-label", playing ? t("music.pause") : t("music.play"));
    }
    overlay.querySelectorAll(".music-eq").forEach((bars) => bars.classList.toggle("is-playing", playing));
    const mute = overlay.querySelector<HTMLElement>('[data-music="mute"]');
    if (mute) mute.innerHTML = icon(muted || volume === 0 ? "volume-x" : "volume", 16);
    const volumeBar = overlay.querySelector<HTMLInputElement>(".music-volume");
    if (volumeBar) {
      volumeBar.value = String(muted ? 0 : volume);
      volumeBar.style.setProperty("--fill", `${muted ? 0 : volume}%`);
    }
    renderNav();
  }
  paintMini();
  syncWave();
}

function paintAll(): void {
  if (overlay) {
    renderNav();
    renderMain();
    renderNow();
  }
  paintMini();
  syncWave();
}

async function refreshLibrary(next?: MusicLibrary): Promise<void> {
  library = next ?? (await api.musicLibrary());
  if (pageOpen) {
    renderNav();
    renderMain();
  }
}

async function ask(title: string, label: string, value: string, action: string, hint = "", multiline = false): Promise<string | null> {
  let text: string | null = null;
  const answer = await modal({
    title,
    body: `${hint ? `<p class="hint">${esc(hint)}</p>` : ""}
      <label class="field"><span>${esc(label)}</span>${
        multiline
          ? `<textarea name="musicAsk" rows="6" spellcheck="false" autocomplete="off">${esc(value)}</textarea>`
          : `<input name="musicAsk" value="${esc(value)}" maxlength="400" spellcheck="false" autocomplete="off"/>`
      }</label>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: action, value: "ok", kind: "primary" },
    ],
    onOpen: (root) => {
      const field = root.querySelector<HTMLInputElement | HTMLTextAreaElement>('[name="musicAsk"]');
      field?.focus();
      field?.select();
    },
    onSubmit: (choice, root) => {
      if (choice !== "ok") return true;
      text = root.querySelector<HTMLInputElement | HTMLTextAreaElement>('[name="musicAsk"]')?.value.trim() ?? "";
      return text.length > 0;
    },
  });
  return answer === "ok" ? text : null;
}

/** Long work with a busy button: errors become a toast. */
async function busy<T>(button: HTMLElement | null, work: () => Promise<T>, failTitle: string): Promise<T | null> {
  button?.classList.add("is-busy");
  button?.setAttribute("disabled", "");
  try {
    return await work();
  } catch (error) {
    toast("error", failTitle, describe(error));
    return null;
  } finally {
    button?.classList.remove("is-busy");
    button?.removeAttribute("disabled");
  }
}

async function newPlaylist(): Promise<void> {
  const name = await ask(t("music.newPlaylist"), t("music.playlistName"), "", t("music.create"));
  if (!name) return;
  const next = await busy(null, () => api.musicCreatePlaylist(name), t("music.newPlaylist"));
  if (!next) return;
  view = next.playlists[next.playlists.length - 1]?.id ?? view;
  store("musicView", view);
  await refreshLibrary(next);
}

/** Runs an import or update, showing on the import buttons how many songs
 *  were looked up on YouTube so far (Deezer lists). */
async function withProgress<T>(work: () => Promise<T>): Promise<T> {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-music="import"]')];
  const labels = buttons.map((button) => button.querySelector("span")?.textContent ?? "");
  buttons.forEach((button) => (button.disabled = true));
  const stop = await events.onMusicImportProgress(({ done, total }) => {
    if (total <= 0) return;
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-music="import"]')) {
      button.disabled = true;
      button.classList.add("is-matching");
      button.style.setProperty("--done", `${Math.round((done / total) * 100)}%`);
      const span = button.querySelector("span");
      if (span) span.textContent = t("music.matching", { done, total });
    }
  });
  try {
    return await work();
  } finally {
    stop();
    document.querySelectorAll<HTMLButtonElement>('[data-music="import"]').forEach((button) => {
      button.disabled = false;
      button.classList.remove("is-matching");
      button.style.removeProperty("--done");
      const span = button.querySelector("span");
      if (span) span.textContent = labels[0] || t("music.import");
    });
  }
}

/** The Deezer songs no close YouTube upload was found for. */
function showMissed(missed: string[]): void {
  if (!missed.length) return;
  void modal({
    title: t("music.missedTitle"),
    body: `<p class="hint">${esc(t("music.missedHint", { count: missed.length }))}</p>
           <ul class="music-missed">${missed.map((song) => `<li>${esc(song)}</li>`).join("")}</ul>`,
    actions: [{ label: t("common.ok"), value: "ok", kind: "primary" }],
  });
}

/** Several non-empty lines: a pasted list of songs. */
function isList(text: string): boolean {
  return text.split(/\r?\n/).filter((line) => line.trim()).length > 1;
}

/** Spotify showed only part of a playlist: how to add the rest. */
async function showCut(cut: boolean): Promise<void> {
  if (!cut) return;
  await modal({
    title: t("music.cutTitle"),
    body: `<p class="hint">${esc(t("music.cutHint"))}</p>`,
    actions: [{ label: t("common.ok"), value: "ok", kind: "primary" }],
  });
}

async function importPlaylist(): Promise<void> {
  const link = await ask(t("music.importTitle"), t("music.playlistLink"), "", t("music.importButton"), t("music.importHint"), true);
  if (!link) return;
  let name: string | undefined;
  if (isList(link)) {
    const asked = await ask(t("music.newPlaylist"), t("music.listName"), "", t("music.importButton"));
    if (!asked) return;
    name = asked;
  }
  toast("info", t("music.importing"));
  const result = await withProgress(() => busy(null, () => api.musicImportPlaylist(link, name), t("music.importTitle")));
  if (!result) return;
  const next = result.library;
  const made = next.playlists[next.playlists.length - 1];
  view = made?.id ?? view;
  store("musicView", view);
  await refreshLibrary(next);
  if (made) toast("success", made.name, songsText(made.tracks.length));
  await showCut(result.cut);
  showMissed(result.missed);
}

async function addSongs(playlist: MusicPlaylist, button: HTMLElement | null): Promise<void> {
  const input = await ask(t("music.addTitle", { name: playlist.name }), t("music.links"), "", t("music.addButton"), t("music.addHint"), true);
  if (!input) return;
  // Only YouTube links: added as they are. Anything else is looked up on YouTube.
  const youtubeOnly = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .every((line) => /youtu\.?be|^[\w-]{11}$/i.test(line));
  if (youtubeOnly) {
    const result = await busy(button, () => api.musicAddLinks(playlist.id, input), t("music.addSongs"));
    if (!result) return;
    await refreshLibrary(result.library);
    toast("success", t("music.added", { count: result.added }));
    return;
  }
  const result = await withProgress(() => busy(button, () => api.musicAddList(playlist.id, input), t("music.addSongs")));
  if (!result) return;
  await refreshLibrary(result.library);
  toast("success", t("music.added", { count: result.added }));
  showMissed(result.missed);
}

function addMenu(track: MusicTrack, x: number, y: number): void {
  contextMenu(x, y, [
    ...library.playlists.map((playlist) => ({
      icon: "list-music",
      label: playlist.name,
      run: () =>
        void busy(null, () => api.musicAddTracks(playlist.id, [track]), t("music.addTo")).then((next) => {
          if (!next) return;
          void refreshLibrary(next);
          toast("success", t("music.addedTo", { name: playlist.name }));
        }),
    })),
    {
      icon: "plus",
      label: t("music.newPlaylist"),
      run: () =>
        void (async () => {
          const name = await ask(t("music.newPlaylist"), t("music.playlistName"), "", t("music.create"));
          if (!name) return;
          const made = await busy(null, () => api.musicCreatePlaylist(name), t("music.newPlaylist"));
          const playlist = made?.playlists[made.playlists.length - 1];
          if (!playlist) return;
          const next = await busy(null, () => api.musicAddTracks(playlist.id, [track]), t("music.addTo"));
          if (next) {
            await refreshLibrary(next);
            toast("success", t("music.addedTo", { name: playlist.name }));
          }
        })(),
    },
  ]);
}

/** Pick a picture for the playlist's cover. */
async function changeCover(playlist: MusicPlaylist): Promise<void> {
  const next = await busy(null, () => api.musicSetCover(playlist.id, t("music.coverChange")), t("music.coverChange"));
  if (next) await refreshLibrary(next);
}

function moreMenu(playlist: MusicPlaylist, x: number, y: number): void {
  contextMenu(x, y, [
    {
      icon: "folder-open",
      label: t("music.openFolder"),
      run: () => void api.openMusicFolder(playlist.name).catch(() => undefined),
    },
    {
      icon: "pencil",
      label: t("music.rename"),
      run: () =>
        void (async () => {
          const name = await ask(t("music.renameTitle"), t("music.playlistName"), playlist.name, t("common.save"));
          if (!name) return;
          const next = await busy(null, () => api.musicRenamePlaylist(playlist.id, name), t("music.rename"));
          if (next) await refreshLibrary(next);
        })(),
    },
    {
      icon: "pencil",
      label: t("music.coverChange"),
      run: () => void changeCover(playlist),
    },
    ...(playlist.cover
      ? [
          {
            icon: "undo",
            label: t("music.coverReset"),
            run: () =>
              void busy(null, () => api.musicClearCover(playlist.id), t("music.coverReset")).then((next) => next && refreshLibrary(next)),
          },
        ]
      : []),
    ...(playlist.source
      ? [
          {
            icon: "refresh-cw",
            label: playlist.source.startsWith("deezer:")
              ? t("music.syncDeezer")
              : playlist.source.startsWith("spotify:")
                ? t("music.syncSpotify")
                : t("music.sync"),
            run: () =>
              void withProgress(() => busy(null, () => api.musicSyncPlaylist(playlist.id), t("music.sync"))).then(async (result) => {
                if (!result) return;
                void refreshLibrary(result.library);
                toast("success", t("music.synced"));
                await showCut(result.cut);
                showMissed(result.missed);
              }),
          },
        ]
      : []),
    {
      icon: "trash",
      label: t("music.delete"),
      danger: true,
      run: () =>
        void (async () => {
          const answer = await modal({
            title: t("music.delete"),
            body: `<p class="hint">${esc(t("music.deleteText", { name: playlist.name }))}</p>`,
            actions: [
              { label: t("common.cancel"), value: "cancel" },
              { label: t("music.delete"), value: "delete", kind: "danger" },
            ],
          });
          if (answer !== "delete") return;
          const next = await busy(null, () => api.musicDeletePlaylist(playlist.id), t("music.delete"));
          if (!next) return;
          view = "search";
          store("musicView", view);
          await refreshLibrary(next);
        })(),
    },
  ]);
}

async function runSearch(): Promise<void> {
  const query = searchText.trim();
  if (!query) {
    results = [];
    return renderMain();
  }
  searching = true;
  renderMain();
  try {
    results = await api.musicSearch(query);
  } catch (error) {
    results = [];
    toast("error", t("music.search"), describe(error));
  }
  searching = false;
  renderMain();
  overlay?.querySelector<HTMLInputElement>('[name="musicSearch"]')?.focus();
}

export async function openMusic(): Promise<void> {
  if (!enabled || overlay) return;
  try {
    await refreshLibrary();
  } catch (error) {
    toast("error", t("music.title"), describe(error));
    return;
  }
  overlay = fragment(`
    <div class="overlay music-overlay">
      <div class="modal music-modal" role="dialog" aria-modal="true" aria-label="${esc(t("music.title"))}">
        <header class="modal-head"><h2>${esc(t("music.title"))}</h2></header>
        <div class="modal-close-mount">
          <button class="modal-close" data-music="close" aria-label="${esc(t("common.close"))}"><span></span></button>
        </div>
        <div class="music-layout">
          <nav class="music-nav" aria-label="${esc(t("music.playlists"))}"></nav>
          <section class="music-main"></section>
          <aside class="music-now"></aside>
        </div>
      </div>
    </div>`);
  const previousFocus = document.activeElement as HTMLElement | null;
  $("#modal-root").append(overlay);
  pageOpen = true;
  mini?.classList.add("is-page");
  const tint = tints.get(current()?.id ?? "");
  if (tint) applyTint(tint);
  // Opened while a playlist plays: show that playlist at the playing song.
  if (playing && current() && playlistById(queueSource)) {
    view = queueSource;
    store("musicView", view);
  }
  paintAll();
  revealCurrent();
  const page = overlay;

  const close = () => {
    pageOpen = false;
    mini?.classList.remove("is-page");
    window.removeEventListener("keydown", keys, true);
    window.removeEventListener("resize", placeFrame);
    dialogs.disconnect();
    cancelAnimationFrame(frameLoop);
    frameLoop = 0;
    page.remove();
    overlay = null;
    placeFrame();
    syncWave();
    previousFocus?.focus?.();
  };
  const typing = (target: EventTarget | null) => target instanceof HTMLInputElement && target.type === "text" || target instanceof HTMLTextAreaElement;
  const keys = (event: KeyboardEvent) => {
    if (!page.isConnected || document.querySelector(".overlay:not(.music-overlay)")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    } else if (event.key === " " && !typing(event.target) && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      toggle();
    }
  };
  window.addEventListener("keydown", keys, true);
  window.addEventListener("resize", placeFrame);
  page.querySelector(".music-now")?.addEventListener("scroll", placeFrame, { passive: true });
  const dialogs = new MutationObserver(placeFrame);
  dialogs.observe($("#modal-root"), { childList: true });
  page.addEventListener("mousedown", (event) => {
    if (event.target === page) close();
  });

  page.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const navRow = target.closest<HTMLElement>("[data-view]");
    if (navRow) {
      view = navRow.dataset.view ?? "search";
      store("musicView", view);
      renderNav();
      renderMain();
      page.querySelector<HTMLElement>(".music-main")!.scrollTop = 0;
      revealCurrent();
      if (view === "search") page.querySelector<HTMLInputElement>('[name="musicSearch"]')?.focus();
      return;
    }
    const queued = target.closest<HTMLElement>("[data-queue]");
    if (queued) {
      playAt(Number(queued.dataset.queue));
      return;
    }
    const playlist = playlistById(view);
    const rowAction = target.closest<HTMLElement>("[data-row-action]");
    const row = target.closest<HTMLElement>("[data-row]");
    if (rowAction && row) {
      const position = Number(row.dataset.row);
      const action = rowAction.dataset.rowAction;
      if (action === "save") {
        const track = playlist ? playlist.tracks[position] : results[position];
        if (track && fileState(track.id) === "saved") void api.openMusicFolder(playlist?.name ?? "");
        else if (track) void saveSongs([track], playlist?.name ?? "");
        return;
      }
      if (action === "add") {
        const rect = rowAction.getBoundingClientRect();
        const track = results[position];
        if (track) addMenu(track, rect.left, rect.bottom + 4);
      } else if (playlist && action === "remove") {
        void busy(null, () => api.musicRemoveTrack(playlist.id, position), t("music.remove")).then((next) => next && refreshLibrary(next));
      } else if (playlist && (action === "up" || action === "down")) {
        const to = action === "up" ? position - 1 : position + 1;
        void busy(null, () => api.musicMoveTrack(playlist.id, position, to), t("music.moveUp")).then((next) => next && refreshLibrary(next));
      }
      return;
    }
    if (row) {
      const position = Number(row.dataset.row);
      if (playlist) {
        if (queueSource === playlist.id && index === position && current()?.id === playlist.tracks[position]?.id) return toggle();
        playList(playlist.tracks, playlist.id, position);
      } else if (results[position]) {
        playList([results[position]], "", 0);
      }
      return;
    }
    const button = target.closest<HTMLElement>("[data-music]");
    if (!button) return;
    const action = button.dataset.music;
    if (action === "close") close();
    if (action === "new") void newPlaylist();
    if (action === "import") void importPlaylist();
    if (action === "toggle") toggle();
    if (action === "next") next();
    if (action === "previous") previous();
    if (action === "mute") toggleMute();
    if (action === "shuffle") {
      shuffle = !shuffle;
      if (shuffle) refill(index);
      saveState();
      renderNow();
    }
    if (action === "repeat") {
      repeat = repeat === "off" ? "all" : repeat === "all" ? "one" : "off";
      saveState();
      renderNow();
      // The three states look alike at a glance: say which one is on.
      toast("info", repeatLabel(), "", 1800);
    }
    if (action === "video") {
      videoShown = !videoShown;
      renderNow();
    }
    if (playlist && action === "play-all") playList(playlist.tracks, playlist.id, 0);
    if (playlist && action === "shuffle-all") playList(playlist.tracks, playlist.id, 0, true);
    if (playlist && action === "add") void addSongs(playlist, button);
    if (playlist && action === "cover") void changeCover(playlist);
    if (playlist && action === "save-all") {
      if (button.dataset.state === "saved") void api.openMusicFolder(playlist.name);
      else void saveSongs(playlist.tracks, playlist.name);
    }
    if (action === "save-stop") void api.musicSaveCancel();
    if (action === "save-open") void api.openMusicFolder("").catch(() => undefined);
    if (action === "save-dismiss") {
      saveStatus = saveStatus && { ...saveStatus, done: 0, failed: 0, failedIds: [] };
      renderSaveBox();
    }
    if (playlist && action === "more") {
      const rect = button.getBoundingClientRect();
      moreMenu(playlist, rect.left, rect.bottom + 4);
    }
  });
  page.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement;
    if (event.key === "Enter" && target instanceof HTMLInputElement && target.name === "musicSearch") {
      event.preventDefault();
      searchText = target.value;
      void runSearch();
    } else if (event.key === "Enter" && target.matches(".music-row")) {
      target.click();
    }
  });
  page.addEventListener("input", (event) => {
    const target = event.target as HTMLInputElement;
    if (target.name === "musicSearch") searchText = target.value;
    if (target.classList.contains("music-volume")) {
      target.style.setProperty("--fill", `${target.value}%`);
      setVolume(Number(target.value));
      const mute = page.querySelector<HTMLElement>('[data-music="mute"]');
      if (mute) mute.innerHTML = icon(volume === 0 ? "volume-x" : "volume", 16);
    }
  });
  // The waveform is the seek bar: press or drag anywhere on it, arrows move 5 s.
  const scrubTo = (event: PointerEvent): void => {
    const scrub = (event.target as HTMLElement).closest<HTMLElement>(".music-scrub");
    if (!scrub) return;
    seekFromWave(scrub, event.clientX);
    paintProgress();
  };
  page.addEventListener("pointerdown", (event) => {
    const scrub = (event.target as HTMLElement).closest<HTMLElement>(".music-scrub");
    if (!scrub || event.button !== 0) return;
    scrub.setPointerCapture(event.pointerId);
    scrub.classList.add("is-dragging");
    scrubTo(event);
  });
  page.addEventListener("pointermove", (event) => {
    if (event.buttons & 1 && (event.target as HTMLElement).closest(".music-scrub.is-dragging")) scrubTo(event);
  });
  const release = (event: PointerEvent): void => (event.target as HTMLElement).closest?.(".music-scrub")?.classList.remove("is-dragging");
  page.addEventListener("pointerup", release);
  page.addEventListener("pointercancel", release);
  page.addEventListener("keydown", (event) => {
    if (!(event.target as HTMLElement).matches?.(".music-scrub") || !duration) return;
    const step = event.key === "ArrowRight" ? 5 : event.key === "ArrowLeft" ? -5 : 0;
    if (!step) return;
    event.preventDefault();
    seek(Math.min(duration, Math.max(0, nowTime() + step)));
    paintProgress();
  });
  if (view === "search") page.querySelector<HTMLInputElement>('[name="musicSearch"]')?.focus();
  else page.querySelector<HTMLElement>(".music-modal")?.focus();
}

// ---------------------------------------------------------------- floating player (bottom right)

/** The music button in the bottom-right corner; it morphs into a small player card and back. */
let mini: HTMLElement | null = null;
let fabOpen = false;
let fabTrack = "";
function paintFabWave(id: string): void {
  if (!mini || fabTrack === id) return;
  fabTrack = id;
  const bars = peaksFor(id).map((peak) => `<i style="height:${Math.round(peak * 100)}%"></i>`).join("");
  mini.querySelectorAll<HTMLElement>(".fab-bars").forEach((row) => (row.innerHTML = bars));
}

/** Time, length and the played part of the wave (every frame while the card is open). */
function paintFabProgress(): void {
  if (!mini || !fabOpen) return;
  const value = nowTime();
  mini.style.setProperty("--progress", `${duration ? Math.min(100, (value / duration) * 100) : 0}%`);
  mini.querySelector<HTMLElement>("[data-fab-time]")!.textContent = clockText(value);
  mini.querySelector<HTMLElement>("[data-fab-length]")!.textContent = clockText(duration);
}

function paintMini(): void {
  if (!mini) return;
  const track = current();
  mini.hidden = !enabled;
  mini.classList.toggle("is-empty", !track);
  mini.classList.toggle("is-playing", playing);
  if (!playing && fabOpen && mini.classList.contains("is-covered")) setFabOpen(false);
  const face = mini.querySelector<HTMLImageElement>(".fab-art")!;
  const cover = mini.querySelector<HTMLImageElement>(".fab-cover")!;
  if (track) {
    const src = musicCover(track.id, "lo");
    if (!showsPicture(face, src)) {
      face.src = src;
      cover.src = src;
    }
    mini.querySelector<HTMLElement>(".fab-meta strong")!.textContent = track.title;
    mini.querySelector<HTMLElement>(".fab-meta .fab-artist")!.textContent = track.artist;
    const list = playlistById(queueSource);
    mini.querySelector<HTMLElement>(".fab-meta .fab-from")!.textContent = list ? list.name : "";
    paintFabWave(track.id);
  } else {
    face.removeAttribute("src");
    cover.removeAttribute("src");
  }
  const play = mini.querySelector<HTMLElement>('[data-fab="toggle"]')!;
  play.innerHTML = icon(playing ? "pause" : "play", 18);
  play.setAttribute("aria-label", playing ? t("music.pause") : t("music.play"));
  const mute = mini.querySelector<HTMLElement>('[data-fab="mute"]')!;
  const silent = muted || volume === 0;
  mute.innerHTML = icon(silent ? "volume-x" : "volume", 16);
  mute.setAttribute("aria-label", silent ? t("music.unmute") : t("music.mute"));
  const slider = mini.querySelector<HTMLInputElement>(".music-volume")!;
  const shownVolume = muted ? 0 : volume;
  if (!slider.matches(":active")) slider.value = String(shownVolume);
  slider.style.setProperty("--fill", `${shownVolume}%`);
  paintFabProgress();
  fitFab();
}

/** Size the shell to the card so the morph has two real sizes to move between. */
function fitFab(): void {
  if (!mini) return;
  const card = mini.querySelector<HTMLElement>(".fab-card")!;
  mini.style.setProperty("--card-h", `${card.offsetHeight}px`);
}

function setFabOpen(open: boolean): void {
  if (!mini || open === fabOpen) return;
  fabOpen = open;
  fitFab();
  mini.classList.toggle("is-open", open);
  mini.querySelector<HTMLElement>(".fab-card")!.inert = !open;
  mini.querySelector<HTMLElement>(".fab-face")!.setAttribute("aria-expanded", String(open));
  if (open) {
    paintMini();
    startLoop();
  }
}

function seekFromWave(wave: HTMLElement, clientX: number): void {
  if (!duration) return;
  const box = wave.getBoundingClientRect();
  seek(Math.min(1, Math.max(0, (clientX - box.left) / box.width)) * duration);
  paintFabProgress();
}

function mountMini(): void {
  if (mini) return;
  mini = fragment(`
    <div class="music-fab" hidden>
      <button type="button" class="fab-face" data-fab="open" aria-label="${esc(t("side.music"))}" aria-expanded="false">
        <img class="fab-art" alt="" data-missing="own"/>
        <span class="fab-glyph">${icon("music", 20)}</span>
        <span class="fab-eq" aria-hidden="true"><i></i><i></i><i></i></span>
      </button>
      <div class="fab-card" inert>
        <div class="fab-top">
          <img class="fab-cover" alt="" data-missing="own"/>
          <div class="fab-meta">
            <strong></strong>
            <span class="fab-artist"></span>
            <span class="fab-from"></span>
          </div>
          <button type="button" class="fab-icon" data-fab="page" aria-label="${esc(t("music.open"))}" title="${esc(t("music.open"))}">${icon("maximize", 15)}</button>
        </div>
        <div class="fab-empty">
          <strong>${esc(t("music.nothing"))}</strong>
          <span>${esc(t("music.nothingHint"))}</span>
          <button type="button" class="btn" data-fab="page">${esc(t("music.open"))}</button>
        </div>
        <div class="fab-wave" role="slider" tabindex="0" aria-label="${esc(t("music.seek"))}">
          <div class="fab-bars"></div>
          <div class="fab-bars is-played"></div>
          <span class="fab-head"></span>
        </div>
        <div class="fab-times"><span data-fab-time>0:00</span><span data-fab-length>0:00</span></div>
        <div class="fab-controls">
          <div class="fab-transport">
            <button type="button" class="fab-icon" data-fab="previous" aria-label="${esc(t("music.previous"))}">${icon("skip-back", 16)}</button>
            <button type="button" class="fab-play" data-fab="toggle"></button>
            <button type="button" class="fab-icon" data-fab="next" aria-label="${esc(t("music.next"))}">${icon("skip-forward", 16)}</button>
          </div>
          <div class="fab-volume">
            <button type="button" class="fab-icon" data-fab="mute"></button>
            <input class="music-volume" type="range" min="0" max="100" aria-label="${esc(t("music.volume"))}"/>
          </div>
        </div>
      </div>
    </div>`);
  document.body.append(mini);
  const shell = mini;
  // Cover not cached yet: try YouTube's thumbnail once, else show the note glyph.
  shell.querySelectorAll("img").forEach((image) =>
    image.addEventListener("error", () => {
      const cached = /lamusic\.localhost\/thumb\/([^/]+)/.exec(image.src);
      if (cached) image.src = `https://i.ytimg.com/vi/${cached[1]}/mqdefault.jpg`;
      else image.removeAttribute("src");
    }),
  );
  shell.addEventListener("click", (event) => {
    const action = (event.target as HTMLElement).closest<HTMLElement>("[data-fab]")?.dataset.fab;
    if (action === "open") setFabOpen(!fabOpen);
    if (action === "page") {
      setFabOpen(false);
      void openMusic();
    }
    if (action === "toggle") toggle();
    if (action === "next") next();
    if (action === "previous") previous();
    if (action === "mute") toggleMute();
  });
  shell.querySelector<HTMLInputElement>(".music-volume")!.addEventListener("input", (event) => {
    setVolume(Number((event.target as HTMLInputElement).value));
    paintControls();
  });
  const wave = shell.querySelector<HTMLElement>(".fab-wave")!;
  wave.addEventListener("pointerdown", (event) => {
    wave.setPointerCapture(event.pointerId);
    seekFromWave(wave, event.clientX);
  });
  wave.addEventListener("pointermove", (event) => {
    if (wave.hasPointerCapture(event.pointerId)) seekFromWave(wave, event.clientX);
  });
  wave.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowRight" ? 5 : event.key === "ArrowLeft" ? -5 : 0;
    if (!step || !duration) return;
    event.preventDefault();
    seek(Math.min(duration, Math.max(0, nowTime() + step)));
  });
  // Paused/stopped: hide while a page, drawer or dialog is on top (playing: always shown).
  const watchCover = () => {
    const covered = Boolean(
      document.querySelector(
        ".overlay:not(.overlay-out), .drawer-overlay:not(.drawer-out), .profile-overlay:not(.profile-out), .team-layer",
      ),
    );
    shell.classList.toggle("is-covered", covered);
    if (covered && !playing && fabOpen) setFabOpen(false);
  };
  // Pages open on <body>, dialogs in #modal-root: watch both (one check per frame at most).
  let coverQueued = 0;
  const queueCover = () => {
    if (!coverQueued) coverQueued = requestAnimationFrame(() => ((coverQueued = 0), watchCover()));
  };
  const observer = new MutationObserver(queueCover);
  observer.observe(document.body, { childList: true });
  const modalRoot = document.querySelector("#modal-root");
  if (modalRoot) observer.observe(modalRoot, { childList: true });
  watchCover();
  // Click anywhere else (or Escape): fold back into the button.
  document.addEventListener("pointerdown", (event) => {
    if (fabOpen && !shell.contains(event.target as Node)) setFabOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (fabOpen && event.key === "Escape") {
      setFabOpen(false);
      shell.querySelector<HTMLElement>(".fab-face")?.focus();
    }
  });
}

// ---------------------------------------------------------------- start / settings

function showTile(): void {
  const tile = document.querySelector<HTMLElement>("#music-tile");
  if (tile) tile.hidden = !enabled;
}

export const musicOn = (): boolean => enabled;

/** At start-up: nothing loads or plays until the player opens a song. */
export async function initMusic(): Promise<void> {
  mountMini();
  void events.onWindowVisible((visible) => {
    windowVisible = visible;
    if (visible) startLoop();
    else {
      cancelAnimationFrame(frameLoop);
      frameLoop = 0;
    }
    syncWave();
  });
  document.addEventListener("visibilitychange", syncWave);
  void events.onMusicWave((next) => {
    levels = compensate(next, muted ? 0 : volume);
    lastWave = performance.now();
  });
  void events.onMusicControl((action) => {
    if (!enabled) return;
    if (action === "toggle" || action === "next" || action === "previous") wakeSettle = true;
    if (action === "toggle") toggle();
    if (action === "next") next();
    if (action === "previous") previous();
    // The tray player's volume slider and mute button.
    if (action === "mute") toggleMute();
    if (action.startsWith("volume:")) {
      setVolume(Number(action.slice(7)));
      paintControls();
    }
    if (action === "mute" || action.startsWith("volume:")) reportNow();
    // The overlay's volume keys: steps of 5.
    if (action === "volumeUp" || action === "volumeDown") {
      setVolume(volume + (action === "volumeUp" ? 5 : -5));
      paintControls();
    }
  });
  void events.onMusicSave(onSaveStatus);
  void api.musicSaveStatus().then((status) => (saveStatus = status)).catch(() => undefined);
  // Saved progress every 10 s while playing (cheap, survives a crash).
  window.setInterval(() => playing && saveState(), 10_000);
  try {
    const prefs = await api.musicPrefs();
    enabled = prefs.enabled;
    speed = prefs.speed ?? 256;
    if (prefs.overlay) overlayPrefs = prefs.overlay;
    if (prefs.mp3) mp3Prefs = prefs.mp3;
  } catch {
    enabled = false;
  }
  showTile();
  if (!enabled) return;
  try {
    library = await api.musicLibrary();
  } catch {
    library = { playlists: [] };
  }
  loadState();
  paintMini();
  reportNow();
}

/** Settings › Music. Turning it off stops the music and hides everything. */
export async function setMusicEnabled(on: boolean, nextSpeed = speed): Promise<void> {
  if (on === enabled && nextSpeed === speed) return;
  const saved = await api.setMusicPrefs({ enabled: on, speed: nextSpeed, overlay: overlayPrefs });
  speed = saved.speed;
  overlayPrefs = saved.overlay;
  if (saved.enabled === enabled) return;
  enabled = saved.enabled;
  showTile();
  if (!enabled) {
    closeFrame();
    playing = false;
    if (overlay) overlay.querySelector<HTMLElement>('[data-music="close"]')?.click();
  } else {
    library = await api.musicLibrary().catch(() => ({ playlists: [] }));
    loadState();
  }
  paintMini();
  syncWave();
  reportNow();
}
