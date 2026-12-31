import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { LichessPuzzleRecord, PgnImportBlunderRecord } from '../src/core/types.ts';
import {
  SessionFlowDirector,
  getPrimaryMotif,
  isComfortPuzzle,
  isHeavyPuzzle,
} from '../src/fsrs/flowDirector.ts';
import { createDueImportedCard } from '../src/fsrs/scheduler.ts';
import { SessionQueue } from '../src/fsrs/sessionQueue.ts';
import type { Lpz2Pack } from '../src/puzzles/lpz2Loader.ts';
import {
  type StoredFsrsCard,
  getAllLogs,
  getStoreDb,
  putCardsBulk,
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

function makeLichess(
  id: string,
  rating: number,
  themes: string[],
  playerMoves = 1,
): LichessPuzzleRecord {
  // 2 moves per player move (opponent setup + player move)
  const moves: string[] = [];
  for (let i = 0; i < playerMoves; i++) {
    moves.push(i % 2 === 0 ? 'h7h6' : 'h6h5', i % 2 === 0 ? 'a1a8' : 'a8a7');
  }
  return {
    source: 'lichess',
    id,
    playerColor: 'w',
    rating,
    themes,
    fenBeforeSetup: '6k1/5ppp/8/8/8/8/5PPP/R5K1 b - - 0 1',
    moves: moves as [string, string, ...string[]],
  };
}

function makePack(puzzles: LichessPuzzleRecord[]): Lpz2Pack {
  const ratings = puzzles.map((p) => p.rating ?? 1000);
  return {
    count: puzzles.length,
    minRating: Math.min(...ratings),
    maxRating: Math.max(...ratings),
    getById: (id) => puzzles.find((p) => p.id === id) ?? null,
    sampleNearRating: (targetRating, exclude, limit, filter) =>
      puzzles
        .filter((p) => !exclude.has(p.id) && (!filter || filter(p)))
        .sort(
          (a, b) =>
            Math.abs((a.rating ?? 1000) - targetRating) -
            Math.abs((b.rating ?? 1000) - targetRating),
        )
        .slice(0, limit),
  };
}

describe('SessionFlowDirector & Anti-Burnout Pacing', () => {
  it('starts every cold session with 2 comfort warmup puzzles before serving heavy due blunders', async () => {
    await clearDb();

    const heavyBlunder: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_heavy_1',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1',
      blunderMoveUci: 'g1f1',
      solutionMoves: ['a1a8', 'g8h7', 'a8a7', 'h7g8', 'a7a8'], // 3 player moves -> heavy
      acceptedFirstMovesUci: ['a1a8'],
      acceptedMovesByStep: [['a1a8'], ['a8a7'], ['a7a8']],
      evalBeforeCp: 400,
      evalAfterCp: -100,
      winPctDrop: 42,
    };
    const now = new Date(Date.now() - 60_000);
    await seedImportedBlunder(heavyBlunder, await createDueImportedCard(heavyBlunder.id, now));

    const pack = makePack([
      makeLichess('C0001', 780, ['fork'], 1),
      makeLichess('C0002', 800, ['pin'], 1),
      makeLichess('C0003', 820, ['skewer'], 1),
      makeLichess('N0001', 1020, ['deflection'], 2),
    ]);

    const queue = new SessionQueue();
    await queue.init(pack);

    const p1 = await queue.next();
    const p2 = await queue.next();
    const p3 = await queue.next();

    expect(p1?.slotKind).toBe('warmup');
    expect(p2?.slotKind).toBe('warmup');
    expect(p1?.record.id).not.toBe('pgn_heavy_1');
    expect(p2?.record.id).not.toBe('pgn_heavy_1');
    // Immediately after the 2-puzzle warmup, the verified personal blunder takes priority
    expect(p3?.slotKind).toBe('normal');
    expect(p3?.record.id).toBe('pgn_heavy_1');
  });

  it('queues 1 softball on a single fail and escalates to 2 softballs on consecutive fails', async () => {
    const flow = new SessionFlowDirector();
    const easy = makeLichess('E1', 800, ['fork'], 1);
    const normal = makeLichess('N1', 1020, ['pin'], 2);

    // Clear 2 warmups
    flow.recordServed(easy, 'warmup', 1000);
    flow.recordServed(easy, 'warmup', 1000);
    expect(flow.nextSlotKind()).toBe('normal');

    // First fail -> 1 softball
    flow.recordServed(normal, 'normal', 1000);
    flow.recordOutcome('fail');
    expect(flow.nextSlotKind()).toBe('softball');
    expect(flow.getSoftballsRemaining()).toBe(1);

    // Serve softball -> fail again -> escalates to 2 softballs
    flow.recordServed(easy, 'softball', 1000);
    flow.recordOutcome('fail');
    expect(flow.nextSlotKind()).toBe('softball');
    expect(flow.getSoftballsRemaining()).toBe(2);

    // Pass both softballs -> back to normal
    flow.recordServed(easy, 'softball', 1000);
    flow.recordOutcome('pass');
    expect(flow.nextSlotKind()).toBe('softball');
    flow.recordServed(easy, 'softball', 1000);
    flow.recordOutcome('pass');
    expect(flow.nextSlotKind()).toBe('normal');
  });

  it('interleaves a short pattern breather after 2 consecutive heavy calculation puzzles', async () => {
    await clearDb();
    const now = new Date(Date.now() - 60_000);

    for (let i = 1; i <= 3; i++) {
      const heavy: PgnImportBlunderRecord = {
        source: 'pgn_import',
        id: `pgn_heavy_${i}`,
        playerColor: 'w',
        themes: ['blunder', 'pgn_import'],
        fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1',
        blunderMoveUci: 'g1f1',
        solutionMoves: ['a1a8', 'g8h7', 'a8a7'], // multi-move personal blunder -> heavy
        acceptedFirstMovesUci: ['a1a8'],
        acceptedMovesByStep: [['a1a8'], ['a8a7']],
        evalBeforeCp: 350,
        evalAfterCp: -100,
        winPctDrop: 40,
      };
      await seedImportedBlunder(heavy, await createDueImportedCard(heavy.id, now));
    }

    const pack = makePack([
      makeLichess('W0001', 790, ['fork'], 1),
      makeLichess('W0002', 810, ['pin'], 1),
      makeLichess('B0001', 880, ['mateIn1'], 1),
      makeLichess('B0002', 890, ['hangingPiece'], 1),
    ]);

    const queue = new SessionQueue();
    await queue.init(pack);

    const s1 = await queue.next(); // warmup 1
    const s2 = await queue.next(); // warmup 2
    const s3 = await queue.next(); // heavy blunder 1
    const s4 = await queue.next(); // heavy blunder 2
    const s5 = await queue.next(); // breather!
    const s6 = await queue.next(); // heavy blunder 3

    expect(s1?.slotKind).toBe('warmup');
    expect(s2?.slotKind).toBe('warmup');
    expect(s3?.record.source).toBe('pgn_import');
    expect(s4?.record.source).toBe('pgn_import');
    expect(s5?.slotKind).toBe('breather');
    expect(s5?.record.source).toBe('lichess');
    expect(s6?.record.source).toBe('pgn_import');
  });

  it('enforces rolling motif diversity (3-puzzle cooldown and max 3 per 15-puzzle window)', () => {
    const flow = new SessionFlowDirector();
    const fork = makeLichess('F1', 1000, ['fork'], 1);
    const pin = makeLichess('P1', 1000, ['pin'], 1);
    const skewer = makeLichess('S1', 1000, ['skewer'], 1);
    const endgame = makeLichess('E1', 1000, ['endgame'], 1);

    expect(getPrimaryMotif(fork)).toBe('fork');
    expect(isComfortPuzzle(makeLichess('C', 800, ['fork'], 1), 1000)).toBe(true);
    expect(isHeavyPuzzle(makeLichess('H', 1150, ['endgame'], 3), 1000)).toBe(true);

    flow.recordServed(fork, 'normal', 1000);
    // Cooldown of 3 puzzles blocks fork immediately
    expect(flow.passesDiversity(fork)).toBe(false);
    expect(flow.passesDiversity(pin)).toBe(true);

    flow.recordServed(pin, 'normal', 1000);
    flow.recordServed(skewer, 'normal', 1000);
    expect(flow.passesDiversity(fork)).toBe(false); // still within last 3
    flow.recordServed(endgame, 'normal', 1000);
    expect(flow.passesDiversity(fork)).toBe(true); // 3 other puzzles elapsed

    // Serve fork 2 more times (3 total within 15-puzzle window) -> window cap blocks 4th
    flow.recordServed(fork, 'normal', 1000);
    flow.recordServed(pin, 'normal', 1000);
    flow.recordServed(skewer, 'normal', 1000);
    flow.recordServed(endgame, 'normal', 1000);
    flow.recordServed(fork, 'normal', 1000);
    flow.recordServed(pin, 'normal', 1000);
    flow.recordServed(skewer, 'normal', 1000);
    flow.recordServed(endgame, 'normal', 1000);
    expect(flow.passesDiversity(fork)).toBe(false);
  });

  it('marks previously-lapsed due cards as isRedemption without adding synthetic logs', async () => {
    await clearDb();
    const lapsedRec = makeLichess('R0001', 1000, ['deflection'], 2);
    const pack = makePack([
      makeLichess('W0001', 790, ['fork'], 1),
      makeLichess('W0002', 800, ['pin'], 1),
      lapsedRec,
    ]);

    const lapsedCard: StoredFsrsCard = {
      ...(await createDueImportedCard(lapsedRec.id, new Date(Date.now() - 3_600_000))),
      source: 'lichess',
      reps: 2,
      lapses: 1,
    };
    await putCardsBulk([lapsedCard]);

    const queue = new SessionQueue();
    await queue.init(pack);

    await queue.next(); // warmup 1
    await queue.next(); // warmup 2
    const third = await queue.next();

    expect(third?.record.id).toBe('R0001');
    expect(third?.isRedemption).toBe(true);
    expect((await getAllLogs()).length).toBe(0);
  });
});
