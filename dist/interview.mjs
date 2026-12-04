import { stageName } from './model.mjs';

export function interviewGuest(state, matches) {
  const game = state.game;
  const finishedGame = game?.phase === 'gameover' ? game : null;
  const id = state.active ?? finishedGame?.matchId ?? state.lastInterviewMatchId;
  const match = id ? matches.find(item => item.id === id) : matches.find(item => item.id === 'F1' && item.winner);
  if (!match?.teams.every(Boolean)) return null;

  if (match.winner) {
    const title = match.id === 'F1' ? 'Чемпионы DUO CUP' : 'Победители серии';
    return { team: match.winner, detail: `${title} · ${stageName(match.id)} · ${Math.max(...match.score)} : ${Math.min(...match.score)}` };
  }
  if (game && (!finishedGame || finishedGame.matchId !== match.id)) return null;

  if (finishedGame && Number.isInteger(game.ct) && Number.isInteger(game.t) && game.ct !== game.t) {
    const ct = match.teams.find(team => team.id === game.ctTeam);
    const team = ct && (game.ct > game.t ? ct : match.teams.find(team => team !== ct));
    if (team) return { team, detail: ['Победители карты', game.map, `${Math.max(game.ct, game.t)} : ${Math.min(game.ct, game.t)}`].filter(Boolean).join(' · ') };
  }
  const lastMap = state.broadcast?.[match.id]?.mapResults?.at(-1);
  if (!lastMap || (finishedGame && finishedGame.mapId !== lastMap.mapId)) return null;
  const team = match.teams.find(team => team.id === lastMap.winner);
  return team ? { team, detail: `Победители карты · ${stageName(match.id)}` } : null;
}
