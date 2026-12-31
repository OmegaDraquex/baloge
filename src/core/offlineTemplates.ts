import type { VerifiedTacticalFacts } from './tactics.ts';
import { type Square, parseUciMove } from './types.ts';

export interface BoardArrowSpec {
  from: Square;
  to: Square;
  kind: 'best' | 'threat';
}

export interface CoachExplanation {
  headline: string;
  why_it_worked_or_failed: string;
  better_move_idea: string;
  cited_moves_san: string[];
  board_arrows: BoardArrowSpec[];
  source: 'offline' | 'llm' | 'cache';
}

function makeArrow(uci: string | undefined, kind: 'best' | 'threat'): BoardArrowSpec | null {
  if (!uci) return null;
  const parsed = parseUciMove(uci);
  if (!parsed || parsed.from === parsed.to) return null;
  return { from: parsed.from, to: parsed.to, kind };
}

export function buildOfflineExplanation(
  facts: VerifiedTacticalFacts,
  outcome: 'pass' | 'fail' | 'blunder_preview',
): CoachExplanation {
  const arrows: BoardArrowSpec[] = [];
  const cited: string[] = [];

  const bestArrow = makeArrow(facts.bestUci, 'best');
  if (bestArrow) arrows.push(bestArrow);
  if (facts.bestSan) cited.push(facts.bestSan);

  const firstHanging = facts.playedHangingAfter[0];
  const firstFork = facts.bestForks[0];
  const firstPin = facts.bestPins[0];

  if (outcome === 'pass' || facts.playedIsCheckmate) {
    const moveSan = facts.playedSan ?? facts.bestSan ?? '';
    if (moveSan && !cited.includes(moveSan)) cited.push(moveSan);

    if (facts.playedIsCheckmate || facts.bestGivesCheckmate) {
      return {
        headline: facts.backRankThreat ? 'Back-rank checkmate' : 'Forced checkmate found',
        why_it_worked_or_failed: facts.backRankThreat
          ? `${moveSan} delivers checkmate because the king is trapped behind its own pawns.`
          : `${moveSan} ends the game immediately with no legal escape squares.`,
        better_move_idea: 'Recognize when the king runs out of flight squares before looking at material.',
        cited_moves_san: cited.slice(0, 3),
        board_arrows: arrows,
        source: 'offline',
      };
    }

    if (firstFork) {
      const targetNames = firstFork.targets.map((t) => `${t.piece} on ${t.square}`).join(' and ');
      return {
        headline: `Winning ${firstFork.piece} fork`,
        why_it_worked_or_failed: `${moveSan} hits both the ${targetNames} at once, so your opponent cannot save both.`,
        better_move_idea: 'Double attacks win material whenever the defender has too many fires to put out.',
        cited_moves_san: cited.slice(0, 3),
        board_arrows: arrows,
        source: 'offline',
      };
    }

    if (firstPin) {
      return {
        headline: `Decisive ${firstPin.pinnerPiece} pin`,
        why_it_worked_or_failed: `${moveSan} locks the ${firstPin.pinnedPiece} on ${firstPin.pinnedSquare} in front of the ${firstPin.behindPiece}.`,
        better_move_idea: 'Pinned pieces lose their ability to move or defend other squares.',
        cited_moves_san: cited.slice(0, 3),
        board_arrows: arrows,
        source: 'offline',
      };
    }

    if (facts.bestCapturePiece && facts.bestSeeDelta > 0) {
      return {
        headline: `Clean win of a ${facts.bestCapturePiece}`,
        why_it_worked_or_failed: `${moveSan} wins the ${facts.bestCapturePiece} cleanly, coming out ahead after any recaptures.`,
        better_move_idea: 'Always count attackers versus defenders on loose opponent pieces.',
        cited_moves_san: cited.slice(0, 3),
        board_arrows: arrows,
        source: 'offline',
      };
    }

    return {
      headline: 'Sharp tactical move',
      why_it_worked_or_failed: `${moveSan} creates the strongest forcing threat in the position.`,
      better_move_idea: 'Checks, captures, and direct threats keep the initiative on your side.',
      cited_moves_san: cited.slice(0, 3),
      board_arrows: arrows,
      source: 'offline',
    };
  }

  // Fail or blunder_preview
  if (facts.playedUci && outcome === 'blunder_preview') {
    const threatArrow = makeArrow(facts.playedUci, 'threat');
    if (threatArrow) arrows.push(threatArrow);
  }
  if (facts.playedSan && !cited.includes(facts.playedSan)) cited.push(facts.playedSan);

  const bestLabel = facts.bestSan ?? 'the best move';
  const hasPlayedMove = Boolean(facts.playedSan);
  const playedLabel = facts.playedSan ?? 'Passing up the tactic';

  let headline = hasPlayedMove ? `Missed ${bestLabel}` : `Solution: ${bestLabel}`;
  let why = hasPlayedMove
    ? `${playedLabel} misses the sharpest tactical chance in this position.`
    : `${bestLabel} is the key tactical move in this position.`;
  let idea = `Look closer at ${bestLabel} and the threats it creates immediately.`;

  if (facts.bestGivesCheckmate) {
    headline = hasPlayedMove ? `Missed mate with ${bestLabel}` : `Mate with ${bestLabel}`;
    why = hasPlayedMove
      ? `${playedLabel} lets the opponent survive when ${bestLabel} delivers checkmate right away.`
      : `${bestLabel} delivers checkmate immediately with no legal escape squares.`;
    idea = `${bestLabel} closes off every escape square around the enemy king.`;
  } else if (firstFork) {
    const targets = firstFork.targets.map((t) => t.piece).slice(0, 2).join(' and ');
    headline = hasPlayedMove ? `Missed ${firstFork.piece} fork` : `${firstFork.piece} fork: ${bestLabel}`;
    why = hasPlayedMove
      ? `${playedLabel} overlooks ${bestLabel}, which forks the ${targets}.`
      : `${bestLabel} forks the ${targets} at the same time.`;
    idea = `${bestLabel} hits two valuable targets at the same time.`;
  } else if (firstPin) {
    headline = hasPlayedMove ? `Missed pin with ${bestLabel}` : `Pin with ${bestLabel}`;
    why = hasPlayedMove
      ? `${playedLabel} misses the pin created by ${bestLabel} against the ${firstPin.pinnedPiece}.`
      : `${bestLabel} pins the ${firstPin.pinnedPiece} against the ${firstPin.behindPiece}.`;
    idea = `Line up sliding pieces against the opponent's king or undefended heavy pieces.`;
  } else if (firstHanging && hasPlayedMove) {
    headline = `Left ${firstHanging.piece} hanging`;
    why = `After ${playedLabel}, your ${firstHanging.piece} on ${firstHanging.square} is exposed without enough protection.`;
    idea = facts.bestSan
      ? `${bestLabel} keeps your pieces safe while keeping pressure on the board.`
      : 'Check which of your own pieces become undefended after every move.';
  } else if (facts.bestCapturePiece && facts.bestSeeDelta > 0) {
    headline = hasPlayedMove
      ? `Missed free ${facts.bestCapturePiece}`
      : `Win the ${facts.bestCapturePiece}: ${bestLabel}`;
    why = hasPlayedMove
      ? `${playedLabel} passes up ${bestLabel}, which captures the ${facts.bestCapturePiece} favorably.`
      : `${bestLabel} captures the ${facts.bestCapturePiece} favorably.`;
    idea = `Scan the board for undefended or poorly protected enemy pieces first.`;
  }

  return {
    headline: headline.split(/\s+/).slice(0, 8).join(' '),
    why_it_worked_or_failed: why,
    better_move_idea: idea,
    cited_moves_san: cited.slice(0, 4),
    board_arrows: arrows,
    source: 'offline',
  };
}
