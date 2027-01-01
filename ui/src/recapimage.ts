// Draws the weekly recap as a picture in the app's theme, with the painter of
// the patch notes report (`reportimage.ts`). The same code measures and paints,
// so the live preview and the saved file are the same picture.
import type { Recap, RecapChampion, RecapQueue, RecapStanding } from "./api";
import { championName, knownChampionName } from "./champions";
import { localeTag, t, tierName } from "./i18n";
import { normalizeTier } from "./ranks";
import { Painter, backdrop, fontsReady, picture, theme, type Painted, type ReportOptions, type Theme } from "./reportimage";

export interface RecapSections {
  days: boolean;
  ranked: boolean;
  champions: boolean;
  best: boolean;
}

export interface RecapImage {
  recap: Recap;
  title: string;
  /** Whose week it is, as shown under the title (before the dates). */
  who: string;
  /** One name per entry of `recap.accounts`, shown when there is more than one. */
  names: string[];
  sections: RecapSections;
  /** "Made with League Companion" at the bottom ("" = none). */
  credit: string;
}

const WIDTH = 1000;
const PAD = 44;
const INNER = WIDTH - PAD * 2;
const GAP = 14;
const RADIUS = 6;
const DAY_MS = 86_400_000;

/** The painter's own options are about patch cards: none of them apply here. */
const NO_CARDS: ReportOptions = { title: "", subtitle: "", sections: [], columns: 1, quotes: false, pictures: false, credit: "" };

const championIconPath = (id: number): string => `v1/champion-icons/${id}.png`;
const crestPath = (standing: RecapStanding): string => `/league/ranks/${normalizeTier(standing.tier).toLowerCase()}.png`;

const nameOf = (entry: { championId: number; champion: string }): string =>
  (entry.championId > 0 && knownChampionName(entry.championId)) || entry.champion || championName(entry.championId);

/** The dates of the period, e.g. "14 – 20 Dec". */
export function recapDates(recap: Recap): string {
  const format = new Intl.DateTimeFormat(localeTag(), { day: "numeric", month: "short" });
  // The days begin at 04:00: the last one is the day of its own start, not of its end.
  return format.formatRange(new Date(recap.from), new Date(recap.to - DAY_MS));
}

export function recapDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t("recap.minutes", { minutes });
  return t("recap.hours", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

const rankText = (standing: RecapStanding): string => {
  const tier = normalizeTier(standing.tier);
  if (tier === "Unranked") return t("rank.na");
  const apex = ["Master", "Grandmaster", "Challenger"].includes(tier);
  return `${tierName(tier)}${apex || !standing.division ? "" : ` ${standing.division}`} ${standing.lp} LP`;
};

const changeText = (change: number): string => `${change > 0 ? "+" : change < 0 ? "−" : ""}${Math.abs(change)} LP`;

const percent = (wins: number, games: number): number => (games ? Math.round((wins / games) * 100) : 0);

interface Line {
  weight?: number;
  size: number;
  color: string;
  /** Widest it may be: longer text is cut with an ellipsis. */
  max?: number;
  align?: "left" | "center" | "right";
}

/** One line of text, centred on `y`; returns its width. */
function line(painter: Painter, text: string, x: number, y: number, style: Line): number {
  const weight = style.weight ?? 400;
  let shown = text;
  let wide = painter.measure(shown, weight, style.size);
  if (style.max && wide > style.max) {
    const letters = [...text];
    while (letters.length > 1 && painter.measure(`${letters.join("")}…`, weight, style.size) > style.max) letters.pop();
    shown = `${letters.join("").trimEnd()}…`;
    wide = painter.measure(shown, weight, style.size);
  }
  if (painter.draw) {
    const { ctx } = painter;
    ctx.font = painter.font(weight, style.size);
    ctx.fillStyle = style.color;
    ctx.textBaseline = "middle";
    const left = style.align === "right" ? x - wide : style.align === "center" ? x - wide / 2 : x;
    ctx.fillText(shown, left, y + style.size * 0.04);
  }
  return wide;
}

function card(painter: Painter, x: number, y: number, width: number, height: number): void {
  if (!painter.draw) return;
  const { ctx, look } = painter;
  painter.round(x, y, width, height, RADIUS);
  ctx.fillStyle = look.card;
  ctx.fill();
  painter.round(x + 0.5, y + 0.5, width - 1, height - 1, RADIUS);
  ctx.strokeStyle = look.line;
  ctx.lineWidth = 1;
  ctx.stroke();
}

function heading(painter: Painter, text: string, y: number): number {
  line(painter, text, PAD, y + 12, { weight: 700, size: 19, color: painter.look.text, max: INNER });
  return y + 34;
}

function tiles(painter: Painter, recap: Recap, y: number): number {
  const { look } = painter;
  const width = (INNER - GAP * 3) / 4;
  const figures: [string, string, string, string][] = [
    [t("recap.games"), String(recap.games), t("recap.record", { wins: recap.wins, losses: recap.losses }), look.text],
    [t("recap.winRate"), `${percent(recap.wins, recap.games)}%`, "", recap.games === 0 ? look.text : recap.wins * 2 >= recap.games ? look.win : look.loss],
    [t("recap.played"), recapDuration(recap.seconds), "", look.text],
    [t("recap.winStreak"), String(recap.winStreak), t("recap.lossStreak", { count: recap.lossStreak }), look.text],
  ];
  figures.forEach(([label, value, note, color], index) => {
    const x = PAD + index * (width + GAP);
    card(painter, x, y, width, 104);
    line(painter, label, x + 18, y + 24, { weight: 500, size: 13, color: look.text3, max: width - 36 });
    // A long duration shrinks rather than loses its end.
    let size = 32;
    while (size > 18 && painter.measure(value, 700, size) > width - 36) size -= 2;
    line(painter, value, x + 18, y + 55, { weight: 700, size, color });
    if (note) line(painter, note, x + 18, y + 84, { size: 13, color: look.text2, max: width - 36 });
  });
  return y + 104;
}

function days(painter: Painter, recap: Recap, y: number): number {
  const { ctx, look, draw } = painter;
  const height = 184;
  const tallest = Math.max(1, ...recap.days.map((day) => day.games));
  const weekday = new Intl.DateTimeFormat(localeTag(), { weekday: "short" });
  const column = INNER / recap.days.length;
  const base = y + height - 40;
  const room = 100;
  card(painter, PAD, y, INNER, height);
  recap.days.forEach((day, index) => {
    const middle = PAD + column * index + column / 2;
    const losses = day.games - day.wins;
    const full = day.games ? Math.max(8, Math.round((day.games / tallest) * room)) : 3;
    const won = day.games ? Math.round((full * day.wins) / day.games) : 0;
    if (draw) {
      ctx.save();
      painter.round(middle - 24, base - full, 48, full, day.games ? 4 : 1);
      ctx.clip();
      ctx.fillStyle = look.line;
      ctx.fillRect(middle - 24, base - full, 48, full);
      if (day.games) {
        ctx.fillStyle = look.loss;
        ctx.fillRect(middle - 24, base - full, 48, full - won);
        ctx.fillStyle = look.win;
        ctx.fillRect(middle - 24, base - won, 48, won);
      }
      ctx.restore();
    }
    if (day.games) line(painter, t("recap.record", { wins: day.wins, losses }), middle, base - full - 14, { size: 13, color: look.text2, align: "center", max: column - 6 });
    line(painter, weekday.format(new Date(day.start)), middle, base + 20, { weight: 500, size: 13, color: look.text3, align: "center", max: column - 6 });
  });
  return y + height;
}

/** A crest keeps its shape and has no frame (the painter's pictures are cropped and framed). The full
    crests are wide pictures with the emblem small in the middle: only that middle part is drawn. */
function crest(painter: Painter, key: string, x: number, y: number, box: number): void {
  const element = painter.images.get(key);
  if (!painter.draw || !element) return;
  const full = element.naturalWidth > element.naturalHeight * 1.5;
  const sourceWidth = element.naturalWidth * (full ? 0.28 : 1);
  const sourceHeight = element.naturalHeight * (full ? 0.36 : 1);
  const ratio = Math.min(box / sourceWidth, box / sourceHeight);
  const width = sourceWidth * ratio;
  const height = sourceHeight * ratio;
  painter.ctx.drawImage(element, (element.naturalWidth - sourceWidth) / 2, (element.naturalHeight - sourceHeight) / 2, sourceWidth, sourceHeight, x + (box - width) / 2, y + (box - height) / 2, width, height);
}

function queueRow(painter: Painter, queue: RecapQueue, name: string, y: number): number {
  const { look } = painter;
  const height = 84;
  const middle = y + height / 2;
  card(painter, PAD, y, INNER, height);
  const record = queue.games ? t("recap.queueGames", { games: queue.games, wins: queue.wins, losses: queue.games - queue.wins }) : t("recap.noGames");
  line(painter, t(queue.queue === "flex" ? "recap.flex" : "recap.solo"), PAD + 20, middle - 13, { weight: 600, size: 16, color: look.text, max: 230 });
  line(painter, name ? `${name}, ${record}` : record, PAD + 20, middle + 14, { size: 13, color: look.text3, max: 236 });
  if (queue.start && queue.end) {
    const side = (value: RecapStanding, x: number) => {
      crest(painter, crestPath(value), x, middle - 26, 52);
      line(painter, rankText(value), x + 60, middle, { weight: 600, size: 14, color: look.text, max: 152 });
    };
    side(queue.start, PAD + 272);
    if (painter.draw) painter.arrow(PAD + 501, middle, look.text3);
    side(queue.end, PAD + 532);
  } else {
    line(painter, t("recap.noRank"), PAD + 272, middle, { size: 14, color: look.text3, max: 460 });
  }
  if (queue.change !== null) {
    const color = queue.change > 0 ? look.success : queue.change < 0 ? look.loss : look.text2;
    line(painter, changeText(queue.change), PAD + INNER - 20, middle, { weight: 700, size: 22, color, align: "right", max: 130 });
  }
  return y + height;
}

function championRows(painter: Painter, champions: RecapChampion[], y: number): number {
  const { ctx, look, draw } = painter;
  const row = 60;
  card(painter, PAD, y, INNER, champions.length * row);
  champions.forEach((champion, index) => {
    const top = y + index * row;
    const middle = top + row / 2;
    if (index && draw) {
      ctx.fillStyle = look.line;
      ctx.fillRect(PAD + 20, top, INNER - 40, 1);
    }
    painter.image(championIconPath(champion.championId), PAD + 20, middle - 20, 40, 40, RADIUS);
    line(painter, nameOf(champion), PAD + 76, middle, { weight: 600, size: 16, color: look.text, max: 240 });
    line(painter, t("recap.gamesCount", { count: champion.games }), PAD + 340, middle, { size: 14, color: look.text2, max: 130 });
    line(painter, t("recap.record", { wins: champion.wins, losses: champion.games - champion.wins }), PAD + 488, middle, { size: 14, color: look.text2, max: 100 });
    line(painter, `${percent(champion.wins, champion.games)}%`, PAD + 606, middle, { weight: 600, size: 14, color: champion.wins * 2 >= champion.games ? look.win : look.loss });
    const each = (total: number) => (total / champion.games).toFixed(1);
    line(painter, `${each(champion.kills)} / ${each(champion.deaths)} / ${each(champion.assists)}`, PAD + INNER - 20, middle, { weight: 500, size: 15, color: look.text, align: "right" });
  });
  return y + champions.length * row;
}

function bestGame(painter: Painter, image: RecapImage, y: number): number {
  const { look } = painter;
  const game = image.recap.best!;
  const height = 108;
  const middle = y + height / 2;
  card(painter, PAD, y, INNER, height);
  painter.image(championIconPath(game.championId), PAD + 20, middle - 34, 68, 68, RADIUS);
  line(painter, nameOf(game), PAD + 108, middle - 16, { weight: 700, size: 21, color: look.text, max: 380 });
  const result = t(game.win ? "recap.victory" : "recap.defeat");
  const wide = line(painter, result, PAD + 108, middle + 18, { weight: 600, size: 14, color: game.win ? look.win : look.loss });
  const when = new Intl.DateTimeFormat(localeTag(), { weekday: "long", day: "numeric", month: "short" }).format(new Date(game.at));
  const name = image.names.length > 1 ? `${image.names[game.account] ?? ""}, ` : "";
  line(painter, `${name}${when}`, PAD + 108 + wide + 14, middle + 18, { size: 14, color: look.text3, max: 420 - wide });
  line(painter, `${game.kills} / ${game.deaths} / ${game.assists}`, PAD + INNER - 20, middle - 14, { weight: 700, size: 28, color: look.text, align: "right" });
  const details = [game.cs ? t("recap.cs", { count: game.cs }) : "", game.damage ? t("recap.damage", { count: new Intl.NumberFormat(localeTag()).format(game.damage) }) : "", game.durationSeconds ? recapDuration(game.durationSeconds) : ""];
  line(painter, details.filter(Boolean).join(", "), PAD + INNER - 20, middle + 20, { size: 13, color: look.text3, align: "right", max: 380 });
  return y + height;
}

/** Lay the picture out (and paint it when the painter draws); returns its height. */
function layout(painter: Painter, image: RecapImage): number {
  const { ctx, look, draw } = painter;
  const { recap, sections } = image;
  let y = PAD;
  const mark = painter.images.get("/icon.png");
  if (mark && draw) ctx.drawImage(mark, PAD, y + 4, 46, 46);
  const left = mark ? PAD + 62 : PAD;
  line(painter, image.title || " ", left, y + 17, { weight: 700, size: 30, color: look.text, max: WIDTH - PAD - left });
  const who = image.who ? `${image.who}, ` : "";
  line(painter, `${who}${recapDates(recap)}`, left, y + 45, { size: 15, color: look.text2, max: WIDTH - PAD - left });
  y += 78;
  if (draw) {
    ctx.fillStyle = look.line;
    ctx.fillRect(PAD, y, INNER, 1);
  }
  y += 24;

  if (!recap.games && !recap.queues.length) {
    card(painter, PAD, y, INNER, 150);
    line(painter, t("recap.empty"), WIDTH / 2, y + 75, { weight: 500, size: 16, color: look.text2, align: "center", max: INNER - 60 });
    y += 150;
  } else {
    y = tiles(painter, recap, y);
    if (sections.days) y = days(painter, recap, heading(painter, t("recap.days"), y + 28));
    if (sections.ranked && recap.queues.length) {
      y = heading(painter, t("recap.ranked"), y + 28);
      recap.queues.forEach((queue, index) => {
        const name = image.names.length > 1 ? image.names[queue.account] ?? "" : "";
        y = queueRow(painter, queue, name, y + (index ? 10 : 0));
      });
    }
    if (sections.champions && recap.champions.length) y = championRows(painter, recap.champions, heading(painter, t("recap.champions"), y + 28));
    if (sections.best && recap.best) y = bestGame(painter, image, heading(painter, t("recap.best"), y + 28));
  }
  if (image.credit) {
    line(painter, image.credit, WIDTH - PAD, y + 34, { weight: 500, size: 13, color: look.text3, align: "right" });
    y += 36;
  }
  return Math.ceil(y + PAD);
}

function wanted(image: RecapImage): string[] {
  const keys = new Set<string>(["/icon.png"]);
  for (const queue of image.recap.queues) {
    if (queue.start) keys.add(crestPath(queue.start));
    if (queue.end) keys.add(crestPath(queue.end));
  }
  for (const champion of image.recap.champions) if (champion.championId > 0) keys.add(championIconPath(champion.championId));
  if (image.recap.best?.championId) keys.add(championIconPath(image.recap.best.championId));
  return [...keys];
}

/** Draw the recap on `canvas` (or a new one) with `scale` pixels per layout unit. */
export async function paintRecap(image: RecapImage, scale: number, canvas = document.createElement("canvas")): Promise<Painted> {
  const look: Theme = theme();
  await fontsReady(look);
  const keys = wanted(image);
  const loaded = await Promise.all(keys.map((key) => picture(key)));
  const images = new Map(keys.map((key, index) => [key, loaded[index]]));
  const scratch = document.createElement("canvas").getContext("2d")!;
  const height = layout(new Painter(scratch, look, images, NO_CARDS, false), image);
  const { ctx, real } = backdrop(look, WIDTH, height, scale, canvas);
  layout(new Painter(ctx, look, images, NO_CARDS, true), image);
  return { canvas, width: WIDTH, height, scale: real, asked: scale };
}
