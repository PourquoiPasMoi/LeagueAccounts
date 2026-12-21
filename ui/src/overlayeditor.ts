// Game overlay editor: a full page (like Recordings and Game settings) with the look of the overlay in a side column
// and a large stage on the right: a picture of the game's screen (game art, drawn, or the user's own) with the real
// panels on it, draggable with snapping and guide lines. "Set position on screen" opens the same stage at true size
// on the monitor the game runs on. Everything is saved at once, like the music overlay: nothing here is part of Save.
import "./gameoverlay-panel.css";
import "./overlayplacer.css";
import "./overlayeditor.css";
import {
  ApiError,
  api,
  events,
  type GameAssets,
  type GameOverlayPrefs,
  type OverlayBackground,
  type OverlayMonitor,
  type OverlayPanel,
  type OverlayPositions,
  type OverlayProfile,
  type OverlayProfileName,
  type OverlayStage,
  type OverlayStageName,
  type OverlayStyle,
} from "./api";
import { rollTo } from "./anim";
import { $, esc, fragment, leave, toast } from "./dom";
import { errorText, t, type MessageKey } from "./i18n";
import { COLUMN_IDS, LIVE_COLUMNS, LIVE_SECTIONS, SECTION_IDS, columnLabel, sectionLabel } from "./gameoverlay-render";
import { loadChampions, onChampionsLoaded } from "./champions";
import { icon } from "./icons";
import { loadBg, saveBg, type BgKind, type BgPrefs, type BgTone } from "./overlaybg";
import { Placer, panelsOf } from "./overlayplacer";
import { DEFAULT_CARD, type Align } from "./overlaysnap";

export function segmented(group: string, value: string, options: [string, string][]): string {
  return `<div class="segmented" data-gov-group="${group}">${options
    .map(([option, label]) => `<button type="button" data-gov-option="${option}" aria-pressed="${option === value}">${esc(label)}</button>`)
    .join("")}</div>`;
}

export function toggle(name: string, checked: boolean, label: string, hint = ""): string {
  return `<label class="toggle-row"><span class="toggle-text"><strong>${esc(label)}</strong>${hint ? `<span>${esc(hint)}</span>` : ""}</span><input type="checkbox" name="${name}" ${checked ? "checked" : ""}/><span class="switch"></span></label>`;
}

const PROFILES: OverlayProfileName[] = ["default", "ranked", "normal", "aram", "other"];
const STYLES: OverlayStyle[] = ["table", "rows", "cards", "text"];
const ALIGNS: Align[] = ["left", "centre", "right", "top", "middle", "bottom"];

/** The sliders: what each one changes in the stage (the number is the slider's own value). */
const SLIDERS: Record<string, (stage: OverlayStage, value: number) => void> = {
  spellHeadStart: (stage, value) => (stage.spellHeadStart = value),
  opacity: (stage, value) => (stage.opacity = value),
  scale: (stage, value) => (stage.scale = value),
  cardWidth: (stage, value) => (stage.card.width = value),
  cardGap: (stage, value) => (stage.card.gap = value),
  cardRowGap: (stage, value) => (stage.card.rowGap = value),
  cardDx: (stage, value) => (stage.card.dx = value),
  cardDy: (stage, value) => (stage.card.dy = value),
};

const STYLE_ART: Record<OverlayStyle, string> = {
  table: '<svg viewBox="0 0 56 38" aria-hidden="true"><rect x="2" y="3" width="52" height="4" rx="1" opacity=".35"/><rect x="2" y="11" width="52" height="4" rx="1"/><rect x="2" y="18" width="52" height="4" rx="1"/><rect x="2" y="25" width="52" height="4" rx="1"/><rect x="2" y="32" width="52" height="4" rx="1"/></svg>',
  rows: '<svg viewBox="0 0 56 38" aria-hidden="true"><rect x="2" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="26" height="3" rx="1"/><rect x="13" y="8" width="16" height="3" rx="1" opacity=".4"/><rect x="2" y="15" width="8" height="8" rx="1"/><rect x="13" y="15" width="30" height="3" rx="1"/><rect x="13" y="20" width="14" height="3" rx="1" opacity=".4"/><rect x="2" y="27" width="8" height="8" rx="1"/><rect x="13" y="27" width="22" height="3" rx="1"/><rect x="13" y="32" width="18" height="3" rx="1" opacity=".4"/></svg>',
  cards: '<svg viewBox="0 0 56 38" aria-hidden="true"><rect x="2" y="4" width="14" height="30" rx="1.5"/><rect x="21" y="4" width="14" height="30" rx="1.5"/><rect x="40" y="4" width="14" height="30" rx="1.5"/></svg>',
  text: '<svg viewBox="0 0 56 38" aria-hidden="true"><rect x="3" y="5" width="30" height="3" rx="1"/><rect x="3" y="12" width="40" height="3" rx="1"/><rect x="3" y="19" width="26" height="3" rx="1"/><rect x="3" y="26" width="36" height="3" rx="1"/></svg>',
};

const PROFILE_LABEL: Record<OverlayProfileName, MessageKey> = {
  default: "gov.profile.default", ranked: "gov.profile.ranked", normal: "gov.profile.normal", aram: "gov.profile.aram", other: "gov.profile.other",
};
const PROFILE_HINT: Record<OverlayProfileName, MessageKey> = {
  default: "gov.profile.defaultHint", ranked: "gov.profile.rankedHint", normal: "gov.profile.normalHint", aram: "gov.profile.aramHint", other: "gov.profile.otherHint",
};

const shownNumber = (value: number): number => Math.round(value * 10) / 10;

/** The unit shown after a slider's number (percent unless listed). */
const UNITS: Record<string, string> = { spellHeadStart: "s" };
const unitText = (name: string, value: number): string => `${shownNumber(value)} ${UNITS[name] ?? "%"}`;

function slider(name: string, label: string, min: number, max: number, step: number, value: number): string {
  return `<label class="field inline ov-opacity"><span>${esc(label)}</span>
    <span class="ov-opacity-input"><span class="lc-volume"><input type="range" class="lc-slider" name="${name}" min="${min}" max="${max}" step="${step}" value="${value}" style="--p:${(value - min) / (max - min)}"/></span><output data-for="${name}">${unitText(name, value)}</output></span></label>`;
}

const describe = (error: unknown): string => (error instanceof ApiError ? errorText(error.code, error.detail) : errorText("unknown", String(error)));

const FALLBACK_SCREEN: OverlayMonitor = { id: "0,0", name: "", x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true };

interface EditorPrefs {
  monitor: string;
  guides: boolean;
}

function loadEditorPrefs(): EditorPrefs {
  try {
    const saved = JSON.parse(localStorage.getItem("govEditor") ?? "{}") as Partial<EditorPrefs>;
    return { monitor: typeof saved.monitor === "string" ? saved.monitor : "", guides: saved.guides !== false };
  } catch {
    return { monitor: "", guides: true };
  }
}

let open = false;
let closeEditor: (() => Promise<void>) | null = null;

/** Close the editor page if it is open (what it holds is saved at every change, so nothing is lost). */
export function closeOverlayEditor(): Promise<void> {
  return closeEditor ? closeEditor() : Promise.resolve();
}

/** The editor page. `experimental` tells whether the Experimental switch is on (the overlay only runs then). */
export async function openOverlayEditor(experimental: () => boolean): Promise<void> {
  if (open) return;
  let prefs: GameOverlayPrefs;
  try {
    prefs = await api.gameOverlayPrefs();
  } catch (error) {
    toast("error", describe(error));
    return;
  }
  open = true;
  const monitors: OverlayMonitor[] = await api.gameOverlayMonitors().catch(() => [FALLBACK_SCREEN]);
  if (!monitors.length) monitors.push(FALLBACK_SCREEN);
  let mine: OverlayBackground = await api.gameOverlayBackground().catch(() => ({ exists: false, version: 0 }));
  const saved = loadEditorPrefs();
  let monitorId = monitors.some((monitor) => monitor.id === saved.monitor) ? saved.monitor : monitors[0].id;
  let guides = saved.guides;
  const bg: BgPrefs = loadBg();
  if (bg.kind === "mine" && !mine.exists) bg.kind = "game";
  let assets: GameAssets | null = null;
  let profile: OverlayProfileName = "default";
  let stageName: OverlayStageName = "ingame";
  let placer: Placer | null = null;

  const overlay = fragment(`
    <div class="overlay gov-overlay">
      <div class="modal gov-modal" role="dialog" aria-modal="true" aria-label="${esc(t("gov.editor"))}">
        <header class="modal-head gov-head">
          <button class="btn btn-ghost gov-back" data-gov-ed="back">${icon("arrow-left", 14)}<span>${esc(t("gov.back"))}</span></button>
          <h2>${esc(t("gov.editor"))}</h2>
        </header>
        <div class="modal-close-mount">
          <button class="modal-close" data-gov-ed="close" aria-label="${esc(t("common.close"))}" data-tooltip="${esc(t("gov.closeAll"))}"><span></span></button>
        </div>
        <div class="gov-page">
          <aside class="gov-side" data-gov-controls></aside>
          <section class="gov-work">
            <div class="gov-work-bar" data-gov-bar></div>
            <div class="gov-stage-box" data-gov-box><div class="gov-stage-host" data-gov-host></div></div>
            <div class="gov-tools" data-gov-tools></div>
          </section>
        </div>
      </div>
    </div>`);
  const previousFocus = document.activeElement as HTMLElement | null;
  $("#modal-root").append(overlay);
  const sideEl = $("[data-gov-controls]", overlay);
  const barEl = $("[data-gov-bar]", overlay);
  const boxEl = $("[data-gov-box]", overlay);
  const hostEl = $("[data-gov-host]", overlay);
  const toolsEl = $("[data-gov-tools]", overlay);

  const own = (name: OverlayProfileName): OverlayProfile | null => (name === "default" ? prefs.default : prefs[name]);
  const stage = (): OverlayStage | null => own(profile)?.[stageName] ?? null;
  /** What the stage shows for a profile without its own settings: the Default's (read only). */
  const shown = (): OverlayStage => stage() ?? prefs.default[stageName];
  const readOnly = (): boolean => !stage();
  const screen = (): OverlayMonitor => monitors.find((monitor) => monitor.id === monitorId) ?? monitors[0];

  // Saves go one after the other and never replace what the page holds (a late answer must not undo a later edit).
  let saving: Promise<unknown> = Promise.resolve();
  let pending = 0;
  const queue = (job: () => Promise<unknown>): Promise<unknown> => {
    pending += 1;
    saving = saving
      .then(job)
      .catch((error) => toast("error", describe(error)))
      .finally(() => {
        pending -= 1;
      });
    return saving;
  };
  const saveStage = (): void => {
    const current = stage();
    if (!current) return;
    const [name, which, config] = [profile, stageName, JSON.parse(JSON.stringify(current)) as OverlayStage];
    void queue(() => api.setGameOverlayStage(name, which, config));
  };
  const savePositions = (positions: OverlayPositions): void => {
    const current = stage();
    if (!current) return;
    current.positions = positions;
    const [name, which] = [profile, stageName];
    void queue(() => api.setGameOverlayPositions(name, which, positions));
  };

  void api.buildAssets().then((loaded) => {
    assets = loaded;
    placer?.update({ assets });
  }).catch(() => undefined);
  void loadChampions();
  onChampionsLoaded(() => placer?.render());

  const settings = () => {
    const monitor = screen();
    return {
      area: { w: monitor.width, h: monitor.height },
      factor: monitor.scale || 1,
      loading: stageName === "loading",
      stage: shown(),
      assets,
      bg: { prefs: { ...bg }, mine: mine.exists ? mine.version : null },
      guides,
      readOnly: readOnly(),
    };
  };

  // ------------------------------------------------------------ the stage

  /** The largest stage of the screen's proportions that fits the room. */
  const fitStage = (): void => {
    const monitor = screen();
    const room = { w: boxEl.clientWidth - 2, h: boxEl.clientHeight - 2 };
    if (room.w < 40 || room.h < 40) return;
    const ratio = monitor.width / monitor.height;
    const width = Math.floor(Math.min(room.w, room.h * ratio));
    hostEl.style.width = `${width}px`;
    hostEl.style.height = `${Math.round(width / ratio)}px`;
  };
  const room = new ResizeObserver(() => fitStage());
  room.observe(boxEl);

  const stageHtml = (): void => {
    fitStage();
    if (!placer) {
      placer = new Placer(hostEl, settings(), shown().positions, {
        commit: (positions) => savePositions(positions),
        select: () => drawTools(),
      });
    } else {
      placer.setPositions(shown().positions);
      placer.update(settings());
    }
  };

  // ------------------------------------------------------------ the bar above and the tools below

  const drawBar = (): void => {
    barEl.innerHTML = `
      <div class="gov-bar-group"><span class="gov-bar-label">${esc(t("gov.matchType"))}</span>${segmented("profile", profile, PROFILES.map((name): [string, string] => [name, t(PROFILE_LABEL[name])]))}</div>
      <div class="gov-bar-group"><span class="gov-bar-label">${esc(t("gov.stage"))}</span>${segmented("stage", stageName, [["loading", t("gov.stage.loading")], ["ingame", t("gov.stage.ingame")]])}</div>`;
  };

  const drawTools = (): void => {
    const monitor = screen();
    const panels = placer?.panels ?? panelsOf(shown(), stageName === "loading");
    const locked = readOnly();
    const panelPick = panels.length > 1
      ? `<div class="gov-tool-group"><span class="gov-bar-label">${esc(t("gov.panelPick"))}</span>${segmented("panel", placer?.panel ?? panels[0], panels.map((name): [string, string] => [name, t(name === "allies" ? "live.yourTeam" : "live.enemyTeam")]))}</div>`
      : "";
    toolsEl.innerHTML = `
      ${panelPick}
      <div class="gov-tool-group"><span class="gov-bar-label">${esc(t("gov.align"))}</span><div class="gov-align">${ALIGNS.map((how) => `<button type="button" class="btn btn-ghost" data-gov-align="${how}" ${locked ? "disabled" : ""}>${esc(t(`gov.align.${how}` as MessageKey))}</button>`).join("")}</div></div>
      <div class="gov-tool-group">
        <button type="button" class="btn btn-ghost" data-gov-mirror ${locked || panels.length < 2 || stageName === "loading" ? "disabled" : ""}>${esc(t("gov.mirror"))}</button>
        <button type="button" class="btn btn-ghost" data-gov-reset-one ${locked ? "disabled" : ""}>${esc(t("gov.resetPosition"))}</button>
      </div>
      <label class="toggle-row gov-guides" data-tooltip="${esc(t("gov.guidesHint"))}"><span class="toggle-text"><strong>${esc(t("gov.guides"))}</strong></span><input type="checkbox" name="guides" ${guides ? "checked" : ""}/><span class="switch"></span></label>
      <p class="gov-tool-note">${esc(locked ? t("gov.readOnly") : t("gov.keysHint"))}<br>${esc(t("gov.sizeHint", { width: monitor.width, height: monitor.height }))}${stageName === "loading" ? `<br>${esc(t("gov.cardsGuides"))}` : ""}</p>`;
  };

  // ------------------------------------------------------------ the side column

  const columnsHtml = (current: OverlayStage): string => {
    const loading = stageName === "loading";
    const available = COLUMN_IDS.filter((id) => !loading || !LIVE_COLUMNS.has(id));
    const on = current.columns.filter((id) => available.includes(id as (typeof COLUMN_IDS)[number]));
    const off = available.filter((id) => !on.includes(id));
    return [...on, ...off]
      .map((id, index) => {
        const enabled = on.includes(id);
        return `<div class="gov-ed-col${enabled ? "" : " is-off"}" data-gov-col="${id}">
          <label class="toggle-row"><span class="toggle-text"><strong>${esc(columnLabel(id))}</strong></span><input type="checkbox" name="col_${id}" ${enabled ? "checked" : ""}/><span class="switch"></span></label>
          <span class="gov-ed-move">
            <button type="button" class="btn btn-ghost" data-gov-move-col="up" ${enabled && index > 0 ? "" : "disabled"} aria-label="${esc(t("gov.moveUp"))}">${icon("arrow-up", 12)}</button>
            <button type="button" class="btn btn-ghost" data-gov-move-col="down" ${enabled && index < on.length - 1 ? "" : "disabled"} aria-label="${esc(t("gov.moveDown"))}">${icon("arrow-down", 12)}</button>
          </span>
        </div>`;
      })
      .join("");
  };

  const monitorLabel = (monitor: OverlayMonitor, index: number): string =>
    `${monitor.primary ? t("gov.monitorMain") : t("gov.monitorN", { n: index + 1 })} (${monitor.width} × ${monitor.height})`;

  const backgroundHtml = (): string => `
    <section class="gov-ed-section">
      <h4 class="settings-group-title">${esc(t("gov.bg"))}</h4>
      ${segmented("bgkind", bg.kind, [["game", t("gov.bg.client")], ["drawn", t("gov.bg.drawn")], ...(mine.exists ? [["mine", t("gov.bg.mine")] as [string, string]] : [])])}
      ${segmented("bgtone", bg.tone, [["dark", t("gov.bg.dark")], ["bright", t("gov.bg.bright")]])}
      <div class="ov-settings-actions">
        <button type="button" class="btn btn-ghost" data-gov-bg="choose">${esc(t("gov.bg.choose"))}</button>
        ${mine.exists ? `<button type="button" class="btn btn-ghost" data-gov-bg="remove">${esc(t("gov.bg.remove"))}</button>` : ""}
      </div>
    </section>`;

  const positionHtml = (): string => `
    <section class="gov-ed-section">
      <h4 class="settings-group-title">${esc(t("gov.position"))}</h4>
      <p class="settings-note">${esc(t("gov.positionHint"))}</p>
      ${monitors.length > 1 ? `<label class="field inline"><span>${esc(t("gov.monitor"))}</span><span class="select-wrap"><select name="monitor">${monitors.map((monitor, index) => `<option value="${esc(monitor.id)}" ${monitor.id === monitorId ? "selected" : ""}>${esc(monitorLabel(monitor, index))}</option>`).join("")}</select></span></label>` : ""}
      <div class="ov-settings-actions">
        <button type="button" class="btn" data-gov-place ${readOnly() ? "disabled" : ""}>${esc(t("gov.placeOnScreen"))}</button>
        <button type="button" class="btn btn-ghost" data-gov-forget ${readOnly() ? "disabled" : ""}>${esc(t("gov.resetAll"))}</button>
      </div>
      <p class="settings-note">${esc(t("gov.placeHint"))}</p>
    </section>`;

  const layoutHint = (layout: OverlayStage["layout"], loading: boolean): MessageKey =>
    layout === "cards" ? "gov.layout.cardsHint" : layout === "split" ? (loading ? "gov.layout.splitHintLoading" : "gov.layout.splitHint") : loading ? "gov.layout.combinedHintLoading" : "gov.layout.combinedHint";

  const ANCHORS = (): [string, string][] => [["above", t("gov.anchor.above")], ["top", t("gov.anchor.top")], ["bottom", t("gov.anchor.bottom")], ["below", t("gov.anchor.below")]];

  /** The loading cards' place: the game's real cards cannot be read, so this is an estimate the user fits by eye. */
  const cardsHtml = (current: OverlayStage): string => `
    <section class="gov-ed-section">
      <h4 class="settings-group-title">${esc(t("gov.card.title"))}</h4>
      <p class="settings-note">${esc(t("gov.card.hint"))}</p>
      ${slider("cardWidth", t("gov.card.width"), 6, 18, 0.1, current.card.width)}
      ${slider("cardGap", t("gov.card.gap"), 0, 4, 0.1, current.card.gap)}
      ${slider("cardRowGap", t("gov.card.rowGap"), 0, 12, 0.1, current.card.rowGap)}
      ${slider("cardDx", t("gov.card.dx"), -40, 40, 0.1, current.card.dx)}
      ${slider("cardDy", t("gov.card.dy"), -40, 40, 0.1, current.card.dy)}
      ${toggle("cardSwapRows", !current.card.blueTop, t("gov.card.swapRows"), t("gov.card.swapRowsHint"))}
      <div class="field"><span>${esc(t("gov.card.order"))}</span>${segmented("cardOrder", current.card.order, [["auto", t("gov.order.auto")], ["lobby", t("gov.order.lobby")], ["role", t("gov.order.role")], ["reverse", t("gov.order.reverse")]])}<p class="settings-note">${esc(t("gov.card.orderHint"))}</p></div>
      ${
        current.layout === "cards"
          ? `<div class="field"><span>${esc(t("gov.card.anchorAllies"))}</span>${segmented("anchorAllies", current.card.anchorAllies, ANCHORS())}</div>
      <div class="field"><span>${esc(t("gov.card.anchorEnemies"))}</span>${segmented("anchorEnemies", current.card.anchorEnemies, ANCHORS())}</div>
      <p class="settings-note">${esc(t("gov.card.anchorHint"))}</p>`
          : ""
      }
      <div class="ov-settings-actions"><button type="button" class="btn btn-ghost" data-gov-card-reset>${esc(t("gov.card.reset"))}</button></div>
    </section>`;

  const controlsHtml = (): string => {
    const profileOwn = own(profile);
    const current = stage();
    const loading = stageName === "loading";
    const head = `
      <section class="gov-ed-section">
        <h4 class="settings-group-title">${esc(t(PROFILE_LABEL[profile]))}</h4>
        <p class="settings-note">${esc(t(PROFILE_HINT[profile]))}</p>
        <div class="ov-settings-actions">
          ${profile === "default"
            ? `<button type="button" class="btn btn-ghost" data-gov-profile="reset">${esc(t("gov.resetProfile"))}</button>`
            : profileOwn
              ? `<button type="button" class="btn btn-ghost" data-gov-profile="copy">${esc(t("gov.copyDefault"))}</button><button type="button" class="btn btn-ghost" data-gov-profile="reset">${esc(t("gov.useDefault"))}</button>`
              : `<button type="button" class="btn" data-gov-profile="copy">${esc(t("gov.customise"))}</button>`}
        </div>
      </section>`;
    if (!profileOwn || !current) return `${head}<p class="settings-note">${esc(t("gov.usesDefault"))}</p>${backgroundHtml()}`;
    const sections = SECTION_IDS.filter((id) => !loading || !LIVE_SECTIONS.has(id));
    return `${head}
      <section class="gov-ed-section">
        ${toggle("stageEnabled", current.enabled, t(loading ? "gov.stage.loadingOn" : "gov.stage.ingameOn"), t(loading ? "gov.stage.loadingHint" : "gov.stage.ingameHint"))}
        ${experimental() && prefs.enabled ? "" : `<p class="settings-note">${esc(t("gov.placeNeeds"))}</p>`}
      </section>
      <section class="gov-ed-section">
        <h4 class="settings-group-title">${esc(t("gov.style"))}</h4>
        <div class="gov-ed-styles">${STYLES.filter((style) => !(loading && current.layout === "cards") || style === "cards" || style === "text").map((style) => `<button type="button" class="gov-ed-style" data-gov-style="${style}" aria-pressed="${style === current.style}">${STYLE_ART[style]}<span>${esc(t(`gov.style.${style}` as MessageKey))}</span></button>`).join("")}</div>
        ${slider("opacity", t("settings.govOpacity"), 30, 100, 5, current.opacity)}
        ${slider("scale", t("settings.govScale"), 60, 160, 5, current.scale)}
        ${toggle("teamColour", current.teamColour, t("gov.teamColour"), t("gov.teamColourHint"))}
        ${loading ? "" : toggle("spellTimers", current.spellTimers, t("gov.spellTimers"), t("gov.spellTimersHint"))}
        ${loading || !current.spellTimers ? "" : `${slider("spellHeadStart", t("gov.headStart"), 0, 10, 0.5, current.spellHeadStart)}<p class="settings-note">${esc(t("gov.headStartHint"))}</p><p class="settings-note">${esc(t("gov.spellHasteHint"))}</p>`}
      </section>
      <section class="gov-ed-section">
        <h4 class="settings-group-title">${esc(t("gov.layout"))}</h4>
        <div class="field inline">${segmented("layout", current.layout, [["combined", t("gov.layout.combined")], ["split", t("gov.layout.split")], ...(loading ? [["cards", t("gov.layout.cards")] as [string, string]] : [])])}</div>
        ${current.layout === "combined" ? "" : `<label class="field inline"><span>${esc(t("settings.govTeams"))}</span>${segmented("teams", current.teams, [["both", t("settings.govTeamsBoth")], ["allies", t("settings.govTeamsAllies")], ["enemies", t("settings.govTeamsEnemies")]])}</label>`}
        <p class="settings-note">${esc(t(layoutHint(current.layout, loading)))}</p>
      </section>
      ${loading ? cardsHtml(current) : ""}
      <section class="gov-ed-section">
        <h4 class="settings-group-title">${esc(t("gov.columns"))}</h4>
        <p class="settings-note">${esc(t(loading ? "gov.columnsHintLoading" : "gov.columnsHint"))}</p>
        <div class="gov-ed-cols">${columnsHtml(current)}</div>
      </section>
      <section class="gov-ed-section">
        <h4 class="settings-group-title">${esc(t("gov.sections"))}</h4>
        ${sections.map((id) => toggle(`sec_${id}`, current.sections.includes(id), sectionLabel(id))).join("")}
        <p class="settings-note">${esc(t("settings.govSources"))}</p>
      </section>
      ${backgroundHtml()}
      ${positionHtml()}`;
  };

  const drawControls = (): void => {
    const top = sideEl.scrollTop;
    sideEl.innerHTML = controlsHtml();
    sideEl.scrollTop = top;
    sideEl.querySelectorAll<HTMLInputElement>(".lc-slider").forEach((range) => rollTo(sideEl.querySelector<HTMLElement>(`[data-for="${range.name}"]`)!, `${shownNumber(Number(range.value))} %`));
  };

  /** Everything a profile or stage change redraws. */
  const switchTo = (): void => {
    placer?.flush();
    drawBar();
    drawControls();
    stageHtml();
    drawTools();
  };

  /** A change to the stage's settings: saved at once, the stage follows. */
  const update = (change: (current: OverlayStage) => void, controls = false): void => {
    const current = stage();
    if (!current) return;
    change(current);
    saveStage();
    if (controls) drawControls();
    placer?.update({ stage: current });
    drawTools();
  };

  // ------------------------------------------------------------ closing

  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && !(event.target as HTMLElement | null)?.closest("select")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void close();
    }
  };

  const close = async (): Promise<void> => {
    if (!open) return;
    open = false;
    placer?.flush();
    document.removeEventListener("keydown", onKey, true);
    room.disconnect();
    unlisten.then((stop) => stop()).catch(() => undefined);
    closeEditor = null;
    void leave(overlay, "overlay-out").then(() => placer?.destroy());
    previousFocus?.focus?.();
    await saving;
  };
  closeEditor = close;

  document.addEventListener("keydown", onKey, true);
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) void close();
  });

  // Places set in the positioning window (or anywhere else) show up here once nothing of ours is still being saved.
  const unlisten = events.onGameOverlayPrefs((next) => {
    if (pending > 0 || !open) return;
    prefs = next;
    const current = stage();
    placer?.setPositions((current ?? shown()).positions);
  });

  // ------------------------------------------------------------ events

  overlay.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest('[data-gov-ed="back"]')) return void close();
    if (target.closest('[data-gov-ed="close"]')) {
      // The X leaves the editor and the Settings page it was opened from.
      void close();
      document.querySelector<HTMLElement>("#modal-root > .overlay:not(.gov-overlay) .modal-close")?.click();
      return;
    }
    const option = target.closest<HTMLElement>("[data-gov-option]");
    const action = target.closest<HTMLElement>("[data-gov-profile]");
    const style = target.closest<HTMLElement>("[data-gov-style]");
    const move = target.closest<HTMLElement>("[data-gov-move-col]");
    const align = target.closest<HTMLElement>("[data-gov-align]")?.dataset.govAlign as Align | undefined;
    const background = target.closest<HTMLElement>("[data-gov-bg]")?.dataset.govBg;
    if (option) {
      const group = option.closest<HTMLElement>("[data-gov-group]")?.dataset.govGroup;
      const value = option.dataset.govOption ?? "";
      if (group === "profile") {
        profile = value as OverlayProfileName;
        switchTo();
      } else if (group === "stage") {
        stageName = value as OverlayStageName;
        switchTo();
      } else if (group === "layout") {
        update((current) => {
          current.layout = value as OverlayStage["layout"];
          // The per card blocks have the card look (a table or lines need more room than a card is wide).
          if (stageName === "loading" && current.layout === "cards" && (current.style === "table" || current.style === "rows")) current.style = "cards";
        }, true);
      } else if (group === "cardOrder") update((current) => (current.card.order = value as OverlayStage["card"]["order"]), true);
      else if (group === "anchorAllies" || group === "anchorEnemies") {
        // The blocks go to the new place at once: a place kept from the old anchor would hide the change.
        update((current) => {
          if (group === "anchorAllies") current.card.anchorAllies = value as OverlayStage["card"]["anchorAllies"];
          else current.card.anchorEnemies = value as OverlayStage["card"]["anchorEnemies"];
        }, true);
        placer?.resetPlace(group === "anchorAllies" ? "allies" : "enemies");
      } else if (group === "teams") update((current) => (current.teams = value as OverlayStage["teams"]), true);
      else if (group === "panel") {
        placer?.select(value as OverlayPanel);
        drawTools();
      } else if (group === "bgkind" || group === "bgtone") {
        if (group === "bgkind") bg.kind = value as BgKind;
        else bg.tone = value as BgTone;
        saveBg(bg);
        drawControls();
        placer?.update(settings());
      }
    } else if (action) {
      const kind = action.dataset.govProfile as "copy" | "reset";
      placer?.flush();
      void saving
        .then(() => api.gameOverlayProfile(profile, kind))
        .then((next) => {
          prefs = next;
          switchTo();
        })
        .catch((error) => toast("error", describe(error)));
    } else if (style) {
      update((current) => (current.style = style.dataset.govStyle as OverlayStyle), true);
    } else if (move) {
      const id = move.closest<HTMLElement>("[data-gov-col]")?.dataset.govCol ?? "";
      update((current) => {
        const index = current.columns.indexOf(id);
        const next = index + (move.dataset.govMoveCol === "up" ? -1 : 1);
        if (index < 0 || next < 0 || next >= current.columns.length) return;
        [current.columns[index], current.columns[next]] = [current.columns[next], current.columns[index]];
      }, true);
    } else if (align) {
      placer?.align(align);
    } else if (target.closest("[data-gov-card-reset]")) {
      update((current) => (current.card = { ...DEFAULT_CARD }), true);
    } else if (target.closest("[data-gov-mirror]")) {
      placer?.mirror();
      drawTools();
    } else if (target.closest("[data-gov-reset-one]")) {
      placer?.resetSelected();
    } else if (background === "choose") {
      void api
        .gameOverlayBackgroundChoose(t("gov.bg.choose"))
        .then((next) => {
          if (!next) return;
          mine = next;
          bg.kind = "mine";
          saveBg(bg);
          drawControls();
          placer?.update(settings());
        })
        .catch((error) => toast("error", describe(error)));
    } else if (background === "remove") {
      void api
        .gameOverlayBackgroundClear()
        .then((next) => {
          mine = next;
          if (bg.kind === "mine") bg.kind = "game";
          saveBg(bg);
          drawControls();
          placer?.update(settings());
        })
        .catch((error) => toast("error", describe(error)));
    } else if (target.closest("[data-gov-place]")) {
      placer?.flush();
      void saving
        .then(() => api.gameOverlayPlaceOpen(profile, stageName, monitorId))
        .catch((error) => toast("error", describe(error)));
    } else if (target.closest("[data-gov-forget]")) {
      placer?.flush();
      void saving
        .then(() => api.gameOverlayReset(profile, stageName))
        .then((next) => {
          prefs = next;
          placer?.setPositions({});
          drawTools();
          toast("success", t("gov.positionReset"));
        })
        .catch((error) => toast("error", describe(error)));
    }
  });

  overlay.addEventListener("input", (event) => {
    const field = event.target as HTMLInputElement;
    const apply = SLIDERS[field.name];
    if (!apply) return;
    const value = Number(field.value);
    field.style.setProperty("--p", String((value - Number(field.min)) / (Number(field.max) - Number(field.min))));
    rollTo(sideEl.querySelector<HTMLElement>(`[data-for="${field.name}"]`)!, unitText(field.name, value));
    const current = stage();
    if (!current) return;
    apply(current, value);
    placer?.update({ stage: current });
  });

  overlay.addEventListener("change", (event) => {
    const field = event.target as HTMLInputElement;
    if (field.name in SLIDERS) return saveStage();
    if (field.name === "monitor") {
      monitorId = field.value;
      localStorage.setItem("govEditor", JSON.stringify({ monitor: monitorId, guides }));
      placer?.flush();
      stageHtml();
      drawTools();
      return;
    }
    if (field.name === "guides") {
      guides = field.checked;
      localStorage.setItem("govEditor", JSON.stringify({ monitor: monitorId, guides }));
      placer?.update({ guides });
      return;
    }
    if (field.name === "stageEnabled") return update((current) => (current.enabled = field.checked));
    if (field.name === "teamColour") return update((current) => (current.teamColour = field.checked));
    if (field.name === "spellTimers") return update((current) => (current.spellTimers = field.checked));
    if (field.name === "cardSwapRows") return update((current) => (current.card.blueTop = !field.checked));
    if (field.name.startsWith("col_")) {
      const id = field.name.slice(4);
      return update((current) => {
        if (field.checked && !current.columns.includes(id)) current.columns.push(id);
        if (!field.checked) current.columns = current.columns.filter((column) => column !== id);
      }, true);
    }
    if (field.name.startsWith("sec_")) {
      const id = field.name.slice(4);
      update((current) => {
        if (field.checked && !current.sections.includes(id)) current.sections.push(id);
        if (!field.checked) current.sections = current.sections.filter((section) => section !== id);
      });
    }
  });

  drawBar();
  drawControls();
  drawTools();
  // The page is in the document, so the room for the stage can be measured now (no animation frame: a hidden window
  // does not run those).
  stageHtml();
  drawTools();
}
