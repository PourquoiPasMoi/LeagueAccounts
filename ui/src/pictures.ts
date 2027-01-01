// Every picture of a page, in one place. One that fails to load is drawn at once
// as a quiet tile with its first letter, tried again a moment later, and put
// back if it arrives. The browser's broken picture icon and empty holes are
// never seen. Self-contained (no stylesheet), so every page can import it.
//
// On an image: `data-fallback` = a second address to try; `data-label` = the
// name the tile takes its letter from; `data-missing="own"` = the page has its
// own stand-in.

const RETRY_MS = 1500;
const TILE = "data:image/svg+xml,";

const token = (name: string, otherwise: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || otherwise;

const firstLetter = (text: string): string => (text.match(/[\p{L}\p{N}]/u)?.[0] ?? "").toUpperCase();

/** The name of what the picture shows: its own, or the one written beside it. */
function labelOf(image: HTMLImageElement): string {
  if (image.dataset.label) return image.dataset.label;
  if (image.alt) return image.alt;
  const holder = image.parentElement?.closest("[data-label], figure, article, li, tr, [class*='card'], [class*='row'], [class*='tile']");
  return holder?.getAttribute("data-label")
    ?? holder?.querySelector("b, strong, h3, h4, figcaption, [class*='name'], [class*='title']")?.textContent
    ?? "";
}

/** The stand-in as an address, in the colours of the design now showing. */
export function tile(label: string, width = 100, height = 100): string {
  const letter = firstLetter(label);
  const colour = token("--text-3", "rgb(128,128,128)");
  const size = Math.round(Math.max(9, Math.min(34, Math.min(width, height) * 0.42)));
  // Without a name: a plain frame, so it still reads as a place for a picture.
  const inset = Math.round(Math.min(width, height) * 0.3);
  const inside = letter
    ? `<text x="50%" y="50%" text-anchor="middle" dominant-baseline="central" font-family="Segoe UI, sans-serif" font-size="${size}" font-weight="600" fill="${colour}">${letter}</text>`
    : `<rect x="${inset}" y="${inset}" width="${width - 2 * inset}" height="${height - 2 * inset}" rx="3" fill="none" stroke="${colour}" stroke-width="1.5"/>`;
  return TILE + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
    + `<rect x="${-width}" y="${-height}" width="${3 * width}" height="${3 * height}" fill="${token("--s2", "rgb(40,40,44)")}"/>${inside}</svg>`,
  );
}

function draw(image: HTMLImageElement): void {
  const width = image.clientWidth > 8 ? image.clientWidth : Number(image.getAttribute("width")) || 100;
  const height = image.clientHeight > 8 ? image.clientHeight : Number(image.getAttribute("height")) || width;
  image.src = tile(labelOf(image), width, height);
}

/** Whether an image was already given this address (shown, or standing in for
 *  it): pages that repaint often must not ask for a failed picture again and again. */
export function showsPicture(image: HTMLImageElement, address: string): boolean {
  return image.dataset.broken === address || image.getAttribute("src") === address;
}

const again = (address: string): string => `${address}${address.includes("?") ? "&" : "?"}retry=1`;

/** Try the addresses one by one, out of sight; the first that loads is shown. */
function retry(image: HTMLImageElement, failed: string, addresses: string[]): void {
  const [next, ...rest] = addresses;
  const waiting = () => image.dataset.broken === failed && Boolean(image.getAttribute("src")?.startsWith(TILE));
  if (!next || !image.isConnected || !waiting()) return;
  const probe = new Image();
  if (image.crossOrigin !== null) probe.crossOrigin = image.crossOrigin;
  probe.onload = () => {
    if (!waiting()) return;
    delete image.dataset.broken;
    image.src = next;
  };
  probe.onerror = () => retry(image, failed, rest);
  probe.src = next;
}

function failed(image: HTMLImageElement): void {
  if (image.dataset.missing === "own") return;
  const address = image.getAttribute("src");
  if (!address || address.startsWith("data:")) return;
  const seen = image.dataset.broken === address;
  image.dataset.broken = address;
  draw(image);
  if (seen) return;
  const addresses = [again(address), image.dataset.fallback ?? ""].filter(Boolean);
  window.setTimeout(() => retry(image, address, addresses), RETRY_MS);
}

let watching = false;

export function watchPictures(): void {
  if (watching) return;
  watching = true;
  // Errors of pictures do not bubble: heard on the way down.
  document.addEventListener("error", (event) => {
    if (event.target instanceof HTMLImageElement) failed(event.target);
  }, true);
  document.addEventListener("load", (event) => {
    const image = event.target;
    if (image instanceof HTMLImageElement && image.dataset.broken && !image.getAttribute("src")?.startsWith("data:")) {
      delete image.dataset.broken;
    }
  }, true);
  // A stand-in stays visible where a page hides pictures that failed.
  const style = document.createElement("style");
  style.textContent = "img[data-broken] { visibility: visible !important; }";
  document.head.append(style);
  // Another design: the stand-ins take its colours.
  new MutationObserver(() => {
    document.querySelectorAll<HTMLImageElement>("img[data-broken]").forEach((image) => {
      if (image.getAttribute("src")?.startsWith(TILE)) draw(image);
    });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-design", "data-tone"] });
}

/** A picture there is no address for: the same stand-in from the start. */
export function blankPicture(label: string): string {
  return `<img data-broken="none" data-label="${firstLetter(label)}" alt="" draggable="false" src="${tile(label)}" />`;
}
