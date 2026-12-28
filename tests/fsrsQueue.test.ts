import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createDueImportedCard } from '../src/fsrs/scheduler.ts';
import { SessionQueue } from '../src/fsrs/sessionQueue.ts';
import {
  exportBackupJson,
  getAllCards,
  getAllLogs,
  getStoreDb,
  importBackupJson,
  seedImportedBlunder,
} from '../src/puzzles/store.ts';
import type { LichessPuzzleRecord, PgnImportBlunderRecord } from '../src/core/types.ts';
import type { Lpz2Pack } from '../src/puzzles/lpz2Loader.ts';

function makeMockPack(): Lpz2Pack {
  const puzzles: LichessPuzzleRecord[] = Array.from({ length: 8 }, (_, i) => ({
    source: 'lichess',
    id: `P000${i}`,
    playerColor: 'w',
    rating: 800 + i * 50,
    themes: ['backRankMate'],
    fenBeforeSetup: '6k1/5ppp/8/8/8/8/5PPP/R5K1 b - - 0 1',
    moves: ['h7h6', 'a1a8'],
  }));
  return {
    count: puzzles.length,
    minRating: 800,
    maxRating: 1150,
    getById: (id) => puzzles.find((p) => p.id === id) ?? null,
    sampleNearRating: (_rating, exclude, limit) =>
      puzzles.filter((p) => !exclude.has(p.id)).slice(0, limit),
  };
}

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

describe('Binary FSRS Queue & Backup Security', () => {
  it('logs Fail immediately without re-queueing in-session and advances directly to next puzzle', async () => {
    await clearDb();
    const q = new SessionQueue();
    await q.init(makeMockPack());

    const first = await q.next();
    expect(first).not.toBeNull();

    const failNow = new Date('2026-12-28T10:00:00.000Z');
    const { reQueuedAt } = await q.recordOutcome({
      puzzle: first!.record,
      outcome: 'fail',
      durationMs: 4200,
      now: failNow,
    });
    expect(reQueuedAt).toBeNull();

    // Subsequent puzzles in this session should not be forced retries of the failed puzzle
    const p1 = await q.next();
    const p2 = await q.next();
    const p3 = await q.next();
    expect(p1?.record.id).not.toBe(first!.record.id);
    expect(p2?.record.id).not.toBe(first!.record.id);
    expect(p3?.record.id).not.toBe(first!.record.id);

    const logs = (await getAllLogs()).filter((l) => l.puzzleId === first!.record.id);
    expect(logs.length).toBe(1);
    expect(logs[0].rating).toBe(1); // Again / Fail
  });

  it('seeds pgn_import blunders due immediately with ZERO synthetic fsrs_logs rows', async () => {
    await clearDb();
    const blunder: PgnImportBlunderRecord = {
      source: 'pgn_import',
      id: 'pgn_seed1',
      playerColor: 'w',
      themes: ['blunder', 'pgn_import'],
      fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1',
      blunderMoveUci: 'g1f1',
      solutionMoves: ['a1a8'],
      evalBeforeCp: 1000,
      evalAfterCp: 0,
      winPctDrop: 47.5,
    };

    const card = await createDueImportedCard(blunder.id, new Date('2026-12-28T12:00:00.000Z'));
    await seedImportedBlunder(blunder, card);

    const cards = await getAllCards();
    const logs = await getAllLogs();
    expect(cards.length).toBe(1);
    expect(cards[0].puzzleId).toBe('pgn_seed1');
    expect(cards[0].reps).toBe(0);
    expect(logs.length).toBe(0); // CRITICAL: no synthetic Rating.Again!
  });

  it('strips apiKey and prototype-pollution keys and rejects >5 MiB backup JSON', async () => {
    await clearDb();
    const json = await exportBackupJson();
    expect(json).not.toContain('apiKey');

    const malicious = JSON.stringify({
      format: 'chessapp-fsrs-backup',
      version: 1,
      exportedAt: Date.now(),
      apiKey: 'AIza-secret-should-be-stripped',
      __proto__: { polluted: true },
      fsrs_cards: [],
      fsrs_logs: [],
      imported_puzzles: [],
      userRatingEstimate: 1100,
    });

    const imported = await importBackupJson(malicious);
    expect(imported.cardsImported).toBe(0);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    const oversized = 'x'.repeat(5 * 1024 * 1024 + 10);
    await expect(importBackupJson(oversized)).rejects.toThrow(/5 MiB/);
  });
});
