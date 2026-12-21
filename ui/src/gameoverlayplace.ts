// The positioning window: the game's screen at true size on the monitor the game runs on, with the overlay's panels at
// their real size to drag, snap and align (the same stage as the editor's, overlayplacer.ts). Done saves the places and
// closes, Cancel or Esc closes without saving. An ordinary window: the game is not touched and nothing is drawn over it.
import "./tray-base.css";
import "./design-light.css";
import "./gameoverlay-panel.css";
import "./overlayplacer.css";
import "./gameoverlayplace.css";
import { api, type OverlayPlaceInfo } from "./api";
import { loadChampions, onChampionsLoaded } from "./champions";
import { esc } from "./dom";
import { t } from "./i18n";
import { loadBg } from "./overlaybg";
import { Placer } from "./overlayplacer";

const host = document.querySelector<HTMLElement>("[data-host]")!;
const bar = document.querySelector<HTMLElement>("[data-bar]")!;

async function start(): Promise<void> {
  const info: OverlayPlaceInfo | null = await api.gameOverlayPlaceInfo().catch(() => null);
  if (!info) return void api.gameOverlayPlaceClose().catch(() => undefined);
  const { profile, stage, config, monitor } = info;
  const mine = await api.gameOverlayBackground().catch(() => ({ exists: false, version: 0 }));
  const bg = loadBg();
  if (bg.kind === "mine" && !mine.exists) bg.kind = "game";
  let guides = true;
  try {
    guides = (JSON.parse(localStorage.getItem("govEditor") ?? "{}") as { guides?: boolean }).guides !== false;
  } catch {
    guides = true;
  }
  const placer = new Placer(
    host,
    {
      area: { w: monitor.width, h: monitor.height },
      factor: monitor.scale || 1,
      loading: stage === "loading",
      stage: config,
      assets: null,
      bg: { prefs: bg, mine: mine.exists ? mine.version : null },
      guides,
      readOnly: false,
    },
    config.positions,
    { commit: () => undefined },
  );
  void api.buildAssets().then((assets) => placer.update({ assets })).catch(() => undefined);
  void loadChampions();
  onChampionsLoaded(() => placer.render());

  bar.innerHTML = `
    <div class="gpl-title" title="${esc(t("gov.place.moveBar"))}"><b>${esc(t("gov.place.title"))}</b><span>${esc(t("gov.place.help"))}</span></div>
    <div class="gpl-actions">
      <button type="button" class="btn btn-ghost" data-act="reset">${esc(t("gov.resetAll"))}</button>
      <button type="button" class="btn btn-ghost" data-act="cancel">${esc(t("common.cancel"))}</button>
      <button type="button" class="btn btn-primary" data-act="done">${esc(t("gov.place.done"))}</button>
    </div>`;

  let closing = false;
  const finish = async (save: boolean): Promise<void> => {
    if (closing) return;
    closing = true;
    if (save) await api.setGameOverlayPositions(profile, stage, placer.places()).catch(() => undefined);
    await api.gameOverlayPlaceClose().catch(() => undefined);
  };
  bar.addEventListener("click", (event) => {
    const act = (event.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "done") void finish(true);
    else if (act === "cancel") void finish(false);
    else if (act === "reset") placer.clearAll();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      void finish(false);
    } else if (event.key === "Enter" && !event.repeat) {
      event.preventDefault();
      void finish(true);
    }
  });
  // The bar can be dragged by its title when it covers a panel.
  const title = bar.querySelector<HTMLElement>(".gpl-title")!;
  title.addEventListener("pointerdown", (event) => {
    const rect = bar.getBoundingClientRect();
    const offset = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    bar.style.animation = "none";
    bar.style.transform = "none";
    bar.style.left = `${rect.left}px`;
    bar.style.top = `${rect.top}px`;
    title.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent): void => {
      bar.style.left = `${Math.min(window.innerWidth - rect.width, Math.max(0, next.clientX - offset.x))}px`;
      bar.style.top = `${Math.min(window.innerHeight - rect.height, Math.max(0, next.clientY - offset.y))}px`;
    };
    const stop = (): void => {
      title.removeEventListener("pointermove", move);
      title.removeEventListener("pointerup", stop);
      title.removeEventListener("pointercancel", stop);
    };
    title.addEventListener("pointermove", move);
    title.addEventListener("pointerup", stop);
    title.addEventListener("pointercancel", stop);
    event.preventDefault();
  });
  // The bar moves to the opposite edge by itself when a panel is under it (until it is dragged by hand), so a panel's
  // top is never hidden behind it. The animation of its first appearance ends first, so the move can glide.
  let manual = false;
  bar.addEventListener("animationend", () => (bar.style.animation = "none"));
  title.addEventListener("pointerdown", () => (manual = true));
  const avoid = (): void => {
    if (manual) return;
    const own = bar.getBoundingClientRect();
    const hits = (rect: DOMRect): boolean => rect.left < own.right && rect.right > own.left && rect.top < own.bottom + 8 && rect.bottom > own.top - 8;
    const covered = [...host.querySelectorAll<HTMLElement>(".gp-panel")].some((panel) => hits(panel.getBoundingClientRect()));
    // Only the other edge is tried: if panels are there too the bar stays where it is.
    if (covered) bar.classList.toggle("is-bottom");
  };
  window.addEventListener("pointerup", () => window.setTimeout(avoid, 60));
  window.setTimeout(avoid, 350);
  // The bar steps out of the way while a panel is dragged.
  host.addEventListener("pointerdown", () => bar.classList.add("is-away"));
  window.addEventListener("pointerup", () => bar.classList.remove("is-away"));
  window.addEventListener("pointercancel", () => bar.classList.remove("is-away"));
  window.addEventListener("blur", () => bar.classList.remove("is-away"));
}

void start();
