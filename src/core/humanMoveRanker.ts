import { Chess, type Square as ChessSquare } from 'chess.js';
import type { PvLine } from '../engine/types.ts';
import {
  HUMAN_PREF_WIN_PCT_BAND,
  isSoundAlternativeMove,
  uciScoreToCp,
  winPct,
} from './evalMath.ts';
import { type UciMove, parseUciMove } from './types.ts';

export interface SoundCandidate {
  uci: UciMove;
  cp: number;
  forcedMate: boolean;
  pv: UciMove[];
  multipv: number;
}

const PIECE_VALUE: Record<string, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

const CENTER_SQUARES = new Set(['d4', 'e4', 'd5', 'e5', 'c4', 'f4', 'c5', 'f5']);

/**
 * Filter Stockfish MultiPV lines down to moves that are genuinely sound and avoid the blunder.
 */
export function selectSoundCandidates(params: {
  lines: PvLine[];
  excludedUci?: UciMove;
  evalAfterCp?: number;
}): SoundCandidate[] {
  const { lines, excludedUci, evalAfterCp } = params;
  if (lines.length === 0) return [];

  const pv1 = lines[0];
  const bestCp = uciScoreToCp(pv1.score);
  const bestForcedMate = pv1.score.type === 'mate' && pv1.score.value > 0;

  const seen = new Set<string>();
  const out: SoundCandidate[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const uci = line.pv[0];
    if (!uci || seen.has(uci) || uci === excludedUci) continue;
    const altCp = uciScoreToCp(line.score);
    const altForcedMate = line.score.type === 'mate' && line.score.value > 0;
    const ok =
      i === 0 ||
      isSoundAlternativeMove({
        bestCp,
        altCp,
        bestForcedMate,
        altForcedMate,
        evalAfterCp,
      });
    if (!ok) continue;
    seen.add(uci);
    out.push({
      uci,
      cp: altCp,
      forcedMate: altForcedMate,
      pv: line.pv,
      multipv: line.multipv,
    });
  }
  return out;
}

/**
 * Deterministic human-playability heuristic for breaking ties among near-equal engine moves.
 * Prefers forced mates, safe captures/recaptures, escaping attacked pieces, castling, and
 * piece development over obscure flank pawn moves or passive king shuffles.
 */
export function heuristicHumanScore(fen: string, uci: UciMove): number {
  const parsed = parseUciMove(uci);
  if (!parsed) return 0;

  let chess: Chess;
  try {
    chess = new Chess(fen);
  } catch {
    return 0;
  }

  const mover = chess.turn();
  const opp = mover === 'w' ? 'b' : 'w';
  const piece = chess.get(parsed.from as ChessSquare);
  if (!piece) return 0;

  const wasAttacked = chess.isAttacked(parsed.from as ChessSquare, opp);
  let played;
  try {
    played = chess.move(parsed);
  } catch {
    return 0;
  }

  let score = 0;

  if (chess.isCheckmate()) return 100;
  if (chess.isCheck()) score += 8;

  // Castling is very natural for humans
  if (played.san === 'O-O' || played.san === 'O-O-O') {
    score += 18;
  }

  // Captures & recaptures
  if (played.captured) {
    const capVal = PIECE_VALUE[played.captured] ?? 1;
    const moverVal = PIECE_VALUE[played.piece] ?? 1;
    const defended = chess.isAttacked(parsed.to as ChessSquare, opp);
    if (!defended) {
      score += 22 + capVal * 2;
    } else if (capVal >= moverVal) {
      score += 16 + (capVal - moverVal) * 2;
    } else {
      score += 4;
    }
  }

  // Escaping an attacked non-pawn piece to a safe square
  if (wasAttacked && piece.type !== 'p' && !chess.isAttacked(parsed.to as ChessSquare, opp)) {
    score += 18;
  }

  // Developing a minor piece off the back rank
  const backRank = mover === 'w' ? '1' : '8';
  if ((piece.type === 'n' || piece.type === 'b') && parsed.from[1] === backRank && parsed.to[1] !== backRank) {
    score += 12;
  }

  // Central presence
  if (CENTER_SQUARES.has(parsed.to)) {
    score += 6;
  }

  // Mildly penalize obscure flank pawn pushes (a3/h3/a6/h6) or passive king shuffles when equal moves exist
  if (piece.type === 'p' && (parsed.from[0] === 'a' || parsed.from[0] === 'h') && !played.captured) {
    score -= 6;
  }
  if (piece.type === 'k' && played.san !== 'O-O' && played.san !== 'O-O-O' && !wasAttacked && !played.captured) {
    score -= 8;
  }

  return score;
}

/**
 * Pick the most human-natural move from the near-optimal tier of Stockfish-verified candidates.
 * Uses Allie 2.2 log-probabilities when provided, falling back cleanly to `heuristicHumanScore`.
 */
export function pickPreferredHumanMove(params: {
  fen: string;
  candidates: SoundCandidate[];
  allieLogProbs?: Record<string, number> | null;
}): SoundCandidate | null {
  const { fen, candidates, allieLogProbs } = params;
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const best = candidates[0];
  const bestWin = winPct(best.cp);

  // Only promote an alternative to primary solution if it is genuinely near-optimal
  const nearOptimal = candidates.filter((c, idx) => {
    if (idx === 0) return true;
    if (best.forcedMate) return c.forcedMate;
    if (c.forcedMate) return true;
    if (best.cp >= 350 && c.cp >= 350) return true;
    return Math.max(0, bestWin - winPct(c.cp)) <= HUMAN_PREF_WIN_PCT_BAND;
  });

  if (nearOptimal.length === 1) return nearOptimal[0];

  // 1. Prefer Allie 2.2 human log-probability when available for all near-optimal candidates
  if (allieLogProbs) {
    const scored = nearOptimal
      .map((c) => ({ c, lp: allieLogProbs[c.uci] }))
      .filter((x): x is { c: SoundCandidate; lp: number } => typeof x.lp === 'number' && Number.isFinite(x.lp));
    if (scored.length === nearOptimal.length) {
      scored.sort((a, b) => b.lp - a.lp);
      return scored[0].c;
    }
  }

  // 2. Deterministic chess human-playability heuristic fallback
  let chosen = nearOptimal[0];
  let bestScore = heuristicHumanScore(fen, chosen.uci);
  for (const cand of nearOptimal.slice(1)) {
    const sc = heuristicHumanScore(fen, cand.uci);
    if (sc > bestScore) {
      bestScore = sc;
      chosen = cand;
    }
  }
  return chosen;
}
