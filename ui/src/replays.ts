// Replays page: League's own replays of whole games, kept by the app so they
// are not lost when the client forgets them, opened in the game, and driven
// from here (time, pause, speed, interface) through the replay's local API.

import { api, ApiError, championIcon, events, type AccountView, type Replay, type ReplayPlayback, type ReplayPlayer, type ReplaysView } from "./api";
import { $, esc, fragment, leave, modal, toast } from "./dom";
import { errorText, localeTag, t } from "./i18n";
import { icon } from "./icons";
import { itemImage, loadGameAssets, spellImage } from "./gameinfo";
import championMeta from "./data/champion-meta.json";

const META = championMeta as Record<string, { n: string }>;
const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Internal names that do not match the display name. */
const SPECIAL: Record<string, number> = { monkeyking: 62, nunu: 20, renata: 888 };
const CHAMPION_IDS: Record<string, number> = Object.fromEntries(Object.entries(META).map(([id, meta]) => [key(meta.n), Number(id)]));
const championId = (name: string): number => SPECIAL[key(name)] ?? CHAMPION_IDS[key(name)] ?? 0;
const championLabel = (name: string): string => META[String(championId(name))]?.n ?? name;

const clock = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
};
const megabytes = (bytes: number) => `${(bytes / 1048576).toFixed(bytes < 104857600 ? 1 : 0)} MB`;
const failure = (error: unknown): string =>
  error instanceof ApiError ? errorText(error.code, error.detail) : errorText("unknown");
const SPEEDS = [0.5, 1, 2, 4, 8];

let opened = false;

/** `focus`: a replay file name to show first. */
export async function openReplays(focus?: string): Promise<void> {
  if (opened) return;
  opened = true;
  const previous = document.activeElement as HTMLElement | null;
  const overlay = fragment(`
    <div class="overlay rp-overlay">
      <div class="modal rp-modal" role="dialog" aria-modal="true" aria-label="${esc(t("rp.title"))}">
        <div class="modal-close-mount"><button class="modal-close" data-rp="close" aria-label="${esc(t("common.close"))}"><span></span></button></div>
        <header class="rp-head">
          <h2>${esc(t("rp.title"))}</h2>
          <span class="rp-head-note" data-rp-summary></span>
          <label class="toggle-row rp-keep" data-tooltip="${esc(t("rp.keepHint"))}">
            <span>${esc(t("rp.keep"))}</span>
            <input type="checkbox" data-rp-keep />
            <span class="switch"></span>
          </label>
          <button class="btn btn-ghost" data-rp="folder">${icon("folder-open", 15)}<span>${esc(t("rp.openFolder"))}</span></button>
        </header>
        <div class="rp-layout">
          <aside class="rp-list"><div class="rp-list-scroll" data-rp-list></div></aside>
          <section class="rp-detail" data-rp-detail></section>
        </div>
        <footer class="rp-player" data-rp-player hidden></footer>
      </div>
    </div>`).firstElementChild as HTMLElement;
  $("#modal-root").append(overlay);

  const list = overlay.querySelector<HTMLElement>("[data-rp-list]")!;
  const detail = overlay.querySelector<HTMLElement>("[data-rp-detail]")!;
  const player = overlay.querySelector<HTMLElement>("[data-rp-player]")!;
  const summary = overlay.querySelector<HTMLElement>("[data-rp-summary]")!;
  const keep = overlay.querySelector<HTMLInputElement>("[data-rp-keep]")!;

  let view: ReplaysView | null = null;
  let accounts: AccountView[] = [];
  let selected: string | null = focus ?? null;
  let playback: ReplayPlayback | null = null;
  let busy = false;
  let pollTimer = 0;

  const mine = new Set<string>();
  const isMine = (person: ReplayPlayer) => mine.has(key(`${person.name}#${person.tag}`));
  const me = (replay: Replay): ReplayPlayer | undefined => replay.players.find(isMine);

  const playable = (replay: Replay): boolean => !view?.gamePatch || replay.version.split(".").slice(0, 2).join(".") === view.gamePatch;

  const renderList = () => {
    if (!view) {
      list.innerHTML = `<div class="rp-empty">${esc(t("rp.loading"))}</div>`;
      return;
    }
    if (!view.replays.length) {
      list.innerHTML = `<div class="rp-empty">${esc(t("rp.none"))}</div>`;
      return;
    }
    const dayFormat = new Intl.DateTimeFormat(localeTag(), { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    const timeFormat = new Intl.DateTimeFormat(localeTag(), { hour: "2-digit", minute: "2-digit" });
    let lastDay = "";
    list.innerHTML = view.replays
      .map((replay, index) => {
        const day = dayFormat.format(new Date(replay.modifiedMs));
        const head = day !== lastDay ? `<div class="rp-day">${esc(day)}</div>` : "";
        lastDay = day;
        const person = me(replay);
        const result = person ? (person.win ? "win" : "loss") : "";
        const champion = person ? championId(person.champion) : 0;
        return `${head}
          <button class="rp-row${replay.name === selected ? " is-current" : ""}${result ? ` is-${result}` : ""}" data-rp-name="${esc(replay.name)}" style="--k:${Math.min(index, 20)}">
            ${champion ? `<img class="rp-row-icon" src="${esc(championIcon(champion))}" alt="" loading="lazy" />` : `<span class="rp-row-icon rp-row-blank">${icon("film", 16)}</span>`}
            <span class="rp-row-main">
              <b>${esc(person ? championLabel(person.champion) : replay.name.replace(/\.rofl$/i, ""))}</b>
              <span>${person ? `${person.kills}/${person.deaths}/${person.assists} · ` : ""}${clock(replay.lengthMs / 1000)} · ${esc(timeFormat.format(new Date(replay.modifiedMs)))}</span>
            </span>
            <span class="rp-row-side">
              ${result ? `<span class="rp-result is-${result}">${esc(t(result === "win" ? "rp.win" : "rp.loss"))}</span>` : ""}
              ${view?.recordings[replay.name] ? `<span class="rp-recorded" data-tooltip="${esc(t("rp.recordedHint"))}">${icon("film", 12)}</span>` : ""}
              <span class="rp-patch${playable(replay) ? "" : " is-old"}">${esc(replay.patch)}</span>
            </span>
          </button>`;
      })
      .join("");
  };

  const playerRow = (person: ReplayPlayer, longest: number) => {
    const champion = championId(person.champion);
    return `
      <tr class="${isMine(person) ? "is-me" : ""}">
        <td class="rp-who">
          ${champion ? `<img src="${esc(championIcon(champion))}" alt="" />` : ""}
          <span><b>${esc(person.name || "?")}</b><small>${esc(championLabel(person.champion))} · ${esc(t("rp.level", { n: person.level }))}</small></span>
        </td>
        <td class="rp-spells">${person.spells.map((spell) => spellImage(spell, 20)).join("")}</td>
        <td class="rp-kda"><b>${person.kills}/${person.deaths}/${person.assists}</b></td>
        <td class="rp-num">${person.cs}</td>
        <td class="rp-num">${(person.gold / 1000).toFixed(1)}k</td>
        <td class="rp-dmg"><span><i style="width:${longest ? Math.round((person.damage / longest) * 100) : 0}%"></i></span><em>${person.damage.toLocaleString(localeTag())}</em></td>
        <td class="rp-num">${person.vision}</td>
        <td class="rp-items">${person.items.map((item) => itemImage(item, 24)).join("")}</td>
      </tr>`;
  };

  const team = (replay: Replay, side: number) => {
    const people = replay.players.filter((person) => person.team === side);
    if (!people.length) return "";
    const won = people[0].win;
    const longest = Math.max(1, ...replay.players.map((person) => person.damage));
    const kills = people.reduce((sum, person) => sum + person.kills, 0);
    return `
      <div class="rp-team ${won ? "is-win" : "is-loss"}">
        <div class="rp-team-head"><b>${esc(t(won ? "rp.win" : "rp.loss"))}</b><span>${esc(t(side === 100 ? "rp.blue" : "rp.red"))} · ${esc(t("rp.kills", { n: kills }))}</span></div>
        <table>
          <colgroup><col class="c-who" /><col class="c-spells" /><col class="c-kda" /><col class="c-num" /><col class="c-num" /><col class="c-dmg" /><col class="c-num" /><col class="c-items" /></colgroup>
          <thead><tr><th>${esc(t("rp.player"))}</th><th></th><th>KDA</th><th>CS</th><th>${esc(t("rp.gold"))}</th><th>${esc(t("rp.damage"))}</th><th>${esc(t("rp.vision"))}</th><th>${esc(t("rp.items"))}</th></tr></thead>
          <tbody>${people.map((person) => playerRow(person, longest)).join("")}</tbody>
        </table>
      </div>`;
  };

  const renderDetail = () => {
    const replay = view?.replays.find((item) => item.name === selected);
    if (!replay) {
      detail.innerHTML = `<div class="rp-placeholder">${icon("film", 28)}<p>${esc(t(view?.replays.length ? "rp.pick" : "rp.noneLong"))}</p></div>`;
      return;
    }
    const person = me(replay);
    const date = new Intl.DateTimeFormat(localeTag(), { dateStyle: "full", timeStyle: "short" }).format(new Date(replay.modifiedMs));
    const canPlay = playable(replay);
    const note = !view?.clientRunning ? t("rp.needClient") : canPlay ? "" : t("rp.oldPatch", { patch: replay.patch });
    const places = [replay.kept ? t("rp.kept") : t("rp.notKept"), replay.inClient ? t("rp.inClient") : ""].filter(Boolean).join(" · ");
    detail.innerHTML = `
      <div class="rp-detail-scroll">
        <div class="rp-hero${person ? (person.win ? " is-win" : " is-loss") : ""}">
          <div class="rp-hero-text">
            <h3>${esc(person ? championLabel(person.champion) : replay.name)}</h3>
            <p>${esc(date)}</p>
            <div class="rp-facts">
              <span><small>${esc(t("rp.length"))}</small><b>${clock(replay.lengthMs / 1000)}</b></span>
              <span><small>${esc(t("rp.patch"))}</small><b>${esc(replay.patch)}</b></span>
              <span><small>${esc(t("rp.server"))}</small><b>${esc(replay.platform)}</b></span>
              <span><small>${esc(t("rp.size"))}</small><b>${megabytes(replay.size)}</b></span>
            </div>
          </div>
          <div class="rp-actions">
            ${view?.watch === false ? "" : `<button class="btn btn-primary" data-rp="watch" ${canPlay && view?.clientRunning && !busy ? "" : "disabled"}>${icon("play", 15)}<span>${esc(t("rp.watch"))}</span></button>`}
            ${view?.recordings[replay.name] ? `<button class="btn btn-ghost" data-rp="recording">${icon("film", 15)}<span>${esc(t("rp.openRecording"))}</span></button>` : ""}
            <button class="btn btn-ghost" data-rp="show">${icon("folder-open", 15)}<span>${esc(t("rp.show"))}</span></button>
            <button class="btn btn-ghost rp-delete" data-rp="delete">${icon("trash", 15)}<span>${esc(t("rp.delete"))}</span></button>
          </div>
        </div>
        ${note ? `<p class="rp-note">${esc(note)}</p>` : ""}
        <p class="rp-where">${esc(places)}</p>
        ${team(replay, 100)}${team(replay, 200)}
      </div>`;
  };

  const renderPlayer = () => {
    if (!playback) {
      player.hidden = true;
      return;
    }
    player.hidden = false;
    const length = playback.length || 1;
    player.innerHTML = `
      <span class="rp-live">${esc(t("rp.nowPlaying"))}</span>
      <button class="btn btn-icon" data-rp="back" aria-label="${esc(t("rp.back10"))}" data-tooltip="${esc(t("rp.back10"))}">−10</button>
      <button class="btn btn-icon rp-play" data-rp="toggle" aria-label="${esc(t(playback.paused ? "rp.play" : "rp.pause"))}">${icon(playback.paused ? "play" : "pause", 16)}</button>
      <button class="btn btn-icon" data-rp="forward" aria-label="${esc(t("rp.forward10"))}" data-tooltip="${esc(t("rp.forward10"))}">+10</button>
      <span class="rp-time">${clock(playback.time)}</span>
      <input class="rp-seek" type="range" min="0" max="${Math.floor(length)}" step="1" value="${Math.floor(playback.time)}" aria-label="${esc(t("rp.seek"))}" />
      <span class="rp-time">${clock(length)}</span>
      <div class="segmented rp-speeds" role="group" aria-label="${esc(t("rp.speed"))}">
        ${SPEEDS.map((speed) => `<button data-rp-speed="${speed}" aria-pressed="${Math.abs(playback!.speed - speed) < 0.01}">${speed}×</button>`).join("")}
      </div>
      <button class="btn btn-ghost" data-rp="hud" data-tooltip="${esc(t("rp.hudHint"))}">${esc(t("rp.hud"))}</button>`;
  };

  let dragging = false;
  const poll = async () => {
    window.clearTimeout(pollTimer);
    if (!opened) return;
    if (!document.hidden && !dragging) {
      const next = await api.replayPlayback().catch(() => null);
      const changed = JSON.stringify(next) !== JSON.stringify(playback);
      playback = next;
      if (changed) renderPlayer();
    }
    pollTimer = window.setTimeout(() => void poll(), playback ? 1000 : 4000);
  };

  const control = async (change: { time?: number; paused?: boolean; speed?: number }) => {
    const next = await api.replayControl(change).catch(() => null);
    if (next) {
      playback = next;
      renderPlayer();
    }
  };

  const load = async () => {
    try {
      const [next, saved] = await Promise.all([api.replaysList(), accounts.length ? Promise.resolve(accounts) : api.listAccounts().catch(() => [] as AccountView[])]);
      accounts = saved;
      mine.clear();
      for (const account of accounts) mine.add(key(account.name));
      view = next;
      keep.checked = next.keep;
      if (!selected || !next.replays.some((replay) => replay.name === selected)) selected = next.replays[0]?.name ?? null;
      const kept = next.replays.filter((replay) => replay.kept);
      summary.textContent = t("rp.summary", { n: next.replays.length, size: megabytes(kept.reduce((sum, replay) => sum + replay.size, 0)) });
    } catch (error) {
      toast("error", t("rp.title"), failure(error));
      view = view ?? { replays: [], keptFolder: "", clientFolder: "", keep: true, watch: true, gamePatch: "", clientRunning: false, recordings: {} };
    }
    renderList();
    renderDetail();
  };

  const watch = async (name: string) => {
    busy = true;
    renderDetail();
    try {
      await api.replayWatch(name);
      toast("success", t("rp.starting"), t("rp.startingHint"));
      window.setTimeout(() => void poll(), 2500);
    } catch (error) {
      toast("error", t("rp.watchFailed"), failure(error));
    } finally {
      busy = false;
      renderDetail();
    }
  };

  const remove = async (name: string) => {
    const answer = await modal({
      title: t("rp.deleteTitle"),
      body: `<p>${esc(t("rp.deleteBody"))}</p>`,
      actions: [
        { label: t("common.cancel"), value: "cancel", kind: "ghost" },
        { label: t("rp.delete"), value: "delete", kind: "danger" },
      ],
    });
    if (answer !== "delete") return;
    try {
      await api.replayDelete(name);
      if (selected === name) selected = null;
      await load();
    } catch (error) {
      toast("error", t("rp.delete"), failure(error));
    }
  };

  overlay.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target === overlay) return close();
    const row = target.closest<HTMLElement>("[data-rp-name]");
    if (row) {
      selected = row.dataset.rpName!;
      list.querySelectorAll(".rp-row.is-current").forEach((element) => element.classList.remove("is-current"));
      row.classList.add("is-current");
      renderDetail();
      return;
    }
    const speed = target.closest<HTMLElement>("[data-rp-speed]");
    if (speed) return void control({ speed: Number(speed.dataset.rpSpeed) });
    const action = target.closest<HTMLElement>("[data-rp]")?.dataset.rp;
    if (!action) return;
    if (action === "close") return close();
    if (action === "folder") return void api.replayOpenFolder(null).catch((error) => toast("error", t("rp.openFolder"), failure(error)));
    if (action === "show" && selected) return void api.replayOpenFolder(selected).catch((error) => toast("error", t("rp.show"), failure(error)));
    if (action === "watch" && selected) return void watch(selected);
    if (action === "delete" && selected) return void remove(selected);
    if (action === "recording" && selected && view?.recordings[selected]) {
      const path = view.recordings[selected];
      close();
      return void import("./recordings").then(({ openRecordings }) => openRecordings(path));
    }
    if (!playback) return;
    if (action === "toggle") return void control({ paused: !playback.paused });
    if (action === "back") return void control({ time: Math.max(0, playback.time - 10) });
    if (action === "forward") return void control({ time: Math.min(playback.length || Infinity, playback.time + 10) });
    if (action === "hud") {
      hudVisible = !hudVisible;
      return void api.replayInterface(hudVisible);
    }
  });
  let hudVisible = true;

  player.addEventListener("input", (event) => {
    const seek = event.target as HTMLInputElement;
    if (!seek.classList.contains("rp-seek")) return;
    dragging = true;
    const time = player.querySelector<HTMLElement>(".rp-time");
    if (time) time.textContent = clock(Number(seek.value));
  });
  player.addEventListener("change", (event) => {
    const seek = event.target as HTMLInputElement;
    if (!seek.classList.contains("rp-seek")) return;
    dragging = false;
    void control({ time: Number(seek.value) });
  });

  keep.addEventListener("change", () => {
    api.replaySetKeep(keep.checked).catch((error) => {
      keep.checked = !keep.checked;
      toast("error", t("rp.keep"), failure(error));
    });
  });

  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !document.querySelector(".overlay:not(.rp-overlay)")) {
      event.preventDefault();
      close();
    }
  };
  document.addEventListener("keydown", onKey, true);
  const unlisten = await events.onReplaysChanged(() => void load()).catch(() => null);

  function close() {
    if (!opened) return;
    opened = false;
    window.clearTimeout(pollTimer);
    document.removeEventListener("keydown", onKey, true);
    unlisten?.();
    void leave(overlay, "overlay-out");
    previous?.focus?.();
  }

  renderList();
  renderDetail();
  void loadGameAssets().then(() => renderDetail());
  await load();
  void poll();
}
