import { Chess, type Square as ChessSquare } from 'chess.js';
import {
  MIN_PUZZLE_BEFORE_CP,
  MISTAKE_DROP,
  clamp,
  isGarbageTime,
  normalizeMoverEval,
  passesBlunderGate,
  uciScoreToCp,
} from '../core/evalMath.ts';
import {
  pickPreferredHumanMove,
  selectSoundCandidates,
} from '../core/humanMoveRanker.ts';
import { getTerminalState, sanitizePgn } from '../core/sanitizer.ts';
import {
  type Color,
  type PgnImportBlunderRecord,
  type UciMove,
  parseUciMove,
  validatePuzzleRecord,
} from '../core/types.ts';
import { scoreAllieCandidates } from '../game/allieOpponent.ts';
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
const MAX_FORCING_PLIES = 9; // Up to 5 player moves + 4 opponent replies
const STANDARD_START_FEN_CORE = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -';

export function stableBlunderId(fen: string, blunderUci: string): string {
  const src = `${fen}|${blunderUci}`;
  let h = 2166136261;
  for (let i = 0; i < src.length; i++) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `pgn_${(h >>> 0).toString(36)}`;
}

export interface FlaggedPositionAnalysis {
  ply: number;
  fenBefore: string;
  playedUci: UciMove;
  playedSan: string;
  bestMoveUci: UciMove;
  bestMoveSan: string;
  playedWasBest: boolean;
  evalBeforeCp: number;
  evalAfterCp: number;
  winPctDrop: number;
  /** Non-null when the position is healthy (>= -75 cp) and yields a valid Flagged FSRS puzzle. */
  record: PgnImportBlunderRecord | null;
}

function uciToSan(fen: string, uci: UciMove): string {
  try {
    const c = new Chess(fen);
    const parsed = parseUciMove(uci);
    if (!parsed) return uci;
    const m = c.move(parsed);
    return m.san;
  } catch {
    return uci;
  }
}

/**
 * Deeply analyze a single player-flagged ply from a game using Stockfish (MultiPV 5)
 * + Allie 2.2 human-move ranking (when installed).
 *
 * Unlike `passesBlunderGate`, flagged positions do NOT require a 15% Win% blunder drop:
 * any healthy position (>= -75 cp, terminal FEN >= -75 cp) where Stockfish + Allie 2.2
 * finds a clear sound move you didn't play produces a `Flagged` FSRS puzzle record.
 */
export async function analyzeFlaggedPosition(params: {
  movesUci: string[];
  ply: number;
  playerColor: Color;
  engine: EnginePort;
  playerElo?: number;
  signal?: AbortSignal;
}): Promise<FlaggedPositionAnalysis | null> {
  const { movesUci, ply, playerColor, engine, playerElo, signal } = params;
  if (signal?.aborted) throw new Error('Analysis cancelled');
  if (ply < 0 || ply >= movesUci.length) return null;

  const chess = new Chess();
  let prevFen: string | undefined;
  let prevOpponentMoveUci: UciMove | undefined;
  for (let i = 0; i < ply; i++) {
    if (i === ply - 1) {
      prevFen = chess.fen();
      prevOpponentMoveUci = movesUci[i];
    }
    const p = parseUciMove(movesUci[i]);
    if (!p) return null;
    try {
      chess.move(p);
    } catch {
      return null;
    }
  }

  if (chess.turn() !== playerColor) return null;
  if (getTerminalState(chess) !== 'ongoing') return null;

  const fenBefore = chess.fen();
  const playedUci = movesUci[ply];
  const playedParsed = parseUciMove(playedUci);
  if (!playedParsed) return null;

  const chessAfter = new Chess(fenBefore);
  let playedSan: string;
  try {
    const playedMove = chessAfter.move(playedParsed);
    playedSan = playedMove.san;
  } catch {
    return null;
  }

  await engine.init();
  if (signal?.aborted) throw new Error('Analysis cancelled');

  const isNative = engine.runtimeName === 'native';
  const pass2Depth = isNative ? 18 : 16;
  const pass2TimeMs = isNative ? 4500 : 4000;
  const pass2AfterDepth = isNative ? 16 : 14;
  const targetHumanElo = clamp((playerElo ?? 1100) + 300, 1400, 2200);

  const deepBefore = await engine.analyze({
    fen: fenBefore,
    depth: pass2Depth,
    movetimeMs: pass2TimeMs,
    multiPv: 5,
    signal,
  });
  if (signal?.aborted) throw new Error('Analysis cancelled');
  const pv1 = deepBefore.lines[0];
  const pv2 = deepBefore.lines[1];
  if (!pv1 || pv1.pv.length === 0) return null;

  const afterTerminal = getTerminalState(chessAfter);
  const rawAfterDeep =
    afterTerminal !== 'ongoing'
      ? { type: 'cp' as const, value: 0 }
      : (
          await engine.analyze({
            fen: chessAfter.fen(),
            depth: pass2AfterDepth,
            movetimeMs: 2500,
            multiPv: 1,
            signal,
          })
        ).lines[0]?.score;
  if (signal?.aborted) throw new Error('Analysis cancelled');
  if (!rawAfterDeep) return null;

  const norm = normalizeMoverEval(pv1.score, rawAfterDeep);
  const pv1Cp = uciScoreToCp(pv1.score);
  const pv2Cp = pv2 ? uciScoreToCp(pv2.score) : undefined;
  const forcedMate = pv1.score.type === 'mate' && pv1.score.value > 0;

  // All sound candidate moves (including played move for review reporting)
  const allSound = selectSoundCandidates({ lines: deepBefore.lines });
  let allieAll: Record<string, number> | null = null;
  if (allSound.length > 1) {
    allieAll = await scoreAllieCandidates({
      movesUci: movesUci.slice(0, ply),
      whiteElo: targetHumanElo,
      blackElo: targetHumanElo,
      candidates: allSound.map((s) => s.uci),
      botSide: playerColor,
    });
  }
  const overallPreferred =
    pickPreferredHumanMove({
      fen: fenBefore,
      candidates: allSound,
      allieLogProbs: allieAll,
    }) ?? {
      uci: pv1.pv[0],
      cp: pv1Cp,
      winPct: 50,
      pv: pv1.pv,
      isMate: forcedMate,
    };

  const bestMoveUci = overallPreferred.uci;
  const bestMoveSan = uciToSan(fenBefore, bestMoveUci);
  const playedWasBest = bestMoveUci === playedUci || pv1.pv[0] === playedUci;

  // Gate for creating a Flagged FSRS puzzle:
  // Healthy starting position (>= -75 cp or mate) + user did NOT already play the best move
  if (playedWasBest || (!forcedMate && norm.evalBeforeCp < MIN_PUZZLE_BEFORE_CP)) {
    return {
      ply,
      fenBefore,
      playedUci,
      playedSan,
      bestMoveUci,
      bestMoveSan,
      playedWasBest,
      evalBeforeCp: norm.evalBeforeCp,
      evalAfterCp: norm.evalAfterCp,
      winPctDrop: norm.winPctDrop,
      record: null,
    };
  }

  // Exclude playedUci from puzzle candidates so the puzzle tests finding the stronger alternative
  const puzzleCandidates = selectSoundCandidates({
    lines: deepBefore.lines,
    excludedUci: playedUci,
  });
  if (puzzleCandidates.length === 0) {
    return {
      ply,
      fenBefore,
      playedUci,
      playedSan,
      bestMoveUci,
      bestMoveSan,
      playedWasBest: false,
      evalBeforeCp: norm.evalBeforeCp,
      evalAfterCp: norm.evalAfterCp,
      winPctDrop: norm.winPctDrop,
      record: null,
    };
  }

  const preferred = pickPreferredHumanMove({
    fen: fenBefore,
    candidates: puzzleCandidates,
    allieLogProbs: allieAll,
  });
  if (!preferred || preferred.uci === playedUci) {
    return {
      ply,
      fenBefore,
      playedUci,
      playedSan,
      bestMoveUci,
      bestMoveSan,
      playedWasBest: false,
      evalBeforeCp: norm.evalBeforeCp,
      evalAfterCp: norm.evalAfterCp,
      winPctDrop: norm.winPctDrop,
      record: null,
    };
  }

  const acceptedFirstMovesUci = puzzleCandidates.map((s) => s.uci);
  const lineBuilt = await buildVerifiedForcingLine({
    fenBefore,
    firstMoveUci: preferred.uci,
    seedPv: preferred.pv,
    firstStepAccepted: acceptedFirstMovesUci,
    engine,
    signal,
  });
  if (signal?.aborted) throw new Error('Analysis cancelled');

  let record: PgnImportBlunderRecord | null = null;
  if (lineBuilt.solutionMoves.length > 0) {
    let terminalHealthy = lineBuilt.terminalIsCheckmate;
    if (!terminalHealthy) {
      const termChess = new Chess(lineBuilt.terminalFen);
      const termState = getTerminalState(termChess);
      const terminalPlayerCp =
        termState !== 'ongoing'
          ? 0
          : await (async () => {
              const termRes = await engine.analyze({
                fen: lineBuilt.terminalFen,
                depth: pass2AfterDepth,
                movetimeMs: 1500,
                multiPv: 1,
                signal,
              });
              const termScore = termRes.lines[0]?.score;
              return termScore ? -uciScoreToCp(termScore) : null;
            })();
      if (signal?.aborted) throw new Error('Analysis cancelled');
      terminalHealthy = terminalPlayerCp !== null && terminalPlayerCp >= MIN_PUZZLE_BEFORE_CP;
    }

    if (terminalHealthy) {
      const candidateRecord: PgnImportBlunderRecord = {
        source: 'pgn_import',
        id: stableBlunderId(fenBefore, playedUci),
        playerColor,
        themes: forcedMate ? ['mate', 'flagged', 'pgn_import'] : ['flagged', 'pgn_import'],
        fen: fenBefore,
        blunderMoveUci: playedUci,
        prevFen,
        prevOpponentMoveUci,
        solutionMoves: lineBuilt.solutionMoves as [UciMove, ...UciMove[]],
        acceptedFirstMovesUci,
        acceptedMovesByStep: lineBuilt.acceptedMovesByStep,
        evalBeforeCp: norm.evalBeforeCp,
        evalAfterCp: norm.evalAfterCp,
        winPctDrop: norm.winPctDrop,
        pv2GapCp: pv2Cp !== undefined ? pv1Cp - pv2Cp : undefined,
        missedMate: norm.missedMate,
        createdAt: Date.now(),
      };
      if (validatePuzzleRecord(candidateRecord).ok) {
        record = candidateRecord;
      }
    }
  }

  return {
    ply,
    fenBefore,
    playedUci,
    playedSan,
    bestMoveUci: preferred.uci,
    bestMoveSan: uciToSan(fenBefore, preferred.uci),
    playedWasBest: false,
    evalBeforeCp: norm.evalBeforeCp,
    evalAfterCp: norm.evalAfterCp,
    winPctDrop: norm.winPctDrop,
    record,
  };
}

function isStandardStartFen(fen: string): boolean {
  return fen.trim().split(/\s+/).slice(0, 4).join(' ') === STANDARD_START_FEN_CORE;
}

function hasPendingCaptureOrCheck(chess: Chess, lastOpponentMoveTo?: string): boolean {
  if (chess.isCheck()) return true;
  const mover = chess.turn();
  const opp = mover === 'w' ? 'b' : 'w';
  if (lastOpponentMoveTo && chess.isAttacked(lastOpponentMoveTo as ChessSquare, mover)) {
    const piece = chess.get(lastOpponentMoveTo as ChessSquare);
    if (piece && piece.color === opp && piece.type !== 'p') {
      return true;
    }
  }
  return false;
}

/**
 * Walk a verified forcing line starting from the chosen human-preferred first move.
 * Extends up to MAX_FORCING_PLIES (9) only while the position remains tactically forcing,
 * recording all sound human moves at each player step in `acceptedMovesByStep`.
 */
async function buildVerifiedForcingLine(params: {
  fenBefore: string;
  firstMoveUci: UciMove;
  seedPv: UciMove[];
  firstStepAccepted: UciMove[];
  engine: EnginePort;
  signal?: AbortSignal;
}): Promise<{
  solutionMoves: UciMove[];
  acceptedMovesByStep: UciMove[][];
  terminalFen: string;
  terminalIsCheckmate: boolean;
}> {
  const { fenBefore, firstMoveUci, seedPv, firstStepAccepted, engine, signal } = params;
  const chess = new Chess(fenBefore);
  const firstParsed = parseUciMove(firstMoveUci);
  if (!firstParsed) {
    return {
      solutionMoves: [],
      acceptedMovesByStep: [],
      terminalFen: fenBefore,
      terminalIsCheckmate: false,
    };
  }

  chess.move(firstParsed);
  const solutionMoves: UciMove[] = [firstMoveUci];
  const acceptedMovesByStep: UciMove[][] = [firstStepAccepted];

  if (chess.isCheckmate() || getTerminalState(chess) !== 'ongoing') {
    return {
      solutionMoves,
      acceptedMovesByStep,
      terminalFen: chess.fen(),
      terminalIsCheckmate: chess.isCheckmate(),
    };
  }

  const isNative = engine.runtimeName === 'native';
  const stepDepth = isNative ? 15 : 13;
  const stepTimeMs = isNative ? 1400 : 1200;

  let pvCursor = seedPv[0] === firstMoveUci ? seedPv : [firstMoveUci];
  let pvIndex = 1;

  while (solutionMoves.length + 2 <= MAX_FORCING_PLIES) {
    if (signal?.aborted) break;

    // 1. Determine opponent's best reply (prefer seedPv if legal, else ask Stockfish)
    let replyUci: UciMove | null = pvCursor[pvIndex] ?? null;
    let replyMove = null;
    if (replyUci) {
      const rp = parseUciMove(replyUci);
      if (rp) {
        try {
          const probe = new Chess(chess.fen());
          replyMove = probe.move(rp);
        } catch {
          replyUci = null;
        }
      } else {
        replyUci = null;
      }
    }

    if (!replyUci) {
      const oppRes = await engine.analyze({
        fen: chess.fen(),
        depth: stepDepth - 1,
        movetimeMs: 900,
        multiPv: 1,
        signal,
      });
      replyUci = oppRes.lines[0]?.pv[0] ?? oppRes.bestMove;
      if (oppRes.lines[0]?.pv) {
        pvCursor = oppRes.lines[0].pv;
        pvIndex = 0;
      }
    }

    if (!replyUci) break;
    const replyParsed = parseUciMove(replyUci);
    if (!replyParsed) break;

    const afterReplyChess = new Chess(chess.fen());
    try {
      replyMove = afterReplyChess.move(replyParsed);
    } catch {
      break;
    }

    if (getTerminalState(afterReplyChess) !== 'ongoing') {
      // Opponent's reply ended the game (stalemate/draw/etc.) — stop before it
      break;
    }

    // 2. Analyze the position after opponent's reply to see if the tactic is still forcing
    const nextRes = await engine.analyze({
      fen: afterReplyChess.fen(),
      depth: stepDepth,
      movetimeMs: stepTimeMs,
      multiPv: 3,
      signal,
    });
    const nextPv1 = nextRes.lines[0];
    const nextPv2 = nextRes.lines[1];
    if (!nextPv1 || nextPv1.pv.length === 0) break;

    const nextPv1Cp = uciScoreToCp(nextPv1.score);
    const nextPv2Cp = nextPv2 ? uciScoreToCp(nextPv2.score) : undefined;
    const nextForcedMate = nextPv1.score.type === 'mate' && nextPv1.score.value > 0;

    // Only extend the puzzle if the next ply is genuinely forcing/tactical:
    // - player is in check or facing an immediate recapture/hanging piece, OR
    // - forced mate continuation, OR
    // - clear unique tactical follow-up (pv1 - pv2 >= 120 cp)
    const forcing =
      nextForcedMate ||
      hasPendingCaptureOrCheck(afterReplyChess, replyMove?.to) ||
      (nextPv2Cp !== undefined && nextPv1Cp - nextPv2Cp >= 120);

    if (!forcing) {
      break;
    }

    const nextCandidates = selectSoundCandidates({ lines: nextRes.lines });
    const nextPreferred = pickPreferredHumanMove({
      fen: afterReplyChess.fen(),
      candidates: nextCandidates,
    });
    if (!nextPreferred) break;

    const nextPlayerParsed = parseUciMove(nextPreferred.uci);
    if (!nextPlayerParsed) break;

    try {
      chess.move(replyParsed);
      chess.move(nextPlayerParsed);
    } catch {
      break;
    }

    solutionMoves.push(replyUci, nextPreferred.uci);
    acceptedMovesByStep.push(nextCandidates.map((c) => c.uci));

    pvCursor = nextPreferred.pv;
    pvIndex = 1;

    if (chess.isCheckmate() || getTerminalState(chess) !== 'ongoing') {
      break;
    }
  }

  return {
    solutionMoves,
    acceptedMovesByStep,
    terminalFen: chess.fen(),
    terminalIsCheckmate: chess.isCheckmate(),
  };
}

export async function analyzePgnForBlunders(params: {
  rawPgn: string;
  playerColor: Color;
  engine: EnginePort;
  playerElo?: number;
  flaggedPlies?: number[];
  onProgress?: (progress: AnalyzeProgress) => void;
  signal?: AbortSignal;
}): Promise<PgnAnalysisOutput> {
  const { rawPgn, playerColor, engine, playerElo, flaggedPlies, onProgress, signal } = params;

  const sanitized = sanitizePgn(rawPgn);
  if (!sanitized.ok) {
    throw new Error(sanitized.error);
  }

  const { fens, movesUci, movesSan } = sanitized.data;
  const standardStart = fens.length > 0 && isStandardStartFen(fens[0]);
  await engine.init();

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

  // Pass 1: Full-game scan (depth 12 / 350ms, skipping already-lost positions < -100 cp)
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

    const chessBefore = new Chess(fenBefore);
    const chessAfter = new Chess(fenAfter);
    if (getTerminalState(chessBefore) !== 'ongoing') continue;
    const afterTerminal = getTerminalState(chessAfter);
    if (afterTerminal === 'checkmate') continue;

    const resBefore = await engine.analyze({
      fen: fenBefore,
      depth: 12,
      movetimeMs: 350,
      multiPv: 1,
      signal,
    });
    const lineBefore = resBefore.lines[0];
    if (!lineBefore) continue;

    const beforeCpQuick = uciScoreToCp(lineBefore.score);
    const beforeMateQuick = lineBefore.score.type === 'mate' && lineBefore.score.value > 0;
    if (!beforeMateQuick && beforeCpQuick < -100) continue;
    if (lineBefore.pv[0] === playedUci) continue;

    const rawAfterScore =
      afterTerminal !== 'ongoing'
        ? { type: 'cp' as const, value: 0 }
        : (
            await engine.analyze({
              fen: fenAfter,
              depth: 12,
              movetimeMs: 350,
              multiPv: 1,
              signal,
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

  candidates.sort((a, b) => {
    if (a.missedMate !== b.missedMate) return a.missedMate ? -1 : 1;
    return b.winPctDrop - a.winPctDrop;
  });
  const topCandidates = candidates.slice(0, MAX_EXTRACTED_BLUNDERS);

  const isNative = engine.runtimeName === 'native';
  const pass2Depth = isNative ? 18 : 16;
  const pass2TimeMs = isNative ? 4500 : 4000;
  const pass2AfterDepth = isNative ? 16 : 14;
  const targetHumanElo = clamp((playerElo ?? 1100) + 300, 1400, 2200);

  const blunders: PgnImportBlunderRecord[] = [];
  const extractedIds = new Set<string>();
  const flaggedPlySet = new Set(flaggedPlies ?? []);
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
      depth: pass2Depth,
      movetimeMs: pass2TimeMs,
      multiPv: 5,
      signal,
    });
    const pv1 = deepBefore.lines[0];
    const pv2 = deepBefore.lines[1];
    if (!pv1 || pv1.pv.length === 0) continue;

    const chessAfter = new Chess(c.fenAfter);
    const afterTerminal = getTerminalState(chessAfter);
    const rawAfterDeep =
      afterTerminal !== 'ongoing'
        ? { type: 'cp' as const, value: 0 }
        : (
            await engine.analyze({
              fen: c.fenAfter,
              depth: pass2AfterDepth,
              movetimeMs: 2500,
              multiPv: 1,
              signal,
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

    const soundCandidates = selectSoundCandidates({
      lines: deepBefore.lines,
      excludedUci: c.playedUci,
      evalAfterCp: norm.evalAfterCp,
    });
    if (soundCandidates.length === 0) continue;

    // Query Allie 2.2 human move log-probabilities if installed (silently returns null otherwise)
    let allieLogProbs: Record<string, number> | null = null;
    if (standardStart && soundCandidates.length > 1) {
      allieLogProbs = await scoreAllieCandidates({
        movesUci: movesUci.slice(0, c.ply),
        whiteElo: targetHumanElo,
        blackElo: targetHumanElo,
        candidates: soundCandidates.map((s) => s.uci),
        botSide: playerColor,
      });
    }

    const preferred = pickPreferredHumanMove({
      fen: c.fenBefore,
      candidates: soundCandidates,
      allieLogProbs,
    });
    if (!preferred || preferred.uci === c.playedUci) continue;

    const acceptedFirstMovesUci = soundCandidates.map((s) => s.uci);
    const lineBuilt = await buildVerifiedForcingLine({
      fenBefore: c.fenBefore,
      firstMoveUci: preferred.uci,
      seedPv: preferred.pv,
      firstStepAccepted: acceptedFirstMovesUci,
      engine,
      signal,
    });

    if (lineBuilt.solutionMoves.length === 0) continue;

    // Final horizon verification gate: guarantee the terminal board is healthy (>= -75 cp)
    if (!lineBuilt.terminalIsCheckmate) {
      const termChess = new Chess(lineBuilt.terminalFen);
      const termState = getTerminalState(termChess);
      const terminalPlayerCp =
        termState !== 'ongoing'
          ? 0
          : await (async () => {
              const termRes = await engine.analyze({
                fen: lineBuilt.terminalFen,
                depth: pass2AfterDepth,
                movetimeMs: 1500,
                multiPv: 1,
                signal,
              });
              const termScore = termRes.lines[0]?.score;
              return termScore ? -uciScoreToCp(termScore) : null;
            })();

      if (terminalPlayerCp === null || terminalPlayerCp < MIN_PUZZLE_BEFORE_CP) {
        continue;
      }
    }

    const record: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: stableBlunderId(c.fenBefore, c.playedUci),
      playerColor,
      themes: [
        forcedMate ? 'mate' : 'blunder',
        ...(flaggedPlySet.has(c.ply) ? ['flagged'] : []),
        'pgn_import',
      ],
      fen: c.fenBefore,
      blunderMoveUci: c.playedUci,
      prevFen: c.prevFen,
      prevOpponentMoveUci: c.prevOpponentMoveUci,
      solutionMoves: lineBuilt.solutionMoves as [UciMove, ...UciMove[]],
      acceptedFirstMovesUci,
      acceptedMovesByStep: lineBuilt.acceptedMovesByStep,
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
      extractedIds.add(record.id);
    }
  }

  // Also analyze any player-flagged plies that were not already captured as blunders
  if (flaggedPlySet.size > 0 && standardStart) {
    const sortedFlagged = [...flaggedPlySet].sort((a, b) => a - b);
    for (const ply of sortedFlagged) {
      if (signal?.aborted) throw new Error('Analysis cancelled');
      if (ply < 0 || ply >= movesUci.length) continue;
      if (fens[ply]?.split(' ')[1] !== playerColor) continue;
      const expectedId = stableBlunderId(fens[ply], movesUci[ply]);
      if (extractedIds.has(expectedId)) continue;

      const flagged = await analyzeFlaggedPosition({
        movesUci,
        ply,
        playerColor,
        engine,
        playerElo,
        signal,
      });
      if (flagged?.record && !extractedIds.has(flagged.record.id)) {
        blunders.push(flagged.record);
        extractedIds.add(flagged.record.id);
      }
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

/**
 * Re-verify a single legacy personal blunder puzzle from its stored FEN using the
 * deeper Stockfish pass, forcing-line builder, terminal soundness gate (>= -75 cp),
 * and heuristic human-move ranking.
 *
 * Returns:
 * - Upgraded `PgnImportBlunderRecord` (with `acceptedMovesByStep` populated) if valid.
 * - `null` if the position legitimately fails the blunder or soundness gates (safe to delete).
 * Throws if cancelled (`signal.aborted`) or if the engine fails transiently (do NOT delete).
 */
export async function reverifyImportedBlunder(params: {
  record: PgnImportBlunderRecord;
  engine: EnginePort;
  signal?: AbortSignal;
}): Promise<PgnImportBlunderRecord | null> {
  const { record, engine, signal } = params;
  if (signal?.aborted) throw new Error('Re-verification cancelled');

  let chessBefore: Chess;
  let chessAfter: Chess;
  try {
    chessBefore = new Chess(record.fen);
    chessAfter = new Chess(record.fen);
    const blunderParsed = parseUciMove(record.blunderMoveUci);
    if (!blunderParsed) return null;
    chessAfter.move(blunderParsed);
  } catch {
    return null;
  }

  if (getTerminalState(chessBefore) !== 'ongoing') return null;
  const afterTerminal = getTerminalState(chessAfter);
  if (afterTerminal === 'checkmate') return null;

  await engine.init();
  if (signal?.aborted) throw new Error('Re-verification cancelled');

  const isNative = engine.runtimeName === 'native';
  const pass2Depth = isNative ? 18 : 16;
  const pass2TimeMs = isNative ? 4500 : 4000;
  const pass2AfterDepth = isNative ? 16 : 14;

  const deepBefore = await engine.analyze({
    fen: record.fen,
    depth: pass2Depth,
    movetimeMs: pass2TimeMs,
    multiPv: 5,
    signal,
  });
  if (signal?.aborted) throw new Error('Re-verification cancelled');

  const pv1 = deepBefore.lines[0];
  const pv2 = deepBefore.lines[1];
  if (!pv1 || pv1.pv.length === 0) return null;

  const rawAfterDeep =
    afterTerminal !== 'ongoing'
      ? { type: 'cp' as const, value: 0 }
      : (
          await engine.analyze({
            fen: chessAfter.fen(),
            depth: pass2AfterDepth,
            movetimeMs: 2500,
            multiPv: 1,
            signal,
          })
        ).lines[0]?.score;
  if (signal?.aborted) throw new Error('Re-verification cancelled');
  if (!rawAfterDeep) return null;

  const norm = normalizeMoverEval(pv1.score, rawAfterDeep);
  const pv1Cp = uciScoreToCp(pv1.score);
  const pv2Cp = pv2 ? uciScoreToCp(pv2.score) : undefined;
  const forcedMate = pv1.score.type === 'mate' && pv1.score.value > 0;

  if (pv1.pv[0] === record.blunderMoveUci) return null;
  if (
    !passesBlunderGate({
      evalBeforeCp: norm.evalBeforeCp,
      evalAfterCp: norm.evalAfterCp,
      pv1Cp,
      pv2Cp,
      forcedMate,
    })
  ) {
    return null;
  }

  const soundCandidates = selectSoundCandidates({
    lines: deepBefore.lines,
    excludedUci: record.blunderMoveUci,
    evalAfterCp: norm.evalAfterCp,
  });
  if (soundCandidates.length === 0) return null;

  const preferred = pickPreferredHumanMove({
    fen: record.fen,
    candidates: soundCandidates,
    allieLogProbs: null,
  });
  if (!preferred || preferred.uci === record.blunderMoveUci) return null;

  const acceptedFirstMovesUci = soundCandidates.map((s) => s.uci);
  const lineBuilt = await buildVerifiedForcingLine({
    fenBefore: record.fen,
    firstMoveUci: preferred.uci,
    seedPv: preferred.pv,
    firstStepAccepted: acceptedFirstMovesUci,
    engine,
    signal,
  });
  if (signal?.aborted) throw new Error('Re-verification cancelled');
  if (lineBuilt.solutionMoves.length === 0) return null;

  if (!lineBuilt.terminalIsCheckmate) {
    const termChess = new Chess(lineBuilt.terminalFen);
    const termState = getTerminalState(termChess);
    const terminalPlayerCp =
      termState !== 'ongoing'
        ? 0
        : await (async () => {
            const termRes = await engine.analyze({
              fen: lineBuilt.terminalFen,
              depth: pass2AfterDepth,
              movetimeMs: 1500,
              multiPv: 1,
              signal,
            });
            const termScore = termRes.lines[0]?.score;
            return termScore ? -uciScoreToCp(termScore) : null;
          })();
    if (signal?.aborted) throw new Error('Re-verification cancelled');
    if (terminalPlayerCp === null || terminalPlayerCp < MIN_PUZZLE_BEFORE_CP) {
      return null;
    }
  }

  const baseThemes = record.themes.filter((t) => t !== 'mate' && t !== 'blunder');
  const updatedThemes = [forcedMate ? 'mate' : 'blunder', ...baseThemes];
  if (!updatedThemes.includes('pgn_import')) {
    updatedThemes.push('pgn_import');
  }

  const upgraded: PgnImportBlunderRecord = {
    ...record,
    themes: updatedThemes,
    solutionMoves: lineBuilt.solutionMoves as [UciMove, ...UciMove[]],
    acceptedFirstMovesUci,
    acceptedMovesByStep: lineBuilt.acceptedMovesByStep,
    evalBeforeCp: norm.evalBeforeCp,
    evalAfterCp: norm.evalAfterCp,
    winPctDrop: norm.winPctDrop,
    pv2GapCp: pv2Cp !== undefined ? pv1Cp - pv2Cp : undefined,
    missedMate: norm.missedMate,
  };

  const valid = validatePuzzleRecord(upgraded);
  return valid.ok ? upgraded : null;
}
