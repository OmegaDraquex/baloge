import type { PuzzleRecord } from '../core/types.ts';
import type { StoredFsrsCard } from '../puzzles/store.ts';
import { CORE_MOTIFS } from '../puzzles/themeManifest.ts';
import type { BinaryOutcome } from './scheduler.ts';

export type FlowSlotKind = 'warmup' | 'softball' | 'breather' | 'normal';

export const WARMUP_COUNT = 2;
export const HEAVY_STREAK_LIMIT = 2;
export const MOTIF_COOLDOWN = 3;
export const MOTIF_WINDOW = 15;
export const MOTIF_MAX_IN_WINDOW = 3;

const CORE_MOTIF_SET = new Set<string>(CORE_MOTIFS);
const GENERIC_THEMES = new Set<string>([
  'short',
  'long',
  'veryLong',
  'oneMove',
  'middlegame',
  'opening',
  'advantage',
  'crushing',
  'equality',
  'master',
  'masterVsMaster',
  'superGM',
  'pgn_import',
  'game_blunder',
]);

/**
 * Extract the primary tactical motif used by the rolling diversity filter.
 */
export function getPrimaryMotif(record: PuzzleRecord): string {
  for (const theme of record.themes) {
    if (CORE_MOTIF_SET.has(theme)) return theme;
  }
  if (record.source === 'pgn_import') {
    return record.missedMate || record.themes.includes('mate') ? 'mate' : 'blunder';
  }
  for (const theme of record.themes) {
    if (!GENERIC_THEMES.has(theme)) return theme;
  }
  return record.themes[0] ?? 'tactics';
}

/**
 * Number of moves the player must find to solve the puzzle.
 */
export function getPlayerMoveCount(record: PuzzleRecord): number {
  if (record.source === 'lichess') {
    return Math.max(1, Math.floor(record.moves.length / 2));
  }
  return Math.max(1, Math.ceil(record.solutionMoves.length / 2));
}

/**
 * Short 1-2 move tactical pattern puzzle suitable for warmups, softballs, and breathers.
 */
export function isShortPatternPuzzle(record: PuzzleRecord): boolean {
  return getPlayerMoveCount(record) <= 2;
}

/**
 * Heavy calculation puzzle: 3+ player moves, high rating above estimate,
 * or a multi-move personal blunder.
 */
export function isHeavyPuzzle(record: PuzzleRecord, ratingEstimate: number): boolean {
  const playerMoves = getPlayerMoveCount(record);
  if (playerMoves >= 3) return true;
  if (record.source === 'pgn_import' && playerMoves >= 2) return true;
  if (record.rating !== undefined && record.rating > ratingEstimate + 80) return true;
  return false;
}

/**
 * Comfort puzzle: short 1-2 move pattern that is either an already-solved clean review
 * card (reps >= 1, lapses === 0) or a fresh puzzle well below the user's current rating.
 */
export function isComfortPuzzle(
  record: PuzzleRecord,
  ratingEstimate: number,
  card?: StoredFsrsCard,
): boolean {
  if (!isShortPatternPuzzle(record)) return false;
  if (card) {
    if (card.reps < 1 || card.lapses > 0) return false;
    return record.rating === undefined || record.rating <= ratingEstimate + 50;
  }
  return record.rating === undefined || record.rating <= ratingEstimate - 100;
}

/**
 * Invisible anti-burnout pacing state machine for puzzle sessions:
 * - Cold-launch 2-puzzle warmup (comfort wins)
 * - Anti-tilt softballs (1 after a miss, escalating to 2 on consecutive misses)
 * - Invisible anti-grind cadence (1 short pattern breather after 2 consecutive heavy puzzles)
 * - Rolling motif diversity (3-puzzle cooldown, <= 3 appearances per 15-puzzle window)
 */
export class SessionFlowDirector {
  private servedCount = 0;
  private softballsRemaining = 0;
  private consecutiveFails = 0;
  private consecutiveHeavy = 0;
  private recentMotifs: string[] = [];

  public nextSlotKind(): FlowSlotKind {
    if (this.servedCount < WARMUP_COUNT) return 'warmup';
    if (this.softballsRemaining > 0) return 'softball';
    if (this.consecutiveHeavy >= HEAVY_STREAK_LIMIT) return 'breather';
    return 'normal';
  }

  public getServedCount(): number {
    return this.servedCount;
  }

  public getSoftballsRemaining(): number {
    return this.softballsRemaining;
  }

  public getConsecutiveHeavy(): number {
    return this.consecutiveHeavy;
  }

  public getRecentMotifs(): readonly string[] {
    return this.recentMotifs;
  }

  /**
   * Returns true if serving `record` respects both the 3-puzzle motif cooldown
   * and the max-3-in-15-puzzles rolling motif cap.
   */
  public passesDiversity(record: PuzzleRecord): boolean {
    const motif = getPrimaryMotif(record);
    const cooldownSlice = this.recentMotifs.slice(-MOTIF_COOLDOWN);
    if (cooldownSlice.includes(motif)) return false;

    let count = 0;
    for (const m of this.recentMotifs) {
      if (m === motif) count++;
    }
    return count < MOTIF_MAX_IN_WINDOW;
  }

  /**
   * Lower score = more diverse candidate. Used as a soft ranker so small pools
   * still degrade gracefully instead of stalling.
   */
  public motifPenalty(motif: string): number {
    let penalty = 0;
    const cooldownSlice = this.recentMotifs.slice(-MOTIF_COOLDOWN);
    const lastIdx = cooldownSlice.lastIndexOf(motif);
    if (lastIdx !== -1) {
      // Stronger penalty the more recently the motif appeared
      penalty += 100 + (lastIdx + 1) * 15;
    }

    let count = 0;
    for (const m of this.recentMotifs) {
      if (m === motif) count++;
    }
    if (count >= MOTIF_MAX_IN_WINDOW) {
      penalty += 60;
    }
    penalty += count * 8;
    return penalty;
  }

  public pickBestCandidate<T>(
    items: readonly T[],
    getRecord: (item: T) => PuzzleRecord,
    baseScore?: (item: T) => number,
  ): T | null {
    if (items.length === 0) return null;
    let best: T = items[0];
    let bestScore = Number.POSITIVE_INFINITY;

    for (const item of items) {
      const rec = getRecord(item);
      const score = this.motifPenalty(getPrimaryMotif(rec)) + (baseScore ? baseScore(item) : 0);
      if (score < bestScore) {
        bestScore = score;
        best = item;
      }
    }
    return best;
  }

  public recordServed(
    record: PuzzleRecord,
    slotKind: FlowSlotKind,
    ratingEstimate: number,
  ): void {
    this.servedCount += 1;

    if (slotKind === 'softball' && this.softballsRemaining > 0) {
      this.softballsRemaining -= 1;
    }

    if (slotKind === 'breather' || slotKind === 'warmup' || slotKind === 'softball') {
      this.consecutiveHeavy = isHeavyPuzzle(record, ratingEstimate) ? this.consecutiveHeavy + 1 : 0;
    } else {
      this.consecutiveHeavy = isHeavyPuzzle(record, ratingEstimate) ? this.consecutiveHeavy + 1 : 0;
    }

    const motif = getPrimaryMotif(record);
    this.recentMotifs.push(motif);
    if (this.recentMotifs.length > MOTIF_WINDOW) {
      this.recentMotifs.shift();
    }
  }

  public recordOutcome(outcome: BinaryOutcome): void {
    if (outcome === 'fail') {
      this.consecutiveFails += 1;
      const targetSoftballs = this.consecutiveFails >= 2 ? 2 : 1;
      this.softballsRemaining = Math.max(this.softballsRemaining, targetSoftballs);
    } else {
      this.consecutiveFails = 0;
    }
  }
}
