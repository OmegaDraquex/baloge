import type { EngineCoordinator } from '../engine/coordinator.ts';
import { getAllieModelStatus, pickAllieOpponentMove } from './allieOpponent.ts';
import { isHopelessAllieWdl, isHopelessStockfishOppScore } from './resignGate.ts';
import { pickStockfishOpponentMove } from './stockfishOpponent.ts';
import { type ActiveGameRecord, getTimeControlSpec } from './types.ts';

export interface OpponentMoveResult {
  moveUci: string;
  targetThinkMs: number;
  usedFallbackStockfish?: boolean;
  /** True when the engine's own assessment shows virtually zero win chance for the player. */
  playerHopeless?: boolean;
}

export async function selectOpponentMove(params: {
  game: ActiveGameRecord;
  fen: string;
  coordinator: EngineCoordinator;
  signal?: AbortSignal;
}): Promise<OpponentMoveResult> {
  const { game, fen, coordinator, signal } = params;
  const botSide = game.playerColor === 'w' ? 'b' : 'w';
  const tc = getTimeControlSpec(game.timeControl);
  const botClockMs = botSide === 'w' ? game.whiteClockMs : game.blackClockMs;

  if (game.opponentEngine === 'allie') {
    const status = await getAllieModelStatus();
    if (status.available && status.hasModel) {
      const whiteElo = game.playerColor === 'w' ? game.playerEloAtStart : game.opponentElo;
      const blackElo = game.playerColor === 'b' ? game.playerEloAtStart : game.opponentElo;
      const res = await pickAllieOpponentMove({
        movesUci: game.movesUci,
        whiteElo,
        blackElo,
        baseSec: tc.baseSec,
        incSec: tc.baseSec !== null ? tc.incSec : null,
        moveClocksMs: game.moveClocksMs,
        botSide,
      });
      return {
        moveUci: res.moveUci,
        targetThinkMs: res.targetThinkMs,
        playerHopeless: isHopelessAllieWdl(res.wdl),
      };
    }
    // Safe fallback if Allie model was removed or on Web preview
    const sf = await pickStockfishOpponentMove({
      coordinator,
      fen,
      movesUci: game.movesUci,
      opponentElo: game.opponentElo,
      timeControl: game.timeControl,
      remainingClockMs: botClockMs,
      signal,
    });
    return {
      moveUci: sf.moveUci,
      targetThinkMs: sf.targetThinkMs,
      usedFallbackStockfish: true,
      playerHopeless: isHopelessStockfishOppScore(sf.oppScore),
    };
  }

  const sf = await pickStockfishOpponentMove({
    coordinator,
    fen,
    movesUci: game.movesUci,
    opponentElo: game.opponentElo,
    timeControl: game.timeControl,
    remainingClockMs: botClockMs,
    signal,
  });
  return {
    moveUci: sf.moveUci,
    targetThinkMs: sf.targetThinkMs,
    playerHopeless: isHopelessStockfishOppScore(sf.oppScore),
  };
}
