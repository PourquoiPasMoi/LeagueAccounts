// Animated card edge on the main page's account cards: a blob in the card's rank
// colours (--tier, set by updateCard) travels around its border.
// Each card gets one empty <i class="blob-edge">; blobedge.css draws it.
// Each card starts at a random point of the loop so they don't move in step.

const CARDS = ".card";

function dress(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>(CARDS).forEach((card) => {
    if (card.querySelector(":scope > .blob-edge")) return;
    const edge = document.createElement("i");
    edge.className = "blob-edge";
    edge.setAttribute("aria-hidden", "true");
    edge.style.setProperty("--blob-delay", `${(-Math.random() * 9).toFixed(2)}s`);
    card.classList.add("has-blob-edge");
    card.prepend(edge);
  });
}

let wired = false;
export function initBlobEdges(): void {
  if (wired) return;
  wired = true;
  dress(document);
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; dress(document); });
  }).observe(document.body, { childList: true, subtree: true });
}
