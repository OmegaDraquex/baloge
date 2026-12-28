import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import {
  BLUNDER_DROP,
  INACCURACY_DROP,
  MISTAKE_DROP,
  normalizeMoverEval,
  passesBlunderGate,
  winPct,
} from '../src/core/evalMath.ts';
import {
  MAX_PGN_BYTES,
  getTerminalState,
  sanitizePgn,
  validateFen,
} from '../src/core/sanitizer.ts';
import { parseUciInfoLine } from '../src/engine/uciParser.ts';

describe('Eval Math & Sign Normalization', () => {
  it('matches exact Lichess Win% sigmoid anchors', () => {
    expect(winPct(0)).toBeCloseTo(50.0, 4);
    expect(winPct(1000)).toBeCloseTo(97.55, 1);
    expect(winPct(-1000)).toBeCloseTo(2.45, 1);
    expect(winPct(5000)).toBeCloseTo(winPct(1000), 6); // clamped
    expect(INACCURACY_DROP).toBe(5.0);
    expect(MISTAKE_DROP).toBe(10.0);
    expect(BLUNDER_DROP).toBe(15.0);
  });

  it('negates rawScoreAfter to normalize opponent POV back to mover POV', () => {
    // Before mover's blunder: mover is +300 cp
    // After mover's blunder: opponent reports +400 cp -> mover is -400 cp!
    const norm = normalizeMoverEval(
      { type: 'cp', value: 300 },
      { type: 'cp', value: 400 },
    );
    expect(norm.evalBeforeCp).toBe(300);
    expect(norm.evalAfterCp).toBe(-400);
    expect(norm.cpLoss).toBe(700);
    expect(norm.winPctDrop).toBeGreaterThan(50);

    // Non-blunder: mover was +100 cp, opponent now reports -100 cp -> mover still +100 cp
    const steady = normalizeMoverEval(
      { type: 'cp', value: 100 },
      { type: 'cp', value: -100 },
    );
    expect(steady.evalAfterCp).toBe(100);
    expect(steady.winPctDrop).toBeCloseTo(0, 5);

    // Missed forced mate
    const missedMate = normalizeMoverEval(
      { type: 'mate', value: 2 },
      { type: 'cp', value: 0 },
    );
    expect(missedMate.missedMate).toBe(true);
    expect(missedMate.evalBeforeCp).toBe(1000);
    expect(missedMate.evalAfterCp).toBe(0);
  });

  it('applies blunder gate correctly and handles undefined pv2', () => {
    expect(
      passesBlunderGate({
        evalBeforeCp: 350,
        evalAfterCp: -100,
        pv1Cp: 350,
        pv2Cp: 50,
        forcedMate: false,
      }),
    ).toBe(true);

    // Two winning moves >= +300 still passes gate
    expect(
      passesBlunderGate({
        evalBeforeCp: 450,
        evalAfterCp: -50,
        pv1Cp: 450,
        pv2Cp: 380,
        forcedMate: false,
      }),
    ).toBe(true);

    // pv2 undefined (only 1 legal move) must not throw
    expect(
      passesBlunderGate({
        evalBeforeCp: 300,
        evalAfterCp: 0,
        pv1Cp: 300,
        pv2Cp: undefined,
        forcedMate: false,
      }),
    ).toBe(true);
  });

  it('ignores upperbound and lowerbound UCI info lines', () => {
    expect(
      parseUciInfoLine('info depth 12 multipv 1 score cp 150 lowerbound pv e2e4 e7e5'),
    ).toBeNull();
    expect(
      parseUciInfoLine('info depth 12 multipv 1 score cp 150 upperbound pv e2e4 e7e5'),
    ).toBeNull();
    const ok = parseUciInfoLine('info depth 12 multipv 2 score cp 85 pv d2d4 d7d5');
    expect(ok).toEqual({
      multipv: 2,
      depth: 12,
      score: { type: 'cp', value: 85 },
      pv: ['d2d4', 'd7d5'],
    });
  });
});

describe('FEN / PGN Sanitizer & Terminal Detection', () => {
  it('rejects multi-king FEN, missing-king FEN, pawns on rank 1/8, newline injection, and >128B FEN', () => {
    expect(validateFen('4kk2/8/8/8/8/8/8/4K3 w - - 0 1').ok).toBe(false);
    expect(validateFen('8/8/8/8/8/8/8/4K3 w - - 0 1').ok).toBe(false);
    expect(validateFen('4k2P/8/8/8/8/8/8/4K3 w - - 0 1').ok).toBe(false);
    expect(validateFen('4k3/8/8/8/8/8/8/4K2p w - - 0 1').ok).toBe(false);
    expect(validateFen('4k3/8/8/8/8/8/8/4K3 w - - 0 1\nquit').ok).toBe(false);
    expect(validateFen('4k3/8/8/8/8/8/8/4K3 w - - 0 1\0').ok).toBe(false);
    expect(validateFen(`${'a'.repeat(130)}`).ok).toBe(false);
    expect(validateFen('4k3/8/8/8/8/8/8/4K3 w - - 0 1').ok).toBe(true);
  });

  it('rejects oversized PGN (>64 KiB) and >300 plies, and strips headers/comments', () => {
    expect(sanitizePgn('1. e4 e5 '.repeat(10_000)).ok).toBe(false);
    expect(MAX_PGN_BYTES).toBe(65_536);

    const tooManyPlies = Array.from({ length: 155 }, (_, i) => `${i + 1}. Nf3 Nf6`).join(' ');
    // Alternate to keep moves legal
    const legalLoop = Array.from({ length: 80 }, (_, i) => {
      const m = i * 2 + 1;
      return `${m}. Nf3 Nf6 ${m + 1}. Ng1 Ng8`;
    }).join(' ');
    expect(tooManyPlies.length).toBeGreaterThan(0);
    const overRes = sanitizePgn(legalLoop);
    expect(overRes.ok).toBe(false);

    const clean = sanitizePgn(
      '[Event "Secret"]\n[White "Alice"]\n1. e4 {ignore me} e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7#',
    );
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(clean.data.strippedPgn).not.toContain('Secret');
      expect(clean.data.strippedPgn).not.toContain('ignore me');
      expect(clean.data.movesUci.length).toBe(7);
    }
  });

  it('distinguishes stalemate from checkmate and threefold/insufficient draws', () => {
    const stalemate = new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
    expect(getTerminalState(stalemate)).toBe('stalemate');

    const mate = new Chess('7k/6Q1/6K1/8/8/8/8/8 b - - 0 1');
    expect(getTerminalState(mate)).toBe('checkmate');

    const insuff = new Chess('7k/8/6K1/8/8/8/8/8 w - - 0 1');
    expect(getTerminalState(insuff)).toBe('insufficient_material');

    const rep = new Chess();
    rep.move('Nf3'); rep.move('Nf6'); rep.move('Ng1'); rep.move('Ng8');
    rep.move('Nf3'); rep.move('Nf6'); rep.move('Ng1'); rep.move('Ng8');
    expect(getTerminalState(rep)).toBe('threefold');
  });
});
