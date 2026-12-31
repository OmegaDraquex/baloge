import { type DBSchema, type IDBPDatabase, openDB } from 'idb';
import { z } from 'zod';
import type { CoachExplanation } from '../core/offlineTemplates.ts';
import { type PgnImportBlunderRecord, UCI_RE } from '../core/types.ts';
import { DEFAULT_GAME_ELO } from '../game/elo.ts';
import type {
  ActiveGameRecord,
  GameOpponentEngine,
  GameRatingState,
  PendingBlunderGameRecord,
} from '../game/types.ts';

export const MAX_BACKUP_BYTES = 5 * 1024 * 1024; // 5 MiB

export interface StoredFsrsCard {
  puzzleId: string;
  source: 'lichess' | 'pgn_import';
  dueAt: number; // epoch ms
  lastReviewAt: number | null;
  reps: number;
  lapses: number;
  state: number;
  learningStep: number;
  scheduledDays: number;
  stability: number;
  stabilityFast?: number;
  difficulty: number;
  // Raw serialized card fields from ts-fsrs v6 (kept flexible for FSRS-6/7 round-trip)
  rawCard: Record<string, unknown>;
}

export interface StoredFsrsLog {
  logId?: number;
  puzzleId: string;
  rating: 1 | 3; // Strict binary: 1 = Again (Fail), 3 = Good (Pass)
  state: number;
  durationMs: number;
  timestamp: number; // epoch ms
  source: 'lichess' | 'pgn_import';
  rawRevlog?: Record<string, unknown>;
}

export interface StoredCoachCache {
  hash: string;
  response: CoachExplanation;
  createdAt: number;
  model: string;
}

export interface StoredFsrsParams {
  id: 'active';
  version: 'FSRS-6' | 'FSRS-7';
  weights: number[];
  lastOptimizedAt: number;
  reviewCountAtOptimization: number;
  logLoss?: number;
}

interface ChessAppDb extends DBSchema {
  fsrs_cards: {
    key: string;
    value: StoredFsrsCard;
    indexes: { by_due: number };
  };
  fsrs_logs: {
    key: number;
    value: StoredFsrsLog;
    indexes: { by_puzzle: string; by_ts: number };
  };
  imported_puzzles: {
    key: string;
    value: PgnImportBlunderRecord;
  };
  coach_cache: {
    key: string;
    value: StoredCoachCache;
  };
  fsrs_params: {
    key: string;
    value: StoredFsrsParams;
  };
  app_meta: {
    key: string;
    value: { key: string; value: unknown };
  };
  active_game: {
    key: 'current';
    value: ActiveGameRecord;
  };
  pending_blunder_games: {
    key: string;
    value: PendingBlunderGameRecord;
    indexes: { by_created: number };
  };
}

const DB_NAME = 'chess_fsrs_v1';
const DB_VERSION = 2;
const GAME_ENGINE_PREF_LS_KEY = 'baloge_game_engine_pref';

let dbPromise: Promise<IDBPDatabase<ChessAppDb>> | null = null;

export function getStoreDb(): Promise<IDBPDatabase<ChessAppDb>> {
  if (!dbPromise) {
    dbPromise = openDB<ChessAppDb>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('fsrs_cards')) {
          const cards = db.createObjectStore('fsrs_cards', { keyPath: 'puzzleId' });
          cards.createIndex('by_due', 'dueAt');
        }
        if (!db.objectStoreNames.contains('fsrs_logs')) {
          const logs = db.createObjectStore('fsrs_logs', {
            keyPath: 'logId',
            autoIncrement: true,
          });
          logs.createIndex('by_puzzle', 'puzzleId');
          logs.createIndex('by_ts', 'timestamp');
        }
        if (!db.objectStoreNames.contains('imported_puzzles')) {
          db.createObjectStore('imported_puzzles', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('coach_cache')) {
          db.createObjectStore('coach_cache', { keyPath: 'hash' });
        }
        if (!db.objectStoreNames.contains('fsrs_params')) {
          db.createObjectStore('fsrs_params', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('app_meta')) {
          db.createObjectStore('app_meta', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('active_game')) {
          db.createObjectStore('active_game', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('pending_blunder_games')) {
          const pending = db.createObjectStore('pending_blunder_games', { keyPath: 'gameId' });
          pending.createIndex('by_created', 'createdAt');
        }
      },
    });
  }
  return dbPromise;
}

export async function requestPersistentStorageOnWeb(): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      await navigator.storage.persist();
    }
  } catch {
    // Non-fatal
  }
}

export async function getCard(puzzleId: string): Promise<StoredFsrsCard | undefined> {
  const db = await getStoreDb();
  return db.get('fsrs_cards', puzzleId);
}

export async function getAllCards(): Promise<StoredFsrsCard[]> {
  const db = await getStoreDb();
  return db.getAll('fsrs_cards');
}

export async function getDueCards(nowMs: number): Promise<StoredFsrsCard[]> {
  const db = await getStoreDb();
  return db.getAllFromIndex('fsrs_cards', 'by_due', IDBKeyRange.upperBound(nowMs));
}

export async function saveCardAndLog(card: StoredFsrsCard, log: StoredFsrsLog): Promise<void> {
  const db = await getStoreDb();
  const tx = db.transaction(['fsrs_cards', 'fsrs_logs'], 'readwrite');
  await tx.objectStore('fsrs_cards').put(card);
  await tx.objectStore('fsrs_logs').add(log);
  await tx.done;
}

/**
 * Seed a freshly imported blunder ONLY in fsrs_cards due now (reps=0).
 * Intentionally writes ZERO rows to fsrs_logs so initial stability/difficulty estimation
 * is never polluted by synthetic failures.
 */
export async function seedImportedBlunder(
  blunder: PgnImportBlunderRecord,
  dueCard: StoredFsrsCard,
): Promise<void> {
  const db = await getStoreDb();
  const tx = db.transaction(['imported_puzzles', 'fsrs_cards'], 'readwrite');
  await tx.objectStore('imported_puzzles').put(blunder);
  const existing = await tx.objectStore('fsrs_cards').get(dueCard.puzzleId);
  if (!existing) {
    await tx.objectStore('fsrs_cards').put(dueCard);
  }
  await tx.done;
}

export async function getImportedPuzzle(id: string): Promise<PgnImportBlunderRecord | undefined> {
  const db = await getStoreDb();
  return db.get('imported_puzzles', id);
}

export async function getAllImportedPuzzles(): Promise<PgnImportBlunderRecord[]> {
  const db = await getStoreDb();
  return db.getAll('imported_puzzles');
}

/**
 * Upgrade a legacy personal blunder in place.
 * If `resetDueCard` is provided (when `solutionMoves[0]` changed), replaces the FSRS card
 * with a fresh due card (reps=0, zero synthetic logs). Otherwise preserves the existing card.
 */
export async function upgradeImportedBlunder(
  updated: PgnImportBlunderRecord,
  resetDueCard?: StoredFsrsCard,
): Promise<void> {
  const db = await getStoreDb();
  const tx = db.transaction(['imported_puzzles', 'fsrs_cards'], 'readwrite');
  await tx.objectStore('imported_puzzles').put(updated);
  if (resetDueCard) {
    await tx.objectStore('fsrs_cards').put(resetDueCard);
  }
  await tx.done;
}

/**
 * Delete a personal blunder and its corresponding FSRS card atomically.
 */
export async function deleteImportedBlunder(id: string): Promise<void> {
  const db = await getStoreDb();
  const tx = db.transaction(['imported_puzzles', 'fsrs_cards'], 'readwrite');
  await tx.objectStore('imported_puzzles').delete(id);
  await tx.objectStore('fsrs_cards').delete(id);
  await tx.done;
}

/**
 * One-time cleanup removing previously mined personal blunders whose best-move position
 * was already losing (< minBeforeCp), while keeping all healthy blunders and Lichess cards.
 */
export async function pruneBadImportedBlunders(minBeforeCp = -75, force = false): Promise<number> {
  const metaKey = 'pruned_bad_blunders_v1';
  if (!force) {
    const already = await getMeta<boolean>(metaKey, false);
    if (already) return 0;
  }

  const db = await getStoreDb();
  const imported = await db.getAll('imported_puzzles');
  const badIds = imported
    .filter((p) => !p.missedMate && p.evalBeforeCp < minBeforeCp)
    .map((p) => p.id);

  if (badIds.length > 0) {
    const tx = db.transaction(['imported_puzzles', 'fsrs_cards'], 'readwrite');
    for (const id of badIds) {
      await tx.objectStore('imported_puzzles').delete(id);
      await tx.objectStore('fsrs_cards').delete(id);
    }
    await tx.done;
  }

  await setMeta(metaKey, true);
  return badIds.length;
}

export async function getAllLogs(): Promise<StoredFsrsLog[]> {
  const db = await getStoreDb();
  return db.getAll('fsrs_logs');
}

export async function countLogs(): Promise<number> {
  const db = await getStoreDb();
  return db.count('fsrs_logs');
}

export async function getCoachCache(hash: string): Promise<StoredCoachCache | undefined> {
  const db = await getStoreDb();
  return db.get('coach_cache', hash);
}

export async function putCoachCache(entry: StoredCoachCache): Promise<void> {
  const db = await getStoreDb();
  await db.put('coach_cache', entry);
}

export async function getFsrsParams(): Promise<StoredFsrsParams | undefined> {
  const db = await getStoreDb();
  return db.get('fsrs_params', 'active');
}

export async function saveFsrsParams(params: StoredFsrsParams): Promise<void> {
  const db = await getStoreDb();
  await db.put('fsrs_params', params);
}

export async function deleteFsrsParams(): Promise<void> {
  const db = await getStoreDb();
  await db.delete('fsrs_params', 'active');
}

export async function putCardsBulk(cards: StoredFsrsCard[]): Promise<void> {
  if (cards.length === 0) return;
  const db = await getStoreDb();
  const tx = db.transaction('fsrs_cards', 'readwrite');
  const store = tx.objectStore('fsrs_cards');
  for (const c of cards) {
    await store.put(c);
  }
  await tx.done;
}

export async function getMeta<T>(key: string, fallback: T): Promise<T> {
  const db = await getStoreDb();
  const row = await db.get('app_meta', key);
  return row ? (row.value as T) : fallback;
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  const db = await getStoreDb();
  await db.put('app_meta', { key, value });
}

// ---------- Game Mode Persistence ----------

export async function getGameRating(): Promise<GameRatingState> {
  const raw = await getMeta<Partial<GameRatingState> | null>('game_rating', null);
  if (
    raw &&
    typeof raw.elo === 'number' &&
    Number.isFinite(raw.elo) &&
    typeof raw.gamesPlayed === 'number' &&
    Number.isFinite(raw.gamesPlayed)
  ) {
    return { elo: raw.elo, gamesPlayed: raw.gamesPlayed };
  }
  return { elo: DEFAULT_GAME_ELO, gamesPlayed: 0 };
}

export async function saveGameRating(rating: GameRatingState): Promise<void> {
  await setMeta('game_rating', rating);
}

export function loadGameEnginePrefSync(): GameOpponentEngine {
  try {
    const v = localStorage.getItem(GAME_ENGINE_PREF_LS_KEY);
    if (v === 'allie' || v === 'stockfish') return v;
  } catch {
    // Ignore storage errors
  }
  return 'stockfish';
}

export async function getGameEnginePref(): Promise<GameOpponentEngine> {
  const v = await getMeta<string>('game_engine_pref', loadGameEnginePrefSync());
  return v === 'allie' ? 'allie' : 'stockfish';
}

export async function saveGameEnginePref(engine: GameOpponentEngine): Promise<void> {
  try {
    localStorage.setItem(GAME_ENGINE_PREF_LS_KEY, engine);
  } catch {
    // Ignore
  }
  await setMeta('game_engine_pref', engine);
}

export async function getActiveGame(): Promise<ActiveGameRecord | undefined> {
  const db = await getStoreDb();
  return db.get('active_game', 'current');
}

export async function saveActiveGame(game: ActiveGameRecord): Promise<void> {
  const db = await getStoreDb();
  await db.put('active_game', game);
}

export async function clearActiveGame(): Promise<void> {
  const db = await getStoreDb();
  await db.delete('active_game', 'current');
}

export async function enqueuePendingBlunderGame(rec: PendingBlunderGameRecord): Promise<void> {
  const db = await getStoreDb();
  await db.put('pending_blunder_games', rec);
}

export async function listPendingBlunderGames(): Promise<PendingBlunderGameRecord[]> {
  const db = await getStoreDb();
  return db.getAllFromIndex('pending_blunder_games', 'by_created');
}

export async function deletePendingBlunderGame(gameId: string): Promise<void> {
  const db = await getStoreDb();
  await db.delete('pending_blunder_games', gameId);
}

export async function bumpPendingBlunderAttempts(gameId: string): Promise<void> {
  const db = await getStoreDb();
  const existing = await db.get('pending_blunder_games', gameId);
  if (!existing) return;
  await db.put('pending_blunder_games', { ...existing, attempts: existing.attempts + 1 });
}

// ---------- Zod-validated Backup Export / Import ----------

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'apiKey', 'geminiApiKey']);

const StoredCardSchema = z.object({
  puzzleId: z.string().min(1).max(64),
  source: z.enum(['lichess', 'pgn_import']),
  dueAt: z.number().finite(),
  lastReviewAt: z.number().finite().nullable(),
  reps: z.number().int().min(0),
  lapses: z.number().int().min(0),
  state: z.number().int().min(0).max(10),
  learningStep: z.number().int().min(0),
  scheduledDays: z.number().finite().min(0),
  stability: z.number().finite().min(0),
  stabilityFast: z.number().finite().min(0).optional(),
  difficulty: z.number().finite().min(0),
  rawCard: z.record(z.string(), z.unknown()),
});

const StoredLogSchema = z.object({
  logId: z.number().int().optional(),
  puzzleId: z.string().min(1).max(64),
  rating: z.union([z.literal(1), z.literal(3)]),
  state: z.number().int().min(0).max(10),
  durationMs: z.number().finite().min(0),
  timestamp: z.number().finite(),
  source: z.enum(['lichess', 'pgn_import']),
  rawRevlog: z.record(z.string(), z.unknown()).optional(),
});

const ImportedPuzzleSchema = z.object({
  source: z.literal('pgn_import'),
  id: z.string().min(1).max(64),
  playerColor: z.enum(['w', 'b']),
  rating: z.number().finite().optional(),
  themes: z.array(z.string().max(40)).max(20),
  gameUrl: z.string().max(256).optional(),
  fen: z.string().min(1).max(128),
  blunderMoveUci: z.string().regex(UCI_RE),
  prevFen: z.string().max(128).optional(),
  prevOpponentMoveUci: z.string().regex(UCI_RE).optional(),
  solutionMoves: z.array(z.string().regex(UCI_RE)).min(1),
  acceptedFirstMovesUci: z.array(z.string().regex(UCI_RE)).optional(),
  acceptedMovesByStep: z.array(z.array(z.string().regex(UCI_RE))).optional(),
  evalBeforeCp: z.number().finite(),
  evalAfterCp: z.number().finite(),
  winPctDrop: z.number().finite().min(0).max(100),
  pv2GapCp: z.number().finite().optional(),
  missedMate: z.boolean().optional(),
  createdAt: z.number().finite().optional(),
});

const FsrsParamsSchema = z.object({
  id: z.literal('active'),
  version: z.enum(['FSRS-6', 'FSRS-7']),
  weights: z.array(z.number().finite()).max(64),
  lastOptimizedAt: z.number().finite(),
  reviewCountAtOptimization: z.number().int().min(0),
  logLoss: z.number().finite().optional(),
});

const GameRatingSchema = z.object({
  elo: z.number().finite().min(200).max(2800),
  gamesPlayed: z.number().int().min(0),
});

const ActiveGameSchema = z.object({
  id: z.literal('current'),
  gameId: z.string().min(1).max(64),
  playerColor: z.enum(['w', 'b']),
  opponentEngine: z.enum(['stockfish', 'allie']),
  opponentElo: z.number().finite().min(200).max(2800),
  playerEloAtStart: z.number().finite().min(200).max(2800),
  timeControl: z.enum(['untimed', '5+0', '10+0']),
  movesUci: z.array(z.string().regex(UCI_RE)).max(1024),
  moveClocksMs: z.array(z.number().finite().nullable()).max(1024),
  whiteClockMs: z.number().finite().nullable(),
  blackClockMs: z.number().finite().nullable(),
  status: z.enum(['playing', 'finished']),
  result: z.enum(['1-0', '0-1', '1/2-1/2']).nullable(),
  endReason: z
    .enum([
      'checkmate',
      'stalemate',
      'threefold',
      'insufficient',
      'fifty_move',
      'timeout',
      'resignation',
    ])
    .nullable(),
  playerOutcome: z.enum(['win', 'loss', 'draw']).nullable(),
  eloAfter: z.number().finite().nullable(),
  eloDelta: z.number().finite().nullable(),
  hopelessStreak: z.number().int().min(0).optional(),
  flaggedPlies: z.array(z.number().int().min(0).max(1024)).max(64).optional(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
});

export const BackupPayloadSchema = z.object({
  format: z.literal('chessapp-fsrs-backup'),
  version: z.literal(1),
  exportedAt: z.number().finite(),
  fsrs_cards: z.array(StoredCardSchema),
  fsrs_logs: z.array(StoredLogSchema),
  imported_puzzles: z.array(ImportedPuzzleSchema),
  fsrs_params: FsrsParamsSchema.nullable().optional(),
  userRatingEstimate: z.number().finite().min(300).max(3500).optional(),
  gameRating: GameRatingSchema.optional(),
  activeGame: ActiveGameSchema.nullable().optional(),
});

export type BackupPayload = z.infer<typeof BackupPayloadSchema>;

function stripForbiddenKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripForbiddenKeys);
  }
  if (value !== null && typeof value === 'object') {
    const clean: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      clean[k] = stripForbiddenKeys(v);
    }
    return { ...clean };
  }
  return value;
}

export async function exportBackupJson(): Promise<string> {
  const [cards, logs, imported, params, rating, gameRating, activeGame] = await Promise.all([
    getAllCards(),
    getAllLogs(),
    getAllImportedPuzzles(),
    getFsrsParams(),
    getMeta<number>('user_rating_estimate', 1000),
    getGameRating(),
    getActiveGame(),
  ]);

  const payload = stripForbiddenKeys({
    format: 'chessapp-fsrs-backup',
    version: 1,
    exportedAt: Date.now(),
    fsrs_cards: cards,
    fsrs_logs: logs,
    imported_puzzles: imported,
    fsrs_params: params ?? null,
    userRatingEstimate: rating,
    gameRating,
    activeGame: activeGame ?? null,
  });

  const json = JSON.stringify(payload, null, 2);
  if (new TextEncoder().encode(json).byteLength > MAX_BACKUP_BYTES) {
    throw new Error('Export payload exceeds 5 MiB limit');
  }
  return json;
}

export async function importBackupJson(
  rawText: string,
): Promise<{ cardsImported: number; logsImported: number; blundersImported: number }> {
  const byteLen = new TextEncoder().encode(rawText).byteLength;
  if (byteLen > MAX_BACKUP_BYTES) {
    throw new Error(`Backup file exceeds 5 MiB limit (${byteLen} bytes)`);
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawText, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) return undefined;
      return value;
    });
  } catch {
    throw new Error('Backup file is not valid JSON');
  }

  const sanitized = stripForbiddenKeys(parsedRaw);
  const checked = BackupPayloadSchema.safeParse(sanitized);
  if (!checked.success) {
    throw new Error(`Invalid backup format: ${checked.error.issues[0]?.message ?? 'schema mismatch'}`);
  }

  const data = checked.data;
  const db = await getStoreDb();
  const tx = db.transaction(
    ['fsrs_cards', 'fsrs_logs', 'imported_puzzles', 'fsrs_params', 'app_meta', 'active_game'],
    'readwrite',
  );

  const cardStore = tx.objectStore('fsrs_cards');
  for (const card of data.fsrs_cards) {
    await cardStore.put(card as StoredFsrsCard);
  }

  const logStore = tx.objectStore('fsrs_logs');
  await logStore.clear();
  for (const log of data.fsrs_logs) {
    const { logId: _ignore, ...rest } = log;
    await logStore.add(rest as StoredFsrsLog);
  }

  const impStore = tx.objectStore('imported_puzzles');
  for (const p of data.imported_puzzles) {
    await impStore.put({
      ...p,
      solutionMoves: p.solutionMoves as [string, ...string[]],
    });
  }

  if (data.fsrs_params) {
    await tx.objectStore('fsrs_params').put(data.fsrs_params as StoredFsrsParams);
  }

  if (data.userRatingEstimate !== undefined) {
    await tx.objectStore('app_meta').put({
      key: 'user_rating_estimate',
      value: data.userRatingEstimate,
    });
  }

  if (data.gameRating !== undefined) {
    await tx.objectStore('app_meta').put({
      key: 'game_rating',
      value: data.gameRating,
    });
  }

  if (data.activeGame !== undefined) {
    const activeStore = tx.objectStore('active_game');
    if (data.activeGame) {
      await activeStore.put(data.activeGame as ActiveGameRecord);
    } else {
      await activeStore.delete('current');
    }
  }

  await tx.done;

  return {
    cardsImported: data.fsrs_cards.length,
    logsImported: data.fsrs_logs.length,
    blundersImported: data.imported_puzzles.length,
  };
}
