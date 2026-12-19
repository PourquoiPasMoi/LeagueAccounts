// Activity panel on the account page: one tile per day for the last year (or a chosen calendar year when the
// archive holds several), coloured by how the day went (blue won more, red lost more) and stood up into a small
// city of bars, as tall as the games played, by the Skyline switch. Streak chips light only the days of that
// streak. Drawn on a canvas; the loop runs only while something moves.

import type { MatchRecord } from "./api";
import { localeTag, t, type MessageKey } from "./i18n";
import { esc } from "./dom";
import { icon } from "./icons";

type Pt = [number, number];
type Rgb = [number, number, number];
type Focus = "now" | "best" | "day" | null;

interface Cell {
  w: number;
  d: number;
  date: Date;
  games: number;
  wins: number;
  losses: number;
}

interface Run {
  /** Day indexes holding the streak's games. */
  days: Set<number>;
  count: number;
  win: boolean;
}

const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
const ease = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
const easeIO = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);

/** Last year of real games (remakes left out), oldest first. */
const played = (games: MatchRecord[]) => games.filter((game) => !game.remake && game.created > 0).sort((a, b) => a.created - b.created);

/** Which days: the last 12 months, or one calendar year. */
type SkyPeriod = "recent" | number;

/** Calendar years holding games, newest first. */
const yearsOf = (games: MatchRecord[]): number[] =>
  [...new Set(played(games).map((game) => new Date(game.created).getFullYear()))].sort((a, b) => b - a);

function buildCells(games: MatchRecord[], weeks: number, period: SkyPeriod = "recent") {
  const now = new Date();
  // A past year ends on its 31 December; the current one (and the last 12 months) today.
  const end = period !== "recent" && period < now.getFullYear()
    ? new Date(period, 11, 31)
    : new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const count = (weeks - 1) * 7 + end.getDay() + 1;
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (count - 1));
  const index = new Map<string, number>();
  const cells: Cell[] = [];
  for (let i = 0; i < count; i++) {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    index.set(dayKey(date), i);
    cells.push({ w: Math.floor(i / 7), d: i % 7, date, games: 0, wins: 0, losses: 0 });
  }
  const until = end.getTime() + 86_400_000;
  const inRange = played(games).filter((game) => game.created >= start.getTime() && game.created < until && (period === "recent" || new Date(game.created).getFullYear() === period));
  const dayOf = (game: MatchRecord) => index.get(dayKey(new Date(game.created)));
  for (const game of inRange) {
    const cell = cells[dayOf(game) ?? -1];
    if (!cell) continue;
    cell.games++;
    if (game.win) cell.wins++;
    else cell.losses++;
  }
  // Streaks count games, not days: the chips light every day a streak's games were played on.
  const current: Run = { days: new Set(), count: 0, win: true };
  for (let i = inRange.length - 1; i >= 0; i--) {
    const game = inRange[i];
    if (current.count && game.win !== current.win) break;
    current.win = game.win;
    current.count++;
    const day = dayOf(game);
    if (day !== undefined) current.days.add(day);
  }
  let best: Run = { days: new Set(), count: 0, win: true };
  let run: Run = { days: new Set(), count: 0, win: true };
  for (const game of inRange) {
    if (!game.win) {
      run = { days: new Set(), count: 0, win: true };
      continue;
    }
    run.count++;
    const day = dayOf(game);
    if (day !== undefined) run.days.add(day);
    if (run.count > best.count) best = { days: new Set(run.days), count: run.count, win: true };
  }
  let top = -1;
  cells.forEach((cell, i) => {
    if (!cell.wins) return;
    const was = cells[top];
    if (!was || cell.wins > was.wins || (cell.wins === was.wins && cell.losses < was.losses)) top = i;
  });
  const max = Math.max(1, ...cells.map((cell) => cell.games));
  return { cells, total: inRange.length, current, best, top, max };
}

const pick = (one: MessageKey, many: MessageKey, n: number) => t(n === 1 ? one : many, { n });

/** Panel HTML; `mountSkyline` brings it to life once it is in the page. */
export function activityHtml(games: MatchRecord[]): string {
  if (!played(games).length) return "";
  const segment = (sky: boolean, name: string, label: MessageKey) =>
    `<button type="button" data-sky-view="${sky ? "sky" : "grid"}" aria-pressed="${!sky}">${icon(name, 13)}<span>${esc(t(label))}</span></button>`;
  const years = yearsOf(games);
  // With games in more than one year, any of them can be shown.
  const yearSwitch = years.length > 1
    ? `<div class="segmented sky-years">${[["recent", t("history.recent")], ...years.map((year) => [String(year), String(year)])].map(([value, label]) =>
        `<button type="button" data-sky-year="${esc(value)}" aria-pressed="${value === "recent"}">${esc(label)}</button>`).join("")}</div>`
    : "";
  return `
    <section class="profile-panel activity-panel" data-reveal data-skyline>
      <header class="panel-head">
        <h3>${esc(t("activity.title"))} <span class="chart-queue" data-sky-total></span></h3>
        <div class="chart-tools">
          ${yearSwitch}
          <div class="segmented sky-switch">${segment(false, "layout-grid", "activity.grid")}${segment(true, "building", "activity.skyline")}</div>
        </div>
      </header>
      <div class="sky-box" tabindex="0" role="img" aria-label="${esc(t("activity.aria"))}">
        <canvas aria-hidden="true"></canvas>
        <div class="sky-tip" hidden></div>
      </div>
      <footer class="sky-foot">
        <div class="sky-chips"></div>
        <div class="sky-legend" aria-hidden="true"></div>
      </footer>
    </section>`;
}

const parseRgb = (value: string, fallback: Rgb): Rgb => {
  const parts = value.trim().split(/[\s,]+/).map(Number);
  return parts.length >= 3 && parts.every((part) => Number.isFinite(part)) ? [parts[0], parts[1], parts[2]] : fallback;
};
const mixRgb = (a: Rgb, b: Rgb, k: number): Rgb => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
const shade = (c: Rgb, k: number): string => {
  const f = (v: number) => Math.round(Math.max(0, Math.min(255, k >= 1 ? v + (255 - v) * (k - 1) : v * k)));
  return `rgb(${f(c[0])},${f(c[1])},${f(c[2])})`;
};
const inPoly = (x: number, y: number, p: Pt[]) => {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if (p[i][1] > y !== p[j][1] > y && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) inside = !inside;
  }
  return inside;
};

/** Start the Activity panel inside `root` (no-op when there is none or it already runs). */
export function mountSkyline(root: HTMLElement, games: MatchRecord[]): void {
  const found = root.querySelector<HTMLElement>("[data-skyline]");
  if (!found || found.dataset.mounted) return;
  const panel: HTMLElement = found;
  panel.dataset.mounted = "1";
  const box = panel.querySelector<HTMLElement>(".sky-box")!;
  const canvas = box.querySelector("canvas")!;
  const tip = box.querySelector<HTMLElement>(".sky-tip")!;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const css = getComputedStyle(panel);
  const winRgb = parseRgb(css.getPropertyValue("--win-rgb"), [59, 157, 255]);
  const lossRgb = parseRgb(css.getPropertyValue("--loss-rgb"), [255, 90, 82]);
  const base = parseRgb(css.getPropertyValue("--s2-rgb"), [30, 30, 33]);
  const tint = parseRgb(css.getPropertyValue("--tint-rgb"), [255, 255, 255]);
  const empty = mixRgb(base, tint, 0.09);
  const even = mixRgb(base, tint, 0.42);
  const labelColor = css.getPropertyValue("--text-3").trim() || "#7d7d86";
  const textColor = css.getPropertyValue("--text").trim() || "#f5f5f7";
  const font = css.getPropertyValue("--font-text").trim() || "system-ui, sans-serif";
  const dateLong = new Intl.DateTimeFormat(localeTag(), { weekday: "short", day: "numeric", month: "short" });
  const dateShort = new Intl.DateTimeFormat(localeTag(), { day: "numeric", month: "short" });
  const monthName = new Intl.DateTimeFormat(localeTag(), { month: "short" });
  const weekdayName = new Intl.DateTimeFormat(localeTag(), { weekday: "short" });
  const numberFormat = new Intl.NumberFormat(localeTag());

  /** Tile colour: the share of wins picks the hue, the games played how deep it goes. */
  const colorOf = (cell: Cell, max: number): Rgb => {
    if (!cell.games) return empty;
    const depth = 0.55 + 0.45 * Math.min(1, cell.games / Math.max(3, max * 0.6));
    const rate = cell.wins / cell.games;
    if (rate === 0.5) return mixRgb(base, even, depth);
    const hue = rate > 0.5 ? winRgb : lossRgb;
    const strength = 0.45 + 0.55 * Math.abs(rate - 0.5) * 2;
    return mixRgb(base, mixRgb(even, hue, strength), depth);
  };

  let width = panel.clientWidth || 900;
  let narrow = width < 600;
  let weeks = narrow ? 26 : 53;
  let period: SkyPeriod = "recent";
  let data = buildCells(games, weeks, period);
  let sky = false;
  let hover: number | null = null;
  let focus: Focus = null;
  // Camera: p 0 = flat grid, 1 = skyline. Tweened from `from` to `to`.
  let p = 0;
  let tween: { from: number; to: number; start: number; dur: number } | null = null;
  let yaw = 0;
  let yawVel = 0;
  let yawTarget: number | null = null;
  let glow: number[] = [];
  let lift: number[] = [];
  let shown = reduce ? 1 : 0;
  let geom: { tops: Pt[][]; sides: Pt[][][]; order: number[] } = { tops: [], sides: [], order: [] };
  let raf = 0;
  let last = 0;

  const flatHeight = () => {
    const left = narrow ? 30 : 36;
    const pitch = (width - 8 - left) / weeks;
    return Math.round(Math.min(pitch, 18) * 7 + 30);
  };
  const skyHeight = () => (narrow ? Math.round(Math.min(280, width * 0.56 + 34)) : 320);

  const lit = (i: number) =>
    focus === "now" ? data.current.days.has(i) : focus === "best" ? data.best.days.has(i) : focus === "day" ? i === data.top : true;

  const chips = () => {
    const holder = panel.querySelector<HTMLElement>(".sky-chips")!;
    const { current, best, top, cells } = data;
    const nowValue = current.count
      ? current.win ? pick("activity.win1", "activity.wins", current.count) : pick("activity.loss1", "activity.losses", current.count)
      : "–";
    const topCell = cells[top];
    const items: [Exclude<Focus, null>, string, MessageKey, string, string][] = [
      ["now", "flame", "activity.streakNow", nowValue, current.count && !current.win ? "is-loss" : "is-win"],
      ["best", "trophy", "activity.streakBest", best.count ? pick("activity.win1", "activity.wins", best.count) : "–", "is-gold"],
      ["day", "star", "activity.bestDay", topCell ? t("activity.bestDayValue", { wins: topCell.wins, losses: topCell.losses, date: dateShort.format(topCell.date) }) : "–", "is-win"],
    ];
    holder.innerHTML = items
      .map(([id, name, label, value, tone]) =>
        `<button type="button" class="sky-chip ${tone}" data-sky-focus="${id}" aria-pressed="false"><span class="sky-chip-icon">${icon(name, 12)}</span><span class="sky-chip-label">${esc(t(label))}</span><b>${esc(value)}</b></button>`)
      .join("");
    const legend = panel.querySelector<HTMLElement>(".sky-legend")!;
    const swatch = (c: Rgb) => `<i style="background:rgb(${c.map(Math.round).join(" ")})"></i>`;
    const sample = (wins: number, losses: number) => colorOf({ w: 0, d: 0, date: new Date(), games: wins + losses, wins, losses }, 3);
    legend.innerHTML = `${esc(t("activity.lostMore"))}${[sample(0, 3), sample(1, 2), sample(1, 1), sample(2, 1), sample(3, 0)].map(swatch).join("")}${esc(t("activity.wonMore"))}`;
    const total = panel.querySelector<HTMLElement>("[data-sky-total]");
    if (total) {
      total.textContent = period === "recent"
        ? t(narrow ? "activity.lastHalf" : "activity.lastYear", { n: numberFormat.format(data.total) })
        : t("activity.inYear", { n: numberFormat.format(data.total), year: period });
    }
  };

  const setFocus = (next: Focus) => {
    focus = next;
    panel.querySelectorAll<HTMLElement>("[data-sky-focus]").forEach((chip) => chip.setAttribute("aria-pressed", String(chip.dataset.skyFocus === next)));
    kick();
  };

  const showTip = () => {
    const cell = hover === null ? null : data.cells[hover];
    if (!cell) {
      tip.hidden = true;
      return;
    }
    const games = cell.games ? pick("activity.tipGame", "activity.tipGames", cell.games) : t("activity.tipNone");
    const record = cell.games ? `<span class="sky-tip-record"><b class="is-win">${cell.wins}${esc(t("activity.w"))}</b> <b class="is-loss">${cell.losses}${esc(t("activity.l"))}</b></span>` : "";
    tip.innerHTML = `<b>${esc(games)}</b>${record}<span>${esc(dateLong.format(cell.date))}</span>`;
    tip.hidden = false;
  };

  const setHover = (i: number | null) => {
    if (i === hover) return;
    hover = i;
    showTip();
    kick();
  };

  const toggle = (to: boolean) => {
    if (to === sky) return;
    sky = to;
    setHover(null);
    panel.querySelectorAll<HTMLElement>("[data-sky-view]").forEach((button) => button.setAttribute("aria-pressed", String((button.dataset.skyView === "sky") === to)));
    placeThumb(false);
    box.classList.toggle("is-sky", to);
    if (reduce) p = to ? 1 : 0;
    else tween = { from: p, to: to ? 1 : 0, start: performance.now(), dur: to ? 1700 : 1000 };
    if (!to) yawTarget = 0;
    kick();
  };

  const placeThumb = (instant: boolean, selector = ".sky-switch") => {
    const group = panel.querySelector<HTMLElement>(selector);
    if (!group) return;
    let thumb = group.querySelector<HTMLElement>(":scope > .seg-thumb");
    if (!thumb) {
      thumb = document.createElement("i");
      thumb.className = "seg-thumb";
      thumb.setAttribute("aria-hidden", "true");
      group.prepend(thumb);
      group.classList.add("has-thumb");
      instant = true;
    }
    const pressed = group.querySelector<HTMLElement>('button[aria-pressed="true"]');
    if (!pressed) return;
    if (instant) thumb.style.transition = "none";
    thumb.style.opacity = "1";
    thumb.style.width = `${pressed.offsetWidth}px`;
    thumb.style.transform = `translateX(${pressed.offsetLeft}px)`;
    if (instant) requestAnimationFrame(() => requestAnimationFrame(() => thumb && (thumb.style.transition = "")));
  };

  const kick = () => {
    if (!raf && panel.isConnected) {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    }
  };

  function frame(now: number) {
    raf = 0;
    if (!panel.isConnected) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    let moving = false;
    if (tween) {
      const k = Math.min(1, (now - tween.start) / tween.dur);
      p = tween.from + (tween.to - tween.from) * easeIO(k);
      if (k >= 1) tween = null;
      else moving = true;
    }
    if (yawTarget !== null) {
      // Spring back inside the limits after a drag, or home when the grid lies down.
      const force = (yawTarget - yaw) * 90 - yawVel * 20;
      yawVel += force * dt;
      yaw += yawVel * dt;
      if (Math.abs(yawTarget - yaw) < 0.05 && Math.abs(yawVel) < 0.5) {
        yaw = yawTarget;
        yawVel = 0;
        yawTarget = null;
      } else moving = true;
    }
    if (shown < 1) {
      shown = Math.min(1, shown + dt / 0.6);
      moving = true;
    }
    box.style.height = `${Math.round(flatHeight() + (skyHeight() - flatHeight()) * ease(Math.min(1, p * 1.4)))}px`;
    if (draw(dt)) moving = true;
    if (moving) raf = requestAnimationFrame(frame);
  }

  /** Paint one frame; true while tiles are still easing. */
  function draw(dt: number): boolean {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    if (!cw || !ch) return false;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx!.clearRect(0, 0, cw, ch);
    const c2 = ctx!;
    const e = ease(p);
    const a = ((-14 * e + yaw * e) * Math.PI) / 180;
    const b = (52 * e * Math.PI) / 180;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const cb = Math.cos(b);
    const sb = Math.sin(b);
    const gx = weeks / 2;
    const gy = 3.5;
    const proj = (x: number, y: number, z: number): Pt => {
      const X = x - gx;
      const Y = y - gy;
      return [X * ca - Y * sa, (X * sa + Y * ca) * cb - z * sb];
    };
    const depth = (x: number, y: number) => (x - gx) * sa + (y - gy) * ca;
    const zMax = 4.9 * e;
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const [cx, cy, cz] of [[0, 0, 0], [weeks, 0, 0], [0, 7, 0], [weeks, 7, 0], [0, 0, zMax], [weeks, 0, zMax], [0, 7, zMax], [weeks, 7, zMax]]) {
      const [u, v] = proj(cx, cy, cz);
      x0 = Math.min(x0, u);
      x1 = Math.max(x1, u);
      y0 = Math.min(y0, v);
      y1 = Math.max(y1, v);
    }
    const padL = narrow ? 30 : 36;
    const padB = 22;
    // Flat tiles stop at 18 px so a wide window does not blow the grid up.
    const S = Math.min((cw - padL - 4) / (x1 - x0), (ch - padB - 6) / (y1 - y0), 18 + 40 * e);
    const ox = padL + (cw - padL - 4 - (x1 - x0) * S) / 2 - x0 * S;
    const oy = 4 + (ch - padB - 6 - (y1 - y0) * S) / 2 - y0 * S;
    const scr = (x: number, y: number, z: number): Pt => {
      const [u, v] = proj(x, y, z);
      return [ox + u * S, oy + v * S];
    };
    const path = (points: Pt[]) => {
      c2.beginPath();
      points.forEach(([x, y], j) => (j ? c2.lineTo(x, y) : c2.moveTo(x, y)));
      c2.closePath();
    };

    if (e > 0.02) {
      c2.save();
      c2.globalAlpha = e;
      c2.fillStyle = shade(base, 1.04);
      c2.shadowColor = "rgba(0,0,0,.45)";
      c2.shadowBlur = 24;
      c2.shadowOffsetY = 10;
      path([scr(-0.4, -0.4, 0), scr(weeks + 0.4, -0.4, 0), scr(weeks + 0.4, 7.4, 0), scr(-0.4, 7.4, 0)]);
      c2.fill();
      c2.restore();
    }

    const { cells, max } = data;
    const n = cells.length;
    if (glow.length !== n) glow = cells.map(() => 1);
    if (lift.length !== n) lift = cells.map(() => 0);
    const order = cells.map((_, i) => i).sort((i, j) => depth(cells[i].w + 0.5, cells[i].d + 0.5) - depth(cells[j].w + 0.5, cells[j].d + 0.5));
    const tops: Pt[][] = new Array(n);
    const sides: Pt[][][] = new Array(n);
    const gap = 0.18 + 0.04 * e;
    const faces: [number, number, number][] = [[1, 0, 0.62], [-1, 0, 0.8], [0, 1, 0.5], [0, -1, 0.86]];
    let easing = false;
    for (const i of order) {
      const cell = cells[i];
      const want = focus ? (lit(i) ? 1 : 0.06) : hover !== null ? (i === hover ? 1 : 0.8) : 1;
      glow[i] += (want - glow[i]) * Math.min(1, dt * 10);
      lift[i] += ((i === hover ? 1 : 0) - lift[i]) * Math.min(1, dt * 12);
      if (Math.abs(want - glow[i]) > 0.004 || Math.abs((i === hover ? 1 : 0) - lift[i]) > 0.004) easing = true;
      const wave = ease(p * 1.45 - (cell.w / weeks) * 0.45);
      const height = (cell.games ? 0.3 + (cell.games / max) * 4.6 : 0.06) * wave + lift[i] * 0.35 * e;
      const xa = cell.w + gap / 2;
      const xb = cell.w + 1 - gap / 2;
      const ya = cell.d + gap / 2;
      const yb = cell.d + 1 - gap / 2;
      const top: Pt[] = [scr(xa, ya, height), scr(xb, ya, height), scr(xb, yb, height), scr(xa, yb, height)];
      tops[i] = top;
      const g = glow[i] * shown;
      const color = mixRgb(base, colorOf(cell, max), 0.1 + 0.9 * g);
      sides[i] = [];
      c2.globalAlpha = shown;
      if (height > 0.02 && e > 0.01) {
        for (const [nx, ny, k] of faces) {
          if (nx * sa + ny * ca <= 0.001) continue;
          const q: Pt[] =
            nx === 1 ? [scr(xb, ya, height), scr(xb, yb, height), scr(xb, yb, 0), scr(xb, ya, 0)]
              : nx === -1 ? [scr(xa, yb, height), scr(xa, ya, height), scr(xa, ya, 0), scr(xa, yb, 0)]
                : ny === 1 ? [scr(xb, yb, height), scr(xa, yb, height), scr(xa, yb, 0), scr(xb, yb, 0)]
                  : [scr(xa, ya, height), scr(xb, ya, height), scr(xb, ya, 0), scr(xa, ya, 0)];
          sides[i].push(q);
          const gradient = c2.createLinearGradient(q[0][0], q[0][1], q[3][0], q[3][1]);
          gradient.addColorStop(0, shade(color, k));
          gradient.addColorStop(1, shade(color, k * 0.7));
          c2.fillStyle = gradient;
          path(q);
          c2.fill();
        }
      }
      // Small corners (3 px look) while flat, crisp roofs once standing.
      const r = (1.4 * (1 - e) + 0.4) * Math.min(1, S / 14);
      const cx = (top[0][0] + top[2][0]) / 2;
      const cy = (top[0][1] + top[2][1]) / 2;
      c2.fillStyle = shade(color, 1 + 0.1 * e);
      c2.strokeStyle = c2.fillStyle;
      c2.lineJoin = "round";
      c2.lineWidth = r * 2;
      const span = Math.max(1, Math.hypot(top[2][0] - top[0][0], top[2][1] - top[0][1]));
      const inset = Math.min(0.45, (2.83 * r) / span);
      path(top.map(([x, y]): Pt => [x + (cx - x) * inset, y + (cy - y) * inset]));
      c2.fill();
      c2.stroke();
      if (e > 0.2 && cell.games) {
        c2.globalAlpha = g * 0.35 * e;
        c2.strokeStyle = "#fff";
        c2.lineWidth = 0.8;
        c2.beginPath();
        c2.moveTo(top[3][0], top[3][1]);
        c2.lineTo(top[0][0], top[0][1]);
        c2.lineTo(top[1][0], top[1][1]);
        c2.stroke();
      }
      if (i === hover) {
        c2.globalAlpha = 1;
        c2.strokeStyle = textColor;
        c2.lineWidth = 1.5;
        path(top);
        c2.stroke();
      }
    }
    c2.globalAlpha = 1;
    geom = { tops, sides, order };

    c2.fillStyle = labelColor;
    c2.font = `${narrow ? 10 : 11}px ${font}`;
    c2.textBaseline = "middle";
    let lastMonth = -1;
    for (const cell of cells) {
      if (cell.d !== 0 && !(cell.w === 0 && cell.d === cells[0].d)) continue;
      const m = cell.date.getMonth();
      if (m === lastMonth) continue;
      lastMonth = m;
      if (cell.w > weeks - 2) continue;
      const [x, y] = scr(cell.w + 0.1, 7.75 + 0.25 * e, 0);
      c2.textAlign = "left";
      c2.globalAlpha = 1 - 0.25 * e;
      c2.fillText(monthName.format(cell.date), x, y);
    }
    c2.textAlign = "right";
    for (const d of [1, 3, 5]) {
      const [x, y] = scr(-0.35, d + 0.5, 0);
      c2.globalAlpha = 1 - e;
      c2.fillText(weekdayName.format(new Date(2024, 0, 7 + d)), x - 2, y);
    }
    c2.globalAlpha = 1;

    if (hover !== null && tops[hover]) {
      const tp = tops[hover];
      const tx = (tp[0][0] + tp[1][0] + tp[2][0] + tp[3][0]) / 4;
      const ty = Math.min(tp[0][1], tp[1][1], tp[2][1], tp[3][1]);
      const half = tip.offsetWidth / 2;
      const left = Math.max(half + 2, Math.min(cw - half - 2, tx));
      tip.style.transform = `translate(${left}px, ${ty - 8}px) translate(-50%, -100%)`;
    }
    return easing;
  }

  const pickAt = (x: number, y: number): number | null => {
    const { tops, sides, order } = geom;
    for (let k = order.length - 1; k >= 0; k--) {
      const i = order[k];
      if (tops[i] && inPoly(x, y, tops[i])) return i;
      for (const q of sides[i] ?? []) if (inPoly(x, y, q)) return i;
    }
    return null;
  };

  let drag: { x: number; yaw: number; id: number; moved: boolean; t: number; v: number } | null = null;
  box.addEventListener("pointermove", (event) => {
    const rect = box.getBoundingClientRect();
    if (drag && drag.id === event.pointerId && sky) {
      const dx = event.clientX - drag.x;
      if (Math.abs(dx) > 3) drag.moved = true;
      if (drag.moved) {
        const now = performance.now();
        const next = Math.max(-40, Math.min(40, drag.yaw + dx * 0.32));
        drag.v = ((next - yaw) / Math.max(1, now - drag.t)) * 1000;
        drag.t = now;
        yaw = next;
        yawTarget = null;
        setHover(null);
        kick();
        return;
      }
    }
    setHover(pickAt(event.clientX - rect.left, event.clientY - rect.top));
  });
  box.addEventListener("pointerdown", (event) => {
    if (!sky || event.button !== 0) return;
    box.setPointerCapture(event.pointerId);
    drag = { x: event.clientX, yaw, id: event.pointerId, moved: false, t: performance.now(), v: 0 };
  });
  const release = (event: PointerEvent) => {
    const was = drag;
    drag = null;
    if (!was || was.id !== event.pointerId || !was.moved) return;
    // Let it coast, then settle inside the limits.
    yawVel = was.v;
    yawTarget = Math.max(-40, Math.min(40, yaw + was.v * 0.18));
    kick();
  };
  box.addEventListener("pointerup", release);
  box.addEventListener("pointercancel", release);
  box.addEventListener("pointerleave", () => !drag && setHover(null));
  box.addEventListener("blur", () => setHover(null));
  box.addEventListener("keydown", (event) => {
    const n = data.cells.length;
    let i = hover ?? n - 1;
    if (event.key === "ArrowLeft") i -= 7;
    else if (event.key === "ArrowRight") i += 7;
    else if (event.key === "ArrowUp") i -= 1;
    else if (event.key === "ArrowDown") i += 1;
    else if (event.key === "Home") i = 0;
    else if (event.key === "End") i = n - 1;
    else if (event.key === "Escape" && hover !== null) i = -1;
    else return;
    event.preventDefault();
    event.stopPropagation();
    setHover(i < 0 ? null : Math.max(0, Math.min(n - 1, i)));
  });

  panel.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const view = target.closest<HTMLElement>("[data-sky-view]");
    if (view) toggle(view.dataset.skyView === "sky");
    const chip = target.closest<HTMLElement>("[data-sky-focus]");
    if (chip) setFocus(focus === chip.dataset.skyFocus ? null : (chip.dataset.skyFocus as Focus));
    const year = target.closest<HTMLElement>("[data-sky-year]")?.dataset.skyYear;
    if (year !== undefined) {
      const next: SkyPeriod = year === "recent" ? "recent" : Number(year);
      if (next === period) return;
      period = next;
      panel.querySelectorAll<HTMLElement>("[data-sky-year]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.skyYear === year)));
      placeThumb(false, ".sky-years");
      data = buildCells(games, weeks, period);
      hover = null;
      showTip();
      if (focus) setFocus(null);
      chips();
      // The tiles grow in again for the new days.
      shown = reduce ? 1 : 0;
      kick();
    }
  });
  panel.addEventListener("pointerover", (event) => {
    const chip = (event.target as HTMLElement).closest<HTMLElement>("[data-sky-focus]");
    if (chip && event.pointerType === "mouse") setFocus(chip.dataset.skyFocus as Focus);
  });
  panel.addEventListener("pointerout", (event) => {
    const chip = (event.target as HTMLElement).closest<HTMLElement>("[data-sky-focus]");
    if (chip && event.pointerType === "mouse" && !chip.contains(event.relatedTarget as Node)) setFocus(null);
  });

  const resize = new ResizeObserver(() => {
    if (!panel.isConnected) {
      resize.disconnect();
      return;
    }
    const next = panel.clientWidth;
    if (!next || next === width) return;
    width = next;
    const wasNarrow = narrow;
    narrow = width < 600;
    if (narrow !== wasNarrow) {
      weeks = narrow ? 26 : 53;
      data = buildCells(games, weeks, period);
      hover = null;
      showTip();
      if (focus) setFocus(null);
      chips();
    }
    kick();
  });
  resize.observe(panel);

  chips();
  placeThumb(true);
  kick();
}
