import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import {
  canResignPosition,
  hasSufficientMaterialForSide,
  isHopelessAllieWdl,
  isHopelessStockfishOppScore,
} from '../src/game/resignGate.ts';

describe('Smart Hopeless-Position Resign Gate', () => {
  it('unlocks resign immediately when player has no mating material (e.g., lone King vs K+R)', () => {
    // Exact K+R vs lone Black King endgame (player is Black)
    const krVsK = new Chess('6R1/8/5k2/2K5/8/8/8/8 b - - 0 1');
    expect(hasSufficientMaterialForSide(krVsK, 'b')).toBe(false);
    expect(hasSufficientMaterialForSide(krVsK, 'w')).toBe(true);
    expect(canResignPosition(krVsK, 'b', 0)).toBe(true);
    expect(canResignPosition(krVsK, 'w', 0)).toBe(false);

    // King + single Knight cannot force mate either
    const knVsKr = new Chess('6R1/8/5k2/2K2n2/8/8/8/8 b - - 0 1');
    expect(canResignPosition(knVsKr, 'b', 0)).toBe(true);

    // King + 1 pawn still has theoretical mating material -> requires hopeless streak
    const kpVsKr = new Chess('6R1/5p2/5k2/2K5/8/8/8/8 b - - 0 1');
    expect(hasSufficientMaterialForSide(kpVsKr, 'b')).toBe(true);
    expect(canResignPosition(kpVsKr, 'b', 0)).toBe(false);
    expect(canResignPosition(kpVsKr, 'b', 1)).toBe(false);
    expect(canResignPosition(kpVsKr, 'b', 2)).toBe(true);
  });

  it('evaluates Allie 2.2 WDL [oppWin, draw, playerWin] accurately', () => {
    expect(isHopelessAllieWdl([0.96, 0.025, 0.015])).toBe(true); // 1.5% player win chance
    expect(isHopelessAllieWdl([0.75, 0.15, 0.1])).toBe(false); // 10% comeback chance -> keep fighting
    expect(isHopelessAllieWdl([0.05, 0.1, 0.85])).toBe(false); // player is winning
    expect(isHopelessAllieWdl(undefined)).toBe(false);
  });

  it('evaluates Stockfish opponent-POV scores accurately', () => {
    expect(isHopelessStockfishOppScore({ type: 'mate', value: 3 })).toBe(true); // opponent mating player
    expect(isHopelessStockfishOppScore({ type: 'mate', value: -2 })).toBe(false); // player mating opponent
    expect(isHopelessStockfishOppScore({ type: 'cp', value: 820 })).toBe(true); // player is -820 cp
    expect(isHopelessStockfishOppScore({ type: 'cp', value: 400 })).toBe(false); // down a rook/piece -> keep fighting
    expect(isHopelessStockfishOppScore({ type: 'cp', value: -900 })).toBe(false); // player is +900 cp
  });
});
