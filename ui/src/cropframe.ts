// Crop picker of the clip save dialog: a still of the video with a frame to
// drag and resize, and presets (several can be ticked: one file each).
import { esc } from "./dom";
import { t, type MessageKey } from "./i18n";

export type CropBox = [number, number, number, number];

interface Preset {
  key: string;
  /** Width / height of the kept picture; 0 = the whole picture. */
  ratio: number;
  label: string;
  /** Added to the clip's file name (none for the whole picture). */
  suffix: string;
}

export const CROP_PRESETS: Preset[] = [
  { key: "original", ratio: 0, label: "rec.cropOriginal", suffix: "" },
  { key: "9-16", ratio: 9 / 16, label: "9:16", suffix: " (9-16)" },
  { key: "1-1", ratio: 1, label: "1:1", suffix: " (1-1)" },
  { key: "4-5", ratio: 4 / 5, label: "4:5", suffix: " (4-5)" },
  { key: "16-9", ratio: 16 / 9, label: "16:9", suffix: " (16-9)" },
];

export interface CropChoice {
  suffix: string;
  crop?: CropBox;
}

const labelOf = (preset: Preset) => (preset.key === "original" ? t(preset.label as MessageKey) : preset.label);

/** The dialog part. `still` is drawn from the player's video at open. */
export function cropMarkup(): string {
  return `<div class="rec-crop" data-crop>
    <div class="rec-crop-stage" data-crop-stage>
      <canvas data-crop-still></canvas>
      <div class="rec-crop-frame" data-crop-frame hidden><span class="rec-crop-grid"></span><span class="rec-crop-handle" data-crop-handle></span></div>
    </div>
    <div class="rec-crop-side">
      <span class="rec-crop-title">${esc(t("rec.cropPresets"))}</span>
      <div class="rec-crop-presets">${CROP_PRESETS.map(
        (preset) => `<button type="button" class="rec-crop-preset" data-crop-preset="${preset.key}" aria-pressed="${preset.key === "original"}">
          <span class="rec-crop-shape" data-shape="${preset.ratio}"></span><span>${esc(labelOf(preset))}</span></button>`,
      ).join("")}</div>
      <p class="hint">${esc(t("rec.cropHint"))}</p>
    </div>
  </div>`;
}

/**
 * Wires the picker inside `root`. Returns a reader of the chosen versions
 * (at least one). `video` gives the still and the picture's shape.
 */
export function wireCrop(root: HTMLElement, video: HTMLVideoElement | null, initial = "original"): () => CropChoice[] {
  const stage = root.querySelector<HTMLElement>("[data-crop-stage]")!;
  const frame = root.querySelector<HTMLElement>("[data-crop-frame]")!;
  const canvas = root.querySelector<HTMLCanvasElement>("[data-crop-still]")!;
  const width = video?.videoWidth || 1920;
  const height = video?.videoHeight || 1080;
  const aspect = width / height;
  stage.style.aspectRatio = `${width} / ${height}`;
  canvas.width = Math.min(960, width);
  canvas.height = Math.round(canvas.width / aspect);
  try {
    if (video) canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
  } catch {
    // A picture that cannot be read: the frame still works on the dark stage.
  }

  root.querySelectorAll<HTMLElement>("[data-shape]").forEach((shape) => shape.style.setProperty("--shape", String(Number(shape.dataset.shape) || aspect)));
  const picked = new Set<string>([initial]);
  const boxes = new Map<string, CropBox>();
  let active = initial;
  /** The biggest box of this shape, centred. */
  const fullBox = (ratio: number): CropBox => {
    const w = Math.min(1, ratio / aspect);
    const h = Math.min(1, aspect / ratio);
    return [(1 - w) / 2, (1 - h) / 2, w, h];
  };
  const presetOf = (key: string) => CROP_PRESETS.find((preset) => preset.key === key)!;
  const boxOf = (key: string): CropBox => {
    if (!boxes.has(key)) boxes.set(key, fullBox(presetOf(key).ratio));
    return boxes.get(key)!;
  };

  const draw = () => {
    const preset = presetOf(active);
    frame.hidden = !preset.ratio;
    if (preset.ratio) {
      const [x, y, w, h] = boxOf(active);
      Object.assign(frame.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
    }
    root.querySelectorAll<HTMLElement>("[data-crop-preset]").forEach((button) => {
      const key = button.dataset.cropPreset!;
      button.setAttribute("aria-pressed", String(picked.has(key)));
      button.classList.toggle("is-active", key === active);
    });
  };

  root.querySelectorAll<HTMLElement>("[data-crop-preset]").forEach((button) =>
    button.addEventListener("click", () => {
      const key = button.dataset.cropPreset!;
      // A click on the shown preset unticks it (one always stays); on another one, shows and ticks it.
      if (key === active && picked.has(key) && picked.size > 1) {
        picked.delete(key);
        active = [...picked][picked.size - 1];
      } else {
        picked.add(key);
        active = key;
      }
      draw();
    }),
  );

  // Drag the frame to move it, the corner to resize it (same shape).
  frame.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const resizing = (event.target as HTMLElement).closest("[data-crop-handle]") !== null;
    const rect = stage.getBoundingClientRect();
    const start = [...boxOf(active)] as CropBox;
    const [fx, fy] = [event.clientX, event.clientY];
    const ratio = presetOf(active).ratio;
    const [maxW] = fullBox(ratio).slice(2);
    frame.setPointerCapture(event.pointerId);
    frame.classList.add("is-dragging");
    const move = (next: PointerEvent) => {
      const dx = (next.clientX - fx) / rect.width;
      const dy = (next.clientY - fy) / rect.height;
      let [x, y, w, h] = start;
      if (resizing) {
        w = Math.min(maxW, Math.max(maxW * 0.25, start[2] + Math.max(dx, (dy * ratio) / aspect)));
        h = (w * aspect) / ratio;
        w = Math.min(w, 1 - x);
        h = (w * aspect) / ratio;
        if (y + h > 1) {
          h = 1 - y;
          w = (h * ratio) / aspect;
        }
      } else {
        x = Math.min(1 - w, Math.max(0, start[0] + dx));
        y = Math.min(1 - h, Math.max(0, start[1] + dy));
      }
      boxes.set(active, [x, y, w, h]);
      draw();
    };
    const up = () => {
      frame.classList.remove("is-dragging");
      frame.removeEventListener("pointermove", move);
      frame.removeEventListener("pointerup", up);
      frame.removeEventListener("pointercancel", up);
    };
    frame.addEventListener("pointermove", move);
    frame.addEventListener("pointerup", up);
    frame.addEventListener("pointercancel", up);
  });

  draw();
  return () =>
    CROP_PRESETS.filter((preset) => picked.has(preset.key)).map((preset) => ({
      suffix: preset.suffix,
      crop: preset.ratio ? boxOf(preset.key) : undefined,
    }));
}
