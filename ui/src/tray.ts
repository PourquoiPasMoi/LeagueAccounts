// Tray player: the small window Rust opens on a right-click of the tray icon
// while a song is loaded (src-tauri/src/music.rs `open_tray_player`). It is
// created on that click and destroyed when it loses focus, so its frame loop
// only runs while it is on screen.

// Its own copy of the design tokens: importing league.css here made Vite move it
// into a chunk shared with the main window, loaded after polish.css (old look came back).
import "./tray-base.css";
import "./tray.css";
import { api, events, musicCover, type MusicNow } from "./api";
import { icon } from "./icons";
import { t } from "./i18n";
import { showsPicture, watchPictures } from "./pictures";
import { coverTint, peaksFor } from "./wave";

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

let now: MusicNow | null = null;
let tint = "10 132 255";
/** Song whose bars are drawn (one fixed shape per song). */
let barsFor = "";

const clockText = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};

const position = (): number => {
  if (!now) return 0;
  const passed = now.playing && now.at ? (Date.now() - now.at) / 1000 : 0;
  return Math.min(now.duration || Infinity, now.time + passed);
};

function label(button: HTMLElement, name: string, text: string, size: number): void {
  button.innerHTML = icon(name, size);
  button.setAttribute("aria-label", text);
  button.title = text;
}

const volumeBar = $<HTMLInputElement>(".tp-volume-bar");
volumeBar.setAttribute("aria-label", t("music.volume"));
let dragging = false;
const showVolume = (value: number) => {
  volumeBar.value = String(value);
  volumeBar.style.setProperty("--fill", `${value}%`);
};
volumeBar.addEventListener("pointerdown", () => (dragging = true));
window.addEventListener("pointerup", () => (dragging = false));
volumeBar.addEventListener("input", () => {
  showVolume(Number(volumeBar.value));
  void api.musicTray(`volume:${Number(volumeBar.value)}`);
});
// Wheel over the player: volume in steps of 5.
document.addEventListener(
  "wheel",
  (event) => {
    if (!now) return;
    event.preventDefault();
    const value = Math.min(100, Math.max(0, Number(volumeBar.value) + (event.deltaY < 0 ? 5 : -5)));
    showVolume(value);
    void api.musicTray(`volume:${value}`);
  },
  { passive: false },
);

function paint(): void {
  if (!now) {
    void api.musicTray("close");
    return;
  }
  const cover = $<HTMLImageElement>(".tp-cover");
  const src = musicCover(now.id, "hi");
  if (!showsPicture(cover, src)) {
    cover.crossOrigin = "anonymous";
    cover.src = src;
    $(".tp-glow").style.backgroundImage = `url('${src}')`;
  }
  if (barsFor !== now.id) {
    barsFor = now.id;
    const bars = peaksFor(now.id).map((peak) => `<i style="height:${Math.round(peak * 100)}%"></i>`).join("");
    document.querySelectorAll<HTMLElement>(".tp-bars").forEach((row) => (row.innerHTML = bars));
  }
  $(".tp-text strong").textContent = now.title;
  $(".tp-text strong").title = now.title;
  $(".tp-text span").textContent = now.artist;
  label($('[data-tray="toggle"]'), now.playing ? "pause" : "play", now.playing ? t("music.pause") : t("music.play"), 18);
  label($('[data-tray="mute"]'), now.volume === 0 ? "volume-x" : "volume", now.volume === 0 ? t("music.unmute") : t("music.mute"), 15);
  // Not while the slider is being dragged (the player answers each step).
  if (!dragging) showVolume(now.volume);
  document.body.classList.toggle("is-playing", now.playing);
}

watchPictures();
$<HTMLImageElement>(".tp-cover").addEventListener("load", (event) => {
  const image = event.target as HTMLImageElement;
  // The stand-in of a cover that did not load gives no colour.
  if (image.dataset.broken) return;
  const read = coverTint(image);
  if (read) {
    tint = read;
    document.body.style.setProperty("--music-tint", tint);
  }
});

function frame(): void {
  const value = position();
  const length = now?.duration ?? 0;
  $("[data-time]").textContent = clockText(value);
  $("[data-length]").textContent = clockText(length);
  document.body.style.setProperty("--progress", `${length ? Math.min(100, (value / length) * 100) : 0}%`);
  requestAnimationFrame(frame);
}

label($('[data-tray="previous"]'), "skip-back", t("music.previous"), 16);
label($('[data-tray="next"]'), "skip-forward", t("music.next"), 16);
label($('[data-tray="open"]'), "maximize", t("music.openApp"), 14);
label($('[data-tray="quit"]'), "x", t("music.quitApp"), 14);

document.addEventListener("click", (event) => {
  const action = (event.target as HTMLElement).closest<HTMLElement>("[data-tray]")?.dataset.tray;
  if (action) void api.musicTray(action as "toggle" | "next" | "previous" | "mute" | "open" | "quit");
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") void api.musicTray("close");
  if (event.key === " ") {
    event.preventDefault();
    void api.musicTray("toggle");
  }
});
document.addEventListener("contextmenu", (event) => event.preventDefault());

void events.onMusicNow((next) => {
  now = next;
  paint();
});
void api.musicNow().then((next) => {
  now = next;
  paint();
  requestAnimationFrame(frame);
});
