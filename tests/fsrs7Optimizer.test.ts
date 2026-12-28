import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { FSRS7_DEFAULT_WEIGHTS } from 'ts-fsrs/models/fsrs-7';
import {
  buildTrainingItems,
  maybeTriggerAutoOptimization,
  shouldTriggerOptimization,
  validateOptimizerOutput,
} from '../src/fsrs/optimizerBridge.ts';
import {
  DESIRED_RETENTION,
  gradeAttempt,
  isValidFsrs7Weights,
  migrateLegacyCardsToFsrs7,
  resetSchedulerCache,
} from '../src/fsrs/scheduler.ts';
import {
  exportBackupJson,
  getAllCards,
  getCard,
  getFsrsParams,
  getStoreDb,
  importBackupJson,
  saveFsrsParams,
  type StoredFsrsCard,
  type StoredFsrsLog,
} from '../src/puzzles/store.ts';

async function clearDb() {
  resetSchedulerCache();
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

describe('FSRS-7 Scheduler, Migration & Silent Native Auto-Optimizer', () => {
  it('uses pure FSRS-7 dual-trace scheduling at 70% desired retention with stabilityFast and fractional intervals', async () => {
    await clearDb();
    expect(DESIRED_RETENTION).toBe(0.7);
    const now = new Date('2026-12-28T10:00:00.000Z');
    const r1 = await gradeAttempt({
      puzzleId: 'v7_1',
      source: 'lichess',
      outcome: 'fail',
      now,
      durationMs: 2500,
    });

    expect(typeof r1.card.stabilityFast).toBe('number');
    expect(r1.card.stabilityFast!).toBeGreaterThan(0);
    expect(r1.card.stability).toBeGreaterThan(0);
    expect(r1.card.scheduledDays).toBeGreaterThan(0);
    expect(r1.card.scheduledDays).toBeLessThan(1); // Intrinsic fractional sub-day interval
    expect(r1.log.rating).toBe(1);

    const r2 = await gradeAttempt({
      puzzleId: 'v7_1',
      source: 'lichess',
      existingCard: r1.card,
      outcome: 'pass',
      now: new Date(now.getTime() + 3 * 60_000),
      durationMs: 1800,
    });
    expect(r2.card.stabilityFast!).toBeGreaterThan(r1.card.stabilityFast!);
    expect(r2.card.reps).toBe(2);
    expect(r2.log.rating).toBe(3);
  });

  it('migrates legacy FSRS-6 cards via chronological log replay and clears incompatible FSRS-6 weights', async () => {
    await clearDb();
    const db = await getStoreDb();
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    const t1 = Date.parse('2026-12-03T10:00:00.000Z');

    // Legacy FSRS-6 params (21 weights)
    await saveFsrsParams({
      id: 'active',
      version: 'FSRS-6',
      weights: Array(21).fill(0.5),
      lastOptimizedAt: t0,
      reviewCountAtOptimization: 400,
    });

    // Legacy FSRS-6 card missing stabilityFast
    const legacyCard: StoredFsrsCard = {
      puzzleId: 'leg_1',
      source: 'lichess',
      dueAt: t1,
      lastReviewAt: t0,
      reps: 2,
      lapses: 0,
      state: 1,
      learningStep: 1,
      scheduledDays: 1,
      stability: 0.4,
      difficulty: 6.2,
      rawCard: { stability: 0.4, difficulty: 6.2, state: 1, dueAt: new Date(t1).toISOString() },
    };
    await db.put('fsrs_cards', legacyCard);

    const logs: StoredFsrsLog[] = [
      { puzzleId: 'leg_1', rating: 1, state: 0, durationMs: 2000, timestamp: t0, source: 'lichess' },
      { puzzleId: 'leg_1', rating: 3, state: 1, durationMs: 1500, timestamp: t1, source: 'lichess' },
    ];
    for (const l of logs) await db.add('fsrs_logs', l);

    const res = await migrateLegacyCardsToFsrs7();
    expect(res.migratedCount).toBe(1);
    expect(res.clearedLegacyParams).toBe(true);
    expect(await getFsrsParams()).toBeUndefined();

    const upgraded = await getCard('leg_1');
    expect(typeof upgraded?.stabilityFast).toBe('number');
    expect(upgraded!.stabilityFast!).toBeGreaterThan(0);
    expect(upgraded!.reps).toBe(2);

    // Second run is a no-op
    const second = await migrateLegacyCardsToFsrs7();
    expect(second.migratedCount).toBe(0);
  });

  it('enforces exact auto-reoptimization trigger boundaries (200 first, +100 reviews OR +14d w/ +30)', () => {
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    const day = 86_400_000;

    // First run threshold: 200
    expect(shouldTriggerOptimization({ totalLogs: 199, lastAttemptReviewCount: 0, lastAttemptAt: 0, nowMs: t0 })).toBe(false);
    expect(shouldTriggerOptimization({ totalLogs: 200, lastAttemptReviewCount: 0, lastAttemptAt: 0, nowMs: t0 })).toBe(true);

    // Review-count trigger: +100
    expect(shouldTriggerOptimization({ totalLogs: 299, lastAttemptReviewCount: 200, lastAttemptAt: t0, nowMs: t0 + day })).toBe(false);
    expect(shouldTriggerOptimization({ totalLogs: 300, lastAttemptReviewCount: 200, lastAttemptAt: t0, nowMs: t0 + day })).toBe(true);

    // Time + minimum review trigger: 14d AND +30
    expect(shouldTriggerOptimization({ totalLogs: 229, lastAttemptReviewCount: 200, lastAttemptAt: t0, nowMs: t0 + 14 * day })).toBe(false);
    expect(shouldTriggerOptimization({ totalLogs: 230, lastAttemptReviewCount: 200, lastAttemptAt: t0, nowMs: t0 + 13 * day })).toBe(false);
    expect(shouldTriggerOptimization({ totalLogs: 230, lastAttemptReviewCount: 200, lastAttemptAt: t0, nowMs: t0 + 14 * day })).toBe(true);
  });

  it('builds chronological fractional-day FSRS-7 training items grouped by puzzleId', () => {
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    const halfDay = 43_200_000;
    const dataset = buildTrainingItems([
      { puzzleId: 'a', rating: 3, state: 1, durationMs: 1000, timestamp: t0 + halfDay, source: 'lichess' },
      { puzzleId: 'a', rating: 1, state: 0, durationMs: 1000, timestamp: t0, source: 'lichess' },
      { puzzleId: 'b', rating: 3, state: 0, durationMs: 1000, timestamp: t0, source: 'lichess' },
    ]);

    expect(dataset.items.length).toBe(1);
    expect(dataset.items[0].reviews).toEqual([
      { rating: 1, delta_t: 0 },
      { rating: 3, delta_t: 0.5 },
    ]);
    expect(dataset.cardIds.length).toBe(1);
  });

  it('validates candidate 34-weight vectors and rejects non-improving runs without overwriting fsrs_params', async () => {
    await clearDb();
    expect(isValidFsrs7Weights(FSRS7_DEFAULT_WEIGHTS)).toBe(true);
    expect(isValidFsrs7Weights([1, 2, 3])).toBe(false);

    const rejectedJson = JSON.stringify({
      ok: true,
      weights: FSRS7_DEFAULT_WEIGHTS,
      baseline_log_loss: 0.42,
      new_log_loss: 0.45,
      improved: false,
      item_count: 100,
    });
    expect(validateOptimizerOutput(rejectedJson).shouldAdopt).toBe(false);

    const acceptedJson = JSON.stringify({
      ok: true,
      weights: FSRS7_DEFAULT_WEIGHTS,
      baseline_log_loss: 0.45,
      new_log_loss: 0.41,
      improved: true,
      item_count: 100,
    });
    expect(validateOptimizerOutput(acceptedJson).shouldAdopt).toBe(true);

    // Seed 200 multi-review logs and simulate non-improving native response
    const db = await getStoreDb();
    const baseTs = Date.parse('2026-12-01T00:00:00.000Z');
    for (let i = 0; i < 100; i++) {
      await db.add('fsrs_logs', {
        puzzleId: `p_${i}`,
        rating: 1,
        state: 0,
        durationMs: 1000,
        timestamp: baseTs + i * 1000,
        source: 'lichess',
      });
      await db.add('fsrs_logs', {
        puzzleId: `p_${i}`,
        rating: 3,
        state: 1,
        durationMs: 1000,
        timestamp: baseTs + i * 1000 + 3600_000,
        source: 'lichess',
      });
    }

    const rejectedRun = await maybeTriggerAutoOptimization({
      nowMs: baseTs + 86_400_000,
      nativeOverride: {
        isAvailable: async () => ({ available: true }),
        optimize: async () => ({ outputJson: rejectedJson }),
      },
    });
    expect(rejectedRun.status).toBe('rejected');
    expect(await getFsrsParams()).toBeUndefined();

    // Immediate next check must NOT spin-retry because lastAttempt was recorded
    const secondRun = await maybeTriggerAutoOptimization({
      nowMs: baseTs + 86_400_000 + 1000,
      nativeOverride: {
        isAvailable: async () => ({ available: true }),
        optimize: async () => ({ outputJson: acceptedJson }),
      },
    });
    expect(secondRun.status).toBe('skipped');
  });

  it('round-trips stabilityFast and FSRS-7 fsrs_params through backup JSON export/import', async () => {
    await clearDb();
    const r = await gradeAttempt({
      puzzleId: 'bkp_1',
      source: 'lichess',
      outcome: 'pass',
      durationMs: 1200,
    });
    const db = await getStoreDb();
    await db.put('fsrs_cards', r.card);
    await saveFsrsParams({
      id: 'active',
      version: 'FSRS-7',
      weights: [...FSRS7_DEFAULT_WEIGHTS],
      lastOptimizedAt: Date.now(),
      reviewCountAtOptimization: 210,
      logLoss: 0.39,
    });

    const json = await exportBackupJson();
    await clearDb();
    await importBackupJson(json);

    const cards = await getAllCards();
    expect(cards.length).toBe(1);
    expect(cards[0].stabilityFast).toBeCloseTo(r.card.stabilityFast!, 6);
    const params = await getFsrsParams();
    expect(params?.version).toBe('FSRS-7');
    expect(params?.weights.length).toBe(34);
  });
});
