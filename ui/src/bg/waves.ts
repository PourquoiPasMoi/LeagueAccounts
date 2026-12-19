// Waves: the app's original background, a field of dots laid out to the horizon and rolling like a slow sea.
// The pointer lifts a soft hill where it points on the ground; a click throws off a ring that travels across the
// field and dies away. Dots shrink and fade with distance, so it reads as depth without 3D.
// Canvas 2D, drawn at about 30 fps.

import type { Effect, Palette } from "./types";

const CAM = 0.62; // camera height above the ground
const NEAR = 0.35;
const FAR = 3.4;
const SPEED = 0.35; // time scale (slow sea)

export function createWaves(canvas: HTMLCanvasElement, palette: Palette): Effect | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  let dot = palette.text.join(",");
  let accent = palette.accent.join(",");
  let W = 0, H = 0, cols = 0, rows = 0, f = 1, hz = 0;
  const ptr = { x: 0, z: 1.4, s: 0, tx: 0, tz: 1.4, ts: 0 };
  const rings: { x: number; z: number; t: number }[] = [];
  let t = 0;

  const height = (x: number, z: number): number => {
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
  };

  const draw = (): void => {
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
        const y = height(x, z);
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
  };

  /** Where on the ground a screen point lands (ignoring the waves). */
  const ground = (sx: number, sy: number) => {
    if (sx < 0 || sy < 0 || sx > W || sy > H || sy <= hz + 4) return null;
    const z = Math.min(FAR, Math.max(NEAR, (CAM * f) / (sy - hz)));
    return { x: ((sx - W / 2) * z) / f, z };
  };

  return {
    fps: 30,
    resize(w, h) {
      const dpr = Math.min(devicePixelRatio, 2);
      W = w; H = h;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      f = Math.max(w, h * 1.2) * 0.55; // focal length
      hz = h * 0.3; // horizon
      cols = Math.round(Math.min(150, Math.max(56, w / 9)));
      rows = Math.round(Math.min(90, Math.max(48, h / 9.5)));
      draw();
    },
    frame(clock) {
      t = clock * SPEED;
      ptr.x += (ptr.tx - ptr.x) * 0.08;
      ptr.z += (ptr.tz - ptr.z) * 0.08;
      ptr.s += (ptr.ts - ptr.s) * 0.05;
      while (rings.length && t - rings[0].t > 5 * SPEED + 3) rings.shift();
      draw();
    },
    still() {
      t = 3;
      rings.length = 0;
      ptr.s = 0;
      draw();
    },
    pointer(x, y, inside) {
      const g = inside ? ground(x, y) : null;
      if (g) {
        ptr.tx = g.x; ptr.tz = g.z;
        if (ptr.s < 0.05) { ptr.x = g.x; ptr.z = g.z; }
      }
      ptr.ts = g ? 1 : 0;
    },
    press(x, y) {
      const g = ground(x, y);
      if (g) rings.push({ x: g.x, z: g.z, t });
    },
    recolor(p) {
      dot = p.text.join(",");
      accent = p.accent.join(",");
      draw();
    },
    dispose() { /* a 2D canvas holds nothing to free */ },
  };
}
