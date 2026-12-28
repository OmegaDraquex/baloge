import type { GameOutcome, GameRatingState } from './types.ts';

export const DEFAULT_GAME_ELO = 600;
export const MIN_GAME_ELO = 200;
export const MAX_GAME_ELO = 2800;
export const MATCHMAKING_SPREAD = 50;
export const PROVISIONAL_GAME_COUNT = 15;
export const PROVISIONAL_K = 40;
export const ESTABLISHED_K = 20;

export function clampGameElo(elo: number): number {
  return Math.max(MIN_GAME_ELO, Math.min(MAX_GAME_ELO, Math.round(elo)));
}

/**
 * Match an opponent uniformly within ±50 Elo of the player's current rating.
 */
export function matchOpponentElo(playerElo: number, rng: () => number = Math.random): number {
  const lo = clampGameElo(playerElo - MATCHMAKING_SPREAD);
  const hi = clampGameElo(playerElo + MATCHMAKING_SPREAD);
  const span = Math.max(0, hi - lo);
  const r = Math.min(0.9999999, Math.max(0, rng()));
  return lo + Math.floor(r * (span + 1));
}

export interface EloUpdateResult {
  newElo: number;
  delta: number;
  nextState: GameRatingState;
}

/**
 * Standard Elo update (K=40 for first 15 provisional games, K=20 thereafter).
 */
export function computeEloUpdate(
  current: GameRatingState,
  opponentElo: number,
  outcome: GameOutcome,
): EloUpdateResult {
  const expected = 1 / (1 + 10 ** ((opponentElo - current.elo) / 400));
  const score = outcome === 'win' ? 1 : outcome === 'draw' ? 0.5 : 0;
  const k = current.gamesPlayed < PROVISIONAL_GAME_COUNT ? PROVISIONAL_K : ESTABLISHED_K;
  const newElo = clampGameElo(current.elo + k * (score - expected));
  return {
    newElo,
    delta: newElo - current.elo,
    nextState: {
      elo: newElo,
      gamesPlayed: current.gamesPlayed + 1,
    },
  };
}
