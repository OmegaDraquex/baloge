import { useEffect, useMemo, useRef, useState } from 'react';
import { Chessboard, type Arrow } from 'react-chessboard';
import { type CoachExplanation, buildOfflineExplanation } from '../core/offlineTemplates.ts';
import { extractVerifiedFacts } from '../core/tactics.ts';
import type { Color, PgnImportBlunderRecord } from '../core/types.ts';
import { type AnalyzeProgress, analyzePgnForBlunders } from '../engine/pgnAnalyzer.ts';
import type { EnginePort } from '../engine/types.ts';
import { WhySheet } from './WhySheet.tsx';

interface ImportPgnModalProps {
  open: boolean;
  initialPgn: string;
  engine: EnginePort | null;
  hasApiKey: boolean;
  onClose: () => void;
  onBlundersExtracted: (blunders: PgnImportBlunderRecord[]) => Promise<void>;
  onAskCoach: (params: {
    blunder: PgnImportBlunderRecord;
    offline: CoachExplanation;
    followUp?: string;
  }) => Promise<{ explanation: CoachExplanation; errorMessage?: string }>;
}

export function ImportPgnModal({
  open,
  initialPgn,
  engine,
  hasApiKey,
  onClose,
  onBlundersExtracted,
  onAskCoach,
}: ImportPgnModalProps) {
  const [pgnText, setPgnText] = useState('');
  const [playerColor, setPlayerColor] = useState<Color>('w');
  const [analyzing, setAnalyzing] = useState(false);
  const [progress, setProgress] = useState<AnalyzeProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blunders, setBlunders] = useState<PgnImportBlunderRecord[] | null>(null);
  const [previewIdx, setPreviewIdx] = useState(0);

  const [whyOpen, setWhyOpen] = useState(false);
  const [whyLoading, setWhyLoading] = useState(false);
  const [whyExplanation, setWhyExplanation] = useState<CoachExplanation | null>(null);
  const [whyError, setWhyError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (open && initialPgn) {
      setPgnText(initialPgn);
      setError(null);
      setBlunders(null);
    }
  }, [open, initialPgn]);

  useEffect(() => {
    setWhyOpen(false);
    setWhyExplanation(null);
    setWhyError(null);
  }, [previewIdx]);

  const currentBlunder = blunders?.[previewIdx] ?? null;

  const offlinePreview = useMemo(() => {
    if (!currentBlunder) return null;
    const facts = extractVerifiedFacts({
      fenBefore: currentBlunder.fen,
      playedUci: currentBlunder.blunderMoveUci,
      bestUci: currentBlunder.solutionMoves[0],
    });
    return buildOfflineExplanation(facts, 'blunder_preview');
  }, [currentBlunder]);

  if (!open) return null;

  const handleAnalyze = async () => {
    if (!engine) {
      setError('Chess engine is still initializing. Try again in a moment.');
      return;
    }
    if (!pgnText.trim()) {
      setError('Paste a PGN game first.');
      return;
    }
    setError(null);
    setAnalyzing(true);
    setProgress({ phase: 'pass1', current: 0, total: 1, message: 'Starting analysis…' });
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const output = await analyzePgnForBlunders({
        rawPgn: pgnText,
        playerColor,
        engine,
        onProgress: (p) => setProgress(p),
        signal: controller.signal,
      });

      if (output.blunders.length > 0) {
        await onBlundersExtracted(output.blunders);
      }
      setBlunders(output.blunders);
      setPreviewIdx(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to analyze PGN');
    } finally {
      setAnalyzing(false);
      abortRef.current = null;
    }
  };

  const handleCancelOrClose = () => {
    abortRef.current?.abort();
    onClose();
  };

  const triggerWhy = async (followUp?: string) => {
    if (!currentBlunder || !offlinePreview) return;
    setWhyOpen(true);
    setWhyExplanation(offlinePreview);
    setWhyLoading(true);
    setWhyError(null);
    const res = await onAskCoach({ blunder: currentBlunder, offline: offlinePreview, followUp });
    setWhyExplanation(res.explanation);
    setWhyError(res.errorMessage ?? null);
    setWhyLoading(false);
  };

  const previewArrows: Arrow[] =
    whyOpen && whyExplanation
      ? whyExplanation.board_arrows.map((a) => ({
          startSquare: a.from,
          endSquare: a.to,
          color: a.kind === 'best' ? 'rgba(45, 212, 191, 0.88)' : 'rgba(248, 113, 113, 0.88)',
        }))
      : [];

  const pct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  return (
    <div className="modal-backdrop" onClick={handleCancelOrClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Import PGN">
        <div className="modal-header">
          <h2 className="modal-title">Import PGN</h2>
          <button type="button" className="icon-btn" onClick={handleCancelOrClose} aria-label="Close">
            ×
          </button>
        </div>

        {blunders === null && (
          <>
            <div>
              <label className="field-label">You played as</label>
              <div className="segmented">
                <button
                  type="button"
                  className={playerColor === 'w' ? 'active' : ''}
                  onClick={() => setPlayerColor('w')}
                  disabled={analyzing}
                >
                  White
                </button>
                <button
                  type="button"
                  className={playerColor === 'b' ? 'active' : ''}
                  onClick={() => setPlayerColor('b')}
                  disabled={analyzing}
                >
                  Black
                </button>
              </div>
            </div>

            <div>
              <label className="field-label" htmlFor="pgn-input">
                Game PGN
              </label>
              <textarea
                id="pgn-input"
                className="pgn-textarea"
                value={pgnText}
                onChange={(e) => setPgnText(e.target.value)}
                placeholder="1. e4 e5 2. Nf3 Nc6 ..."
                disabled={analyzing}
              />
            </div>

            {analyzing && progress && (
              <div className="progress-wrap">
                <div className="row-between">
                  <span className="hint-note">
                    {progress.phase === 'pass1' ? 'Pass 1 · Fast scan' : 'Pass 2 · Deep verify'}
                  </span>
                  <span className="hint-note">{pct}%</span>
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${pct}%` }} />
                </div>
                <span className="hint-note">{progress.message}</span>
              </div>
            )}

            {error && <p className="error-note">{error}</p>}

            <button
              type="button"
              className="primary-btn"
              onClick={handleAnalyze}
              disabled={analyzing || !pgnText.trim()}
            >
              {analyzing ? 'Analyzing…' : 'Find blunders'}
            </button>
          </>
        )}

        {blunders !== null && blunders.length === 0 && (
          <>
            <p className="hint-note">
              No major blunders found in that game. Nothing was added to your queue.
            </p>
            <button type="button" className="primary-btn" onClick={handleCancelOrClose}>
              Back to puzzles
            </button>
          </>
        )}

        {currentBlunder && offlinePreview && (
          <>
            <div className="row-between">
              <span className="hint-note">
                Blunder {previewIdx + 1} of {blunders!.length} · Added to queue
              </span>
              <button
                type="button"
                className="pill-btn pill-next"
                onClick={handleCancelOrClose}
              >
                Skip
              </button>
            </div>

            <div className="board-frame small">
              <Chessboard
                options={{
                  id: `preview-board-${currentBlunder.id}`,
                  position: currentBlunder.fen,
                  boardOrientation: currentBlunder.playerColor === 'w' ? 'white' : 'black',
                  darkSquareStyle: { backgroundColor: '#384252' },
                  lightSquareStyle: { backgroundColor: '#556275' },
                  showNotation: true,
                  allowDragging: false,
                  allowDrawingArrows: false,
                  arrows: previewArrows,
                }}
              />
            </div>

            <div className="result-strip fail">
              <div className="result-copy">
                <div className="result-verdict fail">
                  -{currentBlunder.winPctDrop.toFixed(0)}% win chance
                </div>
                <div className="result-takeaway">{offlinePreview.headline}</div>
              </div>
              <button type="button" className="pill-btn pill-why" onClick={() => triggerWhy()}>
                Why?
              </button>
            </div>

            {whyOpen && whyExplanation && (
              <WhySheet
                explanation={whyExplanation}
                loading={whyLoading}
                errorMessage={whyError}
                hasApiKey={hasApiKey}
                onFollowUp={(q) => triggerWhy(q)}
                onClose={() => setWhyOpen(false)}
              />
            )}

            {blunders!.length > 1 && (
              <div className="btn-row">
                <button
                  type="button"
                  className="pill-btn pill-secondary"
                  disabled={previewIdx === 0}
                  onClick={() => setPreviewIdx((i) => Math.max(0, i - 1))}
                >
                  Prev
                </button>
                <button
                  type="button"
                  className="pill-btn pill-secondary"
                  disabled={previewIdx >= blunders!.length - 1}
                  onClick={() => setPreviewIdx((i) => Math.min(blunders!.length - 1, i + 1))}
                >
                  Next
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
