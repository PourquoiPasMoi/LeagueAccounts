// Shared drawing helpers for the SVG charts: smooth curves that never overshoot
// the data (monotone cubic, like most dashboard charts) and their filled areas.

export type Pt = [number, number];

/** SVG path through the points as a smooth curve that keeps the data's shape
 * (no bumps above a peak or below a valley). */
export function smoothPath(points: Pt[]): string {
  if (!points.length) return "";
  const f = (value: number) => value.toFixed(1);
  if (points.length < 3) return points.map(([x, y], i) => `${i ? "L" : "M"}${f(x)},${f(y)}`).join("");
  const n = points.length;
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1][0] - points[i][0];
    slopes.push(dx ? (points[i + 1][1] - points[i][1]) / dx : 0);
  }
  // Tangents (Fritsch-Carlson): zero where the line turns, else the harmonic mean.
  const tangents = points.map((_, i) => {
    if (i === 0) return slopes[0];
    if (i === n - 1) return slopes[n - 2];
    const a = slopes[i - 1];
    const b = slopes[i];
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  let d = `M${f(points[0][0])},${f(points[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[i + 1];
    const h = (x1 - x0) / 3;
    d += `C${f(x0 + h)},${f(y0 + tangents[i] * h)} ${f(x1 - h)},${f(y1 - tangents[i + 1] * h)} ${f(x1)},${f(y1)}`;
  }
  return d;
}

/** The same curve closed down to `baseline` for a gradient fill. */
export function smoothArea(points: Pt[], baseline: number): string {
  if (!points.length) return "";
  const path = smoothPath(points);
  return `${path}L${points.at(-1)![0].toFixed(1)},${baseline.toFixed(1)}L${points[0][0].toFixed(1)},${baseline.toFixed(1)}Z`;
}

let gradients = 0;
/** A unique id for a gradient inside one chart's markup. */
export const gradientId = (name: string): string => `${name}-${++gradients}`;
