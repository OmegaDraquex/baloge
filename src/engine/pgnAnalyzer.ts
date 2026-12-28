import { Chess } from 'chess.js';
import {
  MISTAKE_DROP,
  isGarbageTime,
  normalizeMoverEval,
  passesBlunderGate,
  uciScoreToCp,
} from '../core/evalMath.ts';
import { getTerminalState, sanitizePgn } from '../core/sanitizer.ts';
import {
  type Color,
  type PgnImportBlunderRecord,
  type UciMove,
  parseUciMove,
  validatePuzzleRecord,
} from '../core/types.ts';
import type { EnginePort } from './types.ts';

export interface AnalyzeProgress {
  phase: 'pass1' | 'pass2' | 'done';
  current: number;
  total: number;
  message: string;
}

export interface PgnAnalysisOutput {
  blunders: PgnImportBlunderRecord[];
  playerMovesScanned: number;
  engineVersion: string;
}

const MAX_EXTRACTED_BLUNDERS = 4;

/**
 * Trim PV to odd length (player starts at index 0, player finishes at last even index).
 */
function trimToOddLegalPv(fen: string, pv: UciMove[], maxPlies = 5): UciMove[] {
  const result: UciMove[] = [];
  let chess: Chess;
  try {
    chess = new Chess(fen);
  } catch {
    return result;
  }
  for (let i = 0; i < pv.length && i < maxPlies; i++) {
    const parsed = parseUciMove(pv[i]);
    if (!parsed) break;
    try {
      chess.move(parsed);
      result.push(pv[i]);
    } catch {
      break;
    }
  }
  if (result.length > 1 && result.length % 2 === 0) {
    result.pop();
  }
  return result;
}

function stableBlunderId(fen: string, blunderUci: string): string {
  // Compact deterministic hash for deduplication on repeated imports
  const src = `${fen}|${blunderUci}`;
  let h = 2166136261;
  for (let i = 0; i < src.length; i++) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `pgn_${(h >>> 0).toString(36)}`;
}

export async function analyzePgnForBlunders(params: {
  rawPgn: string;
  playerColor: Color;
  engine: EnginePort;
  onProgress?: (progress: AnalyzeProgress) => void;
  signal?: AbortSignal;
}): Promise<PgnAnalysisOutput> {
  const { rawPgn, playerColor, engine, onProgress, signal } = params;

  const sanitized = sanitizePgn(rawPgn);
  if (!sanitized.ok) {
    throw new Error(sanitized.error);
  }

  const { fens, movesUci, movesSan } = sanitized.data;
  await engine.init();

  // Gather plies where playerColor made a move
  const userPlies: number[] = [];
  for (let i = 0; i < movesUci.length; i++) {
    const turn = fens[i].split(' ')[1];
    if (turn === playerColor) {
      userPlies.push(i);
    }
  }

  if (userPlies.length === 0) {
    throw new Error(`No moves found for ${playerColor === 'w' ? 'White' : 'Black'}`);
  }

  interface Candidate {
    ply: number;
    fenBefore: string;
    fenAfter: string;
    prevFen?: string;
    prevOpponentMoveUci?: UciMove;
    playedUci: UciMove;
    playedSan: string;
    evalBeforeCp: number;
    evalAfterCp: number;
    winPctDrop: number;
    missedMate: boolean;
  }

  // Pass 1: Fast full-game scan (MultiPV 1, depth 10, movetime 250ms)
  const candidates: Candidate[] = [];
  for (let idx = 0; idx < userPlies.length; idx++) {
    if (signal?.aborted) throw new Error('Analysis cancelled');

    const ply = userPlies[idx];
    const fenBefore = fens[ply];
    const fenAfter = fens[ply + 1];
    const playedUci = movesUci[ply];
    const playedSan = movesSan[ply];

    onProgress?.({
      phase: 'pass1',
      current: idx + 1,
      total: userPlies.length,
      message: `Scanning move ${idx + 1} of ${userPlies.length}…`,
    });

    // Check terminal state before calling Stockfish
    const chessBefore = new Chess(fenBefore);
    const chessAfter = new Chess(fenAfter);
    if (getTerminalState(chessBefore) !== 'ongoing') continue;
    const afterTerminal = getTerminalState(chessAfter);
    if (afterTerminal === 'checkmate') continue; // Player checkmated opponent!

    const resBefore = await engine.analyze({
      fen: fenBefore,
      depth: 10,
      movetimeMs: 250,
      multiPv: 1,
    });
    const lineBefore = resBefore.lines[0];
    if (!lineBefore) continue;

    // If user played engine's exact #1 move, skip evaluating fenAfter
    if (lineBefore.pv[0] === playedUci) continue;

    // Handle draw terminal states cleanly without calling Stockfish on fenAfter
    const rawAfterScore =
      afterTerminal !== 'ongoing'
        ? { type: 'cp' as const, value: 0 }
        : (
            await engine.analyze({
              fen: fenAfter,
              depth: 10,
              movetimeMs: 250,
              multiPv: 1,
            })
          ).lines[0]?.score;

    if (!rawAfterScore) continue;

    const norm = normalizeMoverEval(lineBefore.score, rawAfterScore);
    if (isGarbageTime(norm.evalBeforeCp, norm.evalAfterCp, norm.winPctDrop)) continue;

    if (norm.winPctDrop >= MISTAKE_DROP || norm.missedMate) {
      candidates.push({
        ply,
        fenBefore,
        fenAfter,
        prevFen: ply > 0 ? fens[ply - 1] : undefined,
        prevOpponentMoveUci: ply > 0 ? movesUci[ply - 1] : undefined,
        playedUci,
        playedSan,
        evalBeforeCp: norm.evalBeforeCp,
        evalAfterCp: norm.evalAfterCp,
        winPctDrop: norm.winPctDrop,
        missedMate: norm.missedMate,
      });
    }
  }

  // Sort worst first and deep-verify top 2–4 turning points in Pass 2
  candidates.sort((a, b) => {
    if (a.missedMate !== b.missedMate) return a.missedMate ? -1 : 1;
    return b.winPctDrop - a.winPctDrop;
  });
  const topCandidates = candidates.slice(0, MAX_EXTRACTED_BLUNDERS);

  const blunders: PgnImportBlunderRecord[] = [];
  for (let idx = 0; idx < topCandidates.length; idx++) {
    if (signal?.aborted) throw new Error('Analysis cancelled');

    const c = topCandidates[idx];
    onProgress?.({
      phase: 'pass2',
      current: idx + 1,
      total: topCandidates.length,
      message: `Verifying blunder ${idx + 1} of ${topCandidates.length}…`,
    });

    const deepBefore = await engine.analyze({
      fen: c.fenBefore,
      depth: 14,
      movetimeMs: 2500,
      multiPv: 3,
    });
    const pv1 = deepBefore.lines[0];
    const pv2 = deepBefore.lines[1]; // Guarded: may be undefined if only 1 legal move
    if (!pv1 || pv1.pv.length === 0) continue;

    const chessAfter = new Chess(c.fenAfter);
    const afterTerminal = getTerminalState(chessAfter);
    const rawAfterDeep =
      afterTerminal !== 'ongoing'
        ? { type: 'cp' as const, value: 0 }
        : (
            await engine.analyze({
              fen: c.fenAfter,
              depth: 14,
              movetimeMs: 2500,
              multiPv: 1,
            })
          ).lines[0]?.score;
    if (!rawAfterDeep) continue;

    const norm = normalizeMoverEval(pv1.score, rawAfterDeep);
    const pv1Cp = uciScoreToCp(pv1.score);
    const pv2Cp = pv2 ? uciScoreToCp(pv2.score) : undefined;
    const forcedMate = pv1.score.type === 'mate' && pv1.score.value > 0;

    if (pv1.pv[0] === c.playedUci) continue;
    if (
      !passesBlunderGate({
        evalBeforeCp: norm.evalBeforeCp,
        evalAfterCp: norm.evalAfterCp,
        pv1Cp,
        pv2Cp,
        forcedMate,
      })
    ) {
      continue;
    }

    const solutionMoves = trimToOddLegalPv(c.fenBefore, pv1.pv, 5);
    if (solutionMoves.length === 0) continue;
    if (solutionMoves[0] === c.playedUci) continue;

    const acceptedFirstMovesUci: UciMove[] = [solutionMoves[0]];
    for (const altLine of deepBefore.lines.slice(1)) {
      const altCp = uciScoreToCp(altLine.score);
      const altMate = altLine.score.type === 'mate' && altLine.score.value > 0;
      const altFirst = altLine.pv[0];
      if (altFirst && altFirst !== c.playedUci && (altCp >= 300 || altMate)) {
        acceptedFirstMovesUci.push(altFirst);
      }
    }

    const record: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: stableBlunderId(c.fenBefore, c.playedUci),
      playerColor,
      themes: forcedMate ? ['mate', 'pgn_import'] : ['blunder', 'pgn_import'],
      fen: c.fenBefore,
      blunderMoveUci: c.playedUci,
      prevFen: c.prevFen,
      prevOpponentMoveUci: c.prevOpponentMoveUci,
      solutionMoves: solutionMoves as [UciMove, ...UciMove[]],
      acceptedFirstMovesUci,
      evalBeforeCp: norm.evalBeforeCp,
      evalAfterCp: norm.evalAfterCp,
      winPctDrop: norm.winPctDrop,
      pv2GapCp: pv2Cp !== undefined ? pv1Cp - pv2Cp : undefined,
      missedMate: norm.missedMate,
      createdAt: Date.now(),
    };

    const valid = validatePuzzleRecord(record);
    if (valid.ok) {
      blunders.push(record);
    }
  }

  onProgress?.({
    phase: 'done',
    current: topCandidates.length,
    total: topCandidates.length,
    message:
      blunders.length > 0
        ? `Found ${blunders.length} key blunder${blunders.length === 1 ? '' : 's'}`
        : 'No major blunders found',
  });

  return {
    blunders,
    playerMovesScanned: userPlies.length,
    engineVersion: engine.engineVersion,
  };
}
