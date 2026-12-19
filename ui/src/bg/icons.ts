// Rift: a scattered pattern of small one-colour League icons (drakes, Baron, Herald, grubs, tower, the five
// roles, the rune paths, summoner spells) that wakes up around the pointer. Icons near it grow, straighten and
// lean away; with no pointer around, the lit spot drifts slowly on its own.
//
// The icons are one strip of 64 px cells in /backgrounds/lol-icons.png (white shapes with alpha), tinted here
// with the text colour. The whole pattern is drawn once into an offscreen canvas (again only on resize or a
// colour change); a frame copies it and redraws only the few dozen icons within the pointer's reach.

import type { Effect, Palette } from "./types";

const SHEET = "/backgrounds/lol-icons.png";
const CELL = 64; // strip cell, px
const GAP = 58; // pattern spacing, px (rows are offset by half a step)
const ICON = 20; // icon size at rest, px
const REACH = 230; // radius of the pointer's influence, px
const REST = 0.2; // resting alpha (the layer opacity from Settings multiplies it)

type Spot = { x: number; y: number; icon: number; rot: number };

/** Small deterministic random, so the pattern is the same on every start. */
function hash(a: number, b: number): number {
  let x = Math.imul(a * 374761393 + b * 668265263, 1274126177);
  x = Math.imul(x ^ (x >>> 13), 1103515245);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

export function createIcons(canvas: HTMLCanvasElement, palette: Palette): Effect | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const base = document.createElement("canvas");
  const bctx = base.getContext("2d");
  if (!bctx) return null;

  let ink = palette.text;
  let sprites: HTMLCanvasElement | null = null; // the strip, tinted
  let count = 0;
  let w = 0, h = 0, dpr = 1, cols = 0;
  let spots: Spot[] = [];
  let gone = false;
  const target = { x: 0, y: 0, inside: false };
  const pos = { x: -1, y: -1 };
  let strength = 0;

  const sheet = new Image();
  sheet.decoding = "async";
  sheet.onload = () => {
    if (gone) return;
    count = Math.max(1, Math.floor(sheet.naturalWidth / CELL));
    tint();
    layout();
    drawBase();
    draw(0);
  };
  sheet.src = SHEET;

  function tint(): void {
    if (!sheet.naturalWidth) return;
    const out = document.createElement("canvas");
    out.width = sheet.naturalWidth;
    out.height = sheet.naturalHeight;
    const g = out.getContext("2d");
    if (!g) return;
    g.drawImage(sheet, 0, 0);
    g.globalCompositeOperation = "source-in";
    g.fillStyle = `rgb(${ink.join(",")})`;
    g.fillRect(0, 0, out.width, out.height);
    sprites = out;
  }

  function layout(): void {
    spots = [];
    cols = Math.ceil(w / GAP) + 2;
    const rows = Math.ceil(h / GAP) + 2;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        spots.push({
          x: (c - 0.5) * GAP + (r % 2 ? GAP / 2 : 0) + (hash(c, r) - 0.5) * 12,
          y: (r - 0.5) * GAP + (hash(r + 91, c) - 0.5) * 12,
          icon: Math.floor(hash(c * 7 + 3, r * 13 + 5) * count),
          rot: (hash(c + 17, r + 29) - 0.5) * 0.9,
        });
      }
    }
  }

  function stamp(g: CanvasRenderingContext2D, icon: number, x: number, y: number, size: number, rot: number): void {
    if (!sprites) return;
    g.setTransform(dpr, 0, 0, dpr, x * dpr, y * dpr);
    g.rotate(rot);
    g.drawImage(sprites, icon * CELL, 0, CELL, CELL, -size / 2, -size / 2, size, size);
  }

  function drawBase(): void {
    if (!bctx || !w || !h) return;
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, base.width, base.height);
    bctx.globalAlpha = REST;
    for (const spot of spots) stamp(bctx, spot.icon, spot.x, spot.y, ICON, spot.rot);
    bctx.globalAlpha = 1;
  }

  function draw(clock: number, calm = false): void {
    if (!ctx || !w || !h) return;
    ctx.globalAlpha = 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(base, 0, 0);
    if (calm || !sprites) return;

    // The lit spot follows the pointer with a little lag; without one it drifts on a slow path.
    const idle = !target.inside;
    const gx = idle ? w * (0.55 + 0.3 * Math.sin(clock / 9)) : target.x;
    const gy = idle ? h * (0.45 + 0.28 * Math.sin(clock / 12 + 1.3)) : target.y;
    if (pos.x < 0) { pos.x = gx; pos.y = gy; }
    const k = idle ? 0.02 : 0.14;
    pos.x += (gx - pos.x) * k;
    pos.y += (gy - pos.y) * k;
    strength += ((idle ? 0.4 : 1) - strength) * 0.05;

    const near: Spot[] = [];
    const reach2 = (REACH + GAP) ** 2;
    const rows = Math.ceil(spots.length / cols);
    const r0 = Math.max(0, Math.floor((pos.y - REACH) / GAP));
    const r1 = Math.min(rows - 1, Math.ceil((pos.y + REACH) / GAP) + 1);
    const c0 = Math.max(0, Math.floor((pos.x - REACH) / GAP));
    const c1 = Math.min(cols - 1, Math.ceil((pos.x + REACH) / GAP) + 1);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const spot = spots[r * cols + c];
        if (spot && (spot.x - pos.x) ** 2 + (spot.y - pos.y) ** 2 < reach2) near.push(spot);
      }
    }

    // Their resting copies go; they are redrawn moved and bigger.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const box = ICON * 1.5;
    for (const spot of near) ctx.clearRect(spot.x - box / 2, spot.y - box / 2, box, box);

    for (const spot of near) {
      const dx = spot.x - pos.x, dy = spot.y - pos.y;
      const d = Math.hypot(dx, dy);
      const f = d >= REACH ? 0 : (1 - d / REACH) ** 2 * strength;
      const push = f * 10;
      ctx.globalAlpha = REST + f * (1 - REST);
      stamp(ctx, spot.icon, spot.x + (d ? (dx / d) * push : 0), spot.y + (d ? (dy / d) * push : 0), ICON * (1 + f * 0.55), spot.rot * (1 - f * 0.8));
    }
    ctx.globalAlpha = 1;
  }

  return {
    fps: 40,
    resize(width, height) {
      dpr = Math.min(devicePixelRatio || 1, 2);
      w = width;
      h = height;
      for (const c of [canvas, base]) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
      }
      if (count) layout();
      drawBase();
      draw(0);
    },
    frame(clock) {
      draw(clock);
    },
    still() {
      draw(0, true);
    },
    pointer(x, y, inside) {
      target.inside = inside;
      if (inside) { target.x = x; target.y = y; }
    },
    press() {
      /* nothing: the pattern only follows the pointer */
    },
    recolor(next) {
      if (next.text.join() === ink.join()) return;
      ink = next.text;
      tint();
      drawBase();
    },
    dispose() {
      gone = true;
      sheet.onload = null;
      sprites = null;
      base.width = base.height = 0;
    },
  };
}
