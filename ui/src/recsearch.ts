// Searching recordings by what happened in them. Each recording becomes a short
// list of facts (champion, moments, enemies, notes), built once; a search word
// must match one of them, and the matching facts say why it was found. Words
// for moments and results work in the interface language and in English.
import type { Recording, RecordingFound, Moment } from "./api";
import { championName } from "./champions";
import { t, type MessageKey } from "./i18n";

export interface Fact {
  /** Folded words or phrases this fact answers to. */
  words: string[];
  /** The line that says why the recording was found. */
  reason: string;
  /** Video seconds of the moment; null when it is not one. */
  time: number | null;
  /** Seconds of lead before `time` when it is played. */
  lead: number;
  /** An enemy champion ("vs Zed"). */
  enemy?: boolean;
  /** Free text (name, note…): three letters or more match anywhere, not only from a word's start. */
  loose?: boolean;
  /** Only counts when nothing more exact matched (the file's name). */
  last?: boolean;
}

export interface Hit {
  reasons: Fact[];
}

/** Lower case without accents, so "dragón" is found by "dragon" and back. */
export function fold(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i");
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** English words and the app's own word for each kind of moment. */
const MOMENT_WORDS: Record<string, { label: MessageKey; english: string[] }> = {
  multi2: { label: "moment.multi2", english: ["double kill", "doublekill", "multikill", "multi kill"] },
  multi3: { label: "moment.multi3", english: ["triple kill", "triplekill", "multikill", "multi kill"] },
  multi4: { label: "moment.multi4", english: ["quadra kill", "quadrakill", "multikill", "multi kill"] },
  multi5: { label: "moment.multi5", english: ["penta kill", "pentakill", "multikill", "multi kill"] },
  firstBlood: { label: "moment.firstBlood", english: ["first blood", "firstblood"] },
  dragon: { label: "moment.dragon", english: ["dragon", "drake"] },
  baron: { label: "moment.baron", english: ["baron", "baron nashor", "nashor"] },
  herald: { label: "moment.herald", english: ["rift herald", "herald"] },
  grubs: { label: "moment.grubs", english: ["voidgrubs", "void grubs", "grubs"] },
  tower: { label: "moment.tower", english: ["tower", "turret"] },
  inhibitor: { label: "moment.inhibitor", english: ["inhibitor", "inhib"] },
  ace: { label: "moment.ace", english: ["ace"] },
  bookmark: { label: "moment.bookmark", english: ["bookmark"] },
};

function momentKey(moment: Moment): string {
  return moment.kind === "multikill" ? `multi${Math.min(5, Math.max(2, Number(moment.detail) || 2))}` : moment.kind;
}

const words = (...list: (string | undefined | null)[]) => [...new Set(list.filter(Boolean).map((word) => fold(word!)))];

export interface DocSource {
  entry: Recording;
  found: RecordingFound | undefined;
  /** The recording's moments as the player lists them. */
  moments: Moment[];
  account: string;
  score: string;
  lead: number;
}

/** The facts of one recording. */
export function buildFacts({ entry, found, moments, account, score, lead }: DocSource): Fact[] {
  const meta = entry.meta;
  const facts: Fact[] = [];
  const add = (list: string[], reason: string, extra: Partial<Fact> = {}) => list.length && facts.push({ words: list, reason, time: null, lead, ...extra });

  if (meta?.champion) add(words(meta.champion), t("search.why.champion", { value: meta.champion }), { loose: true });
  if (meta?.queue) add(words(meta.queue), meta.queue, { loose: true });
  if (meta?.result === "Win") add(words("win", "victory", t("rec.win"), t("gi.victory")), t("rec.win"));
  if (meta?.result === "Loss") add(words("loss", "defeat", t("rec.loss"), t("gi.defeat")), t("rec.loss"));
  if (score) add(words(score, score.replace(/\s+/g, "")), t("search.why.score", { value: score }), { loose: true });
  add(words(account), t("search.why.account", { value: account }), { loose: true });
  if (meta?.title) add(words(meta.title), t("search.why.name", { value: meta.title }), { loose: true });
  add(words(entry.name), t("search.why.name", { value: entry.name }), { loose: true, last: true });

  if (found) {
    const lane = found.opponent ? championName(found.opponent) : "";
    if (lane) add(words(lane), t("search.why.lane", { value: lane }), { enemy: true, loose: true });
    for (const id of found.enemies) {
      if (id === found.opponent) continue;
      const name = championName(id);
      add(words(name), t("search.why.enemy", { value: name }), { enemy: true, loose: true });
    }
  }

  for (const moment of moments) {
    const known = MOMENT_WORDS[momentKey(moment)];
    if (!known) continue;
    const label = t(known.label);
    add(words(label, ...known.english), `${label} ${clock(moment.time)}`, { time: moment.time });
  }
  for (const note of meta?.notes ?? []) {
    const short = note.text.length > 60 ? `${note.text.slice(0, 57)}…` : note.text;
    add(words(note.text), t("search.why.note", { value: short }), { time: note.time, lead: 2, loose: true });
  }
  return facts;
}

const VERSUS = new Set(["vs", "vs.", "versus", "against"]);
/** Scripts written without spaces: matched anywhere. */
const UNSPACED = /[\u3040-\u30ff\u3400-\u9fff]/;

/** The word starts the phrase or one of its words. */
const startsAWord = (phrase: string, term: string) => phrase.startsWith(term) || phrase.includes(` ${term}`) || (UNSPACED.test(term) && phrase.includes(term));

export interface Term {
  text: string;
  enemy: boolean;
}

/** The query's words, with the ones that make a known phrase ("first blood",
 * "lee sin") kept together, and "vs" marking the champion after it. */
export function terms(query: string, phrases: string[]): Term[] {
  const tokens = fold(query).split(/\s+/).filter(Boolean);
  const result: Term[] = [];
  let enemy = false;
  for (let start = 0; start < tokens.length; ) {
    if (VERSUS.has(tokens[start])) {
      enemy = true;
      start += 1;
      continue;
    }
    let end = Math.min(tokens.length, start + 4);
    for (; end > start + 1; end -= 1) {
      const span = tokens.slice(start, end).join(" ");
      if (phrases.some((phrase) => startsAWord(phrase, span))) break;
    }
    result.push({ text: tokens.slice(start, end).join(" "), enemy });
    enemy = false;
    start = end;
  }
  return result;
}

/** Why a recording matches every term, or null when it does not. */
export function match(facts: Fact[], query: Term[]): Hit | null {
  // With "vs X" in the query the other champion names are the player's own side.
  const versus = query.some((term) => term.enemy);
  const reasons = new Set<Fact>();
  for (const term of query) {
    const found = facts.filter((fact) => (term.enemy ? fact.enemy : !(versus && fact.enemy)) && fact.words.some((word) => (fact.loose && term.text.length > 2 ? word.includes(term.text) : startsAWord(word, term.text))));
    if (!found.length) return null;
    const exact = found.filter((fact) => !fact.last);
    (exact.length ? exact : found).forEach((fact) => reasons.add(fact));
  }
  return { reasons: [...reasons] };
}

/** Every multi-word phrase the facts answer to (for keeping typed phrases together). */
export function phrasesOf(all: Iterable<Fact[]>): string[] {
  const result = new Set<string>();
  for (const facts of all) {
    for (const fact of facts) {
      // Notes and names are free text: their words match one by one.
      if (fact.time !== null && fact.loose) continue;
      for (const word of fact.words) if (word.includes(" ")) result.add(word);
    }
  }
  return [...result];
}
