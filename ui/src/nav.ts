// Top navigation of the Clean design. The menu buttons are the same ones the Classic design shows in its dock;
// here they sit in the title bar as tabs: the open page is marked, a click on another tab closes the open page
// first, and "Accounts" closes whatever is open. The game switch and "Add account" move into the page header.
import { design, onDesign } from "./design";

/** Page roots, by the menu action that opens them. */
const PAGES: [action: string, selector: string][] = [
  ["settings", "#modal-root > .overlay > .settings-modal"],
  ["overview", "#modal-root > .overlay > .overview-modal"],
  // After the overview: the Notes window takes its page frame.
  ["notes", "#modal-root > .overlay > .notes-modal"],
  ["collection", "#modal-root > .col-overlay"],
  ["recordings", "#modal-root > .rec-overlay"],
  ["music", "#modal-root > .music-overlay"],
  ["patch-notes", "#modal-root > .pn-overlay"],
  ["game-settings", "#modal-root > .gs-overlay"],
  ["builds", "body > .builds-overlay"],
];
const LEAVING = ":not(.overlay-out):not(.profile-out)";
const CLOSERS = ".modal-close, .profile-close";

function openPages(): { action: string; root: HTMLElement }[] {
  const found: { action: string; root: HTMLElement }[] = [];
  for (const [action, selector] of PAGES) {
    const element = document.querySelector<HTMLElement>(selector);
    const root = element?.closest<HTMLElement>(".overlay, .profile-overlay") ?? element;
    if (root && root.matches(LEAVING)) found.push({ action, root });
  }
  // An account's page belongs to "Accounts".
  document.querySelectorAll<HTMLElement>(`body > .profile-overlay:not(.builds-overlay)${LEAVING}`).forEach((root) => found.push({ action: "home", root }));
  return found;
}

function mark(): void {
  const dock = document.querySelector<HTMLElement>(".dock");
  if (!dock) return;
  const open = openPages().filter((page) => page.action !== "home");
  const current = open.length ? open[open.length - 1].action : "home";
  // The main page hides under an open one (the Clean design's pages let the background through).
  if (openPages().length) document.documentElement.dataset.page = current;
  else delete document.documentElement.dataset.page;
  dock.querySelectorAll<HTMLElement>("[data-action]").forEach((button) => {
    if (button.dataset.action === current) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
}

function closeAll(): void {
  for (const { root } of openPages()) root.querySelector<HTMLElement>(CLOSERS)?.click();
}

/** Where the game switch and the add button live in each design. */
function place(): void {
  const light = design() === "clean";
  const bar = document.querySelector<HTMLElement>(".titlebar");
  const dock = document.querySelector<HTMLElement>(".dock");
  const tools = document.querySelector<HTMLElement>(".collection-summary");
  const mode = document.querySelector<HTMLElement>(".mode-switch");
  const add = document.querySelector<HTMLElement>("#open-add");
  if (!bar || !dock || !tools || !mode || !add) return;
  if (light) {
    tools.prepend(mode);
    tools.append(add);
  } else {
    bar.querySelector(".brand")?.after(mode);
    dock.append(add);
  }
}

export function initNav(): void {
  const dock = document.querySelector<HTMLElement>(".dock");
  if (!dock || dock.dataset.nav) return;
  dock.dataset.nav = "1";
  place();
  onDesign(() => {
    place();
    mark();
  });

  // Before the button's own handler: leave the open page, or do nothing when it is already the one shown.
  dock.addEventListener(
    "click",
    (event) => {
      if (design() !== "clean") return;
      const button = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
      if (!button) return;
      const action = button.dataset.action;
      const open = openPages();
      if (action === "home") return closeAll();
      if (open.some((page) => page.action === action)) {
        event.stopPropagation();
        return;
      }
      closeAll();
    },
    true,
  );

  let queued = false;
  const later = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      mark();
    });
  };
  const watch = new MutationObserver(later);
  watch.observe(document.body, { childList: true });
  const modals = document.querySelector("#modal-root");
  if (modals) watch.observe(modals, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  mark();
}
