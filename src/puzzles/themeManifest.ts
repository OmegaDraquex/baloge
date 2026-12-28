/**
 * Canonical 64-bit theme bitmask mapping aligned with lichess-org/lila
 * translation/source/puzzleTheme.xml.
 *
 * Bits 0..10 are the 11 prioritized core motifs. All operations strictly use BigInt.
 */
export const CORE_MOTIFS = [
  'hangingPiece',
  'fork',
  'pin',
  'skewer',
  'mateIn1',
  'mateIn2',
  'discoveredAttack',
  'backRankMate',
  'deflection',
  'trappedPiece',
  'endgame',
] as const;

export const CANONICAL_THEMES: readonly string[] = [
  // 0..10: prioritized core motifs
  'hangingPiece',
  'fork',
  'pin',
  'skewer',
  'mateIn1',
  'mateIn2',
  'discoveredAttack',
  'backRankMate',
  'deflection',
  'trappedPiece',
  'endgame',
  // 11..63: remaining canonical Lichess themes
  'advancedPawn',
  'advantage',
  'anastasiaMate',
  'arabianMate',
  'attackingF2F7',
  'attraction',
  'bishopEndgame',
  'bodenMate',
  'capturingDefender',
  'castling',
  'clearance',
  'crushing',
  'defensiveMove',
  'doubleBishopMate',
  'doubleCheck',
  'dovetailMate',
  'enPassant',
  'equality',
  'exposedKing',
  'hookMate',
  'intermezzo',
  'kingsideAttack',
  'knightEndgame',
  'long',
  'master',
  'masterVsMaster',
  'mate',
  'mateIn3',
  'mateIn4',
  'mateIn5',
  'middlegame',
  'oneMove',
  'opening',
  'pawnEndgame',
  'promotion',
  'queenEndgame',
  'queenRookEndgame',
  'queensideAttack',
  'quietMove',
  'rookEndgame',
  'sacrifice',
  'short',
  'smotheredMate',
  'superGM',
  'underPromotion',
  'veryLong',
  'xRayAttack',
  'zugzwang',
  'operaMate',
  'vukovicMate',
  'blindSwineMate',
  'killBoxMate',
  'cornerMate',
] as const;

const THEME_TO_BIT = new Map<string, bigint>();
CANONICAL_THEMES.forEach((theme, index) => {
  if (index < 64) {
    THEME_TO_BIT.set(theme, 1n << BigInt(index));
  }
});

export function themesToMask(themes: readonly string[]): bigint {
  let mask = 0n;
  for (const theme of themes) {
    const bit = THEME_TO_BIT.get(theme);
    if (bit !== undefined) {
      mask |= bit;
    }
  }
  return mask;
}

export function maskToThemes(mask: bigint): string[] {
  const result: string[] = [];
  for (let i = 0; i < CANONICAL_THEMES.length && i < 64; i++) {
    if ((mask & (1n << BigInt(i))) !== 0n) {
      result.push(CANONICAL_THEMES[i]);
    }
  }
  return result;
}
