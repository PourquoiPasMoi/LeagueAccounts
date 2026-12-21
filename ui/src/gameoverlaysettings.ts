// Settings > Experimental > Game overlay: the switch, the keys, and the button that opens the editor page (overlayeditor.ts).
// Everything is saved at once (like the music overlay), none of it is part of the Save button. Each change sends only
// the field that changed, so nothing else (styles, layout, places) can be overwritten by a stale copy.
import { api, type GameOverlayPrefs } from "./api";
import { esc, toast } from "./dom";
import { t } from "./i18n";
import { acceptKey, bookmarkKeyName, capsHint, claimKeys } from "./keyname";
import { openOverlayEditor, segmented, toggle } from "./overlayeditor";

type KeyField = "keyShow" | "keyInteract";

const OFF = (): string => t("settings.recBookmarkOff");
function keyRow(field: KeyField, label: string, value: string): string {
  return `<div class="rec-folder"><span class="toggle-text"><strong>${esc(label)}</strong></span>
    <button type="button" class="btn btn-ghost rec-key" data-gov-key="${field}">${esc(value || OFF())}</button>
    <button type="button" class="btn btn-ghost" data-gov-key-clear="${field}" ${value ? "" : "hidden"}>${esc(t("settings.recBookmarkClear"))}</button></div>`;
}

function html(prefs: GameOverlayPrefs, experimental: boolean): string {
  return `
    <h4 class="settings-group-title">${esc(t("settings.gov"))}</h4>
    ${toggle("govEnabled", prefs.enabled, t("settings.govEnabled"), t("settings.govHint"))}
    ${experimental ? "" : `<p class="settings-note" data-gov-needs>${esc(t("settings.govNeedsExperimental"))}</p>`}
    <div class="ov-settings-actions">
      <button type="button" class="btn" data-gov-edit>${esc(t("gov.edit"))}</button>
    </div>
    <p class="settings-note">${esc(t("settings.govSources"))}</p>
    ${toggle("govLookUp", prefs.lookUp, t("settings.govLookUp"), t("settings.govLookUpHint"))}
    <h4 class="settings-group-title gov-keys-title">${esc(t("settings.govKeys"))}</h4>
    <p class="settings-note">${esc(t("settings.govKeysHint"))}</p>
    ${keyRow("keyShow", t("settings.govKeyShow"), prefs.keyShow)}
    <label class="field inline"><span>${esc(t("settings.govMode"))}</span>${segmented("hold", prefs.hold ? "hold" : "toggle", [["toggle", t("settings.govModeToggle")], ["hold", t("settings.govModeHold")]])}</label>
    ${keyRow("keyInteract", t("settings.govKeyInteract"), prefs.keyInteract)}
    <p class="settings-note" data-key-caps hidden>${esc(t("settings.keyCaps"))}</p>`;
}

/** Fills `.gov-settings` inside the open Settings window and keeps it saved at once. */
export async function wireGameOverlaySettings(root: HTMLElement, experimental: () => boolean): Promise<void> {
  const box = root.querySelector<HTMLElement>(".gov-settings");
  if (!box) return;
  let prefs: GameOverlayPrefs;
  try {
    prefs = await api.gameOverlayPrefs();
  } catch {
    return;
  }
  if (!root.isConnected) return;
  let capturing: KeyField | "" = "";
  box.innerHTML = html(prefs, experimental());
  claimKeys("game", () => ({ keyShow: prefs.keyShow, keyInteract: prefs.keyInteract }));

  const refresh = (): void => {
    box.querySelectorAll<HTMLButtonElement>("[data-gov-key]").forEach((button) => {
      const field = button.dataset.govKey as KeyField;
      button.textContent = capturing === field ? t("gs.pressKey") : prefs[field] || OFF();
      button.classList.toggle("is-capturing", capturing === field);
    });
    box.querySelectorAll<HTMLButtonElement>("[data-gov-key-clear]").forEach((button) => (button.hidden = !prefs[button.dataset.govKeyClear as KeyField]));
    capsHint(box, [prefs.keyShow, prefs.keyInteract]);
    const needs = box.querySelector<HTMLElement>("[data-gov-needs]");
    if (needs) needs.hidden = experimental();
    box.querySelectorAll<HTMLElement>('[data-gov-group="hold"] [data-gov-option]').forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.govOption === (prefs.hold ? "hold" : "toggle"))));
  };

  const save = async (change: Partial<GameOverlayPrefs>): Promise<void> => {
    try {
      prefs = await api.setGameOverlayGeneral(change);
    } catch (error) {
      toast("error", error instanceof Error ? error.message : String(error));
    }
    refresh();
  };

  const keys = (event: KeyboardEvent): void => {
    if (!root.isConnected) return window.removeEventListener("keydown", keys, true);
    if (!capturing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === "Escape") {
      capturing = "";
      return refresh();
    }
    const name = bookmarkKeyName(event);
    if (!name) return;
    const field = capturing;
    capturing = "";
    if (!acceptKey("game", field, name)) return refresh();
    void save({ [field]: name });
  };
  window.addEventListener("keydown", keys, true);

  box.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const key = target.closest<HTMLElement>("[data-gov-key]");
    const clear = target.closest<HTMLElement>("[data-gov-key-clear]");
    const option = target.closest<HTMLElement>("[data-gov-option]");
    if (key) {
      capturing = capturing === key.dataset.govKey ? "" : (key.dataset.govKey as KeyField);
      refresh();
    } else if (clear) {
      capturing = "";
      void save({ [clear.dataset.govKeyClear as string]: "" });
    } else if (option) {
      if (option.closest<HTMLElement>("[data-gov-group]")?.dataset.govGroup === "hold") void save({ hold: option.dataset.govOption === "hold" });
    } else if (target.closest("[data-gov-edit]")) {
      void openOverlayEditor(() => experimental());
    }
  });
  box.addEventListener("change", (event) => {
    const field = event.target as HTMLInputElement;
    if (field.name === "govEnabled") void save({ enabled: field.checked });
    if (field.name === "govLookUp") void save({ lookUp: field.checked });
  });
  // The experimental switch above lives in the Save form: follow it so the note stays right.
  root.querySelector<HTMLInputElement>('[name="companion"]')?.addEventListener("change", () => refresh());
  refresh();
}
