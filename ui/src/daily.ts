// The strip above the accounts: which one needs a game, and what was played
// today. The backend reads it from the disk; it is asked again only when
// something changed (a game, a rank, an account) or a new day began.

import "./daily.css";
import { accountLabel, api, keyId, keyOf, type AccountDay, type AccountView, type DailyBoard, type UrgentAccount } from "./api";
import { $, esc } from "./dom";
import { localeTag, t, tierName } from "./i18n";
import { icon } from "./icons";
import { emblem, normalizeTier, palette } from "./ranks";

export interface DailyContext {
  accounts(): AccountView[];
  /** The strip is about League of Legends: hidden while TFT is shown. */
  shown(): boolean;
  /** The Log in button (or the signed-in state) of an account. */
  loginHtml(account: AccountView): string;
  login(account: AccountView, origin: HTMLElement): void;
  /** Bring the account's card into view. */
  reveal(account: AccountView): void;
}

const FOLDED_KEY = "dailyFolded";
const DAY_MS = 86_400_000;
/** Rows of the list before "Show all". */
const ROWS = 3;

let context: DailyContext | null = null;
let board: DailyBoard | null = null;
// Closed until opened: only a saved "0" keeps the strip open.
let folded = true;
let showAll = false;
let timer: number | undefined;
let asked = 0;
/** When the last answer arrived: a suspension ending after this asks again. */
let loadedAt = 0;

/** Ask for the board again, a moment later (several changes arrive together). */
export function refreshDaily(delay = 500): void {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void load(), delay);
}

async function load(): Promise<void> {
  const request = ++asked;
  try {
    const next = await api.dailyBoard();
    if (request !== asked) return;
    board = next;
    loadedAt = Date.now();
  } catch {
    // Keep the last board; the next change asks again.
    return;
  }
  renderDaily();
  window.dispatchEvent(new CustomEvent("daily-board"));
}

/** Called on the slow page timer: a new day, or a suspension that just ran out. */
export function dailyTick(): void {
  if (!board || !context) return;
  const now = Date.now();
  const newDay = now >= board.dayStart + DAY_MS;
  const banOver = context.accounts().some((account) => {
    const until = account.ban?.until;
    return typeof until === "number" && until <= now && until > loadedAt;
  });
  if (newDay || banOver) refreshDaily(0);
}

const signed = (value: number): string =>
  new Intl.NumberFormat(localeTag(), { signDisplay: "exceptZero" }).format(value);

const record = (day: AccountDay): string => t("profile.winLoss", { wins: day.wins, losses: day.losses });

function lpParts(day: AccountDay): string {
  const part = (value: number, label: string) =>
    `<span class="daily-lp${value > 0 ? " is-up" : value < 0 ? " is-down" : ""}">${esc(`${label}${signed(value)} LP`)}</span>`;
  return [
    day.lp === null ? "" : part(day.lp, ""),
    day.flexLp === null ? "" : part(day.flexLp, `${t("card.decayShortFlex")} `),
  ].join("");
}

const streakText = (streak: number): string =>
  Math.abs(streak) < 2 ? "" : t(streak > 0 ? "daily.winRow" : "daily.lossRow", { count: Math.abs(streak) });

const streakHtml = (streak: number): string => {
  const text = streakText(streak);
  return text ? `<span class="daily-streak">${esc(text)}</span>` : "";
};

function ago(at: number): string {
  const seconds = Math.round((at - Date.now()) / 1000);
  const format = new Intl.RelativeTimeFormat(localeTag(), { numeric: "auto" });
  if (Math.abs(seconds) >= 86_400) return format.format(Math.round(seconds / 86_400), "day");
  if (Math.abs(seconds) >= 3600) return format.format(Math.round(seconds / 3600), "hour");
  return format.format(Math.min(-1, Math.round(seconds / 60)), "minute");
}

function reason(entry: UrgentAccount): string {
  const queue = t(entry.queue === "flex" ? "card.decayShortFlex" : "card.decayShortSolo");
  switch (entry.why) {
    case "decay":
      if (entry.days <= 0) return t("daily.decayNow", { queue });
      return entry.days === 1 ? t("daily.decayOne", { queue }) : t("daily.decayDays", { queue, days: entry.days });
    case "banEnded":
      return t("daily.banEnded", { when: ago(entry.at) });
    case "promotion": {
      const tier = normalizeTier(entry.tier);
      const rank = `${tierName(tier)} ${entry.division}`.trim();
      const text = t("daily.promotion", { rank, lp: entry.lp });
      return entry.queue === "flex" ? `${queue}: ${text}` : text;
    }
    default:
      return entry.losses ? t("daily.firstWinLost", { losses: entry.losses }) : t("daily.firstWin");
  }
}

const find = (accounts: AccountView[], accountId: string, region: string): AccountView | undefined =>
  accounts.find((account) => account.accountId === accountId && account.region === region);

function nextHtml(entries: [UrgentAccount, AccountView][]): string {
  const shown = showAll ? entries : entries.slice(0, ROWS);
  const rows = shown.map(([entry, account], index) => {
    const tier = normalizeTier(account.lol.tier);
    return `
      <li class="daily-row is-${entry.why}" data-daily-key="${esc(keyId(keyOf(account)))}" style="--k:${index};--tier:${palette(tier).base}">
        <button type="button" class="daily-pick" data-daily="reveal">
          <span class="daily-crest">${emblem(tier, 34, "lol")}</span>
          <span class="daily-text">
            <span class="daily-name">${esc(accountLabel(account))}<em>${esc(account.regionDisplay)}</em></span>
            <span class="daily-why">${esc(reason(entry))}</span>
          </span>
        </button>
        ${context!.loginHtml(account)}
      </li>`;
  });
  return `
    <div class="daily-next">
      <ul>${rows.join("")}</ul>
      ${entries.length > ROWS ? `<button type="button" class="daily-more" data-daily="more">${esc(showAll ? t("daily.showLess") : t("daily.showAll", { count: entries.length }))}</button>` : ""}
    </div>`;
}

function todayHtml(days: [AccountDay, AccountView][], total: AccountDay): string {
  const rows = days.map(([day, account]) => `
    <li data-daily-key="${esc(keyId(keyOf(account)))}">
      <button type="button" class="daily-account" data-daily="reveal">${esc(accountLabel(account))}</button>
      <span class="daily-figures">
        <b>${esc(record(day))}</b>
        ${lpParts(day)}
        ${streakHtml(day.streak)}
      </span>
    </li>`);
  return `
    <div class="daily-today">
      <h3>${esc(t("daily.today"))}</h3>
      <p class="daily-total">
        <strong>${esc(record(total))}</strong>
        <span>${esc(t("daily.games", { count: total.games }))}</span>
        ${total.lp === null ? "" : `<span class="daily-lp${total.lp > 0 ? " is-up" : total.lp < 0 ? " is-down" : ""}">${esc(`${signed(total.lp)} LP`)}</span>`}
        ${streakHtml(total.streak)}
      </p>
      ${days.length > 1 || days.some(([day]) => day.lp !== null || day.flexLp !== null) ? `<ul>${rows.join("")}</ul>` : ""}
    </div>`;
}

let drawn = "";

export function renderDaily(): void {
  if (!context) return;
  const root = $("#daily");
  const accounts = context.accounts();
  const pairs = <T extends { accountId: string; region: string }>(list: T[]): [T, AccountView][] =>
    list.flatMap((entry) => {
      const account = find(accounts, entry.accountId, entry.region);
      return account ? [[entry, account] as [T, AccountView]] : [];
    });
  const urgent = board && context.shown() ? pairs(board.urgent) : [];
  const days = board && context.shown() ? pairs(board.days) : [];
  root.hidden = !urgent.length && !days.length;
  if (root.hidden || !board) {
    drawn = "";
    root.replaceChildren();
    return;
  }

  const total = board.total;
  // Today's figures are in the body; the header repeats them only when it is folded away.
  const brief = urgent.length
    ? [t("daily.waiting", { count: urgent.length }), folded && total.games ? `${t("daily.today")}: ${record(total)}` : ""].filter(Boolean)
    : folded ? [record(total)] : [];
  const html = `
    <button type="button" class="daily-head" data-daily="fold" aria-expanded="${!folded}">
      <h2>${esc(t(urgent.length ? "daily.playNext" : "daily.today"))}</h2>
      <span class="daily-brief">${brief.map((part) => `<span>${esc(part)}</span>`).join("")}</span>
      ${icon("chevron-down", 15)}
    </button>
    <div class="daily-fold"><div class="daily-inner">
      <div class="daily-body">
        ${urgent.length ? nextHtml(urgent) : ""}
        ${days.length ? todayHtml(days, total) : ""}
      </div>
    </div></div>`;
  root.classList.toggle("is-folded", folded);
  if (html === drawn) return;
  // Rows come in one after another the first time only; later updates are quiet.
  root.classList.toggle("is-entering", !drawn);
  drawn = html;
  root.innerHTML = html;
  root.querySelector<HTMLElement>(".daily-inner")!.inert = folded;
}

function toggleFold(): void {
  folded = !folded;
  try {
    localStorage.setItem(FOLDED_KEY, folded ? "1" : "0");
  } catch {
    // Not remembered without storage.
  }
  const root = $("#daily");
  root.classList.remove("is-entering");
  root.classList.toggle("is-folded", folded);
  root.querySelector(".daily-head")?.setAttribute("aria-expanded", String(!folded));
  const inner = root.querySelector<HTMLElement>(".daily-inner");
  if (inner) inner.inert = folded;
  // The header's summary differs a little when folded.
  window.setTimeout(renderDaily, 420);
}

export function initDaily(next: DailyContext): void {
  context = next;
  try {
    folded = localStorage.getItem(FOLDED_KEY) !== "0";
  } catch {
    folded = true;
  }
  $("#daily").addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLElement>("[data-daily]")?.dataset.daily;
    if (action === "fold") return toggleFold();
    if (action === "more") {
      showAll = !showAll;
      return renderDaily();
    }
    const id = target.closest<HTMLElement>("[data-daily-key]")?.dataset.dailyKey;
    const account = id ? context!.accounts().find((entry) => keyId(keyOf(entry)) === id) : undefined;
    if (!account) return;
    const login = target.closest<HTMLButtonElement>(".btn-play");
    if (login) context!.login(account, login);
    else if (action === "reveal") context!.reveal(account);
  });
}

/** Today's figures of one account, for its page; empty when it was not played. */
export function todayPanel(accountId: string, region: string): string {
  const day = board?.days.find((entry) => entry.accountId === accountId && entry.region === region);
  if (!day) return "";
  return `
    <section class="profile-panel today-panel">
      <h3>${esc(t("daily.today"))}</h3>
      <p class="daily-total">
        <strong>${esc(record(day))}</strong>
        <span>${esc(t("daily.games", { count: day.games }))}</span>
        ${lpParts(day)}
        ${streakHtml(day.streak)}
      </p>
    </section>`;
}

/** Days since the password was set, once that reaches `limit`; else null. */
export function oldPasswordDays(account: AccountView, limit: number): number | null {
  if (!limit || !account.hasPassword || !account.passwordChangedAt) return null;
  const days = Math.floor((Date.now() - account.passwordChangedAt) / DAY_MS);
  return days >= limit ? days : null;
}
