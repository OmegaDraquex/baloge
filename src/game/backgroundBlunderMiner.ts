import { Chess } from 'chess.js';
import { parseUciMove } from '../core/types.ts';
import type { EngineCoordinator } from '../engine/coordinator.ts';
import { analyzePgnForBlunders } from '../engine/pgnAnalyzer.ts';
import { createDueImportedCard } from '../fsrs/scheduler.ts';
import {
  bumpPendingBlunderAttempts,
  deletePendingBlunderGame,
  enqueuePendingBlunderGame,
  getGameRating,
  listPendingBlunderGames,
  seedImportedBlunder,
} from '../puzzles/store.ts';
import type { ActiveGameRecord } from './types.ts';

const MAX_ATTEMPTS = 3;

export function buildPgnFromActiveGame(game: ActiveGameRecord): string {
  const chess = new Chess();
  const whiteName = game.playerColor === 'w' ? 'You' : game.opponentEngine === 'allie' ? 'Allie 2.2' : 'Stockfish';
  const blackName = game.playerColor === 'b' ? 'You' : game.opponentEngine === 'allie' ? 'Allie 2.2' : 'Stockfish';
  const whiteElo = game.playerColor === 'w' ? game.playerEloAtStart : game.opponentElo;
  const blackElo = game.playerColor === 'b' ? game.playerEloAtStart : game.opponentElo;

  chess.setHeader('Event', 'Baloge Game');
  chess.setHeader('White', whiteName);
  chess.setHeader('Black', blackName);
  chess.setHeader('WhiteElo', String(whiteElo));
  chess.setHeader('BlackElo', String(blackElo));
  chess.setHeader('Result', game.result ?? '*');

  for (const uci of game.movesUci) {
    const parsed = parseUciMove(uci);
    if (!parsed) break;
    try {
      chess.move(parsed);
    } catch {
      break;
    }
  }
  return chess.pgn();
}

export class BackgroundBlunderMiner {
  private coordinator: EngineCoordinator | null = null;
  private onBlundersSeeded: ((ids: string[]) => void) | null = null;
  private running = false;
  private stopped = false;

  public configure(
    coordinator: EngineCoordinator,
    onBlundersSeeded: (ids: string[]) => void,
  ): void {
    this.coordinator = coordinator;
    this.onBlundersSeeded = onBlundersSeeded;
    this.stopped = false;
  }

  public async enqueueCompletedGame(game: ActiveGameRecord): Promise<void> {
    const validFlagged = (game.flaggedPlies ?? []).filter(
      (ply) => ply >= 0 && ply < game.movesUci.length,
    );
    // Mine games where the player played at least 2 moves OR flagged a position
    if (game.movesUci.length < 3 && validFlagged.length === 0) return;
    const pgn = buildPgnFromActiveGame(game);
    await enqueuePendingBlunderGame({
      gameId: game.gameId,
      pgn,
      playerColor: game.playerColor,
      opponentElo: game.opponentElo,
      flaggedPlies: validFlagged.length > 0 ? validFlagged : undefined,
      createdAt: Date.now(),
      attempts: 0,
    });
    void this.kick();
  }

  public async kick(): Promise<void> {
    if (this.running || this.stopped || !this.coordinator) return;
    this.running = true;
    try {
      while (!this.stopped && this.coordinator) {
        const pending = await listPendingBlunderGames();
        if (pending.length === 0) break;
        const job = pending[0];
        if (job.attempts >= MAX_ATTEMPTS) {
          await deletePendingBlunderGame(job.gameId);
          continue;
        }
        try {
          const lowEngine = this.coordinator.scoped('low');
          const rating = await getGameRating();
          const result = await analyzePgnForBlunders({
            rawPgn: job.pgn,
            playerColor: job.playerColor,
            engine: lowEngine,
            playerElo: rating.elo,
            flaggedPlies: job.flaggedPlies,
          });
          const seededIds: string[] = [];
          const now = new Date();
          for (const blunder of result.blunders) {
            const tagged = {
              ...blunder,
              themes: blunder.themes.includes('game_blunder')
                ? blunder.themes
                : [...blunder.themes, 'game_blunder'],
            };
            const card = await createDueImportedCard(tagged.id, now);
            await seedImportedBlunder(tagged, card);
            seededIds.push(tagged.id);
          }
          await deletePendingBlunderGame(job.gameId);
          if (seededIds.length > 0 && this.onBlundersSeeded) {
            this.onBlundersSeeded(seededIds);
          }
        } catch {
          await bumpPendingBlunderAttempts(job.gameId);
          // Back off briefly if engine paused or errored
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
    } finally {
      this.running = false;
    }
  }

  public stop(): void {
    this.stopped = true;
  }
}

export const backgroundBlunderMiner = new BackgroundBlunderMiner();
