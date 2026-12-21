// The stage the overlay's panels are placed on, shared by the editor page (scaled down to fit) and the positioning
// window (true size). It draws the same panels as the real overlay (gameoverlay-render) on a picture of the game's
// screen, lets them be dragged with snapping and guide lines, nudged with the arrow keys, aligned and mirrored.
// Everything inside is in the game's pixels (the chosen screen's physical pixels); `scale` turns them into the
// host's size. Positions are kept as fractions of that screen, like the real overlay does.
import type { GameAssets, OverlayPanel, OverlayPositions, OverlayStage } from "./api";
import { demoData, teamsOf } from "./gameoverlay-data";
import { alignFor, armImages, panelClass, panelHtml, panelStyle, teamsFor } from "./gameoverlay-render";
import { paintBackground, type BgOptions } from "./overlaybg";
import { align as alignBox, cardRows, clampBox, defaultBox, distances, hudBoxes, mirror as mirrorBox, placeKey, snap, type Align, type Area, type Box, type Guide } from "./overlaysnap";
import { t } from "./i18n";
import trayBase from "./tray-base.css?inline";
import panelCss from "./gameoverlay-panel.css?inline";

export interface PlacerSettings {
  /** The game's screen in physical pixels. */
  area: Area;
  /** Physical pixels per CSS pixel of that screen (the real overlay's windows are this much bigger). */
  factor: number;
  loading: boolean;
  stage: OverlayStage;
  assets: GameAssets | null;
  bg: Omit<BgOptions, "loading" | "area" | "card">;
  /** Snapping and guide lines. */
  guides: boolean;
  readOnly: boolean;
}

export interface PlacerHooks {
  /** Places changed (a drag ended, a key moved a panel): every place the user has set, as fractions. */
  commit: (positions: OverlayPositions) => void;
  select?: (panel: OverlayPanel) => void;
}

const PULL = 6;

/** The panels are drawn inside a shadow root with the same base styles the real overlay window has (and nothing of the
    main window's), so their size and wrapping are exactly the real ones. */
let sheet: CSSStyleSheet | null = null;
function panelSheet(): CSSStyleSheet {
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(`${trayBase}\n${panelCss}\n:host { display: block; font-family: var(--font-text); font-size: 14px; letter-spacing: -.003em; color: var(--text); }`);
  }
  return sheet;
}

/** The panels one stage shows: one for the combined layout, else your team's, the enemies' or both. */
export function panelsOf(stage: OverlayStage, _loading: boolean): OverlayPanel[] {
  if (stage.layout === "combined") return ["all"];
  return stage.teams === "allies" ? ["allies"] : stage.teams === "enemies" ? ["enemies"] : ["allies", "enemies"];
}

export class Placer {
  private settings: PlacerSettings;
  private positions: OverlayPositions;
  private boxes = new Map<OverlayPanel, Box>();
  private selected: OverlayPanel = "all";
  private stageEl: HTMLElement;
  private bgEl: HTMLElement;
  private guidesEl: HTMLElement;
  private readoutEl: HTMLElement;
  private observer: ResizeObserver;
  private sizes = new ResizeObserver(() => this.measure());
  private drag: { panel: OverlayPanel; startX: number; startY: number; box: Box; pointer: number } | null = null;
  private readoutTimer = 0;
  private commitTimer = 0;
  private lastBg = "";
  private lastGuides: Guide[] = [];
  private onKey = (event: KeyboardEvent): void => this.keys(event);

  constructor(private host: HTMLElement, settings: PlacerSettings, positions: OverlayPositions, private hooks: PlacerHooks) {
    this.settings = settings;
    this.positions = { ...positions };
    host.classList.add("gp-view");
    host.innerHTML = `<div class="gp-bg"></div><div class="gp-stage"></div><div class="gp-guides"></div><div class="gp-readout" hidden></div>`;
    this.bgEl = host.querySelector<HTMLElement>(".gp-bg")!;
    this.stageEl = host.querySelector<HTMLElement>(".gp-stage")!;
    this.guidesEl = host.querySelector<HTMLElement>(".gp-guides")!;
    this.readoutEl = host.querySelector<HTMLElement>(".gp-readout")!;
    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(host);
    document.addEventListener("keydown", this.onKey, true);
    host.addEventListener("pointerdown", (event) => this.down(event));
    host.addEventListener("pointermove", (event) => this.move(event));
    host.addEventListener("pointerup", (event) => this.up(event));
    host.addEventListener("pointercancel", (event) => this.up(event));
    this.render();
  }

  destroy(): void {
    this.observer.disconnect();
    this.sizes.disconnect();
    document.removeEventListener("keydown", this.onKey, true);
    window.clearTimeout(this.readoutTimer);
    window.clearTimeout(this.commitTimer);
    this.host.innerHTML = "";
    this.host.classList.remove("gp-view", "is-readonly");
  }

  /** Display scale: host pixels per game pixel. */
  private get scale(): number {
    return (this.host.clientWidth || 1) / this.settings.area.w;
  }

  update(patch: Partial<PlacerSettings>): void {
    this.settings = { ...this.settings, ...patch };
    this.render();
  }

  /** Places set elsewhere (the positioning window, another save): shown at once. */
  setPositions(positions: OverlayPositions): void {
    this.positions = { ...positions };
    this.layout();
  }

  places(): OverlayPositions {
    return { ...this.positions };
  }

  get panel(): OverlayPanel {
    return this.selected;
  }

  get panels(): OverlayPanel[] {
    return panelsOf(this.settings.stage, this.settings.loading);
  }

  select(panel: OverlayPanel): void {
    if (!this.panels.includes(panel) || panel === this.selected) return;
    this.selected = panel;
    this.mark();
    this.hooks.select?.(panel);
  }

  private fit(): void {
    this.stageEl.style.width = `${this.settings.area.w}px`;
    this.stageEl.style.height = `${this.settings.area.h}px`;
    this.stageEl.style.transform = `scale(${this.scale})`;
    this.host.style.setProperty("--gp-k", String(this.scale));
    this.drawGuides(this.lastGuides);
  }

  /** Draws the picture and the panels again (a setting changed). */
  render(): void {
    const { area, loading, stage } = this.settings;
    this.host.classList.toggle("is-readonly", this.settings.readOnly);
    this.host.style.setProperty("--gp-area", `${area.w} / ${area.h}`);
    const bgKey = JSON.stringify([this.settings.bg, loading, area, loading ? stage.card : null]);
    if (bgKey !== this.lastBg) {
      this.lastBg = bgKey;
      paintBackground(this.bgEl, { ...this.settings.bg, loading, area, card: stage.card });
    }
    this.fit();
    const panels = this.panels;
    if (!panels.includes(this.selected)) this.selected = panels[0];
    const source = demoData(loading);
    const teams = teamsOf(source, loading ? stage.card.order : "lobby");
    const align = alignFor(stage, area, this.settings.factor);
    this.stageEl.innerHTML = panels.map((name) => `<div class="gp-panel" data-panel="${name}"><div class="gp-scale"></div></div>`).join("");
    this.stageEl.querySelectorAll<HTMLElement>(".gp-panel").forEach((element) => {
      const name = element.dataset.panel as OverlayPanel;
      const shown = teamsFor(teams, stage, name);
      const root = element.querySelector<HTMLElement>(".gp-scale")!.attachShadow({ mode: "open" });
      root.adoptedStyleSheets = [panelSheet()];
      root.innerHTML = `<div class="${panelClass(stage, loading)}" style="${panelStyle(stage, loading, align)}">${panelHtml({
        teams: shown, clock: source.stats?.gameTime ?? null, stage, loading, sample: false, assets: this.settings.assets, unlocked: false,
      })}</div>`;
      armImages(root);
    });
    this.sizes.disconnect();
    this.stageEl.querySelectorAll<HTMLElement>(".gp-scale").forEach((element) => this.sizes.observe(this.govOf(element)));
    this.measure();
    void document.fonts?.ready.then(() => this.measure());
  }

  /** The panel's own box inside its shadow root (`element` is a `.gp-panel` or its `.gp-scale`). */
  private govOf(element: HTMLElement): HTMLElement {
    const scaler = element.classList.contains("gp-scale") ? element : element.querySelector<HTMLElement>(".gp-scale")!;
    return scaler.shadowRoot!.querySelector<HTMLElement>(".gov")!;
  }

  /** The panels' real sizes (their text, icons and fonts decide them), again whenever one changes. */
  private measure(): void {
    if (this.drag) return;
    const scale = (this.settings.stage.scale / 100) * this.settings.factor;
    this.boxes.clear();
    this.stageEl.querySelectorAll<HTMLElement>(".gp-panel").forEach((element) => {
      const name = element.dataset.panel as OverlayPanel;
      const box = this.govOf(element);
      const size = { w: Math.ceil(box.offsetWidth * scale), h: Math.ceil(box.offsetHeight * scale) };
      element.querySelector<HTMLElement>(".gp-scale")!.style.transform = `scale(${scale})`;
      element.style.width = `${size.w}px`;
      element.style.height = `${size.h}px`;
      this.boxes.set(name, this.place(name, size));
    });
    this.layout();
    this.mark();
  }

  /** The box of a panel: its saved place, else where the real overlay would put it. */
  private place(name: OverlayPanel, size: { w: number; h: number }): Box {
    const { area, loading, stage } = this.settings;
    const saved = this.positions[this.key(name)];
    if (saved) return clampBox({ x: Math.round(saved.x * area.w), y: Math.round(saved.y * area.h), ...size }, area);
    return defaultBox(area, size, name, loading, stage.layout, stage.card);
  }

  /** The name a panel's place is saved under. */
  private key(name: OverlayPanel): ReturnType<typeof placeKey> {
    return placeKey(this.settings.stage.layout, this.settings.loading, name);
  }

  /** Puts every panel element on its box. */
  private layout(): void {
    for (const [name, size] of [...this.boxes.entries()].map(([key, box]) => [key, { w: box.w, h: box.h }] as const)) {
      this.boxes.set(name, this.place(name, size));
    }
    this.paint();
  }

  private paint(): void {
    this.stageEl.querySelectorAll<HTMLElement>(".gp-panel").forEach((element) => {
      const box = this.boxes.get(element.dataset.panel as OverlayPanel);
      if (!box) return;
      element.style.left = `${box.x}px`;
      element.style.top = `${box.y}px`;
    });
  }

  private mark(): void {
    this.stageEl.querySelectorAll<HTMLElement>(".gp-panel").forEach((element) => element.classList.toggle("is-selected", element.dataset.panel === this.selected));
  }

  // ------------------------------------------------------------ dragging

  private down(event: PointerEvent): void {
    const element = (event.target as HTMLElement).closest<HTMLElement>(".gp-panel");
    if (!element || event.button !== 0) return;
    const panel = element.dataset.panel as OverlayPanel;
    this.select(panel);
    if (this.settings.readOnly) return;
    const box = this.boxes.get(panel);
    if (!box) return;
    this.drag = { panel, startX: event.clientX, startY: event.clientY, box: { ...box }, pointer: event.pointerId };
    this.host.setPointerCapture(event.pointerId);
    element.classList.add("is-dragging");
    event.preventDefault();
  }

  private move(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    const rect = this.host.getBoundingClientRect();
    const scale = rect.width / this.settings.area.w;
    const raw: Box = { ...drag.box, x: drag.box.x + (event.clientX - drag.startX) / scale, y: drag.box.y + (event.clientY - drag.startY) / scale };
    const others = [...this.boxes.entries()].filter(([name]) => name !== drag.panel).map(([, box]) => box);
    const hud = this.settings.loading ? [] : hudBoxes(this.settings.area);
    const rows = this.settings.loading ? cardRows(this.settings.area, this.settings.stage.card) : null;
    const result = snap(raw, this.settings.area, others, hud, PULL / scale, this.settings.guides && !event.altKey, rows);
    const box = { ...raw, x: Math.round(result.x), y: Math.round(result.y) };
    this.boxes.set(drag.panel, box);
    this.paint();
    this.drawGuides(result.guides);
    this.readout(box, true);
  }

  private up(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    this.drag = null;
    this.stageEl.querySelector(".gp-panel.is-dragging")?.classList.remove("is-dragging");
    if (this.host.hasPointerCapture(event.pointerId)) this.host.releasePointerCapture(event.pointerId);
    this.drawGuides([]);
    this.store(drag.panel);
    this.fade();
  }

  // ------------------------------------------------------------ keys and tools

  private keys(event: KeyboardEvent): void {
    if (this.settings.readOnly || !this.host.isConnected) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, select, textarea, [contenteditable]")) return;
    const step = event.shiftKey ? 10 : 1;
    const move: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const delta = move[event.key];
    if (!delta || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    this.nudge(delta[0], delta[1]);
  }

  /** Moves the selected panel by game pixels. */
  nudge(dx: number, dy: number): void {
    const box = this.boxes.get(this.selected);
    if (!box || this.settings.readOnly) return;
    this.set(this.selected, clampBox({ ...box, x: box.x + dx, y: box.y + dy }, this.settings.area));
    this.readout(this.boxes.get(this.selected)!, true);
    this.fade();
  }

  align(how: Align): void {
    const box = this.boxes.get(this.selected);
    if (!box || this.settings.readOnly) return;
    this.set(this.selected, alignBox(box, this.settings.area, how));
    this.readout(this.boxes.get(this.selected)!, true);
    this.fade();
  }

  /** The enemies' panel as the mirror image of the allies' one. */
  mirror(): void {
    const allies = this.boxes.get("allies");
    const enemies = this.boxes.get("enemies");
    // On the loading screen the two panels belong to their own card rows: there is nothing to mirror.
    if (!allies || !enemies || this.settings.readOnly || this.settings.loading) return;
    this.set("enemies", mirrorBox(allies, enemies, this.settings.area));
    this.select("enemies");
    this.readout(this.boxes.get("enemies")!, true);
    this.fade();
  }

  /** The selected panel goes back to where the real overlay puts it by itself. */
  resetSelected(): void {
    const box = this.boxes.get(this.selected);
    if (!box || this.settings.readOnly) return;
    delete this.positions[this.key(this.selected)];
    this.boxes.set(this.selected, defaultBox(this.settings.area, { w: box.w, h: box.h }, this.selected, this.settings.loading, this.settings.stage.layout, this.settings.stage.card));
    this.paint();
    this.queueCommit();
  }

  /** One panel goes back to its default place (after its anchor changed). */
  resetPlace(name: OverlayPanel): void {
    const box = this.boxes.get(name);
    if (!box || this.settings.readOnly) return;
    delete this.positions[this.key(name)];
    this.boxes.set(name, defaultBox(this.settings.area, { w: box.w, h: box.h }, name, this.settings.loading, this.settings.stage.layout, this.settings.stage.card));
    this.paint();
    this.queueCommit();
  }

  /** Every panel goes back to where the real overlay puts it by itself. */
  clearAll(): void {
    if (this.settings.readOnly) return;
    this.positions = {};
    this.layout();
    this.queueCommit();
  }

  /** Whether the selected panel has a place of its own (the reset button is only useful then). */
  hasPlace(): boolean {
    return Boolean(this.positions[this.key(this.selected)]);
  }

  private set(panel: OverlayPanel, box: Box): void {
    this.boxes.set(panel, { ...box, x: Math.round(box.x), y: Math.round(box.y) });
    this.paint();
    this.store(panel);
  }

  private store(panel: OverlayPanel): void {
    const box = this.boxes.get(panel);
    if (!box) return;
    const { area } = this.settings;
    this.positions[this.key(panel)] = { x: Math.min(1, Math.max(0, box.x / area.w)), y: Math.min(1, Math.max(0, box.y / area.h)) };
    this.queueCommit();
  }

  private queueCommit(): void {
    window.clearTimeout(this.commitTimer);
    this.commitTimer = window.setTimeout(() => this.hooks.commit(this.places()), 220);
  }

  /** Sends a pending change now (the page is closing). */
  flush(): void {
    if (!this.commitTimer) return;
    window.clearTimeout(this.commitTimer);
    this.commitTimer = 0;
    this.hooks.commit(this.places());
  }

  // ------------------------------------------------------------ guides and readout

  private drawGuides(guides: Guide[]): void {
    this.lastGuides = guides;
    const scale = this.scale;
    this.guidesEl.innerHTML = guides
      .map((guide) => `<i class="gp-guide is-${guide.kind} is-${guide.axis}" style="${guide.axis === "x" ? "left" : "top"}:${(guide.at * scale).toFixed(1)}px"></i>`)
      .join("");
  }

  private readout(box: Box, show: boolean): void {
    if (!show) return void (this.readoutEl.hidden = true);
    const edges = distances(box, this.settings.area);
    this.readoutEl.hidden = false;
    this.readoutEl.innerHTML = `<b>${t("gov.readout", { x: Math.round(box.x), y: Math.round(box.y) })}</b><span>${t("gov.readoutEdges", { right: Math.round(edges.right), bottom: Math.round(edges.bottom) })}</span>`;
    const scale = this.scale;
    const left = Math.max(4, Math.min(box.x * scale, this.host.clientWidth - this.readoutEl.offsetWidth - 4));
    const above = box.y * scale - this.readoutEl.offsetHeight - 8;
    this.readoutEl.style.left = `${left}px`;
    this.readoutEl.style.top = `${above >= 4 ? above : (box.y + box.h) * scale + 8}px`;
  }

  /** The readout and the guides stay a moment after the last move, then go. */
  private fade(): void {
    window.clearTimeout(this.readoutTimer);
    this.readoutTimer = window.setTimeout(() => {
      this.readoutEl.hidden = true;
      this.drawGuides([]);
    }, 1400);
  }
}
