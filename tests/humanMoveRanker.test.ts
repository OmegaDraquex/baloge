import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { isSoundAlternativeMove, passesBlunderGate } from '../src/core/evalMath.ts';
import {
  heuristicHumanScore,
  pickPreferredHumanMove,
  selectSoundCandidates,
} from '../src/core/humanMoveRanker.ts';
import { createActivePuzzle, evaluateUserMove } from '../src/core/puzzleRunner.ts';
import type { PgnImportBlunderRecord } from '../src/core/types.ts';
import type { PvLine } from '../src/engine/types.ts';
import { createDueImportedCard } from '../src/fsrs/scheduler.ts';
import {
  getAllImportedPuzzles,
  pruneBadImportedBlunders,
  seedImportedBlunder,
} from '../src/puzzles/store.ts';

describe('Blunder soundness gates & human move ranker', () => {
  it('rejects already-lost positions in passesBlunderGate and accepts healthy blunders', () => {
    // Already losing -350 cp -> -600 cp must NOT become a puzzle
    expect(
      passesBlunderGate({
        evalBeforeCp: -350,
        evalAfterCp: -600,
        pv1Cp: -350,
        pv2Cp: -550,
        forcedMate: false,
      }),
    ).toBe(false);

    // Slightly worse -120 -> -400 is still below -75 cp floor
    expect(
      passesBlunderGate({
        evalBeforeCp: -120,
        evalAfterCp: -400,
        pv1Cp: -120,
        pv2Cp: -350,
        forcedMate: false,
      }),
    ).toBe(false);

    // Healthy equal/winning position (+30 -> -280) qualifies even if multiple good human moves exist
    expect(
      passesBlunderGate({
        evalBeforeCp: 30,
        evalAfterCp: -280,
        pv1Cp: 30,
        pv2Cp: 20,
        forcedMate: false,
      }),
    ).toBe(true);
  });

  it('selects all sound MultiPV moves within 4% Win% and >= -75 cp', () => {
    const lines: PvLine[] = [
      { multipv: 1, depth: 18, score: { type: 'cp', value: 45 }, pv: ['a2a3'] },
      { multipv: 2, depth: 18, score: { type: 'cp', value: 30 }, pv: ['g1f3'] },
      { multipv: 3, depth: 18, score: { type: 'cp', value: 15 }, pv: ['b1c3'] },
      { multipv: 4, depth: 18, score: { type: 'cp', value: -140 }, pv: ['f2f4'] },
    ];
    const sound = selectSoundCandidates({ lines, excludedUci: 'g2g4', evalAfterCp: -320 });
    expect(sound.map((s) => s.uci)).toEqual(['a2a3', 'g1f3', 'b1c3']);
    expect(
      isSoundAlternativeMove({
        bestCp: 45,
        altCp: -140,
        bestForcedMate: false,
        altForcedMate: false,
        evalAfterCp: -320,
      }),
    ).toBe(false);
  });

  it('prefers natural human move over obscure flank pawn push within near-optimal band', () => {
    const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    const candidates = selectSoundCandidates({
      lines: [
        { multipv: 1, depth: 18, score: { type: 'cp', value: 35 }, pv: ['a2a3'] },
        { multipv: 2, depth: 18, score: { type: 'cp', value: 25 }, pv: ['g1f3'] },
      ],
      evalAfterCp: -300,
    });

    // Heuristic fallback picks Nf3 over a3
    expect(heuristicHumanScore(fen, 'g1f3')).toBeGreaterThan(heuristicHumanScore(fen, 'a2a3'));
    const byHeuristic = pickPreferredHumanMove({ fen, candidates });
    expect(byHeuristic?.uci).toBe('g1f3');

    // Allie log-probabilities override when provided
    const byAllie = pickPreferredHumanMove({
      fen,
      candidates,
      allieLogProbs: { a2a3: -4.2, g1f3: -0.35 },
    });
    expect(byAllie?.uci).toBe('g1f3');
  });

  it('never sacrifices a clear tactical best move for an inferior human move', () => {
    const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    const candidates = selectSoundCandidates({
      lines: [
        { multipv: 1, depth: 18, score: { type: 'cp', value: 320 }, pv: ['a2a3'] },
        { multipv: 2, depth: 18, score: { type: 'cp', value: 40 }, pv: ['g1f3'] },
      ],
      evalAfterCp: -250,
    });
    const picked = pickPreferredHumanMove({
      fen,
      candidates,
      allieLogProbs: { a2a3: -5.0, g1f3: -0.2 },
    });
    expect(picked?.uci).toBe('a2a3');
  });

  it('accepts per-step sound human alternatives on step 2 of multi-move blunder puzzles', () => {
    const record: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_multistep_alt',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
      blunderMoveUci: 'f2f3',
      solutionMoves: ['g1f3', 'b8c6', 'f1c4'],
      acceptedFirstMovesUci: ['g1f3'],
      acceptedMovesByStep: [['g1f3'], ['f1c4', 'f1b5']],
      evalBeforeCp: 35,
      evalAfterCp: -250,
      winPctDrop: 25,
    };
    const active = createActivePuzzle(record);
    const step0 = evaluateUserMove(active, active.decisionFen, 0, 'g1f3');
    expect(step0.kind).toBe('continue');
    if (step0.kind !== 'continue') return;

    // Playing Ruy Lopez (f1b5) instead of Italian (f1c4) on step 2 is accepted!
    const step2 = evaluateUserMove(active, step0.afterReplyFen, step0.nextStepIndex, 'f1b5');
    expect(step2.kind).toBe('solved');
    if (step2.kind === 'solved') {
      expect(step2.byAcceptedAlt).toBe(true);
    }
  });

  it('prunes old bad-position imported blunders (< -75 cp) while keeping healthy ones', async () => {
    const bad: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_bad_old',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
      blunderMoveUci: 'f2f3',
      solutionMoves: ['g1f3'],
      evalBeforeCp: -320,
      evalAfterCp: -600,
      winPctDrop: 20,
    };
    const good: PgnImportBlunderRecord = {
      ...bad,
      id: 'pgn_good_keep',
      evalBeforeCp: 40,
      evalAfterCp: -260,
    };
    await seedImportedBlunder(bad, await createDueImportedCard(bad.id, new Date()));
    await seedImportedBlunder(good, await createDueImportedCard(good.id, new Date()));

    const removed = await pruneBadImportedBlunders(-75, true);
    expect(removed).toBeGreaterThanOrEqual(1);
    const remainingIds = (await getAllImportedPuzzles()).map((p) => p.id);
    expect(remainingIds).not.toContain('pgn_bad_old');
    expect(remainingIds).toContain('pgn_good_keep');
  });
});
