// The app's background. One canvas, one animation loop, one chosen effect at a time (Settings › Theme):
// Waves (the original dot sea), ASCII field, Metal, Glyph, or none. The effects live in ./bg; this file owns
// what they share:
//   - the canvas, mounted on `.backdrop`; a full-page overlay (profile) takes the same canvas over while it is
//     open and gives it back after, so only one graphics context and one loop ever exist
//   - a frame cap per effect, a stopped loop while the window is hidden (tray, minimised, another tab), and one
//     calm still frame with reduced motion
//   - the pointer (the canvas ignores it; the window listens), the layer opacity, the colours from the tokens
// Switching effect drops the old canvas and its graphics context at once.

import { BACKGROUNDS, type BackgroundId, DEFAULT_OPACITY, OPACITY_MAX, OPACITY_MIN, opacityOf, readBackground, writeBackground, type BackgroundPrefs } from "./bg/prefs";
import type { Effect, EffectFactory, Palette, Rgb } from "./bg/types";

export { BACKGROUNDS, DEFAULT_OPACITY, OPACITY_MAX, OPACITY_MIN };
export type { BackgroundId };

const FACTORIES: Record<Exclude<BackgroundId, "none">, () => Promise<EffectFactory>> = {
  waves: () => import("./bg/waves").then((m) => m.createWaves),
  icons: () => import("./bg/icons").then((m) => m.createIcons),
  ascii: () => import("./bg/ascii").then((m) => m.createAscii),
  metal: () => import("./bg/metal").then((m) => m.createMetal),
  glyph: () => import("./bg/glyph").then((m) => m.createGlyph),
};

const reduce = matchMedia("(prefers-reduced-motion: reduce)");
let prefs: BackgroundPrefs = readBackground();
let main: HTMLElement | null = null;
const overlays: HTMLElement[] = [];
let host: HTMLElement | null = null;
let canvas: HTMLCanvasElement | null = null;
let effect: Effect | null = null;
let palette: Palette = { text: [201, 214, 234], accent: [10, 132, 255], bg: [11, 12, 15] };
let raf = 0;
let last = 0;
let clock = 0;
let sized = "";
let ticket = 0;
let wired = false;
const hostWatch = new ResizeObserver(() => syncSize());

function triple(value: string): Rgb | null {
  const text = value.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(text);
  if (hex) { const n = parseInt(hex[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  const parts = /(\d+(?:\.\d+)?)[ ,]+(\d+(?:\.\d+)?)[ ,]+(\d+(?:\.\d+)?)/.exec(text);
  return parts ? [Number(parts[1]), Number(parts[2]), Number(parts[3])] : null;
}

function readPalette(): Palette {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: Rgb): Rgb => triple(style.getPropertyValue(name)) ?? fallback;
  return {
    text: read("--text", palette.text),
    accent: triple(style.getPropertyValue("--accent")) ?? read("--accent-rgb", palette.accent),
    bg: triple(style.getPropertyValue("--bg")) ?? read("--bg-rgb", palette.bg),
  };
}

const gap = () => (effect ? 1000 / effect.fps : 33);

function loop(ms: number): void {
  raf = 0;
  if (!effect || document.hidden || reduce.matches) return;
  raf = requestAnimationFrame(loop);
  if (ms - last < gap() - 3) return;
  const dt = Math.min(0.1, (ms - last) / 1000);
  last = ms;
  clock += dt;
  effect.frame(clock, dt);
}

function kick(): void {
  if (raf || !effect || document.hidden || reduce.matches) return;
  last = performance.now();
  raf = requestAnimationFrame(loop);
}

function stop(): void {
  cancelAnimationFrame(raf);
  raf = 0;
}

/** Tell the effect the size of the host it now fills; a reduced-motion frame is redrawn after a resize. */
function syncSize(force = false): void {
  if (!effect || !host) return;
  const w = host.clientWidth, h = host.clientHeight;
  if (!w || !h) return;
  const key = `${w}x${h}`;
  if (key === sized && !force) return;
  sized = key;
  effect.resize(w, h);
  if (reduce.matches) effect.still();
}

function teardown(): void {
  stop();
  effect?.dispose();
  effect = null;
  canvas?.remove();
  canvas = null;
  sized = "";
  delete document.documentElement.dataset.bgfx;
  delete document.documentElement.dataset.bg;
}

function applyOpacity(): void {
  if (canvas) canvas.style.opacity = String(opacityOf(prefs) / 100);
}

function place(next: HTMLElement | null): void {
  if (!next || next === host) return;
  host = next;
  hostWatch.disconnect();
  hostWatch.observe(next);
  if (canvas) next.prepend(canvas);
  sized = "";
  syncSize();
}

/** The host the canvas lives in: the newest full-page overlay, else the main backdrop. */
function refreshHosts(): void {
  const open = [...document.querySelectorAll<HTMLElement>("body > .profile-overlay:not(.finder-overlay)")].filter((overlay) => !overlay.classList.contains("profile-out"));
  overlays.length = 0;
  overlays.push(...open);
  place(overlays[overlays.length - 1] ?? main);
}

async function apply(): Promise<void> {
  const mine = ++ticket;
  teardown();
  if (!main || prefs.id === "none") return;
  const chain: Exclude<BackgroundId, "none">[] = prefs.id === "waves" ? ["waves"] : [prefs.id, "waves"];
  for (const id of chain) {
    let factory: EffectFactory;
    try {
      factory = await FACTORIES[id]();
    } catch {
      continue;
    }
    if (mine !== ticket) return;
    const next = document.createElement("canvas");
    next.className = "icon-backdrop";
    next.dataset.background = id;
    next.setAttribute("aria-hidden", "true");
    next.style.opacity = "0";
    const made = factory(next, palette);
    if (!made) continue;
    // A lost graphics context (driver reset, sleep) is not restored by the browser unless told; build it again.
    next.addEventListener("webglcontextlost", (event) => event.preventDefault());
    next.addEventListener("webglcontextrestored", () => void apply());
    canvas = next;
    effect = made;
    // The strong effects need solid card surfaces (themepage.css); the faint dot sea does not.
    if (id !== "waves") document.documentElement.dataset.bgfx = id;
    document.documentElement.dataset.bg = id;
    clock = 0;
    host = null;
    refreshHosts();
    syncSize(true);
    if (reduce.matches) effect.still();
    else kick();
    // Fade in on the next frame so the switch is not a hard cut.
    requestAnimationFrame(() => applyOpacity());
    return;
  }
}

/** Pointer position in CSS pixels from the canvas corner, or null without a canvas. */
function local(event: PointerEvent): { x: number; y: number; inside: boolean } | null {
  if (!canvas) return null;
  const r = canvas.getBoundingClientRect();
  const x = event.clientX - r.left, y = event.clientY - r.top;
  return { x, y, inside: x >= 0 && y >= 0 && x <= r.width && y <= r.height };
}

export const backgroundPrefs = (): BackgroundPrefs => prefs;

export function setBackground(id: BackgroundId): void {
  if (!BACKGROUNDS.includes(id) || id === prefs.id) return;
  prefs = { ...prefs, id };
  writeBackground(prefs);
  void apply();
}

/** Layer opacity of the chosen background, in percent; kept per background. */
export function setBackgroundOpacity(percent: number): void {
  const value = Math.min(OPACITY_MAX, Math.max(OPACITY_MIN, Math.round(percent)));
  prefs = { ...prefs, opacity: { ...prefs.opacity, [prefs.id]: value } };
  writeBackground(prefs);
  applyOpacity();
}

export function resetBackgroundOpacity(): void {
  const opacity = { ...prefs.opacity };
  delete opacity[prefs.id];
  prefs = { ...prefs, opacity };
  writeBackground(prefs);
  applyOpacity();
}

export function initBackdrop(): void {
  if (wired) return;
  wired = true;
  main = document.querySelector<HTMLElement>(".backdrop");
  palette = readPalette();
  void apply();

  addEventListener("pointermove", (event) => {
    if (event.pointerType !== "mouse") return;
    const p = local(event);
    if (p) effect?.pointer(p.x, p.y, p.inside);
  }, { passive: true });
  addEventListener("pointerdown", (event) => {
    const p = local(event);
    if (p?.inside && !reduce.matches) effect?.press(p.x, p.y);
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => effect?.pointer(0, 0, false));
  document.addEventListener("visibilitychange", kick);
  reduce.addEventListener("change", () => {
    if (reduce.matches) { stop(); effect?.still(); } else kick();
  });
  new MutationObserver(() => {
    palette = readPalette();
    effect?.recolor(palette);
    if (reduce.matches) effect?.still();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode", "data-theme", "data-design", "data-tone", "style"] });

  // Overlays that cover the app take the canvas over while they are open.
  new MutationObserver(refreshHosts).observe(document.body, { childList: true, attributes: true, attributeFilter: ["class"], subtree: false });
}
