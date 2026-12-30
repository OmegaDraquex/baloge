import { Chess } from 'chess.js';
import {
  type Color,
  type PuzzleRecord,
  type UciMove,
  parseUciMove,
  validatePuzzleRecord,
} from './types.ts';

export interface ActivePuzzle {
  record: PuzzleRecord;
  id: string;
  source: PuzzleRecord['source'];
  playerColor: Color;
  initialFen: string; // Before setupMoveUci (if any)
  setupMoveUci: UciMove | null; // Auto-played opponent move (NEVER blunderMoveUci!)
  decisionFen: string; // Position when player makes their first move (turn === playerColor)
  expectedLine: UciMove[]; // Player plays even indices 0, 2, ...; opponent replies odd 1, 3, ...
  acceptedFirstMovesUci: UciMove[];
  acceptedMovesByStep?: UciMove[][];
}

export function createActivePuzzle(record: PuzzleRecord): ActivePuzzle {
  const validation = validatePuzzleRecord(record);
  if (!validation.ok) {
    throw new Error(`Invalid puzzle record (${record.id}): ${validation.error}`);
  }

  if (record.source === 'lichess') {
    const setupMoveUci = record.moves[0];
    const parsed = parseUciMove(setupMoveUci)!;
    const chess = new Chess(record.fenBeforeSetup);
    chess.move(parsed);
    return {
      record,
      id: record.id,
      source: 'lichess',
      playerColor: record.playerColor,
      initialFen: record.fenBeforeSetup,
      setupMoveUci,
      decisionFen: chess.fen(),
      expectedLine: record.moves.slice(1),
      acceptedFirstMovesUci: [record.moves[1]],
    };
  }

  // pgn_import: blunderMoveUci is NEVER auto-played as setup.
  const accepted = new Set<UciMove>([record.solutionMoves[0]]);
  if (record.acceptedFirstMovesUci) {
    for (const alt of record.acceptedFirstMovesUci) {
      if (alt !== record.blunderMoveUci) accepted.add(alt);
    }
  }
  return {
    record,
    id: record.id,
    source: 'pgn_import',
    playerColor: record.playerColor,
    initialFen: record.prevFen ?? record.fen,
    setupMoveUci: record.prevOpponentMoveUci ?? null,
    decisionFen: record.fen,
    expectedLine: [...record.solutionMoves],
    acceptedFirstMovesUci: [...accepted],
    acceptedMovesByStep: record.acceptedMovesByStep
      ? record.acceptedMovesByStep.map((stepMoves) => [...stepMoves])
      : undefined,
  };
}

export type MoveEvaluation =
  | { kind: 'illegal' }
  | {
      kind: 'wrong';
      playedUci: UciMove;
      playedSan: string;
      afterWrongFen: string;
      expectedUci: UciMove;
    }
  | {
      kind: 'continue';
      playedUci: UciMove;
      playedSan: string;
      afterPlayerFen: string;
      replyUci: UciMove;
      replySan: string;
      afterReplyFen: string;
      nextStepIndex: number;
    }
  | {
      kind: 'solved';
      playedUci: UciMove;
      playedSan: string;
      nextFen: string;
      byAlternateMate: boolean;
      byAcceptedAlt: boolean;
    };

export function evaluateUserMove(
  active: ActivePuzzle,
  currentFen: string,
  stepIndex: number,
  userUci: string,
): MoveEvaluation {
  const parsed = parseUciMove(userUci);
  if (!parsed) return { kind: 'illegal' };

  let chess: Chess;
  let played;
  try {
    chess = new Chess(currentFen);
    played = chess.move(parsed);
  } catch {
    return { kind: 'illegal' };
  }

  const expectedUci = active.expectedLine[stepIndex];
  const playedUci = `${played.from}${played.to}${played.promotion ?? ''}`;
  const afterPlayerFen = chess.fen();

  // Mandatory checkmate rule: ANY legal checkmate wins immediately.
  if (chess.isCheckmate()) {
    return {
      kind: 'solved',
      playedUci,
      playedSan: played.san,
      nextFen: afterPlayerFen,
      byAlternateMate: playedUci !== expectedUci,
      byAcceptedAlt: false,
    };
  }

  const isExactExpected = playedUci === expectedUci;
  const playerStepIdx = Math.floor(stepIndex / 2);
  const stepAccepted = active.acceptedMovesByStep?.[playerStepIdx];
  const isAcceptedAltFirst =
    stepIndex === 0 &&
    !isExactExpected &&
    active.acceptedFirstMovesUci.includes(playedUci);
  const isAcceptedAltLater =
    stepIndex > 0 &&
    !isExactExpected &&
    Boolean(stepAccepted?.includes(playedUci));

  if (isAcceptedAltFirst || isAcceptedAltLater) {
    return {
      kind: 'solved',
      playedUci,
      playedSan: played.san,
      nextFen: afterPlayerFen,
      byAlternateMate: false,
      byAcceptedAlt: true,
    };
  }

  if (!isExactExpected) {
    return {
      kind: 'wrong',
      playedUci,
      playedSan: played.san,
      afterWrongFen: afterPlayerFen,
      expectedUci,
    };
  }

  const replyIndex = stepIndex + 1;
  if (replyIndex >= active.expectedLine.length) {
    return {
      kind: 'solved',
      playedUci,
      playedSan: played.san,
      nextFen: afterPlayerFen,
      byAlternateMate: false,
      byAcceptedAlt: false,
    };
  }

  const replyUci = active.expectedLine[replyIndex];
  const replyParsed = parseUciMove(replyUci);
  if (!replyParsed) {
    return {
      kind: 'solved',
      playedUci,
      playedSan: played.san,
      nextFen: afterPlayerFen,
      byAlternateMate: false,
      byAcceptedAlt: false,
    };
  }

  try {
    const reply = chess.move(replyParsed);
    return {
      kind: 'continue',
      playedUci,
      playedSan: played.san,
      afterPlayerFen,
      replyUci,
      replySan: reply.san,
      afterReplyFen: chess.fen(),
      nextStepIndex: stepIndex + 2,
    };
  } catch {
    return {
      kind: 'solved',
      playedUci,
      playedSan: played.san,
      nextFen: afterPlayerFen,
      byAlternateMate: false,
      byAcceptedAlt: false,
    };
  }
}

export function getLegalPromotionNeeded(fen: string, from: string, to: string): boolean {
  try {
    const chess = new Chess(fen);
    const piece = chess.get(from as never);
    if (!piece || piece.type !== 'p') return false;
    const targetRank = to[1];
    if (piece.color === 'w' && targetRank !== '8') return false;
    if (piece.color === 'b' && targetRank !== '1') return false;
    const moves = chess.moves({ square: from as never, verbose: true });
    return moves.some((m) => m.to === to && Boolean(m.promotion));
  } catch {
    return false;
  }
}
