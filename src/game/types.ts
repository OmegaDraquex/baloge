import type { Color } from '../core/types.ts';

export type TimeControlId = 'untimed' | '5+0' | '10+0';

export interface TimeControlSpec {
  id: TimeControlId;
  label: string;
  baseSec: number | null;
  incSec: number;
}

export const TIME_CONTROLS: readonly TimeControlSpec[] = [
  { id: 'untimed', label: 'Untimed', baseSec: null, incSec: 0 },
  { id: '5+0', label: '5+0', baseSec: 300, incSec: 0 },
  { id: '10+0', label: '10+0', baseSec: 600, incSec: 0 },
] as const;

export function getTimeControlSpec(id: TimeControlId): TimeControlSpec {
  return TIME_CONTROLS.find((t) => t.id === id) ?? TIME_CONTROLS[0];
}

export type GameOpponentEngine = 'stockfish' | 'allie';

export interface GameRatingState {
  elo: number;
  gamesPlayed: number;
}

export type GameEndReason =
  | 'checkmate'
  | 'stalemate'
  | 'threefold'
  | 'insufficient'
  | 'fifty_move'
  | 'timeout'
  | 'resignation';

export type GameOutcome = 'win' | 'loss' | 'draw';

export interface ActiveGameRecord {
  id: 'current';
  gameId: string;
  playerColor: Color;
  opponentEngine: GameOpponentEngine;
  opponentElo: number;
  playerEloAtStart: number;
  timeControl: TimeControlId;
  movesUci: string[];
  /** Remaining clock (ms) of the mover AFTER each ply in movesUci (null for untimed). */
  moveClocksMs: (number | null)[];
  whiteClockMs: number | null;
  blackClockMs: number | null;
  status: 'playing' | 'finished';
  result: '1-0' | '0-1' | '1/2-1/2' | null;
  endReason: GameEndReason | null;
  playerOutcome: GameOutcome | null;
  eloAfter: number | null;
  eloDelta: number | null;
  /** Consecutive opponent turns where the engine assessed the player's win chance as hopeless. */
  hopelessStreak?: number;
  /** Plies flagged by the player during the match ("I didn't know what to play here"). */
  flaggedPlies?: number[];
  createdAt: number;
  updatedAt: number;
}

export interface PendingBlunderGameRecord {
  gameId: string;
  pgn: string;
  playerColor: Color;
  opponentElo: number;
  flaggedPlies?: number[];
  createdAt: number;
  attempts: number;
}
