// Placing a panel on the game's screen: where it snaps and which guide lines show. Pure numbers, no page: the
// editor's stage and the positioning window share it. Everything is in the game's pixels (the area the panels are
// placed in); the caller turns screen distances into these (threshold / display scale).

export type CardAnchor = "above" | "top" | "bottom" | "below";

export interface Area {
  w: number;
  h: number;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type GuideKind = "edge" | "centre" | "third" | "panel" | "hud" | "card";

export interface Guide {
  /** `x` = a vertical line at x, `y` = a horizontal line at y. */
  axis: "x" | "y";
  at: number;
  kind: GuideKind;
}

export interface Snapped {
  x: number;
  y: number;
  guides: Guide[];
  /** The box sticks to a line on this axis. */
  hitX: boolean;
  hitY: boolean;
}

/** Which of the box's own lines may stick to a target: its start (left/top), middle or end (right/bottom). */
type Anchor = "min" | "mid" | "max";
interface Target {
  at: number;
  kind: GuideKind;
  anchors: Anchor[];
}

/** The game's own interface (League's default 1080p layout), as fractions of the screen: where a panel would hide it. */
export const HUD: { id: string; x: number; y: number; w: number; h: number }[] = [
  { id: "minimap", x: 0.8503, y: 0.7333, w: 0.1455, h: 0.2593 },
  { id: "abilities", x: 0.3302, y: 0.8815, w: 0.3396, h: 0.1185 },
  { id: "score", x: 0.8906, y: 0, w: 0.1094, h: 0.0463 },
  { id: "chat", x: 0, y: 0.6481, w: 0.2083, h: 0.3241 },
];

export const hudBoxes = (area: Area): Box[] => HUD.map((box) => ({ x: box.x * area.w, y: box.y * area.h, w: box.w * area.w, h: box.h * area.h }));

/** Where the loading screen's ten champion cards are (measured on one real 1920 x 1080 loading screen; the user can
    adjust it). Mirrors `card_rows` in gameoverlay_model.rs: sizes are percentages of the 16:9 picture that fits the
    area. */
export interface CardGeom {
  dx: number;
  dy: number;
  width: number;
  gap: number;
  rowGap: number;
  /** The blue team (the game's team 1) is the top row, whichever side the player is on. */
  blueTop: boolean;
  anchorAllies: CardAnchor;
  anchorEnemies: CardAnchor;
  order: "auto" | "lobby" | "role" | "reverse";
}

/** Measured: card 258 x 464 px, 38 px apart, left edge 234 (row middle 5 px left of the screen's), rows at y 67 and 590. */
export const DEFAULT_CARD: CardGeom = {
  dx: -0.2604,
  dy: 1.8981,
  width: 13.4375,
  gap: 1.9792,
  rowGap: 5.463,
  blueTop: true,
  anchorAllies: "top",
  anchorEnemies: "bottom",
  order: "auto",
};
/** A loading card is 258 x 464 on the game's 1080p loading screen. */
export const CARD_RATIO = 464 / 258;
/** How far inside a card its frame ends, as a share of the card's width; where the champion's name starts and how
    far down the frame's ornament reaches, as shares of the card's height. */
export const CARD_INSET = 4 / 258;
export const CARD_NAME_TOP = 0.725;
export const CARD_ORNAMENT = 0.035;

export interface CardRows {
  allies: Box;
  enemies: Box;
  cardW: number;
  cardH: number;
  gap: number;
}

/** `side`: the side the player is on (1 blue, 2 red). The settings are written as seen from the blue side, so the rows
    and the anchors are the ones of that side. Mirrors `Card::seen_from`. */
export function cardRows(area: Area, card: CardGeom, side = 1): CardRows {
  const unit = Math.min(Math.max(1, area.w) / 1920, Math.max(1, area.h) / 1080);
  const refW = 1920 * unit;
  const refH = 1080 * unit;
  const cardW = (card.width / 100) * refW;
  const cardH = cardW * CARD_RATIO;
  const gap = (card.gap / 100) * refW;
  const rowGap = (card.rowGap / 100) * refH;
  const rowW = cardW * 5 + gap * 4;
  const x = (area.w - rowW) / 2 + (card.dx / 100) * refW;
  const top = (area.h - (cardH * 2 + rowGap)) / 2 + (card.dy / 100) * refH;
  const first: Box = { x, y: top, w: rowW, h: cardH };
  const second: Box = { ...first, y: top + cardH + rowGap };
  const alliesTop = (side !== 2) === card.blueTop;
  return { allies: alliesTop ? first : second, enemies: alliesTop ? second : first, cardW, cardH, gap };
}

/** The ten cards, your team's five first. */
export function cardBoxes(rows: CardRows): Box[] {
  return [rows.allies, rows.enemies].flatMap((row) => Array.from({ length: 5 }, (_, index): Box => ({ x: row.x + index * (rows.cardW + rows.gap), y: row.y, w: rows.cardW, h: rows.cardH })));
}

export type Layout = "combined" | "split" | "cards";

/** The name a panel's place is saved under (`Stage::place_key`): the per card layout has places of its own. */
export function placeKey(layout: Layout, loading: boolean, panel: "all" | "allies" | "enemies"): "all" | "allies" | "enemies" | "cards-allies" | "cards-enemies" {
  if (loading && layout === "cards" && panel !== "all") return panel === "allies" ? "cards-allies" : "cards-enemies";
  return panel;
}

/** The gap kept from the screen's edges (24 px on a 1080p screen). */
export const marginFor = (area: Area): number => Math.round(area.h * 0.0222);

function targets(axis: "x" | "y", area: Area, margin: number, others: Box[], hud: Box[], rows: CardRows | null): Target[] {
  const size = axis === "x" ? area.w : area.h;
  const list: Target[] = [
    { at: margin, kind: "edge", anchors: ["min"] },
    { at: size - margin, kind: "edge", anchors: ["max"] },
    { at: size / 2, kind: "centre", anchors: ["mid"] },
    { at: size / 3, kind: "third", anchors: ["min", "mid", "max"] },
    { at: (size * 2) / 3, kind: "third", anchors: ["min", "mid", "max"] },
  ];
  for (const box of others) {
    const start = axis === "x" ? box.x : box.y;
    const length = axis === "x" ? box.w : box.h;
    list.push(
      { at: start, kind: "panel", anchors: ["min", "mid", "max"] },
      { at: start + length / 2, kind: "panel", anchors: ["min", "mid", "max"] },
      { at: start + length, kind: "panel", anchors: ["min", "mid", "max"] },
    );
  }
  for (const box of hud) {
    const start = axis === "x" ? box.x : box.y;
    const length = axis === "x" ? box.w : box.h;
    // A panel sits against the HUD piece: its far edge on the piece's near edge, or its near edge on the far edge.
    list.push({ at: start, kind: "hud", anchors: ["max"] }, { at: start + length, kind: "hud", anchors: ["min"] });
  }
  if (rows) {
    const gap = Math.round(area.h * 0.0074);
    const rowList = [rows.allies, rows.enemies];
    if (axis === "x") {
      // Each card's left edge, middle and right edge (both rows share the columns).
      for (let index = 0; index < 5; index += 1) {
        const left = rows.allies.x + index * (rows.cardW + rows.gap);
        list.push({ at: left, kind: "card", anchors: ["min", "mid", "max"] }, { at: left + rows.cardW / 2, kind: "card", anchors: ["min", "mid", "max"] }, { at: left + rows.cardW, kind: "card", anchors: ["min", "mid", "max"] });
      }
    } else {
      for (const row of rowList) {
        // The row's top and bottom edges, and the usual gap above or below it.
        list.push(
          { at: row.y, kind: "card", anchors: ["max", "min"] },
          { at: row.y + row.h, kind: "card", anchors: ["min", "max"] },
          { at: row.y - gap, kind: "card", anchors: ["max"] },
          { at: row.y + row.h + gap, kind: "card", anchors: ["min"] },
        );
      }
      const first = rows.allies.y < rows.enemies.y ? rows.allies : rows.enemies;
      const second = first === rows.allies ? rows.enemies : rows.allies;
      list.push({ at: (first.y + first.h + second.y) / 2, kind: "card", anchors: ["mid"] });
    }
  }
  return list;
}

const anchorAt = (start: number, length: number, anchor: Anchor): number => (anchor === "min" ? start : anchor === "mid" ? start + length / 2 : start + length);

/** The closest line for one axis, or null: [shift, target]. */
function closest(start: number, length: number, list: Target[], threshold: number): { shift: number; target: Target } | null {
  let best: { shift: number; target: Target } | null = null;
  for (const target of list) {
    for (const anchor of target.anchors) {
      const shift = target.at - anchorAt(start, length, anchor);
      if (Math.abs(shift) <= threshold && (!best || Math.abs(shift) < Math.abs(best.shift))) best = { shift, target };
    }
  }
  return best;
}

/** Every line the final box lies on (within half a pixel), for the guides. */
function lines(axis: "x" | "y", start: number, length: number, list: Target[]): Guide[] {
  const found: Guide[] = [];
  for (const target of list) {
    if (target.anchors.some((anchor) => Math.abs(target.at - anchorAt(start, length, anchor)) < 0.5)) {
      if (!found.some((guide) => Math.abs(guide.at - target.at) < 0.5)) found.push({ axis, at: target.at, kind: target.kind });
    }
  }
  return found;
}

/** Keeps a box inside the area. */
export function clampBox(box: Box, area: Area): Box {
  return { ...box, x: Math.min(Math.max(0, box.x), Math.max(0, area.w - box.w)), y: Math.min(Math.max(0, box.y), Math.max(0, area.h - box.h)) };
}

/**
 * Snaps a box being dragged. `threshold` is the pull in game pixels (6 screen pixels / display scale); `others` are
 * the other panels; `hud` the pieces of the game's interface to keep clear of. With `enabled` false (Alt held) the
 * box only stays inside the area.
 */
export function snap(box: Box, area: Area, others: Box[], hud: Box[], threshold: number, enabled: boolean, rows: CardRows | null = null): Snapped {
  const inside = clampBox(box, area);
  if (!enabled) return { x: inside.x, y: inside.y, guides: [], hitX: false, hitY: false };
  const margin = marginFor(area);
  const xs = targets("x", area, margin, others, hud, rows);
  const ys = targets("y", area, margin, others, hud, rows);
  const hitX = closest(inside.x, inside.w, xs, threshold);
  const hitY = closest(inside.y, inside.h, ys, threshold);
  const moved = clampBox({ ...inside, x: inside.x + (hitX?.shift ?? 0), y: inside.y + (hitY?.shift ?? 0) }, area);
  const guides = [...lines("x", moved.x, moved.w, xs), ...lines("y", moved.y, moved.h, ys)];
  return { x: moved.x, y: moved.y, guides, hitX: Boolean(hitX), hitY: Boolean(hitY) };
}

/** Distances from the box to the area's edges (left, top, right, bottom). */
export const distances = (box: Box, area: Area): { left: number; top: number; right: number; bottom: number } => ({
  left: box.x,
  top: box.y,
  right: area.w - (box.x + box.w),
  bottom: area.h - (box.y + box.h),
});

export type Align = "left" | "centre" | "right" | "top" | "middle" | "bottom";

/** One of the align buttons: the box goes to that edge (with the margin) or centre, the other axis stays. */
export function align(box: Box, area: Area, how: Align): Box {
  const margin = marginFor(area);
  const next = { ...box };
  if (how === "left") next.x = margin;
  else if (how === "right") next.x = area.w - margin - box.w;
  else if (how === "centre") next.x = (area.w - box.w) / 2;
  else if (how === "top") next.y = margin;
  else if (how === "bottom") next.y = area.h - margin - box.h;
  else next.y = (area.h - box.h) / 2;
  return clampBox(next, area);
}

/** The enemies' panel as the mirror image of the allies' one: the same height, the same gap from the opposite side. */
export function mirror(allies: Box, enemies: Box, area: Area): Box {
  return clampBox({ ...enemies, x: area.w - allies.x - enemies.w, y: allies.y }, area);
}

/**
 * Where a panel goes when nothing is saved: the same places the real overlay uses (`gameoverlay_model::default_place`).
 * `size` is the panel's size in the area's pixels. On the loading screen: outside the champion cards, a team's panel above
 * or below its own row, a combined panel under the cards when it fits, else above them, else on the bottom edge.
 */
export function defaultBox(area: Area, size: { w: number; h: number }, panel: "all" | "allies" | "enemies", loading: boolean, layout: Layout = "combined", card: CardGeom = DEFAULT_CARD, side = 1): Box {
  let x: number;
  let y: number;
  if (loading) {
    const rows = cardRows(area, card, side);
    const margin = Math.round(area.h * 0.0222);
    const gap = Math.round(area.h * 0.0074);
    if (layout !== "combined" && panel !== "all") {
      const [row, other] = panel === "allies" ? [rows.allies, rows.enemies] : [rows.enemies, rows.allies];
      if (layout === "cards") {
        // From the red side the anchors follow the rows (the settings are written from the blue side).
        const anchor = (panel === "allies") === (side !== 2) ? card.anchorAllies : card.anchorEnemies;
        y = anchor === "above" ? row.y - size.h - gap : anchor === "below" ? row.y + row.h + gap : anchor === "bottom" ? row.y + row.h * CARD_NAME_TOP - size.h : row.y + row.h * CARD_ORNAMENT;
      } else {
        y = row.y <= other.y ? row.y - size.h - gap : row.y + row.h + gap;
      }
      x = layout === "cards" ? row.x : row.x + (row.w - size.w) / 2;
    } else {
      const top = Math.min(rows.allies.y, rows.enemies.y);
      const end = Math.max(rows.allies.y + rows.allies.h, rows.enemies.y + rows.enemies.h);
      if (end + gap + size.h <= area.h - margin) y = end + gap;
      else if (top - gap - size.h >= margin) y = top - gap - size.h;
      else y = area.h - margin - size.h;
      x = (area.w - size.w) / 2;
    }
    return clampBox({ x: Math.round(x), y: Math.round(y), w: size.w, h: size.h }, area);
  }
  if (panel === "allies") {
    x = Math.trunc(area.w / 100);
    y = Math.trunc((area.h * 9) / 100);
  } else if (panel === "enemies") {
    x = area.w - size.w - Math.trunc(area.w / 100);
    y = Math.trunc((area.h * 9) / 100);
  } else {
    x = Math.trunc((area.w - size.w) / 2);
    y = Math.trunc((area.h * 7) / 100);
  }
  return clampBox({ x, y, w: size.w, h: size.h }, area);
}
