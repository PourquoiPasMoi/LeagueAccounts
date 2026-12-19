// "Game history" on the account page's Overview: figures over every stored game (time played, hours of the day,
// months, who you play with, multikills, objectives, best games) for the last 12 months, one year or all time,
// plus the button that loads the whole match list from OP.GG. The figures are computed in Rust (archive_insights).
import { championIcon, type BackfillState, type HistoryBucket, type HistoryCompanion, type HistoryInsights, type HistoryRecord } from "./api";
import { localeTag, t, type MessageKey } from "./i18n";
import { esc } from "./dom";
import { icon } from "./icons";
import championIds from "./data/champion-ids.json";

export interface HistoryData {
  insights: HistoryInsights;
  backfill: BackfillState;
}

const NAMES = Object.fromEntries(Object.entries(championIds as Record<string, number>).map(([name, id]) => [id, name])) as Record<number, string>;
const championName = (id: number, name: string): string => name || NAMES[id] || "";

const number = (value: number, digits = 0): string =>
  new Intl.NumberFormat(localeTag(), { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value);
const percent = (value: number): string => `${Math.round(value * 100)}%`;
const date = (ms: number): string => new Date(ms).toLocaleDateString(localeTag(), { day: "numeric", month: "short", year: "numeric" });
/** A day counted in the page's time zone (days since 1970 there). */
const dayDate = (day: number): string =>
  new Date(day * 86_400_000).toLocaleDateString(localeTag(), { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const hours = (seconds: number): string => `${Math.floor(seconds / 3600)}h ${Math.round((seconds % 3600) / 60)}m`;
const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;
const size = (bytes: number): string => (bytes >= 1_048_576 ? `${number(bytes / 1_048_576, 1)} MB` : `${number(Math.max(1, Math.round(bytes / 1024)))} KB`);
const tone = (wins: number, games: number): string => (games && wins / games >= 0.5 ? "is-good" : "is-bad");

const panel = (title: string, body: string, aside = "", extra = ""): string => `
  <section class="profile-panel history-panel ${extra}" data-reveal>
    <header class="panel-head"><h3>${esc(title)}</h3>${aside ? `<span class="muted">${esc(aside)}</span>` : ""}</header>
    ${body}
  </section>`;

const row = (columns: string, ...panels: string[]): string => {
  const shown = panels.filter((html) => html.trim());
  return shown.length ? `<div class="stats-row" style="--cols:${columns}">${shown.join("")}</div>` : "";
};

/** The line under the title: what is stored, or how the full load is going. */
export function backfillStatus(state: BackfillState | null, insights: HistoryInsights | null): string {
  if (!state) return "";
  if (state.running) {
    if (state.waiting) return t("history.waiting");
    if (!state.pages) return t("history.starting");
    return t("history.loading", { count: number(state.fetched), date: state.oldest ? date(state.oldest) : "…" });
  }
  const stored = t("history.stored", { count: number(state.stored) });
  const since = insights?.oldest ? ` · ${t("history.since", { date: date(insights.oldest) })}` : "";
  const disk = state.bytes ? ` · ${t("history.size", { size: size(state.bytes) })}` : "";
  if (state.error) return `${t("history.failed")} ${stored}${since}`;
  if (state.reachedEnd) return `${t("history.complete")} ${stored}${since}${disk}`;
  return `${stored}${since}${disk}`;
}

/** The load button, by state. */
function loadButton(state: BackfillState | null): string {
  if (!state) return "";
  if (state.running) {
    return `<button type="button" class="btn btn-ghost history-load is-running" data-history="stop">${icon("x", 14)}<span>${esc(t("history.stop"))}</span></button>`;
  }
  const label: MessageKey = state.reachedEnd ? "history.checkAgain" : state.loadedAt ? "history.resume" : "history.load";
  return `<button type="button" class="btn btn-ghost history-load" data-history="load" data-tooltip="${esc(t("history.loadHint"))}">${icon("download", 14)}<span>${esc(t(label))}</span></button>`;
}

/** The section's head: title, status, period switch and the load button. */
export function historyHead(data: HistoryData | null, period: string): string {
  const years = data?.insights.years ?? [];
  const periods: [string, string][] = [["recent", t("history.recent")], ...years.map((year): [string, string] => [String(year), String(year)]), ["all", t("history.all")]];
  return `
    <header class="history-head">
      <div class="history-title">
        <h2>${esc(t("history.title"))}</h2>
        <p class="history-status" data-history-status>${esc(backfillStatus(data?.backfill ?? null, data?.insights ?? null))}</p>
      </div>
      <div class="history-tools">
        <div class="segmented history-periods">${periods.map(([value, label]) =>
          `<button type="button" data-history-period="${esc(value)}" aria-pressed="${value === period}">${esc(label)}</button>`).join("")}</div>
        <span data-history-button>${loadButton(data?.backfill ?? null)}</span>
      </div>
      <div class="history-progress${data?.backfill.running ? " is-running" : ""}" aria-hidden="true"><span></span></div>
    </header>`;
}

/** Update only the status line, the button and the bar (progress events). */
export function updateBackfill(root: HTMLElement, data: HistoryData): void {
  const status = root.querySelector<HTMLElement>("[data-history-status]");
  if (status) status.textContent = backfillStatus(data.backfill, data.insights);
  const button = root.querySelector<HTMLElement>("[data-history-button]");
  if (button) button.innerHTML = loadButton(data.backfill);
  root.querySelector(".history-progress")?.classList.toggle("is-running", data.backfill.running);
}

function tilesPanel(insights: HistoryInsights): string {
  const tile = (label: string, main: string, sub = "") =>
    `<div class="hero-tile"><span>${esc(label)}</span><b data-count>${esc(main)}</b>${sub ? `<em>${esc(sub)}</em>` : ""}</div>`;
  const perDay = insights.daysPlayed ? insights.seconds / insights.daysPlayed : 0;
  const tiles = [
    tile(t("stats.games"), number(insights.games), `${t("profile.winLoss", { wins: insights.wins, losses: insights.games - insights.wins })} · ${percent(insights.wins / Math.max(1, insights.games))}`),
    tile(t("history.timePlayed"), hours(insights.seconds), insights.seconds >= 86_400 ? t("history.daysOfPlay", { days: number(insights.seconds / 86_400, 1) }) : ""),
    tile(t("history.daysPlayed"), number(insights.daysPlayed), insights.spanDays ? t("history.daysOf", { total: number(insights.spanDays) }) : ""),
    tile(t("history.perDay"), perDay ? hours(perDay) : "—", t("history.perDayHint")),
    tile(t("history.busiest"), insights.busiest ? t("history.gamesCount", { count: insights.busiest.games }) : "—", insights.busiest ? dayDate(insights.busiest.day) : ""),
    tile(t("history.session"), insights.longestSession ? t("history.gamesCount", { count: insights.longestSession }) : "—", t("history.sessionHint")),
  ];
  return `<section class="profile-panel history-tiles" data-reveal><div class="hero-tiles">${tiles.join("")}</div></section>`;
}

function bars(list: (HistoryBucket & { label: string })[], className: string): string {
  const max = Math.max(1, ...list.map((entry) => entry.games));
  return `<div class="${className}" style="--n:${list.length}">${list.map((entry, index) => `
    <div class="hour${entry.games ? "" : " is-empty"}" style="--k:${index}" data-tooltip="${esc(`${entry.label}: ${t("stats.gamesCount", { count: entry.games })}${entry.games ? ` · ${t("profile.winLoss", { wins: entry.wins, losses: entry.games - entry.wins })} · ${percent(entry.wins / entry.games)} · ${hours(entry.seconds)}` : ""}`)}">
      <span class="hour-col"><span class="${entry.games ? tone(entry.wins, entry.games) : ""}" style="--p:${entry.games / max}"></span></span>
    </div>`).join("")}</div>`;
}

function hoursPanel(insights: HistoryInsights): string {
  const list = insights.hours.map((bucket, hour) => ({ ...bucket, label: `${String(hour).padStart(2, "0")}:00` }));
  const top = list.reduce((best, entry) => (entry.games > best.games ? entry : best), list[0]);
  const weekday = new Intl.DateTimeFormat(localeTag(), { weekday: "short" });
  const days = insights.weekdays.map((bucket, index) => ({ ...bucket, label: weekday.format(new Date(2024, 0, 1 + index)) }));
  const body = `
    ${bars(list, "hour-chart")}
    <div class="hour-axis">${[0, 6, 12, 18, 23].map((hour) => `<span>${String(hour).padStart(2, "0")}</span>`).join("")}</div>
    <h4 class="sub-head"><span>${esc(t("stats.weekday"))}</span></h4>
    ${bars(days, "hour-chart history-weekdays")}
    <div class="hour-axis history-weekday-axis">${days.map((day) => `<span>${esc(day.label)}</span>`).join("")}</div>`;
  return panel(t("history.hours"), body, top?.games ? t("history.peak", { hour: top.label }) : "");
}

function monthsPanel(insights: HistoryInsights): string {
  if (!insights.months.length) return "";
  const format = new Intl.DateTimeFormat(localeTag(), { month: "short", year: "numeric" });
  const short = new Intl.DateTimeFormat(localeTag(), { month: "narrow" });
  // Fill the months without games between the first and the last.
  const first = insights.months[0];
  const last = insights.months.at(-1)!;
  const known = new Map(insights.months.map((month) => [month.year * 12 + month.month - 1, month]));
  const list: (HistoryBucket & { label: string; mark: string })[] = [];
  for (let index = first.year * 12 + first.month - 1; index <= last.year * 12 + last.month - 1; index++) {
    const when = new Date(Math.floor(index / 12), index % 12, 1);
    const month = known.get(index);
    list.push({ games: month?.games ?? 0, wins: month?.wins ?? 0, seconds: month?.seconds ?? 0, label: format.format(when), mark: index % 12 === 0 ? String(when.getFullYear()) : short.format(when) });
  }
  const body = `
    ${bars(list, "hour-chart month-chart")}
    <div class="month-axis" style="--n:${list.length}">${list.map((entry) => `<span>${list.length <= 24 || entry.mark.length > 1 ? esc(entry.mark) : ""}</span>`).join("")}</div>`;
  const busiest = list.reduce((best, entry) => (entry.games > best.games ? entry : best), list[0]);
  return panel(t("history.months"), body, busiest?.games ? t("history.peak", { hour: busiest.label }) : "");
}

function companions(list: HistoryCompanion[], against: boolean): string {
  if (!list.length) return `<p class="muted history-note">${esc(t(against ? "history.againstNone" : "history.withNone"))}</p>`;
  const most = Math.max(1, ...list.map((entry) => entry.games));
  return `<ul class="history-people">${list.map((entry, index) => {
    const rate = entry.wins / Math.max(1, entry.games);
    const [name, tag] = entry.name.includes("#") ? [entry.name.slice(0, entry.name.lastIndexOf("#")), entry.name.slice(entry.name.lastIndexOf("#") + 1)] : [entry.name, ""];
    const champion = championName(entry.championId, "");
    return `
    <li style="--k:${index}" data-tooltip="${esc(`${entry.name}\n${t(against ? "history.againstRecord" : "history.withRecord", { wins: entry.wins, losses: entry.games - entry.wins })}${champion ? `\n${t("history.theirChampion", { champion })}` : ""}\n${t("history.lastTogether", { date: date(entry.last) })}`)}">
      ${entry.championId ? `<img src="${esc(championIcon(entry.championId))}" alt="" loading="lazy" draggable="false" />` : `<span class="portrait-blank"></span>`}
      <span class="history-person"><b>${esc(name)}</b>${tag ? `<em>#${esc(tag)}</em>` : ""}</span>
      <span class="share-bar"><span style="--p:${entry.games / most}"></span></span>
      <span class="history-count">${esc(t("history.gamesCount", { count: entry.games }))}</span>
      <b class="history-rate ${against ? tone(entry.games - entry.wins, entry.games) === "is-good" ? "is-bad" : "is-good" : tone(entry.wins, entry.games)}">${esc(percent(rate))}</b>
    </li>`;
  }).join("")}</ul>`;
}

function peoplePanels(insights: HistoryInsights): string {
  if (!insights.withPlayers) {
    return panel(t("history.with"), `<p class="muted history-note">${esc(t("history.playersNone"))}</p>`);
  }
  return row(
    "minmax(0, 7fr) minmax(0, 5fr)",
    panel(t("history.with"), companions(insights.with, false), t("history.withHint", { count: number(insights.withPlayers) })),
    panel(t("history.against"), companions(insights.against, true), t("history.againstHint")),
  );
}

function multikillPanel(insights: HistoryInsights): string {
  const multis = insights.multikills;
  const total = multis.double + multis.triple + multis.quadra + multis.penta;
  const rows: [MessageKey, number][] = [["history.double", multis.double], ["history.triple", multis.triple], ["history.quadra", multis.quadra], ["history.penta", multis.penta]];
  const max = Math.max(1, ...rows.map(([, count]) => count));
  const pentas = multis.pentas.slice(-6).reverse();
  const body = `
    <ul class="class-list history-multis">${rows.map(([label, count]) => `
      <li class="${label === "history.penta" && count ? "is-penta" : ""}"><span>${esc(t(label))}</span><span class="share-bar"><span style="--p:${count / max}"></span></span><b data-count>${esc(number(count))}</b></li>`).join("")}
    </ul>
    ${pentas.length ? `<div class="history-pentas">${pentas.map((penta) => `
      <span class="history-penta" data-tooltip="${esc(`${championName(penta.championId, penta.champion)} · ${t(penta.win ? "profile.win" : "profile.loss")} · ${date(penta.at)}`)}"><img src="${esc(championIcon(penta.championId))}" alt="" loading="lazy" draggable="false" /></span>`).join("")}</div>` : ""}
    ${multis.estimated ? `<p class="muted history-note">${esc(t("history.multiNote", { count: number(multis.estimated) }))}</p>` : ""}`;
  return panel(t("history.multikills"), body, total ? t("history.multiTotal", { count: number(total) }) : "");
}

function objectivesPanel(insights: HistoryInsights): string {
  const team = insights.objectives;
  const games = Math.max(1, insights.games);
  const firstBlood = insights.firstBloodGames ? `
    <div class="style-tile"><span>${esc(t("history.firstBlood"))}</span><b data-count>${esc(percent(insights.firstBloods / insights.firstBloodGames))}</b><em>${esc(t("history.ofGames", { count: insights.firstBloods, total: insights.firstBloodGames }))}</em></div>` : "";
  const life = insights.lifeGames ? `
    <div class="style-tile"><span>${esc(t("history.lifeAverage"))}</span><b>${esc(clock(insights.lifeAverage))}</b><em>${esc(t("history.lifeHint"))}</em></div>` : "";
  const own = `
    <div class="pool-tiles history-own">
      <div class="style-tile"><span>${esc(t("history.towersYou"))}</span><b data-count>${esc(number(team.turretKills))}</b><em>${esc(t("history.perGame", { value: number(team.turretKills / games, 2) }))}</em></div>
      ${team.damageGames ? `<div class="style-tile"><span>${esc(t("history.objectiveDamage"))}</span><b data-count>${esc(number(team.objectiveDamage / team.damageGames))}</b><em>${esc(t("history.perGameHint"))}</em></div>` : ""}
      ${firstBlood}${life}
    </div>`;
  if (!team.games) {
    return panel(t("history.objectives"), `${own}<p class="muted history-note">${esc(t("history.objectivesNone"))}</p>`);
  }
  const rows: [MessageKey, number][] = [
    ["history.dragons", team.dragons], ["history.barons", team.barons], ["history.heralds", team.heralds],
    ["history.grubs", team.grubs], ["history.towers", team.towers], ["history.inhibitors", team.inhibitors],
  ];
  const body = `
    <ul class="history-objectives">${rows.map(([label, count]) => `
      <li><span>${esc(t(label))}</span><b data-count>${esc(number(count))}</b><em>${esc(t("history.perGame", { value: number(count / team.games, 1) }))}</em></li>`).join("")}
    </ul>
    ${own}`;
  return panel(t("history.objectives"), body, t("history.teamTook", { count: number(team.games) }));
}

const RECORDS: Record<HistoryRecord["kind"], MessageKey> = {
  kills: "history.record.kills", assists: "history.record.assists", cs: "history.record.cs", damage: "history.record.damage",
  gold: "history.record.gold", vision: "history.record.vision", spree: "history.record.spree", life: "history.record.life", longest: "history.record.longest",
};

function recordsPanel(insights: HistoryInsights): string {
  if (!insights.records.length) return "";
  const value = (record: HistoryRecord): string =>
    record.kind === "life" || record.kind === "longest" ? clock(record.value) : number(record.value);
  const body = `
    <ul class="records history-records">${insights.records.map((record) => `
      <li data-tooltip="${esc(`${championName(record.championId, record.champion)} · ${record.kills}/${record.deaths}/${record.assists} · ${t(record.win ? "profile.win" : "profile.loss")} · ${date(record.at)}`)}">
        ${record.championId ? `<img src="${esc(championIcon(record.championId))}" alt="" loading="lazy" draggable="false" />` : `<span class="portrait-blank"></span>`}
        <span class="record-label">${esc(t(RECORDS[record.kind]))}</span>
        <b>${esc(value(record))}</b>
      </li>`).join("")}
    </ul>`;
  return panel(t("history.records"), body);
}

/** The panels under the head (empty notice when the period has no game). */
export function historyBody(data: HistoryData | null): string {
  if (!data) return `<div class="history-wait" aria-hidden="true"></div>`;
  const insights = data.insights;
  if (!insights.games) return `<p class="muted profile-note history-empty">${esc(t("history.empty"))}</p>`;
  return `
    ${tilesPanel(insights)}
    ${row("minmax(0, 1fr) minmax(0, 1fr)", hoursPanel(insights), monthsPanel(insights))}
    ${peoplePanels(insights)}
    ${row("minmax(0, 5fr) minmax(0, 7fr)", multikillPanel(insights), objectivesPanel(insights))}
    ${recordsPanel(insights)}`;
}

/** The whole section. */
export function historyHtml(data: HistoryData | null, period: string): string {
  return `${historyHead(data, period)}<div class="history-body">${historyBody(data)}</div>`;
}
