import { Chess } from 'chess.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { type Arrow, Chessboard } from 'react-chessboard';
import { type CoachExplanation, buildOfflineExplanation } from '../core/offlineTemplates.ts';
import { extractVerifiedFacts } from '../core/tactics.ts';
import { parseUciMove } from '../core/types.ts';
import type { EngineCoordinator } from '../engine/coordinator.ts';
import {
  type FlaggedPositionAnalysis,
  analyzeFlaggedPosition,
  stableBlunderId,
} from '../engine/pgnAnalyzer.ts';
import { createDueImportedCard } from '../fsrs/scheduler.ts';
import type { ActiveGameRecord } from '../game/types.ts';
import { getImportedPuzzle, seedImportedBlunder } from '../puzzles/store.ts';
import { WhySheet } from './WhySheet.tsx';

export interface FlaggedReviewItem {
  ply: number;
  moveNumber: number;
  fenBefore: string;
  playedUci: string;
  playedSan: string;
  bestMoveUci: string;
  bestMoveSan: string;
  playedWasBest: boolean;
  addedToQueue: boolean;
}

interface FlaggedReviewModalProps {
  open: boolean;
  game: ActiveGameRecord;
  coordinator: EngineCoordinator | null;
  hasApiKey: boolean;
  onClose: () => void;
  onAskCoach: (params: {
    fenBefore: string;
    playedUci: string;
    bestUci: string;
    offline: CoachExplanation;
    followUp?: string;
  }) => Promise<{ explanation: CoachExplanation; errorMessage?: string }>;
}

function uciToSanSafe(fen: string, uci: string): string {
  try {
    const c = new Chess(fen);
    const p = parseUciMove(uci);
    if (!p) return uci;
    return c.move(p).san;
  } catch {
    return uci;
  }
}

function replayToPly(movesUci: string[], targetPly: number): { fenBefore: string; playedUci: string } | null {
  if (targetPly < 0 || targetPly >= movesUci.length) return null;
  const chess = new Chess();
  for (let i = 0; i < targetPly; i++) {
    const p = parseUciMove(movesUci[i]);
    if (!p) return null;
    try {
      chess.move(p);
    } catch {
      return null;
    }
  }
  return { fenBefore: chess.fen(), playedUci: movesUci[targetPly] };
}

export function FlaggedReviewModal({
  open,
  game,
  coordinator,
  hasApiKey,
  onClose,
  onAskCoach,
}: FlaggedReviewModalProps) {
  const [items, setItems] = useState<FlaggedReviewItem[] | null>(null);
  const [loadingMsg, setLoadingMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [idx, setIdx] = useState(0);

  const [whyOpen, setWhyOpen] = useState(false);
  const [whyLoading, setWhyLoading] = useState(false);
  const [whyExplanation, setWhyExplanation] = useState<CoachExplanation | null>(null);
  const [whyError, setWhyError] = useState<string | null>(null);

  const cacheGameIdRef = useRef<string | null>(null);

  useEffect(() => {
    setWhyOpen(false);
    setWhyExplanation(null);
    setWhyError(null);
  }, [idx, open]);

  useEffect(() => {
    if (!open) return;
    if (cacheGameIdRef.current === game.gameId && items !== null) return;

    const validPlies = [...new Set(game.flaggedPlies ?? [])]
      .filter((p) => p >= 0 && p < game.movesUci.length)
      .sort((a, b) => a - b);

    if (validPlies.length === 0) {
      setItems([]);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    setError(null);
    setLoadingMsg(`Analyzing flagged position 1 of ${validPlies.length}…`);

    void (async () => {
      try {
        const results: FlaggedReviewItem[] = [];
        const highEngine = coordinator?.scoped('high') ?? null;

        for (let i = 0; i < validPlies.length; i++) {
          if (cancelled) return;
          const ply = validPlies[i];
          setLoadingMsg(`Analyzing flagged position ${i + 1} of ${validPlies.length}…`);

          const snap = replayToPly(game.movesUci, ply);
          if (!snap) continue;

          // Instant cache hit if the background miner already saved this flagged puzzle
          const cachedId = stableBlunderId(snap.fenBefore, snap.playedUci);
          const existing = await getImportedPuzzle(cachedId);
          if (existing) {
            results.push({
              ply,
              moveNumber: Math.floor(ply / 2) + 1,
              fenBefore: existing.fen,
              playedUci: existing.blunderMoveUci,
              playedSan: uciToSanSafe(existing.fen, existing.blunderMoveUci),
              bestMoveUci: existing.solutionMoves[0],
              bestMoveSan: uciToSanSafe(existing.fen, existing.solutionMoves[0]),
              playedWasBest: false,
              addedToQueue: true,
            });
            continue;
          }

          if (!highEngine) continue;
          const analyzed: FlaggedPositionAnalysis | null = await analyzeFlaggedPosition({
            movesUci: game.movesUci,
            ply,
            playerColor: game.playerColor,
            engine: highEngine,
            playerElo: game.playerEloAtStart,
            signal: controller.signal,
          });
          if (cancelled) return;
          if (!analyzed) continue;

          if (analyzed.record) {
            const card = await createDueImportedCard(analyzed.record.id, new Date());
            await seedImportedBlunder(analyzed.record, card);
          }

          results.push({
            ply,
            moveNumber: Math.floor(ply / 2) + 1,
            fenBefore: analyzed.fenBefore,
            playedUci: analyzed.playedUci,
            playedSan: analyzed.playedSan,
            bestMoveUci: analyzed.bestMoveUci,
            bestMoveSan: analyzed.bestMoveSan,
            playedWasBest: analyzed.playedWasBest,
            addedToQueue: Boolean(analyzed.record),
          });
        }

        if (!cancelled) {
          cacheGameIdRef.current = game.gameId;
          setItems(results);
          setIdx(0);
          setLoadingMsg(null);
        }
      } catch (err) {
        if (!cancelled && !controller.signal.aborted) {
          setError(err instanceof Error ? err.message : 'Failed to analyze flagged positions');
          setLoadingMsg(null);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, game, coordinator, items]);

  const current = items?.[idx] ?? null;

  const offlineExplanation = useMemo(() => {
    if (!current) return null;
    const facts = extractVerifiedFacts({
      fenBefore: current.fenBefore,
      playedUci: current.playedUci,
      bestUci: current.bestMoveUci,
    });
    return buildOfflineExplanation(facts, current.playedWasBest ? 'pass' : 'blunder_preview');
  }, [current]);

  const arrows = useMemo<Arrow[]>(() => {
    if (!current) return [];
    const list: Arrow[] = [];
    const best = parseUciMove(current.bestMoveUci);
    if (best) {
      list.push({
        startSquare: best.from,
        endSquare: best.to,
        color: 'rgba(45, 212, 191, 0.88)',
      });
    }
    if (!current.playedWasBest) {
      const played = parseUciMove(current.playedUci);
      if (played) {
        list.push({
          startSquare: played.from,
          endSquare: played.to,
          color: 'rgba(248, 113, 113, 0.85)',
        });
      }
    }
    return list;
  }, [current]);

  if (!open) return null;

  const triggerWhy = async (followUp?: string) => {
    if (!current || !offlineExplanation) return;
    setWhyOpen(true);
    setWhyLoading(true);
    setWhyError(null);
    setWhyExplanation(offlineExplanation);
    try {
      const res = await onAskCoach({
        fenBefore: current.fenBefore,
        playedUci: current.playedUci,
        bestUci: current.bestMoveUci,
        offline: offlineExplanation,
        followUp,
      });
      setWhyExplanation(res.explanation);
      setWhyError(res.errorMessage ?? null);
    } catch (err) {
      setWhyError(err instanceof Error ? err.message : 'Coach unavailable');
    } finally {
      setWhyLoading(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">Flagged Positions</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        {loadingMsg && <div className="hint-note">{loadingMsg}</div>}
        {error && <div className="error-note">{error}</div>}

        {!loadingMsg && items && items.length === 0 && (
          <div className="hint-note">No playable flagged positions from this game.</div>
        )}

        {!loadingMsg && current && (
          <>
            <div className="flagged-meta-row">
              <span className="hint-note">
                Move {current.moveNumber} ({idx + 1} of {items!.length})
              </span>
              {current.addedToQueue && <span className="source-tag">Added to Puzzles</span>}
            </div>

            <div className="board-frame" style={{ maxWidth: '100%' }}>
              <Chessboard
                options={{
                  id: `flagged-review-${current.ply}`,
                  position: current.fenBefore,
                  boardOrientation: game.playerColor === 'w' ? 'white' : 'black',
                  allowDragging: false,
                  allowDrawingArrows: false,
                  arrows,
                  darkSquareStyle: { backgroundColor: '#4b5563' },
                  lightSquareStyle: { backgroundColor: '#9ca3af' },
                }}
              />
            </div>

            <div className="flagged-summary">
              {current.playedWasBest ? (
                <span>
                  You played <strong>{current.playedSan}</strong> — already a top choice here.
                </span>
              ) : (
                <span>
                  You played <strong>{current.playedSan}</strong> · Recommended:{' '}
                  <strong>{current.bestMoveSan}</strong>
                </span>
              )}
            </div>

            <div className="flagged-actions-row">
              <button type="button" className="pill-btn pill-why" onClick={() => void triggerWhy()}>
                Why?
              </button>
              <div style={{ display: 'flex', gap: 8 }}>
                {items!.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="pill-btn pill-secondary"
                      disabled={idx === 0}
                      onClick={() => setIdx((i) => Math.max(0, i - 1))}
                    >
                      Prev
                    </button>
                    <button
                      type="button"
                      className="pill-btn pill-secondary"
                      disabled={idx >= items!.length - 1}
                      onClick={() => setIdx((i) => Math.min(items!.length - 1, i + 1))}
                    >
                      Next
                    </button>
                  </>
                )}
                <button type="button" className="pill-btn pill-next" onClick={onClose}>
                  Done
                </button>
              </div>
            </div>

            {whyOpen && whyExplanation && (
              <WhySheet
                explanation={whyExplanation}
                loading={whyLoading}
                errorMessage={whyError}
                hasApiKey={hasApiKey}
                onFollowUp={(q) => void triggerWhy(q)}
                onClose={() => setWhyOpen(false)}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
