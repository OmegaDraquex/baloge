import type { LichessPuzzleRecord } from '../core/types.ts';
import { Lpz2Reader, encodeBase62Id } from './lpz2Codec.ts';

export interface Lpz2Pack {
  readonly count: number;
  readonly minRating: number;
  readonly maxRating: number;
  getById(id: string): LichessPuzzleRecord | null;
  sampleNearRating(
    targetRating: number,
    excludeIds: ReadonlySet<string>,
    limit: number,
    filter?: (rec: LichessPuzzleRecord) => boolean,
  ): LichessPuzzleRecord[];
}

export function createLpz2PackFromBuffer(buffer: ArrayBuffer | Uint8Array): Lpz2Pack {
  const reader = new Lpz2Reader(buffer);
  const idToIndex = new Map<number, number>();
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Build lightweight id->index lookup for O(1) due-card hydration
  for (let i = 0; i < reader.puzzleCount; i++) {
    const off = reader.getOffsetAt(i);
    idToIndex.set(view.getUint32(off, true), i);
  }

  return {
    count: reader.puzzleCount,
    minRating: reader.minRating,
    maxRating: reader.maxRating,
    getById(id: string): LichessPuzzleRecord | null {
      try {
        const idx = idToIndex.get(encodeBase62Id(id));
        if (idx === undefined) return null;
        return reader.decodeAt(idx);
      } catch {
        return null;
      }
    },
    sampleNearRating(
      targetRating: number,
      excludeIds: ReadonlySet<string>,
      limit: number,
      filter?: (rec: LichessPuzzleRecord) => boolean,
    ): LichessPuzzleRecord[] {
      if (reader.puzzleCount === 0 || limit <= 0) return [];

      let band = 150;
      const picked: LichessPuzzleRecord[] = [];
      const seenIndices = new Set<number>();

      while (picked.length < limit && band <= 2400) {
        const [start, end] = reader.findRatingRange(
          Math.max(0, targetRating - band),
          targetRating + band,
        );
        const span = end - start;
        if (span > 0) {
          const multiplier = filter ? 24 : 8;
          const maxTries = Math.min(span, Math.max(limit * multiplier, filter ? 80 : 40));
          for (let t = 0; t < maxTries && picked.length < limit; t++) {
            const idx = start + Math.floor(Math.random() * span);
            if (seenIndices.has(idx)) continue;
            seenIndices.add(idx);
            const rec = reader.decodeAt(idx);
            if (excludeIds.has(rec.id)) continue;
            if (filter && !filter(rec)) continue;
            picked.push(rec);
          }
        }
        band *= 2;
      }

      // Final deterministic sweep if random sampling missed remaining slots
      if (picked.length < limit) {
        for (let i = 0; i < reader.puzzleCount && picked.length < limit; i++) {
          if (seenIndices.has(i)) continue;
          const rec = reader.decodeAt(i);
          if (excludeIds.has(rec.id)) continue;
          if (filter && !filter(rec)) continue;
          picked.push(rec);
        }
      }

      return picked;
    },
  };
}

export async function loadLpz2Pack(url = `${import.meta.env.BASE_URL}puzzles.lpz2`): Promise<Lpz2Pack> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to load puzzle pack (${res.status}): ${url}`);
  }
  const buf = await res.arrayBuffer();
  return createLpz2PackFromBuffer(buf);
}
