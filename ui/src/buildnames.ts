// Names of the rune page and item set this app writes into the League client. Short, one line in the client's
// lists, and always starting with "LC:" (that prefix is how the app finds its own page again; the older "Companion:"
// prefix is still recognised by the Rust side).

/** Short lane words for the names shown in the League client (one line in its rune page list). */
const LANE_NAME: Record<string, string> = { top: "Top", jungle: "Jungle", mid: "Mid", adc: "Bot", support: "Support" };
/** Rune page names stay on one line in the client's list. */
const RUNE_NAME_MAX = 20;

/** A champion's name that fits `room` characters: whole, without spaces, its first word, then cut. */
export function fitChampion(name: string, room: number): string {
  const clean = name.replace(/\s*&.*$/, "").trim();
  const candidates = [clean, clean.replace(/[\s']/g, ""), clean.split(/[\s']/)[0] ?? clean];
  return candidates.find((candidate) => candidate.length <= room) ?? cut(candidates[2] ?? clean, room);
}

const cut = (name: string, room: number): string => name.slice(0, Math.max(3, room));

/** Rune page name, e.g. "LC: LeBlanc Mid", "LC: Ahri ARAM" (the prefix is how the app finds its own page again). */
export function runeNameFor(champion: string, lane: string, aram: boolean, mayhem: boolean): string {
  const tag = LANE_NAME[lane] ?? (aram ? (mayhem ? "Mayhem" : "ARAM") : "");
  const head = "LC: ";
  const room = RUNE_NAME_MAX - head.length - (tag ? tag.length + 1 : 0);
  return `${head}${fitChampion(champion, room)}${tag ? ` ${tag}` : ""}`;
}

/** Item set title, e.g. "LC: AP Ahri", "LC: AP Ahri vs Zed ARAM". */
export function itemSetTitleFor(champion: string, kind: "AP" | "AD", against: string, aram: boolean, mayhem: boolean): string {
  // Mayhem has its own item set: "LC: Ahri Mayhem" (no AP/AD tag, no matchups in ARAM).
  if (aram && mayhem) return `LC: ${fitChampion(champion, 32 - 4 - 7)} Mayhem`;
  const tail = `${against ? ` vs ${fitChampion(against, 10)}` : ""}${aram ? (mayhem ? " Mayhem" : " ARAM") : ""}`;
  return `LC: ${kind} ${fitChampion(champion, 32 - 4 - kind.length - 1 - tail.length)}${tail}`;
}

/** Rune page name of a pro build, e.g. "LC: Pro Olaf". */
export function proRuneNameFor(champion: string): string {
  const head = "LC: Pro ";
  return `${head}${fitChampion(champion, RUNE_NAME_MAX - head.length)}`;
}

/** Item set title of a pro build, e.g. "LC: Pro Jaehyuk Olaf" (the player's name cut to fit). */
export function proSetTitleFor(champion: string, player: string): string {
  const head = "LC: Pro ";
  const name = player.length > 12 ? player.slice(0, 12) : player;
  return `${head}${name} ${fitChampion(champion, 32 - head.length - name.length - 1)}`;
}
