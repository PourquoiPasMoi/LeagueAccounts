import { t } from "./i18n";
import { hydrateIcons, icon } from "./icons";
import { drawnCheck } from "./anim";
import { MORPH_OUT_MS, morphLeaving } from "./morph";

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape untrusted text (account names, descriptions) for HTML templates. */
export const esc = (value: string): string => value.replace(/[&<>"']/g, (char) => ESCAPES[char]);

export const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T => {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
};

export function fragment(html: string): HTMLElement {
  const template = document.createElement("template");
  template.innerHTML = html.trim();
  const element = template.content.firstElementChild as HTMLElement;
  hydrateIcons(element);
  return element;
}

export const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Remove an element after its exit animation (or immediately without motion). */
export function leave(element: HTMLElement, className = "leaving"): Promise<void> {
  return new Promise((resolve) => {
    if (reducedMotion()) {
      element.remove();
      resolve();
      return;
    }
    const panel = morphLeaving(element);
    element.classList.add(className);
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      element.remove();
      resolve();
    };
    if (panel) {
      // Wait for the window to land back where it came from, not for the dim layer.
      panel.addEventListener("animationend", (event) => { if (event.target === panel) done(); });
      setTimeout(done, MORPH_OUT_MS + 120);
    } else {
      element.addEventListener("animationend", done, { once: true });
      setTimeout(done, 450);
    }
  });
}

// ---------------------------------------------------------------- toasts

type ToastKind = "success" | "error" | "info";

const TOAST_ICONS: Record<ToastKind, string> = { success: "check", error: "alert", info: "info" };

export function toast(kind: ToastKind, title: string, message = "", duration = 3200): void {
  const root = $("#toasts");
  wireToastStack(root);
  const element = fragment(`
    <div class="toast toast-${kind}" role="status" style="--life:${duration}ms">
      <span class="toast-icon">${kind === "success" ? drawnCheck(16, false) : icon(TOAST_ICONS[kind], 16)}</span>
      <div class="toast-body">
        <strong>${esc(title)}</strong>
        ${message ? `<span>${esc(message)}</span>` : ""}
      </div>
      <button class="toast-close" aria-label="${esc(t("common.close"))}">${icon("x", 14)}</button>
      <span class="toast-life"></span>
    </div>`);
  root.append(element);
  while (root.querySelectorAll(".toast:not(.toast-out)").length > 4) root.querySelector(".toast:not(.toast-out)")?.remove();
  let gone = false;
  const dismiss = () => {
    if (gone) return;
    gone = true;
    void leave(element, "toast-out").then(() => stackToasts(root));
    stackToasts(root);
  };
  element.querySelector("button")?.addEventListener("click", dismiss);
  swipeAway(element, dismiss);
  // The clock stops while the pointer is over the stack.
  let left = duration;
  let since = Date.now();
  let timer = setTimeout(dismiss, left);
  toastClocks.set(element, {
    pause: () => {
      clearTimeout(timer);
      left = Math.max(800, left - (Date.now() - since));
    },
    resume: () => {
      since = Date.now();
      timer = setTimeout(dismiss, left);
    },
  });
  stackToasts(root);
}

const toastClocks = new WeakMap<HTMLElement, { pause: () => void; resume: () => void }>();

/** Toasts sit on one another like a deck; the pointer over them spreads them out. */
function stackToasts(root: HTMLElement): void {
  const live = [...root.querySelectorAll<HTMLElement>(".toast:not(.toast-out)")].reverse();
  const gap = 10;
  let open = 0;
  live.forEach((element, index) => {
    element.style.setProperty("--n", String(index));
    element.style.setProperty("--y-stack", `${-index * 12}px`);
    element.style.setProperty("--y-open", `${-open}px`);
    element.style.zIndex = String(100 - index);
    element.classList.toggle("is-hidden-deep", index > 2);
    element.classList.toggle("is-front", index === 0);
    open += element.offsetHeight + gap;
  });
  const front = live[0]?.offsetHeight ?? 0;
  root.style.setProperty("--stack-h", `${front + Math.min(live.length - 1, 2) * 12}px`);
  root.style.setProperty("--open-h", `${Math.max(0, open - gap)}px`);
}

function wireToastStack(root: HTMLElement): void {
  if (root.dataset.stack) return;
  root.dataset.stack = "1";
  const each = (action: "pause" | "resume") =>
    root.querySelectorAll<HTMLElement>(".toast:not(.toast-out)").forEach((element) => toastClocks.get(element)?.[action]());
  root.addEventListener("pointerenter", () => {
    root.classList.add("is-open");
    each("pause");
  });
  root.addEventListener("pointerleave", () => {
    root.classList.remove("is-open");
    each("resume");
  });
}

/** Drag a toast sideways to throw it away. */
function swipeAway(element: HTMLElement, dismiss: () => void): void {
  let start: number | null = null;
  let moved = 0;
  element.addEventListener("pointerdown", (event) => {
    if ((event.target as HTMLElement).closest("button")) return;
    start = event.clientX;
    moved = 0;
    element.setPointerCapture(event.pointerId);
    element.classList.add("is-dragging");
  });
  element.addEventListener("pointermove", (event) => {
    if (start == null) return;
    moved = Math.max(0, event.clientX - start);
    element.style.setProperty("--drag", `${moved}px`);
  });
  const end = () => {
    if (start == null) return;
    start = null;
    element.classList.remove("is-dragging");
    if (moved > 90) {
      element.classList.add("is-thrown");
      dismiss();
    } else element.style.setProperty("--drag", "0px");
  };
  element.addEventListener("pointerup", end);
  element.addEventListener("pointercancel", end);
}

// ---------------------------------------------------------------- modals

export interface ModalAction {
  label: string;
  kind?: "primary" | "danger" | "ghost";
  value: string;
}

/**
 * Show a modal; resolves with the clicked action value, or null on dismiss.
 * `onSubmit` can validate a form and keep the modal open by returning false.
 * While a submission is pending the controls are disabled and the modal cannot
 * be dismissed, so a slow save cannot be duplicated or raced.
 */
export function modal(options: {
  title: string;
  body: string;
  actions: ModalAction[];
  wide?: boolean;
  /// Extra class on the dialog, for dialogs with their own layout.
  className?: string;
  /// Stack the footer actions vertically; for dialogs whose labels are long
  /// enough that a single row would overflow the modal width.
  stacked?: boolean;
  onOpen?: (root: HTMLElement) => void;
  onSubmit?: (value: string, root: HTMLElement) => boolean | Promise<boolean>;
  /// Asked before closing without saving (X, Esc, outside click, `cancelValue`):
  /// "close" closes, "stay" keeps the dialog, "save" runs the primary action.
  confirmClose?: () => Promise<"close" | "stay" | "save">;
  /// The action that means "close without saving" (goes through `confirmClose`).
  cancelValue?: string;
}): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = fragment(`
      <div class="overlay">
        <div class="modal${options.wide ? " modal-wide" : ""}${options.className ? ` ${options.className}` : ""}" role="dialog" aria-modal="true" aria-label="${esc(options.title)}">
          <header class="modal-head">
            <h2>${esc(options.title)}</h2>
          </header>
          <div class="modal-close-mount">
            <button class="modal-close" data-value="__close" aria-label="${esc(t("common.close"))}"><span></span></button>
          </div>
          <form class="modal-body" novalidate>${options.body}</form>
          <footer class="modal-foot${options.stacked ? " is-stacked" : ""}">
            ${options.actions
              .map(
                (action) =>
                  `<button class="btn btn-${action.kind ?? "ghost"}" data-value="${esc(action.value)}">${esc(action.label)}</button>`,
              )
              .join("")}
          </footer>
        </div>
      </div>`);
    const previousFocus = document.activeElement as HTMLElement | null;
    $("#modal-root").append(overlay);
    options.onOpen?.(overlay);
    const fields = overlay.querySelector<HTMLElement>("input, textarea, select");
    /** A no-input danger confirm defaults to its cancel action, not the danger. */
    const defaultAction = (): ModalAction | undefined => {
      if (!fields && options.actions.some((action) => action.kind === "danger")) {
        return options.actions.find((action) => action.kind !== "danger");
      }
      return options.actions.find((action) => action.kind === "primary" || action.kind === "danger");
    };
    const actionButtons = [...overlay.querySelectorAll<HTMLButtonElement>(".modal-foot button[data-value]")];
    const defaultButton = actionButtons.find((button) => button.dataset.value === defaultAction()?.value);
    (fields ?? defaultButton ?? overlay.querySelector<HTMLElement>(".modal-close"))?.focus();

    let closed = false;
    let submitting = false;
    const wasDisabled = new Map<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, boolean>();
    const lock = (locked: boolean) => {
      if (locked) {
        overlay.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
          "button, input, select, textarea",
        ).forEach((control) => {
          wasDisabled.set(control, control.disabled);
          control.disabled = true;
        });
      } else {
        wasDisabled.forEach((original, control) => {
          control.disabled = original;
        });
        wasDisabled.clear();
      }
    };
    const close = (value: string | null) => {
      if (closed) return;
      closed = true;
      document.removeEventListener("keydown", onKey, true);
      void leave(overlay, "overlay-out");
      previousFocus?.focus?.();
      resolve(value);
    };
    const submit = async (value: string) => {
      if (closed || submitting) return;
      if (!options.onSubmit) {
        close(value);
        return;
      }
      submitting = true;
      lock(true);
      let accepted = false;
      try {
        accepted = await options.onSubmit(value, overlay);
      } catch {
        // A failed save leaves the form open so it can be submitted again.
        return;
      } finally {
        submitting = false;
        lock(false);
      }
      if (closed || !accepted) return;
      close(value);
    };
    let asking = false;
    /** Close without saving, after asking when the dialog wants that. */
    const tryClose = async (value: string | null) => {
      if (closed || submitting || asking) return;
      if (!options.confirmClose) return close(value);
      asking = true;
      const choice = await options.confirmClose();
      asking = false;
      if (choice === "close") close(value);
      else if (choice === "save") {
        const primary = defaultAction();
        if (primary) void submit(primary.value);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      // A child dialog owns the keyboard until it closes. Ignore its exit
      // animation too, so the editor becomes active as soon as it is dismissed.
      const top = [...document.querySelectorAll("#modal-root > .overlay:not(.overlay-out)")].at(-1);
      if (closed || top !== overlay) return;
      if (event.key === "Tab") {
        const focusable = [...overlay.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex='0']")]
          .filter(control => control.getClientRects().length > 0);
        const first = focusable[0];
        const last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!submitting) void tryClose(null);
      }
    };
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay && !submitting) void tryClose(null);
    });
    overlay.querySelectorAll<HTMLButtonElement>("[data-value]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.preventDefault();
        if (submitting) return;
        const value = button.dataset.value ?? "";
        if (value === "__close") void tryClose(null);
        else if (options.cancelValue !== undefined && value === options.cancelValue) void tryClose(value);
        else void submit(value);
      });
    });
    overlay.querySelector("form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const primary = defaultAction();
      if (primary) void submit(primary.value);
    });
  });
}

// ---------------------------------------------------------------- context menu

export interface MenuItem {
  label: string;
  icon: string;
  danger?: boolean;
  run: () => void;
}

// The client's context menus have no separators or shortcut chips.
export function contextMenu(x: number, y: number, items: MenuItem[]): void {
  closeMenu();
  const menu = fragment(`
    <div class="menu" role="menu">
      ${items
        .map(
          (item, index) => `<button class="menu-item${item.danger ? " danger" : ""}" role="menuitem" data-index="${index}">
                 ${icon(item.icon, 15)}<span>${esc(item.label)}</span>
               </button>`,
        )
        .join("")}
    </div>`);
  $("#menu-root").append(menu);
  const { innerWidth, innerHeight } = window;
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - rect.height - 8)}px`;
  menu.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-index]");
    if (!button) return;
    const item = items[Number(button.dataset.index)];
    closeMenu();
    item.run();
  });
  setTimeout(() => {
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("blur", closeMenu);
  });
}

function outside(event: MouseEvent) {
  if (!(event.target as HTMLElement).closest(".menu")) closeMenu();
}

function escape(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.stopPropagation();
    closeMenu();
  }
}

export function closeMenu(): void {
  document.removeEventListener("mousedown", outside, true);
  document.removeEventListener("keydown", escape, true);
  window.removeEventListener("blur", closeMenu);
  document.querySelectorAll<HTMLElement>("#menu-root .menu").forEach((menu) => void leave(menu, "menu-out"));
}
