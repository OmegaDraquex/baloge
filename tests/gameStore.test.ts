import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { ActiveGameRecord } from '../src/game/types.ts';
import {
  clearActiveGame,
  deletePendingBlunderGame,
  enqueuePendingBlunderGame,
  exportBackupJson,
  getActiveGame,
  getGameRating,
  importBackupJson,
  listPendingBlunderGames,
  saveActiveGame,
  saveGameRating,
} from '../src/puzzles/store.ts';

describe('Game store persistence & backward-compatible backup', () => {
  it('persists active game, unified game rating, pending blunder queue, and round-trips through backup JSON', async () => {
    await clearActiveGame();
    await saveGameRating({ elo: 642, gamesPlayed: 3 });

    const game: ActiveGameRecord = {
      id: 'current',
      gameId: 'g_test_1',
      playerColor: 'w',
      opponentEngine: 'stockfish',
      opponentElo: 655,
      playerEloAtStart: 642,
      timeControl: '5+0',
      movesUci: ['e2e4', 'e7e5'],
      moveClocksMs: [298000, 297000],
      whiteClockMs: 298000,
      blackClockMs: 297000,
      status: 'playing',
      result: null,
      endReason: null,
      playerOutcome: null,
      eloAfter: null,
      eloDelta: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_005_000,
    };
    await saveActiveGame(game);

    expect(await getGameRating()).toEqual({ elo: 642, gamesPlayed: 3 });
    expect(await getActiveGame()).toEqual(game);

    // Pending blunder queue
    await enqueuePendingBlunderGame({
      gameId: 'g_done_1',
      pgn: '1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0',
      playerColor: 'b',
      opponentElo: 650,
      createdAt: 1_700_000_010_000,
      attempts: 0,
    });
    expect((await listPendingBlunderGames()).map((g) => g.gameId)).toContain('g_done_1');
    await deletePendingBlunderGame('g_done_1');
    expect((await listPendingBlunderGames()).map((g) => g.gameId)).not.toContain('g_done_1');

    // Backup round-trip
    const json = await exportBackupJson();
    await saveGameRating({ elo: 600, gamesPlayed: 0 });
    await clearActiveGame();
    expect(await getActiveGame()).toBeUndefined();

    await importBackupJson(json);
    expect(await getGameRating()).toEqual({ elo: 642, gamesPlayed: 3 });
    expect((await getActiveGame())?.gameId).toBe('g_test_1');

    // Resigned finished game round-trips cleanly through Zod backup schema
    const resigned: ActiveGameRecord = {
      ...game,
      status: 'finished',
      result: '0-1',
      endReason: 'resignation',
      playerOutcome: 'loss',
      eloAfter: 622,
      eloDelta: -20,
    };
    await saveActiveGame(resigned);
    const resignedJson = await exportBackupJson();
    await clearActiveGame();
    await importBackupJson(resignedJson);
    expect((await getActiveGame())?.endReason).toBe('resignation');
  });
});
