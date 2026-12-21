// Champion names and ids. The table bundled with the app (champion-meta.json) is older than the game after a
// patch that adds a champion; the running League client knows every champion of its own patch, so its list
// (`champion_summary`, cached on disk by the backend) fills the gaps: names, the picker and pictures never
// depend on the bundled table alone.
import { api } from "./api";
import championMeta from "./data/champion-meta.json";

const META = championMeta as Record<string, { n: string }>;
const extra = new Map<number, string>();
let loaded: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** Reads the client's list once; later calls give the same promise. Failing quietly leaves the bundled table. */
export function loadChampions(): Promise<void> {
  loaded ??= api
    .championSummary()
    .then((list) => {
      let added = false;
      for (const champion of list) {
        if (champion.id > 0 && champion.name && !META[String(champion.id)] && !extra.has(champion.id)) {
          extra.set(champion.id, champion.name);
          added = true;
        }
      }
      if (added) listeners.forEach((listener) => listener());
    })
    .catch(() => {
      loaded = null;
    });
  return loaded;
}

/** Called when the client's list brought champions the bundled table lacks. Returns the way to stop listening. */
export function onChampionsLoaded(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const championName = (id: number): string => META[String(id)]?.n ?? extra.get(id) ?? `#${id}`;

/** A name or "" when the champion is unknown. */
export const knownChampionName = (id: number): string => META[String(id)]?.n ?? extra.get(id) ?? "";

/** Every champion, A to Z (the bundled ones plus newer ones from the client). */
export function championChoices(): { id: number; name: string }[] {
  const list = Object.entries(META).map(([id, meta]) => ({ id: Number(id), name: meta.n }));
  for (const [id, name] of extra) list.push({ id, name });
  return list.sort((left, right) => left.name.localeCompare(right.name));
}
