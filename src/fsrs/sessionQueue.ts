import { type PuzzleRecord, isLegacyImportedBlunder } from '../core/types.ts';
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
import { type BinaryOutcome, gradeAttempt } from './scheduler.ts';

export interface QueueItem {
  puzzleId: string;
  source: 'lichess' | 'pgn_import';
  isRetry: boolean;
}

export class SessionQueue {
  private queue: QueueItem[] = [];
  private activeIds = new Set<string>();
  private seenInSession = new Set<string>();
  private pack: Lpz2Pack | null = null;
  private ratingEstimate = 1000;
  private dueCount = 0;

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
    return this.queue.length;
  }

  public enqueueImportedUrgent(puzzleIds: string[]): void {
    const newItems: QueueItem[] = [];
    for (const id of puzzleIds) {
      if (this.activeIds.has(id)) continue;
      newItems.push({ puzzleId: id, source: 'pgn_import', isRetry: false });
      this.activeIds.add(id);
    }
    if (newItems.length > 0) {
      this.queue.unshift(...newItems);
      this.dueCount += newItems.length;
    }
  }

  public async refill(minSize = 10): Promise<void> {
    const now = Date.now();
    const rawDueCards = await getDueCards(now);

    // Hold back unverified legacy personal blunders until background re-verification completes
    let dueCards = rawDueCards;
    if (rawDueCards.some((c) => c.source === 'pgn_import')) {
      const importedById = new Map((await getAllImportedPuzzles()).map((p) => [p.id, p]));
      dueCards = rawDueCards.filter((card) => {
        if (card.source !== 'pgn_import') return true;
        const rec = importedById.get(card.puzzleId);
        return Boolean(rec && !isLegacyImportedBlunder(rec));
      });
    }

    // Prioritize pgn_import due cards first, then lichess due cards sorted oldest-due first
    dueCards.sort((a, b) => {
      if (a.source !== b.source) return a.source === 'pgn_import' ? -1 : 1;
      return a.dueAt - b.dueAt;
    });

    this.dueCount = dueCards.length;

    for (const card of dueCards) {
      if (this.queue.length >= minSize * 2) break;
      if (this.activeIds.has(card.puzzleId)) continue;
      this.queue.push({
        puzzleId: card.puzzleId,
        source: card.source,
        isRetry: false,
      });
      this.activeIds.add(card.puzzleId);
    }

    // Top up with fresh Lichess puzzles near user's running rating estimate
    if (this.pack && this.queue.length < minSize) {
      const needed = minSize - this.queue.length;
      const exclude = new Set<string>([...this.activeIds, ...this.seenInSession]);
      const fresh = this.pack.sampleNearRating(this.ratingEstimate, exclude, needed);
      for (const rec of fresh) {
        this.queue.push({ puzzleId: rec.id, source: 'lichess', isRetry: false });
        this.activeIds.add(rec.id);
      }
      // If we exhausted a tiny fixture pack, allow cycling cleanly
      if (this.queue.length === 0 && this.pack.count > 0) {
        this.seenInSession.clear();
        const recycled = this.pack.sampleNearRating(this.ratingEstimate, this.activeIds, needed);
        for (const rec of recycled) {
          this.queue.push({ puzzleId: rec.id, source: 'lichess', isRetry: false });
          this.activeIds.add(rec.id);
        }
      }
    }
  }

  public async next(): Promise<{ item: QueueItem; record: PuzzleRecord } | null> {
    while (true) {
      if (this.queue.length < 4) {
        await this.refill();
      }
      const item = this.queue.shift();
      if (!item) return null;
      this.activeIds.delete(item.puzzleId);
      const record = await this.hydrateRecord(item);
      if (record) {
        this.seenInSession.add(item.puzzleId);
        return { item, record };
      }
    }
  }

  private async hydrateRecord(item: QueueItem): Promise<PuzzleRecord | null> {
    if (item.source === 'pgn_import') {
      const imp = await getImportedPuzzle(item.puzzleId);
      if (!imp || isLegacyImportedBlunder(imp)) return null;
      return imp;
    }
    return this.pack?.getById(item.puzzleId) ?? null;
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

    // Subtle internal rating drift to serve appropriately challenging fresh puzzles
    const puzzleRating = params.puzzle.rating ?? this.ratingEstimate;
    const expected = 1 / (1 + Math.pow(10, (puzzleRating - this.ratingEstimate) / 400));
    const actual = params.outcome === 'pass' ? 1 : 0;
    this.ratingEstimate = Math.max(400, Math.min(2800, this.ratingEstimate + 18 * (actual - expected)));
    await setMeta('user_rating_estimate', Math.round(this.ratingEstimate));

    const updatedDue = await getDueCards(now.getTime());
    this.dueCount = updatedDue.length;

    return { card, reQueuedAt: null };
  }
}
