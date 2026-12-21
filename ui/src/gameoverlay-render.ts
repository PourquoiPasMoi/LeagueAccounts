// The game overlay's markup, shared by the overlay windows and the editor's live preview in Settings: one
// function turns a stage's settings (style, columns, sections) and the teams' numbers into HTML. Styles:
// table (labelled columns), rows (compact lines), cards (one card per player), text (no plate).
import { championIcon, gameImage, type GameAssets, type OverlayPanel, type OverlayStage } from "./api";
import { t, type MessageKey } from "./i18n";
import { icon } from "./icons";
import type { OverlayRow, OverlayTeam } from "./gameoverlay-data";
import { CARD_INSET, cardRows } from "./overlaysnap";

export const COLUMN_IDS = [
  "champion", "name", "rank", "record", "winrate", "form", "mastery", "spells", "level", "kda", "kdaRatio", "cs", "csMin", "items", "vision", "gold", "respawn",
] as const;
export const SECTION_IDS = ["clock", "totals", "objectives", "damage"] as const;
/** Numbers that exist only once the match runs (the loading screen has the client's list alone). */
export const LIVE_COLUMNS = new Set<string>(["level", "kda", "kdaRatio", "cs", "csMin", "items", "vision", "gold", "respawn"]);
export const LIVE_SECTIONS = new Set<string>(["clock", "totals", "objectives"]);

export const columnLabel = (id: string): string => t(`gov.col.${id}` as MessageKey);
export const sectionLabel = (id: string): string => t(`gov.sec.${id}` as MessageKey);

const esc = (value: string): string => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export interface PanelInput {
  teams: OverlayTeam[];
  /** Game clock in seconds, or null before the match. */
  clock: number | null;
  stage: OverlayStage;
  loading: boolean;
  /** Invented players, for placing a panel or previewing a look. */
  sample: boolean;
  assets: GameAssets | null;
  unlocked: boolean;
  /** Spell icons take clicks (a cooldown count over the icon): in game, with the stage's switch on. */
  timers?: boolean;
}

const SHORT_TIER: Record<string, string> = {
  IRON: "I", BRONZE: "B", SILVER: "S", GOLD: "G", PLATINUM: "P", EMERALD: "E", DIAMOND: "D", MASTER: "M", GRANDMASTER: "GM", CHALLENGER: "C",
};
const DIVISION: Record<string, string> = { I: "1", II: "2", III: "3", IV: "4" };
/** Table column widths (px). */
const WIDTH: Record<string, number> = {
  champion: 30, name: 138, rank: 124, record: 62, winrate: 44, form: 50, mastery: 64, spells: 44, level: 30, kda: 78, kdaRatio: 38, cs: 32, csMin: 40,
  items: 166, vision: 32, gold: 48, respawn: 36,
};

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const percent = (value: number): string => `${Math.round(value * 100)}%`;
const tone = (rate: number): string => (rate >= 0.52 ? "is-good" : rate < 0.48 ? "is-bad" : "");
const points = (value: number): string =>
  value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 100_000 ? `${Math.round(value / 1000)}k` : value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);

function itemImage(input: PanelInput, id: number, size: number): string {
  const path = input.assets?.items[id]?.icon;
  return path
    ? `<img src="${esc(gameImage(path))}" alt="" width="${size}" height="${size}" draggable="false" />`
    : `<span class="gov-blank" style="width:${size}px;height:${size}px"></span>`;
}

function itemGold(input: PanelInput, row: OverlayRow): number {
  return row.items.reduce((sum, id) => sum + (input.assets?.items[id]?.price ?? 0), 0);
}

/** A cell's HTML, or "" when the player has nothing for it (a bot has no rank or mastery): no dashes. `compact` drops the parts that need room (LP, labels). */
function cell(input: PanelInput, column: string, row: OverlayRow, size: "table" | "rows" | "cards"): string {
  const compact = size !== "table";
  // Losses the client did not give: only the wins are shown, never a win rate made of half the numbers.
  const known = row.losses !== null;
  const games = row.wins + (row.losses ?? 0);
  const rate = known && games ? row.wins / games : 0;
  switch (column) {
    case "champion": {
      const level = input.stage.columns.includes("level") && row.level !== null ? `<em>${row.level}</em>` : "";
      const letter = esc(Array.from(row.champion || row.name || "?")[0]?.toUpperCase() ?? "?");
      const picture = row.championId ? `<img src="${esc(championIcon(row.championId))}" alt="" data-letter="${letter}" draggable="false" />` : `<span class="gov-blank">${letter}</span>`;
      return `<span class="gov-champ">${picture}${level}</span>`;
    }
    case "name": {
      const name = row.name || (row.bot ? row.champion : "") || t("live.hidden");
      const bot = row.bot ? `<small class="is-muted">${esc(t("live.bot"))}</small>` : "";
      const dead = row.dead ? `<small class="gov-dead">${esc(t("live.respawn", { seconds: Math.ceil(row.respawn) }))}</small>` : "";
      return `<span class="gov-who"><b class="gov-name">${esc(name)}</b>${bot}${dead}</span>`;
    }
    case "rank": {
      if (row.bot) return "";
      if (!row.tier) return `<span class="gov-rank is-muted">${esc(t("live.unranked"))}</span>`;
      const code = `${SHORT_TIER[row.tier] ?? row.tier[0]}${DIVISION[row.division] ?? ""}`;
      return `<span class="gov-rank"><img class="gov-crest" src="/league/crests/${esc(row.tier.toLowerCase())}.svg" alt="" draggable="false" /><b>${esc(code)}</b>${compact ? "" : `<small>${row.lp} LP</small>`}</span>`;
    }
    case "record":
      if (row.bot || !games) return "";
      return `<span class="gov-record">${known ? `${row.wins}-${row.losses}` : esc(t("gov.winsOnly", { n: row.wins }))}</span>`;
    case "winrate":
      return row.bot || !known || !games ? "" : `<span class="gov-rate ${tone(rate)}">${esc(percent(rate))}</span>`;
    case "form": {
      if (row.bot || !row.recentGames) return "";
      const form = row.recentWins / row.recentGames;
      return `<span class="gov-form ${tone(form)}" title="${esc(t("gov.formHint"))}">${row.recentWins}-${row.recentGames - row.recentWins}</span>`;
    }
    case "mastery":
      return row.masteryLevel ? `<span class="gov-mastery"><b>M${row.masteryLevel}</b><small>${esc(points(row.masteryPoints))}</small></span>` : "";
    case "spells": {
      // Summoner spell haste: the boots' (from the items), the player's own runes when they are known, and a rune
      // that only a right click can add for the others (their two trees are all that is listed).
      const itemHaste = input.timers ? row.items.reduce((sum, item) => sum + (input.assets?.summonerHaste?.[item] ?? 0), 0) : 0;
      const runeHaste = input.assets?.runeHaste ?? {};
      const exact = row.perks.length > 0;
      const known = exact ? row.perks.reduce((sum, perk) => sum + (runeHaste[perk] ?? 0), 0) : 0;
      const trees = input.assets?.hasteTrees ?? [];
      const maybe = !exact && !row.bot && row.runeStyles.some((tree) => trees.includes(tree));
      // What a mark adds: only where it is possible (their trees allow it, or the trees are not known).
      const markable = !exact && !row.bot && (maybe || row.runeStyles.length === 0) ? Math.max(0, ...Object.values(runeHaste)) : 0;
      const haste = itemHaste + known;
      const list = row.spells.map((id) => {
        const spell = input.assets?.spells[id];
        const picture = spell?.icon ? `<img src="${esc(gameImage(spell.icon))}" alt="" draggable="false" />` : `<span class="gov-blank"></span>`;
        // A click starts the spell's cooldown count: the length is the client's, shortened by the haste the player's items give.
        if (!input.timers || !spell?.cooldown) return picture;
        const key = `${row.team}:${row.championId || row.name}:${id}`;
        return `<span class="gov-spell" data-spell="${esc(key)}" data-cd="${spell.cooldown}" data-haste="${haste}">${picture}</span>`;
      });
      if (!list.length) return "";
      const hasteKey = `haste:${row.team}:${row.championId || row.name}`;
      const attributes = input.timers && markable ? ` data-haste-key="${esc(hasteKey)}" data-mark="${markable}"${maybe ? ` data-maybe="1" title="${esc(t("gov.hasteMaybe"))}"` : ""}` : "";
      return `<span class="gov-spells${maybe && input.timers ? " is-maybe" : ""}"${attributes}>${list.join("")}</span>`;
    }
    case "level":
      return row.level === null ? "" : `<span class="gov-num">${row.level}</span>`;
    case "kda":
      return row.kills === null ? "" : `<span class="gov-kda"><b>${row.kills}/<i>${row.deaths}</i>/${row.assists}</b></span>`;
    case "kdaRatio": {
      if (row.kills === null) return "";
      const ratio = (row.kills + (row.assists ?? 0)) / Math.max(1, row.deaths ?? 0);
      return `<span class="gov-num ${ratio >= 3 ? "is-good" : ratio < 1.5 ? "is-bad" : ""}">${ratio.toFixed(1)}</span>`;
    }
    case "cs":
      return row.cs === null ? "" : `<span class="gov-num">${row.cs}</span>`;
    case "csMin":
      return row.csMin === null ? "" : `<span class="gov-num">${row.csMin.toFixed(1)}</span>`;
    case "vision":
      return row.vision === null ? "" : `<span class="gov-num">${Math.round(row.vision)}</span>`;
    case "gold": {
      const gold = itemGold(input, row);
      return row.kills === null || !gold ? "" : `<span class="gov-num">${gold >= 1000 ? `${(gold / 1000).toFixed(1)}k` : gold}</span>`;
    }
    case "items": {
      const list = row.items.filter((id) => id > 0).slice(0, 7);
      const px = size === "table" ? 22 : 18;
      return list.length ? `<span class="gov-items">${list.map((id) => itemImage(input, id, px)).join("")}</span>` : "";
    }
    case "respawn":
      return row.dead ? `<span class="gov-num is-bad">${Math.ceil(row.respawn)}s</span>` : "";
    default:
      return "";
  }
}

function teamHead(input: PanelInput, team: OverlayTeam, sections: string[]): string {
  const stat = (label: MessageKey, value: string | number) => `<span>${esc(t(label))} <b>${value}</b></span>`;
  const parts: string[] = [];
  if (sections.includes("totals") && team.kills !== null) {
    parts.push(stat("live.kills", team.kills));
    const gold = team.rows.reduce((sum, row) => sum + itemGold(input, row), 0);
    if (gold) parts.push(stat("live.itemGold", gold >= 1000 ? `${(gold / 1000).toFixed(1)}k` : gold));
  }
  if (sections.includes("objectives") && team.kills !== null) {
    parts.push(stat("live.towers", team.towers ?? 0), stat("live.dragons", team.dragons ?? 0), stat("live.barons", team.barons ?? 0));
  }
  return `<header class="gov-team-head"><h3>${esc(t(team.ally ? "live.yourTeam" : "live.enemyTeam"))}</h3>${parts.length ? `<span class="gov-totals">${parts.join("")}</span>` : ""}</header>`;
}

function mixBar(team: OverlayTeam): string {
  if (!team.mix) return "";
  const { ad, ap } = team.mix;
  return `<div class="gov-mix" aria-hidden="true"><span class="gov-mix-ad" style="flex:${ad}">${ad >= 0.15 ? `${esc(t("gov.ad"))} ${percent(ad)}` : ""}</span><span class="gov-mix-ap" style="flex:${ap}">${ap >= 0.15 ? `${esc(t("gov.ap"))} ${percent(ap)}` : ""}</span></div>`;
}

const STATE = (row: OverlayRow): string => `${row.me ? " is-me" : ""}${row.dead ? " is-dead" : ""}`;
const IDENTITY = new Set(["champion", "name", "level"]);
const NUMBERS = new Set(["kda", "kdaRatio", "cs", "csMin", "vision", "gold", "respawn"]);

function tableTeam(input: PanelInput, team: OverlayTeam, columns: string[], sections: string[]): string {
  // The level is a badge on the champion when both are shown.
  const shown = columns.filter((column) => !(column === "level" && columns.includes("champion")));
  const grid = shown.map((column) => (column === "name" ? `minmax(${WIDTH.name}px, 1fr)` : `${WIDTH[column]}px`)).join(" ");
  const labels = shown.map((column) => `<span class="${column === "kda" || NUMBERS.has(column) ? "is-num" : ""}">${column === "champion" ? "" : esc(columnLabel(column))}</span>`).join("");
  const rows = team.rows
    .map((row) => `<div class="gov-row${STATE(row)}" style="grid-template-columns:${grid}">${shown.map((column) => cell(input, column, row, "table") || "<span></span>").join("")}</div>`)
    .join("");
  return `
    <section class="gov-team ${team.ally ? "is-ally" : "is-enemy"}">
      ${teamHead(input, team, sections)}
      ${sections.includes("damage") ? mixBar(team) : ""}
      <div class="gov-rows"><div class="gov-row gov-labels" style="grid-template-columns:${grid}">${labels}</div>${rows}</div>
    </section>`;
}

function rowsTeam(input: PanelInput, team: OverlayTeam, columns: string[], sections: string[]): string {
  const has = (id: string) => columns.includes(id);
  const rows = team.rows
    .map((row) => {
      const nums = columns.filter((column) => NUMBERS.has(column)).map((column) => cell(input, column, row, "rows")).join("");
      const meta = columns.filter((column) => !IDENTITY.has(column) && !NUMBERS.has(column) && column !== "items").map((column) => cell(input, column, row, "rows")).join("");
      const level = has("level") && !has("champion") && row.level !== null ? `<small class="is-muted">${esc(t("gov.col.level"))} ${row.level}</small>` : "";
      return `
        <div class="gov-row${STATE(row)}${has("champion") ? "" : " no-champ"}">
          ${has("champion") ? cell(input, "champion", row, "rows") : ""}
          <span class="gov-main">
            <span class="gov-line">${has("name") ? cell(input, "name", row, "rows") : ""}${level}${nums ? `<span class="gov-nums">${nums}</span>` : ""}</span>
            ${meta ? `<span class="gov-meta">${meta}</span>` : ""}
            ${has("items") ? cell(input, "items", row, "rows") : ""}
          </span>
        </div>`;
    })
    .join("");
  return `
    <section class="gov-team ${team.ally ? "is-ally" : "is-enemy"}">
      ${teamHead(input, team, sections)}
      ${sections.includes("damage") ? mixBar(team) : ""}
      <div class="gov-rows">${rows}</div>
    </section>`;
}

/** One block per player, side by side. On the loading screen the blocks are small (spells beside the name, the facts in
    running lines) so a team makes a wide, low strip; the per card layout has only the blocks (no team head), each as
    wide as that player's loading card. */
function cardsTeam(input: PanelInput, team: OverlayTeam, columns: string[], sections: string[]): string {
  const has = (id: string) => columns.includes(id);
  const aligned = isAligned(input.stage, input.loading);
  const lines = columns.filter((column) => !IDENTITY.has(column) && column !== "items" && column !== "spells");
  const cards = team.rows
    .map(
      (row) => `
      <div class="gov-card${STATE(row)}">
        <div class="gov-card-top">${has("champion") ? cell(input, "champion", row, "cards") : ""}${has("name") ? cell(input, "name", row, "cards") : ""}${input.loading && has("spells") ? cell(input, "spells", row, "cards") : ""}</div>
        <div class="gov-facts">${lines.map((column) => { const value = cell(input, column, row, "cards"); return value ? `<div class="gov-kv"><small>${esc(columnLabel(column))}</small>${value}</div>` : ""; }).join("")}</div>
        ${!input.loading && has("spells") ? cell(input, "spells", row, "cards") : ""}
        ${has("items") ? cell(input, "items", row, "cards") : ""}
      </div>`,
    )
    .join("");
  return `
    <section class="gov-team ${team.ally ? "is-ally" : "is-enemy"}">
      ${aligned ? "" : teamHead(input, team, sections)}
      ${!aligned && sections.includes("damage") ? mixBar(team) : ""}
      <div class="gov-cards">${cards}</div>
    </section>`;
}

/** The loading screen's per card layout: blocks placed on the champion cards. */
export const isAligned = (stage: OverlayStage, loading: boolean): boolean => loading && stage.layout === "cards";

/** The card width and gap of the per card layout, in CSS pixels before the panel's own scale (the panel is drawn at
    `stage.scale` percent of `factor` physical pixels per CSS pixel), so each block is as wide as its card. */
export function alignFor(stage: OverlayStage, area: { w: number; h: number }, factor: number): { width: number; gap: number; inset: number } {
  const rows = cardRows(area, stage.card);
  const scale = (stage.scale / 100) * (factor || 1);
  // Each block is as wide as the inside of its card (the frame's width is left out on both sides).
  const inset = rows.cardW * CARD_INSET;
  return { width: (rows.cardW - 2 * inset) / scale, gap: (rows.gap + 2 * inset) / scale, inset: inset / scale };
}

/** The inline style of the panel's box: its plate opacity and, for the per card layout, the block sizes. */
export function panelStyle(stage: OverlayStage, loading: boolean, align?: { width: number; gap: number; inset: number } | null): string {
  const base = `--ov-opacity:${stage.opacity / 100}`;
  return align && isAligned(stage, loading) ? `${base};--card-w:${align.width.toFixed(2)}px;--card-gap:${align.gap.toFixed(2)}px;--card-inset:${align.inset.toFixed(2)}px` : base;
}

/** The teams a panel shows: the whole overlay, or one side of a split. */
export function teamsFor(teams: OverlayTeam[], stage: OverlayStage, panel: OverlayPanel): OverlayTeam[] {
  if (panel === "allies") return teams.filter((team) => team.ally);
  if (panel === "enemies") return teams.filter((team) => !team.ally);
  return teams.filter((team) => stage.teams === "both" || (stage.teams === "allies") === team.ally);
}

export function panelHtml(input: PanelInput): string {
  const { stage, loading } = input;
  const columns = stage.columns.filter((column) => !loading || !LIVE_COLUMNS.has(column));
  const sections = stage.sections.filter((section) => !loading || !LIVE_SECTIONS.has(section));
  const build = isAligned(stage, loading) || stage.style === "cards" ? cardsTeam : stage.style === "table" ? tableTeam : rowsTeam;
  const time = sections.includes("clock") && input.clock !== null ? `<span class="gov-clock">${esc(clock(input.clock))}</span>` : "";
  const note = input.sample ? `<span class="gov-note">${esc(t("gov.sample"))}</span>` : "";
  const lock = input.unlocked ? `<button type="button" class="gov-lock" data-gov="lock" aria-label="${esc(t("overlay.lock"))}">${icon("lock", 12)}</button>` : "";
  const head = time || note || lock ? `<div class="gov-bar">${time}${note}${lock}</div>` : "";
  return `
    ${head}
    <div class="gov-teams ${loading && stage.style !== "cards" && !isAligned(stage, loading) ? "is-side" : "is-stack"}">${input.teams.map((team) => build(input, team, columns, sections)).join("")}</div>`;
}

/** The classes the box carries for a stage's look. */
export function panelClass(stage: OverlayStage, loading: boolean): string {
  return `gov gov-style-${stage.style}${stage.teamColour ? " has-team-colour" : ""}${loading ? " is-loading" : ""}${isAligned(stage, loading) ? " is-aligned" : ""}`;
}

/** A picture that fails to load (a champion newer than the client's files, no client running) becomes a neutral tile
 *  with the champion's first letter, never an empty hole. Call once on the element the panel is drawn into. */
export function armImages(root: EventTarget): void {
  root.addEventListener(
    "error",
    (event) => {
      const image = event.target;
      if (!(image instanceof HTMLImageElement)) return;
      const blank = document.createElement("span");
      blank.className = "gov-blank";
      blank.textContent = image.dataset.letter ?? "";
      image.replaceWith(blank);
    },
    true,
  );
}
