import { describe, expect, it } from 'vitest';
import { EngineCoordinator } from '../src/engine/coordinator.ts';
import {
  type AnalyzeRequest,
  type AnalyzeResult,
  EngineAbortedError,
  type EnginePort,
} from '../src/engine/types.ts';

function makeMockEngine() {
  const order: string[] = [];
  let activeCount = 0;
  let maxConcurrent = 0;

  const engine: EnginePort = {
    runtimeName: 'wasm',
    engineVersion: 'MockStockfish',
    isAvailable: async () => true,
    init: async () => {},
    stop: () => {},
    dispose: () => {},
    analyze: (req: AnalyzeRequest) =>
      new Promise<AnalyzeResult>((resolve, reject) => {
        activeCount++;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        const tag = req.fen;
        const duration = tag.startsWith('slow') ? 80 : 10;

        const onAbort = () => {
          clearTimeout(timer);
          activeCount--;
          order.push(`aborted:${tag}`);
          reject(new EngineAbortedError());
        };

        if (req.signal?.aborted) {
          activeCount--;
          reject(new EngineAbortedError());
          return;
        }
        req.signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
          req.signal?.removeEventListener('abort', onAbort);
          activeCount--;
          order.push(`done:${tag}`);
          resolve({
            bestMove: 'e2e4',
            lines: [{ multipv: 1, depth: req.depth, score: { type: 'cp', value: 20 }, pv: ['e2e4'] }],
            timedOut: false,
            engineVersion: 'MockStockfish',
          });
        }, duration);
      }),
  };

  return { engine, order, getMaxConcurrent: () => maxConcurrent };
}

describe('EngineCoordinator priority preemption & serialization', () => {
  it('preempts low-priority background work for high-priority Game move and transparently resumes low work', async () => {
    const mock = makeMockEngine();
    const coord = new EngineCoordinator(mock.engine);

    const lowPromise = coord.analyze({ fen: 'slow-bg-ply', depth: 10, movetimeMs: 250 }, 'low');
    // Allow low task to enter engine.analyze()
    await new Promise((r) => setTimeout(r, 15));

    const highPromise = coord.analyze({ fen: 'fast-game-move', depth: 4, movetimeMs: 180 }, 'high');

    const [highRes, lowRes] = await Promise.all([highPromise, lowPromise]);
    expect(highRes.bestMove).toBe('e2e4');
    expect(lowRes.bestMove).toBe('e2e4');
    expect(mock.getMaxConcurrent()).toBe(1);
    expect(mock.order).toEqual([
      'aborted:slow-bg-ply',
      'done:fast-game-move',
      'done:slow-bg-ply',
    ]);
  });
});
