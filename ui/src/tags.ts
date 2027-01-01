// The user's own labels on accounts: chips on the card, a toolbar filter, and
// a comma separated field with the tags already in use one click away.

import type { AccountView } from "./api";
import { esc } from "./dom";
import { localeTag, t } from "./i18n";

/** Every tag in use, sorted, one spelling each. */
export function knownTags(accounts: AccountView[]): string[] {
  const seen = new Map<string, string>();
  accounts.forEach((account) => (account.tags ?? []).forEach((tag) => {
    if (!seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
  }));
  return [...seen.values()].sort((a, b) => a.localeCompare(b, localeTag()));
}

export const hasTag = (account: AccountView, tag: string): boolean =>
  (account.tags ?? []).some((own) => own.toLowerCase() === tag.toLowerCase());

export const tagChips = (account: AccountView): string =>
  (account.tags ?? []).map((tag) => `<span class="chip chip-tag">${esc(tag)}</span>`).join("");

/** The typed text as tags (the backend trims and caps them again). */
export const readTags = (text: string): string[] =>
  text.split(/[,，、]/).map((tag) => tag.trim()).filter(Boolean);

export function tagField(current: string[], known: string[]): string {
  return `
    <div class="tag-field">
      <label class="field"><span>${esc(t("tags.title"))}</span>
        <input name="tags" value="${esc(current.join(", "))}" placeholder="${esc(t("tags.placeholder"))}" spellcheck="false" autocomplete="off" /></label>
      ${known.length ? `<div class="tag-picks">${known.map((tag) => `<button type="button" class="tag-pick" data-tag="${esc(tag)}">${esc(tag)}</button>`).join("")}</div>` : ""}
      <p class="hint">${esc(t("tags.hint"))}</p>
    </div>`;
}

/** Clicking a tag in use adds it to the field, or takes it out again. */
export function wireTagField(root: ParentNode): void {
  const field = root.querySelector<HTMLElement>(".tag-field");
  const input = field?.querySelector<HTMLInputElement>('input[name="tags"]');
  if (!field || !input) return;
  const mark = () => {
    const chosen = readTags(input.value).map((tag) => tag.toLowerCase());
    field.querySelectorAll<HTMLElement>(".tag-pick").forEach((pick) => pick.setAttribute("aria-pressed", String(chosen.includes(pick.dataset.tag!.toLowerCase()))));
  };
  field.addEventListener("click", (event) => {
    const pick = (event.target as HTMLElement).closest<HTMLElement>(".tag-pick");
    if (!pick) return;
    const tag = pick.dataset.tag!;
    const tags = readTags(input.value);
    const rest = tags.filter((own) => own.toLowerCase() !== tag.toLowerCase());
    input.value = (rest.length === tags.length ? [...tags, tag] : rest).join(", ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    mark();
  });
  input.addEventListener("input", mark);
  mark();
}
