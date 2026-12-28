import { describe, expect, it } from 'vitest';
import type { PvLine } from '../src/engine/types.ts';
import {
  getLowEloCalibration,
  sampleMoveFromMultiPv,
} from '../src/game/stockfishOpponent.ts';

const SAMPLE_LINES: PvLine[] = [
  { multipv: 1, depth: 4, score: { type: 'cp', value: 120 }, pv: ['e2e4'] },
  { multipv: 2, depth: 4, score: { type: 'cp', value: 40 }, pv: ['d2d4'] },
  { multipv: 3, depth: 4, score: { type: 'cp', value: -50 }, pv: ['g1f3'] },
  { multipv: 4, depth: 4, score: { type: 'cp', value: -180 }, pv: ['a2a4'] },
];

describe('Calibrated low-Elo Stockfish sampling', () => {
  it('monotonically tightens temperature and increases depth from 600 to 1300 Elo', () => {
    const low = getLowEloCalibration(600);
    const mid = getLowEloCalibration(950);
    const high = getLowEloCalibration(1300);

    expect(low.temperatureCp).toBeGreaterThan(mid.temperatureCp);
    expect(mid.temperatureCp).toBeGreaterThan(high.temperatureCp);
    expect(low.depth).toBeLessThanOrEqual(mid.depth);
    expect(mid.depth).toBeLessThanOrEqual(high.depth);
    expect(low.blunderFloorProb).toBeGreaterThan(0);
    expect(high.blunderFloorProb).toBe(0);
  });

  it('produces wider move diversity at 600 Elo than at 1300 Elo', () => {
    const lowCal = getLowEloCalibration(600);
    const highCal = getLowEloCalibration(1300);

    let seed = 1;
    const nextRand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    let lowBestCount = 0;
    let highBestCount = 0;
    const trials = 400;
    for (let i = 0; i < trials; i++) {
      if (sampleMoveFromMultiPv(SAMPLE_LINES, lowCal.temperatureCp, lowCal.blunderFloorProb, nextRand) === 'e2e4') {
        lowBestCount++;
      }
      if (sampleMoveFromMultiPv(SAMPLE_LINES, highCal.temperatureCp, highCal.blunderFloorProb, nextRand) === 'e2e4') {
        highBestCount++;
      }
    }

    expect(highBestCount).toBeGreaterThan(lowBestCount + 50);
    expect(lowBestCount).toBeLessThan(trials * 0.85);
  });
});
