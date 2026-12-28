import type { UciScore } from '../core/evalMath.ts';
import type { UciMove } from '../core/types.ts';

export interface PvLine {
  multipv: number;
  depth: number;
  score: UciScore; // ALWAYS side-to-move POV from Stockfish
  pv: UciMove[];
}

export interface StockfishStrengthOptions {
  limitStrength: boolean;
  uciElo?: number;
  skillLevel?: number;
}

export interface AnalyzeRequest {
  fen: string;
  /** Optional full move history from startpos (used in Game mode for 3-fold repetition awareness). */
  positionMovesUci?: string[];
  depth: number;
  movetimeMs: number;
  multiPv?: number; // Default 1
  hashMb?: number;
  /** Explicit strength config; omitted resets to full strength (UCI_LimitStrength false, Skill Level 20). */
  strength?: StockfishStrengthOptions;
  signal?: AbortSignal;
}

export interface AnalyzeResult {
  bestMove: UciMove | null; // null on "(none)"
  lines: PvLine[]; // Sorted by multipv ascending (1, 2, 3...)
  timedOut: boolean;
  engineVersion: string;
}

export class EngineAbortedError extends Error {
  constructor(message = 'Engine search aborted') {
    super(message);
    this.name = 'EngineAbortedError';
  }
}

export interface EnginePort {
  readonly runtimeName: 'native' | 'wasm';
  readonly engineVersion: string;
  isAvailable(): Promise<boolean>;
  init(): Promise<void>;
  analyze(req: AnalyzeRequest): Promise<AnalyzeResult>;
  stop(): void;
  dispose(): void;
}
