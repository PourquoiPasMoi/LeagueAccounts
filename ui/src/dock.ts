// Floating dock: the main menu sits in a bar at the bottom of the window.
// Icons grow as the mouse gets close (like the macOS dock) and spring back.
// The buttons are the same .side-tile buttons main.ts already wires.

const BASE = 40;      // tile size at rest (px)
const PEAK = 64;      // tile size right under the mouse
const REACH = 140;    // distance where growth fades out
const STIFF = 0.22;   // spring pull per frame
const DAMP = 0.62;    // velocity kept per frame

type Tile = { el: HTMLElement; size: number; vel: number; target: number };

export function initDock(): void {
  const dock = document.querySelector<HTMLElement>(".dock");
  if (!dock || dock.dataset.wired) return;
  dock.dataset.wired = "1";
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let tiles: Tile[] = [];
  let mouseX = Infinity;
  let frame = 0;

  const collect = () => {
    const old = new Map(tiles.map((t) => [t.el, t]));
    tiles = [...dock.querySelectorAll<HTMLElement>(".side-tile:not([hidden])")]
      .map((el) => old.get(el) ?? { el, size: BASE, vel: 0, target: BASE });
  };

  const step = () => {
    frame = 0;
    let moving = false;
    for (const t of tiles) {
      if (mouseX === Infinity || still) t.target = BASE;
      else {
        const r = t.el.getBoundingClientRect();
        const d = Math.abs(mouseX - (r.left + r.width / 2));
        const k = Math.max(0, 1 - d / REACH);
        t.target = BASE + (PEAK - BASE) * (1 - Math.cos(k * Math.PI)) / 2;
      }
      if (still) { t.size = t.target; t.vel = 0; }
      else {
        t.vel = (t.vel + (t.target - t.size) * STIFF) * DAMP;
        t.size += t.vel;
      }
      if (Math.abs(t.target - t.size) > 0.1 || Math.abs(t.vel) > 0.1) moving = true;
      t.el.style.setProperty("--dock-size", `${t.size.toFixed(2)}px`);
    }
    if (moving) frame = requestAnimationFrame(step);
  };
  const kick = () => { if (!frame) frame = requestAnimationFrame(step); };

  dock.addEventListener("pointermove", (e) => { mouseX = e.clientX; kick(); });
  dock.addEventListener("pointerleave", () => { mouseX = Infinity; kick(); });
  new MutationObserver(() => { collect(); kick(); })
    .observe(dock, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
  collect();
  kick();
}
