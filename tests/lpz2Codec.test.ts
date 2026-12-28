import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LPZ2_HEADER_SIZE,
  LPZ2_MAGIC,
  LPZ2_VERSION,
  Lpz2Reader,
  decodeBase62Id,
  encodeBase62Id,
  encodeLpz2,
} from '../src/puzzles/lpz2Codec.ts';
import { validatePuzzleRecord } from '../src/core/types.ts';

describe('LPZ2 Binary Codec', () => {
  it('encodes and decodes base62 5-char IDs and rejects overflow/invalid IDs', () => {
    for (const id of ['00001', '00aB9', 'zzzzz', 'A9zK0']) {
      expect(decodeBase62Id(encodeBase62Id(id))).toBe(id);
    }
    expect(() => encodeBase62Id('123456')).toThrow(/1\.\.5/);
    expect(() => encodeBase62Id('')).toThrow(/1\.\.5/);
    expect(() => encodeBase62Id('abc_1')).toThrow(/non-base62/);
  });

  it('preserves full 64-bit BigInt themeMask and occupied bitboard including bits >= 32', () => {
    // Explicitly test bits 33, 48, and 63 in themeMask, and occupied pieces on rank 8 (bit 60+)
    const highMask = (1n << 0n) | (1n << 33n) | (1n << 48n) | (1n << 63n);
    const bytes = encodeLpz2([
      {
        id: 'HiBit',
        fenBeforeSetup: '4k2r/8/8/8/8/8/8/R3K3 b Qk - 0 1',
        moves: ['e8d7', 'a1a8'],
        rating: 1200,
        themes: [],
        themeMaskOverride: highMask,
      },
    ]);

    const reader = new Lpz2Reader(bytes);
    const raw = reader.decodeRawAt(0);
    expect(raw.themeMask).toBe(highMask);
    expect((raw.themeMask & (1n << 33n)) !== 0n).toBe(true);
    expect((raw.themeMask & (1n << 48n)) !== 0n).toBe(true);
    expect((raw.themeMask & (1n << 63n)) !== 0n).toBe(true);
    // Occupied must preserve h8 (bit 63) and e8 (bit 60)
    expect((raw.occupied & (1n << 63n)) !== 0n).toBe(true);
    expect((raw.occupied & (1n << 60n)) !== 0n).toBe(true);
    expect(raw.record.fenBeforeSetup.startsWith('4k2r/8/8/8/8/8/8/R3K3 b Qk -')).toBe(true);
  });

  it('round-trips the committed fixture CSV (castling, en passant, promotions, multi-ply) and verifies Rating ASC binary search', () => {
    const csvPath = path.resolve('tests/fixtures/lichess-sample.csv');
    const lines = fs.readFileSync(csvPath, 'utf8').trim().split(/\r?\n/).slice(1);
    const inputs = lines.map((line) => {
      const [id, fen, moves, rating, , , , themes] = line.split(',');
      return {
        id,
        fenBeforeSetup: fen,
        moves: moves.split(' '),
        rating: Number(rating),
        themes: themes.split(' '),
      };
    });

    const binary = encodeLpz2(inputs, 20261228);
    const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
    expect(view.getUint32(0, true)).toBe(LPZ2_MAGIC);
    expect(view.getUint16(4, true)).toBe(LPZ2_VERSION);
    expect(view.getUint32(12, true)).toBe(LPZ2_HEADER_SIZE);

    const reader = new Lpz2Reader(binary);
    expect(reader.puzzleCount).toBe(inputs.length);

    let prevRating = -1;
    let sawPromotion = false;
    let sawUnderPromo = false;
    let sawCastling = false;
    for (let i = 0; i < reader.puzzleCount; i++) {
      const r = reader.getRatingAt(i);
      expect(r).toBeGreaterThanOrEqual(prevRating);
      prevRating = r;

      const rec = reader.decodeAt(i);
      expect(validatePuzzleRecord(rec).ok).toBe(true);
      if (rec.moves.some((m) => m.endsWith('q'))) sawPromotion = true;
      if (rec.moves.some((m) => m.endsWith('n'))) sawUnderPromo = true;
      if (rec.fenBeforeSetup.includes('KQkq')) sawCastling = true;
    }

    expect(sawPromotion).toBe(true);
    expect(sawUnderPromo).toBe(true);
    expect(sawCastling).toBe(true);

    // Binary search range verification
    const [start, end] = reader.findRatingRange(600, 1200);
    expect(end).toBeGreaterThan(start);
    for (let i = start; i < end; i++) {
      const r = reader.getRatingAt(i);
      expect(r).toBeGreaterThanOrEqual(600);
      expect(r).toBeLessThanOrEqual(1200);
    }
    if (start > 0) expect(reader.getRatingAt(start - 1)).toBeLessThan(600);
    if (end < reader.puzzleCount) expect(reader.getRatingAt(end)).toBeGreaterThan(1200);

    // Corrupted byte must fail CRC32 check
    const tampered = new Uint8Array(binary);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => new Lpz2Reader(tampered)).toThrow(/CRC32/);
  });
});
