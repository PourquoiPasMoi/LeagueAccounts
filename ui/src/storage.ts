// Where the recordings folder's space goes, what the keeping rules would delete
// now, and running them after a confirmation. The app measures the folder on a
// background thread; the answer is kept until the recordings change.
import { api, ApiError, events, type StorageReport, type StorageShare } from "./api";
import { esc, modal, toast } from "./dom";
import { errorText, localeTag, t, type MessageKey } from "./i18n";
import { icon } from "./icons";
import { morphLoader } from "./loader";

export interface StorageView {
  bytes: (value: number) => string;
  accountLabel: (folder: string) => string;
}

let cached: StorageReport | null = null;
/** Counts changes, so an answer that arrives after one is not kept. */
let version = 0;
let watching = false;
const listeners = new Set<() => void>();

function changed(): void {
  version += 1;
  cached = null;
  listeners.forEach((listener) => listener());
}

function watch(): void {
  if (watching) return;
  watching = true;
  // Recordings saved or deleted, and the rules changed in Settings.
  void events.onRecordingsChanged(changed);
  void events.onRecorderStatus(changed);
}

const count = (value: number) => t("storage.count", { count: value });

function monthLabel(month: string): string {
  const [year, index] = month.split("-").map(Number);
  return new Date(year, index - 1, 15).toLocaleDateString(localeTag(), { year: "numeric", month: "long" });
}

interface Row {
  label: string;
  bytes: number;
  note: string;
}

function bars(title: MessageKey, rows: Row[], view: StorageView): string {
  const largest = Math.max(1, ...rows.map((row) => row.bytes));
  return `
    <section class="storage-section">
      <h3>${esc(t(title))}</h3>
      ${rows
        .map(
          (row, index) => `
        <div class="storage-row" style="--i:${index}">
          <span class="storage-label">${esc(row.label)}</span>
          <span class="storage-bar"><i style="width:${(row.bytes / largest) * 100}%"></i></span>
          <b>${esc(view.bytes(row.bytes))}</b>
          <span class="storage-note">${esc(row.note)}</span>
        </div>`,
        )
        .join("")}
    </section>`;
}

const shareRow = (label: string, share: StorageShare, tracks = 0): Row => ({
  label,
  bytes: share.games.bytes + share.clips.bytes + tracks,
  note: count(share.games.count + share.clips.count),
});

function figure(label: MessageKey, value: string, note = ""): string {
  return `<div><span>${esc(t(label))}</span><b>${esc(value)}</b><small>${esc(note)}</small></div>`;
}

function removals(report: StorageReport, view: StorageView): string {
  const list = report.removals;
  const total = list.reduce((sum, entry) => sum + entry.bytes, 0);
  const rows = list
    .slice(0, 100)
    .map((entry) => {
      const date = new Date(entry.startedAt).toLocaleDateString(localeTag(), { dateStyle: "medium" });
      return `<li><span class="storage-file">${esc(entry.name)}</span><span>${esc(view.accountLabel(entry.account))} · ${esc(date)}</span><em>${esc(t(entry.why === "age" ? "storage.whyAge" : "storage.whyLimit"))}</em><b>${esc(view.bytes(entry.bytes))}</b></li>`;
    })
    .join("");
  return `
    <section class="storage-section storage-cleanup">
      <header>
        <div>
          <h3>${esc(t("storage.cleanup"))}</h3>
          <p>${esc(list.length ? t("storage.wouldRemove", { count: list.length, size: view.bytes(total) }) : t("storage.nothing"))}</p>
        </div>
        <button class="btn ${list.length ? "btn-danger" : "btn-ghost"}" type="button" data-storage="clean"${list.length ? "" : " disabled"}>${icon("trash", 13)}<span>${esc(t("storage.clean"))}</span></button>
      </header>
      ${rows ? `<ul>${rows}</ul>` : ""}
      <p class="storage-hint">${esc(t("storage.safe"))}</p>
    </section>`;
}

function body(report: StorageReport, view: StorageView): string {
  const used = report.games.bytes + report.clips.bytes + report.tracks.bytes + report.other.bytes;
  const videos = report.games.bytes + report.clips.bytes;
  const types: Row[] = [
    { label: t("rec.games"), bytes: report.games.bytes, note: count(report.games.count) },
    { label: t("rec.clips"), bytes: report.clips.bytes, note: count(report.clips.count) },
    { label: t("storage.tracks"), bytes: report.tracks.bytes, note: t("storage.files", { count: report.tracks.count }) },
    { label: t("storage.other"), bytes: report.other.bytes, note: t("storage.files", { count: report.other.count }) },
  ];
  return `
    <div class="storage-figures">
      ${figure("storage.used", view.bytes(used), report.root)}
      ${figure("storage.free", report.free === null ? "—" : view.bytes(report.free))}
      ${figure("storage.limit", report.limit ? view.bytes(report.limit) : t("storage.noLimit"), report.limit ? t("storage.limitUsed", { used: view.bytes(videos), percent: Math.round((videos / report.limit) * 100) }) : "")}
      ${figure("storage.locked", view.bytes(report.locked.bytes), count(report.locked.count))}
    </div>
    <div class="storage-grid">
      ${bars("storage.byType", types, view)}
      ${bars("storage.byAccount", report.accounts.map((share) => shareRow(view.accountLabel(share.name), share, report.accountTracks[share.name] ?? 0)), view)}
      ${bars("storage.byMode", report.modes.map((share) => shareRow(t(`mode.${share.name}` as MessageKey), share)), view)}
      ${bars("storage.byMonth", report.months.map((share) => shareRow(monthLabel(share.name), share)), view)}
    </div>
    ${removals(report, view)}`;
}

export function openStorage(view: StorageView): void {
  watch();
  let closed = false;
  let report: StorageReport | null = null;
  let render: () => void = () => {};
  const listener = () => render();
  void modal({
    title: t("storage.title"),
    className: "storage-modal",
    wide: true,
    body: `<div class="storage"></div>`,
    actions: [],
    onOpen: (root) => {
      const box = root.querySelector<HTMLElement>(".storage")!;
      let loading = false;
      const show = () => {
        report = cached;
        if (report) box.innerHTML = body(report, view);
      };
      render = () => {
        if (closed) return;
        if (cached) return show();
        if (loading) return;
        loading = true;
        if (!report) {
          box.innerHTML = `<div class="storage-wait"><p>${esc(t("storage.measuring"))}</p></div>`;
          box.firstElementChild!.prepend(morphLoader("lg"));
        }
        box.classList.add("is-busy");
        const asked = version;
        void api
          .recordingsStorage(-new Date().getTimezoneOffset())
          .then((answer) => {
            loading = false;
            // Something changed while the folder was measured: measure again.
            if (asked !== version) return render();
            cached = answer;
            box.classList.remove("is-busy");
            if (!closed) show();
          })
          .catch((error: unknown) => {
            loading = false;
            box.classList.remove("is-busy");
            if (!closed) box.innerHTML = `<p class="rec-empty">${esc(error instanceof ApiError ? errorText(error.code, error.detail) : t("err.unknown"))}</p>`;
          });
      };
      root.addEventListener("click", async (event) => {
        const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-storage="clean"]');
        if (!button || !report) return;
        event.preventDefault();
        const total = report.removals.reduce((sum, entry) => sum + entry.bytes, 0);
        const answer = await modal({
          title: t("storage.clean"),
          body: `<p>${esc(t("storage.confirm", { count: report.removals.length, size: view.bytes(total) }))}</p>`,
          actions: [
            { label: t("common.cancel"), value: "cancel" },
            { label: t("storage.clean"), kind: "danger", value: "clean" },
          ],
        });
        if (answer !== "clean") return;
        button.disabled = true;
        try {
          const deleted = await api.recordingsCleanUp();
          toast("success", t("storage.cleaned", { count: deleted }));
          changed();
        } catch (error) {
          button.disabled = false;
          toast("error", t("storage.cleanFailed"), error instanceof ApiError ? errorText(error.code, error.detail) : "", 6000);
        }
      });
      listeners.add(listener);
      render();
    },
  }).then(() => {
    closed = true;
    listeners.delete(listener);
  });
}
