import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { LichessPuzzleRecord, PgnImportBlunderRecord } from '../src/core/types.ts';
import { EngineCoordinator } from '../src/engine/coordinator.ts';
import type { AnalyzeRequest, AnalyzeResult, EnginePort } from '../src/engine/types.ts';
import { createDueImportedCard } from '../src/fsrs/scheduler.ts';
import { SessionQueue } from '../src/fsrs/sessionQueue.ts';
import { LegacyBlunderUpgrader } from '../src/game/legacyBlunderUpgrader.ts';
import type { Lpz2Pack } from '../src/puzzles/lpz2Loader.ts';
import {
  type StoredFsrsCard,
  getAllLogs,
  getCard,
  getImportedPuzzle,
  getStoreDb,
  seedImportedBlunder,
} from '../src/puzzles/store.ts';

async function clearDb() {
  const db = await getStoreDb();
  const tx = db.transaction(
    ['fsrs_cards', 'fsrs_logs', 'imported_puzzles', 'coach_cache', 'fsrs_params', 'app_meta'],
    'readwrite',
  );
  await Promise.all([
    tx.objectStore('fsrs_cards').clear(),
    tx.objectStore('fsrs_logs').clear(),
    tx.objectStore('imported_puzzles').clear(),
    tx.objectStore('coach_cache').clear(),
    tx.objectStore('fsrs_params').clear(),
    tx.objectStore('app_meta').clear(),
  ]);
  await tx.done;
}

function makeMockPack(): Lpz2Pack {
  const puzzles: LichessPuzzleRecord[] = Array.from({ length: 4 }, (_, i) => ({
    source: 'lichess',
    id: `L000${i}`,
    playerColor: 'w',
    rating: 900 + i * 50,
    themes: ['backRankMate'],
    fenBeforeSetup: '6k1/5ppp/8/8/8/8/5PPP/R5K1 b - - 0 1',
    moves: ['h7h6', 'a1a8'],
  }));
  return {
    count: puzzles.length,
    minRating: 900,
    maxRating: 1050,
    getById: (id) => puzzles.find((p) => p.id === id) ?? null,
    sampleNearRating: (_rating, exclude, limit) =>
      puzzles.filter((p) => !exclude.has(p.id)).slice(0, limit),
  };
}

function makeMockEngine(
  handler: (opts: AnalyzeRequest) => Pick<AnalyzeResult, 'bestMove' | 'lines'>,
): EnginePort {
  return {
    engineVersion: 'MockStockfish',
    runtimeName: 'wasm',
    isAvailable: async () => true,
    init: async () => {},
    analyze: async (opts) => ({
      timedOut: false,
      engineVersion: 'MockStockfish',
      ...handler(opts),
    }),
    stop: () => {},
    dispose: () => {},
  };
}

// Back-rank mate in 1: White to move, a1a8 is checkmate, g1f1 is a blunder
const MATE1_FEN = '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1';
const MATE1_AFTER_BLUNDER = '6k1/5ppp/8/8/8/8/5PPP/R4K2 b - - 1 1';

// Simple position with two legal white moves: d1d2 (old) vs e1g1 / a1d1
const TWO_MOVE_FEN = '4k3/8/8/8/8/8/4P3/R3K2R w KQ - 0 1';

describe('LegacyBlunderUpgrader & Queue Hold', () => {
  it('holds back unverified legacy blunders in SessionQueue and serves Lichess + verified blunders normally', async () => {
    await clearDb();

    const legacyBlunder: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_legacy_hold',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      fen: MATE1_FEN,
      blunderMoveUci: 'g1f1',
      solutionMoves: ['a1a8'],
      // No acceptedMovesByStep => legacy!
      evalBeforeCp: 1000,
      evalAfterCp: 0,
      winPctDrop: 47.5,
    };

    const verifiedBlunder: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_verified_ready',
      playerColor: 'w',
      themes: ['mate', 'pgn_import'],
      fen: MATE1_FEN,
      blunderMoveUci: 'g1f1',
      solutionMoves: ['a1a8'],
      acceptedFirstMovesUci: ['a1a8'],
      acceptedMovesByStep: [['a1a8']],
      evalBeforeCp: 1000,
      evalAfterCp: 0,
      winPctDrop: 47.5,
    };

    const now = new Date(Date.now() - 60_000);
    await seedImportedBlunder(legacyBlunder, await createDueImportedCard(legacyBlunder.id, now));
    await seedImportedBlunder(verifiedBlunder, await createDueImportedCard(verifiedBlunder.id, now));

    const queue = new SessionQueue();
    await queue.init(makeMockPack());

    // First 2 puzzles are comfort warmup Lichess puzzles; 3rd is the verified blunder;
    // the unverified legacy blunder must never be served.
    const servedIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const next = await queue.next();
      if (next) servedIds.push(next.record.id);
    }

    expect(servedIds).toContain('pgn_verified_ready');
    expect(servedIds).not.toContain('pgn_legacy_hold');
  });

  it('upgrades a valid legacy blunder and preserves FSRS-7 card history when solutionMoves[0] stays the same', async () => {
    await clearDb();

    const legacy: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_keep_fsrs',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      fen: MATE1_FEN,
      blunderMoveUci: 'g1f1',
      solutionMoves: ['a1a8'],
      evalBeforeCp: 900,
      evalAfterCp: 0,
      winPctDrop: 45,
    };

    const existingCard: StoredFsrsCard = {
      ...(await createDueImportedCard(legacy.id, new Date(Date.now() + 86_400_000))),
      reps: 4,
      stability: 12.5,
      difficulty: 4.2,
    };
    await seedImportedBlunder(legacy, existingCard);

    const engine = makeMockEngine((opts) => {
      if (opts.fen === MATE1_FEN) {
        return {
          bestMove: 'a1a8',
          lines: [
            { multipv: 1, depth: 16, score: { type: 'mate', value: 1 }, pv: ['a1a8'] },
            { multipv: 2, depth: 16, score: { type: 'cp', value: 20 }, pv: ['a1b1'] },
          ],
        };
      }
      if (opts.fen === MATE1_AFTER_BLUNDER) {
        return {
          bestMove: 'g8f8',
          lines: [{ multipv: 1, depth: 14, score: { type: 'cp', value: 0 }, pv: ['g8f8'] }],
        };
      }
      return { bestMove: 'g8f8', lines: [{ multipv: 1, depth: 14, score: { type: 'cp', value: 0 }, pv: ['g8f8'] }] };
    });

    const readyIds: string[] = [];
    const upgrader = new LegacyBlunderUpgrader();
    upgrader.configure(new EngineCoordinator(engine), (id) => readyIds.push(id));

    const summary = await upgrader.kick();
    expect(summary).toEqual({ checked: 1, upgraded: 1, resetCards: 0, deleted: 0 });
    // Card wasn't due yet, so it shouldn't be forced urgently into queue
    expect(readyIds).toEqual([]);

    const upgraded = await getImportedPuzzle(legacy.id);
    expect(upgraded?.acceptedMovesByStep).toEqual([['a1a8']]);
    expect(upgraded?.solutionMoves).toEqual(['a1a8']);

    const preservedCard = await getCard(legacy.id);
    expect(preservedCard?.reps).toBe(4);
    expect(preservedCard?.stability).toBe(12.5);
  });

  it('resets FSRS-7 card to fresh due card (zero synthetic logs) when primary solution move changes', async () => {
    await clearDb();

    const legacy: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_reset_fsrs',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      fen: TWO_MOVE_FEN,
      blunderMoveUci: 'a1b1',
      solutionMoves: ['h1h2'], // Old primary move
      evalBeforeCp: 300,
      evalAfterCp: -100,
      winPctDrop: 40,
    };

    const existingCard: StoredFsrsCard = {
      ...(await createDueImportedCard(legacy.id, new Date(Date.now() + 86_400_000))),
      reps: 5,
      stability: 20,
    };
    await seedImportedBlunder(legacy, existingCard);

    const engine = makeMockEngine((opts) => {
      if (opts.fen === TWO_MOVE_FEN) {
        // New deeper search finds e1g1 (castling) is clearly best (+350 vs +50)
        return {
          bestMove: 'e1g1',
          lines: [
            { multipv: 1, depth: 16, score: { type: 'cp', value: 350 }, pv: ['e1g1'] },
            { multipv: 2, depth: 16, score: { type: 'cp', value: 50 }, pv: ['h1h2'] },
          ],
        };
      }
      // After blunder a1b1, Black is better (+150 cp for Black => -150 cp for White)
      if (opts.fen.startsWith('4k3/8/8/8/8/8/4P3/1R2K2R b')) {
        return {
          bestMove: 'e8d7',
          lines: [{ multipv: 1, depth: 14, score: { type: 'cp', value: 150 }, pv: ['e8d7'] }],
        };
      }
      // Opponent reply after e1g1 & terminal FEN evaluation (Black POV = -350 => White POV = +350)
      return {
        bestMove: 'e8d7',
        lines: [
          { multipv: 1, depth: 14, score: { type: 'cp', value: -350 }, pv: ['e8d7'] },
          { multipv: 2, depth: 14, score: { type: 'cp', value: -340 }, pv: ['e8e7'] },
        ],
      };
    });

    const readyIds: string[] = [];
    const upgrader = new LegacyBlunderUpgrader();
    upgrader.configure(new EngineCoordinator(engine), (id) => readyIds.push(id));

    const summary = await upgrader.kick();
    expect(summary).toEqual({ checked: 1, upgraded: 1, resetCards: 1, deleted: 0 });
    expect(readyIds).toEqual([legacy.id]);

    const upgraded = await getImportedPuzzle(legacy.id);
    expect(upgraded?.solutionMoves[0]).toBe('e1g1');
    expect(upgraded?.acceptedMovesByStep?.[0]).toContain('e1g1');

    const resetCard = await getCard(legacy.id);
    expect(resetCard?.reps).toBe(0);
    expect(resetCard!.dueAt).toBeLessThanOrEqual(Date.now() + 1000);
    expect((await getAllLogs()).length).toBe(0);
  });

  it('deletes a legacy blunder and its card when deep re-verification finds it unsound', async () => {
    await clearDb();

    const legacyBad: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_delete_unsound',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      fen: TWO_MOVE_FEN,
      blunderMoveUci: 'a1b1',
      solutionMoves: ['e1g1'],
      evalBeforeCp: 50, // Old shallow search thought it was +50
      evalAfterCp: -300,
      winPctDrop: 35,
    };
    await seedImportedBlunder(legacyBad, await createDueImportedCard(legacyBad.id, new Date()));

    const engine = makeMockEngine(() => ({
      // Deeper search reveals position was already -220 cp (below -75 cp gate)
      bestMove: 'e1g1',
      lines: [
        { multipv: 1, depth: 16, score: { type: 'cp', value: -220 }, pv: ['e1g1'] },
        { multipv: 2, depth: 16, score: { type: 'cp', value: -400 }, pv: ['h1h2'] },
      ],
    }));

    const upgrader = new LegacyBlunderUpgrader();
    upgrader.configure(new EngineCoordinator(engine), () => {});

    const summary = await upgrader.kick();
    expect(summary).toEqual({ checked: 1, upgraded: 0, resetCards: 0, deleted: 1 });
    expect(await getImportedPuzzle(legacyBad.id)).toBeUndefined();
    expect(await getCard(legacyBad.id)).toBeUndefined();
  });

  it('leaves legacy blunders untouched on transient engine errors', async () => {
    await clearDb();

    const legacy: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_transient_err',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      fen: MATE1_FEN,
      blunderMoveUci: 'g1f1',
      solutionMoves: ['a1a8'],
      evalBeforeCp: 900,
      evalAfterCp: 0,
      winPctDrop: 45,
    };
    await seedImportedBlunder(legacy, await createDueImportedCard(legacy.id, new Date()));

    const failingEngine: EnginePort = {
      engineVersion: 'FailingMock',
      runtimeName: 'wasm',
      isAvailable: async () => true,
      init: async () => {},
      analyze: async () => {
        throw new Error('Engine temporarily busy');
      },
      stop: () => {},
      dispose: () => {},
    };

    const upgrader = new LegacyBlunderUpgrader();
    upgrader.configure(new EngineCoordinator(failingEngine), () => {});

    const summary = await upgrader.kick();
    expect(summary).toEqual({ checked: 0, upgraded: 0, resetCards: 0, deleted: 0 });
    expect(await getImportedPuzzle(legacy.id)).toBeDefined();
    expect(await getCard(legacy.id)).toBeDefined();
  });
});
