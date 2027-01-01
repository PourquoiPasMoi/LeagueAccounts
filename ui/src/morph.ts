// Windows that grow out of what was clicked and shrink back into it when they close.
// The last pressed button, dock tile, card or row is remembered; a window that opens just after
// starts at that spot (moved + scaled down) and springs to its place. Closing plays the reverse.

type Box = { left: number; top: number; width: number; height: number };

const ORIGIN_FRESH_MS = 900;
const SOURCES = "button, a, [role='button'], [role='tab'], .card, .side-tile, .rec-row, [data-tooltip]";
const PANELS = ":scope > .modal, :scope > .profile-page";

let lastOrigin: { box: Box; at: number; element: Element | null } | null = null;
const origins = new WeakMap<HTMLElement, { box: Box; element: Element | null }>();
/** Length of the closing animation (keep in step with `.morph-out` in anim.css). */
export const MORPH_OUT_MS = 480;

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/** In the light design a page fills the space under the navigation: it changes in place, nothing flies. */
const PAGES = ".rec-modal, .music-modal, .pn-modal, .gs-modal, .gov-modal, .col-modal, .settings-modal, .overview-modal, .profile-page";
const inPlace = (panel: HTMLElement) => document.documentElement.dataset.design === "clean" && panel.matches(PAGES);

const boxOf = (element: Element): Box => {
  const r = element.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
};

/** Writes where `target` sits relative to `panel` as CSS variables. */
function aim(panel: HTMLElement, own: Box, target: Box) {
  const cx = target.left + target.width / 2;
  const cy = target.top + target.height / 2;
  const set = (name: string, value: number) => panel.style.setProperty(name, `${value.toFixed(1)}px`);
  set("--morph-x", cx - (own.left + own.width / 2));
  set("--morph-y", cy - (own.top + own.height / 2));
}

/** Starts the panel at `origin` and lets it spring to its own place. */
function grow(panel: HTMLElement, origin: Box, element: Element | null) {
  panel.classList.remove("morph-in", "morph-out");
  panel.style.animation = "none";
  const own = boxOf(panel);
  panel.style.animation = "";
  if (!own.width || !own.height) return;
  const scale = Math.min(0.6, Math.max(0.08, Math.max(origin.width / own.width, origin.height / own.height)));
  aim(panel, own, origin);
  panel.style.setProperty("--morph-s", scale.toFixed(3));
  origins.set(panel, { box: origin, element });
  void panel.offsetWidth;
  panel.classList.add("morph-in");
}

/** Opens `panel` from the element pressed just before, if any. */
export function morphIn(panel: HTMLElement) {
  if (reduced() || !lastOrigin || performance.now() - lastOrigin.at > ORIGIN_FRESH_MS) return;
  grow(panel, lastOrigin.box, lastOrigin.element);
  lastOrigin = null;
}

/** Plays the closing half: back into where the panel came from (or a small drop when unknown). */
export function morphOut(panel: HTMLElement) {
  if (reduced()) return;
  const origin = origins.get(panel);
  panel.classList.remove("morph-in", "morph-out", "morph-drop");
  void panel.offsetWidth;
  if (inPlace(panel)) {
    panel.classList.add("morph-out");
    return;
  }
  if (!origin) {
    panel.classList.add("morph-out", "morph-drop");
    return;
  }
  // Aim again at the element if it is still on screen (the dock may have moved or magnified).
  const target = origin.element?.isConnected ? boxOf(origin.element) : origin.box;
  const own = boxOf(panel);
  if (target.width && own.width) aim(panel, own, target);
  panel.classList.add("morph-out");
  setTimeout(() => land(target, origin.element), MORPH_OUT_MS - 60);
}

/** The element the window flew into catches it: a small pop and a ring of light. */
function land(box: Box, element: Element | null) {
  const ring = document.createElement("div");
  ring.className = "morph-land";
  ring.setAttribute("aria-hidden", "true");
  const size = Math.max(box.width, box.height);
  ring.style.cssText = `left:${box.left + box.width / 2 - size / 2}px;top:${box.top + box.height / 2 - size / 2}px;width:${size}px;height:${size}px`;
  document.body.append(ring);
  ring.addEventListener("animationend", () => ring.remove(), { once: true });
  setTimeout(() => ring.remove(), 900);
  if (element instanceof HTMLElement && element.isConnected) {
    element.classList.remove("morph-catch");
    void element.offsetWidth;
    element.classList.add("morph-catch");
    element.addEventListener("animationend", () => element.classList.remove("morph-catch"), { once: true });
  }
}

/** For an overlay that `leave()` is about to remove: shrinks its panel back. */
export function morphLeaving(overlay: HTMLElement): HTMLElement | null {
  const panel = overlay.querySelector<HTMLElement>(PANELS);
  if (!panel || reduced()) return null;
  overlay.classList.add("is-morphing");
  morphOut(panel);
  return panel;
}

/** Hides an element that stays in the page (`hidden`) after its closing animation. */
export function morphHide(panel: HTMLElement, after?: () => void) {
  if (reduced() || panel.hidden) {
    panel.hidden = true;
    after?.();
    return;
  }
  morphOut(panel);
  const token = String(Math.random());
  panel.dataset.morphToken = token;
  const finish = () => {
    if (panel.dataset.morphToken !== token) return;
    delete panel.dataset.morphToken;
    panel.classList.remove("morph-out", "morph-drop");
    panel.hidden = true;
    after?.();
  };
  panel.addEventListener("animationend", (event) => { if (event.target === panel) finish(); }, { once: true });
  setTimeout(finish, MORPH_OUT_MS + 80);
}

let installed = false;

/** Remembers pressed elements and opens new windows from them. Call once at start. */
export function installMorph() {
  if (installed) return;
  installed = true;
  document.addEventListener("pointerdown", (event) => {
    const source = (event.target as Element | null)?.closest?.(SOURCES);
    const box = source ? boxOf(source) : { left: event.clientX - 12, top: event.clientY - 12, width: 24, height: 24 };
    lastOrigin = { box, at: performance.now(), element: source ?? null };
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const source = document.activeElement?.closest?.(SOURCES);
    if (source) lastOrigin = { box: boxOf(source), at: performance.now(), element: source };
  }, true);

  const added = (nodes: NodeList) => {
    for (const node of nodes) {
      if (!(node instanceof HTMLElement)) continue;
      const panel = node.querySelector<HTMLElement>(PANELS);
      if (panel && (node.classList.contains("overlay") || node.classList.contains("profile-overlay"))) morphIn(panel);
    }
  };
  const watch = new MutationObserver((records) => {
    for (const record of records) added(record.addedNodes);
  });
  const root = document.getElementById("modal-root");
  if (root) watch.observe(root, { childList: true });
  watch.observe(document.body, { childList: true });
}
