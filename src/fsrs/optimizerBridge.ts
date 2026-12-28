import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  type StoredFsrsLog,
  getAllLogs,
  getMeta,
  saveFsrsParams,
  setMeta,
} from '../puzzles/store.ts';
import { isValidFsrs7Weights, resetSchedulerCache } from './scheduler.ts';

export const OPT_FIRST_RUN_REVIEWS = 200;
export const OPT_SUBSEQUENT_REVIEWS = 100;
export const OPT_MIN_DAYS_ELAPSED = 14;
export const OPT_MIN_REVIEWS_WITH_TIME = 30;
const DAY_MS = 86_400_000;
const OPT_META_KEY = 'fsrs_opt_last_attempt';

interface NativeFsrsOptimizerPlugin {
  isAvailable(): Promise<{ available: boolean; path?: string }>;
  optimize(options: {
    payloadJson: string;
    timeoutMs?: number;
  }): Promise<{ outputJson: string }>;
}

const FsrsOptimizer = registerPlugin<NativeFsrsOptimizerPlugin>('FsrsOptimizer');

export interface OptimizerAttemptMeta {
  lastAttemptAt: number;
  lastAttemptReviewCount: number;
}

export interface TrainingReview {
  rating: 1 | 3;
  delta_t: number; // Fractional days (0 on a card's first review)
}

export interface TrainingItem {
  reviews: TrainingReview[];
}

export interface TrainingDataset {
  items: TrainingItem[];
  cardIds: number[];
}

export interface NativeOptimizerResult {
  ok: boolean;
  weights?: number[];
  baseline_log_loss?: number;
  new_log_loss?: number;
  improved?: boolean;
  item_count?: number;
  error?: string;
}

export function shouldTriggerOptimization(params: {
  totalLogs: number;
  lastAttemptReviewCount: number;
  lastAttemptAt: number;
  nowMs: number;
}): boolean {
  const { totalLogs, lastAttemptReviewCount, lastAttemptAt, nowMs } = params;
  if (totalLogs < OPT_FIRST_RUN_REVIEWS) return false;
  if (lastAttemptReviewCount <= 0) return true;

  const deltaReviews = totalLogs - lastAttemptReviewCount;
  if (deltaReviews >= OPT_SUBSEQUENT_REVIEWS) return true;

  const elapsedMs = nowMs - lastAttemptAt;
  if (elapsedMs >= OPT_MIN_DAYS_ELAPSED * DAY_MS && deltaReviews >= OPT_MIN_REVIEWS_WITH_TIME) {
    return true;
  }

  return false;
}

/**
 * Group chronological real reviews by puzzleId into FSRS-7 prefix training items.
 * Fractional delta_t (days) is preserved cleanly; each card's initial review has delta_t = 0.
 */
export function buildTrainingItems(logs: readonly StoredFsrsLog[]): TrainingDataset {
  const sorted = [...logs].sort((a, b) => a.timestamp - b.timestamp);
  const cardIdMap = new Map<string, number>();
  const cardHistory = new Map<string, { reviews: TrainingReview[]; lastTs: number }>();

  const items: TrainingItem[] = [];
  const cardIds: number[] = [];
  let nextCardId = 1;

  for (const log of sorted) {
    let cid = cardIdMap.get(log.puzzleId);
    if (cid === undefined) {
      cid = nextCardId++;
      cardIdMap.set(log.puzzleId, cid);
    }

    let state = cardHistory.get(log.puzzleId);
    if (!state) {
      state = { reviews: [], lastTs: log.timestamp };
      cardHistory.set(log.puzzleId, state);
      state.reviews.push({ rating: log.rating, delta_t: 0 });
    } else {
      const deltaDays = Math.max(0, (log.timestamp - state.lastTs) / DAY_MS);
      state.lastTs = log.timestamp;
      state.reviews.push({ rating: log.rating, delta_t: deltaDays });
    }

    // Emit prefix item ending at each review with at least 1 prior review for prediction
    if (state.reviews.length >= 2) {
      items.push({ reviews: state.reviews.map((r) => ({ ...r })) });
      cardIds.push(cid);
    }
  }

  return { items, cardIds };
}

export function validateOptimizerOutput(outputJson: string): {
  valid: boolean;
  shouldAdopt: boolean;
  weights?: number[];
  logLoss?: number;
} {
  let parsed: NativeOptimizerResult;
  try {
    parsed = JSON.parse(outputJson) as NativeOptimizerResult;
  } catch {
    return { valid: false, shouldAdopt: false };
  }

  if (!parsed || parsed.ok !== true) {
    return { valid: false, shouldAdopt: false };
  }

  if (!isValidFsrs7Weights(parsed.weights)) {
    return { valid: false, shouldAdopt: false };
  }

  const base = parsed.baseline_log_loss;
  const next = parsed.new_log_loss;
  if (
    typeof base !== 'number' ||
    typeof next !== 'number' ||
    !Number.isFinite(base) ||
    !Number.isFinite(next)
  ) {
    return { valid: false, shouldAdopt: false };
  }

  const improved = parsed.improved === true && next < base;
  return {
    valid: true,
    shouldAdopt: improved,
    weights: parsed.weights,
    logLoss: next,
  };
}

let inFlight = false;

export interface TriggerOptions {
  nowMs?: number;
  forceNativeCheck?: boolean;
  nativeOverride?: NativeFsrsOptimizerPlugin;
}

/**
 * Silently checks whether FSRS-7 auto-reoptimization is due and runs the isolated
 * native Android Rust binary (libfsrs_opt.so) in the background when available.
 * Never touches UI, never reschedules existing cards, and gracefully skips on Web.
 */
export async function maybeTriggerAutoOptimization(options?: TriggerOptions): Promise<{
  status: 'skipped' | 'adopted' | 'rejected';
}> {
  if (inFlight) return { status: 'skipped' };

  const plugin = options?.nativeOverride ?? FsrsOptimizer;
  if (!options?.nativeOverride) {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
      return { status: 'skipped' };
    }
  }

  inFlight = true;
  try {
    const avail = await plugin.isAvailable();
    if (!avail?.available) return { status: 'skipped' };

    const nowMs = options?.nowMs ?? Date.now();
    const [logs, lastAttempt] = await Promise.all([
      getAllLogs(),
      getMeta<OptimizerAttemptMeta>(OPT_META_KEY, {
        lastAttemptAt: 0,
        lastAttemptReviewCount: 0,
      }),
    ]);

    if (
      !shouldTriggerOptimization({
        totalLogs: logs.length,
        lastAttemptReviewCount: lastAttempt.lastAttemptReviewCount,
        lastAttemptAt: lastAttempt.lastAttemptAt,
        nowMs,
      })
    ) {
      return { status: 'skipped' };
    }

    const dataset = buildTrainingItems(logs);
    if (dataset.items.length < 64) {
      // Not enough multi-review card prefixes yet; record attempt so we don't spin every puzzle
      await setMeta(OPT_META_KEY, {
        lastAttemptAt: nowMs,
        lastAttemptReviewCount: logs.length,
      });
      return { status: 'skipped' };
    }

    const payloadJson = JSON.stringify({
      items: dataset.items,
      card_ids: dataset.cardIds,
      enable_short_term: true,
    });

    const { outputJson } = await plugin.optimize({
      payloadJson,
      timeoutMs: 60_000,
    });

    await setMeta(OPT_META_KEY, {
      lastAttemptAt: nowMs,
      lastAttemptReviewCount: logs.length,
    });

    const check = validateOptimizerOutput(outputJson);
    if (!check.shouldAdopt || !check.weights) {
      return { status: 'rejected' };
    }

    await saveFsrsParams({
      id: 'active',
      version: 'FSRS-7',
      weights: check.weights,
      lastOptimizedAt: nowMs,
      reviewCountAtOptimization: logs.length,
      logLoss: check.logLoss,
    });
    resetSchedulerCache();

    return { status: 'adopted' };
  } catch {
    return { status: 'skipped' };
  } finally {
    inFlight = false;
  }
}
