export const clamp = (x: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, x));

/**
 * Exact Lichess Win% sigmoid on the [0, 100] scale, clamped to [-1000, +1000] cp.
 */
export const winPct = (cp: number): number =>
  50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamp(cp, -1000, 1000))) - 1);

export const INACCURACY_DROP = 5.0;
export const MISTAKE_DROP = 10.0;
export const BLUNDER_DROP = 15.0;

export interface UciScore {
  type: 'cp' | 'mate';
  value: number;
}

/**
 * Convert UCI score (from side-to-move POV) to centipawns clamped to [-1000, +1000] for mates.
 * Note: mate 0 is rare/checkmated side -> -1000.
 */
export function uciScoreToCp(score: UciScore): number {
  if (score.type === 'mate') {
    if (score.value > 0) return 1000;
    return -1000;
  }
  return score.value;
}

export interface NormalizedMoverEval {
  evalBeforeCp: number; // Mover POV at fenBefore
  evalAfterCp: number; // Mover POV at fenAfter (NEGATED from rawScoreAfter!)
  winPctBefore: number;
  winPctAfter: number;
  winPctDrop: number; // [0, 100]
  cpLoss: number; // evalBeforeCp - evalAfterCp (clamped >= 0 for reporting)
  missedMate: boolean;
}

/**
 * Sign-normalize Stockfish side-to-move scores to mover POV.
 * rawBefore is side-to-move at fenBefore (= mover).
 * rawAfter is side-to-move at fenAfter (= opponent), so MUST be negated.
 */
export function normalizeMoverEval(rawBefore: UciScore, rawAfter: UciScore): NormalizedMoverEval {
  const evalBeforeCp = uciScoreToCp(rawBefore);
  const rawAfterNeg = -uciScoreToCp(rawAfter);
  const evalAfterCp = rawAfterNeg === 0 ? 0 : rawAfterNeg;

  const winPctBefore = winPct(evalBeforeCp);
  const winPctAfter = winPct(evalAfterCp);
  const winPctDrop = Math.max(0, winPctBefore - winPctAfter);

  const beforeWinningMate = rawBefore.type === 'mate' && rawBefore.value > 0;
  const afterStillWinningMate = rawAfter.type === 'mate' && rawAfter.value < 0;
  const missedMate = beforeWinningMate && !afterStillWinningMate;

  return {
    evalBeforeCp,
    evalAfterCp,
    winPctBefore,
    winPctAfter,
    winPctDrop,
    cpLoss: evalBeforeCp - evalAfterCp,
    missedMate,
  };
}

export function isGarbageTime(evalBeforeCp: number, evalAfterCp: number, winPctDrop: number): boolean {
  return Math.abs(evalBeforeCp) > 600 && Math.abs(evalAfterCp) > 600 && winPctDrop < BLUNDER_DROP;
}

export function passesBlunderGate(params: {
  evalBeforeCp: number;
  evalAfterCp: number;
  pv1Cp: number;
  pv2Cp?: number;
  forcedMate: boolean;
}): boolean {
  const { evalBeforeCp, evalAfterCp, pv1Cp, pv2Cp, forcedMate } = params;
  if (evalBeforeCp - evalAfterCp < 200) return false;
  if (forcedMate) return true;
  if (pv2Cp === undefined) return true; // Only 1 legal move / no second PV
  return pv1Cp - pv2Cp >= 150 || pv2Cp >= 300;
}

export function classifyDrop(winPctDrop: number): 'good' | 'inaccuracy' | 'mistake' | 'blunder' {
  if (winPctDrop >= BLUNDER_DROP) return 'blunder';
  if (winPctDrop >= MISTAKE_DROP) return 'mistake';
  if (winPctDrop >= INACCURACY_DROP) return 'inaccuracy';
  return 'good';
}
