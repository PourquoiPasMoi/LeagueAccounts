// Which background the app shows and how strongly. Kept in localStorage (a look of this window, not an account
// setting) and read synchronously when the background mounts, so the right one is there from the first frame.

export const BACKGROUNDS = ["waves", "icons", "ascii", "metal", "glyph", "none"] as const;
export type BackgroundId = (typeof BACKGROUNDS)[number];

/** Opacity (percent) each background looks right at out of the box: text on top stays readable. */
export const DEFAULT_OPACITY: Record<BackgroundId, number> = { waves: 18, icons: 55, ascii: 60, metal: 26, glyph: 60, none: 0 };
export const OPACITY_MIN = 5;
export const OPACITY_MAX = 100;

const KEY = "appBackground";

export type BackgroundPrefs = { id: BackgroundId; opacity: Partial<Record<BackgroundId, number>> };

export const isBackground = (value: unknown): value is BackgroundId => BACKGROUNDS.includes(value as BackgroundId);

export function readBackground(): BackgroundPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<BackgroundPrefs> | null;
    const opacity: BackgroundPrefs["opacity"] = {};
    for (const id of BACKGROUNDS) {
      const value = Number(raw?.opacity?.[id]);
      if (Number.isFinite(value)) opacity[id] = Math.min(OPACITY_MAX, Math.max(OPACITY_MIN, Math.round(value)));
    }
    return { id: isBackground(raw?.id) ? raw.id : "waves", opacity };
  } catch {
    return { id: "waves", opacity: {} };
  }
}

export function writeBackground(prefs: BackgroundPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    /* no storage */
  }
}

/** The opacity (percent) of one background: the user's, else its default. */
export const opacityOf = (prefs: BackgroundPrefs, id: BackgroundId = prefs.id): number => prefs.opacity[id] ?? DEFAULT_OPACITY[id];
