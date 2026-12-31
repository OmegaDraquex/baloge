import { Chess } from 'chess.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Arrow } from 'react-chessboard';
import { soundEngine } from '../audio/soundEngine.ts';
import { type CoachExplanation, buildOfflineExplanation } from '../core/offlineTemplates.ts';
import { type ActivePuzzle, evaluateUserMove } from '../core/puzzleRunner.ts';
import { extractVerifiedFacts } from '../core/tactics.ts';
import { parseUciMove } from '../core/types.ts';
import { ChessBoardView } from './ChessBoardView.tsx';
import { WhySheet } from './WhySheet.tsx';

export const GIVE_UP_DELAY_MS = 15_000;

export interface AttemptOutcomeInfo {
  outcome: 'pass' | 'fail';
  playedUci: string;
  playedSan: string;
  expectedUci: string;
  fenBefore: string;
  fenAfter: string;
  offlineExplanation: CoachExplanation;
  byAlternateMate?: boolean;
  isRedemption?: boolean;
  gaveUp?: boolean;
}

interface PuzzleScreenProps {
  active: ActivePuzzle | null;
  isRedemption?: boolean;
  loadingPack: boolean;
  packError: string | null;
  attempt: AttemptOutcomeInfo | null;
  whyOpen: boolean;
  whyExplanation: CoachExplanation | null;
  whyLoading: boolean;
  whyError: string | null;
  hasApiKey: boolean;
  onAttemptComplete: (info: AttemptOutcomeInfo, durationMs: number) => void;
  onOpenWhy: () => void;
  onCloseWhy: () => void;
  onFollowUpWhy: (q: string) => void;
  onNext: () => void;
}

export function PuzzleScreen(props: PuzzleScreenProps) {
  const { active, loadingPack, packError, attempt, whyOpen } = props;

  const [fen, setFen] = useState<string>('');
  const [stepIndex, setStepIndex] = useState(0);
  const [lastMoveSquares, setLastMoveSquares] = useState<{ from: string; to: string } | null>(null);
  const [lockedForReply, setLockedForReply] = useState(false);
  const [showGiveUp, setShowGiveUp] = useState(false);

  const activeElapsedMsRef = useRef<number>(0);
  const visibleStartRef = useRef<number | null>(Date.now());
  const replyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const getActiveDurationMs = (): number => {
    const running =
      visibleStartRef.current !== null ? Math.max(0, Date.now() - visibleStartRef.current) : 0;
    return Math.round(activeElapsedMsRef.current + running);
  };

  useEffect(() => {
    if (!active || attempt || typeof document === 'undefined') return;
    const onVisibility = () => {
      if (document.hidden) {
        if (visibleStartRef.current !== null) {
          activeElapsedMsRef.current += Math.max(0, Date.now() - visibleStartRef.current);
          visibleStartRef.current = null;
        }
      } else if (visibleStartRef.current === null) {
        visibleStartRef.current = Date.now();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, attempt]);

  useEffect(() => {
    if (replyTimerRef.current) clearTimeout(replyTimerRef.current);
    if (setupTimerRef.current) clearTimeout(setupTimerRef.current);
    setLockedForReply(false);
    setStepIndex(0);
    setLastMoveSquares(null);
    setShowGiveUp(false);

    if (!active) return;

    activeElapsedMsRef.current = 0;
    visibleStartRef.current =
      typeof document !== 'undefined' && document.hidden ? null : Date.now();
    if (active.setupMoveUci) {
      setFen(active.initialFen);
      const parsed = parseUciMove(active.setupMoveUci);
      let setupIsCapture = false;
      if (parsed) {
        try {
          const c = new Chess(active.initialFen);
          setupIsCapture = Boolean(c.get(parsed.to as never));
        } catch {
          // Ignore
        }
      }
      setupTimerRef.current = setTimeout(() => {
        setFen(active.decisionFen);
        if (parsed) setLastMoveSquares({ from: parsed.from, to: parsed.to });
        if (setupIsCapture) soundEngine.playCapture();
        else soundEngine.playMove();
      }, 280);
    } else {
      setFen(active.decisionFen);
    }

    return () => {
      if (replyTimerRef.current) clearTimeout(replyTimerRef.current);
      if (setupTimerRef.current) clearTimeout(setupTimerRef.current);
    };
  }, [active]);

  // Reveal "Don't see it" quietly after 15s of active foreground thinking time
  useEffect(() => {
    if (!active || attempt || showGiveUp) return;
    const id = setInterval(() => {
      if (getActiveDurationMs() >= GIVE_UP_DELAY_MS) {
        setShowGiveUp(true);
      }
    }, 500);
    return () => clearInterval(id);
  }, [active, attempt, showGiveUp]);

  const handleGiveUp = () => {
    if (!active || attempt || lockedForReply || !fen) return;
    const expectedUci = active.expectedLine[stepIndex];
    if (!expectedUci) return;
    soundEngine.playMiss();
    const durationMs = getActiveDurationMs();
    const facts = extractVerifiedFacts({
      fenBefore: fen,
      bestUci: expectedUci,
    });
    const offline = buildOfflineExplanation(facts, 'fail');
    props.onAttemptComplete(
      {
        outcome: 'fail',
        playedUci: '',
        playedSan: '',
        expectedUci,
        fenBefore: fen,
        fenAfter: fen,
        offlineExplanation: offline,
        gaveUp: true,
      },
      durationMs,
    );
  };

  const executeMove = (from: string, to: string, promo?: 'q' | 'r' | 'b' | 'n'): boolean => {
    if (!active || attempt || lockedForReply || !fen) return false;
    const uci = `${from}${to}${promo ?? ''}`;
    const fenBefore = fen;
    let isCapture = false;
    try {
      const pre = new Chess(fenBefore);
      const movingPiece = pre.get(from as never);
      const targetPiece = pre.get(to as never);
      isCapture =
        Boolean(targetPiece) || (movingPiece?.type === 'p' && from[0] !== to[0]);
    } catch {
      // Ignore
    }

    const evalResult = evaluateUserMove(active, fenBefore, stepIndex, uci);

    if (evalResult.kind === 'illegal') {
      return false;
    }

    setLastMoveSquares({ from, to });

    if (evalResult.kind === 'wrong') {
      setFen(evalResult.afterWrongFen);
      soundEngine.playMiss();
      const durationMs = getActiveDurationMs();
      const facts = extractVerifiedFacts({
        fenBefore,
        playedUci: evalResult.playedUci,
        bestUci: evalResult.expectedUci,
      });
      const offline = buildOfflineExplanation(facts, 'fail');
      props.onAttemptComplete(
        {
          outcome: 'fail',
          playedUci: evalResult.playedUci,
          playedSan: evalResult.playedSan,
          expectedUci: evalResult.expectedUci,
          fenBefore,
          fenAfter: evalResult.afterWrongFen,
          offlineExplanation: offline,
        },
        durationMs,
      );
      return true;
    }

    if (evalResult.kind === 'solved') {
      setFen(evalResult.nextFen);
      if (isCapture) soundEngine.playCapture();
      else soundEngine.playMove();
      soundEngine.playSolved();
      const durationMs = getActiveDurationMs();
      const facts = extractVerifiedFacts({
        fenBefore,
        playedUci: evalResult.playedUci,
        bestUci: evalResult.playedUci,
      });
      const offline = buildOfflineExplanation(facts, 'pass');
      props.onAttemptComplete(
        {
          outcome: 'pass',
          playedUci: evalResult.playedUci,
          playedSan: evalResult.playedSan,
          expectedUci: evalResult.playedUci,
          fenBefore,
          fenAfter: evalResult.nextFen,
          offlineExplanation: offline,
          byAlternateMate: evalResult.byAlternateMate,
          isRedemption: Boolean(props.isRedemption),
        },
        durationMs,
      );
      return true;
    }

    // Intermediate step correct -> animate opponent reply
    setFen(evalResult.afterPlayerFen);
    if (isCapture) soundEngine.playCapture();
    else soundEngine.playMove();
    setLockedForReply(true);
    const replyParsed = parseUciMove(evalResult.replyUci);
    let replyIsCapture = false;
    if (replyParsed) {
      try {
        const afterUser = new Chess(evalResult.afterPlayerFen);
        const rPiece = afterUser.get(replyParsed.from as never);
        const rTarget = afterUser.get(replyParsed.to as never);
        replyIsCapture =
          Boolean(rTarget) ||
          (rPiece?.type === 'p' && replyParsed.from[0] !== replyParsed.to[0]);
      } catch {
        // Ignore
      }
    }
    replyTimerRef.current = setTimeout(() => {
      setFen(evalResult.afterReplyFen);
      if (replyParsed) {
        setLastMoveSquares({ from: replyParsed.from, to: replyParsed.to });
      }
      if (replyIsCapture) soundEngine.playCapture();
      else soundEngine.playMove();
      setStepIndex(evalResult.nextStepIndex);
      setLockedForReply(false);
    }, 320);

    return true;
  };

  const boardArrows = useMemo<Arrow[]>(() => {
    if (whyOpen && props.whyExplanation) {
      return props.whyExplanation.board_arrows.map((a) => ({
        startSquare: a.from,
        endSquare: a.to,
        color: a.kind === 'best' ? 'rgba(45, 212, 191, 0.88)' : 'rgba(248, 113, 113, 0.88)',
      }));
    }
    if (attempt?.gaveUp) {
      const best = parseUciMove(attempt.expectedUci);
      if (best) {
        return [
          {
            startSquare: best.from,
            endSquare: best.to,
            color: 'rgba(45, 212, 191, 0.88)',
          },
        ];
      }
    }
    return [];
  }, [whyOpen, props.whyExplanation, attempt]);

  const displayFen =
    whyOpen && attempt ? attempt.fenBefore : fen || active?.decisionFen || 'start';
  const turnColor = active?.playerColor ?? 'w';

  return (
    <main className="puzzle-main">
      {loadingPack && <div className="empty-state">Loading puzzle pack…</div>}

      {!loadingPack && packError && (
        <div className="empty-state">
          <p className="error-note">{packError}</p>
          <p className="hint-note" style={{ marginTop: 8 }}>
            Import a PGN game above or rebuild public/puzzles.lpz2.
          </p>
        </div>
      )}

      {!loadingPack && active && (
        <>
          <div className="turn-caption">
            <span className="turn-indicator">
              <span className={`turn-dot ${turnColor}`} />
              {turnColor === 'w' ? 'White to move' : 'Black to move'}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              {active.source === 'pgn_import' && (
                <span className="source-tag">
                  {active.record.themes.includes('flagged') ? 'Flagged' : 'Your blunder'}
                </span>
              )}
            </div>
          </div>

          <ChessBoardView
            boardId="primary-puzzle-board"
            fen={fen || active.decisionFen}
            displayFen={displayFen}
            orientation={turnColor}
            interactive={!attempt && !lockedForReply}
            lastMoveSquares={lastMoveSquares}
            arrows={boardArrows}
            onMove={executeMove}
          />

          {!attempt && !lockedForReply && showGiveUp && (
            <div className="giveup-row">
              <button type="button" className="giveup-btn" onClick={handleGiveUp}>
                Don&apos;t see it
              </button>
            </div>
          )}

          {attempt && (
            <div className={`result-strip ${attempt.outcome}`}>
              <div className="result-copy">
                <div className={`result-verdict ${attempt.outcome}`}>
                  {attempt.outcome === 'pass'
                    ? attempt.byAlternateMate
                      ? 'Pass · Checkmate'
                      : attempt.isRedemption
                        ? 'Pass · Redemption'
                        : 'Pass'
                    : 'Fail'}
                </div>
                <div className="result-takeaway">
                  {attempt.offlineExplanation.headline}
                </div>
              </div>
              <div className="strip-actions">
                <button type="button" className="pill-btn pill-why" onClick={props.onOpenWhy}>
                  Why?
                </button>
                <button type="button" className="pill-btn pill-next" onClick={props.onNext}>
                  Next
                </button>
              </div>
            </div>
          )}

          {whyOpen && props.whyExplanation && (
            <WhySheet
              explanation={props.whyExplanation}
              loading={props.whyLoading}
              errorMessage={props.whyError}
              hasApiKey={props.hasApiKey}
              onFollowUp={props.onFollowUpWhy}
              onClose={props.onCloseWhy}
            />
          )}
        </>
      )}
    </main>
  );
}
