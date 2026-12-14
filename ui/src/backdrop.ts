// The app's background: "wave mesh", a field of dots laid out to the horizon
// and rolling like a slow sea. The pointer lifts a soft hill where it points on
// the ground; a click throws off a ring that travels across the field and dies
// away. Dots shrink and fade with distance, so it reads as depth without 3D.
//
// Ported from a React canvas component to plain TypeScript (the app is not
// React). Slowed down and dimmed well below the original so the app on top
// stays the focus. Canvas 2D, capped near 30 fps, asleep when the window is
// hidden, one still frame with reduced motion. Overlays get their own copy and
// only the top one animates.

const CAM = 0.62; // camera height above the ground
const NEAR = 0.35;
const FAR = 3.4;
const SPEED = 0.35; // time scale against the original (slower sea)
const OPACITY = 0.18; // whole layer: behind the see-through cards (was 0.1)
const FRAME_MS = 33;

type Instance = {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  W: number; H: number; cols: number; rows: number; f: number; hz: number;
};

const stack: Instance[] = [];
const ptr = { x: 0, z: 1.4, s: 0, tx: 0, tz: 1.4, ts: 0 };
const rings: { x: number; z: number; t: number }[] = [];
const reduce = matchMedia("(prefers-reduced-motion: reduce)");
const t0 = performance.now();
let dot = "201,214,234";
let accent = "240,179,122";
let raf = 0;
let last = 0;

const now = () => ((performance.now() - t0) / 1000) * SPEED;

function rgb(value: string): string | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (hex) { const n = parseInt(hex[1], 16); return `${n >> 16 & 255},${n >> 8 & 255},${n & 255}`; }
  const fn = /rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(value);
  return fn ? `${fn[1]},${fn[2]},${fn[3]}` : null;
}

function readColors(): void {
  const style = getComputedStyle(document.documentElement);
  dot = rgb(style.getPropertyValue("--text")) ?? rgb(getComputedStyle(document.body).color) ?? dot;
  accent = rgb(style.getPropertyValue("--accent")) ?? accent;
}

function layout(it: Instance): void {
  const w = it.host.clientWidth, h = it.host.clientHeight;
  if (w === it.W && h === it.H) return;
  const dpr = Math.min(devicePixelRatio, 2);
  it.W = w; it.H = h;
  it.canvas.width = Math.round(w * dpr);
  it.canvas.height = Math.round(h * dpr);
  it.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  it.f = Math.max(w, h * 1.2) * 0.55; // focal length
  it.hz = h * 0.3; // horizon
  it.cols = Math.round(Math.min(150, Math.max(56, w / 9)));
  it.rows = Math.round(Math.min(90, Math.max(48, h / 9.5)));
}

function height(x: number, z: number, t: number): number {
  let y = 0.085 * Math.sin(x * 2.2 + t * 0.7)
    + 0.07 * Math.sin(z * 2.9 - t * 0.9 + x * 0.8)
    + 0.03 * Math.sin((x + z) * 6.1 + t * 1.6);
  if (ptr.s > 0.01) {
    const d2 = (x - ptr.x) ** 2 + (z - ptr.z) ** 2;
    y += 0.24 * ptr.s * Math.exp(-d2 / 0.07);
  }
  for (const r of rings) {
    const age = t - r.t, d = Math.hypot(x - r.x, z - r.z), front = age * 1.15;
    y += 0.2 * Math.exp(-((d - front) ** 2) / 0.014) * Math.exp(-age * 0.75);
  }
  return y;
}

function draw(it: Instance, t: number): void {
  layout(it);
  const { ctx, W, H, cols, rows, f, hz } = it;
  if (!W || !H) return;
  ctx.clearRect(0, 0, W, H);
  const hw = (W / 2 / f) * FAR * 1.05; // ground half-width at the far edge
  const hot: number[] = [];
  for (let j = 0; j < rows; j++) {
    const z = FAR * Math.pow(NEAR / FAR, j / (rows - 1));
    const fog = Math.pow(1 - (z - NEAR) / (FAR - NEAR), 1.25);
    const size = Math.max(0.8, Math.min(3.2, 2.3 / z));
    ctx.fillStyle = `rgba(${dot},${(0.12 + fog * 0.85).toFixed(3)})`;
    for (let i = 0; i < cols; i++) {
      const x = -hw + (i / (cols - 1)) * hw * 2;
      const y = height(x, z, t);
      const sx = W / 2 + (x / z) * f;
      if (sx < -4 || sx > W + 4) continue;
      const sy = hz + ((CAM - y) / z) * f;
      if (y > 0.16) { hot.push(sx, sy, size, fog); continue; } // pointer hill and rings
      ctx.fillRect(sx - size / 2, sy - size / 2, size, size);
    }
  }
  for (let k = 0; k < hot.length; k += 4) {
    ctx.fillStyle = `rgba(${accent},${(0.2 + hot[k + 3] * 0.8).toFixed(3)})`;
    const s = hot[k + 2] * 1.15;
    ctx.fillRect(hot[k] - s / 2, hot[k + 1] - s / 2, s, s);
  }
}

function loop(ms: number): void {
  if (document.hidden || !stack.length || reduce.matches) { raf = 0; return; }
  raf = requestAnimationFrame(loop);
  if (ms - last < FRAME_MS) return;
  last = ms;
  ptr.x += (ptr.tx - ptr.x) * 0.08;
  ptr.z += (ptr.tz - ptr.z) * 0.08;
  ptr.s += (ptr.ts - ptr.s) * 0.05;
  const t = now();
  while (rings.length && t - rings[0].t > 5 * SPEED + 3) rings.shift();
  draw(stack[stack.length - 1], t);
}

function kick(): void {
  if (!raf && !document.hidden && stack.length && !reduce.matches) raf = requestAnimationFrame(loop);
}

function still(): void { stack.forEach((it) => draw(it, reduce.matches ? 3 : now())); }

export function mountBackdrop(host: HTMLElement): () => void {
  const canvas = document.createElement("canvas");
  canvas.className = "icon-backdrop wave-backdrop";
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.opacity = String(OPACITY);
  host.prepend(canvas);
  const ctx = canvas.getContext("2d");
  if (!ctx) { canvas.remove(); return () => {}; }
  const it: Instance = { host, canvas, ctx, W: 0, H: 0, cols: 0, rows: 0, f: 1, hz: 0 };
  stack.push(it);
  draw(it, reduce.matches ? 3 : now());
  kick();
  return () => {
    const index = stack.indexOf(it);
    if (index >= 0) stack.splice(index, 1);
    canvas.remove();
    kick();
  };
}

let wired = false;

export function initBackdrop(): void {
  if (wired) return;
  wired = true;
  readColors();
  const main = document.querySelector<HTMLElement>(".backdrop");
  if (main) mountBackdrop(main);

  /** Where on the ground a screen point lands (ignoring the waves). */
  const ground = (event: PointerEvent) => {
    const it = stack[stack.length - 1];
    if (!it) return null;
    const r = it.host.getBoundingClientRect();
    const sx = event.clientX - r.left, sy = event.clientY - r.top;
    if (sx < 0 || sy < 0 || sx > r.width || sy > r.height || sy <= it.hz + 4) return null;
    const z = Math.min(FAR, Math.max(NEAR, (CAM * it.f) / (sy - it.hz)));
    return { x: ((sx - it.W / 2) * z) / it.f, z };
  };
  addEventListener("pointermove", (event) => {
    const g = ground(event);
    if (g) {
      ptr.tx = g.x; ptr.tz = g.z;
      if (ptr.s < 0.05) { ptr.x = g.x; ptr.z = g.z; }
    }
    ptr.ts = g ? 1 : 0;
  }, { passive: true });
  addEventListener("pointerdown", (event) => {
    const g = ground(event);
    if (g && !reduce.matches) { rings.push({ x: g.x, z: g.z, t: now() }); kick(); }
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => { ptr.ts = 0; });
  addEventListener("resize", () => { still(); kick(); });
  document.addEventListener("visibilitychange", kick);
  reduce.addEventListener("change", () => { still(); kick(); });
  new MutationObserver(() => { readColors(); still(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode", "data-theme", "style"] });

  // Overlays that cover the app get their own copy (they hide the main one).
  const mounted = new Map<HTMLElement, () => void>();
  new MutationObserver(() => {
    document.querySelectorAll<HTMLElement>("body > .profile-overlay:not(.finder-overlay)").forEach((overlay) => {
      if (!mounted.has(overlay)) mounted.set(overlay, mountBackdrop(overlay));
    });
    for (const [overlay, unmount] of mounted) {
      if (!overlay.isConnected || overlay.classList.contains("profile-out")) { unmount(); mounted.delete(overlay); }
    }
  }).observe(document.body, { childList: true, attributes: true, attributeFilter: ["class"], subtree: false });
}
