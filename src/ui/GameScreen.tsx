import { Chess } from 'chess.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { soundEngine } from '../audio/soundEngine.ts';
import type { CoachExplanation } from '../core/offlineTemplates.ts';
import { type Color, parseUciMove } from '../core/types.ts';
import type { EngineCoordinator } from '../engine/coordinator.ts';
import { EngineAbortedError } from '../engine/types.ts';
import { computeEloUpdate, matchOpponentElo } from '../game/elo.ts';
import { selectOpponentMove } from '../game/opponent.ts';
import { canResignPosition, hasSufficientMaterialForSide } from '../game/resignGate.ts';
import {
  type ActiveGameRecord,
  type GameEndReason,
  type GameOpponentEngine,
  type GameOutcome,
  type GameRatingState,
  TIME_CONTROLS,
  type TimeControlId,
  getTimeControlSpec,
} from '../game/types.ts';
import { clearActiveGame, saveActiveGame, saveGameRating } from '../puzzles/store.ts';
import { ChessBoardView } from './ChessBoardView.tsx';
import { DieButton } from './DieButton.tsx';
import { FlaggedReviewModal } from './FlaggedReviewModal.tsx';

interface GameScreenProps {
  visible: boolean;
  coordinator: EngineCoordinator | null;
  rating: GameRatingState;
  opponentEnginePref: GameOpponentEngine;
  allieReady: boolean;
  hasApiKey: boolean;
  activeGame: ActiveGameRecord | null;
  onActiveGameChange: (game: ActiveGameRecord | null) => void;
  onRatingChange: (rating: GameRatingState) => void;
  onGameCompleted: (finishedGame: ActiveGameRecord) => void;
  onAskCoachForPosition: (params: {
    fenBefore: string;
    playedUci: string;
    bestUci: string;
    offline: CoachExplanation;
    followUp?: string;
  }) => Promise<{ explanation: CoachExplanation; errorMessage?: string }>;
}

function replayGame(movesUci: string[]): {
  chess: Chess;
  lastMove: { from: string; to: string } | null;
} {
  const chess = new Chess();
  let lastMove: { from: string; to: string } | null = null;
  for (const uci of movesUci) {
    const parsed = parseUciMove(uci);
    if (!parsed) break;
    try {
      const m = chess.move(parsed);
      lastMove = { from: m.from, to: m.to };
    } catch {
      break;
    }
  }
  return { chess, lastMove };
}

function inspectBoardEnd(
  chess: Chess,
  playerColor: Color,
): { result: '1-0' | '0-1' | '1/2-1/2'; reason: GameEndReason; outcome: GameOutcome } | null {
  if (chess.isCheckmate()) {
    const winner: Color = chess.turn() === 'w' ? 'b' : 'w';
    const result = winner === 'w' ? '1-0' : '0-1';
    const outcome: GameOutcome = winner === playerColor ? 'win' : 'loss';
    return { result, reason: 'checkmate', outcome };
  }
  if (chess.isStalemate()) {
    return { result: '1/2-1/2', reason: 'stalemate', outcome: 'draw' };
  }
  if (chess.isThreefoldRepetition()) {
    return { result: '1/2-1/2', reason: 'threefold', outcome: 'draw' };
  }
  if (chess.isInsufficientMaterial()) {
    return { result: '1/2-1/2', reason: 'insufficient', outcome: 'draw' };
  }
  if (chess.isDrawByFiftyMoves() || chess.isDraw()) {
    return { result: '1/2-1/2', reason: 'fifty_move', outcome: 'draw' };
  }
  return null;
}

function formatClock(ms: number | null): string {
  if (ms === null) return '';
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function reasonLabel(reason: GameEndReason | null): string {
  switch (reason) {
    case 'checkmate':
      return 'Checkmate';
    case 'stalemate':
      return 'Stalemate';
    case 'threefold':
      return 'Threefold repetition';
    case 'insufficient':
      return 'Insufficient material';
    case 'fifty_move':
      return '50-move rule';
    case 'timeout':
      return 'Time';
    case 'resignation':
      return 'Resignation';
    default:
      return 'Game over';
  }
}

export function GameScreen({
  visible,
  coordinator,
  rating,
  opponentEnginePref,
  allieReady,
  hasApiKey,
  activeGame,
  onActiveGameChange,
  onRatingChange,
  onGameCompleted,
  onAskCoachForPosition,
}: GameScreenProps) {
  const [selectedTc, setSelectedTc] = useState<TimeControlId>('untimed');
  const [rolling, setRolling] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [confirmResign, setConfirmResign] = useState(false);
  const [flaggedReviewOpen, setFlaggedReviewOpen] = useState(false);
  const resignTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Live clock display mirrors (flushed to activeGame on move / pause / tab switch)
  const [liveWhiteMs, setLiveWhiteMs] = useState<number | null>(activeGame?.whiteClockMs ?? null);
  const [liveBlackMs, setLiveBlackMs] = useState<number | null>(activeGame?.blackClockMs ?? null);
  const liveWhiteRef = useRef<number | null>(activeGame?.whiteClockMs ?? null);
  const liveBlackRef = useRef<number | null>(activeGame?.blackClockMs ?? null);
  const activeGameRef = useRef<ActiveGameRecord | null>(activeGame);
  const ratingRef = useRef<GameRatingState>(rating);
  const lastTickRef = useRef<number>(Date.now());
  const oppAbortRef = useRef<AbortController | null>(null);

  activeGameRef.current = activeGame;
  ratingRef.current = rating;

  useEffect(() => {
    liveWhiteRef.current = activeGame?.whiteClockMs ?? null;
    liveBlackRef.current = activeGame?.blackClockMs ?? null;
    setLiveWhiteMs(activeGame?.whiteClockMs ?? null);
    setLiveBlackMs(activeGame?.blackClockMs ?? null);
    setConfirmResign(false);
    if (resignTimerRef.current) {
      clearTimeout(resignTimerRef.current);
      resignTimerRef.current = null;
    }
  }, [activeGame?.gameId, activeGame?.movesUci.length, activeGame?.status]);

  useEffect(() => {
    return () => {
      if (resignTimerRef.current) clearTimeout(resignTimerRef.current);
    };
  }, []);

  const { chess, lastMove } = useMemo(
    () => (activeGame ? replayGame(activeGame.movesUci) : { chess: new Chess(), lastMove: null }),
    [activeGame],
  );
  const fen = chess.fen();
  const turn = chess.turn();
  const isPlayerTurn = Boolean(
    activeGame && activeGame.status === 'playing' && turn === activeGame.playerColor,
  );
  const isOpponentTurn = Boolean(
    activeGame && activeGame.status === 'playing' && turn !== activeGame.playerColor,
  );

  const finalizeGame = useCallback(
    async (
      game: ActiveGameRecord,
      result: '1-0' | '0-1' | '1/2-1/2',
      endReason: GameEndReason,
      playerOutcome: GameOutcome,
    ) => {
      const update = computeEloUpdate(ratingRef.current, game.opponentElo, playerOutcome);
      const finished: ActiveGameRecord = {
        ...game,
        whiteClockMs: liveWhiteRef.current,
        blackClockMs: liveBlackRef.current,
        status: 'finished',
        result,
        endReason,
        playerOutcome,
        eloAfter: update.newElo,
        eloDelta: update.delta,
        updatedAt: Date.now(),
      };
      await Promise.all([saveActiveGame(finished), saveGameRating(update.nextState)]);
      onRatingChange(update.nextState);
      onActiveGameChange(finished);
      if (playerOutcome === 'win') {
        soundEngine.playSolved();
      }
      onGameCompleted(finished);
    },
    [onActiveGameChange, onGameCompleted, onRatingChange],
  );

  const flushClocksToStore = useCallback(() => {
    const g = activeGameRef.current;
    if (!g || g.status !== 'playing' || g.timeControl === 'untimed') return;
    if (g.whiteClockMs === liveWhiteRef.current && g.blackClockMs === liveBlackRef.current) return;
    const updated: ActiveGameRecord = {
      ...g,
      whiteClockMs: liveWhiteRef.current,
      blackClockMs: liveBlackRef.current,
      updatedAt: Date.now(),
    };
    activeGameRef.current = updated;
    void saveActiveGame(updated);
  }, []);

  // Pause & persist clocks on tab switch or app backgrounding
  useEffect(() => {
    if (!visible) {
      flushClocksToStore();
      return;
    }
    const onVis = () => {
      if (document.hidden) {
        flushClocksToStore();
      } else {
        lastTickRef.current = Date.now();
      }
    };
    const onHide = () => flushClocksToStore();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', onHide);
    };
  }, [visible, flushClocksToStore]);

  // Live clock tick (only when Game tab is visible, document is visible, game is playing, timed)
  useEffect(() => {
    if (
      !visible ||
      !activeGame ||
      activeGame.status !== 'playing' ||
      activeGame.timeControl === 'untimed'
    ) {
      return;
    }
    lastTickRef.current = Date.now();
    const id = setInterval(() => {
      if (document.hidden) {
        lastTickRef.current = Date.now();
        return;
      }
      const g = activeGameRef.current;
      if (!g || g.status !== 'playing' || g.timeControl === 'untimed') return;
      const now = Date.now();
      const dt = Math.max(0, Math.min(2000, now - lastTickRef.current));
      lastTickRef.current = now;

      const currentTurn: Color = g.movesUci.length % 2 === 0 ? 'w' : 'b';
      if (currentTurn === 'w' && liveWhiteRef.current !== null) {
        const next = Math.max(0, liveWhiteRef.current - dt);
        liveWhiteRef.current = next;
        setLiveWhiteMs(next);
        if (next <= 0) {
          clearInterval(id);
          const { chess: board } = replayGame(g.movesUci);
          const blackCanMate = hasSufficientMaterialForSide(board, 'b');
          const res = blackCanMate ? '0-1' : '1/2-1/2';
          const out: GameOutcome = !blackCanMate
            ? 'draw'
            : g.playerColor === 'b'
              ? 'win'
              : 'loss';
          void finalizeGame(g, res, 'timeout', out);
        }
      } else if (currentTurn === 'b' && liveBlackRef.current !== null) {
        const next = Math.max(0, liveBlackRef.current - dt);
        liveBlackRef.current = next;
        setLiveBlackMs(next);
        if (next <= 0) {
          clearInterval(id);
          const { chess: board } = replayGame(g.movesUci);
          const whiteCanMate = hasSufficientMaterialForSide(board, 'w');
          const res = whiteCanMate ? '1-0' : '1/2-1/2';
          const out: GameOutcome = !whiteCanMate
            ? 'draw'
            : g.playerColor === 'w'
              ? 'win'
              : 'loss';
          void finalizeGame(g, res, 'timeout', out);
        }
      }
    }, 100);
    return () => {
      clearInterval(id);
      flushClocksToStore();
    };
  }, [visible, activeGame?.gameId, activeGame?.status, activeGame?.timeControl, finalizeGame, flushClocksToStore]);

  const commitMoveToGame = useCallback(
    async (
      game: ActiveGameRecord,
      from: string,
      to: string,
      promotion?: 'q' | 'r' | 'b' | 'n',
      oppHopelessAssessment?: boolean,
    ): Promise<boolean> => {
      const { chess: c } = replayGame(game.movesUci);
      let played: ReturnType<Chess['move']>;
      try {
        played = c.move({ from, to, promotion });
      } catch {
        return false;
      }

      if (played.captured) soundEngine.playCapture();
      else soundEngine.playMove();

      const tc = getTimeControlSpec(game.timeControl);
      const incMs = tc.incSec * 1000;
      const movedColor = played.color;
      let nextW = liveWhiteRef.current;
      let nextB = liveBlackRef.current;
      if (tc.baseSec !== null) {
        if (movedColor === 'w' && nextW !== null) {
          nextW = nextW + incMs;
          liveWhiteRef.current = nextW;
          setLiveWhiteMs(nextW);
        } else if (movedColor === 'b' && nextB !== null) {
          nextB = nextB + incMs;
          liveBlackRef.current = nextB;
          setLiveBlackMs(nextB);
        }
      }

      const moverClockAfter = movedColor === 'w' ? nextW : nextB;
      const uci = `${played.from}${played.to}${played.promotion ?? ''}`;
      const nextHopelessStreak =
        oppHopelessAssessment === undefined
          ? (game.hopelessStreak ?? 0)
          : oppHopelessAssessment
            ? (game.hopelessStreak ?? 0) + 1
            : 0;
      const nextGame: ActiveGameRecord = {
        ...game,
        movesUci: [...game.movesUci, uci],
        moveClocksMs: [...game.moveClocksMs, moverClockAfter],
        whiteClockMs: nextW,
        blackClockMs: nextB,
        hopelessStreak: nextHopelessStreak,
        updatedAt: Date.now(),
      };

      const end = inspectBoardEnd(c, game.playerColor);
      if (end) {
        await finalizeGame(nextGame, end.result, end.reason, end.outcome);
      } else {
        await saveActiveGame(nextGame);
        onActiveGameChange(nextGame);
      }
      return true;
    },
    [finalizeGame, onActiveGameChange],
  );

  // Trigger opponent turn automatically whenever it's the opponent's move
  useEffect(() => {
    if (!visible || !isOpponentTurn || !activeGame || !coordinator) {
      return;
    }
    const controller = new AbortController();
    oppAbortRef.current = controller;
    setThinking(true);
    setMoveError(null);

    const gameSnapshot: ActiveGameRecord = {
      ...activeGame,
      whiteClockMs: liveWhiteRef.current,
      blackClockMs: liveBlackRef.current,
    };
    const startedAt = Date.now();

    void (async () => {
      try {
        const chosen = await selectOpponentMove({
          game: gameSnapshot,
          fen,
          coordinator,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        // Wait remaining simulated / human think time (capped so UI stays snappy)
        const elapsed = Date.now() - startedAt;
        const remainingWait = Math.max(0, chosen.targetThinkMs - elapsed);
        if (remainingWait > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, remainingWait);
            controller.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
        }
        if (controller.signal.aborted) return;

        // Verify game is still active and at the same ply before committing
        const latest = activeGameRef.current;
        if (
          !latest ||
          latest.status !== 'playing' ||
          latest.gameId !== gameSnapshot.gameId ||
          latest.movesUci.length !== gameSnapshot.movesUci.length
        ) {
          return;
        }

        const parsed = parseUciMove(chosen.moveUci);
        if (!parsed) throw new Error(`Invalid engine move: ${chosen.moveUci}`);
        const ok = await commitMoveToGame(
          latest,
          parsed.from,
          parsed.to,
          parsed.promotion as 'q' | 'r' | 'b' | 'n' | undefined,
          chosen.playerHopeless,
        );
        if (!ok) {
          // Emergency fallback to first legal move if engine somehow returned illegal UCI
          const { chess: fallbackBoard } = replayGame(latest.movesUci);
          const first = fallbackBoard.moves({ verbose: true })[0];
          if (first) {
            await commitMoveToGame(
              latest,
              first.from,
              first.to,
              first.promotion as 'q' | 'r' | 'b' | 'n' | undefined,
              chosen.playerHopeless,
            );
          }
        }
      } catch (err) {
        if (err instanceof EngineAbortedError || controller.signal.aborted) return;
        setMoveError(err instanceof Error ? err.message : 'Opponent move failed');
      } finally {
        if (oppAbortRef.current === controller) {
          oppAbortRef.current = null;
          setThinking(false);
        }
      }
    })();

    return () => {
      controller.abort();
      setThinking(false);
    };
  }, [
    visible,
    isOpponentTurn,
    activeGame?.gameId,
    activeGame?.movesUci.length,
    activeGame?.status,
    coordinator,
    fen,
    commitMoveToGame,
    retryNonce,
  ]);

  const handleRollDie = () => {
    if (rolling) return;
    setRolling(true);
    setMoveError(null);
    setTimeout(() => {
      const playerColor: Color = Math.random() < 0.5 ? 'w' : 'b';
      const opponentElo = matchOpponentElo(ratingRef.current.elo);
      const tc = getTimeControlSpec(selectedTc);
      const startClockMs = tc.baseSec !== null ? tc.baseSec * 1000 : null;
      const effectiveEngine: GameOpponentEngine =
        opponentEnginePref === 'allie' && allieReady ? 'allie' : 'stockfish';

      const newGame: ActiveGameRecord = {
        id: 'current',
        gameId: `g_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        playerColor,
        opponentEngine: effectiveEngine,
        opponentElo,
        playerEloAtStart: ratingRef.current.elo,
        timeControl: selectedTc,
        movesUci: [],
        moveClocksMs: [],
        whiteClockMs: startClockMs,
        blackClockMs: startClockMs,
        status: 'playing',
        result: null,
        endReason: null,
        playerOutcome: null,
        eloAfter: null,
        eloDelta: null,
        hopelessStreak: 0,
        flaggedPlies: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      liveWhiteRef.current = startClockMs;
      liveBlackRef.current = startClockMs;
      setLiveWhiteMs(startClockMs);
      setLiveBlackMs(startClockMs);
      void saveActiveGame(newGame);
      onActiveGameChange(newGame);
      setRolling(false);
    }, 440);
  };

  const handlePlayerMove = (
    from: string,
    to: string,
    promotion?: 'q' | 'r' | 'b' | 'n',
  ): boolean => {
    if (!activeGame || !isPlayerTurn) return false;
    // Validate synchronously so react-chessboard snaps cleanly
    const { chess: test } = replayGame(activeGame.movesUci);
    try {
      test.move({ from, to, promotion });
    } catch {
      return false;
    }
    void commitMoveToGame(activeGame, from, to, promotion);
    return true;
  };

  const handleResignClick = async () => {
    const g = activeGameRef.current;
    if (!g || g.status !== 'playing') return;

    if (!confirmResign) {
      setConfirmResign(true);
      if (resignTimerRef.current) clearTimeout(resignTimerRef.current);
      resignTimerRef.current = setTimeout(() => {
        setConfirmResign(false);
        resignTimerRef.current = null;
      }, 4000);
      return;
    }

    if (resignTimerRef.current) {
      clearTimeout(resignTimerRef.current);
      resignTimerRef.current = null;
    }
    setConfirmResign(false);
    oppAbortRef.current?.abort();
    const res: '1-0' | '0-1' = g.playerColor === 'w' ? '0-1' : '1-0';
    await finalizeGame(g, res, 'resignation', 'loss');
  };

  const handleToggleFlagCurrentPly = async () => {
    const g = activeGameRef.current;
    if (!g || g.status !== 'playing') return;
    // Flag the current player decision ply; if opponent is thinking right after player moved,
    // allow toggling the flag on the player's just-played ply.
    const currentPly =
      g.movesUci.length % 2 === (g.playerColor === 'w' ? 0 : 1)
        ? g.movesUci.length
        : g.movesUci.length - 1;
    if (currentPly < 0) return;

    const existing = new Set(g.flaggedPlies ?? []);
    if (existing.has(currentPly)) {
      existing.delete(currentPly);
    } else {
      existing.add(currentPly);
    }
    const updated: ActiveGameRecord = {
      ...g,
      flaggedPlies: [...existing].sort((a, b) => a - b),
      updatedAt: Date.now(),
    };
    activeGameRef.current = updated;
    await saveActiveGame(updated);
    onActiveGameChange(updated);
  };

  const handleNewGame = async () => {
    oppAbortRef.current?.abort();
    setFlaggedReviewOpen(false);
    await clearActiveGame();
    onActiveGameChange(null);
    setMoveError(null);
  };

  // ---------- Lobby State (SVG Die) ----------
  if (!activeGame) {
    const activeEngineLabel =
      opponentEnginePref === 'allie' && allieReady ? 'Allie 2.2' : 'Stockfish';
    return (
      <main className="game-lobby">
        <div className="lobby-elo-block">
          <span className="lobby-elo-label">GAME ELO</span>
          <span className="lobby-elo-value">{rating.elo}</span>
        </div>

        <div className="tc-selector" role="group" aria-label="Time control">
          {TIME_CONTROLS.map((tc) => (
            <button
              key={tc.id}
              type="button"
              className={`tc-pill${selectedTc === tc.id ? ' active' : ''}`}
              onClick={() => setSelectedTc(tc.id)}
            >
              {tc.label}
            </button>
          ))}
        </div>

        <div className="die-stage">
          <DieButton rolling={rolling} onRoll={handleRollDie} />
          <span className="die-caption">
            {rolling ? 'Rolling…' : 'Tap to roll White or Black'}
          </span>
        </div>

        <span className="lobby-engine-note">
          Opponent: {activeEngineLabel}
          {opponentEnginePref === 'allie' && !allieReady
            ? ' (upload Allie model in Settings)'
            : ''}
        </span>
      </main>
    );
  }

  // ---------- Active / Finished Match State ----------
  const oppColor: Color = activeGame.playerColor === 'w' ? 'b' : 'w';
  const oppClockMs = oppColor === 'w' ? liveWhiteMs : liveBlackMs;
  const playerClockMs = activeGame.playerColor === 'w' ? liveWhiteMs : liveBlackMs;
  const oppName = activeGame.opponentEngine === 'allie' ? 'Allie 2.2' : 'Stockfish';
  const isTimed = activeGame.timeControl !== 'untimed';
  const canResign =
    activeGame.status === 'playing' &&
    canResignPosition(chess, activeGame.playerColor, activeGame.hopelessStreak ?? 0);
  const flagTargetPly =
    activeGame.status === 'playing'
      ? isPlayerTurn
        ? activeGame.movesUci.length
        : activeGame.movesUci.length - 1
      : -1;
  const isCurrentPlyFlagged =
    flagTargetPly >= 0 && (activeGame.flaggedPlies ?? []).includes(flagTargetPly);
  const validFinishedFlagCount =
    activeGame.status === 'finished'
      ? (activeGame.flaggedPlies ?? []).filter((p) => p >= 0 && p < activeGame.movesUci.length).length
      : 0;
  const outcomeHeading =
    activeGame.playerOutcome === 'win'
      ? 'You Won'
      : activeGame.playerOutcome === 'loss'
        ? 'You Lost'
        : 'Draw';
  const deltaStr =
    activeGame.eloDelta !== null
      ? activeGame.eloDelta >= 0
        ? `+${activeGame.eloDelta}`
        : `${activeGame.eloDelta}`
      : '';

  return (
    <main className="puzzle-main">
      <div className="player-strip">
        <div className="player-identity">
          <span className={`turn-dot ${oppColor}`} />
          <span className="player-name">{oppName}</span>
          <span className="elo-chip">{activeGame.opponentElo}</span>
          {thinking && <span className="thinking-dot" aria-label="Thinking" />}
        </div>
        {isTimed && (
          <span
            className={`game-clock${
              activeGame.status === 'playing' && turn === oppColor ? ' active' : ''
            }${(oppClockMs ?? 0) < 30_000 ? ' low' : ''}`}
          >
            {formatClock(oppClockMs)}
          </span>
        )}
      </div>

      <ChessBoardView
        boardId="active-game-board"
        fen={fen}
        orientation={activeGame.playerColor}
        interactive={isPlayerTurn && !thinking}
        lastMoveSquares={lastMove}
        onMove={handlePlayerMove}
      />

      <div className="player-strip">
        <div className="player-identity">
          <span className={`turn-dot ${activeGame.playerColor}`} />
          <span className="player-name">You</span>
          <span className="elo-chip">
            {activeGame.status === 'finished' && activeGame.eloAfter !== null
              ? activeGame.eloAfter
              : activeGame.playerEloAtStart}
          </span>
        </div>
        <div className="player-strip-right">
          {activeGame.status === 'playing' && flagTargetPly >= 0 && (
            <button
              type="button"
              className={`flag-btn${isCurrentPlyFlagged ? ' flagged' : ''}`}
              aria-pressed={isCurrentPlyFlagged}
              aria-label={isCurrentPlyFlagged ? 'Unflag position' : 'Flag position for later study'}
              title={isCurrentPlyFlagged ? 'Flagged for post-game study' : 'Flag position for later study'}
              onClick={() => void handleToggleFlagCurrentPly()}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill={isCurrentPlyFlagged ? 'currentColor' : 'none'}
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" />
                <line x1="4" y1="22" x2="4" y2="15" />
              </svg>
            </button>
          )}
          {canResign && (
            <button
              type="button"
              className={`resign-btn${confirmResign ? ' confirming' : ''}`}
              onClick={() => void handleResignClick()}
            >
              {confirmResign ? 'Confirm resign?' : 'Resign'}
            </button>
          )}
          {isTimed && (
            <span
              className={`game-clock${
                activeGame.status === 'playing' && turn === activeGame.playerColor ? ' active' : ''
              }${(playerClockMs ?? 0) < 30_000 ? ' low' : ''}`}
            >
              {formatClock(playerClockMs)}
            </span>
          )}
        </div>
      </div>

      {moveError && (
        <div className="game-error-row">
          <span className="error-note">{moveError}</span>
          <button
            type="button"
            className="pill-btn pill-secondary"
            onClick={() => {
              setMoveError(null);
              setRetryNonce((n) => n + 1);
            }}
          >
            Try again
          </button>
        </div>
      )}

      {activeGame.status === 'finished' && (
        <div
          className={`result-strip ${
            activeGame.playerOutcome === 'win'
              ? 'pass'
              : activeGame.playerOutcome === 'loss'
                ? 'fail'
                : 'draw'
          }`}
        >
          <div className="result-copy">
            <div
              className={`result-verdict ${
                activeGame.playerOutcome === 'win'
                  ? 'pass'
                  : activeGame.playerOutcome === 'loss'
                    ? 'fail'
                    : 'draw'
              }`}
            >
              {outcomeHeading} · {reasonLabel(activeGame.endReason)}
            </div>
            <div className="result-takeaway">
              Elo {activeGame.playerEloAtStart} → {activeGame.eloAfter} ({deltaStr})
            </div>
          </div>
          <div className="strip-actions">
            {validFinishedFlagCount > 0 && (
              <button
                type="button"
                className="pill-btn pill-why"
                onClick={() => setFlaggedReviewOpen(true)}
              >
                Flagged ({validFinishedFlagCount})
              </button>
            )}
            <button
              type="button"
              className="pill-btn pill-next"
              onClick={() => void handleNewGame()}
            >
              New Game
            </button>
          </div>
        </div>
      )}

      {activeGame.status === 'finished' && (
        <FlaggedReviewModal
          open={flaggedReviewOpen}
          game={activeGame}
          coordinator={coordinator}
          hasApiKey={hasApiKey}
          onClose={() => setFlaggedReviewOpen(false)}
          onAskCoach={onAskCoachForPosition}
        />
      )}
    </main>
  );
}
