import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { buildOfflineExplanation } from '../src/core/offlineTemplates.ts';
import { extractVerifiedFacts } from '../src/core/tactics.ts';
import { analyzeFlaggedPosition } from '../src/engine/pgnAnalyzer.ts';
import type { AnalyzeRequest, AnalyzeResult, EnginePort } from '../src/engine/types.ts';
import type { ActiveGameRecord } from '../src/game/types.ts';
import {
  clearActiveGame,
  exportBackupJson,
  getActiveGame,
  importBackupJson,
  saveActiveGame,
} from '../src/puzzles/store.ts';

function makeMockEngine(
  handler: (req: AnalyzeRequest) => Pick<AnalyzeResult, 'bestMove' | 'lines'>,
): EnginePort {
  return {
    engineVersion: 'MockStockfish',
    runtimeName: 'wasm',
    isAvailable: async () => true,
    init: async () => {},
    analyze: async (req) => ({
      timedOut: false,
      engineVersion: 'MockStockfish',
      ...handler(req),
    }),
    stop: () => {},
    dispose: () => {},
  };
}

describe('Flagged Positions & Honest Blank Escape', () => {
  it('turns a quiet non-blunder flagged position into a Flagged FSRS puzzle when a stronger sound move existed', async () => {
    // 1. e4 e5 2. a3 (passive flagged move instead of 2. Nf3 / 2. Bc4)
    const movesUci = ['e2e4', 'e7e5', 'a2a3', 'b8c6'];
    const engine = makeMockEngine((req) => {
      // Position before ply 2 (after 1. e4 e5, White to move)
      if (req.fen.includes('4p3/4P3') && req.fen.includes(' w ')) {
        return {
          bestMove: 'g1f3',
          lines: [
            { multipv: 1, depth: 16, score: { type: 'cp', value: 45 }, pv: ['g1f3', 'b8c6'] },
            { multipv: 2, depth: 16, score: { type: 'cp', value: 35 }, pv: ['f1c4', 'g8f6'] },
            { multipv: 3, depth: 16, score: { type: 'cp', value: 5 }, pv: ['a2a3', 'b8c6'] },
          ],
        };
      }
      // Position after played move 2. a3 (Black to move, ~0 cp)
      if (req.fen.includes('P7') && req.fen.includes(' b ')) {
        return {
          bestMove: 'b8c6',
          lines: [{ multipv: 1, depth: 14, score: { type: 'cp', value: -5 }, pv: ['b8c6'] }],
        };
      }
      // Terminal FEN after 2. Nf3 (Black to move, -45 cp => White +45 cp, healthy!)
      return {
        bestMove: 'b8c6',
        lines: [
          { multipv: 1, depth: 14, score: { type: 'cp', value: -45 }, pv: ['b8c6'] },
          { multipv: 2, depth: 14, score: { type: 'cp', value: -40 }, pv: ['g8f6'] },
        ],
      };
    });

    const res = await analyzeFlaggedPosition({
      movesUci,
      ply: 2,
      playerColor: 'w',
      engine,
      playerElo: 900,
    });

    expect(res).not.toBeNull();
    expect(res?.playedWasBest).toBe(false);
    expect(res?.playedSan).toBe('a3');
    expect(res?.record).not.toBeNull();
    expect(res?.record?.themes).toContain('flagged');
    expect(res?.record?.blunderMoveUci).toBe('a2a3');
    expect(res?.record?.acceptedMovesByStep?.length).toBeGreaterThanOrEqual(1);
    expect(res?.record?.acceptedFirstMovesUci).not.toContain('a2a3');
  });

  it('skips creating a puzzle when the player already played the best move at a flagged ply', async () => {
    const movesUci = ['e2e4', 'e7e5', 'g1f3', 'b8c6'];
    const engine = makeMockEngine((req) => {
      if (req.fen.includes(' w ')) {
        return {
          bestMove: 'g1f3',
          lines: [
            { multipv: 1, depth: 16, score: { type: 'cp', value: 45 }, pv: ['g1f3', 'b8c6'] },
            { multipv: 2, depth: 16, score: { type: 'cp', value: 25 }, pv: ['f1c4', 'g8f6'] },
          ],
        };
      }
      return {
        bestMove: 'b8c6',
        lines: [{ multipv: 1, depth: 14, score: { type: 'cp', value: -45 }, pv: ['b8c6'] }],
      };
    });

    const res = await analyzeFlaggedPosition({
      movesUci,
      ply: 2,
      playerColor: 'w',
      engine,
    });

    expect(res).not.toBeNull();
    expect(res?.playedWasBest).toBe(true);
    expect(res?.record).toBeNull();
  });

  it('produces clean offline copy and best-move arrow for Puzzle Mode "Don\'t see it" blank escape', () => {
    const fen = '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1';
    const facts = extractVerifiedFacts({ fenBefore: fen, bestUci: 'a1a8' });
    const explanation = buildOfflineExplanation(facts, 'fail');

    expect(explanation.headline).toContain('Ra8#');
    expect(explanation.why_it_worked_or_failed).not.toContain('that move');
    expect(explanation.board_arrows).toEqual([{ from: 'a1', to: 'a8', kind: 'best' }]);
  });

  it('persists flaggedPlies cleanly across IndexedDB and Zod backup round-trip', async () => {
    await clearActiveGame();
    const game: ActiveGameRecord = {
      id: 'current',
      gameId: 'g_flag_test',
      playerColor: 'w',
      opponentEngine: 'allie',
      opponentElo: 640,
      playerEloAtStart: 620,
      timeControl: 'untimed',
      movesUci: ['e2e4', 'e7e5', 'a2a3', 'b8c6'],
      moveClocksMs: [null, null, null, null],
      whiteClockMs: null,
      blackClockMs: null,
      status: 'playing',
      result: null,
      endReason: null,
      playerOutcome: null,
      eloAfter: null,
      eloDelta: null,
      hopelessStreak: 0,
      flaggedPlies: [2],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
    };
    await saveActiveGame(game);
    const json = await exportBackupJson();
    await clearActiveGame();
    await importBackupJson(json);
    expect((await getActiveGame())?.flaggedPlies).toEqual([2]);
  });
});
