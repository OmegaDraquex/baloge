import { Chess, type Square as ChessSquare } from 'chess.js';
import { type Color, type Square, parseUciMove } from './types.ts';

const PIECE_VALUE: Record<string, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 100,
};

const PIECE_NAME: Record<string, string> = {
  p: 'pawn',
  n: 'knight',
  b: 'bishop',
  r: 'rook',
  q: 'queen',
  k: 'king',
};

const FILES = 'abcdefgh';

export interface HangingPieceFact {
  square: Square;
  piece: string;
  color: Color;
  attackers: Square[];
  defenders: Square[];
  cheapestAttackerValue: number;
}

export interface ForkFact {
  fromSquare: Square;
  piece: string;
  targets: Array<{ square: Square; piece: string }>;
}

export interface PinFact {
  pinnedSquare: Square;
  pinnedPiece: string;
  pinnerSquare: Square;
  pinnerPiece: string;
  behindSquare: Square;
  behindPiece: string;
}

export interface BackRankFact {
  threatSquare: Square;
  defenderColor: Color;
  attackingMoveSan: string;
}

export interface VerifiedTacticalFacts {
  fenBefore: string;
  fenAfterPlayed?: string;
  asciiBoard: string;
  sideToMove: Color;
  playedUci?: string;
  playedSan?: string;
  bestUci?: string;
  bestSan?: string;
  bestGivesCheck: boolean;
  bestGivesCheckmate: boolean;
  bestCapturePiece?: string;
  bestSeeDelta: number; // Positive favors mover (in pawn units)
  playedIsCheckmate: boolean;
  playedHangingAfter: HangingPieceFact[];
  hangingBefore: HangingPieceFact[];
  bestForks: ForkFact[];
  bestPins: PinFact[];
  backRankThreat?: BackRankFact;
  opponentPunishmentSan?: string;
}

export function fenToAsciiBoard(fen: string): string {
  const placement = fen.trim().split(/\s+/)[0] ?? '';
  const ranks = placement.split('/');
  const lines: string[] = [];
  for (let r = 0; r < ranks.length; r++) {
    const rankNum = 8 - r;
    const cells: string[] = [];
    for (const ch of ranks[r]) {
      if (ch >= '1' && ch <= '8') {
        for (let k = 0; k < Number(ch); k++) cells.push('.');
      } else {
        cells.push(ch);
      }
    }
    lines.push(`${rankNum} | ${cells.join(' ')}`);
  }
  lines.push('    a b c d e f g h');
  return lines.join('\n');
}

function sqToCoords(sq: string): [number, number] {
  return [FILES.indexOf(sq[0]), Number(sq[1]) - 1];
}

function coordsToSq(file: number, rank: number): ChessSquare | null {
  if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
  return `${FILES[file]}${rank + 1}` as ChessSquare;
}

function findHangingPieces(chess: Chess, targetColor: Color): HangingPieceFact[] {
  const opp: Color = targetColor === 'w' ? 'b' : 'w';
  const result: HangingPieceFact[] = [];
  const board = chess.board();
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const piece = board[r][f];
      if (!piece || piece.color !== targetColor || piece.type === 'k') continue;
      const sq = piece.square;
      const attackers = chess.attackers(sq, opp);
      if (attackers.length === 0) continue;
      const defenders = chess.attackers(sq, targetColor);
      let cheapest = Infinity;
      for (const atkSq of attackers) {
        const atk = chess.get(atkSq);
        if (atk) cheapest = Math.min(cheapest, PIECE_VALUE[atk.type]);
      }
      const val = PIECE_VALUE[piece.type];
      if (defenders.length === 0 || cheapest < val) {
        result.push({
          square: sq,
          piece: PIECE_NAME[piece.type],
          color: targetColor,
          attackers: [...attackers],
          defenders: [...defenders],
          cheapestAttackerValue: cheapest,
        });
      }
    }
  }
  result.sort((a, b) => {
    const order = ['queen', 'rook', 'bishop', 'knight', 'pawn'];
    return order.indexOf(a.piece) - order.indexOf(b.piece);
  });
  return result;
}

function computeSeeOnSquare(chessAfterMove: Chess, sq: ChessSquare, initialGain: number): number {
  const clone = new Chess(chessAfterMove.fen());
  const movedPiece = clone.get(sq);
  if (!movedPiece) return initialGain;

  let gain = initialGain;
  const sideStack: number[] = [initialGain];
  let currentPieceValue = PIECE_VALUE[movedPiece.type];

  for (let depth = 0; depth < 12; depth++) {
    const side = clone.turn();
    const attackers = clone.attackers(sq, side);
    if (attackers.length === 0) break;

    // Pick lowest-value attacker that can legally move to sq
    const sorted = [...attackers].sort((a, b) => {
      const pa = clone.get(a);
      const pb = clone.get(b);
      return (pa ? PIECE_VALUE[pa.type] : 99) - (pb ? PIECE_VALUE[pb.type] : 99);
    });

    let captured = false;
    for (const fromSq of sorted) {
      try {
        const move = clone.move({ from: fromSq, to: sq, promotion: 'q' });
        if (move) {
          gain = currentPieceValue - sideStack[sideStack.length - 1];
          sideStack.push(gain);
          currentPieceValue = PIECE_VALUE[move.piece];
          captured = true;
          break;
        }
      } catch {
        // Ignore pinned attacker
      }
    }
    if (!captured) break;
  }

  // Minimax unwind
  let i = sideStack.length - 1;
  while (i > 0) {
    sideStack[i - 1] = -Math.max(-sideStack[i - 1], sideStack[i]);
    i--;
  }
  return sideStack[0];
}

function detectForks(chessAfter: Chess, movedSq: ChessSquare, moverColor: Color): ForkFact[] {
  const piece = chessAfter.get(movedSq);
  if (!piece || piece.color !== moverColor) return [];
  const opp: Color = moverColor === 'w' ? 'b' : 'w';
  const movedVal = PIECE_VALUE[piece.type];

  const targets: Array<{ square: Square; piece: string }> = [];
  const board = chessAfter.board();

  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = board[r][f];
      if (!p || p.color !== opp) continue;
      const attackers = chessAfter.attackers(p.square, moverColor);
      if (!attackers.includes(movedSq)) continue;
      const defenders = chessAfter.attackers(p.square, opp);
      const pVal = PIECE_VALUE[p.type];
      if (p.type === 'k' || pVal > movedVal || defenders.length === 0) {
        targets.push({ square: p.square, piece: PIECE_NAME[p.type] });
      }
    }
  }

  if (targets.length >= 2) {
    return [{ fromSquare: movedSq, piece: PIECE_NAME[piece.type], targets }];
  }
  return [];
}

function detectPins(chessAfter: Chess, moverColor: Color): PinFact[] {
  const board = chessAfter.board();
  const pins: PinFact[] = [];
  const dirs: Array<[number, number, string[]]> = [
    [1, 0, ['r', 'q']],
    [-1, 0, ['r', 'q']],
    [0, 1, ['r', 'q']],
    [0, -1, ['r', 'q']],
    [1, 1, ['b', 'q']],
    [-1, 1, ['b', 'q']],
    [1, -1, ['b', 'q']],
    [-1, -1, ['b', 'q']],
  ];

  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const pinner = board[r][f];
      if (!pinner || pinner.color !== moverColor) continue;
      if (pinner.type !== 'b' && pinner.type !== 'r' && pinner.type !== 'q') continue;
      const [pf, pr] = sqToCoords(pinner.square);

      for (const [df, dr, types] of dirs) {
        if (!types.includes(pinner.type)) continue;
        let step = 1;
        let firstEnemy: { sq: ChessSquare; type: string } | null = null;
        while (step < 8) {
          const sq = coordsToSq(pf + df * step, pr + dr * step);
          if (!sq) break;
          const occ = chessAfter.get(sq);
          if (!occ) {
            step++;
            continue;
          }
          if (occ.color === moverColor) break;
          if (!firstEnemy) {
            firstEnemy = { sq, type: occ.type };
            step++;
          } else {
            if (occ.type === 'k' || PIECE_VALUE[occ.type] > PIECE_VALUE[firstEnemy.type]) {
              if (PIECE_VALUE[firstEnemy.type] < PIECE_VALUE[occ.type]) {
                pins.push({
                  pinnedSquare: firstEnemy.sq,
                  pinnedPiece: PIECE_NAME[firstEnemy.type],
                  pinnerSquare: pinner.square,
                  pinnerPiece: PIECE_NAME[pinner.type],
                  behindSquare: sq,
                  behindPiece: PIECE_NAME[occ.type],
                });
              }
            }
            break;
          }
        }
      }
    }
  }
  return pins;
}

function detectBackRankThreat(chessAfter: Chess, defenderColor: Color, attackingMoveSan: string): BackRankFact | undefined {
  if (!chessAfter.isCheckmate() && !chessAfter.isCheck()) return undefined;
  const backRank = defenderColor === 'w' ? 0 : 7;
  const pawnRank = defenderColor === 'w' ? 1 : 6;
  const board = chessAfter.board();
  let kingSq: ChessSquare | null = null;

  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = board[r][f];
      if (p && p.color === defenderColor && p.type === 'k') {
        const [, kr] = sqToCoords(p.square);
        if (kr === backRank) kingSq = p.square;
      }
    }
  }
  if (!kingSq) return undefined;

  const [kf] = sqToCoords(kingSq);
  let trappedPawns = 0;
  for (let df = -1; df <= 1; df++) {
    const front = coordsToSq(kf + df, pawnRank);
    if (!front) continue;
    const p = chessAfter.get(front);
    if (p && p.color === defenderColor && p.type === 'p') trappedPawns++;
  }
  if (trappedPawns >= 2) {
    return {
      threatSquare: kingSq,
      defenderColor,
      attackingMoveSan,
    };
  }
  return undefined;
}

export function extractVerifiedFacts(params: {
  fenBefore: string;
  playedUci?: string;
  bestUci?: string;
  opponentPunishmentUci?: string;
}): VerifiedTacticalFacts {
  const { fenBefore, playedUci, bestUci, opponentPunishmentUci } = params;
  const base = new Chess(fenBefore);
  const sideToMove = base.turn();
  const opp: Color = sideToMove === 'w' ? 'b' : 'w';
  const hangingBefore = findHangingPieces(base, opp);

  const facts: VerifiedTacticalFacts = {
    fenBefore,
    asciiBoard: fenToAsciiBoard(fenBefore),
    sideToMove,
    bestGivesCheck: false,
    bestGivesCheckmate: false,
    bestSeeDelta: 0,
    playedIsCheckmate: false,
    playedHangingAfter: [],
    hangingBefore,
    bestForks: [],
    bestPins: [],
  };

  if (playedUci) {
    const parsed = parseUciMove(playedUci);
    if (parsed) {
      try {
        const playedChess = new Chess(fenBefore);
        const mv = playedChess.move(parsed);
        facts.playedUci = playedUci;
        facts.playedSan = mv.san;
        facts.fenAfterPlayed = playedChess.fen();
        facts.playedIsCheckmate = playedChess.isCheckmate();
        facts.playedHangingAfter = findHangingPieces(playedChess, sideToMove);

        if (opponentPunishmentUci) {
          const pParsed = parseUciMove(opponentPunishmentUci);
          if (pParsed) {
            try {
              const pMove = playedChess.move(pParsed);
              facts.opponentPunishmentSan = pMove.san;
            } catch {
              // Ignore invalid punishment UCI
            }
          }
        }
      } catch {
        // Ignore invalid playedUci
      }
    }
  }

  if (bestUci) {
    const parsed = parseUciMove(bestUci);
    if (parsed) {
      try {
        const bestChess = new Chess(fenBefore);
        const victimBefore = bestChess.get(parsed.to as ChessSquare);
        const mv = bestChess.move(parsed);
        facts.bestUci = bestUci;
        facts.bestSan = mv.san;
        facts.bestGivesCheck = bestChess.isCheck();
        facts.bestGivesCheckmate = bestChess.isCheckmate();
        if (victimBefore) {
          facts.bestCapturePiece = PIECE_NAME[victimBefore.type];
          facts.bestSeeDelta = computeSeeOnSquare(
            bestChess,
            mv.to,
            PIECE_VALUE[victimBefore.type],
          );
        }
        facts.bestForks = detectForks(bestChess, mv.to, sideToMove);
        facts.bestPins = detectPins(bestChess, sideToMove);
        facts.backRankThreat = detectBackRankThreat(bestChess, opp, mv.san);
      } catch {
        // Ignore invalid bestUci
      }
    }
  }

  return facts;
}
