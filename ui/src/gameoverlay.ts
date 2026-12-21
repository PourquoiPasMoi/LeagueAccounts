// Game overlay: both teams of the game being played in a small window above the game (Settings > Experimental).
// Locked, the mouse goes through it; unlocked with its key it can be dragged. It draws only what Rust sends
// (every few seconds while it is on screen), with no loop of its own, so it costs nothing beside a game.
import "./tray-base.css";
import "./design-light.css";
import "./gameoverlay-panel.css";
import "./gameoverlay.css";
import { api, events, type GameAssets, type GameOverlayData, type GameOverlayState, type OverlayPanel, type OverlayStage } from "./api";
import { demoData, teamsOf } from "./gameoverlay-data";
import { alignFor, armImages, panelClass, panelHtml, panelStyle, teamsFor } from "./gameoverlay-render";
import { DEFAULT_CARD } from "./overlaysnap";
import { loadChampions, onChampionsLoaded } from "./champions";
import { t } from "./i18n";

const find = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;

// Which panel this window is: its label says (game-overlay, game-overlay-allies, game-overlay-enemies).
const query = new URLSearchParams(location.search);
const windowLabel = (window as unknown as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } }).__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "";
const inApp = windowLabel !== "";
const panel: OverlayPanel = windowLabel.endsWith("-allies") ? "allies" : windowLabel.endsWith("-enemies") ? "enemies" : ((query.get("panel") as OverlayPanel | null) ?? "all");

const DEFAULT_STAGE: OverlayStage = {
  enabled: true, style: "rows", opacity: 90, scale: 100, teamColour: true, layout: "combined", teams: "both",
  columns: ["champion", "name", "rank", "kda", "cs", "items"], sections: ["clock", "totals", "damage"], positions: {}, card: { ...DEFAULT_CARD }, spellTimers: true, spellHeadStart: 2,
};

// The browser preview: ?panel=allies&style=cards&loading=1&layout=cards&area=1920x1080&scale=120&opacity=80&columns=champion,name,rank&sections=damage&colour=0&unlocked=1
function stageFromQuery(): OverlayStage {
  const stage: OverlayStage = { ...DEFAULT_STAGE };
  const style = query.get("style");
  if (style === "table" || style === "rows" || style === "cards" || style === "text") stage.style = style;
  stage.scale = Number(query.get("scale") ?? 100);
  stage.opacity = Number(query.get("opacity") ?? 90);
  if (query.has("columns")) stage.columns = (query.get("columns") ?? "").split(",").filter(Boolean);
  if (query.has("sections")) stage.sections = (query.get("sections") ?? "").split(",").filter(Boolean);
  if (query.get("colour") === "0") stage.teamColour = false;
  const teams = query.get("teams");
  if (teams === "allies" || teams === "enemies") stage.teams = teams;
  const layout = query.get("layout");
  if (layout === "split" || layout === "cards") stage.layout = layout;
  return stage;
}

const gov = find(".gov");
armImages(gov);
const scaler = find(".gov-scale");
let state: GameOverlayState | null = null;
let stage: OverlayStage = inApp ? DEFAULT_STAGE : stageFromQuery();
let loading = !inApp && query.get("loading") === "1";
let data: GameOverlayData | null = null;
let unlocked = query.get("unlocked") === "1";
let assets: GameAssets | null = null;
let assetsLoading = false;
let fitted = "";
/** Running spell timers: key to the moment it ends (ms). Kept by Rust for the whole game; this is its copy. */
let timers: Record<string, number> = {};
let timerTick = 0;
let zonesKey = "";
/** The game's area in physical pixels, from Rust (the per card layout sizes its blocks from it). */
let area: [number, number] | null = (() => {
  const match = /^(\d+)x(\d+)$/.exec(query.get("area") ?? "");
  return match ? [Number(match[1]), Number(match[2])] : null;
})();

/** Tells Rust how big the window must be (the box with its scale). */
function fit(): void {
  const width = Math.ceil(gov.offsetWidth * (stage.scale / 100));
  const height = Math.ceil(gov.offsetHeight * (stage.scale / 100));
  const key = `${width}x${height}`;
  if (key === fitted || !width || !height) return;
  fitted = key;
  void api.gameOverlayFit(width, height).catch(() => undefined);
}

function render(): void {
  const inGame = state ? state.inGame : false;
  const live = Boolean(data?.game || data?.stats?.roster?.players.length) && (inApp ? inGame : false);
  const source = live ? data! : demoData(loading);
  const teams = teamsFor(teamsOf(source, loading ? stage.card.order : "lobby"), stage, panel);
  gov.className = panelClass(stage, loading);
  gov.setAttribute("style", panelStyle(stage, loading, area ? alignFor(stage, { w: area[0], h: area[1] }, window.devicePixelRatio || 1) : null));
  scaler.style.setProperty("--scale", String(stage.scale / 100));
  document.body.classList.toggle("is-unlocked", unlocked);
  const clicks = stage.spellTimers && !loading && !unlocked && (inApp ? inGame && state?.shown !== false : query.get("timers") === "1");
  gov.innerHTML = panelHtml({ teams, clock: source.stats?.gameTime ?? null, stage, loading, sample: !live, assets, unlocked, timers: clicks });
  if (!assets && !assetsLoading) {
    assetsLoading = true;
    void api
      .buildAssets()
      .then((loaded) => {
        assets = loaded;
        render();
      })
      .catch(() => undefined);
  }
  fit();
  paintTimers();
  reportZones();
}

/** The cooldown count over each spell icon that has a timer running (a dimmed icon and the seconds left, like the game's own). */
function paintTimers(): void {
  const now = Date.now();
  let running = false;
  gov.querySelectorAll<HTMLElement>("[data-spell]").forEach((icon) => {
    const end = timers[icon.dataset.spell ?? ""];
    const left = end ? Math.ceil((end - now) / 1000) : 0;
    icon.classList.toggle("is-cooling", left > 0);
    let label = icon.querySelector<HTMLElement>(".gov-spell-time");
    if (left > 0) {
      running = true;
      if (!label) {
        label = document.createElement("b");
        label.className = "gov-spell-time";
        icon.append(label);
      }
      label.textContent = String(left);
    } else label?.remove();
  });
  // Players marked as having a rune that shortens summoner spell cooldowns.
  gov.querySelectorAll<HTMLElement>("[data-haste-key]").forEach((holder) => {
    const marked = (timers[holder.dataset.hasteKey ?? ""] ?? 0) > now;
    holder.classList.toggle("is-marked", marked);
    holder.title = t(marked ? "gov.hasteMarked" : "gov.hasteMaybe");
    holder.dataset.bonus = marked ? `+${holder.dataset.mark}` : "";
  });
  // One light timer while a count runs; none otherwise.
  if (running && !timerTick) timerTick = window.setInterval(paintTimers, 500);
  else if (!running && timerTick) {
    window.clearInterval(timerTick);
    timerTick = 0;
  }
}

/** Tells Rust where the spell icons are (physical pixels inside the window), so the mouse reaches the window only over one. */
function reportZones(): void {
  if (!inApp) return;
  const dpr = window.devicePixelRatio || 1;
  const active = state?.shown !== false && Boolean(state?.inGame) && !loading && stage.spellTimers && !unlocked;
  const zones = active
    ? [...gov.querySelectorAll<HTMLElement>("[data-spell]")].map((icon) => {
        const box = icon.getBoundingClientRect();
        return [box.left * dpr, box.top * dpr, box.width * dpr, box.height * dpr].map(Math.round);
      })
    : [];
  const key = JSON.stringify(zones);
  if (key === zonesKey) return;
  zonesKey = key;
  void api.gameOverlaySpellZones(zones).catch(() => undefined);
}

function applyTimers(next: Record<string, number>): void {
  timers = next ?? {};
  paintTimers();
}

gov.addEventListener("click", (event) => {
  const icon = (event.target as HTMLElement).closest<HTMLElement>("[data-spell]");
  if (!icon || unlocked) return;
  const key = icon.dataset.spell ?? "";
  const base = Number(icon.dataset.cd);
  // The boots and the known runes, plus the rune a right click marked for this player.
  const holder = icon.closest<HTMLElement>("[data-haste-key]");
  const marked = holder && (timers[holder.dataset.hasteKey ?? ""] ?? 0) > Date.now();
  const haste = Number(icon.dataset.haste ?? 0) + (marked ? Number(holder.dataset.mark ?? 0) : 0);
  if (!key || !(base > 0)) return;
  if (inApp) void api.gameOverlaySpellClick(key, base, haste).then(applyTimers).catch(() => undefined);
  else {
    // The browser preview keeps its timers here.
    if ((timers[key] ?? 0) > Date.now()) delete timers[key];
    else timers[key] = Date.now() + spellSeconds(base, haste, stage.spellHeadStart) * 1000;
    paintTimers();
  }
});

/** A right click on a player's spells: counts (or stops counting) a rune that shortens their cooldowns for this game. */
gov.addEventListener("contextmenu", (event) => {
  const holder = (event.target as HTMLElement).closest<HTMLElement>("[data-haste-key]");
  if (!holder || unlocked) return;
  const key = holder.dataset.hasteKey ?? "";
  if (inApp) void api.gameOverlayHasteMark(key).then(applyTimers).catch(() => undefined);
  else {
    if ((timers[key] ?? 0) > Date.now()) delete timers[key];
    else timers[key] = Number.MAX_SAFE_INTEGER;
    paintTimers();
  }
});

/** The length of a spell timer: the cooldown shortened by the haste (rounded to whole seconds, like the game shows it)
 *  minus the head start, never under one second. Rust does the same when it starts a timer. */
export function spellSeconds(base: number, haste: number, headStart: number): number {
  return Math.max(1, Math.round((base * 100) / (100 + haste)) - headStart);
}

function applyState(next: GameOverlayState): void {
  state = next;
  stage = next.config;
  area = next.area ?? null;
  loading = next.loading;
  unlocked = next.unlocked;
  document.body.classList.toggle("is-hidden", next.shown === false);
  fitted = "";
  render();
}

document.addEventListener("click", (event) => {
  if ((event.target as HTMLElement).closest('[data-gov="lock"]')) void api.gameOverlayUnlock(false);
});
document.addEventListener("contextmenu", (event) => event.preventDefault());

// Dragging the unlocked box: the window follows the pointer's travel on the screen.
let drag: { x: number; y: number } | null = null;
let travel: { dx: number; dy: number } | null = null;
let sending = false;

async function sendTravel(): Promise<void> {
  if (sending) return;
  sending = true;
  while (travel) {
    const { dx, dy } = travel;
    travel = null;
    await api.gameOverlayDrag("move", dx, dy).catch(() => undefined);
  }
  sending = false;
  if (!drag) void api.gameOverlayDrag("end", 0, 0);
}

gov.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || (event.target as HTMLElement).closest("button") || !document.body.classList.contains("is-unlocked")) return;
  drag = { x: event.screenX, y: event.screenY };
  gov.setPointerCapture(event.pointerId);
  document.body.classList.add("is-dragging");
  void api.gameOverlayDrag("start", 0, 0);
});
gov.addEventListener("pointermove", (event) => {
  if (!drag) return;
  travel = { dx: event.screenX - drag.x, dy: event.screenY - drag.y };
  void sendTravel();
});
const drop = (): void => {
  if (!drag) return;
  drag = null;
  document.body.classList.remove("is-dragging");
  if (!sending) void api.gameOverlayDrag("end", 0, 0);
};
gov.addEventListener("pointerup", drop);
gov.addEventListener("pointercancel", drop);

// The window is made hidden-looking until Rust says it is shown (then it rises in); the browser preview shows at once.
if (inApp) document.body.classList.add("is-hidden");
void events.onGameOverlayState(applyState);
void events.onGameOverlayData((next) => {
  data = next;
  render();
});
if (inApp) {
  void events.onGameOverlayTimers(applyTimers);
  void api.gameOverlayTimers().then(applyTimers).catch(() => undefined);
}
void api
  .gameOverlayState()
  .then((state) => applyState(state))
  .catch(() => {
    document.body.classList.remove("is-hidden");
    render();
  });
void api
  .gameOverlayData()
  .then((first) => {
    data = first;
    render();
  })
  .catch(() => undefined);
void loadChampions();
onChampionsLoaded(render);
render();
