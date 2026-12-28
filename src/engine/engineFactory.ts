import { AndroidNativeStockfishEngine } from './androidNative.ts';
import type { EnginePort } from './types.ts';
import { WebWasmStockfishEngine } from './webWasm.ts';

let cachedEngine: EnginePort | null = null;

export async function createEngine(): Promise<EnginePort> {
  if (cachedEngine) return cachedEngine;

  const native = new AndroidNativeStockfishEngine();
  if (await native.isAvailable()) {
    cachedEngine = native;
    return native;
  }

  const wasm = new WebWasmStockfishEngine();
  cachedEngine = wasm;
  return wasm;
}

export async function detectEngineRuntimeLabel(): Promise<'Native Stockfish' | 'Web WASM'> {
  const native = new AndroidNativeStockfishEngine();
  return (await native.isAvailable()) ? 'Native Stockfish' : 'Web WASM';
}
