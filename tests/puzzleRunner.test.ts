import { describe, expect, it } from 'vitest';
import { createActivePuzzle, evaluateUserMove } from '../src/core/puzzleRunner.ts';
import {
  type LichessPuzzleRecord,
  type PgnImportBlunderRecord,
  validatePuzzleRecord,
} from '../src/core/types.ts';

describe('PuzzleRecord Orientation & Runner', () => {
  it('auto-plays moves[0] for lichess puzzles and sets playerColor opposite fenBeforeSetup turn', () => {
    const rec: LichessPuzzleRecord = {
      source: 'lichess',
      id: 'L0001',
      playerColor: 'w',
      rating: 450,
      themes: ['backRankMate', 'mateIn1'],
      fenBeforeSetup: '6k1/5ppp/8/8/8/8/5PPP/R5K1 b - - 0 1',
      moves: ['h7h6', 'a1a8'],
    };

    const active = createActivePuzzle(rec);
    expect(active.setupMoveUci).toBe('h7h6');
    expect(active.decisionFen.split(' ')[1]).toBe('w');
    expect(active.expectedLine).toEqual(['a1a8']);

    const res = evaluateUserMove(active, active.decisionFen, 0, 'a1a8');
    expect(res.kind).toBe('solved');
  });

  it('never auto-plays blunderMoveUci for pgn_import puzzles and rejects inverted orientation', () => {
    const blunder: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_test1',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      prevFen: 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR b KQkq - 3 3',
      prevOpponentMoveUci: 'f6g4',
      fen: 'r1bqkb1r/pppp1ppp/2n5/4p3/2B1P1n1/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
      blunderMoveUci: 'a2a3',
      solutionMoves: ['f3f7'],
      evalBeforeCp: 1000,
      evalAfterCp: 0,
      winPctDrop: 47.5,
    };

    expect(validatePuzzleRecord(blunder).ok).toBe(true);
    const active = createActivePuzzle(blunder);
    expect(active.setupMoveUci).toBe('f6g4');
    expect(active.setupMoveUci).not.toBe(blunder.blunderMoveUci);
    expect(active.decisionFen).toBe(blunder.fen);
    expect(active.expectedLine).toEqual(['f3f7']);

    // Playing blunder must fail
    const wrong = evaluateUserMove(active, active.decisionFen, 0, 'a2a3');
    expect(wrong.kind).toBe('wrong');

    // Playing mate solves immediately
    const solved = evaluateUserMove(active, active.decisionFen, 0, 'f3f7');
    expect(solved.kind).toBe('solved');

    // Inverted playerColor must fail validation
    const inverted = { ...blunder, playerColor: 'b' as const };
    expect(validatePuzzleRecord(inverted).ok).toBe(false);
  });

  it('wins immediately on ANY legal checkmate even if different from canonical mate move', () => {
    // Two rooks can mate on either a8 or b8 (black king trapped behind f7/g7/h7)
    const rec: LichessPuzzleRecord = {
      source: 'lichess',
      id: 'AltM1',
      playerColor: 'w',
      themes: ['backRankMate', 'mateIn1'],
      fenBeforeSetup: '6k1/2p2ppp/8/8/8/8/1R3PPP/R5K1 b - - 0 1',
      moves: ['c7c6', 'a1a8'],
    };

    const active = createActivePuzzle(rec);
    const res = evaluateUserMove(active, active.decisionFen, 0, 'b2b8');
    expect(res.kind).toBe('solved');
    if (res.kind === 'solved') {
      expect(res.byAlternateMate).toBe(true);
    }
  });
});
