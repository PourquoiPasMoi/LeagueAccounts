// The weekly recap builder: whose week and which one on the left, the picture
// redrawn live on the right; save it, copy it, or post it to Discord. The
// figures come from the backend (`weekly_recap`), the picture from
// `recapimage.ts`. It looks and behaves like the patch notes report builder.
import { ApiError, accountLabel, api, type AccountView, type Key, type Recap, type RecapPeriod } from "./api";
import { loadChampions } from "./champions";
import { wireDiscordConnect } from "./discordlink";
import { $, esc, fragment, leave, modal, toast } from "./dom";
import { icon } from "./icons";
import { errorText, t, type MessageKey } from "./i18n";
import { paintRecap, type RecapImage, type RecapSections } from "./recapimage";
import { exportPicture, type Exported } from "./reportimage";
import "./patchnotes.css";
import "./recap.css";

/// Megabytes: Discord's free upload limit is 10 MB.
const MAX_MB = 9.7;
const PREFS = "recapPrefs";
/// Shared with the clip's "Post to Discord" dialog: the channels ticked last time.
const HOOKS = "recDiscordHooks";

const TOGGLES = ["hide", "days", "ranked", "champions", "best", "credit"] as const;
type Toggle = (typeof TOGGLES)[number];

interface Prefs extends Record<Toggle, boolean> {
  sharp: number;
}

function prefs(): Prefs {
  const base: Prefs = { hide: false, days: true, ranked: true, champions: true, best: true, credit: true, sharp: 2 };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS) ?? "{}") as Partial<Prefs>;
    for (const key of TOGGLES) if (typeof saved[key] === "boolean") base[key] = saved[key];
    if ([1, 2, 3].includes(Number(saved.sharp))) base.sharp = Number(saved.sharp);
  } catch {
    // The usual choices.
  }
  return base;
}

const LABELS: Record<Toggle, MessageKey> = {
  hide: "recap.hideNames",
  days: "recap.days",
  ranked: "recap.ranked",
  champions: "recap.champions",
  best: "recap.best",
  credit: "report.credit",
};

const keyOf = (account: { accountId: string; region: string }): string => `${account.region}:${account.accountId}`;
const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(2);
const describe = (error: unknown): string => (error instanceof ApiError ? errorText(error.code, error.detail) : String(error));

let opened = false;

/** Open the builder on one account, or on all of them (null). */
export async function openRecap(preselect: Key | null = null): Promise<void> {
  if (opened) return;
  opened = true;
  let accounts: AccountView[] = [];
  try {
    [accounts] = await Promise.all([api.listAccounts(), loadChampions().catch(() => undefined)]);
  } catch (error) {
    opened = false;
    toast("error", t("recap.title"), describe(error));
    return;
  }
  const state = prefs();
  let chosen = preselect && accounts.some((account) => keyOf(account) === keyOf(preselect)) ? keyOf(preselect) : "";
  let period: RecapPeriod = "recent";
  let title = t("recap.title");
  let recap: Recap | null = null;
  /// Each change gets a number: slower, older work is dropped.
  let turn = 0;
  let ready: Exported | null = null;
  let saved = "";
  let busy = false;
  let fit = true;

  const overlay = fragment(`
    <div class="overlay pr-overlay recap-overlay">
      <div class="modal pr-modal" role="dialog" aria-modal="true" aria-label="${esc(t("recap.title"))}">
        <div class="modal-close-mount">
          <button class="modal-close" data-pr="close" aria-label="${esc(t("common.close"))}"><span></span></button>
        </div>
        <header class="pr-head"><h2>${esc(t("recap.title"))}</h2><p>${esc(t("recap.intro"))}</p></header>
        <div class="pr-layout">
          <aside class="pr-options">
            <div class="pr-scroll">
              <section class="pr-group">
                <label class="field"><span>${esc(t("recap.account"))}</span>
                  <span class="select-wrap"><select data-recap-account>
                    <option value="">${esc(t("recap.allAccounts"))}</option>
                    ${accounts.map((account) => `<option value="${esc(keyOf(account))}"${keyOf(account) === chosen ? " selected" : ""}>${esc(accountLabel(account))}</option>`).join("")}
                  </select></span></label>
                <div class="segmented recap-period" data-recap-period>
                  <button type="button" data-value="recent">${esc(t("recap.recent"))}</button><button type="button" data-value="last">${esc(t("recap.last"))}</button>
                </div>
                <label class="field"><span>${esc(t("report.heading"))}</span><input type="text" data-recap-title maxlength="60" value="${esc(title)}" spellcheck="false"/></label>
              </section>
              <section class="pr-group">
                <header class="pr-group-head"><h3>${esc(t("report.content"))}</h3></header>
                ${TOGGLES.map((key) => `<label class="toggle-row"><span class="toggle-text"><strong>${esc(t(LABELS[key]))}</strong></span><input type="checkbox" data-recap-toggle="${key}"/><span class="switch"></span></label>`).join("")}
              </section>
              <section class="pr-group">
                <header class="pr-group-head"><h3>${esc(t("report.file"))}</h3></header>
                <div class="pr-line"><span>${esc(t("report.sharpness"))}</span><div class="segmented" data-recap-sharp><button type="button" data-value="1">${esc(t("report.sharp1"))}</button><button type="button" data-value="2">${esc(t("report.sharp2"))}</button><button type="button" data-value="3">${esc(t("report.sharp3"))}</button></div></div>
              </section>
            </div>
            <footer class="pr-foot">
              <p class="pr-info" data-pr-info></p>
              <div class="pr-actions recap-actions">
                <button type="button" class="btn btn-ghost" data-pr="show" hidden>${icon("folder-open", 14)}<span>${esc(t("report.show"))}</span></button>
                <button type="button" class="btn btn-ghost" data-pr="copy">${icon("copy", 14)}<span>${esc(t("recap.copy"))}</span></button>
                <button type="button" class="btn btn-ghost" data-pr="post">${icon("send", 14)}<span>${esc(t("rec.discordPost"))}</span></button>
                <button type="button" class="btn btn-primary" data-pr="save">${icon("download", 14)}<span>${esc(t("report.save"))}</span></button>
              </div>
            </footer>
          </aside>
          <section class="pr-preview" data-fit="true">
            <div class="pr-stage"><canvas class="pr-canvas"></canvas></div>
            <button type="button" class="pr-zoom btn btn-ghost btn-small" data-pr="zoom"></button>
          </section>
        </div>
      </div>
    </div>`);
  const previousFocus = document.activeElement as HTMLElement | null;
  $("#modal-root").append(overlay);
  const preview = $(".pr-preview", overlay);
  const canvas = $<HTMLCanvasElement>(".pr-canvas", overlay);
  const info = $("[data-pr-info]", overlay);
  const showButton = $<HTMLButtonElement>('[data-pr="show"]', overlay);
  const zoomButton = $<HTMLButtonElement>('[data-pr="zoom"]', overlay);
  const buttons = ["save", "copy", "post"].map((name) => $<HTMLButtonElement>(`[data-pr="${name}"]`, overlay));

  const remember = () => {
    try {
      localStorage.setItem(PREFS, JSON.stringify(state));
    } catch {
      // Not kept: the next recap starts from the usual choices.
    }
  };

  const setControls = () => {
    overlay.querySelectorAll<HTMLElement>("[data-recap-period] button").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.value === period)));
    overlay.querySelectorAll<HTMLElement>("[data-recap-sharp] button").forEach((button) => button.setAttribute("aria-pressed", String(Number(button.dataset.value) === state.sharp)));
    overlay.querySelectorAll<HTMLInputElement>("[data-recap-toggle]").forEach((box) => (box.checked = state[box.dataset.recapToggle as Toggle]));
    zoomButton.textContent = t(fit ? "report.zoomIn" : "report.zoomFit");
    preview.dataset.fit = String(fit);
  };

  const enable = () => buttons.forEach((button) => (button.disabled = busy || !recap));

  const setInfo = (text: string, working = false) => {
    info.textContent = text;
    info.classList.toggle("is-busy", working);
  };

  /** What gets drawn; `hide` replaces the account names with numbers. */
  const picture = (data: Recap, hide: boolean): RecapImage => {
    const label = (entry: { accountId: string; region: string }, index: number): string => {
      if (hide) return t("recap.accountN", { number: index + 1 });
      const account = accounts.find((item) => keyOf(item) === keyOf(entry));
      return account ? accountLabel(account) : entry.accountId;
    };
    const names = data.accounts.map(label);
    const single = accounts.find((account) => keyOf(account) === chosen);
    const who = single ? (hide ? t("recap.accountN", { number: 1 }) : accountLabel(single)) : names.length === 1 ? names[0] : t("recap.accountCount", { count: names.length });
    const sections: RecapSections = { days: state.days, ranked: state.ranked, champions: state.champions, best: state.best };
    return { recap: data, title: title.trim(), who: data.accounts.length || single ? who : "", names, sections, credit: state.credit ? t("report.creditLine") : "" };
  };

  // -------------------------------------------------------------- drawing

  let drawTimer = 0;
  let fileTimer = 0;

  const makeFile = (image: RecapImage, alive: () => boolean) => exportPicture((scale) => paintRecap(image, scale), state.sharp, Math.floor(MAX_MB * 1024 * 1024), alive);

  /** The file Save and Copy will use, made ahead so its real size shows. */
  const prepare = async (mine: number): Promise<Exported | null> => {
    if (!recap) return null;
    setInfo(t("report.preparing"), true);
    const made = await makeFile(picture(recap, state.hide), () => mine === turn && opened);
    if (mine !== turn || !opened) return null;
    ready = made;
    setInfo(made ? t("report.info", { width: made.width, height: made.height, size: megabytes(made.blob.size), format: made.extension.toUpperCase() }) : t("report.failed"));
    return made;
  };

  const redraw = async () => {
    const mine = ++turn;
    ready = null;
    saved = "";
    showButton.hidden = true;
    window.clearTimeout(fileTimer);
    if (!recap) return;
    setInfo(t("report.drawing"), true);
    // Drawn off screen and swapped in, so the preview never flashes empty.
    const painted = await paintRecap(picture(recap, state.hide), Math.min(1.5, Math.max(1, window.devicePixelRatio || 1)));
    if (mine !== turn || !opened) return;
    canvas.width = painted.canvas.width;
    canvas.height = painted.canvas.height;
    canvas.getContext("2d")!.drawImage(painted.canvas, 0, 0);
    canvas.style.setProperty("--natural", `${painted.width}px`);
    canvas.classList.remove("is-fresh");
    void canvas.offsetWidth;
    canvas.classList.add("is-fresh");
    fileTimer = window.setTimeout(() => void prepare(mine), 500);
  };

  const changed = (wait = 100) => {
    window.clearTimeout(drawTimer);
    drawTimer = window.setTimeout(() => void redraw(), wait);
  };

  /** Read the figures again (another account or week). */
  const load = async () => {
    const mine = ++turn;
    recap = null;
    ready = null;
    enable();
    setInfo(t("report.drawing"), true);
    const account = accounts.find((item) => keyOf(item) === chosen);
    try {
      const data = await api.weeklyRecap(account ? { accountId: account.accountId, region: account.region } : null, period);
      if (mine !== turn || !opened) return;
      recap = data;
      enable();
      await redraw();
    } catch (error) {
      if (mine === turn && opened) setInfo(describe(error));
    }
  };

  // -------------------------------------------------------------- actions

  /** Run one of Save, Copy or Post with the others held meanwhile. */
  const act = async (title: MessageKey, work: () => Promise<void>) => {
    if (busy || !recap) return;
    busy = true;
    enable();
    window.clearTimeout(fileTimer);
    try {
      await work();
    } catch (error) {
      toast("error", t(title), describe(error), 8000);
    } finally {
      busy = false;
      if (opened) enable();
    }
  };

  const bytesOf = async (made: Exported | null): Promise<Uint8Array> => {
    if (!made) throw new Error(t("report.failed"));
    return new Uint8Array(await made.blob.arrayBuffer());
  };

  const save = () =>
    act("report.saveFailed", async () => {
      const bytes = await bytesOf(ready ?? (await prepare(turn)));
      saved = await api.saveReportImage(bytes, `${title.trim() || t("recap.title")} ${new Date(recap!.from).toISOString().slice(0, 10)}`);
      showButton.hidden = false;
      toast("success", t("report.saved"), saved, 5200);
    });

  const copy = () =>
    act("recap.copy", async () => {
      await api.copyReportImage(await bytesOf(ready ?? (await prepare(turn))));
      toast("success", t("recap.copied"), t("recap.copiedText"), 5200);
    });

  const post = async () => {
    if (busy || !recap) return;
    const hooks = await api.discordWebhooks().catch(() => []);
    if (!hooks.length) {
      // No channel yet: connect one right here, as the clip's dialog does.
      let added = false;
      await modal({
        title: t("rec.discordPost"),
        className: "discord-empty",
        body: `<p class="hint">${esc(t("rec.discordNoHooks"))}</p><div data-discord-connect-box></div>`,
        actions: [{ label: t("common.close"), value: "close" }],
        onOpen: (root) =>
          wireDiscordConnect(root, $("[data-discord-connect-box]", root), () => {
            added = true;
            root.querySelector<HTMLButtonElement>(".modal-close")?.click();
          }),
      });
      if (added) void post();
      return;
    }
    let remembered: string[] = [];
    try {
      remembered = JSON.parse(localStorage.getItem(HOOKS) ?? "[]");
    } catch {
      remembered = [];
    }
    let ids: string[] = [];
    let message = "";
    let hide = true;
    const answer = await modal({
      title: t("rec.discordPost"),
      body: `<label class="field"><span>${esc(t("rec.discordMessage"))}</span>
          <textarea name="discordMessage" maxlength="2000" rows="3" spellcheck="true"></textarea></label>
        <div class="rec-discord-hooks"><span>${esc(t("rec.discordChannels"))}</span>
          ${hooks.map((hook) => `<label class="gi-check"><input type="checkbox" name="discordHook" value="${esc(hook.id)}"${remembered.includes(hook.id) || hooks.length === 1 ? " checked" : ""}/><span>${esc(hook.name)}</span></label>`).join("")}
        </div>
        <label class="toggle-row recap-post-hide"><span class="toggle-text"><strong>${esc(t("recap.hideNames"))}</strong><span>${esc(t("recap.hideNamesHint"))}</span></span><input type="checkbox" name="hideNames" checked/><span class="switch"></span></label>
        <p class="hint rec-discord-error" hidden>${esc(t("rec.discordPickOne"))}</p>`,
      actions: [{ label: t("common.cancel"), value: "cancel" }, { label: t("rec.discordSend"), value: "post", kind: "primary" }],
      onOpen: (root) => root.querySelector<HTMLTextAreaElement>('[name="discordMessage"]')?.focus(),
      onSubmit: (value, root) => {
        if (value !== "post") return true;
        ids = [...root.querySelectorAll<HTMLInputElement>('[name="discordHook"]:checked')].map((input) => input.value);
        message = root.querySelector<HTMLTextAreaElement>('[name="discordMessage"]')?.value ?? "";
        hide = root.querySelector<HTMLInputElement>('[name="hideNames"]')?.checked ?? true;
        const error = root.querySelector<HTMLElement>(".rec-discord-error");
        if (error) error.hidden = ids.length > 0;
        return ids.length > 0;
      },
    });
    if (answer !== "post" || !ids.length || !recap) return;
    try {
      localStorage.setItem(HOOKS, JSON.stringify(ids));
    } catch {
      // Not kept: fine.
    }
    const data = recap;
    await act("rec.discordPost", async () => {
      toast("info", t("rec.discordPosting"));
      // Painted for this post: its names may differ from the preview's.
      const bytes = await bytesOf(await makeFile(picture(data, hide), () => true));
      const results = await api.postReportImage(bytes, ids, message);
      const done = results.filter((result) => !result.error).map((result) => result.name);
      if (done.length) toast("success", t("rec.discordPosted", { names: done.join(", ") }));
      for (const result of results.filter((item) => item.error)) toast("error", result.name, errorText(result.error ?? "discord_failed"), 8000);
    });
  };

  // -------------------------------------------------------------- input

  const close = () => {
    if (!opened) return;
    opened = false;
    turn += 1;
    window.clearTimeout(drawTimer);
    window.clearTimeout(fileTimer);
    document.removeEventListener("keydown", onKey, true);
    void leave(overlay, "overlay-out");
    previousFocus?.focus?.();
  };

  const onKey = (event: KeyboardEvent) => {
    if ([...document.querySelectorAll("#modal-root > .overlay:not(.overlay-out)")].at(-1) !== overlay) return;
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  document.addEventListener("keydown", onKey, true);

  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) close();
  });

  overlay.addEventListener("input", (event) => {
    const target = event.target as HTMLInputElement;
    if (!target.matches("[data-recap-title]")) return;
    title = target.value;
    changed(260);
  });

  overlay.addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement;
    if (target.matches("[data-recap-account]")) {
      chosen = target.value;
      return void load();
    }
    const toggle = target.dataset.recapToggle as Toggle | undefined;
    if (!toggle) return;
    state[toggle] = target.checked;
    remember();
    changed();
  });

  overlay.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLElement>("[data-pr]")?.dataset.pr;
    if (action === "close") return close();
    if (action === "save") return void save();
    if (action === "copy") return void copy();
    if (action === "post") return void post();
    if (action === "show") return void api.showReportImage(saved).catch(() => undefined);
    if (action === "zoom" || target === canvas) {
      fit = !fit;
      return setControls();
    }
    const week = target.closest<HTMLElement>("[data-recap-period] button");
    if (week && week.dataset.value !== period) {
      period = week.dataset.value as RecapPeriod;
      setControls();
      return void load();
    }
    const sharp = target.closest<HTMLElement>("[data-recap-sharp] button");
    if (sharp) {
      state.sharp = Number(sharp.dataset.value);
      remember();
      setControls();
      changed();
    }
  });

  setControls();
  void load();
}
