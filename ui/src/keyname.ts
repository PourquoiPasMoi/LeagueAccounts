// Global shortcut capture shared by every key picker (recorder bookmark, music overlay, game overlay): one key
// table, one "already used" check, one Caps Lock hint. Names are the ones src/recorder/hotkey.rs::parse reads.
import { toast } from "./dom";
import { t } from "./i18n";

const NAMED: Record<string, string> = {
  Insert: "Insert", Delete: "Delete", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
  Pause: "Pause", ScrollLock: "ScrollLock", CapsLock: "CapsLock", Tab: "Tab", NumLock: "NumLock", PrintScreen: "PrintScreen",
};
const NUMPAD: Record<string, string> = {
  NumpadAdd: "NumpadAdd", NumpadSubtract: "NumpadSubtract", NumpadMultiply: "NumpadMultiply", NumpadDivide: "NumpadDivide", NumpadDecimal: "NumpadDecimal",
};

/** A key press as a global shortcut name ("Shift+CapsLock"), or "" when it is only a modifier or a key that cannot be used. */
export function bookmarkKeyName(event: KeyboardEvent): string {
  let key = "";
  if (/^F([1-9]|1\d|2[0-4])$/.test(event.key)) key = event.key;
  else if (/^Numpad\d$/.test(event.code)) key = event.code;
  else if (NUMPAD[event.code]) key = NUMPAD[event.code];
  else if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
  else if (/^Digit\d$/.test(event.code)) key = event.code.slice(5);
  else if (NAMED[event.code]) key = NAMED[event.code];
  else if (NAMED[event.key]) key = NAMED[event.key];
  if (!key) return "";
  return [event.ctrlKey ? "Ctrl" : "", event.altKey ? "Alt" : "", event.shiftKey ? "Shift" : "", key].filter(Boolean).join("+");
}

// Who uses which shortcut right now (what is shown in the open Settings window, saved or not).
const owners = new Map<string, () => Record<string, string>>();

/** Registers a group of shortcuts (field name to shortcut) so the other pickers can refuse a doubled key. */
export function claimKeys(owner: string, get: () => Record<string, string>): void {
  owners.set(owner, get);
}

const same = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();

/** True when another of the app's shortcuts already has this key. */
export function keyTaken(owner: string, field: string, name: string): boolean {
  if (!name) return false;
  for (const [group, get] of owners) {
    for (const [key, value] of Object.entries(get())) {
      if ((group !== owner || key !== field) && value && same(value, name)) return true;
    }
  }
  return false;
}

/** Checks a newly captured shortcut: a short note and false when it is taken. */
export function acceptKey(owner: string, field: string, name: string): boolean {
  if (!keyTaken(owner, field, name)) return true;
  toast("info", t("settings.keyTaken"));
  return false;
}

/** Shows the Caps Lock note (`[data-key-caps]` inside `scope`) while one of the keys uses Caps Lock. */
export function capsHint(scope: ParentNode | null, keys: string[]): void {
  const note = scope?.querySelector<HTMLElement>("[data-key-caps]");
  if (note) note.hidden = !keys.some((key) => /(^|\+)capslock$/i.test(key));
}
