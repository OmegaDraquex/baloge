import {
  type AnalyzeRequest,
  type AnalyzeResult,
  EngineAbortedError,
  type EnginePort,
} from './types.ts';

export type EnginePriority = 'high' | 'low';

interface QueuedTask {
  priority: EnginePriority;
  req: AnalyzeRequest;
  resolve: (res: AnalyzeResult) => void;
  reject: (err: Error) => void;
}

/**
 * Priority-serialized coordinator around a single EnginePort (Stockfish subprocess / WASM worker).
 *
 * Guarantees at most one UCI search runs at a time, and allows 'high' priority interactive tasks
 * (Game opponent moves, Import PGN modal) to preempt an in-flight 'low' priority background
 * blunder-mining ply cleanly — transparently re-queueing the preempted 'low' ply once 'high' finishes.
 */
export class EngineCoordinator {
  private readonly engine: EnginePort;
  private highQueue: QueuedTask[] = [];
  private lowQueue: QueuedTask[] = [];
  private running: {
    task: QueuedTask;
    abortController: AbortController;
    preempted: boolean;
  } | null = null;
  private pumping = false;

  constructor(engine: EnginePort) {
    this.engine = engine;
  }

  public get runtimeName(): 'native' | 'wasm' {
    return this.engine.runtimeName;
  }

  public get engineVersion(): string {
    return this.engine.engineVersion;
  }

  public async init(): Promise<void> {
    await this.engine.init();
  }

  public analyze(req: AnalyzeRequest, priority: EnginePriority): Promise<AnalyzeResult> {
    if (req.signal?.aborted) {
      return Promise.reject(new EngineAbortedError());
    }
    return new Promise<AnalyzeResult>((resolve, reject) => {
      const task: QueuedTask = { priority, req, resolve, reject };
      if (priority === 'high') {
        this.highQueue.push(task);
        if (this.running && this.running.task.priority === 'low' && !this.running.preempted) {
          this.running.preempted = true;
          this.running.abortController.abort();
        }
      } else {
        this.lowQueue.push(task);
      }
      void this.pump();
    });
  }

  /**
   * Returns an EnginePort facade pinned to a specific priority level so existing callers
   * like `analyzePgnForBlunders` work with zero changes.
   */
  public scoped(priority: EnginePriority): EnginePort {
    const coord = this;
    return {
      get runtimeName() {
        return coord.runtimeName;
      },
      get engineVersion() {
        return coord.engineVersion;
      },
      isAvailable: () => this.engine.isAvailable(),
      init: () => this.init(),
      analyze: (req: AnalyzeRequest) => this.analyze(req, priority),
      stop: () => {
        if (priority === 'high' && this.running?.task.priority === 'high') {
          this.running.abortController.abort();
        }
      },
      dispose: () => {
        // Scoped facades never dispose the shared underlying engine
      },
    };
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.highQueue.length > 0 || this.lowQueue.length > 0) {
        const task = this.highQueue.shift() ?? this.lowQueue.shift();
        if (!task) break;
        if (task.req.signal?.aborted) {
          task.reject(new EngineAbortedError());
          continue;
        }

        const abortController = new AbortController();
        const externalSignal = task.req.signal;
        const forwardAbort = () => abortController.abort();
        externalSignal?.addEventListener('abort', forwardAbort, { once: true });

        const state = { task, abortController, preempted: false };
        this.running = state;

        try {
          const result = await this.engine.analyze({
            ...task.req,
            signal: abortController.signal,
          });
          if (state.preempted && !externalSignal?.aborted) {
            // Re-run cleanly after high-priority work completes
            this.lowQueue.unshift(task);
          } else {
            task.resolve(result);
          }
        } catch (err) {
          if (state.preempted && !externalSignal?.aborted) {
            // Transparently resume preempted background ply after high-priority work completes
            this.lowQueue.unshift(task);
          } else {
            task.reject(err instanceof Error ? err : new Error(String(err)));
          }
        } finally {
          externalSignal?.removeEventListener('abort', forwardAbort);
          this.running = null;
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  public dispose(): void {
    if (this.running) {
      this.running.preempted = false;
      this.running.abortController.abort();
    }
    for (const t of [...this.highQueue, ...this.lowQueue]) {
      t.reject(new EngineAbortedError('Coordinator disposed'));
    }
    this.highQueue = [];
    this.lowQueue = [];
    this.engine.dispose();
  }
}
