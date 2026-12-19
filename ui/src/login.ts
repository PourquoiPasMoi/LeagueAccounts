// Sign-in progress as a small floating island at the top of the window: the
// app stays usable while the backend reports each step ("login-step" events).

import { accountLabel, type AccountView, type LoginStep, type LoginUpdate } from "./api";
import { $, esc, fragment, leave, reducedMotion } from "./dom";
import { drawnCheck } from "./anim";
import { t, type MessageKey } from "./i18n";
import { icon } from "./icons";
import { morphLoader } from "./loader";
import { rankEmblem, type RankEmblem } from "./rankemblem";

type StepState = "pending" | "active" | "done" | "error";

const LABELS: Record<LoginStep, MessageKey> = {
  closeLeague: "login.step.closeLeague",
  openClient: "login.step.openClient",
  signOut: "login.step.signOut",
  signIn: "login.step.signIn",
  verification: "login.step.verification",
  focus: "login.step.focus",
  type: "login.step.type",
  launchGame: "login.step.launchGame",
  updating: "login.step.updating",
  done: "login.step.done",
};

export interface LoginOverlay {
  step(step: LoginStep): void;
  update(progress: LoginUpdate | null): void;
  succeed(title: string, detail: string): void;
  finishInClient(): void;
  fail(message: string, title?: string): void;
  /** A second login was asked for while this one runs: draw the eye to it. */
  nudge(): void;
  close(): void;
  /** How long a success stays on screen before the island may close. */
  readonly lingerMs: number;
}

/** Minutes and seconds (or hours), matching the client's compact style. */
function formatRemaining(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${minutes}:${ss}`;
}

/** A small square flies from the pressed button into the island's mark. */
function flight(from: HTMLElement | null | undefined, to: HTMLElement): void {
  if (!from || !from.isConnected || reducedMotion()) return;
  const start = from.getBoundingClientRect();
  const end = to.getBoundingClientRect();
  if (!start.width || !end.width) return;
  const spark = document.createElement("span");
  spark.className = "login-spark";
  document.body.append(spark);
  const x0 = start.left + start.width / 2 - 5;
  const y0 = start.top + start.height / 2 - 5;
  const x1 = end.left + end.width / 2 - 5;
  const y1 = end.top + end.height / 2 - 5;
  // A soft arc: the midpoint is lifted toward the top of the window.
  const mx = (x0 + x1) / 2;
  const my = Math.min(y0, y1) - Math.min(120, Math.abs(x1 - x0) * 0.25 + 40);
  spark
    .animate(
      [
        { transform: `translate(${x0}px, ${y0}px) scale(.6) rotate(0deg)`, opacity: 0, borderRadius: "1px" },
        { transform: `translate(${x0}px, ${y0}px) scale(1.2) rotate(0deg)`, opacity: 1, offset: 0.12 },
        { transform: `translate(${mx}px, ${my}px) scale(1) rotate(180deg)`, opacity: 1, borderRadius: "50%", offset: 0.55 },
        { transform: `translate(${x1}px, ${y1}px) scale(.5) rotate(360deg)`, opacity: 0.2, borderRadius: "2px" },
      ],
      { duration: 620, easing: "cubic-bezier(.45, 0, .2, 1)" },
    )
    .finished.then(
      () => {
        spark.remove();
        to.classList.remove("is-caught");
        void to.offsetWidth;
        to.classList.add("is-caught");
      },
      () => spark.remove(),
    );
}

export function openLoginOverlay(options: {
  account: AccountView;
  tier: string;
  viaRiot: boolean;
  closeLeague: boolean;
  launchGame: boolean;
  onCancel: () => void;
  /** The button that started the login (the island's entrance comes from it). */
  origin?: HTMLElement | null;
}): LoginOverlay {
  // Starting the client and waiting for its session are one action, and so
  // are finding the form, typing and confirming.
  const steps: LoginStep[] = options.viaRiot
    ? [
        ...(options.closeLeague ? (["closeLeague"] as LoginStep[]) : []),
        "openClient",
        "signOut",
        "signIn",
        ...(options.launchGame ? (["launchGame"] as LoginStep[]) : []),
      ]
    : ["focus", "type"];
  const states = new Map<LoginStep, StepState>(steps.map((step) => [step, "pending"]));
  // A patch replaces the launch label; it is not a separate row.
  let updating = false;
  let updatePercent: number | null = null;
  let finished = false;
  const label = (step: LoginStep) => {
    if (step === "launchGame" && updating) return t("login.step.updating");
    return step === "focus" && !options.viaRiot ? t("login.step.focusPrevious") : t(LABELS[step]);
  };

  // Only one island at a time (a quick retry replaces the old one at once).
  document.querySelectorAll(".login-island").forEach((old) => old.remove());

  const island = fragment(`
    <section class="login-island" role="status" aria-live="polite" aria-label="${esc(t("login.title"))}">
      <div class="li-head">
        <span class="li-mark" aria-hidden="true"></span>
        <div class="li-text">
          <div class="li-title"><strong class="li-state">${esc(t("login.title"))}</strong><span class="li-name">${esc(accountLabel(options.account))}</span></div>
          <div class="li-line"><span class="li-label"></span></div>
        </div>
        <span class="li-count" aria-hidden="true"></span>
        <button class="li-btn li-toggle" type="button" data-login="toggle" aria-expanded="false" aria-label="${esc(t("login.details"))}" data-tooltip="${esc(t("login.details"))}">${icon("chevron-down", 14)}</button>
        <button class="li-btn li-close" type="button" data-login="cancel" aria-label="${esc(t("common.cancel"))}" data-tooltip="${esc(t("common.cancel"))}">${icon("x", 12)}</button>
      </div>
      <div class="li-track" role="progressbar" aria-label="${esc(t("login.title"))}" aria-valuemin="0" aria-valuemax="${steps.length}" aria-valuenow="0">
        ${steps.map((step) => `<i data-step="${step}" class="pending" style="--n:${steps.indexOf(step)}"></i>`).join("")}
      </div>
      <div class="li-more">
        <div class="li-more-inner">
          <ol class="login-steps">
            ${steps
              .map(
                (step, index) => `<li data-step="${step}" class="pending" style="--i:${index}">
                  <span class="step-icon"></span><span class="step-label">${esc(label(step))}</span>
                </li>`,
              )
              .join("")}
          </ol>
          <div class="login-update" hidden>
            <span class="login-update-percent"></span>
            <span class="login-update-eta" hidden></span>
          </div>
        </div>
      </div>
    </section>`);
  document.body.append(island);
  const mark = $(".li-mark", island);
  const track = $(".li-track", island);
  const count = $(".li-count", island);
  const closeButton = $<HTMLButtonElement>('[data-login="cancel"]', island);
  mark.append(morphLoader("sm"));
  flight(options.origin, mark);
  // The account's own rank emblem (League's rank-up clip) replaces the loader when League is installed.
  let emblem: RankEmblem | null = null;
  void rankEmblem(options.tier).then((found) => {
    if (!found) return;
    if (finished || closing) return found.stop();
    emblem = found;
    island.classList.add("has-emblem", "is-ranked");
    mark.replaceChildren(found.element);
  });

  /** The line under the name: the new text slides in, the old one slides out. */
  const setLine = (text: string, tone: "" | "message" = "") => {
    const line = $(".li-line", island);
    const current = line.querySelector<HTMLElement>(".li-label:not(.is-out)");
    if (current && current.textContent === text) {
      current.classList.toggle("is-message", tone === "message");
      return;
    }
    const next = document.createElement("span");
    next.className = `li-label${tone === "message" ? " is-message" : ""}`;
    next.textContent = text;
    if (current && current.textContent && !reducedMotion()) {
      current.classList.add("is-out");
      window.setTimeout(() => current.remove(), 320);
      next.classList.add("is-in");
    } else {
      current?.remove();
    }
    line.append(next);
  };

  const render = () => {
    let done = 0;
    steps.forEach((step) => {
      const state = states.get(step) ?? "pending";
      if (state === "done") done++;
      const segment = $(`.li-track [data-step="${step}"]`, island);
      if (segment.className !== state) segment.className = state;
      const item = $(`.login-steps [data-step="${step}"]`, island);
      const text = label(step);
      const caption = $(".step-label", item);
      if (caption.textContent !== text) caption.textContent = text;
      if (item.className === state) return;
      item.className = state;
      const icons: Record<StepState, string> = { pending: "", active: "", done: drawnCheck(16), error: icon("x", 11) };
      const box = $(".step-icon", item);
      box.innerHTML = icons[state];
      if (state === "active") box.append(morphLoader("sm"));
    });
    const current = steps.find((step) => states.get(step) === "active");
    // The game's patch fills the launch segment as it downloads.
    const launch = track.querySelector<HTMLElement>('[data-step="launchGame"]');
    launch?.style.setProperty("--p", updating && updatePercent !== null ? String(updatePercent / 100) : "");
    if (!finished) {
      count.textContent = updating && updatePercent !== null ? `${updatePercent}%` : `${Math.min(steps.length, done + (current ? 1 : 0))}/${steps.length}`;
      if (current) setLine(label(current));
    }
    track.setAttribute("aria-valuenow", String(done));
    track.setAttribute("aria-valuetext", current ? label(current) : t(done === steps.length ? "login.step.done" : "login.title"));
  };

  const hideUpdate = () => {
    $(".login-update", island).hidden = true;
    updatePercent = null;
  };

  /** The mark's end state: a check, an alert or a cross, caught with a small bounce. */
  const showResult = (kind: "success" | "info" | "error") => {
    island.classList.remove("has-emblem");
    mark.innerHTML = kind === "error" ? icon("x", 14) : kind === "info" ? icon("alert", 15) : drawnCheck(22);
    mark.classList.remove("is-caught");
    void mark.offsetWidth;
    mark.classList.add("is-caught");
  };

  const finish = (kind: "success" | "info" | "error", title: string, message: string) => {
    finished = true;
    hideUpdate();
    island.classList.add(`is-${kind}`, "is-finished");
    $(".li-state", island).textContent = title;
    const shown = emblem;
    if (shown && kind === "success") {
      // The emblem bursts into light first, then the check lands where it was.
      island.classList.add("is-bursting");
      void shown.succeed().then(() => {
        island.classList.remove("is-bursting");
        if (!closing) showResult(kind);
      });
    } else {
      shown?.stop();
      showResult(kind);
    }
    count.textContent = "";
    if (message) setLine(message, "message");
    track.setAttribute("aria-valuetext", title);
    closeButton.disabled = false;
    closeButton.dataset.login = "close";
    closeButton.setAttribute("aria-label", t("common.close"));
    closeButton.dataset.tooltip = t("common.close");
  };

  let closing = false;
  const api: LoginOverlay = {
    step(step) {
      if (finished) return;
      if (step === "verification") {
        island.classList.add("needs-you");
        setLine(t("login.step.verification"), "message");
        track.setAttribute("aria-valuetext", t("login.step.verification"));
        return;
      }
      island.classList.remove("needs-you");
      if (step === "updating") {
        // A patch belongs to the launch row: keep it active and say what is happening.
        if (!states.has("launchGame")) return;
        updating = true;
        const index = steps.indexOf("launchGame");
        steps.forEach((candidate, position) => {
          if (position < index && states.get(candidate) !== "error") states.set(candidate, "done");
        });
        states.set("launchGame", "active");
        render();
        return;
      }
      if (step === "launchGame") {
        updating = false;
        hideUpdate();
      }
      if (step === "done") {
        updating = false;
        steps.forEach((candidate) => {
          if (states.get(candidate) !== "error") states.set(candidate, "done");
        });
        render();
        return;
      }
      if (!states.has(step)) return;
      const index = steps.indexOf(step);
      steps.forEach((candidate, position) => {
        const state = states.get(candidate);
        // Steps passed over (such as signing out when nobody was signed in) count as done.
        if (position < index && state !== "error") states.set(candidate, "done");
        if (position > index) states.set(candidate, "pending");
      });
      states.set(step, "active");
      render();
    },
    update(progress) {
      const line = $(".login-update", island);
      if (!progress || progress.percent === null) {
        line.hidden = true;
        updatePercent = null;
        render();
        return;
      }
      const percent = Math.round(Math.min(100, Math.max(0, progress.percent)));
      updatePercent = percent;
      $(".login-update-percent", line).textContent = t("login.update.percent", { percent });
      const eta = $(".login-update-eta", line);
      const remaining = progress.remainingMs ?? 0;
      eta.hidden = remaining <= 0;
      if (remaining > 0) eta.textContent = t("login.update.remaining", { time: formatRemaining(remaining) });
      line.hidden = false;
      render();
    },
    succeed(title, detail) {
      api.step("done");
      finish("success", title, detail);
    },
    finishInClient() {
      updating = false;
      steps.forEach((step) => {
        if (states.get(step) === "active" && step !== "signIn") states.set(step, "done");
      });
      render();
      finish("info", t("login.finishTitle"), t("toast.finishSignIn"));
    },
    fail(message, title = t("login.failed")) {
      updating = false;
      steps.forEach((step) => {
        if (states.get(step) === "active") states.set(step, "error");
      });
      render();
      finish("error", title, message);
    },
    nudge() {
      if (reducedMotion()) return;
      island.classList.remove("is-nudged");
      void island.offsetWidth;
      island.classList.add("is-nudged");
    },
    get lingerMs() {
      return emblem ? 3000 : 2200;
    },
    close() {
      if (closing) return;
      closing = true;
      emblem?.stop();
      if (island.isConnected) void leave(island, "li-out");
    },
  };

  island.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-login]");
    if (!button) {
      // A click on the island itself opens or folds the steps.
      if (!(event.target as HTMLElement).closest(".li-more")) $<HTMLButtonElement>('[data-login="toggle"]', island).click();
      return;
    }
    const action = button.dataset.login;
    if (action === "toggle") {
      const open = !island.classList.contains("is-open");
      island.classList.toggle("is-open", open);
      button.setAttribute("aria-expanded", String(open));
    } else if (action === "cancel") {
      button.disabled = true;
      island.classList.add("is-cancelling");
      options.onCancel();
    } else if (action === "close") {
      api.close();
    }
  });
  // Esc only matters while the keyboard is inside the island; the app keeps its own keys.
  island.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    if (finished) api.close();
    else closeButton.click();
  });
  render();
  return api;
}
