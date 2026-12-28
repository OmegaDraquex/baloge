import type { CoachExplanation } from '../core/offlineTemplates.ts';
import type { VerifiedTacticalFacts } from '../core/tactics.ts';
import type { PvLine } from '../engine/types.ts';

export interface CoachExplainRequest {
  fenBefore: string;
  fenAfter?: string;
  playedUci?: string;
  bestUci?: string;
  outcome: 'pass' | 'fail' | 'blunder_preview';
  facts: VerifiedTacticalFacts;
  multiPvLines?: PvLine[];
  punishmentPvUci?: string[];
  engineVersion: string;
  depthBucket: string;
  multiPvCount: number;
  rubricTier: string;
  followUpQuestion?: string;
  model: string;
  apiKey: string;
}

export interface CoachExplainResult {
  explanation: CoachExplanation;
  usedFallback: boolean;
  errorMessage?: string;
}

export interface CoachPort {
  explain(req: CoachExplainRequest): Promise<CoachExplainResult>;
}
