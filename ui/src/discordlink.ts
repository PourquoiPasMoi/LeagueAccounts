// Connect a Discord channel through Discord's own page in the browser (no
// webhook address to copy). Shared by Settings › Discord and the Post to
// Discord dialog: one connection at a time, its waiting state shown wherever
// a connect box is on screen.
import { ApiError, api, type DiscordWebhook } from "./api";
import { esc, modal, toast } from "./dom";
import { errorText, t } from "./i18n";

let waiting = false;
type Added = { hooks: DiscordWebhook[]; id: string };
const listeners = new Set<(added?: Added) => void>();
const notify = (added?: Added) => listeners.forEach((listener) => listener(added));

/** Is the app waiting for the user to finish in the browser? */
export const discordWaiting = (): boolean => waiting;

/** Call `listener` when the waiting state changes or a channel was added; returns the unsubscribe. */
export function onDiscordLink(listener: (added?: Added) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether this build can connect (asked each time: a local test id can be added while the app runs). */
export const discordReady = (): Promise<boolean> => api.discordConnectReady().catch(() => false);

const LOADER = `<span class="morph-loader morph-sm" aria-hidden="true"><i></i><i></i><i></i><i></i></span>`;

/** The connect box: a button, or while waiting the steps + Open again + Cancel. */
export function discordConnectBox(canConnect: boolean): string {
  if (waiting) {
    return `<div class="discord-connect is-waiting" role="status" aria-live="polite">
      ${LOADER}
      <div class="discord-connect-text"><strong>${esc(t("discord.waiting"))}</strong><span>${esc(t("discord.waitingHint"))}</span></div>
      <div class="discord-connect-actions">
        <button type="button" class="btn btn-ghost" data-discord-reopen>${esc(t("discord.reopen"))}</button>
        <button type="button" class="btn btn-ghost" data-discord-cancel>${esc(t("discord.stop"))}</button>
      </div>
    </div>`;
  }
  return `<div class="discord-connect">
      <div class="discord-connect-text"><strong>${esc(t("discord.connectTitle"))}</strong><span>${esc(t(canConnect ? "discord.connectHint" : "discord.notReadyShort"))}</span></div>
      <div class="discord-connect-actions">
        <button type="button" class="btn btn-primary" data-discord-connect>${esc(t("discord.connect"))}</button>
      </div>
    </div>`;
}

/** Wire a connect box inside `root` (clicks + live waiting state). `done` runs after a channel was added. */
export function wireDiscordConnect(root: HTMLElement, box: HTMLElement, done: (hooks: DiscordWebhook[], id: string) => void): void {
  let canConnect = true;
  const paint = () => (box.innerHTML = discordConnectBox(canConnect));
  paint();
  void discordReady().then((value) => {
    canConnect = value;
    paint();
  });
  // Every box on screen follows the one connection, wherever it was started.
  const off = onDiscordLink((added) => {
    if (!root.isConnected) return void off();
    paint();
    if (added) done(added.hooks, added.id);
  });
  box.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-discord-connect]")) {
      void connectDiscord();
    } else if (target.closest("[data-discord-cancel]")) {
      void api.discordConnectCancel().catch(() => undefined);
    } else if (target.closest("[data-discord-reopen]")) {
      void api.discordConnectReopen().catch((error) => toast("error", t("discord.connect"), describe(error)));
    }
  });
}

const describe = (error: unknown) => (error instanceof ApiError ? errorText(error.code, error.detail) : errorText("discord_connect_failed"));

/** Plain words when this build has no Discord application yet. */
async function explainNotReady(): Promise<void> {
  await modal({
    title: t("discord.notReadyTitle"),
    body: `<p class="hint">${esc(t("discord.notReadyText"))}</p>`,
    actions: [{ label: t("common.ok"), value: "ok", kind: "primary" }],
  });
}

/** Ask for a name the user will recognise (Discord does not tell the app the channel's name). */
async function nameChannel(id: string, suggested: string): Promise<DiscordWebhook[] | null> {
  let name = suggested;
  const answer = await modal({
    title: t("discord.nameTitle"),
    body: `<p class="hint">${esc(t("discord.nameText"))}</p>
      <label class="field"><span>${esc(t("discord.nameField"))}</span><input name="discordChannelName" maxlength="60" autocomplete="off" spellcheck="false" value="${esc(suggested)}"/></label>`,
    actions: [{ label: t("discord.nameSkip"), value: "skip" }, { label: t("common.save"), value: "save", kind: "primary" }],
    onOpen: (root) => root.querySelector<HTMLInputElement>('[name="discordChannelName"]')?.select(),
    onSubmit: (value, root) => {
      if (value !== "save") return true;
      name = root.querySelector<HTMLInputElement>('[name="discordChannelName"]')?.value.trim() ?? "";
      return name.length > 0;
    },
  });
  if (answer !== "save" || name === suggested) return null;
  return api.renameDiscordWebhook(id, name).catch(() => null);
}

/**
 * Open Discord's page in the browser and wait for the user to pick a channel.
 * Resolves with the new list and the channel's id, or null (not set up,
 * cancelled, failed: the user was told).
 */
export async function connectDiscord(): Promise<Added | null> {
  if (waiting) {
    void api.discordConnectReopen().catch(() => undefined);
    return null;
  }
  if (!(await discordReady())) {
    await explainNotReady();
    return null;
  }
  waiting = true;
  notify();
  try {
    const result = await api.discordConnect({
      doneTitle: t("discord.pageDoneTitle"),
      doneText: t("discord.pageDoneText"),
      failedTitle: t("discord.pageFailedTitle"),
      failedText: t("discord.pageFailedText"),
    });
    waiting = false;
    notify();
    if (result.replaced) {
      toast("success", t("discord.renewed", { name: result.name }));
      const added = { hooks: result.hooks, id: result.id };
      notify(added);
      return added;
    }
    toast("success", t("discord.connected"));
    const renamed = await nameChannel(result.id, result.name);
    const added = { hooks: renamed ?? result.hooks, id: result.id };
    notify(added);
    return added;
  } catch (error) {
    waiting = false;
    notify();
    const code = error instanceof ApiError ? error.code : "discord_connect_failed";
    if (code !== "discord_connect_cancelled") toast("error", t("discord.connect"), describe(error), 8000);
    return null;
  }
}
