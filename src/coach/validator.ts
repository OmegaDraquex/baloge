import { Chess } from 'chess.js';
import { z } from 'zod';
import type { BoardArrowSpec, CoachExplanation } from '../core/offlineTemplates.ts';
import { SQUARE_RE } from '../core/types.ts';

export const CoachJsonSchema = z.object({
  headline: z.string().min(1).max(120),
  why_it_worked_or_failed: z.string().min(1).max(400),
  better_move_idea: z.string().min(1).max(260),
  cited_moves_san: z.array(z.string().min(1).max(16)).max(12),
  board_arrows: z
    .array(
      z.object({
        from: z.string(),
        to: z.string(),
        kind: z.enum(['best', 'threat']),
      }),
    )
    .max(6),
});

export type RawCoachJson = z.infer<typeof CoachJsonSchema>;

function normalizeSan(san: string): string {
  return san.replace(/[!?]+$/g, '').trim();
}

function collectReachableSanSet(startFen: string, pvUciLines: string[][]): Set<string> {
  const valid = new Set<string>();
  try {
    const base = new Chess(startFen);
    for (const m of base.moves()) {
      valid.add(normalizeSan(m));
    }
  } catch {
    return valid;
  }

  for (const pv of pvUciLines) {
    try {
      const c = new Chess(startFen);
      for (const uci of pv.slice(0, 6)) {
        const from = uci.slice(0, 2);
        const to = uci.slice(2, 4);
        const promotion = uci.length === 5 ? uci[4] : undefined;
        // Before applying, every legal move here is technically legal at this PV node
        const mv = c.move(promotion ? { from, to, promotion } : { from, to });
        valid.add(normalizeSan(mv.san));
      }
    } catch {
      // Stop tracing broken PV branch
    }
  }
  return valid;
}

export function sanitizeBoardArrows(
  arrows: Array<{ from: string; to: string; kind: 'best' | 'threat' }>,
): BoardArrowSpec[] {
  const out: BoardArrowSpec[] = [];
  for (const a of arrows) {
    const from = a.from.trim().toLowerCase();
    const to = a.to.trim().toLowerCase();
    if (!SQUARE_RE.test(from) || !SQUARE_RE.test(to) || from === to) continue;
    out.push({ from, to, kind: a.kind === 'threat' ? 'threat' : 'best' });
  }
  return out;
}

/**
 * Strictly parse & validate a raw JSON response string from Gemini.
 * Verifies every cited SAN move is legal in chess.js at fenBefore, fenAfter, or along verified PVs.
 * Returns null if invalid so callers fall back cleanly to the offline template.
 */
export function validateCoachJsonOutput(params: {
  rawText: string;
  fenBefore: string;
  fenAfter?: string;
  pvUciLines: string[][];
  punishmentPvUci?: string[];
  source: 'llm' | 'cache';
}): { ok: true; explanation: CoachExplanation } | { ok: false; reason: string } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(params.rawText);
  } catch {
    return { ok: false, reason: 'Invalid JSON syntax' };
  }

  const zodResult = CoachJsonSchema.safeParse(parsedJson);
  if (!zodResult.success) {
    return {
      ok: false,
      reason: `Schema validation failed: ${zodResult.error.issues[0]?.message ?? 'invalid shape'}`,
    };
  }

  const data = zodResult.data;

  // Build chess.js-verified legal move set
  const legalSan = collectReachableSanSet(params.fenBefore, params.pvUciLines);
  if (params.fenAfter) {
    const afterSet = collectReachableSanSet(
      params.fenAfter,
      params.punishmentPvUci ? [params.punishmentPvUci] : [],
    );
    for (const s of afterSet) legalSan.add(s);
  }

  for (const cited of data.cited_moves_san) {
    const norm = normalizeSan(cited);
    if (!legalSan.has(norm)) {
      return { ok: false, reason: `Illegal or unverified cited move SAN: ${cited}` };
    }
  }

  const headlineWords = data.headline.trim().split(/\s+/);
  const headline = headlineWords.slice(0, 8).join(' ');

  return {
    ok: true,
    explanation: {
      headline,
      why_it_worked_or_failed: data.why_it_worked_or_failed.trim(),
      better_move_idea: data.better_move_idea.trim(),
      cited_moves_san: data.cited_moves_san.map(normalizeSan),
      board_arrows: sanitizeBoardArrows(data.board_arrows),
      source: params.source,
    },
  };
}
