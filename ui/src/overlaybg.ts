// The picture behind the overlay's panels in the editor and in the positioning window: what the game's screen looks
// like, so a panel can be placed by eye. Three looks: the game's own art from the League client (a champion splash),
// a drawn scene with the game's interface outlined, or a picture the user chose. The loading screen shows ten
// champion cards in two rows. Only an illustration: nothing here reads the game.
import { gameImage } from "./api";
import { demoData, teamsOf } from "./gameoverlay-data";
import { HUD, cardRows, type Area, type CardGeom } from "./overlaysnap";

export type BgKind = "game" | "drawn" | "mine";
export type BgTone = "dark" | "bright";

export interface BgPrefs {
  kind: BgKind;
  tone: BgTone;
}

const KEY = "govBackground";

export function loadBg(): BgPrefs {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<BgPrefs>;
    return {
      kind: saved.kind === "drawn" || saved.kind === "mine" ? saved.kind : "game",
      tone: saved.tone === "bright" ? "bright" : "dark",
    };
  } catch {
    return { kind: "game", tone: "dark" };
  }
}

export function saveBg(prefs: BgPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // Not kept: the next start uses the default.
  }
}

export interface BgOptions {
  prefs: BgPrefs;
  loading: boolean;
  /** Version of the user's own picture, or null when there is none. */
  mine: number | null;
  /** The screen's size and, for the loading screen, where its champion cards are. */
  area: Area;
  card: CardGeom;
}

const esc = (value: string): string => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const pct = (value: number): string => `${(value * 100).toFixed(3)}%`;

/** The stage the panels sit on, as one block: art, shade, then the game's interface or the loading cards. */
function sceneHtml(options: BgOptions): string {
  const { prefs, loading } = options;
  const source = demoData(loading);
  const teams = teamsOf(source, options.card.order);
  const hero = teams[0]?.rows.find((row) => row.me)?.championId || teams[0]?.rows[0]?.championId || 103;
  const art =
    prefs.kind === "mine" && options.mine !== null
      ? `<img class="gp-art" src="${esc(`http://lacache.localhost/x-ovbg/background?v=${options.mine}`)}" alt="" draggable="false" data-fallback="drawn" />`
      : prefs.kind === "game" && !loading
        ? `<img class="gp-art" src="${esc(gameImage(`v1/champion-splashes/${hero}/${hero}000.jpg`))}" alt="" draggable="false" data-fallback="drawn" />`
        : "";
  const drawn = `<div class="gp-drawn"><i class="gp-lane"></i><i class="gp-river"></i></div>`;
  if (loading) {
    // The same geometry the panels snap to (overlaysnap.cardRows): two rows of five, your team on top by default.
    const geometry = cardRows(options.area, options.card);
    const rows = teams
      .slice(0, 2)
      .map((team) => {
        const line = team.ally ? geometry.allies : geometry.enemies;
        const box = `left:${pct(line.x / options.area.w)};top:${pct(line.y / options.area.h)};width:${pct(line.w / options.area.w)};height:${pct(line.h / options.area.h)}`;
        return `<div class="gp-cards${team.ally ? " is-ally" : " is-enemy"}" style="${box};gap:${pct(geometry.gap / line.w)}">${team.rows
          .map((player) => {
            const letter = esc(Array.from(player.champion || player.name || "?")[0]?.toUpperCase() ?? "?");
            const splash = player.championId
              ? `<img src="${esc(gameImage(`v1/champion-loadscreens/${player.championId}/${player.championId}000.jpg`))}" alt="" draggable="false" data-fallback="card" />`
              : "";
            // The game's card: the champion's name, then the plate with runes / round icon / spells, the player's name and a title.
            const plate = `<span class="gp-card-champ">${esc(player.champion)}</span><div class="gp-card-plate"><div class="gp-card-row"><i class="is-rune"></i><i class="is-rune2"></i><i class="is-icon"></i><i class="is-spell is-spell1"></i><i class="is-spell is-spell2"></i></div><span class="gp-card-name">${esc(player.name || player.champion)}</span></div>`;
            return `<div class="gp-card" style="flex:0 0 ${pct(geometry.cardW / line.w)}"><span class="gp-card-letter">${letter}</span>${splash}<i class="gp-card-crest"></i>${plate}</div>`;
          })
          .join("")}</div>`;
      })
      .join("");
    return `${art}${art ? "" : drawn}<div class="gp-shade"></div><div class="gp-loading">${rows}<div class="gp-loadbar"><i></i></div></div>`;
  }
  const place = (id: string): string => {
    const box = HUD.find((entry) => entry.id === id)!;
    return `left:${pct(box.x)};top:${pct(box.y)};width:${pct(box.w)};height:${pct(box.h)}`;
  };
  const slots = Array.from({ length: 6 }, () => "<i></i>").join("");
  return `${art}${art ? "" : drawn}<div class="gp-shade"></div>
    <div class="gp-hud" aria-hidden="true">
      <div class="gp-hud-score" style="${place("score")}"><i></i><i></i><i></i></div>
      <div class="gp-hud-chat" style="${place("chat")}"><i></i><i></i><i></i></div>
      <div class="gp-hud-map" style="${place("minimap")}"><span></span></div>
      <div class="gp-hud-bar" style="${place("abilities")}"><div class="gp-hud-slots">${slots}</div><div class="gp-hud-hp"><i></i></div><div class="gp-hud-mana"><i></i></div></div>
    </div>`;
}

/** Fills `host` with the scene. A picture that does not load is replaced by the drawn scene or a neutral card. */
export function paintBackground(host: HTMLElement, options: BgOptions): void {
  host.className = `gp-bg is-${options.prefs.tone}${options.loading ? " is-loading" : " is-ingame"}`;
  host.innerHTML = sceneHtml(options);
  host.querySelectorAll<HTMLImageElement>("img[data-fallback]").forEach((image) => {
    image.addEventListener("error", () => {
      if (image.dataset.fallback === "drawn") {
        image.insertAdjacentHTML("afterend", `<div class="gp-drawn"><i class="gp-lane"></i><i class="gp-river"></i></div>`);
      }
      image.remove();
    });
  });
}
