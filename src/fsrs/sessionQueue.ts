import {
  type LichessPuzzleRecord,
  type PuzzleRecord,
  isLegacyImportedBlunder,
} from '../core/types.ts';
import type { Lpz2Pack } from '../puzzles/lpz2Loader.ts';
import {
  type StoredFsrsCard,
  getAllImportedPuzzles,
  getCard,
  getDueCards,
  getFsrsParams,
  getImportedPuzzle,
  getMeta,
  saveCardAndLog,
  setMeta,
} from '../puzzles/store.ts';
import {
  type FlowSlotKind,
  SessionFlowDirector,
  isComfortPuzzle,
  isHeavyPuzzle,
  isShortPatternPuzzle,
} from './flowDirector.ts';
import { type BinaryOutcome, gradeAttempt } from './scheduler.ts';

export interface QueueItem {
  puzzleId: string;
  source: 'lichess' | 'pgn_import';
  isRetry: boolean;
}

export interface NextPuzzleResult {
  item: QueueItem;
  record: PuzzleRecord;
  isRedemption: boolean;
  slotKind: FlowSlotKind;
}

interface HydratedDueCard {
  card: StoredFsrsCard;
  record: PuzzleRecord;
}

export class SessionQueue {
  private urgentQueue: QueueItem[] = [];
  private urgentIds = new Set<string>();
  private seenInSession = new Set<string>();
  private pack: Lpz2Pack | null = null;
  private ratingEstimate = 1000;
  private dueCount = 0;
  private readonly flow = new SessionFlowDirector();

  public async init(pack: Lpz2Pack | null): Promise<void> {
    this.pack = pack;
    this.ratingEstimate = await getMeta<number>('user_rating_estimate', 1000);
    await this.refill();
  }

  public setPack(pack: Lpz2Pack | null): void {
    this.pack = pack;
  }

  public getDueCount(): number {
    return this.dueCount;
  }

  public getPendingQueueLength(): number {
    return this.urgentQueue.length;
  }

  public getFlowDirector(): SessionFlowDirector {
    return this.flow;
  }

  /**
   * Immediately prioritize blunders explicitly imported by the user via the PGN modal.
   */
  public enqueueImportedUrgent(puzzleIds: string[]): void {
    const newItems: QueueItem[] = [];
    for (const id of puzzleIds) {
      if (this.urgentIds.has(id)) continue;
      newItems.push({ puzzleId: id, source: 'pgn_import', isRetry: false });
      this.urgentIds.add(id);
    }
    if (newItems.length > 0) {
      this.urgentQueue.unshift(...newItems);
      this.dueCount += newItems.length;
    }
  }

  public async refill(): Promise<void> {
    const playable = await this.loadPlayableDueCards(Date.now());
    this.dueCount = playable.length;
  }

  private async loadPlayableDueCards(nowMs: number): Promise<HydratedDueCard[]> {
    const rawDueCards = await getDueCards(nowMs);
    if (rawDueCards.length === 0) return [];

    const hasImported = rawDueCards.some((c) => c.source === 'pgn_import');
    const importedById = hasImported
      ? new Map((await getAllImportedPuzzles()).map((p) => [p.id, p]))
      : null;

    const result: HydratedDueCard[] = [];
    for (const card of rawDueCards) {
      if (card.source === 'pgn_import') {
        const rec = importedById?.get(card.puzzleId);
        // Hold back unverified legacy personal blunders until background re-verification finishes
        if (!rec || isLegacyImportedBlunder(rec)) continue;
        result.push({ card, record: rec });
      } else {
        const rec = this.pack?.getById(card.puzzleId);
        if (!rec) continue;
        result.push({ card, record: rec });
      }
    }

    // Stable base ordering: personal blunders first, then oldest-due Lichess cards
    result.sort((a, b) => {
      if (a.card.source !== b.card.source) {
        return a.card.source === 'pgn_import' ? -1 : 1;
      }
      return a.card.dueAt - b.card.dueAt;
    });

    return result;
  }

  private sampleFromPack(
    targetRating: number,
    filter?: (rec: LichessPuzzleRecord) => boolean,
  ): LichessPuzzleRecord | null {
    if (!this.pack || this.pack.count === 0) return null;

    // Sample a small candidate batch and let the diversity ranker pick the best one
    const candidates = this.pack.sampleNearRating(
      targetRating,
      this.seenInSession,
      6,
      filter,
    );
    if (candidates.length > 0) {
      return this.flow.pickBestCandidate(candidates, (r) => r);
    }
    return null;
  }

  private sampleComfortFromPack(targetOffset: number): LichessPuzzleRecord | null {
    const comfortTarget = Math.max(400, this.ratingEstimate - targetOffset);
    // 1. Short + diverse near comfort rating
    let picked = this.sampleFromPack(
      comfortTarget,
      (r) => isShortPatternPuzzle(r) && this.flow.passesDiversity(r),
    );
    if (picked) return picked;

    // 2. Short near comfort rating (relax diversity)
    picked = this.sampleFromPack(comfortTarget, (r) => isShortPatternPuzzle(r));
    if (picked) return picked;

    // 3. Any unseen puzzle near comfort rating
    return this.sampleFromPack(comfortTarget);
  }

  private sampleNormalFromPack(): LichessPuzzleRecord | null {
    // 1. Diverse puzzle near current rating estimate
    let picked = this.sampleFromPack(this.ratingEstimate, (r) => this.flow.passesDiversity(r));
    if (picked) return picked;

    // 2. Unfiltered puzzle near current rating estimate
    picked = this.sampleFromPack(this.ratingEstimate);
    if (picked) return picked;

    // 3. Recycle tiny fixture packs cleanly if exhausted
    if (this.pack && this.pack.count > 0 && this.seenInSession.size > 0) {
      this.seenInSession.clear();
      picked = this.sampleFromPack(this.ratingEstimate, (r) => this.flow.passesDiversity(r));
      if (picked) return picked;
      return this.sampleFromPack(this.ratingEstimate);
    }
    return null;
  }

  private async hydrateUrgentItem(item: QueueItem): Promise<HydratedDueCard | null> {
    if (item.source === 'pgn_import') {
      const imp = await getImportedPuzzle(item.puzzleId);
      if (!imp || isLegacyImportedBlunder(imp)) return null;
      const card = await getCard(item.puzzleId);
      return {
        record: imp,
        card:
          card ??
          ({
            puzzleId: imp.id,
            source: 'pgn_import',
            dueAt: Date.now(),
            lastReviewAt: null,
            reps: 0,
            lapses: 0,
            state: 0,
            learningStep: 0,
            scheduledDays: 0,
            stability: 0,
            difficulty: 0,
            rawCard: {},
          } satisfies StoredFsrsCard),
      };
    }
    const rec = this.pack?.getById(item.puzzleId);
    if (!rec) return null;
    const card = await getCard(item.puzzleId);
    if (!card) return null;
    return { card, record: rec };
  }

  public async next(): Promise<NextPuzzleResult | null> {
    // 1. Explicitly imported urgent puzzles (manual PGN import modal) surface right away
    while (this.urgentQueue.length > 0) {
      const urgent = this.urgentQueue.shift()!;
      this.urgentIds.delete(urgent.puzzleId);
      const hydrated = await this.hydrateUrgentItem(urgent);
      if (!hydrated) continue;
      this.seenInSession.add(hydrated.record.id);
      this.flow.recordServed(hydrated.record, 'normal', this.ratingEstimate);
      return {
        item: urgent,
        record: hydrated.record,
        isRedemption: hydrated.card.lapses > 0,
        slotKind: 'normal',
      };
    }

    const now = Date.now();
    const allDue = await this.loadPlayableDueCards(now);
    this.dueCount = allDue.length;
    const unseenDue = allDue.filter((d) => !this.seenInSession.has(d.record.id));
    const slotKind = this.flow.nextSlotKind();

    let chosenRecord: PuzzleRecord | null = null;
    let chosenCard: StoredFsrsCard | undefined;

    if (slotKind === 'warmup' || slotKind === 'softball') {
      // Prefer already-solved clean short due reviews
      const comfortDue = unseenDue.filter((d) =>
        isComfortPuzzle(d.record, this.ratingEstimate, d.card),
      );
      if (comfortDue.length > 0) {
        const picked = this.flow.pickBestCandidate(
          comfortDue,
          (d) => d.record,
          (d) => d.card.difficulty * 2,
        );
        if (picked) {
          chosenRecord = picked.record;
          chosenCard = picked.card;
        }
      }

      if (!chosenRecord) {
        const freshComfort = this.sampleComfortFromPack(200);
        if (freshComfort) {
          chosenRecord = freshComfort;
        }
      }

      // Graceful fallback if pack is unavailable (e.g. offline blunder-only pack)
      if (!chosenRecord && unseenDue.length > 0) {
        const picked = this.flow.pickBestCandidate(
          unseenDue,
          (d) => d.record,
          (d) => (isShortPatternPuzzle(d.record) ? 0 : 80) + d.card.difficulty * 3,
        );
        if (picked) {
          chosenRecord = picked.record;
          chosenCard = picked.card;
        }
      }
    } else if (slotKind === 'breather') {
      // After 2 heavy puzzles, serve a crisp 1-2 move tactical pattern breather
      const shortDue = unseenDue.filter(
        (d) => isShortPatternPuzzle(d.record) && !isHeavyPuzzle(d.record, this.ratingEstimate),
      );
      if (shortDue.length > 0) {
        const picked = this.flow.pickBestCandidate(
          shortDue,
          (d) => d.record,
          (d) => (d.card.source === 'pgn_import' ? -20 : 0),
        );
        if (picked) {
          chosenRecord = picked.record;
          chosenCard = picked.card;
        }
      }

      if (!chosenRecord) {
        const freshBreather = this.sampleComfortFromPack(120);
        if (freshBreather) {
          chosenRecord = freshBreather;
        }
      }
    }

    // Normal flow (or fallback from breather when no short puzzle exists)
    if (!chosenRecord) {
      if (unseenDue.length > 0) {
        const picked = this.flow.pickBestCandidate(unseenDue, (d) => d.record, (d) => {
          // Prioritize verified personal blunders first, then oldest-due Lichess cards
          const sourceBias = d.card.source === 'pgn_import' ? -500 : 0;
          const ageHours = Math.max(0, (now - d.card.dueAt) / 3_600_000);
          const overdueBonus = -Math.min(40, ageHours * 0.5);
          return sourceBias + overdueBonus;
        });
        if (picked) {
          chosenRecord = picked.record;
          chosenCard = picked.card;
        }
      }

      if (!chosenRecord) {
        const fresh = this.sampleNormalFromPack();
        if (fresh) {
          chosenRecord = fresh;
        }
      }
    }

    if (!chosenRecord) return null;

    this.seenInSession.add(chosenRecord.id);
    this.flow.recordServed(chosenRecord, slotKind, this.ratingEstimate);

    return {
      item: {
        puzzleId: chosenRecord.id,
        source: chosenRecord.source,
        isRetry: false,
      },
      record: chosenRecord,
      isRedemption: Boolean(chosenCard && chosenCard.lapses > 0),
      slotKind,
    };
  }

  /**
   * Record a binary FSRS-7 outcome immediately in IndexedDB.
   * Failed puzzles are logged as Again (1) and advance directly without in-session retry re-queueing.
   */
  public async recordOutcome(params: {
    puzzle: PuzzleRecord;
    outcome: BinaryOutcome;
    durationMs: number;
    now?: Date;
  }): Promise<{ card: StoredFsrsCard; reQueuedAt: null }> {
    const now = params.now ?? new Date();
    const [existingCard, fsrsParams] = await Promise.all([
      getCard(params.puzzle.id),
      getFsrsParams(),
    ]);

    const { card, log } = await gradeAttempt({
      puzzleId: params.puzzle.id,
      source: params.puzzle.source,
      existingCard,
      outcome: params.outcome,
      now,
      durationMs: params.durationMs,
      params: fsrsParams,
    });

    await saveCardAndLog(card, log);

    // Update anti-tilt flow state
    this.flow.recordOutcome(params.outcome);

    // Subtle internal rating drift to serve appropriately challenging fresh puzzles
    const puzzleRating = params.puzzle.rating ?? this.ratingEstimate;
    const expected = 1 / (1 + Math.pow(10, (puzzleRating - this.ratingEstimate) / 400));
    const actual = params.outcome === 'pass' ? 1 : 0;
    this.ratingEstimate = Math.max(
      400,
      Math.min(2800, this.ratingEstimate + 18 * (actual - expected)),
    );
    await setMeta('user_rating_estimate', Math.round(this.ratingEstimate));

    const playableDue = await this.loadPlayableDueCards(now.getTime());
    this.dueCount = playableDue.length;

    return { card, reQueuedAt: null };
  }
}
