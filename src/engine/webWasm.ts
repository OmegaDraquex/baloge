import {
  type AnalyzeRequest,
  type AnalyzeResult,
  EngineAbortedError,
  type EnginePort,
  type PvLine,
} from './types.ts';
import { parseBestMoveLine, parseUciInfoLine } from './uciParser.ts';

const HARD_CAP_MS = 15_000;
const SOFT_GRACE_MS = 1_750;
const DRAIN_TIMEOUT_MS = 1_500;

interface ActiveJob {
  jobId: number;
  lines: Map<number, PvLine>;
  multiPv: number;
  resolve: (result: AnalyzeResult) => void;
  reject: (err: Error) => void;
  softTimer: ReturnType<typeof setTimeout> | null;
  hardTimer: ReturnType<typeof setTimeout> | null;
  softElapsed: boolean;
  movetimeMs: number;
  softLimitMs: number;
  startedAt: number;
  pausedAt: number | null;
  accumulatedPausedMs: number;
  timedOut: boolean;
  aborted: boolean;
  abortCleanup?: () => void;
}

export class WebWasmStockfishEngine implements EnginePort {
  public readonly runtimeName = 'wasm' as const;
  public engineVersion = 'Stockfish 19 lite-single';

  private worker: Worker | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private jobCounter = 0;
  private activeJob: ActiveJob | null = null;
  private readyWaiters: Array<() => void> = [];
  private drainWaiters: Array<() => void> = [];
  private visibilityListener: (() => void) | null = null;

  private currentMultiPv = 1;
  private currentLimitStrength = false;
  private currentUciElo = 1320;
  private currentSkillLevel = 20;

  public async isAvailable(): Promise<boolean> {
    return typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined';
  }

  private resetCachedOptions(): void {
    this.currentMultiPv = 1;
    this.currentLimitStrength = false;
    this.currentUciElo = 1320;
    this.currentSkillLevel = 20;
  }

  public async init(): Promise<void> {
    if (this.initialized && this.worker) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      this.spawnWorker();
      await this.sendAndWaitReady(['uci', 'setoption name Threads value 1', 'setoption name Hash value 16']);
      this.initialized = true;

      if (typeof document !== 'undefined' && !this.visibilityListener) {
        this.visibilityListener = () => this.handleVisibilityChange();
        document.addEventListener('visibilitychange', this.visibilityListener);
      }
    })();

    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private spawnWorker(): void {
    this.destroyWorker();
    // Classic Web Worker (NOT { type: 'module' }) so Emscripten finds sibling .wasm
    const url = `${import.meta.env.BASE_URL}stockfish/stockfish-19-lite-single.js`;
    const worker = new Worker(url);
    worker.onmessage = (event: MessageEvent<string>) => {
      if (typeof event.data === 'string') {
        this.handleLine(event.data);
      }
    };
    worker.onerror = (err) => {
      const job = this.activeJob;
      if (job) {
        this.clearJob(job);
        this.activeJob = null;
        job.reject(new Error(err.message || 'Stockfish WASM worker error'));
      }
      this.initialized = false;
    };
    this.worker = worker;
    this.resetCachedOptions();
  }

  private destroyWorker(): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore
      }
      this.worker = null;
    }
    this.initialized = false;
    this.resetCachedOptions();
  }

  private post(cmd: string): void {
    this.worker?.postMessage(cmd);
  }

  private sendAndWaitReady(commands: string[], timeoutMs = 10_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(onReady);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new Error('Stockfish readyok timeout'));
      }, timeoutMs);
      this.readyWaiters.push(onReady);
      for (const c of commands) this.post(c);
      this.post('isready');
    });
  }

  private async cancelAndDrain(): Promise<void> {
    const prev = this.activeJob;
    if (!prev) return;
    prev.aborted = true;
    this.clearJob(prev);
    this.activeJob = null;
    prev.reject(new EngineAbortedError());

    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.drainWaiters.indexOf(done);
        if (idx >= 0) this.drainWaiters.splice(idx, 1);
        resolve();
      }, DRAIN_TIMEOUT_MS);
      this.drainWaiters.push(done);
      this.post('stop');
    });

    if (this.initialized && this.worker) {
      try {
        await this.sendAndWaitReady([], 3_000);
      } catch {
        this.initialized = false;
      }
    }
  }

  private handleLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) return;

    if (line.startsWith('id name ')) {
      this.engineVersion = line.slice('id name '.length).trim() || this.engineVersion;
      return;
    }

    if (line === 'readyok') {
      const waiter = this.readyWaiters.shift();
      if (waiter) waiter();
      return;
    }

    const best = parseBestMoveLine(line);
    if (best !== undefined) {
      if (this.drainWaiters.length > 0 && !this.activeJob) {
        const d = this.drainWaiters.shift();
        if (d) d();
        return;
      }
      const job = this.activeJob;
      if (!job) return;
      this.clearJob(job);
      this.activeJob = null;
      if (job.aborted) {
        job.reject(new EngineAbortedError());
        return;
      }
      const lines = [...job.lines.values()].sort((a, b) => a.multipv - b.multipv);
      job.resolve({
        bestMove: best,
        lines,
        timedOut: job.timedOut,
        engineVersion: this.engineVersion,
      });
      return;
    }

    const job = this.activeJob;
    if (!job || job.aborted) return;

    const info = parseUciInfoLine(line);
    if (info && info.multipv <= job.multiPv) {
      const prev = job.lines.get(info.multipv);
      if (!prev || info.depth >= prev.depth) {
        job.lines.set(info.multipv, info);
      }
    }
  }

  private clearTimers(job: ActiveJob): void {
    if (job.softTimer !== null) {
      clearTimeout(job.softTimer);
      job.softTimer = null;
    }
    if (job.hardTimer !== null) {
      clearTimeout(job.hardTimer);
      job.hardTimer = null;
    }
  }

  private clearJob(job: ActiveJob): void {
    this.clearTimers(job);
    if (job.abortCleanup) {
      job.abortCleanup();
      job.abortCleanup = undefined;
    }
  }

  private armWatchdog(job: ActiveJob): void {
    this.clearTimers(job);
    if (typeof document !== 'undefined' && document.hidden) {
      job.pausedAt = Date.now();
      return;
    }

    const elapsed = Date.now() - job.startedAt - job.accumulatedPausedMs;
    const remainingSoft = Math.max(50, job.softLimitMs - elapsed);

    if (!job.softElapsed) {
      job.softTimer = setTimeout(() => {
        if (this.activeJob !== job) return;
        job.softElapsed = true;
        job.timedOut = true;
        this.post('stop');
        job.hardTimer = setTimeout(() => {
          if (this.activeJob !== job) return;
          this.hardRecoverJob(job);
        }, SOFT_GRACE_MS);
      }, remainingSoft);
    }

    const remainingHard = Math.max(100, HARD_CAP_MS - elapsed);
    job.hardTimer = setTimeout(() => {
      if (this.activeJob !== job) return;
      this.hardRecoverJob(job);
    }, remainingHard);
  }

  private hardRecoverJob(job: ActiveJob): void {
    this.clearJob(job);
    this.activeJob = null;
    const lines = [...job.lines.values()].sort((a, b) => a.multipv - b.multipv);
    const fallbackBest = lines[0]?.pv[0] ?? null;
    this.spawnWorker();
    void this.init().catch(() => {});
    if (job.aborted) {
      job.reject(new EngineAbortedError());
      return;
    }
    job.resolve({
      bestMove: fallbackBest,
      lines,
      timedOut: true,
      engineVersion: this.engineVersion,
    });
  }

  private handleVisibilityChange(): void {
    const job = this.activeJob;
    if (!job) return;
    if (document.hidden) {
      if (job.pausedAt === null) {
        job.pausedAt = Date.now();
        this.clearTimers(job);
      }
    } else if (job.pausedAt !== null) {
      job.accumulatedPausedMs += Date.now() - job.pausedAt;
      job.pausedAt = null;
      this.armWatchdog(job);
    }
  }

  private async applyOptions(req: AnalyzeRequest): Promise<void> {
    const multiPv = Math.max(1, req.multiPv ?? 1);
    const limitStrength = req.strength?.limitStrength ?? false;
    const uciElo = Math.max(1320, Math.min(3190, Math.round(req.strength?.uciElo ?? 1320)));
    const skillLevel = Math.max(0, Math.min(20, Math.round(req.strength?.skillLevel ?? 20)));

    const cmds: string[] = [];
    if (multiPv !== this.currentMultiPv) {
      cmds.push(`setoption name MultiPV value ${multiPv}`);
      this.currentMultiPv = multiPv;
    }
    if (limitStrength !== this.currentLimitStrength) {
      cmds.push(`setoption name UCI_LimitStrength value ${limitStrength ? 'true' : 'false'}`);
      this.currentLimitStrength = limitStrength;
    }
    if (limitStrength && uciElo !== this.currentUciElo) {
      cmds.push(`setoption name UCI_Elo value ${uciElo}`);
      this.currentUciElo = uciElo;
    }
    if (!limitStrength && skillLevel !== this.currentSkillLevel) {
      cmds.push(`setoption name Skill Level value ${skillLevel}`);
      this.currentSkillLevel = skillLevel;
    }

    if (cmds.length > 0) {
      await this.sendAndWaitReady(cmds);
    }
  }

  public async analyze(req: AnalyzeRequest): Promise<AnalyzeResult> {
    if (req.signal?.aborted) {
      throw new EngineAbortedError();
    }
    await this.cancelAndDrain();
    await this.init();
    await this.applyOptions(req);
    if (req.signal?.aborted) {
      throw new EngineAbortedError();
    }

    const multiPv = Math.max(1, req.multiPv ?? 1);
    const jobId = ++this.jobCounter;
    const softLimitMs = Math.max(req.movetimeMs * 3, 5_000);

    return new Promise<AnalyzeResult>((resolve, reject) => {
      const job: ActiveJob = {
        jobId,
        lines: new Map(),
        multiPv,
        resolve,
        reject,
        softTimer: null,
        hardTimer: null,
        softElapsed: false,
        movetimeMs: req.movetimeMs,
        softLimitMs,
        startedAt: Date.now(),
        pausedAt: null,
        accumulatedPausedMs: 0,
        timedOut: false,
        aborted: false,
      };
      this.activeJob = job;

      if (req.signal) {
        const onAbort = () => {
          if (this.activeJob?.jobId !== jobId) return;
          job.aborted = true;
          this.post('stop');
        };
        req.signal.addEventListener('abort', onAbort, { once: true });
        job.abortCleanup = () => req.signal?.removeEventListener('abort', onAbort);
      }

      this.armWatchdog(job);
      const posCmd =
        req.positionMovesUci && req.positionMovesUci.length > 0
          ? `position startpos moves ${req.positionMovesUci.join(' ')}`
          : req.positionMovesUci
            ? 'position startpos'
            : `position fen ${req.fen}`;
      const goCmd =
        req.depth > 0
          ? `go depth ${req.depth} movetime ${req.movetimeMs}`
          : `go movetime ${req.movetimeMs}`;
      this.post(posCmd);
      this.post(goCmd);
    });
  }

  public stop(): void {
    if (!this.activeJob) return;
    this.post('stop');
  }

  public dispose(): void {
    if (this.activeJob) {
      const job = this.activeJob;
      this.clearJob(job);
      this.activeJob = null;
      job.reject(new EngineAbortedError('Engine disposed'));
    }
    this.destroyWorker();
    if (typeof document !== 'undefined' && this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
  }
}
