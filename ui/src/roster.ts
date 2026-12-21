// Everyone in the game once: the sides and live numbers come from Riot's live list while the match runs, the
// rank and mastery from the League client's session (read once per game). Before the match starts (loading
// screen) the client's session is used as it is.
import type { LiveGame, LiveStats, Roster, RosterPlayer } from "./api";

export function rosterOf(game: LiveGame | null, stats: LiveStats | null): Roster {
  if (stats?.roster?.players.length) return stats.roster;
  if (!game) return { myTeam: 0, players: [], stale: false };
  const players: RosterPlayer[] = game.players.map((player) => ({
    team: player.team,
    isMe: player.isMe,
    bot: player.unknown && !player.gameName,
    gameName: player.gameName,
    tagLine: player.tagLine,
    championId: player.championId,
    champion: "",
    rank: player,
    stats: null,
  }));
  return { myTeam: game.myTeam, players, stale: false };
}
