import { Chess } from 'chess.js';
import { type UciScore, uciScoreToCp } from '../core/evalMath.ts';
import type { EngineCoordinator } from '../engine/coordinator.ts';
import type { PvLine } from '../engine/types.ts';
import type { TimeControlId } from './types.ts';

export const STOCKFISH_NATIVE_ELO_FLOOR = 1320;

export interface LowEloCalibration {
  depth: number;
  movetimeMs: number;
  multiPv: number;
  temperatureCp: number;
  blunderFloorProb: number;
}

/**
 * Calibrated low-Elo parameters for Stockfish below its native UCI_Elo 1320 floor.
 * Smoothly narrows temperature from 600 Elo (~260 cp) down to 1319 Elo (~35 cp).
 */
export function getLowEloCalibration(elo: number): LowEloCalibration {
  const clamped = Math.max(200, Math.min(STOCKFISH_NATIVE_ELO_FLOOR - 1, elo));
  const t = Math.max(0, Math.min(1, (clamped - 400) / (STOCKFISH_NATIVE_ELO_FLOOR - 400)));
  const depth = clamped < 700 ? 2 : clamped < 950 ? 3 : clamped < 1150 ? 4 : 5;
  const temperatureCp = Math.round(320 * (1 - t) + 35 * t);
  const blunderFloorProb = clamped < 850 ? Number(((850 - clamped) / 2500).toFixed(3)) : 0;
  return {
    depth,
    movetimeMs: 180,
    multiPv: 5,
    temperatureCp,
    blunderFloorProb,
  };
}

/**
 * Boltzmann/softmax move selection over MultiPV lines using side-to-move centipawn scores.
 */
export function sampleMoveFromMultiPv(
  lines: PvLine[],
  temperatureCp: number,
  blunderFloorProb = 0,
  rng: () => number = Math.random,
): string | null {
  const valid = lines.filter((l) => l.pv.length > 0);
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0].pv[0];

  const scores = valid.map((l) => Math.max(-1200, Math.min(1200, uciScoreToCp(l.score))));
  const bestScore = Math.max(...scores);

  // Small chance at very low Elo (< 850) to pick uniformly from candidate moves
  if (blunderFloorProb > 0 && rng() < blunderFloorProb) {
    const idx = Math.min(valid.length - 1, Math.floor(rng() * valid.length));
    return valid[idx].pv[0];
  }

  const temp = Math.max(15, temperatureCp);
  const weights = scores.map((s) => Math.exp((s - bestScore) / temp));
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(sum) || sum <= 0) {
    return valid[0].pv[0];
  }

  let draw = rng() * sum;
  for (let i = 0; i < valid.length; i++) {
    draw -= weights[i];
    if (draw <= 0) return valid[i].pv[0];
  }
  return valid[valid.length - 1].pv[0];
}

export function simulateStockfishThinkMs(
  timeControl: TimeControlId,
  ply: number,
  remainingClockMs: number | null,
  rng: () => number = Math.random,
): number {
  if (timeControl === 'untimed' || remainingClockMs === null) {
    return Math.round(420 + rng() * 240);
  }
  if (ply < 4) {
    return Math.round(500 + rng() * 700);
  }
  const baseMs = timeControl === '5+0' ? 900 + rng() * 2200 : 1200 + rng() * 3200;
  const capMs = Math.max(300, Math.min(6000, remainingClockMs * 0.08));
  return Math.round(Math.min(baseMs, capMs));
}

export async function pickStockfishOpponentMove(params: {
  coordinator: EngineCoordinator;
  fen: string;
  movesUci: string[];
  opponentElo: number;
  timeControl: TimeControlId;
  remainingClockMs: number | null;
  signal?: AbortSignal;
}): Promise<{ moveUci: string; targetThinkMs: number; oppScore?: UciScore }> {
  const { coordinator, fen, movesUci, opponentElo, timeControl, remainingClockMs, signal } = params;

  const chess = new Chess(fen);
  const legalMoves = chess.moves({ verbose: true });
  if (legalMoves.length === 0) {
    throw new Error('No legal moves available');
  }
  if (legalMoves.length === 1) {
    const only = legalMoves[0];
    return {
      moveUci: `${only.from}${only.to}${only.promotion ?? ''}`,
      targetThinkMs: 420,
    };
  }

  const targetThinkMs = simulateStockfishThinkMs(timeControl, movesUci.length, remainingClockMs);

  if (opponentElo >= STOCKFISH_NATIVE_ELO_FLOOR) {
    const clampedElo = Math.max(STOCKFISH_NATIVE_ELO_FLOOR, Math.min(2850, Math.round(opponentElo)));
    const res = await coordinator.analyze(
      {
        fen,
        positionMovesUci: movesUci,
        depth: 0,
        movetimeMs: 320,
        multiPv: 1,
        strength: { limitStrength: true, uciElo: clampedElo },
        signal,
      },
      'high',
    );
    const mv = res.bestMove ?? res.lines[0]?.pv[0];
    if (!mv) throw new Error('Stockfish returned no move');
    return { moveUci: mv, targetThinkMs, oppScore: res.lines[0]?.score };
  }

  const cal = getLowEloCalibration(opponentElo);
  const res = await coordinator.analyze(
    {
      fen,
      positionMovesUci: movesUci,
      depth: cal.depth,
      movetimeMs: cal.movetimeMs,
      multiPv: Math.min(cal.multiPv, legalMoves.length),
      strength: { limitStrength: false, skillLevel: 0 },
      signal,
    },
    'high',
  );

  const sampled =
    sampleMoveFromMultiPv(res.lines, cal.temperatureCp, cal.blunderFloorProb) ??
    res.bestMove ??
    `${legalMoves[0].from}${legalMoves[0].to}${legalMoves[0].promotion ?? ''}`;
  return { moveUci: sampled, targetThinkMs, oppScore: res.lines[0]?.score };
}
