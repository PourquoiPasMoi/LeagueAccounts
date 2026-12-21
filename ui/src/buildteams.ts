// The Builds page's team section: your team's and the enemy team's damage split, and a card per player with rank,
// season record, champion, lane, mastery, most played champions and the champion's damage split.
// Everything shown here comes from the League client (and Riot's live list); in champ select only the picks are
// known, so those cards are neutral: nothing is looked up about a player before the game starts.
import { championIcon, gameImage } from "./api";
import { esc } from "./dom";
import { localeTag, t, type MessageKey } from "./i18n";
import { rankLabel } from "./ranks";
import { championName } from "./champions";

export interface TeamCard {
  ally: boolean;
  me: boolean;
  /** The client gave this player's details (false in champ select, and for a player it listed nothing about). */
  known: boolean;
  bot: boolean;
  championId: number;
  name: string;
  tag: string;
  /** OP.GG lane key (`top`, `jungle`, `mid`, `adc`, `support`) or empty. */
  lane: string;
  /** How many players of this team queued together with this one (1 = alone). */
  party: number;
  tier: string;
  division: string;
  lp: number;
  wins: number;
  /** The season's losses, or null when the client gave only the wins. */
  losses: number | null;
  masteryLevel: number;
  masteryPoints: number;
  top: number[];
  /** The share of this champion's damage that is physical, 0..1, null when not known. */
  ad: number | null;
  /** How much of the team's damage the champion is meant to deal, 1..3. */
  weight: number;
}

export interface TeamsView {
  allies: TeamCard[];
  enemies: TeamCard[];
}

const LANE_LABEL: Record<string, MessageKey> = {
  top: "stats.role.top", jungle: "stats.role.jungle", mid: "stats.role.mid", adc: "stats.role.bot", support: "stats.role.support",
};
const PARTY: Record<number, MessageKey> = { 2: "builds.partyDuo", 3: "builds.partyTrio", 4: "builds.partyQuad", 5: "builds.partyFive" };

const percent = (value: number): string => new Intl.NumberFormat(localeTag(), { style: "percent", maximumFractionDigits: 0 }).format(value);
const points = (value: number): string =>
  value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
const rateTone = (rate: number): string => (rate >= 0.52 ? "is-good" : rate < 0.48 ? "is-bad" : "");

/** A team's damage split from its champions, each weighted by how much damage it is meant to deal. */
export function damageOf(cards: TeamCard[]): { ad: number; ap: number } | null {
  let ad = 0;
  let total = 0;
  for (const card of cards) {
    if (card.ad === null) continue;
    ad += card.weight * card.ad;
    total += card.weight;
  }
  return total ? { ad: ad / total, ap: 1 - ad / total } : null;
}

function damageBar(title: MessageKey, cards: TeamCard[], ally: boolean): string {
  const split = damageOf(cards);
  return `
    <div class="team-damage ${ally ? "is-ally" : "is-enemy"}" data-tooltip="${esc(t("builds.teamDamageHint"))}">
      <span class="team-damage-title">${esc(t(title))}</span>
      <div class="team-damage-bar${split ? "" : " is-empty"}">
        ${split
          ? `<span class="is-ad" style="flex:${Math.max(split.ad, 0.001)}"><b>${esc(percent(split.ad))}</b> ${esc(t("builds.dmgAd"))}</span><span class="is-ap" style="flex:${Math.max(split.ap, 0.001)}"><b>${esc(percent(split.ap))}</b> ${esc(t("builds.dmgAp"))}</span>`
          : `<span class="is-none"></span>`}
      </div>
    </div>`;
}

function recordOf(card: TeamCard): string {
  const games = card.wins + (card.losses ?? 0);
  if (card.bot || !games) return "";
  if (card.losses === null) return `<span class="tc-record">${esc(t("gov.winsOnly", { n: card.wins }))}</span>`;
  const rate = card.wins / games;
  return `<span class="tc-record"><span>${esc(t("builds.record", { wins: card.wins, losses: card.losses }))}</span><b class="${rateTone(rate)}">${esc(percent(rate))}</b></span>`;
}

function cardHtml(card: TeamCard, glyph: (lane: string) => string): string {
  const art = card.championId
    ? `--art:url('${gameImage(`v1/champion-splashes/${card.championId}/${card.championId}000.jpg`)}'),url('${gameImage(`v1/champion-tiles/${card.championId}/${card.championId}000.jpg`)}');`
    : "";
  const champion = card.championId ? championName(card.championId) : "";
  const ranked = Boolean(card.tier);
  const rank = card.bot
    ? `<span class="tc-rank is-muted">${esc(t("live.bot"))}</span>`
    : !card.known
    ? ""
    : ranked
    ? `<span class="tc-rank tier-${esc(card.tier.toLowerCase())}"><img class="tc-crest" src="/league/crests/${esc(card.tier.toLowerCase())}.svg" alt="" draggable="false" /><b>${esc(rankLabel({ tier: card.tier, division: card.division, lp: "" }))}</b><small>${card.lp} LP</small></span>`
    : `<span class="tc-rank is-muted">${esc(t("live.unranked"))}</span>`;
  const party = card.party > 1 && PARTY[Math.min(card.party, 5)] ? `<span class="tc-party">${esc(t(PARTY[Math.min(card.party, 5)]))}</span>` : "";
  const name = card.known || card.bot
    ? `<strong>${esc(card.name || champion || t("live.hidden"))}</strong>${card.tag && !card.bot ? `<small>#${esc(card.tag)}</small>` : ""}`
    : `<strong class="is-muted" data-tooltip="${esc(t("builds.teamHiddenHint"))}">${esc(card.me ? t("builds.you") : LANE_LABEL[card.lane] ? t(LANE_LABEL[card.lane]) : "")}</strong>`;
  const mastery = card.masteryLevel
    ? `<span class="tc-mastery" data-tooltip="${esc(t("builds.masteryLine", { level: card.masteryLevel, points: new Intl.NumberFormat(localeTag()).format(card.masteryPoints) }))}"><b>M${card.masteryLevel}</b><small>${esc(points(card.masteryPoints))}</small></span>`
    : "";
  const top = card.top.length
    ? `<span class="tc-top" data-tooltip="${esc(t("builds.mostPlayed"))}">${card.top.map((id) => `<img src="${esc(championIcon(id))}" alt="" data-tooltip="${esc(championName(id))}" draggable="false" />`).join("")}</span>`
    : "";
  const split = card.ad === null
    ? ""
    : `<span class="tc-split" data-tooltip="${esc(`${percent(card.ad)} ${t("builds.dmgAd")} / ${percent(1 - card.ad)} ${t("builds.dmgAp")}`)}"><i class="is-ad" style="flex:${Math.max(card.ad, 0.001)}"></i><i class="is-ap" style="flex:${Math.max(1 - card.ad, 0.001)}"></i></span>`;
  const lane = card.lane && LANE_LABEL[card.lane] ? `<span class="tc-lane" data-tooltip="${esc(t(LANE_LABEL[card.lane]))}">${glyph(card.lane)}</span>` : "";
  return `
    <article class="team-card ${card.ally ? "is-ally" : "is-enemy"}${card.me ? " is-me" : ""}${card.known || card.bot ? "" : " is-neutral"}" style="${art}">
      <header class="tc-head">${rank}${party}</header>
      ${recordOf(card)}
      <div class="tc-who">${name}</div>
      <div class="tc-champ">
        ${card.championId ? `<img src="${esc(championIcon(card.championId))}" alt="" draggable="false" />` : `<span class="asset-blank"></span>`}
        <span>${esc(champion || t("builds.teamNoPick"))}</span>${lane}
      </div>
      <footer class="tc-foot">${mastery}${top}</footer>
      ${split}
    </article>`;
}

/** The inside of the section: its heading, the two damage bars and a row of cards for each team. */
export function teamsHtml(view: TeamsView | null, glyph: (lane: string) => string): string {
  const waiting = !view || (!view.allies.length && !view.enemies.length);
  return `
    <header class="panel-head"><h3>${esc(t("builds.teamsTitle"))}</h3><span class="muted">${esc(t(waiting ? "builds.teamsWaiting" : "builds.teamsNote"))}</span></header>
    ${waiting ? "" : `
    <div class="team-damages">${damageBar("builds.teamDamageAllies", view.allies, true)}${damageBar("builds.teamDamageEnemies", view.enemies, false)}</div>
    ${view.allies.length ? `<div class="team-cards is-ally">${view.allies.map((card) => cardHtml(card, glyph)).join("")}</div>` : ""}
    ${view.enemies.length ? `<div class="team-cards is-enemy">${view.enemies.map((card) => cardHtml(card, glyph)).join("")}</div>` : ""}`}`;
}
