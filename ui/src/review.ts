// The post-game review card above the game stats: this game against the
// player's usual on the same champion, and the deaths that came shortly before
// an objective the enemy took. The figures are worked out by the app.
import type { GameReview, ReviewLine } from "./api";
import { championName } from "./champions";
import { esc } from "./dom";
import { localeTag, t, type MessageKey } from "./i18n";

const METRICS: Record<ReviewLine["metric"], MessageKey> = {
  csPerMin: "review.csPerMin",
  gold10: "review.gold10",
  gold15: "review.gold15",
  vision: "review.vision",
  killParticipation: "review.kp",
  deaths: "review.deaths",
  costlyDeaths: "review.costly",
};

export const OBJECTIVE_KEYS: Record<string, MessageKey> = {
  dragon: "moment.dragon",
  baron: "moment.baron",
  herald: "moment.herald",
  grubs: "moment.grubs",
  tower: "moment.tower",
  inhibitor: "moment.inhibitor",
};

/** "Dragon, Tower" */
export const objectiveList = (objectives: string[]): string => objectives.map((kind) => (OBJECTIVE_KEYS[kind] ? t(OBJECTIVE_KEYS[kind]) : kind)).join(", ");

function number(value: number, digits: number): string {
  return new Intl.NumberFormat(localeTag(), { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value);
}

/** A figure as shown; the usual value of a count keeps one decimal. */
function figure(metric: ReviewLine["metric"], value: number, usual: boolean): string {
  if (metric === "gold10" || metric === "gold15") {
    const rounded = Math.round(value);
    return `${rounded > 0 ? "+" : ""}${number(rounded, 0)}`;
  }
  if (metric === "csPerMin") return number(value, 1);
  if (metric === "killParticipation") return `${number(value, 0)}%`;
  return number(value, usual ? 1 : 0);
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

function tile(line: ReviewLine, minimum: number, index: number): string {
  const compared = line.usual !== null;
  const verdict = line.verdict ? t(`review.${line.verdict}` as MessageKey) : "";
  const note = compared
    ? t(line.sameQueue ? "review.gamesSame" : "review.gamesAll", { games: line.games })
    : t("review.notEnough", { games: line.games, min: minimum });
  return `
    <div class="gi-review-line${line.verdict ? ` is-${line.verdict}` : ""}" style="--i:${index}">
      <span class="gi-review-label">${esc(t(METRICS[line.metric]))}</span>
      <b>${esc(figure(line.metric, line.value, false))}</b>
      <span class="gi-review-usual">${compared ? esc(t("review.usual", { value: figure(line.metric, line.usual!, true) })) : ""}</span>
      <em>${esc(verdict)}</em>
      <small>${esc(note)}</small>
    </div>`;
}

/** `playable`: the game's video is on screen, so a death's time plays it. */
export function reviewCard(review: GameReview, playable: boolean, fresh: boolean): string {
  const champion = championName(review.championId);
  const against = review.opponent ? t("review.versus", { champion: championName(review.opponent) }) : "";
  const deaths = review.costly
    .map((death) => {
      const text = `<b>${esc(clock(death.time))}</b><span>${esc(objectiveList(death.objectives))}</span>`;
      return playable
        ? `<button class="gi-review-death" data-gi-time="${death.time}" data-tooltip="${esc(t("review.watch"))}">${text}</button>`
        : `<span class="gi-review-death">${text}</span>`;
    })
    .join("");
  return `
    <section class="gi-review${fresh ? " is-fresh" : ""}">
      <header>
        <h4>${esc(t("review.title"))}</h4>
        <span>${esc([t("review.against", { champion }), against].filter(Boolean).join(" · "))}</span>
      </header>
      <div class="gi-review-grid">${review.lines.map((line, index) => tile(line, review.minSample, index)).join("")}</div>
      ${deaths ? `<div class="gi-review-costly"><span>${esc(t("review.costlyRule", { seconds: review.windowSeconds }))}</span><div>${deaths}</div></div>` : ""}
      <p class="gi-review-rule">${esc(t("review.rule", { min: review.minSample }))}</p>
    </section>`;
}
