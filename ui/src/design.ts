// The app's design: "dark" (Classic, the original look) or "clean" (top navigation, calm surfaces). Clean comes in
// two colours, "white" and "black". Both choices are kept in localStorage like the background; `public/design.js`
// marks the page before the first paint, this module switches it live.

export const DESIGNS = ["dark", "clean"] as const;
export type Design = (typeof DESIGNS)[number];
export const TONES = ["white", "black"] as const;
export type Tone = (typeof TONES)[number];

const KEY = "appDesign";
const TONE_KEY = "appTone";
const listeners = new Set<(design: Design) => void>();

export function design(): Design {
  return document.documentElement.dataset.design === "clean" ? "clean" : "dark";
}

/** The Clean design's colour (kept while Classic is shown). */
export function tone(): Tone {
  return document.documentElement.dataset.tone === "black" ? "black" : "white";
}

/** True where the page is drawn dark on light: Clean in white. */
export function isLight(): boolean {
  return design() === "clean" && tone() === "white";
}

function keep(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* no storage: the choice lasts until the window closes */
  }
}

function apply(change: (root: HTMLElement) => void): void {
  const root = document.documentElement;
  // One frame without transitions, so the two looks do not cross-fade piece by piece.
  root.classList.add("design-switching");
  change(root);
  listeners.forEach((listener) => listener(design()));
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("design-switching")));
}

export function setDesign(next: Design): void {
  if (next === design()) return;
  keep(KEY, next);
  apply((root) => (root.dataset.design = next));
}

export function setTone(next: Tone): void {
  if (next === tone()) return;
  keep(TONE_KEY, next);
  apply((root) => (root.dataset.tone = next));
}

/** Call `listener` after every switch of the design or its colour. */
export function onDesign(listener: (design: Design) => void): void {
  listeners.add(listener);
}
