// Team view: every recording of the same game (the player's own, other accounts',
// and teammates' recordings brought in) played together on the game clock.
// One view is big with its sound; the others play muted beside it. A click
// on a small view makes it the big one at the same moment of the game.

import { api, ApiError, gameImage, type TeamVideo } from "./api";
import { $, esc, toast } from "./dom";
import { errorText, t } from "./i18n";
import { icon } from "./icons";
import championIds from "./data/champion-ids.json";

const ids = championIds as Record<string, number>;
const describe = (error: unknown) => (error instanceof ApiError ? errorText(error.code, error.detail) : errorText("unknown", String(error)));
const clock = (seconds: number) => {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  return `${minutes}:${String(total % 60).padStart(2, "0")}`;
};
const nameOf = (video: TeamVideo) => (video.riotId || video.account).split("#")[0];
const source = (video: TeamVideo) => `http://larec.localhost/${encodeURIComponent(video.path)}?v=${video.modified}`;
const championId = (name: string) => ids[name] ?? 0;
const portrait = (id: number) => gameImage(`v1/champion-icons/${id}.png`);

/**
 * Opens the team view over the Recordings window for the recording at `path`,
 * starting at `gameTime` (seconds of the game clock).
 */
export async function openTeamView(path: string, gameTime: number): Promise<void> {
  let videos: TeamVideo[] = [];
  try {
    videos = await api.teamViews(path);
  } catch (error) {
    return void toast("error", t("team.failed"), describe(error));
  }

  const layer = document.createElement("div");
  layer.className = "team-layer";
  layer.setAttribute("role", "dialog");
  layer.setAttribute("aria-label", t("team.title"));
  $("#modal-root").append(layer);

  let main = 0;
  let playing = false;
  let time = Math.max(0, gameTime);
  let elements: HTMLVideoElement[] = [];
  let timer = 0;
  let seeking = false;

  const length = () => Math.max(1, ...videos.map((video) => video.duration - video.zero));
  const target = (index: number) => time + videos[index].zero;
  const inRange = (index: number) => {
    const at = target(index);
    return at >= 0 && at <= Math.max(videos[index].duration, elements[index]?.duration || 0);
  };

  const render = () => {
    const big = videos[main];
    layer.innerHTML = `
      <header class="team-head">
        <button class="btn btn-ghost" data-team="close">${icon("arrow-left", 14)}<span>${esc(t("team.back"))}</span></button>
        <div class="team-title"><h2>${esc(t("team.title"))}</h2><span>${esc(t("team.count", { n: videos.length }))}</span></div>
        <button class="btn btn-ghost" data-team="import" data-tooltip="${esc(t("team.importHint"))}">${icon("upload", 14)}<span>${esc(t("team.import"))}</span></button>
      </header>
      <div class="team-body">
        <div class="team-stage">
          <video class="team-main" playsinline></video>
          <span class="team-off" hidden>${esc(t("team.notRecording"))}</span>
          <span class="team-who">${esc(nameOf(big))}${big.champion ? ` · ${esc(big.champion)}` : ""}</span>
        </div>
        <aside class="team-side">
          ${videos
            .map(
              (video, index) => `
            <button class="team-tile${index === main ? " is-main" : ""}" data-team-pick="${index}" aria-pressed="${index === main}">
              <video muted playsinline></video>
              <span class="team-tile-name">${championId(video.champion) ? `<img src="${esc(portrait(championId(video.champion)))}" alt="">` : ""}<span>${esc(nameOf(video))}</span></span>
              ${video.imported ? `<span class="team-remove" role="button" tabindex="0" data-team-remove="${index}" data-tooltip="${esc(t("team.remove"))}">${icon("trash", 12)}</span>` : ""}
            </button>`,
            )
            .join("")}
          ${videos.length < 2 ? `<p class="team-empty">${esc(t("team.empty"))}</p>` : ""}
        </aside>
      </div>
      <footer class="team-bar">
        <button class="icon-btn team-play" data-team="play" aria-label="${esc(playing ? t("team.pause") : t("team.play"))}">${icon(playing ? "pause" : "play", 16)}</button>
        <span class="team-time"></span>
        <input class="team-seek" type="range" min="0" max="${Math.ceil(length())}" step="0.1" value="${time}" aria-label="${esc(t("team.seek"))}" />
        <span class="team-length">${clock(length())}</span>
      </footer>`;

    // The big view keeps its sound; the small ones are muted copies.
    const tiles = [...layer.querySelectorAll<HTMLVideoElement>(".team-tile video")];
    const big_ = $<HTMLVideoElement>(".team-main", layer);
    elements = videos.map((video, index) => {
      const element = index === main ? big_ : tiles[index];
      element.preload = "auto";
      element.crossOrigin = "anonymous";
      element.src = source(video);
      element.muted = index !== main;
      element.addEventListener("loadedmetadata", () => place(index, true), { once: true });
      return element;
    });
    tiles[main].removeAttribute("src");
    tiles[main].hidden = true;
    big_.addEventListener("timeupdate", () => {
      if (!seeking && playing && !big_.paused) time = big_.currentTime - videos[main].zero;
      paint();
    });
    paint();
  };

  /** Moves one view to the shared game time; `force` jumps even for a small gap. */
  const place = (index: number, force = false) => {
    const element = elements[index];
    if (!element || element.readyState < 1) return;
    const off = !inRange(index);
    element.classList.toggle("is-off", off);
    if (index === main) $(".team-off", layer).hidden = !off;
    if (off) return void element.pause();
    const at = target(index);
    if (force || Math.abs(element.currentTime - at) > 0.35) element.currentTime = at;
    if (playing && element.paused) void element.play().catch(() => undefined);
    if (!playing && !element.paused) element.pause();
  };

  const paint = () => {
    const seek = layer.querySelector<HTMLInputElement>(".team-seek");
    if (seek && !seeking) seek.value = String(time);
    const label = layer.querySelector(".team-time");
    if (label) label.textContent = clock(time);
  };

  const syncAll = (force = false) => elements.forEach((_, index) => place(index, force));

  const setPlaying = (value: boolean) => {
    playing = value;
    const button = layer.querySelector(".team-play");
    if (button) {
      button.innerHTML = icon(playing ? "pause" : "play", 16);
      button.setAttribute("aria-label", playing ? t("team.pause") : t("team.play"));
    }
    syncAll();
  };

  const pick = (index: number) => {
    if (index === main) return;
    const wasPlaying = playing;
    elements.forEach((element) => element.pause());
    main = index;
    render();
    playing = wasPlaying;
    setPlaying(wasPlaying);
  };

  const reload = async () => {
    const current = videos[main]?.path;
    try {
      videos = await api.teamViews(path);
    } catch (error) {
      return void toast("error", t("team.failed"), describe(error));
    }
    main = Math.max(0, videos.findIndex((video) => video.path === current));
    elements.forEach((element) => element.pause());
    render();
    setPlaying(playing);
  };

  const close = () => {
    window.clearInterval(timer);
    document.removeEventListener("keydown", onKey, true);
    elements.forEach((element) => {
      element.pause();
      element.removeAttribute("src");
      element.load();
    });
    layer.remove();
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      close();
    } else if (event.key === " " && !(event.target instanceof HTMLInputElement)) {
      event.stopPropagation();
      event.preventDefault();
      setPlaying(!playing);
    }
  };
  document.addEventListener("keydown", onKey, true);

  layer.addEventListener("click", (event) => {
    const element = event.target as HTMLElement;
    const remove = element.closest<HTMLElement>("[data-team-remove]");
    if (remove) {
      event.stopPropagation();
      const video = videos[Number(remove.dataset.teamRemove)];
      if (!video) return;
      return void api
        .teamRemove(video.path)
        .then(reload)
        .catch((error) => toast("error", t("team.failed"), describe(error)));
    }
    const tile = element.closest<HTMLElement>("[data-team-pick]");
    if (tile) return pick(Number(tile.dataset.teamPick));
    const action = element.closest<HTMLElement>("[data-team]")?.dataset.team;
    if (action === "close") return close();
    if (action === "play") return setPlaying(!playing);
    if (action === "import") {
      return void api
        .teamImport(t("team.import"))
        .then((added) => {
          if (added > 0) {
            toast("success", t("team.added", { n: added }));
            return reload();
          }
        })
        .catch((error) => toast("error", t("team.failed"), describe(error)));
    }
  });
  layer.addEventListener("input", (event) => {
    const seek = event.target as HTMLInputElement;
    if (!seek.classList.contains("team-seek")) return;
    seeking = true;
    time = Number(seek.value);
    paint();
    syncAll(true);
  });
  layer.addEventListener("change", (event) => {
    if ((event.target as HTMLElement).classList.contains("team-seek")) seeking = false;
  });

  render();
  // Small views drift; they are pulled back to the big one four times a second.
  timer = window.setInterval(() => {
    if (playing) syncAll();
  }, 250);
}
