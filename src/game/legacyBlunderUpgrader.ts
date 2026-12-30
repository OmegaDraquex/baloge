import { isLegacyImportedBlunder } from '../core/types.ts';
import type { EngineCoordinator } from '../engine/coordinator.ts';
import { reverifyImportedBlunder } from '../engine/pgnAnalyzer.ts';
import { createDueImportedCard } from '../fsrs/scheduler.ts';
import {
  deleteImportedBlunder,
  getAllImportedPuzzles,
  getCard,
  upgradeImportedBlunder,
} from '../puzzles/store.ts';

export interface LegacyUpgradeSummary {
  checked: number;
  upgraded: number;
  resetCards: number;
  deleted: number;
}

/**
 * Silently re-verifies legacy personal blunders (missing `acceptedMovesByStep`) in the
 * background at `low` engine priority so Game mode and PGN imports are never blocked.
 *
 * - Valid puzzles are upgraded in place with deeper forcing lines & human-move ranking.
 * - FSRS-7 history is preserved when `solutionMoves[0]` is unchanged; reset to a fresh
 *   due card (reps=0, no synthetic log) only if the primary solution move changed.
 * - Puzzles that fail the starting or terminal soundness gate are deleted cleanly.
 * - Resumes safely across app restarts if interrupted mid-way.
 */
export class LegacyBlunderUpgrader {
  private coordinator: EngineCoordinator | null = null;
  private onBlunderReady: ((puzzleId: string) => void) | null = null;
  private running = false;
  private stopped = false;
  private abortController: AbortController | null = null;

  public configure(
    coordinator: EngineCoordinator,
    onBlunderReady: (puzzleId: string) => void,
  ): void {
    this.coordinator = coordinator;
    this.onBlunderReady = onBlunderReady;
    this.stopped = false;
  }

  public async kick(): Promise<LegacyUpgradeSummary> {
    const summary: LegacyUpgradeSummary = {
      checked: 0,
      upgraded: 0,
      resetCards: 0,
      deleted: 0,
    };
    if (this.running || this.stopped || !this.coordinator) return summary;

    this.running = true;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    try {
      const allImported = await getAllImportedPuzzles();
      const legacy = allImported.filter(isLegacyImportedBlunder);
      if (legacy.length === 0) return summary;

      const lowEngine = this.coordinator.scoped('low');

      for (const oldRec of legacy) {
        if (this.stopped || signal.aborted) break;

        try {
          const upgraded = await reverifyImportedBlunder({
            record: oldRec,
            engine: lowEngine,
            signal,
          });
          summary.checked += 1;

          if (!upgraded) {
            await deleteImportedBlunder(oldRec.id);
            summary.deleted += 1;
            continue;
          }

          const firstMoveChanged = upgraded.solutionMoves[0] !== oldRec.solutionMoves[0];
          if (firstMoveChanged) {
            const freshCard = await createDueImportedCard(upgraded.id, new Date());
            await upgradeImportedBlunder(upgraded, freshCard);
            summary.upgraded += 1;
            summary.resetCards += 1;
            this.onBlunderReady?.(upgraded.id);
          } else {
            await upgradeImportedBlunder(upgraded);
            summary.upgraded += 1;
            const existingCard = await getCard(upgraded.id);
            if (existingCard && existingCard.dueAt <= Date.now()) {
              this.onBlunderReady?.(upgraded.id);
            }
          }
        } catch {
          // Transient engine failure or cancellation: stop cleanly without deleting anything
          break;
        }
      }
    } finally {
      this.abortController = null;
      this.running = false;
    }

    return summary;
  }

  public stop(): void {
    this.stopped = true;
    this.abortController?.abort();
  }
}

export const legacyBlunderUpgrader = new LegacyBlunderUpgrader();
