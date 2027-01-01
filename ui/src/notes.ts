// The player's own notes about champions and matchups: the Notes window, the
// editor, and the section on a champion's page of the account page. They are
// kept by the backend (`notes.json`, this PC only).
import { api, ApiError, championIcon, type Note } from "./api";
import { championChoices, championName, loadChampions } from "./champions";
import { $, esc, modal, toast } from "./dom";
import { icon } from "./icons";
import { errorText, localeTag, t, type MessageKey } from "./i18n";
import "./notes.css";

/** Characters per note (the backend cuts there too). */
const MAX_TEXT = 2000;
const LANES: [value: string, label: MessageKey][] = [
  ["", "notes.laneAny"],
  ["top", "stats.role.top"],
  ["jungle", "stats.role.jungle"],
  ["middle", "stats.role.mid"],
  ["bottom", "stats.role.bot"],
  ["utility", "stats.role.support"],
];

let cache: Note[] | null = null;
let loading: Promise<Note[]> | null = null;
const listeners = new Set<() => void>();

const describe = (error: unknown): string => (error instanceof ApiError ? errorText(error.code, error.detail) : String(error));

function store(notes: Note[]): void {
  cache = notes;
  listeners.forEach((listener) => listener());
}

/** Every note, read once (champion names with them). */
export function loadNotes(): Promise<Note[]> {
  loading ??= Promise.all([api.notesList(), loadChampions().catch(() => undefined)]).then(
    ([notes]) => {
      store(notes);
      return notes;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading.then(() => cache ?? []);
}

export function onNotesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The champions that have any note (their own or a matchup). */
export const notedChampions = (): Set<number> => new Set((cache ?? []).map((note) => note.champion));

const idOf = (note: { champion: number; versus: number; lane: string }): string => `${note.champion}:${note.versus}:${note.lane}`;
const find = (champion: number, versus: number, lane: string): Note | undefined => (cache ?? []).find((note) => note.champion === champion && note.versus === versus && note.lane === lane);
const laneLabel = (lane: string): string => t(LANES.find(([value]) => value === lane)?.[1] ?? "notes.laneAny");

/** A champion's own notes first, then the matchups by the enemy's name; "any lane" before one lane. */
function ordered(notes: Note[]): Note[] {
  return [...notes].sort((a, b) => Number(a.versus > 0) - Number(b.versus > 0) || championName(a.versus).localeCompare(championName(b.versus), localeTag()) || LANES.findIndex(([value]) => value === a.lane) - LANES.findIndex(([value]) => value === b.lane));
}

function card(note: Note): string {
  const title = note.versus ? t("notes.against", { name: championName(note.versus) }) : t("notes.about");
  return `
    <article class="note-card">
      <header>
        <img src="${esc(championIcon(note.versus || note.champion))}" alt="" loading="lazy" draggable="false" />
        <div class="note-title"><b>${esc(title)}</b>${note.lane ? `<span>${esc(laneLabel(note.lane))}</span>` : ""}</div>
        <button type="button" class="icon-btn" data-note-edit="${idOf(note)}" data-tooltip="${esc(t("notes.edit"))}" aria-label="${esc(t("notes.edit"))}">${icon("pencil", 14)}</button>
        <button type="button" class="icon-btn" data-note-delete="${idOf(note)}" data-tooltip="${esc(t("menu.delete"))}" aria-label="${esc(t("menu.delete"))}">${icon("trash", 14)}</button>
      </header>
      <p>${esc(note.text)}</p>
    </article>`;
}

const addButtons = (champion: number): string => `
  <button type="button" class="btn btn-ghost btn-small" data-note-new="${champion}">${icon("plus", 13)}<span>${esc(t("notes.addChampion"))}</span></button>
  <button type="button" class="btn btn-ghost btn-small" data-note-new="${champion}" data-note-matchup>${icon("swords", 13)}<span>${esc(t("notes.addMatchup"))}</span></button>`;

/** The notes section of one champion's page on the account page. */
export function championNotesHtml(champion: number): string {
  const notes = ordered((cache ?? []).filter((note) => note.champion === champion));
  return `
    <section class="champion-notes">
      <header><h3>${esc(t("notes.yours"))}</h3>${addButtons(champion)}</header>
      ${notes.length ? `<div class="note-cards">${notes.map(card).join("")}</div>` : `<p class="muted">${esc(t("notes.noneChampion"))}</p>`}
    </section>`;
}

async function save(champion: number, versus: number, lane: string, text: string): Promise<boolean> {
  try {
    store(await api.notesSave(champion, versus, lane, text));
    return true;
  } catch (error) {
    toast("error", t("notes.saveFailed"), describe(error));
    return false;
  }
}

async function remove(note: Note): Promise<boolean> {
  const answer = await modal({
    title: t("notes.deleteTitle"),
    body: `<p class="hint">${esc(t("notes.deleteText", { name: note.versus ? `${championName(note.champion)}, ${t("notes.against", { name: championName(note.versus) })}` : championName(note.champion) }))}</p>`,
    actions: [{ label: t("common.cancel"), value: "cancel" }, { label: t("menu.delete"), value: "delete", kind: "danger" }],
  });
  return answer === "delete" && save(note.champion, note.versus, note.lane, "");
}

interface Draft {
  champion: number;
  versus: number;
  lane: string;
  /** Start by choosing the enemy champion. */
  matchup?: boolean;
  /** The note being changed, when there is one. */
  editing?: Note;
}

/** Write a new note or change one. */
export async function openNoteEditor(start: Draft): Promise<void> {
  await loadNotes().catch(() => undefined);
  const draft = { champion: start.champion, versus: start.versus, lane: start.lane };
  const editing = start.editing ?? find(draft.champion, draft.versus, draft.lane);
  let original = editing ? idOf(editing) : "";
  let choosing: "champion" | "versus" | null = start.champion ? (start.matchup ? "versus" : null) : "champion";
  let query = "";
  let text = editing?.text ?? "";
  /** The text as it was loaded: an untouched box follows the pick. */
  let loaded = text;

  await modal({
    title: t(start.editing ? "notes.editTitle" : "notes.new"),
    className: "note-editor",
    body: `
      <div class="note-picks">
        <div class="field"><span>${esc(t("notes.champion"))}</span><button type="button" class="note-pick" data-pick="champion"></button></div>
        <div class="field"><span>${esc(t("notes.enemy"))}</span><button type="button" class="note-pick" data-pick="versus"></button></div>
      </div>
      <div class="note-chooser" hidden>
        <label class="search">${icon("search", 14)}<input type="text" data-chooser-search placeholder="${esc(t("notes.searchChampion"))}" autocomplete="off" spellcheck="false" /></label>
        <div class="note-grid"></div>
      </div>
      <div class="field"><span>${esc(t("notes.lane"))}</span><div class="segmented note-lanes">${LANES.map(([value, label]) => `<button type="button" data-lane="${value}">${esc(t(label))}</button>`).join("")}</div></div>
      <label class="field"><span>${esc(t("notes.text"))}</span><textarea data-note-text maxlength="${MAX_TEXT}" rows="7" placeholder="${esc(t("notes.placeholder"))}"></textarea></label>
      <p class="note-foot"><span class="note-replace" hidden>${esc(t("notes.replaces"))}</span><span class="note-count"></span></p>`,
    actions: [{ label: t("common.cancel"), value: "cancel" }, { label: t("common.save"), value: "save", kind: "primary" }],
    onOpen: (root) => {
      const chooser = $(".note-chooser", root);
      const grid = $(".note-grid", root);
      const search = $<HTMLInputElement>("[data-chooser-search]", root);
      const box = $<HTMLTextAreaElement>("[data-note-text]", root);

      const pickHtml = (id: number, none: string) =>
        id ? `<img src="${esc(championIcon(id))}" alt="" draggable="false" /><span>${esc(championName(id))}</span>` : `<i></i><span class="is-none">${esc(none)}</span>`;

      const paint = () => {
        $('[data-pick="champion"]', root).innerHTML = pickHtml(draft.champion, t("notes.choose"));
        $('[data-pick="versus"]', root).innerHTML = pickHtml(draft.versus, t("notes.nobody"));
        root.querySelectorAll<HTMLElement>("[data-pick]").forEach((button) => button.setAttribute("aria-expanded", String(button.dataset.pick === choosing)));
        root.querySelectorAll<HTMLElement>("[data-lane]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.lane === draft.lane)));
        chooser.hidden = choosing === null;
        $(".note-count", root).textContent = `${box.value.length} / ${MAX_TEXT}`;
        const other = draft.champion ? find(draft.champion, draft.versus, draft.lane) : undefined;
        $(".note-replace", root).hidden = !other || idOf(other) === original || box.value === other.text;
      };

      const paintGrid = () => {
        if (!choosing) return;
        const wanted = query.trim().toLocaleLowerCase(localeTag());
        const current = choosing === "champion" ? draft.champion : draft.versus;
        const list = championChoices().filter((champion) => !wanted || champion.name.toLocaleLowerCase(localeTag()).includes(wanted));
        const nobody = choosing === "versus" && !wanted ? `<button type="button" data-choose="0" aria-pressed="${current === 0}"><i></i><span>${esc(t("notes.nobody"))}</span></button>` : "";
        grid.innerHTML = nobody + list.map((champion) => `<button type="button" data-choose="${champion.id}" aria-pressed="${champion.id === current}"><img src="${esc(championIcon(champion.id))}" alt="" loading="lazy" draggable="false" /><span>${esc(champion.name)}</span></button>`).join("");
      };

      const open = (which: "champion" | "versus" | null) => {
        choosing = which;
        query = "";
        search.value = "";
        paint();
        paintGrid();
        if (which) search.focus();
        else box.focus();
      };

      /** Another pick: an untouched box shows that pick's note. */
      const follow = () => {
        const other = draft.champion ? find(draft.champion, draft.versus, draft.lane) : undefined;
        if (box.value === loaded && !start.editing) {
          box.value = loaded = other?.text ?? "";
          original = other ? idOf(other) : "";
          text = box.value;
        }
        paint();
      };

      const choose = (id: number) => {
        if (choosing) draft[choosing] = id;
        const next = choosing === "champion" && start.matchup && !draft.versus ? "versus" : null;
        follow();
        open(next);
      };

      root.addEventListener("click", (event) => {
        const target = event.target as HTMLElement;
        const pick = target.closest<HTMLElement>("[data-pick]")?.dataset.pick as "champion" | "versus" | undefined;
        if (pick) return open(choosing === pick ? null : pick);
        const chosen = target.closest<HTMLElement>("[data-choose]")?.dataset.choose;
        if (chosen !== undefined) return choose(Number(chosen));
        const lane = target.closest<HTMLElement>("[data-lane]")?.dataset.lane;
        if (lane !== undefined) {
          draft.lane = lane;
          follow();
        }
      });
      search.addEventListener("input", () => {
        query = search.value;
        paintGrid();
      });
      // Enter takes the first champion found (not the dialog's Save).
      search.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        const first = grid.querySelector<HTMLElement>("[data-choose]");
        if (first) choose(Number(first.dataset.choose));
      });
      box.value = text;
      box.addEventListener("input", () => {
        text = box.value;
        paint();
      });
      paint();
      paintGrid();
      requestAnimationFrame(() => (choosing ? search : box).focus());
    },
    onSubmit: async (value) => {
      if (value !== "save") return true;
      if (!draft.champion || !text.trim()) {
        toast("info", t(draft.champion ? "notes.needText" : "notes.needChampion"));
        return false;
      }
      if (!(await save(draft.champion, draft.versus, draft.lane, text))) return false;
      // The note was moved to another pick: the old one goes.
      const moved = start.editing && idOf(start.editing) !== idOf(draft);
      if (moved) await save(start.editing!.champion, start.editing!.versus, start.editing!.lane, "");
      return true;
    },
  });
}

/** Handle a click on a note's buttons (add, edit, delete); true when it was one. */
export function noteClick(target: HTMLElement): boolean {
  const add = target.closest<HTMLElement>("[data-note-new]");
  if (add) {
    void openNoteEditor({ champion: Number(add.dataset.noteNew) || 0, versus: 0, lane: "", matchup: add.dataset.noteMatchup !== undefined });
    return true;
  }
  const button = target.closest<HTMLElement>("[data-note-edit], [data-note-delete]");
  if (!button) return false;
  const id = button.dataset.noteEdit ?? button.dataset.noteDelete ?? "";
  const note = (cache ?? []).find((entry) => idOf(entry) === id);
  if (!note) return true;
  if (button.dataset.noteDelete !== undefined) void remove(note);
  else void openNoteEditor({ champion: note.champion, versus: note.versus, lane: note.lane, editing: note });
  return true;
}

let opened = false;

/** The Notes window: champions with notes on the left, their notes on the right. */
export async function openNotes(): Promise<void> {
  if (opened) return;
  opened = true;
  try {
    await loadNotes();
  } catch (error) {
    opened = false;
    toast("error", t("notes.title"), describe(error));
    return;
  }
  let query = "";
  /** The notes the search found; null without a search. */
  let found: Note[] | null = null;
  let asked = 0;
  let selected = 0;
  let paint = () => {};
  const stop = onNotesChanged(() => void search());

  const search = async () => {
    const mine = ++asked;
    const wanted = query.trim().toLocaleLowerCase(localeTag());
    if (!wanted) {
      found = null;
      return paint();
    }
    const named = championChoices().filter((champion) => champion.name.toLocaleLowerCase(localeTag()).includes(wanted)).map((champion) => champion.id);
    const result = await api.notesSearch(query, named).catch(() => [] as Note[]);
    if (mine !== asked) return;
    found = result;
    paint();
  };

  await modal({
    title: t("notes.title"),
    wide: true,
    // The same page frame as the Overview.
    className: "overview-modal notes-modal",
    body: `
      <div class="notes-bar">
        <label class="search">${icon("search", 15)}<input type="text" data-notes-search placeholder="${esc(t("notes.search"))}" autocomplete="off" spellcheck="false" /></label>
        <button type="button" class="btn btn-primary" data-note-new="0">${icon("plus", 14)}<span>${esc(t("notes.new"))}</span></button>
      </div>
      <div class="notes-layout">
        <nav class="notes-champions" aria-label="${esc(t("notes.champion"))}"></nav>
        <section class="notes-detail"></section>
      </div>
      <div class="notes-empty" hidden><p></p></div>`,
    actions: [{ label: t("common.close"), value: "close" }],
    onOpen: (root) => {
      const list = $(".notes-champions", root);
      const detail = $(".notes-detail", root);
      const layout = $(".notes-layout", root);
      const empty = $(".notes-empty", root);
      paint = () => {
        const notes = found ?? cache ?? [];
        const champions = [...new Set(notes.map((note) => note.champion))].sort((a, b) => championName(a).localeCompare(championName(b), localeTag()));
        if (!champions.includes(selected)) selected = champions[0] ?? 0;
        layout.hidden = !champions.length;
        empty.hidden = champions.length > 0;
        $("p", empty).textContent = t(query.trim() ? "notes.noMatch" : "notes.empty");
        list.innerHTML = champions
          .map((id) => {
            const count = notes.filter((note) => note.champion === id).length;
            return `<button type="button" data-notes-champion="${id}" aria-pressed="${id === selected}"><img src="${esc(championIcon(id))}" alt="" loading="lazy" draggable="false" /><span>${esc(championName(id))}</span><em>${count}</em></button>`;
          })
          .join("");
        detail.innerHTML = selected
          ? `<header><img src="${esc(championIcon(selected))}" alt="" draggable="false" /><h3>${esc(championName(selected))}</h3>${addButtons(selected)}</header>
             <div class="note-cards">${ordered(notes.filter((note) => note.champion === selected)).map(card).join("")}</div>`
          : "";
      };
      paint();
      const input = $<HTMLInputElement>("[data-notes-search]", root);
      input.addEventListener("input", () => {
        query = input.value;
        void search();
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") event.preventDefault();
      });
      root.addEventListener("click", (event) => {
        const target = event.target as HTMLElement;
        const champion = target.closest<HTMLElement>("[data-notes-champion]");
        if (champion) {
          selected = Number(champion.dataset.notesChampion);
          return paint();
        }
        noteClick(target);
      });
    },
  });
  stop();
  opened = false;
}
