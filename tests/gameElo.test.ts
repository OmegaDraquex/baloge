import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GAME_ELO,
  MAX_GAME_ELO,
  MIN_GAME_ELO,
  computeEloUpdate,
  matchOpponentElo,
} from '../src/game/elo.ts';

describe('Game Elo & matchmaking', () => {
  it('uses provisional K=40 for first 15 games and K=20 afterwards', () => {
    const provWin = computeEloUpdate({ elo: DEFAULT_GAME_ELO, gamesPlayed: 0 }, 600, 'win');
    expect(provWin.delta).toBe(20);
    expect(provWin.newElo).toBe(620);
    expect(provWin.nextState.gamesPlayed).toBe(1);

    const estWin = computeEloUpdate({ elo: 1200, gamesPlayed: 15 }, 1200, 'win');
    expect(estWin.delta).toBe(10);
    expect(estWin.newElo).toBe(1210);

    const estLoss = computeEloUpdate({ elo: 1200, gamesPlayed: 15 }, 1200, 'loss');
    expect(estLoss.delta).toBe(-10);

    const drawEqual = computeEloUpdate({ elo: 1200, gamesPlayed: 20 }, 1200, 'draw');
    expect(drawEqual.delta).toBe(0);
  });

  it('rewards beating a stronger opponent more than a weaker one', () => {
    const beatStronger = computeEloUpdate({ elo: 800, gamesPlayed: 20 }, 900, 'win');
    const beatWeaker = computeEloUpdate({ elo: 800, gamesPlayed: 20 }, 700, 'win');
    expect(beatStronger.delta).toBeGreaterThan(beatWeaker.delta);
  });

  it('matches opponents within ±50 and clamps to [200, 2800]', () => {
    expect(matchOpponentElo(600, () => 0)).toBe(550);
    expect(matchOpponentElo(600, () => 0.9999)).toBe(650);
    expect(matchOpponentElo(MIN_GAME_ELO, () => 0)).toBe(MIN_GAME_ELO);
    expect(matchOpponentElo(MAX_GAME_ELO, () => 0.9999)).toBe(MAX_GAME_ELO);
  });
});
