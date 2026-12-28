import type { UciScore } from '../core/evalMath.ts';
import { UCI_RE } from '../core/types.ts';
import type { PvLine } from './types.ts';

export function parseUciInfoLine(line: string): PvLine | null {
  if (!line.startsWith('info ')) return null;
  // Ignore partial lowerbound / upperbound lines per specification
  if (/\b(upperbound|lowerbound)\b/.test(line)) return null;

  const depthMatch = line.match(/\bdepth\s+(\d+)\b/);
  const scoreMatch = line.match(/\bscore\s+(cp|mate)\s+(-?\d+)\b/);
  const pvMatch = line.match(/\bpv\s+(.+)$/);

  if (!depthMatch || !scoreMatch || !pvMatch) return null;

  const multipvMatch = line.match(/\bmultipv\s+(\d+)\b/);
  const multipv = multipvMatch ? Number(multipvMatch[1]) : 1;
  const depth = Number(depthMatch[1]);
  const score: UciScore = {
    type: scoreMatch[1] as 'cp' | 'mate',
    value: Number(scoreMatch[2]),
  };

  const pvTokens = pvMatch[1].trim().split(/\s+/);
  const pv: string[] = [];
  for (const tok of pvTokens) {
    if (UCI_RE.test(tok)) {
      pv.push(tok);
    } else {
      break;
    }
  }
  if (pv.length === 0) return null;

  return { multipv, depth, score, pv };
}

export function parseBestMoveLine(line: string): string | null | undefined {
  if (!line.startsWith('bestmove ')) return undefined;
  const parts = line.trim().split(/\s+/);
  const mv = parts[1];
  if (!mv || mv === '(none)') return null;
  return UCI_RE.test(mv) ? mv : null;
}
