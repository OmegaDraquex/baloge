import { useCallback, useEffect, useRef, useState } from 'react';
import { soundEngine } from './audio/soundEngine.ts';
import { GeminiCoach } from './coach/geminiCoach.ts';
import { loadApiKey, loadModelName } from './coach/keyStorage.ts';
import type { CoachExplanation } from './core/offlineTemplates.ts';
import { type ActivePuzzle, createActivePuzzle } from './core/puzzleRunner.ts';
import { extractVerifiedFacts } from './core/tactics.ts';
import type { PgnImportBlunderRecord } from './core/types.ts';
import { EngineCoordinator } from './engine/coordinator.ts';
import { createEngine, detectEngineRuntimeLabel } from './engine/engineFactory.ts';
import { maybeTriggerAutoOptimization } from './fsrs/optimizerBridge.ts';
import { createDueImportedCard, migrateLegacyCardsToFsrs7 } from './fsrs/scheduler.ts';
import { SessionQueue } from './fsrs/sessionQueue.ts';
import { getAllieModelStatus } from './game/allieOpponent.ts';
import { backgroundBlunderMiner } from './game/backgroundBlunderMiner.ts';
import { DEFAULT_GAME_ELO } from './game/elo.ts';
import { legacyBlunderUpgrader } from './game/legacyBlunderUpgrader.ts';
import type {
  ActiveGameRecord,
  GameOpponentEngine,
  GameRatingState,
} from './game/types.ts';
import { type Lpz2Pack, loadLpz2Pack } from './puzzles/lpz2Loader.ts';
import {
  getActiveGame,
  getGameEnginePref,
  getGameRating,
  loadGameEnginePrefSync,
  pruneBadImportedBlunders,
  requestPersistentStorageOnWeb,
  seedImportedBlunder,
} from './puzzles/store.ts';
import { GameScreen } from './ui/GameScreen.tsx';
import { ImportPgnModal } from './ui/ImportPgnModal.tsx';
import { type AttemptOutcomeInfo, PuzzleScreen } from './ui/PuzzleScreen.tsx';
import { SettingsModal } from './ui/SettingsModal.tsx';
import { consumePendingWebShare, listenForNativeShares } from './ui/shareBridge.ts';

type AppTab = 'puzzle' | 'game';

export function App() {
  const queueRef = useRef(new SessionQueue());
  const coachRef = useRef(new GeminiCoach());
  const coordinatorRef = useRef<EngineCoordinator | null>(null);

  const [activeTab, setActiveTab] = useState<AppTab>('puzzle');
  const [coordinatorReady, setCoordinatorReady] = useState(0);

  // Puzzle state
  const [loadingPack, setLoadingPack] = useState(true);
  const [packError, setPackError] = useState<string | null>(null);
  const [active, setActive] = useState<ActivePuzzle | null>(null);
  const [activeIsRedemption, setActiveIsRedemption] = useState(false);
  const [attempt, setAttempt] = useState<AttemptOutcomeInfo | null>(null);
  const [whyOpen, setWhyOpen] = useState(false);
  const [whyExplanation, setWhyExplanation] = useState<CoachExplanation | null>(null);
  const [whyLoading, setWhyLoading] = useState(false);
  const [whyError, setWhyError] = useState<string | null>(null);

  // Game state
  const [gameRating, setGameRating] = useState<GameRatingState>({
    elo: DEFAULT_GAME_ELO,
    gamesPlayed: 0,
  });
  const [gameEnginePref, setGameEnginePref] = useState<GameOpponentEngine>(loadGameEnginePrefSync);
  const [allieReady, setAllieReady] = useState(false);
  const [activeGame, setActiveGame] = useState<ActiveGameRecord | null>(null);

  // Modals & config
  const [importOpen, setImportOpen] = useState(false);
  const [sharedPgn, setSharedPgn] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [modelName, setModelName] = useState(loadModelName);
  const [engineRuntimeLabel, setEngineRuntimeLabel] = useState('Detecting…');

  const refreshConfig = useCallback(async () => {
    const [key, label, pref, allieStatus] = await Promise.all([
      loadApiKey(),
      detectEngineRuntimeLabel(),
      getGameEnginePref(),
      getAllieModelStatus(),
    ]);
    setApiKey(key);
    setModelName(loadModelName());
    setEngineRuntimeLabel(label);
    setGameEnginePref(pref);
    setAllieReady(allieStatus.available && allieStatus.hasModel);
  }, []);

  const loadNextPuzzle = useCallback(async () => {
    setAttempt(null);
    setWhyOpen(false);
    setWhyExplanation(null);
    setWhyError(null);
    const nextItem = await queueRef.current.next();
    if (!nextItem) {
      setActive(null);
      setActiveIsRedemption(false);
      return;
    }
    try {
      const adapted = createActivePuzzle(nextItem.record);
      setActive(adapted);
      setActiveIsRedemption(nextItem.isRedemption);
    } catch {
      const fallback = await queueRef.current.next();
      if (fallback) {
        setActive(createActivePuzzle(fallback.record));
        setActiveIsRedemption(fallback.isRedemption);
      }
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let unsubShare = () => {};

    void (async () => {
      soundEngine.init();
      await requestPersistentStorageOnWeb();
      await refreshConfig();

      // Hydrate persistent Game rating & active match
      const [savedRating, savedGame] = await Promise.all([getGameRating(), getActiveGame()]);
      if (!disposed) {
        setGameRating(savedRating);
        setActiveGame(savedGame ?? null);
      }

      // Initialize Stockfish EnginePort wrapped in priority EngineCoordinator
      void createEngine()
        .then((eng) => {
          if (disposed) {
            eng.dispose();
            return;
          }
          const coord = new EngineCoordinator(eng);
          coordinatorRef.current = coord;
          setCoordinatorReady((v) => v + 1);
          setEngineRuntimeLabel(eng.runtimeName === 'native' ? 'Native Stockfish' : 'Web WASM');
          backgroundBlunderMiner.configure(coord, () => {
            void queueRef.current.refill();
          });
          void backgroundBlunderMiner.kick();
          legacyBlunderUpgrader.configure(coord, () => {
            void queueRef.current.refill();
          });
          void legacyBlunderUpgrader.kick();
        })
        .catch(() => {
          setEngineRuntimeLabel('Unavailable');
        });

      let pack: Lpz2Pack | null = null;
      try {
        pack = await loadLpz2Pack();
      } catch (err) {
        if (!disposed) {
          setPackError(err instanceof Error ? err.message : 'Puzzle pack unavailable');
        }
      }

      if (disposed) return;
      await migrateLegacyCardsToFsrs7();
      await pruneBadImportedBlunders();
      await queueRef.current.init(pack);
      setLoadingPack(false);
      await loadNextPuzzle();
      void maybeTriggerAutoOptimization();

      const webShared = await consumePendingWebShare();
      if (webShared && !disposed) {
        setActiveTab('puzzle');
        setSharedPgn(webShared);
        setImportOpen(true);
      }

      unsubShare = await listenForNativeShares((pgn) => {
        if (!disposed) {
          setActiveTab('puzzle');
          setSharedPgn(pgn);
          setImportOpen(true);
        }
      });
    })();

    return () => {
      disposed = true;
      unsubShare();
      backgroundBlunderMiner.stop();
      legacyBlunderUpgrader.stop();
      coordinatorRef.current?.dispose();
    };
  }, [loadNextPuzzle, refreshConfig]);

  const handleAttemptComplete = useCallback(
    async (info: AttemptOutcomeInfo, durationMs: number) => {
      setAttempt(info);
      setWhyExplanation(info.offlineExplanation);
      if (!active) return;
      await queueRef.current.recordOutcome({
        puzzle: active.record,
        outcome: info.outcome,
        durationMs,
      });
      void maybeTriggerAutoOptimization();
    },
    [active],
  );

  const callCoachForAttempt = useCallback(
    async (followUp?: string) => {
      if (!attempt) return;
      setWhyOpen(true);
      setWhyLoading(true);
      setWhyError(null);
      setWhyExplanation(attempt.offlineExplanation);

      const facts = extractVerifiedFacts({
        fenBefore: attempt.fenBefore,
        playedUci: attempt.playedUci || undefined,
        bestUci: attempt.expectedUci,
      });

      const res = await coachRef.current.explain({
        fenBefore: attempt.fenBefore,
        fenAfter: attempt.fenAfter,
        playedUci: attempt.playedUci || undefined,
        bestUci: attempt.expectedUci,
        outcome: attempt.outcome,
        facts,
        engineVersion: coordinatorRef.current?.engineVersion ?? 'offline',
        depthBucket: 'puzzle',
        multiPvCount: 1,
        rubricTier: 'tactics-v1',
        followUpQuestion: followUp,
        model: modelName,
        apiKey,
      });

      setWhyExplanation(res.explanation);
      setWhyError(res.errorMessage ?? null);
      setWhyLoading(false);
    },
    [attempt, apiKey, modelName],
  );

  const handleBlundersExtracted = useCallback(async (blunders: PgnImportBlunderRecord[]) => {
    const now = new Date();
    const ids: string[] = [];
    for (const blunder of blunders) {
      const dueCard = await createDueImportedCard(blunder.id, now);
      await seedImportedBlunder(blunder, dueCard);
      ids.push(blunder.id);
    }
    queueRef.current.enqueueImportedUrgent(ids);
  }, []);

  const handleAskCoachForBlunder = useCallback(
    async ({
      blunder,
      offline,
      followUp,
    }: {
      blunder: PgnImportBlunderRecord;
      offline: CoachExplanation;
      followUp?: string;
    }): Promise<{ explanation: CoachExplanation; errorMessage?: string }> => {
      const facts = extractVerifiedFacts({
        fenBefore: blunder.fen,
        playedUci: blunder.blunderMoveUci,
        bestUci: blunder.solutionMoves[0],
      });
      const res = await coachRef.current.explain({
        fenBefore: blunder.fen,
        playedUci: blunder.blunderMoveUci,
        bestUci: blunder.solutionMoves[0],
        outcome: 'blunder_preview',
        facts,
        engineVersion: coordinatorRef.current?.engineVersion ?? 'Stockfish',
        depthBucket: 'd14',
        multiPvCount: 3,
        rubricTier: 'blunder-v1',
        followUpQuestion: followUp,
        model: modelName,
        apiKey,
      });
      return {
        explanation: res.usedFallback ? offline : res.explanation,
        errorMessage: res.errorMessage,
      };
    },
    [apiKey, modelName],
  );

  const handleAskCoachForPosition = useCallback(
    async ({
      fenBefore,
      playedUci,
      bestUci,
      offline,
      followUp,
    }: {
      fenBefore: string;
      playedUci: string;
      bestUci: string;
      offline: CoachExplanation;
      followUp?: string;
    }): Promise<{ explanation: CoachExplanation; errorMessage?: string }> => {
      const facts = extractVerifiedFacts({
        fenBefore,
        playedUci,
        bestUci,
      });
      const res = await coachRef.current.explain({
        fenBefore,
        playedUci,
        bestUci,
        outcome: playedUci === bestUci ? 'pass' : 'blunder_preview',
        facts,
        engineVersion: coordinatorRef.current?.engineVersion ?? 'Stockfish',
        depthBucket: 'd18',
        multiPvCount: 5,
        rubricTier: 'blunder-v1',
        followUpQuestion: followUp,
        model: modelName,
        apiKey,
      });
      return {
        explanation: res.usedFallback ? offline : res.explanation,
        errorMessage: res.errorMessage,
      };
    },
    [apiKey, modelName],
  );

  const handleGameCompleted = useCallback((finished: ActiveGameRecord) => {
    void backgroundBlunderMiner.enqueueCompletedGame(finished);
  }, []);

  const highPriorityEngine = coordinatorReady > 0 && coordinatorRef.current
    ? coordinatorRef.current.scoped('high')
    : null;

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="top-bar-slot">
          {activeTab === 'puzzle' && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setImportOpen(true)}
              aria-label="Import PGN"
              title="Import PGN"
            >
              <svg
                width="21"
                height="21"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
            </button>
          )}
        </div>

        <nav className="mode-switcher" aria-label="Mode">
          <button
            type="button"
            className={`mode-tab${activeTab === 'puzzle' ? ' active' : ''}`}
            aria-pressed={activeTab === 'puzzle'}
            onClick={() => setActiveTab('puzzle')}
          >
            Puzzle
          </button>
          <button
            type="button"
            className={`mode-tab${activeTab === 'game' ? ' active' : ''}`}
            aria-pressed={activeTab === 'game'}
            onClick={() => setActiveTab('game')}
          >
            Game
          </button>
        </nav>

        <div className="top-bar-slot top-bar-slot-right">
          <button
            type="button"
            className="icon-btn"
            onClick={() => setSettingsOpen(true)}
            aria-label="Settings"
            title="Settings"
          >
            <svg
              width="21"
              height="21"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
        </div>
      </header>

      {activeTab === 'puzzle' ? (
        <PuzzleScreen
          active={active}
          isRedemption={activeIsRedemption}
          loadingPack={loadingPack}
          packError={packError}
          attempt={attempt}
          whyOpen={whyOpen}
          whyExplanation={whyExplanation}
          whyLoading={whyLoading}
          whyError={whyError}
          hasApiKey={Boolean(apiKey.trim())}
          onAttemptComplete={(info, ms) => void handleAttemptComplete(info, ms)}
          onOpenWhy={() => void callCoachForAttempt()}
          onCloseWhy={() => setWhyOpen(false)}
          onFollowUpWhy={(q) => void callCoachForAttempt(q)}
          onNext={() => void loadNextPuzzle()}
        />
      ) : (
        <GameScreen
          visible={activeTab === 'game'}
          coordinator={coordinatorRef.current}
          rating={gameRating}
          opponentEnginePref={gameEnginePref}
          allieReady={allieReady}
          hasApiKey={Boolean(apiKey.trim())}
          activeGame={activeGame}
          onActiveGameChange={setActiveGame}
          onRatingChange={setGameRating}
          onGameCompleted={handleGameCompleted}
          onAskCoachForPosition={handleAskCoachForPosition}
        />
      )}

      <ImportPgnModal
        open={importOpen}
        initialPgn={sharedPgn}
        engine={highPriorityEngine}
        hasApiKey={Boolean(apiKey.trim())}
        onClose={() => {
          setImportOpen(false);
          setSharedPgn('');
        }}
        onBlundersExtracted={handleBlundersExtracted}
        onAskCoach={handleAskCoachForBlunder}
      />

      <SettingsModal
        open={settingsOpen}
        engineRuntimeLabel={engineRuntimeLabel}
        gameEnginePref={gameEnginePref}
        onGameEnginePrefChanged={(engine, status) => {
          setGameEnginePref(engine);
          setAllieReady(status.available && status.hasModel);
        }}
        onClose={() => setSettingsOpen(false)}
        onConfigChanged={() => void refreshConfig()}
        onBackupRestored={async () => {
          await migrateLegacyCardsToFsrs7(true);
          await queueRef.current.refill();
          void legacyBlunderUpgrader.kick();
          const [restoredRating, restoredGame] = await Promise.all([
            getGameRating(),
            getActiveGame(),
          ]);
          setGameRating(restoredRating);
          setActiveGame(restoredGame ?? null);
          void maybeTriggerAutoOptimization();
        }}
      />
    </div>
  );
}
export default App;
