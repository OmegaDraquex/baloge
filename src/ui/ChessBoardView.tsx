import { Chess } from 'chess.js';
import { useMemo, useState } from 'react';
import { Chessboard, type Arrow } from 'react-chessboard';
import { getLegalPromotionNeeded } from '../core/puzzleRunner.ts';
import type { Color } from '../core/types.ts';

const PROMO_GLYPHS: Record<'q' | 'r' | 'b' | 'n', { w: string; b: string }> = {
  q: { w: '♕', b: '♛' },
  r: { w: '♖', b: '♜' },
  b: { w: '♗', b: '♝' },
  n: { w: '♘', b: '♞' },
};

export interface ChessBoardViewProps {
  boardId: string;
  fen: string;
  /** Optional FEN to display (e.g. Puzzle "Why?" pre-move snapshot); falls back to `fen`. */
  displayFen?: string;
  orientation: Color;
  interactive: boolean;
  lastMoveSquares: { from: string; to: string } | null;
  arrows?: Arrow[];
  onMove: (from: string, to: string, promotion?: 'q' | 'r' | 'b' | 'n') => boolean;
}

export function ChessBoardView({
  boardId,
  fen,
  displayFen,
  orientation,
  interactive,
  lastMoveSquares,
  arrows = [],
  onMove,
}: ChessBoardViewProps) {
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);
  const [pendingPromo, setPendingPromo] = useState<{ from: string; to: string } | null>(null);

  const effectiveSelected = interactive ? selectedSquare : null;

  const legalDestinations = useMemo(() => {
    if (!effectiveSelected || !fen || !interactive) return new Set<string>();
    try {
      const c = new Chess(fen);
      if (c.turn() !== orientation) return new Set<string>();
      const moves = c.moves({ square: effectiveSelected as never, verbose: true });
      return new Set(moves.map((m) => m.to));
    } catch {
      return new Set<string>();
    }
  }, [effectiveSelected, fen, interactive, orientation]);

  const commitMove = (from: string, to: string, promo?: 'q' | 'r' | 'b' | 'n'): boolean => {
    setSelectedSquare(null);
    setPendingPromo(null);
    return onMove(from, to, promo);
  };

  const handleSquareClick = ({ square }: { square: string }) => {
    if (!interactive || !fen) return;

    if (effectiveSelected === square) {
      setSelectedSquare(null);
      return;
    }

    if (effectiveSelected && legalDestinations.has(square)) {
      if (getLegalPromotionNeeded(fen, effectiveSelected, square)) {
        setPendingPromo({ from: effectiveSelected, to: square });
        return;
      }
      commitMove(effectiveSelected, square);
      return;
    }

    try {
      const c = new Chess(fen);
      const piece = c.get(square as never);
      if (piece && piece.color === orientation && c.turn() === orientation) {
        setSelectedSquare(square);
      } else {
        setSelectedSquare(null);
      }
    } catch {
      setSelectedSquare(null);
    }
  };

  const handlePieceDrop = ({
    sourceSquare,
    targetSquare,
  }: {
    sourceSquare: string;
    targetSquare: string | null;
  }): boolean => {
    if (!targetSquare || !interactive) {
      return false;
    }
    // Micro-drag landing on same square falls back to tap-to-select toggle
    if (sourceSquare === targetSquare) {
      handleSquareClick({ square: sourceSquare });
      return false;
    }
    if (getLegalPromotionNeeded(fen, sourceSquare, targetSquare)) {
      setPendingPromo({ from: sourceSquare, to: targetSquare });
      return false;
    }
    return commitMove(sourceSquare, targetSquare);
  };

  const squareStyles = useMemo(() => {
    const styles: Record<string, React.CSSProperties> = {};
    if (lastMoveSquares) {
      styles[lastMoveSquares.from] = { backgroundColor: 'rgba(246, 196, 120, 0.22)' };
      styles[lastMoveSquares.to] = { backgroundColor: 'rgba(246, 196, 120, 0.30)' };
    }
    if (effectiveSelected) {
      styles[effectiveSelected] = { backgroundColor: 'rgba(45, 212, 191, 0.38)' };
    }
    for (const dst of legalDestinations) {
      styles[dst] = {
        ...styles[dst],
        backgroundImage: 'radial-gradient(rgba(45, 212, 191, 0.55) 18%, transparent 19%)',
      };
    }
    return styles;
  }, [lastMoveSquares, effectiveSelected, legalDestinations]);

  return (
    <div className="board-frame">
      <Chessboard
        options={{
          id: boardId,
          position: displayFen || fen || 'start',
          boardOrientation: orientation === 'w' ? 'white' : 'black',
          darkSquareStyle: { backgroundColor: '#384252' },
          lightSquareStyle: { backgroundColor: '#556275' },
          squareStyles,
          showNotation: true,
          showAnimations: true,
          animationDurationInMs: 240,
          allowDragging: interactive,
          dragActivationDistance: 10,
          canDragPiece: ({ piece }) => interactive && piece.pieceType.startsWith(orientation),
          allowDrawingArrows: false,
          arrows,
          arrowOptions: {
            colors: {
              default: '#2dd4bf',
              shift: '#f87171',
              ctrl: '#f6c478',
              alt: '#60a5fa',
              meta: '#60a5fa',
            },
            color: '#2dd4bf',
            secondaryColor: '#f87171',
            tertiaryColor: '#f6c478',
            arrowLengthReducerDenominator: 8,
            sameTargetArrowLengthReducerDenominator: 4,
            arrowWidthDenominator: 5,
            activeArrowWidthMultiplier: 0.9,
            opacity: 0.85,
            activeOpacity: 0.65,
            arrowStartOffset: 0,
          },
          onPieceDrop: handlePieceDrop,
          onSquareClick: handleSquareClick,
        }}
      />

      {pendingPromo && interactive && (
        <div className="promo-overlay" onClick={() => setPendingPromo(null)}>
          <div className="promo-card" onClick={(e) => e.stopPropagation()}>
            {(['q', 'r', 'b', 'n'] as const).map((p) => (
              <button
                key={p}
                type="button"
                className="promo-btn"
                aria-label={`Promote to ${p}`}
                onClick={() => commitMove(pendingPromo.from, pendingPromo.to, p)}
              >
                {PROMO_GLYPHS[p][orientation]}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
