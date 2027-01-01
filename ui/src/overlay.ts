// Music overlay: a small now playing box above other programs (Settings ›
// Music). Locked, the mouse goes through the window; unlocked with its key it
// can be dragged and its buttons work. Redrawn once a second, no animation
// loop, so it costs nothing beside a game.
import "./tray-base.css";
import "./overlay.css";
import { api, events, musicCover, type MusicNow, type OverlayState } from "./api";
import { icon } from "./icons";
import { t } from "./i18n";
import { watchPictures } from "./pictures";
import { coverTint, peaksFor } from "./wave";

const find = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;

const box = find(".ov");
const cover = find<HTMLImageElement>(".ov-cover");
const title = find(".ov-text strong");
const artist = find(".ov-text span");
const bars = document.querySelectorAll<HTMLElement>(".ov-bars");
const playButton = find<HTMLButtonElement>('[data-overlay="toggle"]');
const muteButton = find<HTMLButtonElement>('[data-overlay="mute"]');
const volumeBar = find<HTMLInputElement>(".ov-volume-bar");

let now: MusicNow | null = null;
let shown = "";
/** The volume last shown (-1 = none yet), and the slider being dragged. */
let volume = -1;
let sliding = false;
let volumeNote = 0;

const clockText = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

/** Where the song is right now: the last report plus the time since. */
function position(): number {
  if (!now) return 0;
  const time = now.time + (now.playing && now.at ? (Date.now() - now.at) / 1000 : 0);
  return now.duration ? Math.min(time, now.duration) : time;
}

function label(button: HTMLElement, name: Parameters<typeof icon>[0], text: string, size: number): void {
  button.innerHTML = icon(name, size);
  button.setAttribute("aria-label", text);
}

function paintTime(): void {
  const time = position();
  const share = now?.duration ? Math.min(1, time / now.duration) : 0;
  document.body.style.setProperty("--progress", `${(share * 100).toFixed(2)}%`);
  find("[data-time]").textContent = clockText(time);
  find("[data-length]").textContent = clockText(now?.duration ?? 0);
}

function showVolume(value: number): void {
  volumeBar.value = String(value);
  volumeBar.style.setProperty("--fill", `${value}%`);
  label(muteButton, value === 0 ? "volume-x" : "volume", t(value === 0 ? "music.unmute" : "music.mute"), 13);
}

/** A changed volume takes the artist's line for a moment (the volume keys
 *  work while the box is locked, with no slider to look at). */
function paintVolume(): void {
  const next = now ? Math.round(now.volume) : -1;
  if (next === volume) return;
  const first = volume < 0;
  volume = next;
  if (next < 0) return;
  if (!sliding) showVolume(next);
  if (first) return;
  window.clearTimeout(volumeNote);
  volumeNote = window.setTimeout(() => {
    volumeNote = 0;
    artist.textContent = now?.artist ?? "";
  }, 1500);
}

function paint(): void {
  document.body.classList.toggle("is-playing", Boolean(now?.playing));
  document.body.classList.toggle("is-empty", !now);
  title.textContent = now?.title || t("overlay.nothing");
  paintVolume();
  artist.textContent = now && volumeNote ? `${t("music.volume")} ${volume} %` : (now?.artist ?? "");
  label(playButton, now?.playing ? "pause" : "play", t(now?.playing ? "music.pause" : "music.play"), 12);
  const id = now?.id ?? "";
  if (id !== shown) {
    shown = id;
    if (id) {
      cover.src = musicCover(id, "hi");
      const html = peaksFor(id)
        .map((peak) => `<i style="height:${Math.round(peak * 100)}%"></i>`)
        .join("");
      bars.forEach((row) => (row.innerHTML = html));
    } else {
      cover.removeAttribute("src");
      bars.forEach((row) => (row.innerHTML = ""));
      document.body.style.removeProperty("--music-tint");
    }
  }
  paintTime();
}

function applyState(state: OverlayState): void {
  box.dataset.design = state.design;
  document.body.style.setProperty("--ov-opacity", String(state.opacity / 100));
  document.body.classList.toggle("is-unlocked", state.unlocked);
}

watchPictures();
cover.crossOrigin = "anonymous";
cover.addEventListener("load", () => {
  // The stand-in of a cover that did not load gives no colour.
  const tint = cover.dataset.broken ? null : coverTint(cover);
  if (tint) document.body.style.setProperty("--music-tint", tint);
  else if (cover.dataset.broken) document.body.style.removeProperty("--music-tint");
});

label(find('[data-overlay="previous"]'), "skip-back", t("music.previous"), 13);
label(find('[data-overlay="next"]'), "skip-forward", t("music.next"), 13);
label(find('[data-overlay="lock"]'), "lock", t("overlay.lock"), 12);

document.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLElement>("[data-overlay]");
  if (!button) return;
  const action = button.dataset.overlay;
  if (action === "lock") void api.overlayUnlock(false);
  else if (action === "toggle" || action === "next" || action === "previous" || action === "mute") void api.musicTray(action);
});

// Volume: the slider, and the wheel anywhere over the unlocked box (steps of 5).
const sendVolume = (value: number): void => {
  showVolume(value);
  void api.musicTray(`volume:${value}`);
};
volumeBar.setAttribute("aria-label", t("music.volume"));
volumeBar.addEventListener("pointerdown", () => (sliding = true));
window.addEventListener("pointerup", () => (sliding = false));
window.addEventListener("pointercancel", () => (sliding = false));
volumeBar.addEventListener("input", () => sendVolume(Number(volumeBar.value)));
document.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    if (!now || !event.deltaY || !document.body.classList.contains("is-unlocked")) return;
    sendVolume(Math.min(100, Math.max(0, Number(volumeBar.value) + (event.deltaY < 0 ? 5 : -5))));
  },
  { passive: false },
);
document.addEventListener("contextmenu", (event) => event.preventDefault());

// Dragging: the window follows the pointer's travel on the screen.
let drag: { x: number; y: number } | null = null;
let travel: { dx: number; dy: number } | null = null;
let sending = false;

async function sendTravel(): Promise<void> {
  if (sending) return;
  sending = true;
  while (travel) {
    const { dx, dy } = travel;
    travel = null;
    await api.overlayDrag("move", dx, dy).catch(() => undefined);
  }
  sending = false;
  if (!drag) void api.overlayDrag("end", 0, 0);
}

box.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || (event.target as HTMLElement).closest("button, input")) return;
  if (!document.body.classList.contains("is-unlocked")) return;
  drag = { x: event.screenX, y: event.screenY };
  box.setPointerCapture(event.pointerId);
  document.body.classList.add("is-dragging");
  void api.overlayDrag("start", 0, 0);
});
box.addEventListener("pointermove", (event) => {
  if (!drag) return;
  travel = { dx: event.screenX - drag.x, dy: event.screenY - drag.y };
  void sendTravel();
});
const drop = (): void => {
  if (!drag) return;
  drag = null;
  document.body.classList.remove("is-dragging");
  if (!sending) void api.overlayDrag("end", 0, 0);
};
box.addEventListener("pointerup", drop);
box.addEventListener("pointercancel", drop);

void events.onMusicNow((next) => {
  now = next;
  paint();
});
void events.onOverlayState(applyState);
void api.overlayState().then(applyState);
void api.musicNow().then((first) => {
  now = first;
  paint();
});
window.setInterval(() => now?.playing && paintTime(), 1000);
paint();
