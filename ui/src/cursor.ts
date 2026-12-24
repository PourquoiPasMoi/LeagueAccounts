// League cursors: the pointer art of the installed game, over this window only (Settings > Theme). The choice is kept
// in localStorage; `public/design.js` marks the page before the first paint, this module switches it live. The
// pointers themselves are in cursor.css.
import { api } from "./api";
import { t } from "./i18n";
import { esc } from "./dom";
import { icon } from "./icons";

export const CURSORS = ["off", "new", "legacy"] as const;
export type Cursor = (typeof CURSORS)[number];

const KEY = "appCursor";

export function cursor(): Cursor {
  const chosen = document.documentElement.dataset.cursor;
  return chosen === "new" || chosen === "legacy" ? chosen : "off";
}

export function setCursor(next: Cursor): void {
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* no storage: the choice lasts until the window closes */
  }
  if (next === "off") delete document.documentElement.dataset.cursor;
  else document.documentElement.dataset.cursor = next;
}

/** The "Mouse pointer" group of the Theme page. */
export function cursorGroup(): string {
  return `
    <div class="settings-group theme-cursor" data-theme-cursor>
      <h4 class="settings-group-title">${esc(t("theme.cursor"))}</h4>
      <p class="settings-note">${esc(t("theme.cursorHint"))}</p>
      <div class="segmented cursor-pick" role="group" aria-label="${esc(t("theme.cursor"))}">${CURSORS.map(
        (id) => `
        <button type="button" data-cursor-pick="${id}" aria-pressed="${cursor() === id}">
          <span class="cursor-sample is-${id}" aria-hidden="true">${
            id === "off" ? `${icon("mouse-pointer", 24)}${icon("pointer", 24)}` : `<i class="cs-arrow"></i><i class="cs-hand"></i>`
          }</span>
          <span>${esc(t(`theme.cursor.${id}`))}</span>
        </button>`,
      ).join("")}</div>
      <p class="settings-note" data-cursor-missing hidden>${esc(t("theme.cursorMissing"))}</p>
    </div>`;
}

export function wireCursorSettings(root: HTMLElement): void {
  const box = root.querySelector<HTMLElement>("[data-theme-cursor]");
  if (!box) return;
  const picks = [...box.querySelectorAll<HTMLButtonElement>("[data-cursor-pick]")];
  box.addEventListener("click", (event) => {
    const pick = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-cursor-pick]");
    if (!pick || pick.disabled) return;
    setCursor(pick.dataset.cursorPick as Cursor);
    picks.forEach((other) => other.setAttribute("aria-pressed", String(other === pick)));
  });
  // The pictures are made from the installed game: without it only "Off" can be chosen.
  void api
    .cursorsAvailable()
    .catch(() => false)
    .then((available) => {
      picks.filter((pick) => pick.dataset.cursorPick !== "off").forEach((pick) => (pick.disabled = !available));
      box.querySelector<HTMLElement>("[data-cursor-missing]")!.hidden = available;
    });
}
