import { describe, expect, it } from 'vitest';
import { GeminiCoach, computeCoachCacheKey } from '../src/coach/geminiCoach.ts';
import { validateCoachJsonOutput } from '../src/coach/validator.ts';
import { extractVerifiedFacts } from '../src/core/tactics.ts';

const MATE_FEN = '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1';

describe('Gemini Coach Validation, MAX_TOKENS Guard & Caching', () => {
  it('rejects illegal cited_moves_san and sanitizes arrow squares', () => {
    const illegal = validateCoachJsonOutput({
      rawText: JSON.stringify({
        headline: 'Fake mate',
        why_it_worked_or_failed: 'Play Qa9# to win immediately.',
        better_move_idea: 'Always look for illegal moves.',
        cited_moves_san: ['Qa9#'],
        board_arrows: [{ from: 'a1', to: 'a8', kind: 'best' }],
      }),
      fenBefore: MATE_FEN,
      pvUciLines: [['a1a8']],
      source: 'llm',
    });
    expect(illegal.ok).toBe(false);

    const valid = validateCoachJsonOutput({
      rawText: JSON.stringify({
        headline: 'Back-rank checkmate',
        why_it_worked_or_failed: 'Ra8# traps the black king behind its own pawns.',
        better_move_idea: 'Scan the back rank for unguarded mate squares.',
        cited_moves_san: ['Ra8#'],
        board_arrows: [
          { from: 'a1', to: 'a8', kind: 'best' },
          { from: 'z9', to: 'a1', kind: 'threat' }, // invalid square -> stripped
          { from: 'a1', to: 'a1', kind: 'threat' }, // zero-length -> stripped
        ],
      }),
      fenBefore: MATE_FEN,
      pvUciLines: [['a1a8']],
      source: 'llm',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.explanation.board_arrows).toEqual([{ from: 'a1', to: 'a8', kind: 'best' }]);
    }
  });

  it('checks finishReason === MAX_TOKENS before JSON.parse and retries once at LOW thinking level', async () => {
    const calls: Array<{ thinkingLevel: string }> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        generationConfig: { thinkingConfig: { thinkingLevel: string }; maxOutputTokens: number };
      };
      expect(body.generationConfig.maxOutputTokens).toBe(4096);
      calls.push({ thinkingLevel: body.generationConfig.thinkingConfig.thinkingLevel });

      if (calls.length === 1) {
        expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe('MEDIUM');
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'MAX_TOKENS',
                content: { parts: [{ text: '{"headline": "trunc' }] },
              },
            ],
          }),
          { status: 200 },
        );
      }

      expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe('LOW');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      headline: 'Back-rank mate',
                      why_it_worked_or_failed: 'Ra8# delivers mate against the trapped king.',
                      better_move_idea: 'Use the rook along the open eighth rank.',
                      cited_moves_san: ['Ra8#'],
                      board_arrows: [{ from: 'a1', to: 'a8', kind: 'best' }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const coach = new GeminiCoach({ fetchImpl: mockFetch, skipCache: true });
    const facts = extractVerifiedFacts({
      fenBefore: MATE_FEN,
      playedUci: 'a1a8',
      bestUci: 'a1a8',
    });

    const res = await coach.explain({
      fenBefore: MATE_FEN,
      playedUci: 'a1a8',
      bestUci: 'a1a8',
      outcome: 'pass',
      facts,
      engineVersion: 'Stockfish 19',
      depthBucket: 'puzzle',
      multiPvCount: 1,
      rubricTier: 'tactics-v1',
      model: 'gemini-4-hydrogen',
      apiKey: 'test-key',
    });

    expect(calls).toEqual([{ thinkingLevel: 'MEDIUM' }, { thinkingLevel: 'LOW' }]);
    expect(res.usedFallback).toBe(false);
    expect(res.explanation.headline).toBe('Back-rank mate');
  });

  it('produces deterministic canonical SHA-256 cache keys', async () => {
    const a = await computeCoachCacheKey({
      fenBefore: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1',
      uci: 'a1a8',
      engineVersion: 'SF19',
      depthBucket: 'd14',
      multiPvCount: 3,
      rubricTier: 'tactics-v1',
      followUpQuestion: '  Why not   Rb1? ',
    });
    const b = await computeCoachCacheKey({
      fenBefore: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 5 42',
      uci: 'a1a8',
      engineVersion: 'SF19',
      depthBucket: 'd14',
      multiPvCount: 3,
      rubricTier: 'tactics-v1',
      followUpQuestion: 'why not rb1?',
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
