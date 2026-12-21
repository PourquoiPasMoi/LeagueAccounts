// The order of a team's players on the loading screen. The game shows each team's cards in the order of Riot's live
// player list (the participants' order), which the app reads as each player's `slot`; before that list can be read the
// roles are used (the game lists a role-based queue by role: top, jungle, middle, bottom, support), then the order the
// client's game session gives. Pure functions, no page: checked on their own (see examples/loading_order_check.rs for
// the proof against two real loading screens).

export type PlayerOrder = "auto" | "lobby" | "role" | "reverse";

/** Role names as the client gives them in lower case (`utility` is support). */
export const ROLE_ORDER = ["top", "jungle", "middle", "bottom", "utility"] as const;

const roleIndex = (position: string): number => ROLE_ORDER.indexOf(position.toLowerCase() as (typeof ROLE_ORDER)[number]);

/** Whether every one of the (up to five) players has a role of their own: the only case where a role order is known. */
export function hasRoles(players: { position: string }[]): boolean {
  const seen = new Set<number>();
  for (const player of players) {
    const index = roleIndex(player.position);
    if (index < 0 || seen.has(index)) return false;
    seen.add(index);
  }
  return players.length > 0;
}

/** Whether every player has his own place in Riot's live list (then that list gives the order). */
export function hasSlots(players: { slot?: number | null }[]): boolean {
  const seen = new Set<number>();
  for (const player of players) {
    if (player.slot === null || player.slot === undefined || seen.has(player.slot)) return false;
    seen.add(player.slot);
  }
  return players.length > 0;
}

/**
 * One team in display order. `auto`: Riot's live list order when every player has his place in it, else by role when
 * all of them have their own role, else the order given (the client's session order). `lobby`: the order given.
 * `role`: by role when complete, else the order given. `reverse`: `auto` backwards. Never reorders by a guess: a
 * missing or shared role/place leaves the order given.
 */
export function orderTeam<T extends { position: string; slot?: number | null }>(players: T[], order: PlayerOrder): T[] {
  const bySlot = (): T[] | null => (hasSlots(players) ? [...players].sort((left, right) => (left.slot ?? 0) - (right.slot ?? 0)) : null);
  const byRole = (): T[] => (hasRoles(players) ? [...players].sort((left, right) => roleIndex(left.position) - roleIndex(right.position)) : players);
  if (order === "lobby") return players;
  if (order === "role") return byRole();
  const automatic = bySlot() ?? byRole();
  return order === "reverse" ? [...automatic].reverse() : automatic;
}
