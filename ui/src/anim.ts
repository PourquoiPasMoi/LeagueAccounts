// Small motion helpers: rolling digits, blur-in words, a drawn check mark, loading skeletons.
import { esc, reducedMotion } from "./dom";

const DIGITS = "0123456789";

/**
 * Show `text` in `element`; digits that change roll to their new value (the
 * old text is kept in `data-roll`). The first time, digits roll up from 0.
 */
export function rollTo(element: HTMLElement, text: string): void {
  const before = element.dataset.roll ?? "";
  if (before === text && element.querySelector(".roll-strip")) return;
  element.dataset.roll = text;
  element.setAttribute("aria-label", text);
  if (reducedMotion()) {
    element.textContent = text;
    return;
  }
  const chars = [...text];
  const old = [...before];
  // Right-aligned: units stay units when the number gets longer.
  const shift = chars.length - old.length;
  element.classList.add("roll");
  element.innerHTML = chars
    .map((char) =>
      /\d/.test(char)
        ? `<span class="roll-digit" aria-hidden="true"><span class="roll-strip">${[...DIGITS].map((digit) => `<span>${digit}</span>`).join("")}</span><span class="roll-size">${char}</span></span>`
        : `<span class="roll-char" aria-hidden="true">${esc(char)}</span>`,
    )
    .join("");
  const strips = [...element.querySelectorAll<HTMLElement>(".roll-strip")];
  let digit = 0;
  const targets: Array<[HTMLElement, number, number]> = [];
  chars.forEach((char, index) => {
    if (!/\d/.test(char)) return;
    const strip = strips[digit++];
    const previous = old[index - shift];
    const from = previous && /\d/.test(previous) ? Number(previous) : 0;
    strip.style.transition = "none";
    strip.style.transform = `translateY(${-from * 10}%)`;
    targets.push([strip, Number(char), from]);
  });
  void element.offsetWidth;
  // Changed digits roll, the right-most first.
  let order = 0;
  for (let index = targets.length - 1; index >= 0; index--) {
    const [strip, to, from] = targets[index];
    strip.style.transition = "";
    if (to !== from) strip.style.transitionDelay = `${order++ * 40}ms`;
    strip.style.transform = `translateY(${-to * 10}%)`;
  }
}

/** Words of `element` come in one after another out of a blur. */
export function blurIn(element: HTMLElement, step = 60): void {
  if (reducedMotion() || element.dataset.blurred) return;
  element.dataset.blurred = "1";
  let index = 0;
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const parts = (node.textContent ?? "").split(/(\s+)/);
    const pieces = document.createDocumentFragment();
    for (const part of parts) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        pieces.append(part);
        continue;
      }
      const word = document.createElement("span");
      word.className = "blur-word";
      word.style.setProperty("--w", String(index++));
      word.style.setProperty("--step", `${step}ms`);
      word.textContent = part;
      pieces.append(word);
    }
    node.replaceWith(pieces);
  }
}

/** A check mark that draws itself; `ring` also draws the circle around it. */
export function drawnCheck(size = 16, ring = true): string {
  return `<svg class="drawn-check${ring ? " has-ring" : ""}" viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${
    ring ? `<circle class="dc-ring" cx="12" cy="12" r="10.25" pathLength="1"/>` : ""
  }<path class="dc-tick" d="${ring ? "M7.4 12.3l3.1 3.1 6.1-6.5" : "M5 12.5l4.4 4.4L19 7.4"}" pathLength="1"/></svg>`;
}

/** Grey placeholder blocks with a light sweep, shaped like the account page's Overview. */
export function profileSkeleton(): string {
  const box = (className: string) => `<span class="skeleton ${className}"></span>`;
  return `<div class="skeleton-page" aria-busy="true">
    <div class="skeleton-row">${box("sk-rank")}${box("sk-rank")}${box("sk-rank")}</div>
    ${box("sk-chart")}
    <div class="skeleton-row">
      <div class="skeleton-col">${box("sk-title")}${box("sk-line")}${box("sk-line")}${box("sk-line short")}</div>
      <div class="skeleton-col">${box("sk-title")}${box("sk-line")}${box("sk-line")}${box("sk-line short")}</div>
    </div>
    ${[0, 1, 2].map(() => `<div class="sk-game">${box("sk-dot")}<div class="skeleton-col">${box("sk-line")}${box("sk-line short")}</div></div>`).join("")}
  </div>`;
}
