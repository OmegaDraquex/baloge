import type { Chess } from 'chess.js';
import { type UciScore, uciScoreToCp } from '../core/evalMath.ts';
import type { Color } from '../core/types.ts';

export const HOPELESS_STREAK_REQUIRED = 2;
export const ALLIE_HOPELESS_WIN_PROB = 0.025; // <= 2.5% Elo-calibrated human win chance
export const STOCKFISH_HOPELESS_PLAYER_CP = -750; // <= -7.5 pawns (or forced mate against player)

/**
 * Returns true if `side` still has theoretical mating material (any pawn, rook, queen,
 * or at least 2 minor pieces). If false, `side` mathematically cannot win the game.
 */
export function hasSufficientMaterialForSide(chess: Chess, side: Color): boolean {
  const board = chess.board();
  let knights = 0;
  let bishops = 0;
  for (const row of board) {
    for (const sq of row) {
      if (!sq || sq.color !== side) continue;
      if (sq.type === 'p' || sq.type === 'r' || sq.type === 'q') return true;
      if (sq.type === 'n') knights++;
      if (sq.type === 'b') bishops++;
    }
  }
  return knights + bishops >= 2;
}

/**
 * Allie 2.2 returns WDL = [moverWin, draw, moverLoss] from the bot's (mover's) perspective,
 * so `wdl[2]` is the human player's Elo-calibrated win probability.
 */
export function isHopelessAllieWdl(wdl?: readonly [number, number, number]): boolean {
  if (!wdl || wdl.length < 3) return false;
  const [oppWin, draw, playerWin] = wdl;
  if (!Number.isFinite(oppWin) || !Number.isFinite(draw) || !Number.isFinite(playerWin)) {
    return false;
  }
  return playerWin <= ALLIE_HOPELESS_WIN_PROB;
}

/**
 * Stockfish returns `oppScore` from the opponent's (side-to-move) perspective.
 * The player is hopeless if the opponent has forced mate or the player is down >= 750 cp.
 */
export function isHopelessStockfishOppScore(oppScore?: UciScore): boolean {
  if (!oppScore) return false;
  if (oppScore.type === 'mate') {
    return oppScore.value > 0;
  }
  const playerCp = -uciScoreToCp(oppScore);
  return playerCp <= STOCKFISH_HOPELESS_PLAYER_CP;
}

/**
 * Smart Resign Gate:
 * Unlocks resignation ONLY when the player mathematically cannot win (no mating material)
 * OR the opponent's engine has assessed the position as hopeless for 2+ consecutive turns.
 */
export function canResignPosition(
  chess: Chess,
  playerColor: Color,
  hopelessStreak = 0,
): boolean {
  if (!hasSufficientMaterialForSide(chess, playerColor)) {
    return true;
  }
  return hopelessStreak >= HOPELESS_STREAK_REQUIRED;
}
