// What every animated background implements. The controller (../backdrop.ts) owns the one canvas, the one
// animation loop and the pause rules; an effect only draws.

export type Rgb = [number, number, number]; // 0..255

/** The app's colours at the moment, read from the design tokens. */
export type Palette = { text: Rgb; accent: Rgb; bg: Rgb };

export interface Effect {
  /** Frames per second wanted (the controller never draws faster). */
  readonly fps: number;
  /** Canvas size in CSS pixels changed (or the canvas moved to another host). Sets its own backing store. */
  resize(width: number, height: number): void;
  /** One frame. `clock` is the effect's own running time in seconds (paused while hidden), `dt` the step. */
  frame(clock: number, dt: number): void;
  /** One calm frame for reduced motion. */
  still(): void;
  /** Pointer in CSS pixels from the canvas corner; `inside` is false outside the canvas or when it left the window. */
  pointer(x: number, y: number, inside: boolean): void;
  /** Mouse button pressed at that point. */
  press(x: number, y: number): void;
  /** Tokens changed (mode switch). */
  recolor(palette: Palette): void;
  /** Free everything, the graphics context included. */
  dispose(): void;
}

/** Returns null when the background cannot run here (no WebGL 2, ...); the controller then uses Waves. */
export type EffectFactory = (canvas: HTMLCanvasElement, palette: Palette) => Effect | null;
