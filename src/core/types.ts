import { Chess } from 'chess.js';

export type UciMove = string; // /^[a-h][1-8][a-h][1-8][qrbn]?$/
export type Color = 'w' | 'b';
export type Square = string; // /^[a-h][1-8]$/

export const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
export const SQUARE_RE = /^[a-h][1-8]$/;

export interface BasePuzzleMeta {
  id: string;
  playerColor: Color; // Board orientation; always matches the turn when the player moves
  rating?: number;
  themes: string[];
  gameUrl?: string;
}

export interface LichessPuzzleRecord extends BasePuzzleMeta {
  source: 'lichess';
  fenBeforeSetup: string; // Full 6-field FEN BEFORE moves[0]
  moves: [UciMove, UciMove, ...UciMove[]]; // moves[0] = opponent blunder (auto-played); player plays odd indices
}

export interface PgnImportBlunderRecord extends BasePuzzleMeta {
  source: 'pgn_import';
  fen: string; // Exact decision point BEFORE the user blundered (activeColor === playerColor)
  blunderMoveUci: UciMove; // User's actual game blunder (NEVER auto-played as setup!)
  prevFen?: string; // Optional context for animating the opponent's preceding move
  prevOpponentMoveUci?: UciMove;
  solutionMoves: [UciMove, ...UciMove[]]; // Starts with bestMoveUci; player plays even indices 0, 2, ...
  acceptedFirstMovesUci?: UciMove[]; // Alternative sound first moves
  /** Optional per-player-step accepted moves: index 0 = step 0, index 1 = step 2, etc. */
  acceptedMovesByStep?: UciMove[][];
  // All evals sign-normalized to playerColor (mover) POV:
  evalBeforeCp: number;
  evalAfterCp: number;
  winPctDrop: number; // [0, 100] scale (Lichess blunder = >= 15.0)
  pv2GapCp?: number;
  missedMate?: boolean;
  createdAt?: number;
}

export type PuzzleRecord = LichessPuzzleRecord | PgnImportBlunderRecord;

/**
 * Legacy personal blunder puzzles created before the deeper forcing-line + human-move
 * upgrade lack `acceptedMovesByStep`. They are held back from the queue and silently
 * re-verified in the background.
 */
export function isLegacyImportedBlunder(record: PgnImportBlunderRecord): boolean {
  return !Array.isArray(record.acceptedMovesByStep) || record.acceptedMovesByStep.length === 0;
}

export interface ParsedUciMove {
  from: string;
  to: string;
  promotion?: 'q' | 'r' | 'b' | 'n';
}

export function parseUciMove(uci: string): ParsedUciMove | null {
  if (!UCI_RE.test(uci)) return null;
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promo = uci.length === 5 ? (uci[4] as 'q' | 'r' | 'b' | 'n') : undefined;
  return promo ? { from, to, promotion: promo } : { from, to };
}

export function formatUciMove(m: { from: string; to: string; promotion?: string }): UciMove {
  return `${m.from}${m.to}${m.promotion ?? ''}`;
}

export function activeColorOfFen(fen: string): Color | null {
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 2) return null;
  return parts[1] === 'w' || parts[1] === 'b' ? parts[1] : null;
}

function fenCore(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

export function validatePuzzleRecord(record: PuzzleRecord): { ok: true } | { ok: false; error: string } {
  if (!record.id || typeof record.id !== 'string') {
    return { ok: false, error: 'Missing puzzle id' };
  }
  if (record.playerColor !== 'w' && record.playerColor !== 'b') {
    return { ok: false, error: 'Invalid playerColor' };
  }

  if (record.source === 'lichess') {
    if (!Array.isArray(record.moves) || record.moves.length < 2 || record.moves.length % 2 !== 0) {
      return { ok: false, error: 'Lichess puzzle requires even move count >= 2' };
    }
    const turn = activeColorOfFen(record.fenBeforeSetup);
    if (!turn || turn === record.playerColor) {
      return { ok: false, error: 'activeColor(fenBeforeSetup) must differ from playerColor' };
    }
    let chess: Chess;
    try {
      chess = new Chess(record.fenBeforeSetup);
    } catch {
      return { ok: false, error: 'Invalid fenBeforeSetup' };
    }
    for (let i = 0; i < record.moves.length; i++) {
      const parsed = parseUciMove(record.moves[i]);
      if (!parsed) return { ok: false, error: `Invalid UCI move at index ${i}: ${record.moves[i]}` };
      try {
        chess.move(parsed);
      } catch {
        return { ok: false, error: `Illegal move at index ${i}: ${record.moves[i]}` };
      }
    }
    return { ok: true };
  }

  if (record.source === 'pgn_import') {
    if (
      !Array.isArray(record.solutionMoves) ||
      record.solutionMoves.length < 1 ||
      record.solutionMoves.length % 2 !== 1
    ) {
      return { ok: false, error: 'pgn_import requires odd solutionMoves length >= 1' };
    }
    const turn = activeColorOfFen(record.fen);
    if (!turn || turn !== record.playerColor) {
      return { ok: false, error: 'activeColor(fen) must equal playerColor for pgn_import' };
    }
    if (!UCI_RE.test(record.blunderMoveUci)) {
      return { ok: false, error: `Invalid blunderMoveUci: ${record.blunderMoveUci}` };
    }
    if (record.blunderMoveUci === record.solutionMoves[0]) {
      return { ok: false, error: 'blunderMoveUci must not equal solutionMoves[0]' };
    }
    let chess: Chess;
    try {
      chess = new Chess(record.fen);
    } catch {
      return { ok: false, error: 'Invalid fen for pgn_import' };
    }
    const blunderParsed = parseUciMove(record.blunderMoveUci);
    if (!blunderParsed) return { ok: false, error: 'Malformed blunderMoveUci' };
    try {
      const testBlunder = new Chess(record.fen);
      testBlunder.move(blunderParsed);
    } catch {
      return { ok: false, error: `Illegal blunderMoveUci: ${record.blunderMoveUci}` };
    }
    for (let i = 0; i < record.solutionMoves.length; i++) {
      const parsed = parseUciMove(record.solutionMoves[i]);
      if (!parsed) return { ok: false, error: `Invalid solution UCI at ${i}: ${record.solutionMoves[i]}` };
      try {
        chess.move(parsed);
      } catch {
        return { ok: false, error: `Illegal solution move at ${i}: ${record.solutionMoves[i]}` };
      }
    }
    if (record.prevFen || record.prevOpponentMoveUci) {
      if (!record.prevFen || !record.prevOpponentMoveUci) {
        return { ok: false, error: 'prevFen and prevOpponentMoveUci must both be provided' };
      }
      const prevParsed = parseUciMove(record.prevOpponentMoveUci);
      if (!prevParsed) return { ok: false, error: 'Invalid prevOpponentMoveUci' };
      try {
        const prevChess = new Chess(record.prevFen);
        prevChess.move(prevParsed);
        if (fenCore(prevChess.fen()) !== fenCore(record.fen)) {
          return { ok: false, error: 'prevFen + prevOpponentMoveUci does not equal fen' };
        }
      } catch {
        return { ok: false, error: 'Invalid prevFen or illegal prevOpponentMoveUci' };
      }
    }
    return { ok: true };
  }

  return { ok: false, error: 'Unknown puzzle source' };
}
