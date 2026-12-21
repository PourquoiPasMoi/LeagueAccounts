// The five lane icons, the same flat shapes the "Rift icons" background is made of: cells of the strip
// /backgrounds/lol-icons.png (64 px, white on transparent) used as a mask, so they take the text colour.

const SHEET = "/backgrounds/lol-icons.png";
const CELLS = 33;
const CELL: Record<string, number> = { TOP: 14, JUNGLE: 15, MIDDLE: 16, BOTTOM: 17, UTILITY: 18 };
/** Lane names used around the app (OP.GG's and the client's) -> the key above. */
const KEY: Record<string, string> = {
  top: "TOP", jungle: "JUNGLE", mid: "MIDDLE", middle: "MIDDLE", adc: "BOTTOM", bot: "BOTTOM", bottom: "BOTTOM", support: "UTILITY", utility: "UTILITY",
  TOP: "TOP", JUNGLE: "JUNGLE", MIDDLE: "MIDDLE", BOTTOM: "BOTTOM", UTILITY: "UTILITY",
};

/** A lane's icon at `size` px (inline style only, so any page can use it without a style sheet). */
export function roleIcon(lane: string, size = 16): string {
  const cell = CELL[KEY[lane] ?? KEY[lane.toLowerCase()] ?? ""];
  if (cell === undefined) return "";
  const mask = `url(${SHEET}) -${cell * size}px 0 / ${CELLS * size}px ${size}px no-repeat`;
  return `<span class="role-glyph" aria-hidden="true" style="display:inline-block;flex:none;width:${size}px;height:${size}px;background:currentColor;-webkit-mask:${mask};mask:${mask}"></span>`;
}
