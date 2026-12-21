// The game overlay's numbers: everyone once (the game's roster: sides and live numbers from Riot's live list,
// rank, mastery and damage profile from the League client) per team, plus sample players for placing the
// panels outside a game, for the editor's preview and for the browser preview.
import type { GameOverlayData, LiveGame, LivePlayer, LiveStats, LiveStatsPlayer, Roster, RosterPlayer } from "./api";
import { knownChampionName } from "./champions";
import { orderTeam, type PlayerOrder } from "./overlayorder";
import { rosterOf } from "./roster";

export interface OverlayRow {
  team: number;
  /** On the player's own team. */
  ally: boolean;
  me: boolean;
  bot: boolean;
  name: string;
  tag: string;
  championId: number;
  /** The champion's name (shown for a bot). */
  champion: string;
  level: number | null;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  cs: number | null;
  csMin: number | null;
  vision: number | null;
  items: number[];
  /** The runes the player is known to have (only the player at the keyboard) and the two rune trees (everyone). */
  perks: number[];
  runeStyles: number[];
  dead: boolean;
  respawn: number;
  tier: string;
  division: string;
  lp: number;
  wins: number;
  /** The season's losses, or null when the client did not give them (it sends the wins alone for many players). */
  losses: number | null;
  /** The role the client lists the player in (`top`, `jungle`, `middle`, `bottom`, `utility`), "" when it has none. */
  position: string;
  recentGames: number;
  recentWins: number;
  masteryLevel: number;
  masteryPoints: number;
  damageType: string;
  damageWeight: number;
  spells: number[];
  /** Players of a team with the same number queued together (0 when unknown). */
  party: number;
  /** The champions they have the most mastery points on (at most three). */
  topChampions: number[];
  /** Where Riot's live list has the player within the team (0 first), null until it could be read. */
  slot: number | null;
}

export interface OverlayTeam {
  team: number;
  ally: boolean;
  rows: OverlayRow[];
  kills: number | null;
  towers: number | null;
  dragons: number | null;
  barons: number | null;
  /** Share of the team's damage that is physical (AD) and magic (AP), 0..1 each; null when no champion has a profile. */
  mix: { ad: number; ap: number } | null;
}

const championName = (id: number, fallback: string): string => fallback || knownChampionName(id);

/** The season's losses, or null when they are not known. The client sends the wins alone for a lot of players (a
    `losses` of 0 next to hundreds of wins), so 0 counts as "not given" unless it is the player's own entry; a real
    0 with very few wins would show as wins only, never as a made-up 100 %. */
export function lossesOf(queue: { wins: number; losses: number } | null, own: boolean): number | null {
  if (!queue) return null;
  if (queue.losses > 0 || own) return queue.losses;
  return queue.wins > 0 ? null : 0;
}

/** One row per player of the roster. */
function rowOf(player: RosterPlayer, myTeam: number, minutes: number): OverlayRow {
  const rank = player.rank;
  const live = player.stats;
  const queue = rank?.solo ?? rank?.flex ?? null;
  return {
    team: player.team,
    ally: player.team === myTeam,
    me: player.isMe,
    bot: player.bot,
    name: player.gameName,
    tag: player.tagLine,
    championId: player.championId,
    champion: championName(player.championId, player.champion),
    level: live?.level ?? null,
    kills: live?.kills ?? null,
    deaths: live?.deaths ?? null,
    assists: live?.assists ?? null,
    cs: live?.cs ?? null,
    csMin: live ? live.cs / minutes : null,
    vision: live ? live.vision : null,
    items: live?.items ?? [],
    perks: live?.perks ?? [],
    runeStyles: live?.runeStyles ?? [],
    dead: live?.dead ?? false,
    respawn: live?.respawn ?? 0,
    tier: queue?.tier ?? "",
    division: queue?.division ?? "",
    lp: queue?.lp ?? 0,
    wins: queue?.wins ?? 0,
    losses: lossesOf(queue, player.isMe),
    position: rank?.position ?? "",
    recentGames: rank?.recentGames ?? 0,
    recentWins: rank?.recentWins ?? 0,
    masteryLevel: rank?.masteryLevel ?? 0,
    masteryPoints: rank?.masteryPoints ?? 0,
    damageType: rank?.damageType ?? "",
    damageWeight: rank?.damageWeight || 2,
    spells: [rank?.spell1Id ?? 0, rank?.spell2Id ?? 0].filter((id) => id > 0),
    party: rank?.party ?? 0,
    topChampions: rank?.topChampions ?? [],
    slot: rank?.slot ?? null,
  };
}

/** Each team's damage mix from the champions' own damage type, weighted by how much damage they are meant to deal. */
function mixOf(rows: OverlayRow[]): OverlayTeam["mix"] {
  let ad = 0;
  let ap = 0;
  for (const row of rows) {
    const weight = row.damageWeight || 2;
    if (row.damageType === "physical") ad += weight;
    else if (row.damageType === "magic") ap += weight;
    else if (row.damageType === "mixed") {
      ad += weight / 2;
      ap += weight / 2;
    }
  }
  const total = ad + ap;
  return total ? { ad: ad / total, ap: ap / total } : null;
}

/** Teams in display order: the player's own first. */
export function teamsOf(data: GameOverlayData, order: PlayerOrder = "auto"): OverlayTeam[] {
  const roster: Roster = rosterOf(data.game, data.stats);
  if (!roster.players.length) return [];
  const stats = data.stats;
  const myTeam = roster.myTeam || 1;
  const minutes = Math.max(1, (stats?.gameTime ?? 0) / 60);
  const rows = roster.players.map((player) => rowOf(player, myTeam, minutes));
  const teams = [...new Set(rows.map((row) => row.team))].sort((left, right) => (left === myTeam ? -1 : right === myTeam ? 1 : left - right));
  return teams.map((team) => {
    // Live numbers come in the game's own list order; before the match the loading screen's order is used.
    const own = stats ? rows.filter((row) => row.team === team) : orderTeam(rows.filter((row) => row.team === team), order);
    const index = team === 2 ? 1 : 0;
    return {
      team,
      ally: team === myTeam,
      rows: own,
      kills: stats ? own.reduce((sum, row) => sum + (row.kills ?? 0), 0) : null,
      towers: stats?.towers[index] ?? null,
      dragons: stats?.dragons[index] ?? null,
      barons: stats?.barons[index] ?? null,
      mix: mixOf(own),
    };
  });
}

/** Sample players (invented names) for placing the box outside a game and for the browser preview. */
/** `loading`: before the match starts, so no live numbers yet. */
export function demoData(loading = false): GameOverlayData {
  const player = (
    team: number,
    name: string,
    championId: number,
    tier: string,
    division: string,
    wins: number,
    losses: number,
    masteryLevel: number,
    masteryPoints: number,
    damageType: string,
    damageWeight: number,
    extra: Partial<LivePlayer> = {},
  ): LivePlayer => ({
    gameName: name,
    tagLine: "EUW",
    championId,
    team,
    isMe: false,
    position: "",
    solo: tier ? { tier, division, lp: 40 + ((wins * 7) % 60), wins, losses } : null,
    flex: null,
    previousTier: "",
    recentGames: 20,
    recentWins: 11,
    championGames: 4,
    championWins: 2,
    unknown: false,
    masteryLevel,
    masteryPoints,
    damageType,
    damageWeight,
    spell1Id: 4,
    spell2Id: [14, 12, 7][wins % 3],
    party: 0,
    topChampions: [championId, 103, 7].filter((id, index, list) => list.indexOf(id) === index),
    // The sample's loading order is the role order.
    slot: Math.max(-1, ["top", "jungle", "middle", "bottom", "utility"].indexOf(extra.position ?? "")) >= 0 ? ["top", "jungle", "middle", "bottom", "utility"].indexOf(extra.position ?? "") : null,
    ...extra,
  });
  const live = (name: string, champion: string, team: number, level: number, k: number, d: number, a: number, cs: number, items: number[], extra: Partial<LiveStatsPlayer> = {}): LiveStatsPlayer => ({
    gameName: name,
    tagLine: "EUW",
    champion,
    team,
    position: "",
    level,
    kills: k,
    deaths: d,
    assists: a,
    cs,
    vision: 0,
    items,
    dead: false,
    respawn: 0,
    bot: false,
    perks: [],
    runeStyles: [],
    ...extra,
  });
  const players = [
    player(1, "Mira", 103, "GOLD", "II", 118, 104, 7, 182400, "magic", 3, { isMe: true, position: "middle", party: 11 }),
    player(1, "Kestrel", 22, "PLATINUM", "IV", 201, 187, 5, 41200, "physical", 3, { position: "bottom" }),
    player(1, "Ondine", 412, "SILVER", "I", 77, 80, 6, 96800, "magic", 1, { position: "utility", party: 11 }),
    player(1, "Brisk", 266, "EMERALD", "III", 164, 140, 10, 311000, "physical", 2, { position: "top" }),
    player(1, "Tamsin", 64, "GOLD", "IV", 63, 0, 4, 22900, "physical", 3, { position: "jungle", party: 12 }),
    player(2, "Orrin", 777, "DIAMOND", "IV", 233, 205, 8, 120300, "physical", 3, { position: "top" }),
    player(2, "Vesper", 61, "", "", 0, 0, 5, 54000, "magic", 3, { position: "middle" }),
    player(2, "Hale", 54, "PLATINUM", "II", 144, 132, 3, 9800, "magic", 2, { position: "jungle", party: 21 }),
    player(2, "Juno", 145, "GOLD", "I", 109, 96, 6, 88700, "mixed", 3, { position: "bottom", party: 21 }),
    player(2, "Pike", 117, "SILVER", "III", 61, 70, 7, 140200, "magic", 1, { position: "utility", party: 21 }),
  ];
  const stats: LiveStats = {
    gameTime: 14 * 60 + 32,
    players: [
      live("Mira", "Ahri", 1, 13, 7, 2, 6, 118, [6655, 3020, 3157, 3135, 1056, 0], { perks: [8112, 8126, 8347], runeStyles: [8100, 8300] }),
      live("Kestrel", "Ashe", 1, 12, 4, 3, 9, 104, [6672, 3006, 1038, 3086, 0, 0], { runeStyles: [8000, 8300] }),
      live("Ondine", "Lulu", 1, 11, 1, 4, 14, 26, [3869, 3158, 3108, 0, 0, 0]),
      live("Brisk", "Sion", 1, 12, 3, 5, 8, 131, [3068, 3047, 1011, 0, 0, 0]),
      live("Tamsin", "Lee Sin", 1, 11, 5, 4, 7, 96, [6692, 3111, 3134, 0, 0, 0]),
      live("Orrin", "Draven", 2, 14, 9, 2, 5, 142, [6676, 3006, 3036, 1038, 0, 0], { runeStyles: [8100, 8000] }),
      live("Vesper", "Orianna", 2, 13, 3, 3, 8, 122, [6653, 3020, 3157, 0, 0, 0], { runeStyles: [8300, 8200] }),
      live("Hale", "Brand", 2, 12, 6, 4, 10, 38, [6655, 3020, 3135, 0, 0, 0]),
      live("Juno", "Kai'Sa", 2, 12, 4, 6, 5, 98, [3153, 3009, 1037, 0, 0, 0], { dead: true, respawn: 12 }),
      live("Pike", "Nautilus", 2, 11, 0, 5, 12, 31, [3190, 3047, 2065, 0, 0, 0]),
    ],
    dragons: [2, 1],
    barons: [0, 0],
    heralds: [1, 0],
    towers: [3, 1],
    inhibitors: [0, 0],
    roster: { myTeam: 1, players: [], stale: false },
  };
  stats.roster.players = players.map((rank, index) => ({
    team: rank.team,
    isMe: rank.isMe,
    bot: false,
    gameName: rank.gameName,
    tagLine: rank.tagLine,
    championId: rank.championId,
    champion: stats.players[index].champion,
    rank,
    stats: stats.players[index],
  }));
  const game: LiveGame = { gameId: 0, queueId: 450, gameMode: "ARAM", myTeam: 1, players };
  return { game, stats: loading ? null : stats };
}
