import { DefaultScheduler, type DefaultSchedulerCard, Rating } from 'ts-fsrs';
import { checkFSRS7Parameters } from 'ts-fsrs/models/fsrs-7';
import {
  type StoredFsrsCard,
  type StoredFsrsLog,
  type StoredFsrsParams,
  deleteFsrsParams,
  getAllCards,
  getAllLogs,
  getFsrsParams,
  getMeta,
  putCardsBulk,
  setMeta,
} from '../puzzles/store.ts';

export type BinaryOutcome = 'pass' | 'fail';

export const DESIRED_RETENTION = 0.7;
const MIGRATION_META_KEY = 'fsrs_v7_migrated';

let cachedScheduler: DefaultScheduler<'FSRS-7'> | null = null;
let cachedWeightsKey = '';

export function isValidFsrs7Weights(weights: unknown): weights is number[] {
  if (!Array.isArray(weights) || weights.length !== 34) return false;
  if (!weights.every((v) => typeof v === 'number' && Number.isFinite(v))) return false;
  try {
    checkFSRS7Parameters(weights);
    return true;
  } catch {
    return false;
  }
}

async function getScheduler(params?: StoredFsrsParams): Promise<DefaultScheduler<'FSRS-7'>> {
  const usableWeights =
    params?.version === 'FSRS-7' && isValidFsrs7Weights(params.weights)
      ? params.weights
      : undefined;
  const weightsKey = usableWeights ? usableWeights.join(',') : 'default';

  if (cachedScheduler && cachedWeightsKey === weightsKey) {
    return cachedScheduler;
  }
  cachedScheduler = await DefaultScheduler({
    version: 'FSRS-7',
    desiredRetention: DESIRED_RETENTION,
    enableShortTerm: false,
    learningSteps: [],
    relearningSteps: [],
    allowModelOverride: true,
    enableFuzz: true,
    ...(usableWeights ? { weights: usableWeights } : {}),
  });
  cachedWeightsKey = weightsKey;
  return cachedScheduler;
}

export function resetSchedulerCache(): void {
  cachedScheduler = null;
  cachedWeightsKey = '';
}

function serializeCard(
  puzzleId: string,
  source: 'lichess' | 'pgn_import',
  card: DefaultSchedulerCard<'FSRS-7'>,
): StoredFsrsCard {
  const dueMs = card.dueAt instanceof Date ? card.dueAt.getTime() : Number(card.dueAt);
  const lastMs =
    card.lastReviewAt instanceof Date
      ? card.lastReviewAt.getTime()
      : card.lastReviewAt
        ? Number(card.lastReviewAt)
        : null;

  return {
    puzzleId,
    source,
    dueAt: dueMs,
    lastReviewAt: lastMs,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
    learningStep: card.learningStep,
    scheduledDays: card.scheduledDays,
    stability: card.stability,
    stabilityFast: card.stabilityFast,
    difficulty: card.difficulty,
    rawCard: {
      ...card,
      dueAt: new Date(dueMs).toISOString(),
      lastReviewAt: lastMs !== null ? new Date(lastMs).toISOString() : null,
    },
  };
}

function hydrateCard(stored: StoredFsrsCard): DefaultSchedulerCard<'FSRS-7'> {
  const raw = stored.rawCard;
  const stabilityFast =
    typeof raw['stabilityFast'] === 'number'
      ? raw['stabilityFast']
      : typeof stored.stabilityFast === 'number'
        ? stored.stabilityFast
        : stored.stability;

  return {
    stability: typeof raw['stability'] === 'number' ? raw['stability'] : stored.stability,
    stabilityFast,
    difficulty: typeof raw['difficulty'] === 'number' ? raw['difficulty'] : stored.difficulty,
    state: (typeof raw['state'] === 'number'
      ? raw['state']
      : stored.state) as DefaultSchedulerCard<'FSRS-7'>['state'],
    scheduleStatus: (typeof raw['scheduleStatus'] === 'string'
      ? raw['scheduleStatus']
      : 'new') as DefaultSchedulerCard<'FSRS-7'>['scheduleStatus'],
    dueAt: new Date(stored.dueAt),
    lastReviewAt: stored.lastReviewAt !== null ? new Date(stored.lastReviewAt) : null,
    cardId:
      typeof raw['cardId'] === 'string' || typeof raw['cardId'] === 'number'
        ? raw['cardId']
        : stored.puzzleId,
    reps: stored.reps,
    lapses: stored.lapses,
    scheduledDays: stored.scheduledDays,
    learningStep: stored.learningStep,
  };
}

/**
 * Create a due-now card for an imported PGN blunder.
 * Caller persists ONLY to fsrs_cards — NEVER writes a synthetic Rating.Again log!
 */
export async function createDueImportedCard(
  puzzleId: string,
  now: Date = new Date(),
  params?: StoredFsrsParams,
): Promise<StoredFsrsCard> {
  const scheduler = await getScheduler(params);
  const fresh = scheduler.newCard({ now, cardId: puzzleId });
  return serializeCard(puzzleId, 'pgn_import', fresh);
}

/**
 * Strictly binary FSRS-7 grading: Fail = Rating.Again (1), Pass = Rating.Good (3).
 * No Hard, no Easy, no manual overrides, no fixed 1m/10m learning steps.
 */
export async function gradeAttempt(input: {
  puzzleId: string;
  source: 'lichess' | 'pgn_import';
  existingCard?: StoredFsrsCard;
  outcome: BinaryOutcome;
  now?: Date;
  durationMs: number;
  params?: StoredFsrsParams;
}): Promise<{ card: StoredFsrsCard; log: StoredFsrsLog }> {
  const now = input.now ?? new Date();
  const scheduler = await getScheduler(input.params);
  const cardInput = input.existingCard
    ? hydrateCard(input.existingCard)
    : scheduler.newCard({ now, cardId: input.puzzleId });

  const grade = input.outcome === 'pass' ? Rating.Good : Rating.Again;
  const result = scheduler.review({
    card: cardInput,
    grade,
    now,
  });

  const storedCard = serializeCard(input.puzzleId, input.source, result.card);
  const revlog = result.revlog;

  const storedLog: StoredFsrsLog = {
    puzzleId: input.puzzleId,
    rating: grade === Rating.Good ? 3 : 1,
    state: revlog.state,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    timestamp: now.getTime(),
    source: input.source,
    rawRevlog: {
      ...revlog,
      dueAt: revlog.dueAt instanceof Date ? revlog.dueAt.toISOString() : revlog.dueAt,
      lastReviewAt:
        revlog.lastReviewAt instanceof Date
          ? revlog.lastReviewAt.toISOString()
          : revlog.lastReviewAt,
      reviewTime:
        revlog.reviewTime instanceof Date ? revlog.reviewTime.toISOString() : revlog.reviewTime,
    },
  };

  return { card: storedCard, log: storedLog };
}

/**
 * One-time history replay migration from legacy FSRS-6 cards to FSRS-7.
 * Clears incompatible FSRS-6 weights if present and replays each legacy card's
 * fsrs_logs chronologically through the default FSRS-7 dual-trace scheduler.
 */
export async function migrateLegacyCardsToFsrs7(force = false): Promise<{
  migratedCount: number;
  clearedLegacyParams: boolean;
}> {
  if (!force) {
    const done = await getMeta<boolean>(MIGRATION_META_KEY, false);
    if (done) {
      return { migratedCount: 0, clearedLegacyParams: false };
    }
  }

  let clearedLegacyParams = false;
  const currentParams = await getFsrsParams();
  if (currentParams && currentParams.version !== 'FSRS-7') {
    await deleteFsrsParams();
    resetSchedulerCache();
    clearedLegacyParams = true;
  }

  const [cards, logs] = await Promise.all([getAllCards(), getAllLogs()]);
  const legacyCards = cards.filter(
    (c) =>
      typeof c.stabilityFast !== 'number' &&
      typeof c.rawCard?.['stabilityFast'] !== 'number',
  );

  if (legacyCards.length === 0) {
    await setMeta(MIGRATION_META_KEY, true);
    return { migratedCount: 0, clearedLegacyParams };
  }

  const logsByPuzzle = new Map<string, StoredFsrsLog[]>();
  for (const log of logs) {
    let list = logsByPuzzle.get(log.puzzleId);
    if (!list) {
      list = [];
      logsByPuzzle.set(log.puzzleId, list);
    }
    list.push(log);
  }

  const scheduler = await getScheduler(undefined);
  const migrated: StoredFsrsCard[] = [];

  for (const legacy of legacyCards) {
    const history = (logsByPuzzle.get(legacy.puzzleId) ?? []).sort(
      (a, b) => a.timestamp - b.timestamp,
    );

    if (history.length === 0) {
      const fresh = scheduler.newCard({
        now: new Date(legacy.dueAt),
        cardId: legacy.puzzleId,
      });
      migrated.push(serializeCard(legacy.puzzleId, legacy.source, fresh));
      continue;
    }

    let card = scheduler.newCard({
      now: new Date(history[0].timestamp),
      cardId: legacy.puzzleId,
    });
    for (const entry of history) {
      const grade = entry.rating === 3 ? Rating.Good : Rating.Again;
      const reviewed = scheduler.review({
        card,
        grade,
        now: new Date(entry.timestamp),
      });
      card = reviewed.card;
    }
    migrated.push(serializeCard(legacy.puzzleId, legacy.source, card));
  }

  await putCardsBulk(migrated);
  await setMeta(MIGRATION_META_KEY, true);

  return { migratedCount: migrated.length, clearedLegacyParams };
}
