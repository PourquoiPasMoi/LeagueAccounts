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

/** The shared line-chart look: a dotted backdrop, a soft glow under the line and
 * ringed markers with a drop shadow. Filters use user space so a flat line still glows. */
export function chartFx(width: number, height: number) {
  const dots = gradientId("chart-dots");
  const glow = gradientId("chart-glow");
  const shadow = gradientId("chart-shadow");
  return {
    defs: `<pattern id="${dots}" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="10" cy="10" r="1" class="chart-dotgrid"/></pattern>
      <filter id="${glow}" filterUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><feGaussianBlur stdDeviation="9"/></filter>
      <filter id="${shadow}" filterUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><feDropShadow dx="1" dy="2" stdDeviation="2.5" flood-color="#000" flood-opacity=".8"/></filter>`,
    /** Dotted field behind the plot area. */
    backdrop: (x: number, y: number, w: number, h: number): string =>
      `<rect x="${x}" y="${y}" width="${Math.max(0, w)}" height="${Math.max(0, h)}" fill="url(#${dots})" class="chart-backdrop"/>`,
    /** Blurred copy of a line, drawn under it. */
    glow: (d: string, extra = ""): string => `<path d="${d}" class="chart-glow" filter="url(#${glow})"${extra}/>`,
    /** Ringed marker for a notable point (high, low, latest). */
    mark: (x: number, y: number, color: string, kind: string): string =>
      `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5.5" class="chart-mark is-${kind}" style="fill:${color}" filter="url(#${shadow})"/>`,
  };
}

/** Indexes of the highest, lowest and last values (high/low left out when flat). */
export function notable(values: number[]): { index: number; kind: string }[] {
  if (!values.length) return [];
  const last = values.length - 1;
  let high = 0;
  let low = 0;
  values.forEach((value, index) => {
    if (value > values[high]) high = index;
    if (value < values[low]) low = index;
  });
  const marks = [{ index: last, kind: "last" }];
  if (values[high] !== values[low]) {
    if (high !== last) marks.unshift({ index: high, kind: "high" });
    if (low !== last && low !== high) marks.unshift({ index: low, kind: "low" });
  }
  return marks;
}
